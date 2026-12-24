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

export interface Review { reviewed: string; self: string; files: Record<string, string> }

const SKIP = new Set(['.git', '.missionport', 'node_modules']);

// Line endings are normalized so a Windows checkout doesn't look like a change.
function hash(data: string): string {
    return crypto.createHash('sha256').update(data.replace(/\r\n/g, '\n'), 'latin1').digest('hex').slice(0, 16);
}

function parse(raw: string): { body: string; watch?: string[] } {
    const text = normalize(raw);
    const fm = FRONTMATTER.exec(text);
    const line = fm && /^watch:[ \t]*(.*)$/m.exec(fm[1]);
    const watch = line ? line[1].replace(/^\[|\]$/g, '').split(',').map(w => w.trim().replace(/^["']|["']$/g, '')).filter(Boolean) : undefined;
    return { body: (fm ? text.slice(fm[0].length) : text).trim(), watch };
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

export function evaluate(root: string, name: string, filePath: string, raw: string, review?: Review): MissionFile {
    const { body, watch } = parse(raw);
    const critical = /@priority\s*:?\s*critical/i.test(body);
    const missingLayers = findMissingLayers(body);
    let changes: string[] = [];
    let problem = '';
    let watched = 0;
    if (!review) {
        problem = 'not reviewed yet';
    } else {
        try {
            const now = snapshot(root, watch);
            watched = Object.keys(now).length;
            changes = compare(review.files, now);
            if (review.self !== hash(Buffer.from(body).toString('latin1'))) { changes.unshift(`${name}.md itself changed`); }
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
        status = critical ? 'blocked' : 'warning';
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
    const { body, watch } = parse(fs.readFileSync(path.join(missionDir(root), `${name}.md`), 'utf8'));
    return { reviewed: today(now), self: hash(Buffer.from(body).toString('latin1')), files: snapshot(root, watch) };
}

export function saveReview(root: string, name: string, review: Review): void {
    const next = { ...readReviews(root), [name]: review };
    fs.writeFileSync(path.join(missionDir(root), '_reviews.json'), JSON.stringify(next, null, 2) + '\n');
}

export function updateSession(root: string, patch: Session): void {
    const next = { ...readSession(root), ...patch };
    fs.writeFileSync(path.join(missionDir(root), '_session.json'), JSON.stringify(next, null, 2) + '\n');
}

export function loadMissions(root: string): MissionFile[] {
    const dir = missionDir(root);
    if (!fs.existsSync(dir)) { return []; }
    const reviews = readReviews(root);
    return fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort().map(f => {
        const p = path.join(dir, f);
        const name = path.basename(f, '.md');
        return evaluate(root, name, p, fs.readFileSync(p, 'utf8'), reviews[name]);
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
    hookSpecificOutput?: { hookEventName: string; additionalContext: string };
}

type Delivery = { ok: true; file: MissionFile; block: string } | { ok: false; why: string };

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
        if (file.status === 'blocked') { return { ok: false, why: `${file.name}: ${file.reason}` }; }
        const block = buildBlock([file], now);
        if (block.length > MAX_HOOK_CHARS) {
            return { ok: false, why: `${file.name} is too long (${block.length} characters, limit ${MAX_HOOK_CHARS})` };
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

/**
 * SessionStart loads the rules. UserPromptSubmit stops every prompt while the rules
 * are blocked, and delivers them if they were fixed or changed since the session began.
 */
export function runHook(root: string, event: string, sessionId: string, now = new Date()): HookOutput {
    const d = prepare(root, now);
    if (!d.ok) {
        const message = `MissionPort BLOCKED: ${d.why}. Check the file in VS Code and run Mark Reviewed, then send your prompt again.`;
        if (event === 'UserPromptSubmit') { return { decision: 'block', reason: message }; }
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

/** Adds the hooks to .claude/settings.json content, keeping everything else. Safe to repeat. */
export function addHook(settings: any): any {
    const next = JSON.parse(JSON.stringify(settings ?? {}));
    next.hooks = next.hooks ?? {};
    for (const event of ['SessionStart', 'UserPromptSubmit']) {
        const groups: any[] = next.hooks[event] ?? [];
        if (!JSON.stringify(groups).includes(HOOK_FILE)) {
            groups.push({
                hooks: [{
                    type: 'command',
                    command: 'node',
                    args: ['${CLAUDE_PROJECT_DIR}/.missionport/' + HOOK_FILE],
                    timeout: 15
                }]
            });
        }
        next.hooks[event] = groups;
    }
    return next;
}

export function connectClaude(root: string): void {
    const file = path.join(root, '.claude', 'settings.json');
    let settings = {};
    if (fs.existsSync(file)) {
        try { settings = JSON.parse(normalize(fs.readFileSync(file, 'utf8'))); }
        catch { throw new Error('.claude/settings.json is not valid JSON. Fix it first; nothing was changed.'); }
    }
    const updated = JSON.stringify(addHook(settings), null, 2) + '\n';
    fs.copyFileSync(__filename, path.join(missionDir(root), HOOK_FILE));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, updated);
}

if (require.main === module) {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
    process.stdout.write(JSON.stringify(runHook(root, input.hook_event_name, input.session_id)));
}
