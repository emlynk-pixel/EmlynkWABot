# Token Usage Counter: Beginner Guide

Learn how to count the tokens that Claude Code uses (the main session and every agent), by **building the counter yourself from an empty file**.

- **Part A:** the ideas you need
- **Part B:** build it, step by step
- **Part C:** the full version that is already in this project

You need to know a little JavaScript. You do not need `npm install`.

---

# Part A: The ideas

## Words

| Word | Meaning |
|---|---|
| **Token** | A small piece of text. The model reads and writes tokens. |
| **Prompt** | One message you type. |
| **Session** | One Claude Code conversation. |
| **Agent (subagent)** | A helper that the main session starts to do part of the work. |
| **Request** | One call to the model. One prompt usually causes many requests. |
| **Transcript** | The file where Claude Code records a session. |
| **Hook** | A command that Claude Code runs by itself when something happens. |

## The four kinds of token

| Name | Field in the transcript | Meaning |
|---|---|---|
| Input | `input_tokens` | New text sent to the model |
| Cache write | `cache_creation_input_tokens` | Text saved for reuse |
| Cache read | `cache_read_input_tokens` | Saved text reused, at a lower cost |
| Output | `output_tokens` | Text the model wrote |

**Total = Input + Cache write + Cache read + Output.**

The total is a count of tokens, **not a price**. The four kinds are charged at different rates, and cache read is often the largest number.

## Where the data is

Claude Code already records everything on your computer. We only read it.

```text
~/.claude/projects/<project-folder>/
├── <sessionId>.jsonl              main session
└── <sessionId>/
    └── subagents/
        ├── agent-<id>.jsonl       one file for each agent
        └── agent-<id>.meta.json   agent type and description
```

`~` is your home folder (on Windows, `C:\Users\<you>`). `<project-folder>` is the project path with every character that is not a letter or digit replaced by `-`.

A `.jsonl` file has one JSON object on each line. A reply from the model looks like this (shortened, made-up numbers):

```json
{
  "type": "assistant",
  "timestamp": "2026-01-01T10:00:00.000Z",
  "message": {
    "id": "msg_example",
    "usage": {
      "input_tokens": 12,
      "cache_creation_input_tokens": 3400,
      "cache_read_input_tokens": 25000,
      "output_tokens": 600
    }
  }
}
```

So we do not estimate anything. We add up the `usage` numbers.

---

# Part B: Build it yourself

## Step 0: Prepare

1. Install **Node.js 20 or newer**. Check with `node --version`.
2. Open your project in VS Code and use Claude Code in it at least once, so that a transcript exists.
3. Create the folder `.claude/scripts/` in your project.
4. Create an empty file `.claude/scripts/my-token-usage.mjs`.

In each step, **add the code to the bottom of that file**. Some steps give a *test line*: add it, run the file, then **delete the test line** before the next step.

To run the file, from the project root:

```bash
node .claude/scripts/my-token-usage.mjs
```

## Step 1: Find the latest session

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// This file is in <project>/.claude/scripts/, so the project is two folders up.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

// Claude Code names the folder after the project path: other characters become "-".
const wanted = root.replace(/[^A-Za-z0-9]/g, '-').toLowerCase();
const base = path.join(os.homedir(), '.claude', 'projects');
const found = fs.readdirSync(base).find((name) => name.toLowerCase() === wanted);
if (!found) {
  console.log('No transcripts found for', root);
  process.exit(0);
}
const projectDir = path.join(base, found);

// The newest .jsonl file is the latest session.
function latestSession() {
  return fs.readdirSync(projectDir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => path.join(projectDir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}
```

Test line:

```js
console.log('Latest session:', latestSession());
```

**You should see** the path of a `.jsonl` file.

## Step 2: Read the lines

```js
// A .jsonl file has one JSON object on each line.
function readLines(file) {
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A half-written line: skip it.
    }
  }
  return entries;
}
```

Test line:

```js
console.log('Lines in it:', readLines(latestSession()).length);
```

**You should see** the number of lines. The `try` is needed because Claude Code may be in the middle of writing the last line.

## Step 3: Count the tokens, once for each request

This is the most important step. One request can appear on **several lines**, and each line carries usage numbers. If you add every line, you count the same tokens many times.

```text
line 1  msg_A  output 20     ┐
line 2  msg_A  output 150    ├─>  msg_A counted once: output 600
line 3  msg_A  output 600    ┘
```

So we group lines by `message.id` and keep the **highest** value of each field.

```js
const FIELDS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];

