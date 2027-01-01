// MissionPort rules. No VS Code imports: the extension and the Claude Code hook
// both run this file, so they can never disagree about what counts as out of date.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const LAYERS = ['WHY', 'WHAT', 'BOUNDARIES', 'PRECEDENCE'] as const;
// Where a project's rules usually live. A mission file can override this with `watch:`.
export const DEFAULT_WATCH = ['docs', 'CLAUDE.md'];
// Claude Code swaps hook output over 10,000 characters for a short preview,
// which would silently drop rules. Stay under it.
export const MAX_HOOK_CHARS = 9500;

export type Status = 'ready' | 'warning' | 'blocked';

export interface MissionFile {
    name: string;
    filePath: string;
    body: string;
    reviewed?: string;
    changes: string[];
    critical: boolean;
    missingLayers: string[];
    status: Status;
    reason: string;
}

export interface Session {
    activeNotebook?: string | null;
    injectedAt?: string | null;
    agentTarget?: string;
    [key: string]: unknown;
}

export function today(now = new Date()): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---(?:\n|$)/;

function normalize(raw: string): string {
    return raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

/** Layers that have no heading, or a heading with nothing under it. */
export function findMissingLayers(body: string): string[] {
    const heading = /^[ \t]*(?:#+[ \t]*)?\**(WHY|WHAT|BOUNDARIES|PRECEDENCE)\b.*$/;
    const filled = new Set<string>();
    let current = '';
    for (const line of body.split('\n')) {
        const m = heading.exec(line);
        if (m) { current = m[1]; } else if (current && line.trim()) { filled.add(current); }
    }
    return LAYERS.filter(l => !filled.has(l));
}

// ---- Reviews: what the project looked like when a person last checked the rules ----

export interface Review { reviewed: string; self: string; files: Record<string, string>; signature?: string }

const SKIP = new Set(['.git', '.missionport', 'node_modules']);

// Line endings are normalized so a Windows checkout doesn't look like a change.
function hash(data: string): string {
    return crypto.createHash('sha256').update(data.replace(/\r\n/g, '\n'), 'latin1').digest('hex').slice(0, 16);
}

function parse(raw: string): { body: string; watch?: string[]; self: string } {
    const text = normalize(raw);
    const fm = FRONTMATTER.exec(text);
    const line = fm && /^watch:[ \t]*(.*)$/m.exec(fm[1]);
    const watch = line ? line[1].replace(/^\[|\]$/g, '').split(',').map(w => w.trim().replace(/^["']|["']$/g, '')).filter(Boolean) : undefined;
    const body = (fm ? text.slice(fm[0].length) : text).trim();
    return { body, watch, self: hash(Buffer.from(fm ? text.trim() : body).toString('latin1')) };
}

/** Hashes every watched file. Throws if a path named in `watch:` is missing or outside the project. */
export function snapshot(root: string, watch?: string[]): Record<string, string> {
    if (watch && !watch.length) { throw new Error('the watch: line is empty'); }
    const files: Record<string, string> = {};
    const visit = (full: string) => {
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) {
            for (const name of fs.readdirSync(full)) {
                if (!SKIP.has(name)) { visit(path.join(full, name)); }
            }
        } else if (stat.isFile()) {
            files[path.relative(root, full).split(path.sep).join('/')] = hash(fs.readFileSync(full, 'latin1'));
        }
    };
    for (const entry of watch ?? DEFAULT_WATCH) {
        const full = path.resolve(root, entry);
        const rel = path.relative(root, full);
        if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) { throw new Error(`watched path "${entry}" is outside the project`); }
        if (fs.existsSync(full)) { visit(full); }
        else if (watch) { throw new Error(`watched path "${entry}" does not exist`); }
    }
    return files;
}

function compare(before: Record<string, string>, after: Record<string, string>): string[] {
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return names.filter(n => before[n] !== after[n])
        .map(n => `${n} ${!(n in after) ? 'was removed' : !(n in before) ? 'was added' : 'changed'}`);
}

// Reviews are signed so that editing _reviews.json by hand, or by an agent, doesn't count as a
// review. VS Code keeps the private key in its secret storage. The hook only sees the public key.

export function publicKeyFile(): string { return path.join(os.homedir(), '.missionport', 'review-key.pub'); }

export function readPublicKey(): string | undefined {
    const file = publicKeyFile();
    return fs.existsSync(file) ? normalize(fs.readFileSync(file, 'utf8')) : undefined;
}

export function createKey(): string {
    return crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

export function publicKeyOf(privateKey: string): string {
    return crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
}

function signedText(name: string, r: Review): Buffer {
    const files = Object.keys(r.files).sort().map(f => [f, r.files[f]]);
    return Buffer.from(JSON.stringify([name, r.reviewed, r.self, files]));
}

function isSigned(name: string, r: Review, publicKey?: string): boolean {
    if (!publicKey || typeof r.signature !== 'string' || !r.files) { return false; }
    try { return crypto.verify(null, signedText(name, r), publicKey, Buffer.from(r.signature, 'base64')); }
    catch { return false; }
}

/**
 * `reviewing` means someone has reviewed a rules file in this project. From then on, a rules file
 * that is changed, swapped or unreviewed blocks even without `@priority: critical`. Otherwise,
 * deleting that tag would be a way around the block.
 */
export function evaluate(root: string, name: string, filePath: string, raw: string, saved?: Review, publicKey = readPublicKey(), reviewing = !!saved): MissionFile {
    const { body, watch, self } = parse(raw);
    const critical = /@priority\s*:?\s*critical/i.test(body);
    const missingLayers = findMissingLayers(body);
    const review = saved && isSigned(name, saved, publicKey) ? saved : undefined;
    let changes: string[] = [];
    let problem = '';
    let watched = 0;
    let mustBlock = critical || (reviewing && !review);
    if (!review) {
        problem = saved ? 'its saved review was not made by Mark Reviewed on this computer' : 'not reviewed yet';
    } else {
        if (review.self !== self) { mustBlock = true; }
        try {
            const now = snapshot(root, watch);
            watched = Object.keys(now).length;
            changes = compare(review.files, now);
            if (review.self !== self) {
                changes.unshift(`${name}.md itself changed`);
            }
            if (changes.length) {
                const more = changes.length > 3 ? ` and ${changes.length - 3} more` : '';
                problem = `since your last review, ${changes.slice(0, 3).join(', ')}${more}`;
            }
        } catch (e) { problem = (e as Error).message; }
    }

    let status: Status = 'ready';
    let reason = `reviewed ${review?.reviewed}, ` + (watched ? `no changes in ${watched} watched file${watched > 1 ? 's' : ''}` : 'but no project files are being watched');
    if (missingLayers.length) {
        status = 'blocked';
        reason = `missing or empty layer: ${missingLayers.join(', ')}`;
    } else if (problem) {
        status = mustBlock ? 'blocked' : 'warning';
        reason = problem;
    }
    return { name, filePath, body, reviewed: review?.reviewed, changes, critical, missingLayers, status, reason };
}

export function missionDir(root: string): string { return path.join(root, '.missionport'); }

/** Throws if the file exists but can't be parsed, so settings are never silently ignored. */
function readJson(root: string, name: string): any {
    const file = path.join(missionDir(root), name);
    if (!fs.existsSync(file)) { return {}; }
    try {
        const parsed = JSON.parse(normalize(fs.readFileSync(file, 'utf8')));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { throw new Error('expected an object'); }
        return parsed;
    } catch (e) {
        throw new Error(`.missionport/${name} is not valid JSON (${(e as Error).message})`);
    }
}

export function readSession(root: string): Session { return readJson(root, '_session.json'); }
export function readReviews(root: string): Record<string, Review> { return readJson(root, '_reviews.json'); }

/** Captures what is about to be reviewed. Save it only once the person confirms. */
export function captureReview(root: string, name: string, now = new Date()): Review {
    const { watch, self } = parse(fs.readFileSync(path.join(missionDir(root), `${name}.md`), 'utf8'));
    return { reviewed: today(now), self, files: snapshot(root, watch) };
}

export function saveReview(root: string, name: string, review: Review, privateKey: string): void {
    const signature = crypto.sign(null, signedText(name, review), privateKey).toString('base64');
    fs.mkdirSync(path.dirname(publicKeyFile()), { recursive: true });
    fs.writeFileSync(publicKeyFile(), publicKeyOf(privateKey));
    const next = { ...readReviews(root), [name]: { ...review, signature } };
    fs.writeFileSync(path.join(missionDir(root), '_reviews.json'), JSON.stringify(next, null, 2) + '\n');
}

export function updateSession(root: string, patch: Session): void {
    const next = { ...readSession(root), ...patch };
    fs.writeFileSync(path.join(missionDir(root), '_session.json'), JSON.stringify(next, null, 2) + '\n');
}

export function loadMissions(root: string, publicKey = readPublicKey()): MissionFile[] {
    const dir = missionDir(root);
    if (!fs.existsSync(dir)) { return []; }
    const reviews = readReviews(root);
    return fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().map(f => {
        const p = path.join(dir, f);
        const name = path.basename(f, '.md');
        return evaluate(root, name, p, fs.readFileSync(p, 'utf8'), reviews[name], publicKey, Object.keys(reviews).length > 0);
    });
}

/** The active project's file. A lone file is active by default. */
export function findActive(files: MissionFile[], session: Session): MissionFile | undefined {
    if (session.activeNotebook) { return files.find(f => f.name === session.activeNotebook); }
    return files.length === 1 ? files[0] : undefined;
}

export function buildBlock(files: MissionFile[], now = new Date()): string {
    const blocked = files.filter(f => f.status === 'blocked');
    if (blocked.length) {
        throw new Error(blocked.map(f => `${f.name}: ${f.reason}`).join('; '));
    }
    const parts = files.map(f =>
        `## ${f.name.toUpperCase()}\nReviewed: ${f.reviewed ?? 'never'}` +
        (f.status === 'warning' ? `\nWARNING: may be out of date (${f.reason})` : '') +
        `\n\n${f.body}`);
    const trace = files.some(f => f.critical)
        ? 'Rules under @priority: critical cannot be overridden without explicit human authorization. ' +
          'If an action would touch one, stop and show a RESOLUTION TRACE (the rule, the action, why they conflict) for human review first.\n\n'
        : '';
    return `--- MISSIONPORT CONTEXT ---\nInjected: ${now.toISOString()}\n\n${trace}${parts.join('\n\n')}\n\n--- END MISSIONPORT CONTEXT ---`;
}

// ---- Claude Code ----

export const HOOK_FILE = 'claude-hook.cjs';

export interface HookOutput {
    systemMessage?: string;
    decision?: 'block';
    reason?: string;
    hookSpecificOutput?: { hookEventName: string; additionalContext?: string; permissionDecision?: 'deny' | 'ask'; permissionDecisionReason?: string };
}

type Delivery = { ok: true; file: MissionFile; block: string } | { ok: false; why: string; project?: string };

function prepare(root: string, now: Date): Delivery {
    try {
        const files = loadMissions(root);
        const session = readSession(root);
        if (!files.length) { return { ok: false, why: 'no .md files in .missionport/' }; }
        const file = findActive(files, session);
        if (!file) {
            return { ok: false, why: session.activeNotebook
                ? `active project "${session.activeNotebook}" has no file in .missionport/`
                : 'no active project is set' };
        }
        if (file.status === 'blocked') { return { ok: false, why: `${file.name}: ${file.reason}`, project: file.name }; }
        const block = buildBlock([file], now);
        if (block.length > MAX_HOOK_CHARS) {
            return { ok: false, why: `${file.name} is too long (${block.length} characters, limit ${MAX_HOOK_CHARS})`, project: file.name };
        }
        return { ok: true, file, block };
    } catch (e) {
        return { ok: false, why: (e as Error).message };
    }
}

// Remembers which version of the rules each Claude Code session has received.
function receipt(sessionId: string): string {
    return path.join(os.tmpdir(), `missionport-${crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 24)}`);
}

// ---- Block log: one line per refused prompt, so a person can judge whether each block was worth it ----

export const LOG_FILE = '_blocks.csv';

/**
 * Adds a refused prompt to the log. Never saves what the prompt said. Returns a note if it could
 * not be saved, and never throws: a full disk or a file open in Excel must not undo the block.
 */
export function logBlock(root: string, project: string, reason: string, now = new Date()): string {
    try {
        const file = path.join(missionDir(root), LOG_FILE);
        const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const start = !before.trim() ? 'date,time,project,reason,caught or annoying,note\n' : before.endsWith('\n') ? '' : '\n';
        const p = (n: number) => String(n).padStart(2, '0');
        const cell = (s: string) => `"${s.replace(/\s+/g, ' ').replace(/"/g, '""')}"`;
        fs.appendFileSync(file, `${start}${today(now)},${p(now.getHours())}:${p(now.getMinutes())},${cell(project)},${cell(reason)},,\n`);
        return '';
    } catch (e) { return ` (This block could not be saved to ${LOG_FILE}: ${(e as Error).message})`; }
}

/**
 * SessionStart loads the rules. UserPromptSubmit stops every prompt while the rules
 * are blocked, and delivers them if they were fixed or changed since the session began.
 */
export function runHook(root: string, event: string, sessionId: string, now = new Date()): HookOutput {
    const d = prepare(root, now);
    if (!d.ok) {
        const message = `MissionPort BLOCKED: ${d.why}. Open ${root} in VS Code, check the file and run Mark Reviewed, then send your prompt again.`;
        if (event === 'UserPromptSubmit') { return { decision: 'block', reason: message + logBlock(root, d.project ?? '', d.why, now) }; }
        return {
            systemMessage: message,
            hookSpecificOutput: {
                hookEventName: event,
                additionalContext: `MissionPort withheld this project's mission context: ${d.why}. You do NOT have its current rules. Do not guess them or treat an older copy as current.`
            }
        };
    }
    const version = crypto.createHash('sha256').update(`${d.file.name}\n${d.file.reviewed}\n${d.file.body}`).digest('hex');
    const file = receipt(sessionId);
    if (event === 'UserPromptSubmit' && fs.existsSync(file) && fs.readFileSync(file, 'utf8') === version) { return {}; }
    fs.writeFileSync(file, version);
    updateSession(root, { injectedAt: now.toISOString(), agentTarget: 'claude-code' });
    return {
        systemMessage: `MissionPort: ${d.file.name} loaded (${d.file.reason})` + (d.file.status === 'warning' ? '. Check it before relying on it.' : ''),
        hookSpecificOutput: {
            hookEventName: event,
            additionalContext: (event === 'UserPromptSubmit' ? 'This replaces any earlier MissionPort context in this session.\n' : '') + d.block
        }
    };
}

/**
 * PreToolUse: keeps the agent from approving itself. Review records are off limits to its
 * editing tools. Settings changes, and commands that mention these files, need a person's yes.
 */
export function guard(tool: string, input: any): HookOutput {
    const decide = (permissionDecision: 'deny' | 'ask', permissionDecisionReason: string): HookOutput =>
        ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason } });
    const file = String(input?.file_path ?? input?.notebook_path ?? '').replace(/\\/g, '/');
    if (/(^|\/)\.missionport\/(_reviews\.json|claude-hook\.cjs|review-key\.pub)$/i.test(file)) {
        return decide('deny', 'MissionPort: only a person can approve rules, using Mark Reviewed in VS Code. Agents may not edit this file.');
    }
    if (/(^|\/)\.missionport\/_blocks\.csv$/i.test(file)) {
        return decide('deny', 'MissionPort: only a person can edit the block log. Agents may not edit this file.');
    }
    if (/(^|\/)\.missionport\/_session\.json$/i.test(file)) {
        return decide('deny', 'MissionPort: only a person can change which rules are active, using Set Active Project in VS Code. Agents may not edit this file.');
    }
    if (/(^|\/)\.claude\/settings(\.local)?\.json$/i.test(file)) {
        return decide('ask', 'MissionPort: this file controls the hooks that check your rules. Approve only if you expected this change.');
    }
    if (/^(Bash|PowerShell)$/.test(tool) && /_reviews\.json|_session\.json|_blocks\.csv|claude-hook\.cjs|review-key\.pub|\.claude[\\/]+settings/i.test(String(input?.command ?? ''))) {
        return decide('ask', 'MissionPort: this command mentions the files that check your rules. Approve only if you expected it.');
    }
    return {};
}

const HOOK_EVENTS: { event: string; matcher?: string }[] = [
    { event: 'SessionStart' },
    { event: 'UserPromptSubmit' },
    { event: 'PreToolUse', matcher: 'Edit|Write|NotebookEdit|Bash|PowerShell' }
];

function hookGroup(matcher?: string) {
    return {
        ...(matcher ? { matcher } : {}),
        hooks: [{
            type: 'command',
            command: 'node',
            args: ['${CLAUDE_PROJECT_DIR}/.missionport/' + HOOK_FILE],
            timeout: 15,
            // Without this, Claude Code carries on when the hook crashes or Node is missing.
            onFailure: 'block'
        }]
    };
}

/** Takes MissionPort's hooks out of settings content and leaves everything else as it was. */
export function removeHook(settings: any): any {
    const next = JSON.parse(JSON.stringify(settings ?? {}));
    if (!JSON.stringify(next.hooks ?? {}).includes(HOOK_FILE)) { return next; }
    for (const event of Object.keys(next.hooks)) {
        if (!JSON.stringify(next.hooks[event]).includes(HOOK_FILE)) { continue; }
        next.hooks[event] = next.hooks[event]
            .map((g: any) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !JSON.stringify(h).includes(HOOK_FILE)) }))
            .filter((g: any) => g.hooks.length);
        if (!next.hooks[event].length) { delete next.hooks[event]; }
    }
    if (!Object.keys(next.hooks).length) { delete next.hooks; }
    return next;
}

