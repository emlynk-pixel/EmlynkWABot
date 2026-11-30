# Claude Code Token Usage Viewer

**Purpose:** a beginner guide to the small tool that shows how many tokens Claude Code uses in this project, how it was set up, and how to set it up on another PC. It is developer tooling. It is not part of the product.

Based on the files on the `chore/claude-agent-setup` branch (2026-11-30): `.claude/scripts/token-usage.mjs` and `.vscode/tasks.json`. Only features that exist in those files are described.

## 1. What it does and why it is useful

Every time you ask Claude Code something, it sends and receives "tokens" (small pieces of text). Claude Code can also start helper agents (for example the backend or frontend specialist), and each agent uses tokens too.

The viewer is one script. It reads the log files Claude Code already writes on your PC and shows:

- the tokens used by your **current prompt**, split by main session and by each agent
- a live table that updates by itself while Claude works
- a saved history, one Markdown file per month

It helps you to:

- see which agent used the most tokens
- notice when one prompt becomes very expensive
- keep a record of past prompts, even after Claude Code deletes its old logs

The script **only reads** the Claude Code logs. It never changes them. The only files it writes are the history files (section 6).

## 2. Requirements

1. **Node.js 22 or newer.** This is the version the project uses (see `engines` in `package.json`). The script uses only built-in Node features. You do not run `npm install` for it.
2. **Claude Code**, used at least once in this project folder. Without a log file there is nothing to show.
3. **VS Code**, only for the automatic start (section 3, steps 3 and 4). The script itself also works from any terminal.
4. The branch that contains the files. They are only on `chore/claude-agent-setup` (see section 8).

## 3. How it was set up

### Step 1: the script

1. The script lives at `.claude/scripts/token-usage.mjs`.
2. It finds your Claude Code logs by itself. They are in your user folder, under `.claude/projects/`, in a sub-folder named after the project path (every character that is not a letter or digit is replaced by `-`).
3. Inside that folder, each session has:
   - one main log file named `<session id>.jsonl`
   - agent logs in `<session id>/subagents/agent-*.jsonl`, with a small `.meta.json` file next to each
4. Run `node .claude/scripts/token-usage.mjs --help` to see the options.

### Step 2: watch mode

1. Watch mode is the `--watch` option. It redraws the table every 3 seconds, and sooner when a log file changes.
2. It follows the session that was written to most recently. If you start another session, it switches by itself. Use `--session <id>` to stay on one session.
3. It reads only the new lines added to the logs, so it stays light.

### Step 3: the VS Code task that starts it automatically

The file `.vscode/tasks.json` holds one task named **Claude token usage (watch)**. It does these things:

1. Runs `node .claude/scripts/token-usage.mjs --watch` in the project folder.
2. Starts by itself when you open the folder (`"runOn": "folderOpen"`).
3. Runs in the background in its own terminal panel called `token-usage`.
4. Does not take focus away from what you are typing (`"focus": false`).

### Step 4: allow automatic tasks

VS Code does not run tasks on folder open until you allow it. This is a safety rule. The permission is stored on your PC, not in the repository, so you must do it once on every PC.

1. Open the project folder in VS Code.
2. If asked, choose **Trust** for the folder (Workspace Trust). Automatic tasks do not run in an untrusted folder.
3. Press `Ctrl+Shift+P` and run **Tasks: Manage Automatic Tasks in Folder**.
4. Choose **Allow Automatic Tasks in Folder**.
5. Close the folder and open it again. The `token-usage` panel should appear.

The menu names can differ a little between VS Code versions. If the task still does not start, run it by hand: `Ctrl+Shift+P`, then **Tasks: Run Task**, then **Claude token usage (watch)**.

## 4. How to use it

Run these from the project root.