// One request can be on several lines, so we keep one record for each message id.
function requestsOf(entries) {
  const byId = new Map();
  for (const e of entries) {
    const usage = e.message?.usage;
    if (e.type !== 'assistant' || !usage) continue;
    const r = byId.get(e.message.id) ?? { time: e.timestamp };
    for (const f of FIELDS) r[f] = Math.max(r[f] ?? 0, usage[f] ?? 0);
    byId.set(e.message.id, r);
  }
  return [...byId.values()];
}

// Adds up a list of requests.
function sum(requests) {
  const s = { requests: requests.length, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 };
  for (const r of requests) {
    s.input += r.input_tokens;
    s.cacheWrite += r.cache_creation_input_tokens;
    s.cacheRead += r.cache_read_input_tokens;
    s.output += r.output_tokens;
  }
  s.total = s.input + s.cacheWrite + s.cacheRead + s.output;
  return s;
}
```

Test line:

```js
console.table([sum(requestsOf(readLines(latestSession())))]);
```

**You should see** a table with the tokens of the main session.

## Step 4: Add the agents

Each agent has its own transcript, so we can reuse `readLines` and `requestsOf`.

```js
// Agents are saved in <sessionId>/subagents/ next to the session file.
function agentsOf(sessionFile) {
  const dir = path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true })
    .filter((f) => f.endsWith('.jsonl') && path.basename(f).startsWith('agent-'))
    .map((f) => {
      const file = path.join(dir, f);
      const entries = readLines(file);
      let type = 'unknown';
      try {
        type = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')).agentType ?? type;
      } catch {
        // No meta file yet.
      }
      return { name: type, start: entries[0]?.timestamp, requests: requestsOf(entries) };
    });
}
```

Test line:

```js
console.table(agentsOf(latestSession()).map((a) => ({ agent: a.name, ...sum(a.requests) })));
```

**You should see** one row for each agent. If the latest session used no agents, the table is empty. That is correct.

## Step 5: Show it prompt by prompt

A prompt runs from one typed message to the next. Whatever happens in that time belongs to it.

```js
// A prompt is a message that a person typed (not a tool result or a system message).
function promptsOf(entries) {
  const prompts = [];
  for (const e of entries) {
    if (e.type !== 'user' || e.isMeta || e.isSidechain || e.toolUseResult) continue;
    const c = e.message?.content;
    const text = typeof c === 'string' ? c : c?.find((b) => b.type === 'text')?.text;
    if (!text) continue;
    const typed = e.origin ? e.origin.kind === 'human' : !text.startsWith('<');
    if (typed) prompts.push({ start: e.timestamp, title: text.replace(/\s+/g, ' ').slice(0, 60) });
  }
  return prompts;
}

// Puts the main session and the agents under the prompt that was active at that time.
function report(sessionFile) {
  const entries = readLines(sessionFile);
  const main = requestsOf(entries);
  const agents = agentsOf(sessionFile);
  const prompts = promptsOf(entries);

  return prompts.map((p, i) => {
    const end = prompts[i + 1]?.start ?? '9999';
    const inside = (time) => time >= p.start && time < end;
    const mainHere = main.filter((r) => inside(r.time));
    const agentsHere = agents.filter((a) => inside(a.start));
    return {
      number: i + 1,
      start: p.start,
      title: p.title,
      rows: [
        { who: 'main session', ...sum(mainHere) },
        ...agentsHere.map((a) => ({ who: a.name, ...sum(a.requests) })),
        { who: 'TOTAL', ...sum([...mainHere, ...agentsHere.flatMap((a) => a.requests)]) },
      ],
    };
  });
}

function show(prompts) {
  for (const p of prompts) {
    console.log(`\nPrompt ${p.number}: ${p.title}`);
    console.table(p.rows);
  }
}
```

Test line:

```js
show(report(latestSession()));
```

**You should see** a table for each prompt: the main session, its agents and a total.

## Step 6: Add a live view

```js
if (process.argv.includes('--watch')) {
  // Live view: show the newest prompt again every 3 seconds.
  const draw = () => {
    console.clear();
    show(report(latestSession()).slice(-1));
    console.log('Ctrl+C to quit');
  };
  draw();
  setInterval(draw, 3000);
} else if (!process.argv.includes('--log')) {
  show(report(latestSession()));
}
```

No test line is needed from here on. Open a **second terminal** while Claude works:

```bash
node .claude/scripts/my-token-usage.mjs --watch
```

## Step 7: Save the numbers automatically

A **hook** makes Claude Code run our script by itself. Add this to the bottom of the file:

```js
// Hook mode: Claude Code sends JSON on stdin that contains transcript_path.
if (process.argv.includes('--log')) {
  try {
    const sessionFile = JSON.parse(fs.readFileSync(0, 'utf8')).transcript_path;
    const dir = path.join(here, '..', 'token-history');
    const logFile = path.join(dir, 'my-token-usage.log');
    fs.mkdirSync(dir, { recursive: true });

    // One line for each prompt. A newer result replaces the old line.
    const saved = new Map();
    if (fs.existsSync(logFile)) {
      for (const row of readLines(logFile)) saved.set(row.key, row);
    }
    for (const p of report(sessionFile)) {
      const key = `${path.basename(sessionFile, '.jsonl')}|${p.start}`;
      saved.set(key, { key, prompt: p.number, start: p.start, rows: p.rows }); // no prompt text
    }
    fs.writeFileSync(logFile, [...saved.values()].map((row) => JSON.stringify(row)).join('\n') + '\n');
  } catch {
    // A hook must never block Claude Code, so errors are ignored here.
  }
}
```

Then create or open `.claude/settings.local.json` and add:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/my-token-usage.mjs\" --log", "timeout": 20 }] }
    ],
    "SubagentStop": [
      { "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/my-token-usage.mjs\" --log", "timeout": 20 }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/my-token-usage.mjs\" --log", "timeout": 20 }] }
    ]
  }
}
```