/** Puts current hooks into .claude/settings.json content, replacing older MissionPort ones and keeping the rest. */
export function addHook(settings: any): any {
    const next = removeHook(settings);
    next.hooks = next.hooks ?? {};
    for (const { event, matcher } of HOOK_EVENTS) {
        next.hooks[event] = [...(next.hooks[event] ?? []), hookGroup(matcher)];
    }
    return next;
}

function readSettings(root: string, name: string): any {
    const file = path.join(root, '.claude', name);
    if (!fs.existsSync(file)) { return {}; }
    try { return JSON.parse(normalize(fs.readFileSync(file, 'utf8'))) ?? {}; }
    catch { throw new Error(`.claude/${name} is not valid JSON. Fix it first; nothing was changed.`); }
}

export function connectClaude(root: string): void {
    const updated = JSON.stringify(addHook(readSettings(root, 'settings.json')), null, 2) + '\n';
    fs.copyFileSync(__filename, path.join(missionDir(root), HOOK_FILE));
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', 'settings.json'), updated);
}

/**
 * Undoes connectClaude. Returns false if there was nothing to undo. Mission files and reviews stay.
 * Every settings file is read before any is written, and the script goes last: a hook that
 * points at a missing script blocks every prompt.
 */
export function disconnectClaude(root: string): boolean {
    const connected = ['settings.json', 'settings.local.json']
        .map(name => ({ name, settings: readSettings(root, name) }))
        .filter(f => JSON.stringify(f.settings.hooks ?? {}).includes(HOOK_FILE));
    for (const { name, settings } of connected) {
        fs.writeFileSync(path.join(root, '.claude', name), JSON.stringify(removeHook(settings), null, 2) + '\n');
    }
    const script = path.join(missionDir(root), HOOK_FILE);
    const hadScript = fs.existsSync(script);
    if (hadScript) { fs.unlinkSync(script); }
    return connected.length > 0 || hadScript;
}

