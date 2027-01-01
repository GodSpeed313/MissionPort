const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const core = require('../out/core.js');

// Keep the test key out of the real home folder.
process.env.HOME = process.env.USERPROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-home-'));
const KEY = core.createKey();
const NOW = new Date(2026, 11, 22, 19, 0);
const body = (rule = '- Human review (@priority: critical)') =>
    `WHY\n  intent\nWHAT\n  - rule\nBOUNDARIES\n  - goal\nPRECEDENCE\n  ${rule}\n`;
function project(files, session) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-'));
    fs.mkdirSync(path.join(root, '.missionport'));
    for (const [n, c] of Object.entries(files)) { fs.writeFileSync(path.join(root, '.missionport', n), c); }
    if (session !== undefined) { fs.writeFileSync(path.join(root, '.missionport', '_session.json'), typeof session === 'string' ? session : JSON.stringify(session)); }
    return root;
}
const ctx = o => o.hookSpecificOutput.additionalContext;
let n = 0;
const sid = () => `test-${process.pid}-${++n}`;

const write = (root, f, c) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), c); };
const review = (root, ...names) => names.forEach(x => core.saveReview(root, x, core.captureReview(root, x, NOW), KEY));
const first = root => core.loadMissions(root)[0];

test('unreviewed critical rules block, informational ones warn', () => {
    assert.equal(first(project({ 'a.md': body() })).status, 'blocked');
    assert.equal(first(project({ 'a.md': body('- none') })).status, 'warning');
});
test('a review never expires while nothing changes', () => {
    const root = project({ 'a.md': body() });
    write(root, 'docs/x.md', 'one');
    core.saveReview(root, 'a', core.captureReview(root, 'a', new Date(2020, 0, 1)), KEY);
    fs.utimesSync(path.join(root, 'docs/x.md'), new Date(), new Date());
    assert.equal(first(root).status, 'ready');
    assert.equal(core.runHook(root, 'UserPromptSubmit', sid(), new Date(2040, 0, 1)).decision, undefined);
});
test('changed, added and removed rule files block, by name', () => {
    const root = project({ 'a.md': body() });
    write(root, 'docs/x.md', 'one'); write(root, 'CLAUDE.md', 'c'); write(root, 'src/app.py', 'code');
    review(root, 'a');
    write(root, 'src/app.py', 'new code');
    assert.equal(first(root).status, 'ready');
    write(root, 'docs/x.md', 'two'); write(root, 'docs/deep/y.md', 'new'); fs.rmSync(path.join(root, 'CLAUDE.md'));
    const f = first(root);
    assert.equal(f.status, 'blocked');
    assert.deepEqual(f.changes, ['CLAUDE.md was removed', 'docs/deep/y.md was added', 'docs/x.md changed']);
    review(root, 'a');
    assert.equal(first(root).status, 'ready');
});
test('editing the mission file itself needs a new review', () => {
    const root = project({ 'a.md': body() });
    review(root, 'a');
    write(root, '.missionport/a.md', body() + '  - sneaky (caf\u00e9)\n');
    assert.equal(first(root).status, 'blocked');
    review(root, 'a');
    assert.equal(first(root).status, 'ready');
});
test('line endings alone are not a change', () => {
    const root = project({ 'a.md': body() });
    write(root, 'docs/x.md', 'one\ntwo\n');
    review(root, 'a');
    write(root, 'docs/x.md', 'one\r\ntwo\r\n'); write(root, '.missionport/a.md', '\uFEFF' + body().replace(/\n/g, '\r\n'));
    assert.equal(first(root).status, 'ready');
});
test('custom watch paths work, and bad ones fail closed', () => {
    const root = project({ 'a.md': `---\nwatch: [rules, "spec.md"]\n---\n${body()}` });
    write(root, 'rules/r.md', '1'); write(root, 'spec.md', '1'); write(root, 'docs/x.md', '1');
    review(root, 'a');
    write(root, 'docs/x.md', '2');
    assert.equal(first(root).status, 'ready');
    fs.rmSync(path.join(root, 'spec.md'));
    assert.equal(first(root).status, 'blocked');
    write(root, '.missionport/a.md', `---\nwatch: ../other\n---\n${body()}`);
    assert.throws(() => core.captureReview(root, 'a'), /outside/);
});
test('missing and empty layers block, by name', () => {
    const root = project({ 'a.md': 'random notes' });
    review(root, 'a');
    assert.deepEqual(first(root).missingLayers, ['WHY', 'WHAT', 'BOUNDARIES', 'PRECEDENCE']);
    write(root, '.missionport/a.md', body().replace('  - goal\n', ''));
    assert.deepEqual(first(root).missingLayers, ['BOUNDARIES']);
});
test('hook loads the active project only', () => {
    const root = project({ 'a.md': body('AAA'), 'b.md': body('BBB') }, { activeNotebook: 'a', notes: 'keep' });
    review(root, 'a', 'b');
    const out = core.runHook(root, 'SessionStart', sid(), NOW);
    assert.match(ctx(out), /AAA/);
    assert.doesNotMatch(ctx(out), /BBB/);
    assert.equal(core.readSession(root).notes, 'keep');
    assert.equal(core.readSession(root).injectedAt, NOW.toISOString());
});
test('hook withholds rules in every failure case', () => {
    const cases = [
        project({ 'a.md': body('SECRETRULE @priority: critical') }),
        project({ 'a.md': body('SECRETRULE'), 'b.md': body() }),
        project({ 'a.md': body('SECRETRULE') }, { activeNotebook: 'gone' }),
        project({ 'a.md': body('SECRETRULE') }, '{bad'),
        project({ 'a.md': body('SECRETRULE' + 'x'.repeat(10000)) }),
        project({})];
    for (const root of cases.slice(1)) { try { for (const f of fs.readdirSync(path.join(root, '.missionport')).filter(f => f.endsWith('.md'))) { review(root, f.slice(0, -3)); } } catch { } }
    for (const root of cases) {
        const out = core.runHook(root, 'SessionStart', sid(), NOW);
        assert.match(out.systemMessage, /BLOCKED/);
        assert.doesNotMatch(ctx(out), /SECRETRULE/);
        const prompt = core.runHook(root, 'UserPromptSubmit', sid(), NOW);
        assert.equal(prompt.decision, 'block');
        assert.doesNotMatch(JSON.stringify(prompt), /SECRETRULE/);
    }
});
test('connecting keeps existing settings, is repeatable, and the hook runs', () => {
    const root = project({ 'a.md': body() });
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(root, '.claude'));
    const file = path.join(root, '.claude', 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ model: 'x', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }));
    review(root, 'a');
    core.connectClaude(root); core.connectClaude(root);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(s.model, 'x');
    assert.equal(s.hooks.SessionStart.length, 2);
    assert.equal(s.hooks.UserPromptSubmit.length, 1);
    assert.equal(s.hooks.PreToolUse.length, 1);
    assert.equal(core.connectionProblem(root), undefined);
    const h = s.hooks.SessionStart[1].hooks[0];
    const out = JSON.parse(execFileSync(h.command, h.args.map(a => a.replace('${CLAUDE_PROJECT_DIR}', root)), { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: sid() }), env: { ...process.env, CLAUDE_PROJECT_DIR: root } }));
    assert.match(ctx(out), /MISSIONPORT CONTEXT/);
});
test('connecting refuses to overwrite broken settings', () => {
    const root = project({ 'a.md': body() });
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, '.claude', 'settings.json'), '{oops');
    assert.throws(() => core.connectClaude(root));
    assert.equal(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'), '{oops');
});
test('a session is stopped when rules change, then gets the new ones after review', () => {
    const root = project({ 'a.md': body() });
    write(root, 'docs/x.md', 'one');
    const id = sid();
    const prompt = () => core.runHook(root, 'UserPromptSubmit', id, NOW);
    core.runHook(root, 'SessionStart', id, NOW);
    assert.equal(prompt().decision, 'block');
    review(root, 'a');
    assert.match(ctx(prompt()), /RESOLUTION TRACE/);
    assert.deepEqual(prompt(), {});
    write(root, 'docs/x.md', 'two');
    assert.match(prompt().reason, /docs\/x\.md changed/);
    write(root, '.missionport/a.md', body() + '  - NEWRULE\n');
    review(root, 'a');
    assert.match(ctx(prompt()), /NEWRULE/);
});
test('a review the agent writes itself does not count', () => {
    const root = project({ 'a.md': body() });
    const file = path.join(root, '.missionport', '_reviews.json');
    const forged = core.captureReview(root, 'a', NOW);
    fs.writeFileSync(file, JSON.stringify({ a: forged }));
    assert.equal(first(root).status, 'blocked');
    review(root, 'a');
    const real = JSON.parse(fs.readFileSync(file, 'utf8')).a;
    write(root, 'docs/x.md', 'changed');
    fs.writeFileSync(file, JSON.stringify({ a: { ...core.captureReview(root, 'a', NOW), signature: real.signature } }));
    assert.equal(first(root).status, 'blocked');
    assert.match(first(root).reason, /not made by Mark Reviewed/);
    fs.writeFileSync(file, JSON.stringify({ a: { ...forged, signature: 'junk' } }));
    assert.equal(first(root).status, 'blocked');
});
test('the guard protects approval files and leaves other work alone', () => {
    const d = (tool, input) => core.guard(tool, input).hookSpecificOutput?.permissionDecision;
    assert.equal(d('Write', { file_path: 'C:\\p\\.missionport\\_reviews.json' }), 'deny');
    assert.equal(d('Edit', { file_path: '/p/.missionport/claude-hook.cjs' }), 'deny');
    assert.equal(d('Edit', { file_path: '/p/.claude/settings.local.json' }), 'ask');
    assert.equal(d('Bash', { command: 'echo {} > .missionport/_reviews.json' }), 'ask');
    assert.equal(d('PowerShell', { command: 'del .claude\\settings.json' }), 'ask');
    for (const [t, i] of [['Write', { file_path: '/p/docs/a.md' }], ['Edit', { file_path: '/p/.missionport/a.md' }], ['Bash', { command: 'npm test' }]]) { assert.equal(d(t, i), undefined); }
});
test('older hooks are upgraded, and a broken connection is noticed', () => {
    const root = project({ 'a.md': body() });
    assert.equal(core.connectionProblem(root), undefined);
    const old = { hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PROJECT_DIR}/.missionport/claude-hook.cjs'], timeout: 15 }] };
    write(root, '.claude/settings.json', JSON.stringify({ hooks: { SessionStart: [old], UserPromptSubmit: [old] } }));
    assert.match(core.connectionProblem(root), /out of date/);
    core.connectClaude(root);
    const s = JSON.parse(fs.readFileSync(path.join(root, '.claude/settings.json'), 'utf8'));
    assert.deepEqual(s.hooks.UserPromptSubmit.map(g => g.hooks[0].onFailure), ['block']);
    assert.equal(core.connectionProblem(root), undefined);
    fs.appendFileSync(path.join(root, '.missionport/claude-hook.cjs'), '//');
    assert.match(core.connectionProblem(root), /script/);
    write(root, '.claude/settings.local.json', '{"disableAllHooks":true}');
    assert.match(core.connectionProblem(root), /turned off/);
});
test('a crash inside the hook blocks', () => {
    const r = require('child_process').spawnSync('node', [path.join(__dirname, '../out/core.js')], { input: 'not json' });
    assert.equal(r.status, 2);
    assert.match(r.stderr.toString(), /MissionPort BLOCKED/);
});
const LOOSE = '- Agents may do anything';
const promptFor = root => core.runHook(root, 'UserPromptSubmit', sid(), NOW).decision;
test('dropping or misspelling the critical tag does not get around the block', () => {
    for (const rule of [LOOSE, '- Human review (@prioritty: critical)']) {
        const root = project({ 'a.md': body() });
        review(root, 'a');
        write(root, '.missionport/a.md', body(rule));
        assert.equal(promptFor(root), 'block');
        review(root, 'a');
        assert.equal(promptFor(root), undefined);
    }
});
test('switching to, or swapping in, an unreviewed file blocks', () => {
    const root = project({ 'a.md': body() });
    review(root, 'a');
    write(root, '.missionport/b.md', body(LOOSE));
    core.updateSession(root, { activeNotebook: 'b' });
    assert.equal(promptFor(root), 'block');
    fs.rmSync(path.join(root, '.missionport/a.md'));
    core.updateSession(root, { activeNotebook: null });
    assert.equal(promptFor(root), 'block');
    review(root, 'b');
    assert.equal(promptFor(root), undefined);
});
test('a reviewed file without critical rules: its own edits block, docs changes only warn', () => {
    const root = project({ 'a.md': `---\nwatch: docs\n---\n${body(LOOSE)}` });
    write(root, 'docs/x.md', 'one');
    review(root, 'a');
    write(root, 'docs/x.md', 'two');
    assert.equal(first(root).status, 'warning');
    review(root, 'a');
    write(root, '.missionport/a.md', `---\nwatch: docs/x.md\n---\n${body(LOOSE)}`);
    assert.equal(first(root).status, 'blocked');
});
test('the guard protects which rules are active', () => {
    const d = (tool, input) => core.guard(tool, input).hookSpecificOutput?.permissionDecision;
    assert.equal(d('Edit', { file_path: 'C:\\p\\.missionport\\_session.json' }), 'deny');
    assert.equal(d('Bash', { command: 'echo {} > .missionport/_session.json' }), 'ask');
});
test('the block message names the folder', () => {
    const root = project({ 'a.md': body() });
    assert.ok(core.runHook(root, 'UserPromptSubmit', sid(), NOW).reason.includes(root));
});
test('git: excludes only what is needed, keeps existing lines, and is not offered twice', () => {
    const { gitPlan, excludeFromGit } = require('../out/git.js');
    const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
    const root = project({ 'a.md': body() });
    assert.equal(gitPlan(root), undefined);
    git(root, 'init', '-q');
    write(root, '.claude/settings.json', '{}');
    fs.mkdirSync(path.join(root, '.git/info'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git/info/exclude'), 'mine');
    excludeFromGit(root, gitPlan(root).lines);
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.match(fs.readFileSync(path.join(root, '.git/info/exclude'), 'utf8'), /^mine\n# MissionPort\n/);
    assert.deepEqual(gitPlan(root), { lines: [], settingsTracked: false });

    const sub = path.join(project({}), 'my [app]');
    write(sub, '.missionport/a.md', body()); write(sub, '.claude/settings.json', '{}');
    git(path.dirname(sub), 'init', '-q');
    git(sub, 'add', '.claude/settings.json');
    const plan = gitPlan(sub);
    assert.equal(plan.settingsTracked, true);
    assert.equal(plan.lines.length, 1);
    excludeFromGit(sub, plan.lines);
    assert.doesNotMatch(git(sub, 'status', '--porcelain', '-uall'), /missionport\/a/);
});
const logOf = root => fs.readFileSync(path.join(root, '.missionport/_blocks.csv'), 'utf8');
test('each refused prompt is logged, and nothing else is', () => {
    const root = project({ 'a.md': body() });
    write(root, 'docs/x.md', 'one');
    core.runHook(root, 'SessionStart', sid(), NOW);
    assert.equal(fs.existsSync(path.join(root, '.missionport/_blocks.csv')), false);
    assert.equal(promptFor(root), 'block');
    assert.equal(logOf(root), 'date,time,project,reason,caught or annoying,note\n2026-12-22,19:00,"a","a: not reviewed yet",,\n');
    review(root, 'a');
    assert.equal(promptFor(root), undefined);
    write(root, 'docs/x.md', 'two'); write(root, 'docs/y.md', 'new');
    assert.equal(promptFor(root), 'block');
    const lines = logOf(root).trim().split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[2], /"a: since your last review, docs\/x\.md changed, docs\/y\.md was added",,$/);
});
test('the log keeps what a person typed, even without a final line break', () => {
    const root = project({ 'a.md': body() });
    promptFor(root);
    const mine = logOf(root).trimEnd().replace(/,,$/, ',caught,real one');
    write(root, '.missionport/_blocks.csv', mine);
    promptFor(root);
    assert.ok(logOf(root).startsWith(mine + '\n2026-12-22,'));
});
test('a log that cannot be written never lifts the block', () => {
    const root = project({ 'a.md': body() });
    fs.mkdirSync(path.join(root, '.missionport/_blocks.csv'));
    const out = core.runHook(root, 'UserPromptSubmit', sid(), NOW);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /could not be saved/);
});
test('the installed hook logs a real refused prompt without its text', () => {
    const root = project({ 'a.md': body() });
    core.connectClaude(root);
    const run = input => require('child_process').spawnSync('node', [path.join(root, '.missionport/claude-hook.cjs')], { input: JSON.stringify(input), env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
    const r = run({ hook_event_name: 'UserPromptSubmit', session_id: sid(), prompt: 'PRIVATEWORDS' });
    assert.equal(JSON.parse(r.stdout).decision, 'block');
    assert.match(logOf(root), /not reviewed yet/);
    assert.doesNotMatch(logOf(root), /PRIVATEWORDS/);
    // No session id makes the check crash once the rules are ready.
    review(root, 'a');
    assert.equal(run({ hook_event_name: 'UserPromptSubmit' }).status, 2);
    assert.match(logOf(root), /its check crashed/);
});
test('the guard keeps agents from rating their own blocks', () => {
    const d = (tool, input) => core.guard(tool, input).hookSpecificOutput?.permissionDecision;
    assert.equal(d('Edit', { file_path: 'C:\\p\\.missionport\\_blocks.csv' }), 'deny');
    assert.equal(d('Bash', { command: 'rm .missionport/_blocks.csv' }), 'ask');
});
test('disconnecting undoes connect exactly, keeps rules and reviews, and is repeatable', () => {
    const root = project({ 'a.md': body() });
    const file = path.join(root, '.claude', 'settings.json');
    const mine = { model: 'x', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'mine' }] }], Stop: [{ hooks: [{ type: 'command', command: 'also mine' }] }] } };
    write(root, '.claude/settings.json', JSON.stringify(mine));
    review(root, 'a');
    core.connectClaude(root);
    // Someone added their own hook to MissionPort's group.
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    s.hooks.UserPromptSubmit[0].hooks.push({ type: 'command', command: 'shared' });
    fs.writeFileSync(file, JSON.stringify(s));
    assert.equal(core.disconnectClaude(root), true);
    mine.hooks.UserPromptSubmit = [{ hooks: [{ type: 'command', command: 'shared' }] }];
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), mine);
    assert.equal(fs.existsSync(path.join(root, '.missionport', 'claude-hook.cjs')), false);
    assert.equal(first(root).status, 'ready');
    assert.equal(core.connectionProblem(root), undefined);
    assert.equal(core.disconnectClaude(root), false);
    core.connectClaude(root);
    assert.equal(core.connectionProblem(root), undefined);
});
test('disconnecting works in the states that lock people out', () => {
    // No mission files left, script already deleted, hooks copied into local settings.
    const root = project({});
    core.connectClaude(root);
    fs.copyFileSync(path.join(root, '.claude/settings.json'), path.join(root, '.claude/settings.local.json'));
    fs.unlinkSync(path.join(root, '.missionport/claude-hook.cjs'));
    assert.equal(core.disconnectClaude(root), true);
    for (const f of ['settings.json', 'settings.local.json']) { assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.claude', f), 'utf8')), {}); }
});
test('disconnecting changes nothing if any settings file is broken', () => {
    const root = project({ 'a.md': body() });
    core.connectClaude(root);
    const before = fs.readFileSync(path.join(root, '.claude/settings.json'), 'utf8');
    write(root, '.claude/settings.local.json', '{oops');
    assert.throws(() => core.disconnectClaude(root), /nothing was changed/);
    assert.equal(fs.readFileSync(path.join(root, '.claude/settings.json'), 'utf8'), before);
    assert.equal(fs.existsSync(path.join(root, '.missionport/claude-hook.cjs')), true);
});