| What you want | Command |
|---|---|
| Live view (what the VS Code task runs) | `node .claude/scripts/token-usage.mjs --watch` |
| Live view of one session only | `node .claude/scripts/token-usage.mjs --watch --session <id or first letters of the id>` |
| Slower or faster refresh (1 to 120 seconds) | `node .claude/scripts/token-usage.mjs --watch --interval 5` |
| Full text report of the latest session | `node .claude/scripts/token-usage.mjs` |
| Same, for another session | `node .claude/scripts/token-usage.mjs --session <id>` |
| Same report as CSV | `node .claude/scripts/token-usage.mjs --csv` |
| Save all prompts of a session to the history files | `node .claude/scripts/token-usage.mjs --save-md` |

Press `Ctrl+C` to stop watch mode.

Display options (environment variables):

- `NO_COLOR=1` turns colours off.
- `TOKEN_WATCH_ASCII=1` uses plain `+ - |` borders instead of box characters. The script also switches to this by itself when the terminal cannot show box characters.

### Sample output

This is an example with made-up data. Colours are not shown. "done" is green, "running" is yellow, "unknown" is grey, the Total column and TOTAL row are bold, and Cache read is dim.

```
┌─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ Session a1b2c3d4                                                                                                          Time 14:05:09 │
│ Prompt 3/3  "Example prompt title"                                                                                                      │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
┌─────────────────────┬──────────┬────────────┬─────────┬──────────┬───────┬─────────────┬────────────┬────────┬────────┬─────────────────┐
│ Task                │ Agent    │ Model      │ Status  │ Requests │ Input │ Cache write │ Cache read │ Output │  Total │ Share           │
├─────────────────────┼──────────┼────────────┼─────────┼──────────┼───────┼─────────────┼────────────┼────────┼────────┼─────────────────┤
│ Main work           │ -        │ sonnet-5-5 │ -       │        5 │    10 │       21.4k │     150.2k │   1.8k │ 173.4k │  69.0% ██████░░ │
│ Check the API code  │ backend  │ sonnet-5-5 │ done    │        4 │     8 │       15.0k │      30.0k │   1.1k │  46.1k │  18.4% █░░░░░░░ │
│ Check the form page │ frontend │ sonnet-5-5 │ running │        3 │     6 │       10.5k │      20.3k │    900 │  31.7k │  12.6% █░░░░░░░ │
├─────────────────────┼──────────┼────────────┼─────────┼──────────┼───────┼─────────────┼────────────┼────────┼────────┼─────────────────┤
│ TOTAL               │          │            │         │       12 │    24 │       46.9k │     200.5k │   3.8k │ 251.2k │ 100.0% ████████ │
└─────────────────────┴──────────┴────────────┴─────────┴──────────┴───────┴─────────────┴────────────┴────────┴────────┴─────────────────┘
┌─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ Agents: 2 this prompt (1 running · 1 done · 0 unknown)                                                                                  │
│ Data problems: none · * partial, n/a no data · Ctrl+C quits                                                                             │
│ Cache write: text saved for reuse. Cache read: saved text reused at a lower cost.                                                       │
│ History: .claude/token-history/2026-11.md - 1 saved, last 14:04:51                                                                      │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

The view has three parts: the header (session, prompt title, time), the usage table, and the summary box. The summary box also shows the one-line explanation of cache write and cache read.

On a narrow panel (less than about 120 characters wide) the table shows only **Task, Status, Output, Total and Share**. Make the panel wider to see all columns. Rows never wrap.

## 5. What each column means

| Column | Meaning |
|---|---|
| Task | The description of the agent. The first row, `main session`, is Claude's own work. An agent started by another agent starts with `+`. |
| Agent | The agent type. The prefix `emlynk-` and the ending `-specialist` are removed to save space. The main session shows `-`. |
| Model | The Claude model that did the work. The prefix `claude-` is removed. |
| Status | `done`, `running`, `unknown`, `failed` or `killed`. See below. |
| Requests | How many requests were sent to the model. Each request is counted once. |
| Input | New input tokens that were not taken from the cache. |
| Cache write | Tokens saved into the cache so they can be reused later. |
| Cache read | Tokens reused from the cache. This number is often the biggest, and it is cheaper than new input. |
| Output | Tokens that Claude wrote. |
| Total | Input + Cache write + Cache read + Output. |
| Share | The row's Total as a percentage of the prompt TOTAL, with a small bar. |

Numbers are shortened in the live view (`196.8k` means 196,800, `1.2M` means 1,200,000). The text report, the CSV and the history files keep the exact numbers.

A `*` after a number means some requests had missing usage data, so the number may be too low. `n/a` means there is no data at all. Missing data is never shown as 0.

**Status rules:**

- `done`: Claude Code reported the agent as finished.
- `failed` or `killed`: Claude Code reported that.
- `running`: not finished, and its log file changed in the last 90 seconds.
- `unknown`: the script cannot tell for sure. This is shown instead of guessing.

### Why the agent figure can differ from the Agent map

Claude Code stores its own "total tokens" figure for each agent. The text report shows it as `harness-reported totalTokens`, and the CSV has a `reported_total_tokens` column. That figure is **not** a sum of the requests. The viewer adds the four numbers of every request itself (input, cache write, cache read and output). The two figures are therefore different measurements and will not match. Use one of them consistently when you compare. The viewer's Total is the one that follows the counting rules in the script header.

How each prompt is counted:

- Each request is counted once, even when the log repeats it.
- A prompt is a message you typed. Everything Claude and its agents do until your next message belongs to that prompt. This includes background agents that finish later.

## 6. Where the data is stored and how long it is kept

| Data | Where | How long |
|---|---|---|
| Claude Code logs (the source) | In your user folder: `.claude/projects/<project folder name>/` | Controlled by Claude Code, not by this script. Claude Code can delete old logs by its own clean-up rule (see its `cleanupPeriodDays` setting). The viewer never deletes them. |
| Saved history | `.claude/token-history/YYYY-MM.md` in the project folder. The month is the local date of the prompt. | Kept until you delete the files. The script never removes an entry. Entries stay even after their logs are gone. |

What happens to the history:

1. **Automatic save in watch mode.** A prompt is saved when its work is finished: no agent is still running. For the newest prompt, the log must also be quiet for 30 seconds.
2. **Updates.** If more usage arrives later for a saved prompt, for example from a background agent, the same entry is updated. It is never added twice. An entry is only replaced by a newer one with at least as many tokens.
3. **Manual save.** `--save-md` saves every prompt of a session. Run it again at any time. It adds what is missing and changes nothing else.
4. **Two watchers at once.** The script uses a lock file (`.claude/token-history/.lock`) and replaces the file in one step, so two windows or two commands do not damage the file.
5. **What an entry holds:** the local date and time, the session id, a short title, a table (task, agent type, model, input, cache write, cache read, output, total) and the prompt total. The numbers are exact.
6. **What it does not hold:** the full prompt text or any secret. Only a title of at most 60 characters is saved, and common secret patterns (passwords, keys, tokens, long random strings, e-mail addresses) are removed. This check is pattern based, so do not rely on it for secrets. Never type a secret into a prompt.

## 7. Troubleshooting and limitations

### Troubleshooting

1. **The `token-usage` panel does not appear when the folder opens.**
   1. Check that the folder is trusted.
   2. Do the steps in section 3, step 4.
   3. Check that `node` works: run `node -v` in a terminal.
   4. Run the task by hand with **Tasks: Run Task**.
2. **"No transcript folder for this project".** Claude Code has not been used in this folder on this PC yet, or the project is in a different folder. Use Claude Code once, or pass `--project-dir <folder>`.
3. **"No session transcripts yet - waiting...".** The log folder exists but is empty. Send a prompt in Claude Code.
4. **Strange characters instead of borders.** Use `TOKEN_WATCH_ASCII=1`.
5. **Only five columns are shown.** The panel is too narrow. Make it wider.
6. **No colours.** `NO_COLOR` is set, or the output is not a terminal.
7. **"History: save failed, will retry" or "locked by another process".** Another copy of the script is writing. Wait a few seconds. It retries by itself. If a crash left a `.lock` file, the script ignores it after 30 seconds. You can also delete it.
8. **Nothing is saved yet.** The prompt is not finished. An agent is still running, or the log changed in the last 30 seconds. Or run `--save-md`.
9. **"Session not found" or "Ambiguous session prefix".** Use more letters of the session id. The session list is the file names in the log folder.
10. **Status shows `unknown`.** The agent's `.meta.json` file is missing, or the agent stopped writing without a "finished" mark. This is expected sometimes.

### Limitations

1. The numbers are **tokens, not money**. The script has no prices.
2. It only counts what the logs contain. The newest requests of a running session may not be written yet.
3. A prompt is recognised from the log. In unusual logs, the script may show `(before first prompt)` or `(agents with unknown parent)` groups.
4. Status is a best guess from the log files (section 5).
5. The live view shows the **current prompt only**. Older prompts are in the text report and in the history.
6. Watch mode follows the most recently active session, so another Claude Code window can take over the view. Use `--session` to stay on one.
7. The history is per PC. It is not shared between PCs.
8. If the logs are deleted by Claude Code, old prompts cannot be saved afterwards. Only entries already saved remain.

## 8. Setting it up on another PC

### Which files do not arrive with `git pull`

The tool is only tracked on the branch `chore/claude-agent-setup`. The `.gitignore` of the other branches lists `.claude/` and `CLAUDE.md` as "tracked only on chore/claude-agent-setup". Pulling `main`, `dev` or `docs/restructure` will **not** give you these files.

| File or folder | In git? | Note |
|---|---|---|
| `.claude/scripts/token-usage.mjs` | Only on `chore/claude-agent-setup` | The viewer itself |
| `.vscode/tasks.json` | Only on `chore/claude-agent-setup` | The auto-start task |
| `.claude/settings.json`, `.claude/agents/*`, `CLAUDE.md` | Only on `chore/claude-agent-setup` | Claude Code setup, not needed by the viewer |
| `.claude/token-history/` | **No (ignored)** | Your saved history. It stays on the PC where it was made. Copy the files by hand if you want them on another PC. |
| `.claude/settings.local.json` | **No (ignored)** | Personal Claude Code settings |
| Claude Code logs in your user folder | **No (not in the project)** | Each PC has its own logs |
| VS Code "allow automatic tasks" permission | **No (stored in VS Code)** | Allow it again on each PC |

Note: on the original PC, `.claude/token-history/` is ignored through the local file `.git/info/exclude`. That file is **not** shared by git. On a new clone, `git status` may show `.claude/token-history/` as untracked. To stop that, add the line `.claude/token-history/` to `.git/info/exclude` in the new clone. Do not commit the history files by accident.

### Steps

1. Install **Node.js 22 or newer** and check it with `node -v`.
2. Install **Claude Code** and sign in.
3. Clone the repository.
4. Get the files with one of these ways:
   - **Way A (recommended):** `git switch chore/claude-agent-setup`. You get the whole Claude Code setup.
   - **Way B (only the viewer, when you stay on another branch):** run `git checkout origin/chore/claude-agent-setup -- .claude/scripts/token-usage.mjs .vscode/tasks.json`. These files will then be ignored or untracked on that branch. Do not commit them there.
5. Add `.claude/token-history/` to `.git/info/exclude` (see the note above).
6. Open the folder in VS Code, trust it, and allow automatic tasks (section 3, step 4).
7. Use Claude Code once in the folder so that a log folder exists.
8. Close and open the folder again. The `token-usage` panel starts. Or run `node .claude/scripts/token-usage.mjs --watch` by hand.
9. Check it: send a short prompt and see the table fill in.
