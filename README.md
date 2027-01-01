# MissionPort

**Bridge NotebookLM to your developer workspace.**

A VS Code extension that closes the context gap between where you think (NotebookLM) and where you build (VS Code). MissionPort injects structured mission context directly into your AI agent sessions — so every session begins with full awareness of the architecture, constraints, and governance intent behind the work.

---

## The Problem

Every AI coding session starts from zero. The agent doesn't know your project's governance rules, architecture constraints, or the intent behind decisions made in previous sessions. It solves the immediate problem while potentially violating the deeper intent. The code compiles — but the governance fails.

MissionPort closes that gap.

---

## See It Work

AI coding agents will work confidently from outdated rules, because nothing tells them the rules are old. MissionPort checks before each prompt.

![MissionPort refusing a Claude Code prompt after a rule file changed](media/blocked.png)

*Three crops from one screenshot, taken December 24, 2026.*

This is Claude Code on [Continuum](https://github.com/GodSpeed313/Continuum), an AI governance project. I had reviewed its rules, then added one file to `docs/`, where its rules live. The next prompt was refused, and the message named the file: `docs/test.md was added`. When I deleted the file, the block cleared by itself.

There is no override for critical rules. A person has to check them and mark them reviewed.

This proves the agent gets rules a person has checked. It does not prove the agent follows them.

---

## How It Works

MissionPort reads structured context files from a `.missionport/` folder in your workspace and injects them into your agent session using a four-layer format:

| Layer | What It Carries |
| --- | --- |
| **WHY** (Semantic Layer) | The intent behind the rules — not just what's constrained, but why |
| **WHAT** (Constraint Set) | Active constraints, declared states, and forbidden/required behaviors |
| **BOUNDARIES** (Agents & Goals) | Hard behavioral limits for the session — the agent's scope |
| **PRECEDENCE** (@priority) | Critical constraints that cannot be overridden without human authorization |

---

## Current State: v0.2.4

NotebookLM is still a manual step: export what matters as Markdown and put it in `.missionport/`. MissionPort then checks each file and controls what reaches your agent.

| File state | What happens |
| --- | --- |
| Reviewed, nothing changed since, all four layers present | Delivered |
| No critical rules, and never reviewed or a watched file changed | Delivered with a warning |
| Never reviewed, or something changed since, contains `@priority: critical` | **Blocked. There is no override.** |
| The rules file itself changed since its review, with or without the tag | **Blocked** |
| Never reviewed, in a project where another rules file has been | **Blocked** |
| Any layer missing or empty | **Blocked** |

**Commands**

- `Set Active Project`: choose the one project Claude Code receives
- `Connect Claude Code`: load the active project at session start, and refuse prompts while it is blocked. It also offers to keep MissionPort's files out of git
- `Disconnect Claude Code`: remove MissionPort's hooks and script from the project, keeping your rule files, reviews, block log and other hooks
- `Pull Mission Context`: copy one or more projects to the clipboard, for Claude.ai and other chats
- `Mark Reviewed`: record that you checked the rules, and what the project looked like when you did

**Block log**

Each time Claude Code has a prompt refused, MissionPort adds a line to `.missionport/_blocks.csv` with the date, time, project and reason. It never saves what the prompt said. Open the file and fill in the last two columns yourself: whether the block caught something or was just annoying, and a note. Sending a prompt again while it is still blocked adds another line. Blocked clipboard copies are not logged.

**Known limits**

- Blocking stops new prompts in Claude Code until the file is fixed. It cannot interrupt a task already running, and for clipboard use it only stops the copy.
- The RESOLUTION TRACE rule is an instruction to the agent. MissionPort does not detect or enforce it.
- Only changes inside the project folder are seen. A decision made in NotebookLM or in your head doesn't count until it is written into a watched file.
- **Self-approval is much harder, not impossible.** Reviews are signed with a key VS Code keeps in its secret storage, so an edited review doesn't count. Claude Code's editing tools can't touch the review files, and it must ask before changing its own settings. A program running as you could still remove MissionPort. If the hooks, script or key change, the status bar says "Claude Code not protected".
- **Failing closed needs Claude Code 2.1.295 or later.** From that version, a missing script or missing Node.js blocks the prompt. Older versions carry on.
- Reviews belong to one computer. On another machine, run `Mark Reviewed` again.
- A block names the files that changed, not what changed inside them.
- `Mark Reviewed` trusts you. It cannot tell whether you read the file.
- Context for Claude Code must stay under 9,500 characters per project. Longer files are blocked, not cut.
- Only the first folder of a multi-folder workspace is read.

---

## Context File Format

```markdown
---
watch: docs, CLAUDE.md
---
WHY
  The intent behind the rules
WHAT
  - Active constraints
BOUNDARIES
  - Limits for this session
PRECEDENCE (@priority: critical)
  - Rules no agent may override
```

**There is no time limit.** `Mark Reviewed` takes a fingerprint of the watched files and of the context file itself, saved in `.missionport/_reviews.json`. The review holds until one of them changes, and the block names what changed.

`watch:` lists files or folders, separated by commas. Without it, MissionPort watches `docs/` and `CLAUDE.md` if they exist.

---

## Folder Structure

```text
.missionport/
  pi-script.md        <- Grammar spec + milestone status
  continuum.md        <- Loop architecture + human review protocol
  rift.md             <- Intent-to-policy design spec
  creative-os.md      <- North Star declaration + violation types
  melody-maestro.md   <- Active governance rules + dogfood context
  _reviews.json       <- What the project looked like at each review
  _blocks.csv         <- Every refused prompt, for you to rate
  _session.json       <- Active notebook, injection timestamp, agent target
```

---

## Getting Started

**You need:** VS Code 1.90+, Node.js 18+, and Claude Code 2.1.295 or later.

### Install

1. Download the `.vsix` file from the [latest release](https://github.com/GodSpeed313/MissionPort/releases/latest).
2. In VS Code, open **Extensions**, click the **...** menu at the top of the panel, and choose **Install from VSIX...**
3. Pick the file you downloaded. Reload VS Code if it asks.

### Set up a project

1. Open your project folder in VS Code.
2. Add a `.md` file with your rules to a `.missionport/` folder, using the [format above](#context-file-format).
3. Click the rocket icon, right-click your file, and choose **MissionPort: Mark Reviewed**. Read it first.
4. If you have more than one rules file, right-click the one to use and choose **MissionPort: Set Active Project**.
5. Press `Ctrl+Shift+P` (`Cmd+Shift+P` on a Mac) and run **MissionPort: Connect Claude Code**.
6. Start a new Claude Code session in that folder.

After updating the extension, run **Connect Claude Code** again in each project.

### Uninstall

Run **MissionPort: Disconnect Claude Code** in each connected project first, then uninstall the extension. The hooks live in the project, so they keep blocking after the extension is gone.

Already uninstalled? Delete the hooks that mention `claude-hook.cjs` from `.claude/settings.json`, then restart Claude Code.

### Run it from source

```bash
npm install
npm test
```

Press `F5` in VS Code (or **Run > Start Debugging**) to launch the Extension Development Host.

---

## Roadmap

- [ ] Browser extension layer — reads NotebookLM page content and syncs to `.missionport/` folder automatically
- [x] Two-tier staleness enforcement — advisory warning for informational context, hard-fail block for `@priority: critical` constraints
- [x] `_session.json` integration — track injection timestamp and active notebook per session
- [ ] NotebookLM API integration (when available) — `.missionport/` folder becomes a live API cache

---

## Architecture

MissionPort is part of a broader governance stack:

```text
NotebookLM  ->  .missionport/  ->  MissionPort for VS Code (Claude Code)
                               ->  MissionPort for Claude.ai (planning layer)
```

One folder. One source of truth. All AI surfaces read from here.

---

## License

[MIT](LICENSE)
