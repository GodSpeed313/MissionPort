// Keeping MissionPort's files out of git, on this computer only, through .git/info/exclude.
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

function git(root: string, ...args: string[]): string | undefined {
    try {
        return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 });
    } catch { return undefined; }
}

export interface GitPlan { lines: string[]; settingsTracked: boolean }

/** What still needs excluding, or undefined if this isn't a git project. */
export function gitPlan(root: string): GitPlan | undefined {
    const prefix = git(root, 'rev-parse', '--show-prefix');
    if (prefix === undefined) { return undefined; }
    const base = '/' + prefix.replace(/\r?\n$/, '').replace(/[\\*?[\]]/g, '\\$&');
    const ignored = (file: string) => git(root, 'check-ignore', '--no-index', '-q', file) !== undefined;
    const settingsTracked = !!git(root, 'ls-files', '--', '.claude/settings.json')?.trim();
    const lines: string[] = [];
    if (!ignored('.missionport/_reviews.json')) { lines.push(`${base}.missionport/`); }
    if (!settingsTracked && !ignored('.claude/settings.json')) { lines.push(`${base}.claude/settings.json`); }
    return { lines, settingsTracked };
}

export function excludeFromGit(root: string, lines: string[]): void {
    const found = git(root, 'rev-parse', '--git-path', 'info/exclude')?.replace(/\r?\n$/, '');
    if (!found) { throw new Error('could not find this project\'s git folder. Nothing was changed.'); }
    const file = path.resolve(root, found);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    fs.writeFileSync(file, `${before}${before && !before.endsWith('\n') ? '\n' : ''}# MissionPort\n${lines.join('\n')}\n`);
}
