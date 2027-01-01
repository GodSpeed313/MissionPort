import * as vscode from 'vscode';
import * as core from './core';
import { excludeFromGit, gitPlan } from './git';

function root(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

interface State { files: core.MissionFile[]; active?: core.MissionFile; error?: string; connection?: string }

const KEY = 'missionport.reviewKey';
let secrets: vscode.SecretStorage;
let publicKey: string | undefined;

function load(): State {
    const r = root();
    if (!r) { return { files: [] }; }
    try {
        // '' means no key yet, so nothing can count as reviewed.
        const files = core.loadMissions(r, publicKey ?? '');
        let connection = core.connectionProblem(r);
        if (!connection && publicKey && core.readPublicKey() !== publicKey) { connection = 'the review key on disk was changed; run Mark Reviewed to restore it'; }
        return { files, active: core.findActive(files, core.readSession(r)), connection };
    } catch (e) {
        return { files: [], error: (e as Error).message };
    }
}

export async function activate(context: vscode.ExtensionContext) {
    secrets = context.secrets;
    const saved = await secrets.get(KEY);
    publicKey = saved ? core.publicKeyOf(saved) : undefined;

    const provider = new MissionPortProvider();
    const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    bar.command = 'missionport.setActive';

    const refresh = () => { provider.refresh(); updateStatusBar(bar); };
    const command = (id: string, run: (item?: MissionItem) => unknown) =>
        vscode.commands.registerCommand(id, async (item?: MissionItem) => {
            try { await run(item); }
            catch (e) { vscode.window.showErrorMessage(`MissionPort: ${(e as Error).message}`); }
            refresh();
        });

    // Any project file may be a watched rule file, so re-check shortly after edits settle.
    let pending: NodeJS.Timeout | undefined;
    const changed = (uri: vscode.Uri) => {
        if (/[\\/](node_modules|\.git)[\\/]/.test(uri.fsPath)) { return; }
        clearTimeout(pending);
        pending = setTimeout(refresh, 500);
    };
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    watcher.onDidChange(changed);
    watcher.onDidCreate(changed);
    watcher.onDidDelete(changed);

    context.subscriptions.push(
        bar, watcher, { dispose: () => clearTimeout(pending) },
        vscode.window.registerTreeDataProvider('missionport.notebooks', provider),
        command('missionport.refresh', () => undefined),
        command('missionport.injectContext', pullContext),
        command('missionport.setActive', setActive),
        command('missionport.markReviewed', markReviewed),
        command('missionport.connectClaude', connectClaude),
        command('missionport.disconnectClaude', disconnectClaude)
    );
    refresh();
}

function updateStatusBar(bar: vscode.StatusBarItem) {
    const { files, active, error, connection } = load();
    bar.backgroundColor = undefined;
    if (error) {
        bar.text = '$(error) MissionPort: settings error';
        bar.tooltip = error;
    } else if (files.length && connection) {
        bar.text = '$(error) MissionPort: Claude Code not protected';
        bar.tooltip = `${connection}.`;
    } else if (!files.length) {
        bar.text = '$(rocket) MissionPort: No context';
        bar.tooltip = 'Add .md files to the .missionport/ folder';
    } else if (!active) {
        bar.text = '$(warning) MissionPort: Pick active project';
        bar.tooltip = 'Claude Code gets the active project only';
    } else {
        const icon = { ready: 'rocket', warning: 'warning', blocked: 'error' }[active.status];
        bar.text = `$(${icon}) MissionPort: ${active.name}${active.status === 'ready' ? '' : ` (${active.status})`}`;
        bar.tooltip = `${active.reason}. Click to change the active project.`;
    }
    if (root()) { bar.tooltip += `\nFolder: ${root()}`; }
    bar.command = connection && files.length ? 'missionport.connectClaude' : 'missionport.setActive';
    if (error || (files.length && connection) || active?.status === 'blocked') {
        bar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else if (active?.status === 'warning') {
        bar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
    bar.show();
}

function requireFiles(): { root: string; state: State } {
    const r = root();
    const state = load();
    if (state.error) { throw new Error(state.error); }
    if (!r || !state.files.length) {
        throw new Error('No context files found. Add .md files to the .missionport/ folder in your workspace.');
    }
    return { root: r, state };
}

const toPick = (f: core.MissionFile) => ({ label: f.name, description: f.status, detail: f.reason, file: f });

/** Clipboard route, for Claude.ai and other chats. */
async function pullContext() {
    const { root: r, state } = requireFiles();
    let files = state.files;
    if (files.length > 1) {
        const picked = await vscode.window.showQuickPick(
            files.map(f => ({ ...toPick(f), picked: f.name === state.active?.name })),
            { canPickMany: true, placeHolder: 'Which projects should this session know about?' });
        if (!picked?.length) { return; }
        files = picked.map(p => p.file);
    }
    const blocked = files.filter(f => f.status === 'blocked');
    if (blocked.length) {
        const choice = await vscode.window.showErrorMessage(
            `MissionPort blocked this pull. ${blocked.map(f => `${f.name}: ${f.reason}`).join('; ')}. Nothing was copied.`,
            'Open File');
        if (choice) { await vscode.window.showTextDocument(vscode.Uri.file(blocked[0].filePath)); }
        return;
    }
    await vscode.env.clipboard.writeText(core.buildBlock(files));
    core.updateSession(r, { injectedAt: new Date().toISOString(), agentTarget: 'clipboard' });
    const names = files.map(f => f.name).join(', ');
    const warned = files.filter(f => f.status === 'warning');
    if (warned.length) {
        vscode.window.showWarningMessage(`MissionPort: Copied ${names}, but check ${warned.map(f => `${f.name} (${f.reason})`).join(', ')}.`);
    } else {
        vscode.window.showInformationMessage(`MissionPort: Copied ${names}. Paste it into your session.`);
    }
}

async function chooseOne(item: MissionItem | undefined, placeHolder: string): Promise<core.MissionFile | undefined> {
    const { state } = requireFiles();
    if (item?.file) { return state.files.find(f => f.name === item.file!.name); }
    return (await vscode.window.showQuickPick(state.files.map(toPick), { placeHolder: `${placeHolder} Folder: ${root()}` }))?.file;
}

async function setActive(item?: MissionItem) {
    const file = await chooseOne(item, 'Which project is Claude Code working on?');
    if (file) { core.updateSession(root()!, { activeNotebook: file.name }); }
}

async function markReviewed(item?: MissionItem) {
    const file = await chooseOne(item, 'Which file did you review?');
    if (!file) { return; }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file.filePath));
    await vscode.window.showTextDocument(doc);
    if (doc.isDirty) { throw new Error(`Save ${file.name}.md first, then mark it reviewed.`); }
    const review = core.captureReview(root()!, file.name);
    const changes = file.changes.length ? `Since your last review:\n${file.changes.slice(0, 15).join('\n')}${file.changes.length > 15 ? `\nand ${file.changes.length - 15} more` : ''}\n\n` : '';
    const ok = await vscode.window.showWarningMessage(
        `Mark ${file.name} as reviewed?`,
        { modal: true, detail: `Folder: ${root()}\n\n${changes}Only do this if you checked the rules still hold. Agents will treat them as current until a watched file changes.` },
        'I checked it');
    if (!ok) { return; }
    let key = await secrets.get(KEY);
    if (!key) {
        key = core.createKey();
        await secrets.store(KEY, key);
    }
    core.saveReview(root()!, file.name, review, key);
    publicKey = core.publicKeyOf(key);
}

async function offerGitExclude(r: string) {
    const plan = gitPlan(r);
    if (!plan) { return; }
    if (plan.lines.length) {
        const yes = 'Keep out of git';
        const choice = await vscode.window.showInformationMessage(
            'Keep MissionPort\'s files out of git?',
            { modal: true, detail: `Folder: ${r}\n\nYour approvals only work on this computer, and some of these files change every session. This adds the lines below to .git/info/exclude, which stays on this computer:\n\n${plan.lines.join('\n')}` },
            yes);
        if (choice === yes) { excludeFromGit(r, plan.lines); }
    }
    if (plan.settingsTracked) {
        vscode.window.showWarningMessage('MissionPort: .claude/settings.json is already in git, so its new hooks will show up as a change. If you commit it, Claude Code will refuse prompts for anyone who doesn\'t have MissionPort set up.');
    }
}

async function connectClaude() {
    const { root: r } = requireFiles();
    const ok = await vscode.window.showInformationMessage(
        'Connect MissionPort to Claude Code in this project?',
        { modal: true, detail: `Folder: ${r}\n\nThis adds three hooks to .claude/settings.json and a script at .missionport/${core.HOOK_FILE}. While the active file is blocked, Claude Code will refuse prompts in this project. It also stops Claude Code from editing its own approvals. Node.js must be installed.` },
        'Connect');
    if (!ok) { return; }
    core.connectClaude(r);
    await offerGitExclude(r);
    vscode.window.showInformationMessage('MissionPort: Connected. Start a new Claude Code session in this folder to load the active project.');
}

/** Works without mission files, so a project can always be unblocked. */
async function disconnectClaude() {
    const r = root();
    if (!r) { throw new Error('Open the project folder first.'); }
    const ok = await vscode.window.showWarningMessage(
        'Disconnect MissionPort from Claude Code in this project?',
        { modal: true, detail: `Folder: ${r}\n\nClaude Code will stop getting your rules here, and nothing will block it when they are out of date. Your rule files, reviews, block log and other hooks are kept.` },
        'Disconnect');
    if (!ok) { return; }
    vscode.window.showInformationMessage(core.disconnectClaude(r)
        ? 'MissionPort: Disconnected. Restart any open Claude Code sessions in this folder.'
        : 'MissionPort: Claude Code was not connected in this project.');
}

class MissionPortProvider implements vscode.TreeDataProvider<MissionItem> {
    private changed = new vscode.EventEmitter<MissionItem | undefined>();
    readonly onDidChangeTreeData = this.changed.event;

    refresh() { this.changed.fire(undefined); }
    getTreeItem(element: MissionItem) { return element; }
    getChildren(): MissionItem[] {
        const { files, active, error } = load();
        if (error) { return [new MissionItem(error)]; }
        if (!files.length) { return [new MissionItem('No context files found')]; }
        return files.map(f => new MissionItem(f.name, f, f.name === active?.name));
    }
}

class MissionItem extends vscode.TreeItem {
    constructor(label: string, public readonly file?: core.MissionFile, active = false) {
        super(label, vscode.TreeItemCollapsibleState.None);
        if (!file) {
            this.iconPath = new vscode.ThemeIcon('info');
            return;
        }
        const [icon, color] = {
            ready: ['check', 'testing.iconPassed'],
            warning: ['warning', 'problemsWarningIcon.foreground'],
            blocked: ['error', 'problemsErrorIcon.foreground']
        }[file.status];
        this.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
        this.description = `${active ? 'active, ' : ''}${file.status}`;
        this.tooltip = file.reason;
        this.contextValue = 'mission';
        this.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(file.filePath)] };
    }
}

export function deactivate() { }
