# Token Usage Counter: Beginner Guide

This guide explains how we count the tokens used by Claude Code (the main session and every agent) in this project, how we built the counter, and how to use it.

- Script: [`scripts/token-usage.mjs`](scripts/token-usage.mjs)
- Needs: Node.js. No `npm install`.
- It only reads Claude Code's files. It writes only to `.claude/token-history/`.

---

## 1. Quick start

Run these from the project root.

While a task is running, open a **second terminal**:

```bash
node .claude/scripts/token-usage.mjs --watch
```

Press `Ctrl+C` to quit.

After a task:

```bash
node .claude/scripts/token-usage.mjs
```

---

## 2. Words you need

| Word | Meaning |
|---|---|
| **Token** | A small piece of text. The model reads and writes tokens. |
| **Prompt** | One message you type. |
| **Session** | One Claude Code conversation. |
| **Agent (subagent)** | A helper that the main session starts to do part of the work. |
| **Request** | One call to the model. One prompt usually causes many requests. |
| **Transcript** | The file where Claude Code records a session. |
| **Hook** | A command that Claude Code runs by itself when something happens. |

The four kinds of token:

| Column | Field in the transcript | Meaning |
|---|---|---|
| Input | `input_tokens` | New text sent to the model |
| Cache write | `cache_creation_input_tokens` | Text saved for reuse |
| Cache read | `cache_read_input_tokens` | Saved text reused, at a lower cost |
| Output | `output_tokens` | Text the model wrote |

**Total = Input + Cache write + Cache read + Output.**

The total is a count of tokens, **not a price**. The four kinds are charged at different rates, and cache read is often the largest number.

---

## 3. Where the data comes from

Claude Code already saves everything it does on your computer:

```text
~/.claude/projects/<project-folder>/
├── <sessionId>.jsonl              main session
└── <sessionId>/
    └── subagents/
        ├── agent-<id>.jsonl       one file per agent
        └── agent-<id>.meta.json   agent type, description, finished or not
```

`<project-folder>` is the project path with every character that is not a letter or digit replaced by `-`.

A `.jsonl` file has one JSON object per line. A model reply looks like this (shortened, with made-up numbers):

```json
{
  "type": "assistant",
  "timestamp": "2026-01-01T10:00:00.000Z",
  "message": {
    "id": "msg_example",
    "model": "claude-example",
    "usage": {
      "input_tokens": 12,
      "cache_creation_input_tokens": 3400,
      "cache_read_input_tokens": 25000,
      "output_tokens": 600
    }
  }
}
```

So we do not estimate anything. We add up the `usage` numbers that are already there.

---

## 4. How we built it

### Step 1: Find the files

The script works out the project root from its own location (two folders up), turns that path into the folder name above, and lists the sessions. By default it takes the most recently changed one.

### Step 2: Read the lines

Each line is parsed as JSON. A broken line is skipped and reported, so one bad line does not stop the report.

For the live view, the script remembers how far it has read and reads **only the new bytes**. A half-written last line is kept and tried again on the next refresh.

### Step 3: Count each request once

This is the most important rule. One request can appear on **several lines** (one per block of the reply), and each line carries usage numbers. Adding every line would count the same tokens many times.

So the lines are merged by `message.id`, keeping the **highest** value of each field.

```text
line 1  msg_A  output 20     ┐
line 2  msg_A  output 150    ├─>  msg_A counted once: output 600
line 3  msg_A  output 600    ┘
```

### Step 4: Connect agents to prompts

1. A **prompt** starts at a message typed by a person.
2. When Claude starts an agent, the transcript records an `Agent` (or `Task`) tool call with an id.
3. The agent's `meta.json` holds the same id, which links the agent to its parent.
4. Everything from one prompt to the next belongs to that prompt, including agents and the agents they start, even if one finishes later.

```text
Prompt 1
├── main session
├── agent A
│   └── agent C   (started by A)
└── agent B
Prompt total = main + A + B + C
```

### Step 5: Be honest about missing data

| You see | Meaning |
|---|---|
| `n/a` | No data. It is never shown as `0`. |
| `123*` | Some usage fields were missing, so the real number may be higher. |
| `Data problems` | A list of what could not be read. |

### Step 6: Show it live

`--watch` redraws a table every 3 seconds, or sooner when a file changes. It follows the session that was active last.

