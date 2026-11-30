# Claude Code Token Usage Viewer

**Purpose:** a beginner guide to the small tool that shows how many tokens Claude Code uses in this project: a live panel, an automatic log written by Claude Code hooks, and a readable report. It is developer tooling. It is not part of the product.

Based on the files on the `chore/claude-agent-setup` branch (2026-11-30): `.claude/scripts/token-usage.mjs`, `.vscode/tasks.json` and the hooks in `.claude/settings.local.json`. Only features that exist in those files are described.

**All commands in this guide run in Windows PowerShell, from the project root** (the folder that contains `.claude`). A terminal in VS Code: `` Ctrl+` ``, then pick **PowerShell** in the terminal dropdown.

## 1. Quick start

1. Open the project folder in VS Code and choose **Trust** when asked.
2. Allow the automatic task once (section 3, step 4). Reload the window. A panel called `token-usage` opens and shows a live table.
3. Use Claude Code as usual. The table fills in while Claude and its agents work.
4. To see a readable report of everything logged so far:

```powershell
node .claude/scripts/token-usage.mjs --view-log
code .claude\token-history\token-usage-report.md
```

5. In the opened file press `Ctrl+Shift+V` to see it as a formatted page.

If something does not work, see section 8.

## 2. What it does and why it is useful

Every time you ask Claude Code something, it sends and receives "tokens" (small pieces of text). Claude Code can also start helper agents (for example the backend or frontend specialist), and each agent uses tokens too.

The viewer is one script. It reads the log files Claude Code already writes on your PC. It gives you:

- a **live panel** with the tokens of your current prompt, split by main session and by each agent
- a **text report** and a **CSV export** of a whole session
- an **automatic log** (written by Claude Code hooks, so the panel does not have to be open)
- a **monthly Markdown history** and a **readable report** built from the log

It helps you to see which agent used the most tokens, to notice when one prompt becomes very expensive, and to keep a record of past prompts after Claude Code has deleted its old logs.

The script only **reads** the Claude Code logs. It never changes them. The only files it writes are in `.claude/token-history/` (section 7).

## 3. Setup

### Requirements

1. **Node.js 22 or newer.** The project uses it (see `engines` in `package.json`). The script uses only built-in Node features. You do not run `npm install` for it.
2. **Claude Code**, used at least once in this project folder. Without a log file there is nothing to show.
3. **VS Code**, only for the automatic panel. The script also works from any terminal.
4. The branch that contains the files: `chore/claude-agent-setup` (see "Setting it up on another PC" in section 3).

### Step 1: the script

1. The script is `.claude/scripts/token-usage.mjs`.
2. It finds your Claude Code logs by itself. They are in your user folder under `.claude/projects/`, in a sub-folder named after the project path (every character that is not a letter or digit is replaced by `-`).
3. Each session in that folder has one main log file, `<session-id>.jsonl`, and agent logs in `<session-id>/subagents/agent-*.jsonl`.
4. Run `node .claude/scripts/token-usage.mjs --help` to see all options.

### Step 2: watch mode

1. Watch mode is the `--watch` option. It redraws a table every 3 seconds, and sooner when a log file changes.
2. It follows the session that was written to most recently. Use `--session <session-id>` to stay on one session.
3. It reads only the new lines added to the logs, so it stays light.

### Step 3: the VS Code task

The file `.vscode/tasks.json` holds one task named **Claude token usage (watch)**. It runs `node .claude/scripts/token-usage.mjs --watch` in the project folder, starts by itself when the folder opens (`"runOn": "folderOpen"`), runs in the background in its own panel called `token-usage`, and does not take focus while you type.

### Step 4: allow automatic tasks

VS Code does not run tasks on folder open until you allow it. This is a safety rule. The permission is stored on your PC, not in the repository, so do it once on every PC.

1. Trust the folder (Workspace Trust). Automatic tasks do not run in an untrusted folder.
2. Press `Ctrl+Shift+P`, run **Tasks: Manage Automatic Tasks in Folder**, and choose **Allow Automatic Tasks in Folder**.
3. Press `Ctrl+Shift+P` and run **Developer: Reload Window**. The `token-usage` panel opens.

### Step 5: the logging hooks (optional, but recommended)

Without hooks, entries are only saved while the panel is open. With hooks, Claude Code runs the script by itself, so the log is written even when the panel is closed.

1. The hooks live in `.claude/settings.local.json`. They are three entries, `Stop`, `SubagentStop` and `SessionEnd`, each running the script with `--log`:

```json
{
  "hooks": {
    "Stop":         [ { "hooks": [ { "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/token-usage.mjs\" --log", "timeout": 20 } ] } ],
    "SubagentStop": [ { "hooks": [ { "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/token-usage.mjs\" --log", "timeout": 20 } ] } ],
    "SessionEnd":   [ { "hooks": [ { "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/token-usage.mjs\" --log", "timeout": 20 } ] } ]
  }
}
```

2. Keep any other settings that are already in that file. Add only the `hooks` part.
3. What `--log` does: Claude Code passes the session's log file path to it. The script re-checks **all prompts** of that session and adds or updates their entries. Log files can lag behind a little, so the next hook run corrects an earlier entry.
4. It prints nothing and always ends with exit code 0, so it can never block Claude. If something goes wrong, it writes one line to `.claude/token-history/token-usage-errors.log`.
5. The path is quoted, so folders with spaces work. This command worked on the PC where it was set up.

### Setting it up on another PC

#### Which files do not arrive with `git pull`

The tool is only tracked on the branch `chore/claude-agent-setup`. The `.gitignore` of the other branches lists `.claude/` and `CLAUDE.md` as "tracked only on chore/claude-agent-setup". Pulling `main`, `dev` or `docs/restructure` does **not** give you these files.

| File or folder | In git? | Note |
|---|---|---|
| `.claude/scripts/token-usage.mjs` | Only on `chore/claude-agent-setup` | The viewer itself |
| `.vscode/tasks.json` | Only on `chore/claude-agent-setup` | The auto-start task |
| `.claude/settings.local.json` (the hooks) | **No (ignored)** | Add the hooks by hand (Step 5) |
| `.claude/token-history/` | **No (ignored)** | History, log, report and error log. They stay on the PC where they were made. Copy them by hand if you want them elsewhere. |
| Claude Code logs in your user folder | **No (not in the project)** | Each PC has its own |
| VS Code "allow automatic tasks" permission | **No (stored in VS Code)** | Allow it again on each PC |

On the original PC, `.claude/token-history/` is ignored through the local file `.git/info/exclude`, which git does **not** share. On a new clone, `git status` may show it as untracked. Add the line `.claude/token-history/` to `.git/info/exclude` in the new clone. Never commit the history files.

#### Steps

1. Install **Node.js 22 or newer**, then check it: `node -v`.
2. Install **Claude Code** and sign in.
3. Clone the repository.
4. Get the files with one of these ways:
   - **Way A (recommended):** `git switch chore/claude-agent-setup`. You get the whole Claude Code setup.
   - **Way B (only the viewer, when you stay on another branch):** `git checkout origin/chore/claude-agent-setup -- .claude/scripts/token-usage.mjs .vscode/tasks.json`. Those files are then ignored or untracked on that branch. Do not commit them there.
5. Add `.claude/token-history/` to `.git/info/exclude`.
6. Create `.claude/settings.local.json` with the hooks from Step 5 (or add the `hooks` part to the file that is there).
7. Open the folder in VS Code, trust it, allow automatic tasks and reload the window (Step 4).
8. Use Claude Code once in the folder. Then check the panel and, after the prompt ends, the file `.claude/token-history/token-usage.log`.

## 4. VS Code actions (Ctrl+Shift+P)

Press `Ctrl+Shift+P`, type the action name, press Enter.

| Action | What it is for |
|---|---|
| **Tasks: Run Task** | Start the panel by hand. Pick **Claude token usage (watch)**. |
| **Tasks: Terminate Task** | Stop the running panel. |
| **Tasks: Manage Automatic Tasks in Folder** | Allow or forbid tasks that start when the folder opens. |
| **Developer: Reload Window** | Restart VS Code's window. This also restarts the panel, so it loads the newest version of the script. |
| **Markdown: Open Preview** (also `Ctrl+Shift+V`) | Show an open `.md` file, such as the report, as a formatted page. |

The menu names can differ a little between VS Code versions.

## 5. Useful commands

Run these in PowerShell from the project root. Replace `<session-id>` with a session id (the first 8 letters are enough).

### Reports

Latest session, as a text report:

```powershell
node .claude/scripts/token-usage.mjs
```

A chosen session:

```powershell
node .claude/scripts/token-usage.mjs --session <session-id>
```

CSV export (the file is saved as UTF-8, and `Data problems` warnings stay on the screen):

```powershell
node .claude/scripts/token-usage.mjs --csv | Out-File -FilePath "$env:TEMP\token-usage.csv" -Encoding utf8
```

### Watch mode

Start the live view in this terminal (stop it with `Ctrl+C`):

```powershell
node .claude/scripts/token-usage.mjs --watch
```

Same, with a slower refresh (1 to 120 seconds):

```powershell
node .claude/scripts/token-usage.mjs --watch --interval 5
```

Is a watch view already running (for example the VS Code panel)?

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*token-usage.mjs*--watch*' } | Select-Object ProcessId
```