/** Why Claude Code isn't protected in a project that was connected, or undefined if all is well. */
export function connectionProblem(root: string): string | undefined {
    try {
        const settings = readSettings(root, 'settings.json');
        const script = path.join(missionDir(root), HOOK_FILE);
        const connected = JSON.stringify(settings.hooks ?? {}).includes(HOOK_FILE);
        if (!connected && !fs.existsSync(script)) { return undefined; }
        if (settings.disableAllHooks || readSettings(root, 'settings.local.json').disableAllHooks) { return 'hooks are turned off in Claude Code settings'; }
        for (const { event, matcher } of HOOK_EVENTS) {
            const wanted = JSON.stringify(hookGroup(matcher));
            if (!(settings.hooks?.[event] ?? []).some((g: any) => JSON.stringify(g) === wanted)) { return `the ${event} hook is missing or out of date`; }
        }
        if (!fs.existsSync(script) || hash(fs.readFileSync(script, 'latin1')) !== hash(fs.readFileSync(__filename, 'latin1'))) {
            return 'the hook script is missing or out of date';
        }
        return undefined;
    } catch (e) { return (e as Error).message; }
}

if (require.main === module) {
    let input: any;
    let root = '';
    try {
        input = JSON.parse(fs.readFileSync(0, 'utf8'));
        root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
        const out = input.hook_event_name === 'PreToolUse'
            ? guard(input.tool_name, input.tool_input)
            : runHook(root, input.hook_event_name, input.session_id);
        process.stdout.write(JSON.stringify(out));
    } catch (e) {
        // Exit code 2 blocks the prompt or tool call, on every Claude Code version.
        const why = `its check crashed (${(e as Error).message})`;
        const note = root && input.hook_event_name === 'UserPromptSubmit' ? logBlock(root, '', why) : '';
        process.stderr.write(`MissionPort BLOCKED: ${why}.${note}`);
        process.exitCode = 2;
    }
}