| Hook | Runs when |
|---|---|
| `Stop` | Claude finishes a reply |
| `SubagentStop` | An agent finishes |
| `SessionEnd` | The session closes |

- If the file already has settings, keep them and add only the `hooks` key. If it already has these hooks, add one more item to each list.
- The command uses shell syntax (`${...:-.}`). On Windows, have Git Bash installed.
- Restart Claude Code if the hooks do not start.
- Keep the saved numbers out of git: add `.claude/token-history/` to `.git/info/exclude`.

**You should see** `.claude/token-history/my-token-usage.log` after Claude's next reply.

You now have a working token counter.

## What this small version does not do

It is kept short so that you can read it. The full version also:

| Topic | Small version | Full version |
|---|---|---|
| Which prompt an agent belongs to | By start time | By the id of the call that started it, including agents started by agents |
| Missing data | Counted as `0` | Shown as `n/a` or `*`, and listed |
| Live view | Reads the whole file each time | Reads only new lines, shows agent status |
| Saving | Rewrites the file | Lock file, safe replace, never shrinks an entry |
| Privacy | Prints the start of each prompt | Masks keys and email addresses |

---

# Part C: The full version in this project

The script is [`scripts/token-usage.mjs`](scripts/token-usage.mjs). On the branch `chore/claude-agent-setup`, its hooks are already in [`settings.local.json`](settings.local.json). On another branch or project, copy the script and add the hooks from step 7, using `token-usage.mjs` as the file name.

## Commands

Each starts with `node .claude/scripts/token-usage.mjs`.

| Options | What it does |
|---|---|
| *(none)* | Text report of the latest session |
| `--session <id or start of id>` | Report for a chosen session |
| `--watch` | Live view. Also saves finished prompts. |
| `--watch --interval 1` | Refresh every second (allowed: 1 to 120) |
| `--csv` | CSV output, for a spreadsheet |
| `--save-md` | Save every prompt of the session to the history |
| `--view-log` | Build a summary report from the log |
| `--log` | Used by the hooks |
| `--log --transcript <file>` | Log one transcript by hand |
| `--project-dir <dir>` | Read transcripts from another folder |
| `--help` | Show the options |

## Files it writes, in `.claude/token-history/`

| File | Content |
|---|---|
| `token-usage.log` | One JSON line for each prompt |
| `YYYY-MM.md` | Readable tables for one month |
| `token-usage-report.md` | Summary made by `--view-log` |
| `token-usage-errors.log` | Errors from hook runs |

Check these files before you share them. Masking of secrets is pattern based.

## Reading the report

- `n/a` means no data. `123*` means some data was missing, so the real number may be higher.
- Agent status is `running`, `done`, `failed`, `killed` or `unknown`.
- `harness-reported totalTokens` is a figure Claude Code stores for an agent. It is not a sum of requests, so it differs from our totals. This is expected.
- The text report shows times in **UTC**. The history files use **local** time.

## Common problems

| Problem | What to do |
|---|---|
| No transcript folder found | Run the script that is inside the project you used Claude Code in. |
| `--view-log` cannot read the log | Nothing is logged yet. Run `--save-md` first. |
| Boxes look broken in `--watch` | Set `TOKEN_WATCH_ASCII=1`. |
| Hooks do not log | Check step 7, then `token-usage-errors.log`. |
| The newest numbers look low | The session is still running. |

The transcript format belongs to Claude Code and can change in a new version. If the numbers become zero or `n/a` after an update, check the field names in the script.