Stop every running watch view (this also closes the VS Code panel's process):

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*token-usage.mjs*--watch*' } | ForEach-Object { Stop-Process -Id $_.ProcessId }
```

### Find sessions and the transcript folder

The folder where Claude Code keeps the logs of this project:

```powershell
$dir = Join-Path $HOME (".claude\projects\" + ((Get-Location).Path -replace '[^A-Za-z0-9]','-'))
$dir
```

The 5 most recent session ids (the file name without `.jsonl` is the id):

```powershell
Get-ChildItem $dir -Filter *.jsonl | Sort-Object LastWriteTime -Descending | Select-Object -First 5 BaseName, LastWriteTime
```

If the logs are somewhere else, add `--project-dir <folder>` to any command above.

### Save history and read the log

Save every prompt of the latest session (or add `--session <session-id>`) to the history files. It adds what is missing and changes nothing else, so you can run it again at any time:

```powershell
node .claude/scripts/token-usage.mjs --save-md
```

Refresh the log for one session by hand, the same thing a hook does (it prints nothing):

```powershell
node .claude/scripts/token-usage.mjs --log --transcript "<path-to-session-log>.jsonl"
```

The last 3 log lines, as a short table:

```powershell
Get-Content .claude\token-history\token-usage.log -Tail 3 | ForEach-Object { $_ | ConvertFrom-Json } | Select-Object prompt, start, @{n='total';e={$_.totals.total}}
```

Follow the log while Claude works (stop with `Ctrl+C`):

```powershell
Get-Content .claude\token-history\token-usage.log -Wait -Tail 1
```

Open all log entries in a sortable grid window:

```powershell
Get-Content .claude\token-history\token-usage.log | ForEach-Object { $_ | ConvertFrom-Json } | Select-Object @{n='Time';e={([datetime]$_.start).ToString('yyyy-MM-dd HH:mm')}}, prompt, @{n='Requests';e={$_.totals.requests}}, @{n='Total';e={$_.totals.total}} | Sort-Object Time -Descending | Out-GridView
```

The last error lines of the logging (the file exists only after the first error):

```powershell
Get-Content .claude\token-history\token-usage-errors.log -Tail 20
```

### The readable report

Build the report from the log, then open it (the report is overwritten each time):

```powershell
node .claude/scripts/token-usage.mjs --view-log
code .claude\token-history\token-usage-report.md
```

Press `Ctrl+Shift+V` in the opened file for the formatted view. The report has:

- daily totals, then totals per agent type and per model, at the top
- below that, days newest first, and inside each day prompts newest first, each with its local time, short title, a table and the prompt total
- thousands separators and local time

It uses only the latest revision of each log entry, so nothing is counted twice. Unreadable lines are skipped, and the report says how many.

### Sample output of the live panel

An example with made-up data. Colours are not shown. "done" is green, "running" is yellow, "unknown" is grey, the Total column and TOTAL row are bold, and Cache read is dim.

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

The view has three parts: the header (session, prompt title, time), the usage table, and the summary box. On a narrow panel (less than about 120 characters wide) the table shows only **Task, Status, Output, Total and Share**. Make the panel wider to see all columns. Rows never wrap.

Display options (environment variables, set them before the command, for example `$env:NO_COLOR = 1`):

- `NO_COLOR` turns colours off.
- `TOKEN_WATCH_ASCII=1` uses plain `+ - |` borders instead of box characters. The script also does this by itself when the terminal cannot show box characters.

## 6. What each column means

| Column | Meaning |
|---|---|
| Task | The description of the agent. The first row, `main session`, is Claude's own work. An agent started by another agent starts with `+`. |
| Agent | The agent type. In the live panel the prefix `emlynk-` and the ending `-specialist` are removed to save space. The main session shows `-`. |
| Model | The Claude model that did the work. In the live panel the prefix `claude-` is removed. |
| Status | `done`, `running`, `unknown`, `failed` or `killed`. See below. |
| Requests | How many requests were sent to the model. Each request is counted once. |
| Input | New input tokens that were not taken from the cache. |
| Cache write | Tokens saved into the cache so they can be reused later. |
| Cache read | Tokens reused from the cache. This number is often the biggest, and it is cheaper than new input. |
| Output | Tokens that Claude wrote. |
| Total | Input + Cache write + Cache read + Output. |
| Share | The row's Total as a percentage of the prompt TOTAL, with a small bar. Only in the live panel. |

The live panel shortens numbers (`196.8k` means 196,800, `1.2M` means 1,200,000). The text report, the CSV, the history, the log and the readable report keep the exact numbers.

A `*` after a number means some requests had missing usage data, so the number may be too low. `n/a` means there is no data at all. Missing data is never shown as 0.

**Status rules:**

- `done`: Claude Code reported the agent as finished.
- `failed` or `killed`: Claude Code reported that.
- `running`: not finished, and its log file changed in the last 90 seconds.
- `unknown`: the script cannot tell for sure. It is shown instead of guessing.

In the log, the status is the value at the moment the entry was written. An agent can still show `running` in an old entry until the next hook run updates it.

**How each prompt is counted:**

- Each request is counted once, even when the log repeats it.
- A prompt is a message you typed. Everything Claude and its agents do until your next message belongs to that prompt. This includes background agents that finish later.

### Why the agent figure can differ from the Agent map

Claude Code stores its own "total tokens" figure for each agent. The text report shows it as `harness-reported totalTokens`, and the CSV has a `reported_total_tokens` column. That figure is **not** a sum of the requests. The viewer adds the four numbers of every request itself (input, cache write, cache read and output). The two figures are different measurements and do not match. Use one of them consistently when you compare. The viewer's Total is the one that follows the counting rules in the script header.

## 7. Where the data is saved

| Data | Where | When it updates | How long it is kept |
|---|---|---|---|
| Claude Code logs (the source) | In your user folder: `.claude/projects/<project folder name>/` | By Claude Code | Controlled by Claude Code, not by this script. Claude Code can delete old logs by its own clean-up rule (see its `cleanupPeriodDays` setting). The viewer never deletes them. |
| Usage log `token-usage.log` | `.claude/token-history/` | After each Stop, SubagentStop and SessionEnd hook; by the watch panel when a prompt has finished; by `--save-md` and `--log` | Until you delete it. Entries are updated in place and never removed. |
| Monthly history `YYYY-MM.md` | `.claude/token-history/` | At the same moments as the log | Until you delete it. The script never removes an entry. The month is the local date of the prompt. |
| Readable report `token-usage-report.md` | `.claude/token-history/` | **Only** when you run `--view-log` | It is overwritten each time. It is not a history. |
| Error log `token-usage-errors.log` | `.claude/token-history/` | Only when a hook run fails | It is cut to its last 128 KB when it grows over 256 KB. |

The usage log holds one JSON line per prompt. Each line has the session id, prompt number, start time (UTC), a short title, the totals (requests, input, cache write, cache read, output, total) and one row per agent with the same numbers. The numbers are exact.

How entries are kept correct:

1. **No duplicates.** Each entry is keyed by session id plus prompt start time. A hook run, the watch panel and `--save-md` all use the same key and a lock file, so running them at the same time is safe.
2. **Late data.** Log files can lag. Every run re-checks all prompts of the session. An entry is replaced only by one with at least as many tokens, so a stale run never shrinks it.
3. **Automatic save in the panel.** A prompt is saved when its work has finished: no agent is running, and for the newest prompt the log has been quiet for 30 seconds.
4. **What is not stored.** The full prompt text and secrets. Only a title of at most 60 characters is saved, and common secret patterns (passwords, keys, tokens, long random strings, e-mail addresses) are removed. This check is pattern based. Never type a secret into a prompt.

## 8. Troubleshooting

1. **A command fails in Command Prompt** with `'Get-Content' is not recognized as an internal or external command`. The commands in this guide are PowerShell commands. Open a PowerShell terminal: in VS Code use the terminal dropdown and pick **PowerShell**, or type `powershell` in Command Prompt. The plain `node ...` commands work in both.
2. **The `token-usage` panel does not open.**
   1. Check that the folder is trusted.
   2. Do Step 4 in section 3, then run **Developer: Reload Window**.
   3. Check that `node -v` works.
   4. Start it by hand with **Tasks: Run Task**.
   5. Check that `.vscode/tasks.json` exists. It is only on `chore/claude-agent-setup` (section 3).
3. **An old view is still showing** (for example no log line in the summary box, or the layout looks old). The panel keeps running the version of the script it started with. Run **Tasks: Terminate Task**, then **Tasks: Run Task**, or run **Developer: Reload Window**. To check which panel is running, use the process command in section 5.
4. **Entries are missing in the log.**
   1. Check that the three hooks are in `.claude/settings.local.json` on this PC (Step 5). The file is not in git.
   2. If you edited the hooks while Claude Code was running, start a new Claude Code session.
   3. Read the error log (section 5). A line there says what failed.
   4. The newest prompt may not be finished. The next Stop hook updates it, or run `--log --transcript` by hand (section 5).
   5. Prompts that have no start time in the Claude Code log are skipped.
   6. Remember that `--view-log` only shows what the log already holds.
5. **The report does not show the newest prompts.** The report is only built when you run `--view-log`. Run it again.
6. **"No transcript folder for this project".** Claude Code has not been used in this folder on this PC yet, or the project is in a different folder. Use Claude Code once, or add `--project-dir <folder>`.
7. **"No session transcripts yet - waiting...".** The log folder exists but is empty. Send a prompt in Claude Code.
8. **"Session not found" or "Ambiguous session prefix".** Use more letters of the session id (section 5 shows how to list them).
9. **Strange characters instead of borders.** Set `$env:TOKEN_WATCH_ASCII = 1` before starting the view.
10. **Only five columns are shown.** The panel is too narrow. Make it wider.
11. **"History: save failed, will retry" or "locked by another process".** Another copy of the script is writing. Wait a few seconds. A `.lock` file left by a crash is ignored after 30 seconds. You can also delete it.
12. **Status shows `unknown`.** The agent's `.meta.json` file is missing, or the agent stopped writing without a "finished" mark. This is expected sometimes.

## 9. Limitations

1. `--view-log` does **not** refresh by itself. Run it again to update the report.
2. The model totals in the report use the model text of each row. A row that used two models is listed under the combined name, for example `model-a, model-b`, and not split.
3. **Prompt titles can contain file paths.** The script hides common secrets in titles but not file paths. Check a report before you share it.
4. The numbers are **tokens, not money**. The script has no prices.
5. It only counts what the logs contain. The newest requests of a running session may not be written yet.
6. A prompt is recognised from the log. In unusual logs, the script may show `(before first prompt)` or `(agents with unknown parent)` groups in the text report. Those groups are not saved to the log.
7. Status is a best guess from the log files (section 6).
8. The live panel shows the **current prompt only**. Older prompts are in the text report, the history and the readable report.
9. The panel follows the most recently active session, so another Claude Code window can take over the view. Use `--session` to stay on one.
10. History, log and report are per PC. They are not shared between PCs.
11. If Claude Code deletes its logs, old prompts cannot be saved afterwards. Only entries already saved remain.
12. There is no built-in command to list sessions, to open the report, to stop the panel, or to turn the history off. Use the PowerShell commands and VS Code actions in this guide.