| Status | Meaning |
|---|---|
| `running` | Not finished, and its file changed in the last 90 seconds |
| `done` | Finished |
| `failed` / `killed` | Claude Code reported that result |
| `unknown` | Cannot be told for sure |

### Step 7: Save a history

Results are saved in `.claude/token-history/`, so you still have them if the transcripts are removed.

| File | Content |
|---|---|
| `token-usage.log` | One JSON line per prompt |
| `YYYY-MM.md` | Readable tables for one month |
| `token-usage-report.md` | Summary made by `--view-log` |
| `token-usage-errors.log` | Errors from hook runs |

Safety rules in the code:

- A saved entry is updated, never duplicated, and never replaced by a smaller total.
- A lock file stops two processes writing at the same time.
- A file is written to a temporary copy first, then renamed over the old one.
- Only a short title of each prompt is saved, with things that look like passwords, keys and email addresses masked. The full prompt is not saved. Masking is pattern based, so check these files before you share them.

### Step 8: Log automatically

We added hooks so that nobody has to remember to run anything. See the next section.

---

## 5. Set up on your computer

On the branch `chore/claude-agent-setup`, both the script and the hooks are in the repository. The hooks are in [`settings.local.json`](settings.local.json), so on this branch you only need step 3.

On another branch or in another project, do all three steps.

1. Create or open `.claude/settings.local.json`.
2. Add the `hooks` block below. If the file already has other settings, keep them and add only this key.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/token-usage.mjs\" --log",
            "timeout": 20
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/token-usage.mjs\" --log",
            "timeout": 20
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/token-usage.mjs\" --log",
            "timeout": 20
          }
        ]
      }
    ]
  }
}
```

| Hook | Runs when |
|---|---|
| `Stop` | Claude finishes a reply |
| `SubagentStop` | An agent finishes |
| `SessionEnd` | The session closes |

The command uses shell syntax (`${...:-.}`). On Windows, have Git Bash installed.

`--log` prints nothing and always exits successfully, so it cannot block Claude Code. If logging does not work, look in `token-usage-errors.log`.

3. Keep the history out of git by adding this line to `.git/info/exclude`:

```text
.claude/token-history/
```

---

## 6. All commands

Each starts with `node .claude/scripts/token-usage.mjs`.

| Options | What it does |
|---|---|
| *(none)* | Text report of the latest session |
| `--session <id or start of id>` | Report for a chosen session |
| `--watch` | Live view. Also saves finished prompts to the history. |
| `--watch --interval 1` | Refresh every second (allowed: 1 to 120) |
| `--csv` | CSV output, for a spreadsheet |
| `--save-md` | Save every prompt of the session to the history |
| `--view-log` | Build `token-usage-report.md` from the log |
| `--log` | Used by the hooks |
| `--log --transcript <file>` | Log one transcript by hand |
| `--project-dir <dir>` | Read transcripts from another folder |
| `--help` | Show the options |

To save the CSV to a file:

```bash
node .claude/scripts/token-usage.mjs --csv > usage.csv
```

---

## 7. Reading the report

- Each prompt shows the main session, each agent, and a **prompt total**.
- At the end are totals per agent type, totals per model, and a grand total.
- `harness-reported totalTokens` is a figure Claude Code stores for an agent. It is not a sum of requests, so it **differs** from our totals. This is expected.
- The text report shows times in **UTC**. The history files use **local** time.

---

## 8. Common problems

| Problem | What to do |
|---|---|
| `No transcript folder for this project` | Run the script that is inside the project you used Claude Code in, or pass `--project-dir`. |
| `Cannot read ... token-usage.log` with `--view-log` | Nothing is logged yet. Run `--save-md` first. |
| Boxes look broken in `--watch` | Set `TOKEN_WATCH_ASCII=1`. |
| You do not want colours | Set `NO_COLOR=1`. |
| Hooks do not log | Check section 5, then `token-usage-errors.log`. |
| The newest numbers look low | The session is still running. Its last requests may not be written yet. |

The transcript format belongs to Claude Code and can change in a new version. If numbers become `n/a` after an update, check the field names used in the script.

---

## 9. How it grew

| Commit | Added |
|---|---|
| `fdaa99e` | The counter and the live view |
| `b2eea93` | Boxed layout and Markdown history |
| `3497965` | `token-usage.log`, hooks and `--view-log` |
