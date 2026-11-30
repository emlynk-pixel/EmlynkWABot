#!/usr/bin/env node
// Token usage report for Claude Code sessions of this project.
//
//   node .claude/scripts/token-usage.mjs                 latest session, text report
//   node .claude/scripts/token-usage.mjs --session <id>  a given session (id or unique prefix)
//   node .claude/scripts/token-usage.mjs --csv           CSV on stdout (warnings go to stderr)
//   node .claude/scripts/token-usage.mjs --watch         live view of the current prompt (Ctrl+C quits)
//   node .claude/scripts/token-usage.mjs --save-md       save every prompt of the session to .claude/token-history/YYYY-MM.md
//   node .claude/scripts/token-usage.mjs --project-dir <dir>   override transcript directory
//   --interval <sec>   refresh period for --watch (default 3; file changes refresh sooner)
//
// Reads ~/.claude/projects/<project>/<sessionId>.jsonl and
// <sessionId>/subagents/**/agent-*.jsonl (+ .meta.json). READ-ONLY, no dependencies.
//
// Counting rules
//  - One API request is counted once: transcript lines repeat the same message.id
//    (one line per content block); lines are merged by message.id (max per field).
//  - input / cache write / cache read / output are summed over all requests; total = their sum.
//  - A prompt = a non-sidechain user entry typed by the human. Everything the main thread
//    does until the next prompt, and every agent launched in that span (and its nested
//    agents), belongs to that prompt - even if a background agent keeps running later.
//  - Missing or unreadable data is shown as "n/a" (or a trailing "*" when only partly
//    known) and listed under "Data problems"; it is never shown as 0.
//
// Markdown history (.claude/token-history/YYYY-MM.md, gitignored via .git/info/exclude)
//  - --save-md writes all prompts of the selected session (default latest); --watch writes a prompt
//    automatically once its work is finished (no agent running; newest prompt also 30 s idle) and
//    updates the same entry if later usage arrives. Entries are keyed by session id + prompt start,
//    never duplicated, never deleted, and written under a lock file with an atomic rename, so two
//    watchers (or watch + --save-md) are safe. TOKEN_HISTORY_DIR overrides the folder (testing).
//    Only a short masked title is stored, never the prompt text.
//
// Usage log + hooks (no watch panel needed)
//  - .claude/token-history/token-usage.log: one JSON line per prompt (exact numbers, rows per agent),
//    written by --log, --save-md and --watch through the same lock, keyed by session id + prompt start.
//  - --log reads a Claude Code hook payload from stdin (or --transcript <file>) and re-checks ALL
//    prompts of that session, adding or updating entries. Hook command (settings.local.json):
//      node "${CLAUDE_PROJECT_DIR:-.}/.claude/scripts/token-usage.mjs" --log
//    It prints nothing and always exits 0 (exit 2 would block a Stop hook); failures go to
//    .claude/token-history/token-usage-errors.log.
//
// Readable view
//  - --view-log turns token-usage.log into .claude/token-history/token-usage-report.md (overwritten each
//    time): daily totals and totals per agent type / model on top, then days and prompts newest first.
//    Uses only the latest revision of each entry; unreadable lines are skipped and counted. The log
//    format and the counting rules are not touched.
//
// --watch
//  - Follows the most recently active session (main or agent transcript written last) and
//    switches when another session becomes more active. --session pins one session instead.
//  - Transcripts are tailed: only newly appended bytes are parsed; a half-written last line
//    is kept and retried on the next refresh.
//  - Agent status: done (meta.finished or harness notification "completed"), failed/killed
//    (harness notification), running (not finished and its transcript changed in the last
//    90 s), otherwise unknown. "unknown" is shown whenever it cannot be told reliably.
//  - Layout is display only: boxed sections (header / usage table / summary), compact numbers,
//    a Share column, and fewer columns on narrow panels. NO_COLOR turns colour off; set
//    TOKEN_WATCH_ASCII=1 for plain ASCII borders (also automatic where box characters fail).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- CLI
const args = process.argv.slice(2);
const LOG_MODE = args.includes('--log'); // hook mode: never exit non-zero, never print
const fail = (code) => process.exit(LOG_MODE ? 0 : code);
const opt = { csv: false, session: null, projectDir: null, help: false, watch: false, saveMd: false, log: false, viewLog: false, transcript: null, interval: 3 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--csv') opt.csv = true;
  else if (a === '--watch') opt.watch = true;
  else if (a === '--save-md') opt.saveMd = true;
  else if (a === '--log') opt.log = true;
  else if (a === '--view-log') opt.viewLog = true;
  else if (a === '--transcript') opt.transcript = args[++i];
  else if (a === '--session') opt.session = args[++i];
  else if (a === '--project-dir') opt.projectDir = args[++i];
  else if (a === '--interval') opt.interval = Number(args[++i]);
  else if (a === '--help' || a === '-h') opt.help = true;
  else { if (!LOG_MODE) console.error(`Unknown argument: ${a}`); fail(2); }
}
if (opt.help) {
  console.log('Usage: node .claude/scripts/token-usage.mjs [--session <id|prefix>] [--csv | --watch | --save-md | --view-log | --log [--transcript <file>]] [--interval <sec>] [--project-dir <dir>]');
  process.exit(0);
}
if (args.includes('--session') && !opt.session) { if (!LOG_MODE) console.error('--session needs a value'); fail(2); }
if (opt.watch && opt.csv) { console.error('--watch cannot be combined with --csv'); process.exit(2); }
if (opt.saveMd && (opt.watch || opt.csv)) { console.error('--save-md cannot be combined with --watch or --csv'); process.exit(2); }
if (opt.log && (opt.watch || opt.csv || opt.saveMd)) { fail(2); }
if (opt.viewLog && (opt.watch || opt.csv || opt.saveMd || opt.log)) { console.error('--view-log cannot be combined with other modes'); process.exit(2); }
if (opt.transcript && !opt.log) { console.error('--transcript only works with --log'); process.exit(2); }
if (!Number.isFinite(opt.interval) || opt.interval < 1 || opt.interval > 120) { if (!LOG_MODE) console.error('--interval must be 1-120 seconds'); fail(2); }

// ---------------------------------------------------------------- locate transcripts
if (LOG_MODE) process.on('uncaughtException', (e) => { try { logError('uncaught', e); } catch { /* ignore */ } process.exit(0); });
function findProjectDir() {
  if (opt.projectDir) return path.resolve(opt.projectDir);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const slug = root.replace(/[^A-Za-z0-9]/g, '-');
  const base = path.join(os.homedir(), '.claude', 'projects');
  let names;
  try { names = fs.readdirSync(base); } catch (e) {
    console.error(`Cannot read ${base}: ${e.message}`); process.exit(1);
  }
  const hit = names.find((n) => n === slug) || names.find((n) => n.toLowerCase() === slug.toLowerCase());
  if (!hit) { console.error(`No transcript folder for this project (looked for "${slug}" in ${base}).`); process.exit(1); }
  return path.join(base, hit);
}
const projectDir = opt.log || opt.viewLog ? null : findProjectDir(); // hook mode gets the transcript path from the hook input

function listSessions() {
  return fs.readdirSync(projectDir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => {
      const file = path.join(projectDir, f);
      let mtime = 0;
      try { mtime = fs.statSync(file).mtimeMs; } catch { /* vanished */ }
      return { id: f.slice(0, -6), file, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);
}
function walk(dir, out = []) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- privacy helpers
function mask(s) {
  return String(s)
    .replace(/\b[A-Za-z][\w+.-]*:\/\/[^\s/:@]+:[^\s@]+@\S+/g, '[redacted-url]')
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|key)\b\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\bbearer\s+\S{8,}/gi, 'bearer [redacted]')
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|xox[abp]|AKIA|eyJ)[A-Za-z0-9_.\-]{8,}/g, '[redacted]')
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, '[redacted]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]');
}
function shortTitle(text, n = 60) {
  const t = mask(
    String(text)
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
      .replace(/<\/?pasted_content[^>]*>/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  return t.length > n ? `${t.slice(0, n - 1)}…` : (t || '(no text)');
}

// ---------------------------------------------------------------- incremental transcript reader
const FIELDS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'];
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function humanText(entry) {
  const c = entry.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    if (c.some((b) => b.type === 'tool_result')) return null;
    const t = c.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    return t || null;
  }
  return null;
}

// Reads only the bytes appended since the last poll. A trailing line without newline is
// kept (the writer may be mid-line) unless it already parses, or `final` is set (one-shot).
class Tail {
  constructor(file) { this.file = file; this.offset = 0; this.rest = Buffer.alloc(0); }
  poll(final) {
    let fd;
    try { fd = fs.openSync(this.file, 'r'); } catch (e) { return { error: e.code || e.message }; }
    try {
      const st = fs.fstatSync(fd);
      let reset = false;
      if (st.size < this.offset) { this.offset = 0; this.rest = Buffer.alloc(0); reset = true; } // truncated/rewritten
      const n = st.size - this.offset;
      let chunk = Buffer.alloc(0);
      if (n > 0) {
        chunk = Buffer.alloc(n);
        let got = 0;
        while (got < n) {
          const r = fs.readSync(fd, chunk, got, n - got, this.offset + got);
          if (r <= 0) break;
          got += r;
        }
        chunk = chunk.subarray(0, got);
        this.offset += got;
      }
      const buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
      const nl = buf.lastIndexOf(10);
      let lines = [];
      if (nl >= 0) { lines = buf.subarray(0, nl).toString('utf8').split('\n'); this.rest = Buffer.from(buf.subarray(nl + 1)); } else this.rest = Buffer.from(buf);
      if (this.rest.length) {
        const s = this.rest.toString('utf8');
        if (final) { lines.push(s); this.rest = Buffer.alloc(0); } else {
          try { JSON.parse(s); lines.push(s); this.rest = Buffer.alloc(0); } catch { /* still being written */ }
        }
      }
      return { lines, reset, mtimeMs: st.mtimeMs };
    } catch (e) { return { error: e.code || e.message }; } finally { fs.closeSync(fd); }
  }
}

// Everything derived from one transcript file; ingest() is called once per complete line.
class FileState {
  constructor(file, ownerId, isMain) {
    this.file = file; this.ownerId = ownerId; this.isMain = isMain;
    this.tail = new Tail(file); this.readError = null; this.everRead = false; this.mtimeMs = null;
    this.reset();
  }
  reset() {
    this.reqMap = new Map(); this.spawns = []; this.results = []; this.notices = []; this.cands = [];
    this.noUsageKeys = new Set(); this.firstTs = null; this.lastTs = null; this.bad = 0;
    this.hasHumanOrigin = false; this.aiTitle = null;
  }
  poll(final) {
    const r = this.tail.poll(final);
    if (r.error) { this.readError = r.error; return; }
    this.readError = null; this.everRead = true; this.mtimeMs = r.mtimeMs;
    if (r.reset) this.reset();
    for (const line of r.lines) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { this.bad++; continue; }
      this.ingest(e);
    }
  }
  ingest(e) {
    if (e.timestamp) {
      if (!this.firstTs || e.timestamp < this.firstTs) this.firstTs = e.timestamp;
      if (!this.lastTs || e.timestamp > this.lastTs) this.lastTs = e.timestamp;
    }
    if (this.isMain) {
      if (e.type === 'ai-title' && e.aiTitle) this.aiTitle = e.aiTitle;
      if (e.type === 'user' && e.origin?.kind === 'human') this.hasHumanOrigin = true;
      if (e.type === 'user' && e.isSidechain !== true && !e.toolUseResult) {
        const t = humanText(e);
        if (t !== null) {
          const kind = e.origin?.kind;
          this.cands.push({ ts: e.timestamp, kind, lt: /^\s*</.test(t) && !/^\s*<pasted_content/.test(t), raw: !kind || kind === 'human' ? t.slice(0, 20000) : '' });
        }
      }
    }
    if (e.type === 'assistant' && e.message && !(this.isMain && e.isSidechain === true)) {
      for (const b of Array.isArray(e.message.content) ? e.message.content : []) {
        if (b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task')) {
          this.spawns.push({ toolUseId: b.id, ts: e.timestamp, ownerId: this.ownerId, description: b.input?.description, subagentType: b.input?.subagent_type });
        }
      }
      const key = e.message.id || e.requestId || e.uuid;
      const u = e.message.usage;
      if (!u || typeof u !== 'object') {
        if (e.message.model !== '<synthetic>') this.noUsageKeys.add(key);
      } else {
        let r = this.reqMap.get(key);
        if (!r) { r = { key, ts: e.timestamp, model: e.message.model || null, v: {} }; this.reqMap.set(key, r); }
        if (!r.model && e.message.model) r.model = e.message.model;
        for (const f of FIELDS) if (isNum(u[f])) r.v[f] = Math.max(r.v[f] ?? 0, u[f]);
      }
    }
    if (e.type === 'attachment' && typeof e.attachment?.prompt === 'string' && e.attachment.prompt.includes('<task-notification>')) {
      const p = e.attachment.prompt;
      const id = p.match(/<task-id>([^<]+)<\/task-id>/)?.[1];
      const status = p.match(/<status>([^<]*)<\/status>/)?.[1]?.trim() || null;
      const u = e.attachment.usage;
      if (id) this.notices.push({ agentId: id, status, totalTokens: u && isNum(u.totalTokens) ? u.totalTokens : null });
    }
    if (e.type === 'user' && e.toolUseResult && typeof e.toolUseResult === 'object' && e.toolUseResult.agentId) {
      const tr = Array.isArray(e.message?.content) ? e.message.content.find((b) => b.type === 'tool_result') : null;
      const t = e.toolUseResult;
      this.results.push({
        agentId: t.agentId, toolUseId: tr?.tool_use_id, ownerId: this.ownerId, description: t.description, agentType: t.agentType,
        reportedTokens: isNum(t.totalTokens) ? t.totalTokens : null, status: t.status, resolvedModel: t.resolvedModel,
      });
    }
  }
}

class Session {
  constructor(id, file) {
    this.id = id; this.file = file; this.dir = path.join(path.dirname(file), id);
    this.main = new FileState(file, 'main', true);
    this.agentFiles = new Map(); // agentId -> { id, file, state, metaFile, meta, metaStatus, metaMtime }
  }
  refresh(final) {
    this.main.poll(final);
    for (const f of walk(this.dir).sort()) {
      const m = path.basename(f).match(/^agent-(.+)\.jsonl$/);
      if (!m) continue;
      let a = this.agentFiles.get(m[1]);
      if (!a) {
        a = { id: m[1], file: f, state: new FileState(f, m[1], false), metaFile: f.replace(/\.jsonl$/, '.meta.json'), meta: null, metaStatus: 'missing', metaMtime: null };
        this.agentFiles.set(m[1], a);
      }
      a.state.poll(final);
      this.refreshMeta(a);
    }
  }
  refreshMeta(a) {
    let st;
    try { st = fs.statSync(a.metaFile); } catch (e) { a.meta = null; a.metaStatus = e.code === 'ENOENT' ? 'missing' : 'unreadable'; a.metaMtime = null; return; }
    if (a.metaStatus === 'ok' && a.metaMtime === st.mtimeMs) return;
    try { a.meta = JSON.parse(fs.readFileSync(a.metaFile, 'utf8')); a.metaStatus = 'ok'; a.metaMtime = st.mtimeMs; } catch {
      a.meta = null; a.metaStatus = 'unreadable'; a.metaMtime = null; // may be mid-write: retried next refresh
    }
  }
}

// ---------------------------------------------------------------- build the report model
const ACTIVE_MS = 90_000;
const zero = () => ({ in: 0, cw: 0, cr: 0, out: 0, reqs: 0, partial: 0 });
function add(b, r) {
  b.in += r.v.input_tokens ?? 0; b.cw += r.v.cache_creation_input_tokens ?? 0;
  b.cr += r.v.cache_read_input_tokens ?? 0; b.out += r.v.output_tokens ?? 0;
  b.reqs++; if (r.missing.length) b.partial++;
  return b;
}
const total = (b) => b.in + b.cw + b.cr + b.out;
function sum(rs) { const b = zero(); for (const r of rs) add(b, r); return b; }
function agentModels(a) {
  const ms = [...new Set(a.requests.map((r) => r.model).filter(Boolean))];
  if (ms.length) return ms;
  return a.meta?.model ? [`${a.meta.model} (meta only)`] : [];
}
function agentDuration(a) {
  if (a.firstTs && a.lastTs) return Date.parse(a.lastTs) - Date.parse(a.firstTs);
  return null;
}

function statusOf(a, now) {
  const n = a.notice;
  if (n?.status === 'completed') return 'done';
  if (n?.status === 'failed' || n?.status === 'killed') return n.status;
  if (a.meta?.finished === true) return 'done';
  if (a.res?.status === 'completed') return 'done';
  if (!a.readable || a.metaStatus !== 'ok') return 'unknown';
  if (a.state?.mtimeMs != null && now - a.state.mtimeMs < ACTIVE_MS) return 'running';
  return 'unknown';
}

function build(sess, now = Date.now()) {
  const problems = [];
  const problem = (where, what) => problems.push({ where, what });
  const sessLabel = `session ${sess.id.slice(0, 8)}`;
  const main = sess.main;
  if (main.readError) problem(sessLabel, `transcript unreadable: ${main.readError}`);
  if (main.bad) problem(sessLabel, `${main.bad} unparseable line(s) skipped - totals may be incomplete`);

  // requests, each message id counted once across all transcripts
  const seen = new Set();
  const collect = (st) => {
    const requests = []; let cross = 0;
    for (const r of st.reqMap.values()) {
      if (seen.has(r.key)) { cross++; continue; }
      seen.add(r.key);
      requests.push({ key: r.key, ts: r.ts, model: r.model, v: r.v, missing: FIELDS.filter((f) => r.v[f] === undefined) });
    }
    const noUsage = [...st.noUsageKeys].filter((k) => !st.reqMap.has(k)).length;
    return { requests, cross, noUsage };
  };
  const mainC = collect(main);
  if (mainC.noUsage) problem(sessLabel, `${mainC.noUsage} main-session assistant message(s) without usage data`);
  if (mainC.cross) problem(sessLabel, `${mainC.cross} request(s) skipped as duplicates of another transcript`);

  const agents = new Map();
  for (const af of sess.agentFiles.values()) {
    const label = `agent ${af.id.slice(0, 8)}`;
    if (af.metaStatus !== 'ok') problem(label, `${path.basename(af.metaFile)} ${af.metaStatus}`);
    const st = af.state;
    const node = { id: af.id, file: af.file, meta: af.meta, metaStatus: af.metaStatus, state: st, readable: st.everRead, requests: [], spawns: st.spawns, results: st.results, notices: st.notices, firstTs: st.firstTs, lastTs: st.lastTs };
    if (st.readError) problem(label, `transcript unreadable: ${st.readError}`);
    if (st.everRead) {
      if (st.bad) problem(label, `${st.bad} unparseable line(s) skipped - totals may be incomplete`);
      const c = collect(st);
      node.requests = c.requests;
      if (c.noUsage) problem(label, `${c.noUsage} assistant message(s) without usage data`);
      if (c.cross) problem(label, `${c.cross} request(s) skipped as duplicates of another transcript`);
      if (!node.requests.length) problem(label, 'transcript has no assistant requests with usage');
    }
    agents.set(af.id, node);
  }

  // link agents -> parents
  const spawnByToolUse = new Map();
  for (const s of [...main.spawns, ...[...agents.values()].flatMap((a) => a.spawns)]) spawnByToolUse.set(s.toolUseId, s);
  const noticeByAgent = new Map();
  for (const n of [...main.notices, ...[...agents.values()].flatMap((a) => a.notices)]) noticeByAgent.set(n.agentId, n);
  const resultByAgent = new Map();
  for (const r of [...main.results, ...[...agents.values()].flatMap((a) => a.results)]) resultByAgent.set(r.agentId, r);

  for (const [id] of resultByAgent) {
    if (!agents.has(id)) {
      problem(`agent ${id.slice(0, 8)}`, 'launched, but transcript file not found - usage unknown');
      agents.set(id, { id, file: null, meta: null, metaStatus: 'missing', state: null, readable: false, requests: [], spawns: [], results: [], notices: [], firstTs: null, lastTs: null });
    }
  }

  const promptStarts = [];
  const fileHasOrigin = main.hasHumanOrigin;
  for (const c of main.cands) {
    const human = c.kind ? c.kind === 'human' : (fileHasOrigin ? false : !c.lt);
    if (human) promptStarts.push({ ts: c.ts, title: shortTitle(c.raw) });
  }
  const promptIndexAt = (ts) => {
    let idx = -1; // -1 = before first prompt
    for (let i = 0; i < promptStarts.length; i++) if (ts && promptStarts[i].ts <= ts) idx = i;
    return idx;
  };

  for (const a of agents.values()) {
    const res = resultByAgent.get(a.id);
    const notice = noticeByAgent.get(a.id);
    const toolUseId = a.meta?.toolUseId || res?.toolUseId;
    const sp = toolUseId ? spawnByToolUse.get(toolUseId) : null;
    a.parentId = sp ? sp.ownerId : null;
    a.launchTs = sp?.ts || a.firstTs;
    a.type = a.meta?.agentType || sp?.subagentType || res?.agentType || null;
    a.desc = a.meta?.description || sp?.description || res?.description || null;
    a.res = res || null;
    a.notice = notice || null;
    a.reported = res?.reportedTokens ?? notice?.totalTokens ?? null;
    if (!sp) problem(`agent ${a.id.slice(0, 8)}`, 'parent launch not found in any transcript - listed as unattributed');
    if (!a.type) problem(`agent ${a.id.slice(0, 8)}`, 'agent type unknown (meta.json missing/incomplete)');
  }
  for (const a of agents.values()) {
    let cur = a, hops = 0;
    while (cur.parentId && cur.parentId !== 'main' && agents.has(cur.parentId) && hops++ < 50) cur = agents.get(cur.parentId);
    a.depth = 1;
    for (let p = a, h = 0; p.parentId && p.parentId !== 'main' && agents.has(p.parentId) && h++ < 50; p = agents.get(p.parentId)) a.depth++;
    a.promptIdx = cur.parentId === 'main' ? promptIndexAt(cur.launchTs) : -2; // -2 = unattributed
    a.status = statusOf(a, now);
  }

  const allReq = [];
  for (const r of mainC.requests) { r.agent = null; r.promptIdx = promptIndexAt(r.ts); allReq.push(r); }
  for (const a of agents.values()) for (const r of a.requests) { r.agent = a; r.promptIdx = a.promptIdx; allReq.push(r); }
  for (const r of allReq) if (r.missing.length) problem(r.agent ? `agent ${r.agent.id.slice(0, 8)}` : sessLabel, `request ${String(r.key).slice(-8)} missing ${r.missing.join(', ')}`);

  const childrenOf = (pid) => [...agents.values()].filter((a) => a.parentId === pid).sort((x, y) => (x.launchTs || '').localeCompare(y.launchTs || ''));
  function treeFor(promptIdx) {
    const out = [];
    const visit = (parent) => { for (const c of childrenOf(parent)) { if (c.promptIdx === promptIdx || parent !== 'main') { out.push(c); visit(c.id); } } };
    if (promptIdx === -2) {
      for (const a of agents.values()) if (a.promptIdx === -2 && !out.includes(a)) out.push(a);
    } else {
      for (const c of childrenOf('main')) if (c.promptIdx === promptIdx) { out.push(c); visit(c.id); }
    }
    return out;
  }

  const promptList = promptStarts.map((p, i) => ({ idx: i, ...p }));
  if (allReq.some((r) => r.promptIdx === -1) || [...agents.values()].some((a) => a.promptIdx === -1)) promptList.unshift({ idx: -1, ts: null, title: '(before first prompt)' });
  if ([...agents.values()].some((a) => a.promptIdx === -2)) promptList.push({ idx: -2, ts: null, title: '(agents with unknown parent)' });
  const promptData = promptList.map((p) => {
    const label = p.idx >= 0 ? `Prompt ${p.idx + 1}` : p.title;
    const mainReq = mainC.requests.filter((r) => r.promptIdx === p.idx);
    const reqs = allReq.filter((r) => r.promptIdx === p.idx);
    return { ...p, label, mainReq, ag: treeFor(p.idx), totals: sum(reqs), mainTotals: sum(mainReq) };
  });

  return { sess, aiTitle: main.aiTitle, agents, allReq, promptStarts, promptData, problems, mainFile: main.file };
}

// ---------------------------------------------------------------- formatting
const fmt = (n) => n.toLocaleString('en-US');
function cell(b, v) { // value of bucket b, honest about missing data
  if (!b.reqs) return 'n/a';
  return fmt(v) + (b.partial ? '*' : '');
}
function dur(ms) {
  if (ms == null) return 'n/a';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m${String(x).padStart(2, '0')}s` : m ? `${m}m${String(x).padStart(2, '0')}s` : `${x}s`;
}
const tsFmt = (t) => (t ? t.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : 'n/a');
const clip = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

function problemLines(problems) {
  if (!problems.length) return ['Data problems: none'];
  const uniq = [...new Map(problems.map((p) => [`${p.where}|${p.what}`, p])).values()];
  return [`Data problems (${uniq.length}):`, ...uniq.slice(0, 60).map((p) => `  - ${p.where}: ${p.what}`), ...(uniq.length > 60 ? [`  ... ${uniq.length - 60} more`] : [])];
}

// ---------------------------------------------------------------- one-shot text report
function line(cols, widths) { return cols.map((c, i) => (i === 0 ? String(c).padEnd(widths[i]) : String(c).padStart(widths[i]))).join('  '); }
const W = [46, 6, 12, 12, 12, 12, 13];
const HDR = line(['', 'reqs', 'input', 'cache write', 'cache read', 'output', 'total'], W);
const usageCols = (b) => [b.reqs || 'n/a', cell(b, b.in), cell(b, b.cw), cell(b, b.cr), cell(b, b.out), cell(b, total(b))];

function printText(M, isLatest) {
  const L = [];
  L.push(`Token usage - ${M.sess.id}${M.aiTitle ? `  "${shortTitle(M.aiTitle, 70)}"` : ''}`);
  L.push(`Transcript: ${M.mainFile}`);
  L.push(`Times are UTC. Agents: ${M.agents.size}. Prompts: ${M.promptStarts.length}. Requests counted once each: ${M.allReq.length}.`);
  if (isLatest) L.push('(latest session - may still be in progress; its last requests may not be written yet)');
  L.push('');
  for (const p of M.promptData) {
    L.push(`${p.label}${p.ts ? `  ${tsFmt(p.ts)}` : ''}  "${p.title}"`);
    L.push(HDR);
    const mm = [...new Set(p.mainReq.map((r) => r.model).filter(Boolean))].join(', ') || 'n/a';
    L.push(line([clip(`  main session [${mm}]`, W[0]), ...usageCols(p.mainTotals)], W));
    for (const a of p.ag) {
      const ind = '  '.repeat(a.depth);
      const b = sum(a.requests);
      const own = a.readable ? usageCols(b) : ['n/a', 'n/a', 'n/a', 'n/a', 'n/a', 'n/a'];
      L.push(line([clip(`${ind}${a.type || 'unknown-type'} ${a.id.slice(0, 7)}`, W[0]), ...own], W));
      const models = agentModels(a).join(', ') || 'n/a';
      const rep = a.reported != null ? ` | harness-reported totalTokens ${fmt(a.reported)}` : '';
      L.push(`${ind}  "${clip(mask(a.desc || '(no description)'), 60)}"  model ${models}`);
      L.push(`${ind}  start ${tsFmt(a.firstTs || a.launchTs)}  duration ${dur(agentDuration(a))}${a.meta?.finished === false ? ' (not finished)' : ''}${rep}`);
    }
    L.push(line(['  PROMPT TOTAL (main + agents)', ...usageCols(p.totals)], W));
    L.push('');
  }
  const group = (title, keyFn) => {
    const m = new Map();
    for (const r of M.allReq) { const k = keyFn(r) ?? 'unknown'; (m.get(k) || m.set(k, []).get(k)).push(r); }
    L.push(title); L.push(HDR);
    for (const [k, rs] of [...m].sort((a, b) => total(sum(b[1])) - total(sum(a[1])))) L.push(line([clip(`  ${k}`, W[0]), ...usageCols(sum(rs))], W));
    L.push('');
  };
  group('Totals per agent type (own requests, nested agents counted under their own type)', (r) => (r.agent ? r.agent.type : '(main session)'));
  group('Totals per model', (r) => r.model);
  L.push('Grand total'); L.push(HDR);
  L.push(line(['  session', ...usageCols(sum(M.allReq))], W));
  L.push('');
  L.push('Notes: * = some requests were missing usage fields; n/a = no data. cache write = cache_creation_input_tokens, cache read = cache_read_input_tokens.');
  L.push('"harness-reported totalTokens" is the figure the harness stores for an agent (Agent result / task notification). It is not a sum over requests, so it differs from the totals above.');
  L.push('');
  L.push(...problemLines(M.problems));
  console.log(L.join('\n'));
}

// ---------------------------------------------------------------- CSV output
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula guard
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function printCsv(M) {
  const head = ['row_type', 'prompt_no', 'prompt_title', 'agent_id', 'parent_id', 'depth', 'agent_type', 'model', 'description',
    'start_utc', 'duration_s', 'requests', 'input', 'cache_write', 'cache_read', 'output', 'total', 'reported_total_tokens', 'notes'];
  const out = [head.join(',')];
  const u = (b) => (b.reqs ? [b.reqs, b.in, b.cw, b.cr, b.out, total(b)] : ['n/a', 'n/a', 'n/a', 'n/a', 'n/a', 'n/a']);
  const note = (b) => (b.partial ? `${b.partial} request(s) missing usage fields` : '');
  const emit = (a) => out.push(a.map(csvCell).join(','));
  for (const p of M.promptData) {
    const pn = p.idx >= 0 ? p.idx + 1 : p.label;
    emit(['main', pn, p.title, 'main', '', 0, '(main session)', [...new Set(p.mainReq.map((r) => r.model))].join('|'), '', p.ts || '', '', ...u(p.mainTotals), '', note(p.mainTotals)]);
    for (const a of p.ag) {
      const b = sum(a.requests);
      emit(['agent', pn, p.title, a.id, a.parentId || '', a.depth, a.type || 'unknown', agentModels(a).join('|'), mask(a.desc || ''),
        a.firstTs || a.launchTs || '', agentDuration(a) == null ? 'n/a' : Math.round(agentDuration(a) / 1000),
        ...(a.readable ? u(b) : ['n/a', 'n/a', 'n/a', 'n/a', 'n/a', 'n/a']), a.reported ?? '', a.readable ? note(b) : 'transcript missing/unreadable']);
    }
    emit(['prompt_total', pn, p.title, '', '', '', '', '', '', '', '', ...u(p.totals), '', note(p.totals)]);
  }
  const grp = (type, keyFn) => {
    const m = new Map();
    for (const r of M.allReq) { const k = keyFn(r) ?? 'unknown'; (m.get(k) || m.set(k, []).get(k)).push(r); }
    for (const [k, rs] of m) { const b = sum(rs); emit([type, '', '', '', '', '', type === 'agent_type_total' ? k : '', type === 'model_total' ? k : '', '', '', '', ...u(b), '', note(b)]); }
  };
  grp('agent_type_total', (r) => (r.agent ? r.agent.type : '(main session)'));
  grp('model_total', (r) => r.model);
  const g = sum(M.allReq);
  emit(['grand_total', '', '', '', '', '', '', '', '', '', '', ...u(g), '', note(g)]);
  console.log(out.join('\n'));
  console.error(problemLines(M.problems).join('\n'));
}

// ---------------------------------------------------------------- Markdown history
// .claude/token-history/YYYY-MM.md (month = local date of the prompt). One entry per prompt,
// identified by session id + prompt start time. Entries are updated in place and never
// deleted, so they outlive the transcripts. Only a short masked title is stored - never the
// prompt text. Numbers are exact. Counting is NOT done here: entries are rendered from the
// same build() model as the normal report.
const HIST_DIR = process.env.TOKEN_HISTORY_DIR
  ? path.resolve(process.env.TOKEN_HISTORY_DIR)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'token-history');
const LOG_FILE = path.join(HIST_DIR, 'token-usage.log');
const ERR_FILE = path.join(HIST_DIR, 'token-usage-errors.log');
const REPORT_FILE = path.join(HIST_DIR, 'token-usage-report.md');
let LOCK_WAIT_MS = 6000;
const HIST_QUIET_MS = 30_000; // newest prompt: no transcript write for this long = finished
const p2 = (n) => String(n).padStart(2, '0');
function localParts(ts) {
  const d = new Date(ts);
  if (!ts || Number.isNaN(d.getTime())) return null;
  return { ym: `${d.getFullYear()}-${p2(d.getMonth() + 1)}`, ymd: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, hm: `${p2(d.getHours())}:${p2(d.getMinutes())}` };
}
const mdCell = (s) => String(s).replace(/[|`]/g, ' ').replace(/</g, '&lt;').replace(/\s+/g, ' ').trim();
const exactN = (b, v) => (b.reqs ? `${v}${b.partial ? '*' : ''}` : 'n/a');

function historyEntry(M, p) { // -> { key, ts, ym, total, text } or null when the prompt has no usable start time
  const lp = p.idx >= 0 ? localParts(p.ts) : null;
  if (!lp) return null;
  const sid = M.sess.id;
  const numCols = (b, ok = true) => (ok && b.reqs ? [exactN(b, b.in), exactN(b, b.cw), exactN(b, b.cr), exactN(b, b.out), exactN(b, total(b))] : ['n/a', 'n/a', 'n/a', 'n/a', 'n/a']);
  const row = (cells) => `| ${cells.join(' | ')} |`;
  const mm = [...new Set(p.mainReq.map((r) => r.model).filter(Boolean))].join(', ') || 'n/a';
  const lines = [
    row(['Task', 'Agent type', 'Model', 'Input', 'Cache write', 'Cache read', 'Output', 'Total']),
    '|---|---|---|---:|---:|---:|---:|---:|',
    row(['main session', '-', mdCell(mm), ...numCols(p.mainTotals)]),
  ];
  for (const a of p.ag) {
    const task = `${a.depth > 1 ? '+ ' : ''}${mdCell(clip(mask(a.desc || '(no description)'), 80))}`;
    lines.push(row([task, mdCell(a.type || 'unknown'), mdCell(agentModels(a).join(', ') || 'n/a'), ...numCols(sum(a.requests), a.readable)]));
  }
  lines.push(row(['**Prompt total**', '', '', ...numCols(p.totals)]));
  const partial = p.totals.partial || p.ag.some((a) => !a.readable);
  const nums = (b, ok = true) => (ok && b.reqs
    ? { requests: b.reqs, input: b.in, cache_write: b.cw, cache_read: b.cr, output: b.out, total: total(b), partial: b.partial > 0 }
    : { requests: null, input: null, cache_write: null, cache_read: null, output: null, total: null, partial: null });
  const rec = {
    key: `${sid}|${p.ts}`, session: sid, prompt: p.idx + 1, start: p.ts, title: p.title,
    totals: nums(p.totals),
    rows: [
      { task: 'main session', agent: null, model: mm, ...nums(p.mainTotals) },
      ...p.ag.map((a) => ({ task: clip(mask(a.desc || '(no description)'), 80), agent: a.type || 'unknown', model: agentModels(a).join(', ') || null, depth: a.depth, status: a.status, ...nums(sum(a.requests), a.readable) })),
    ],
  };
  const text = [
    `<!-- token-entry session=${sid} start=${p.ts} prompt=${p.idx + 1} total=${total(p.totals)} -->`,
    `## ${lp.ymd} ${lp.hm} - Prompt ${p.idx + 1} - session ${sid}`,
    '',
    `> "${mdCell(p.title)}"`,
    '',
    ...lines,
    '',
    `Requests: ${p.totals.reqs} | Agents: ${p.ag.length} | Time is local${partial ? ' | * = some usage fields missing, n/a = no data' : ''}`,
    '<!-- /token-entry -->',
    '',
  ].join('\n');
  return { key: `${sid}|${p.ts}`, ts: p.ts, ym: lp.ym, total: total(p.totals), text, line: JSON.stringify(rec) };
}

const ENTRY_RE = /<!-- token-entry ([^\n]*?) -->\r?\n[\s\S]*?<!-- \/token-entry -->\r?\n?/g;
function parseEntries(content) {
  const out = [];
  for (const m of content.matchAll(ENTRY_RE)) {
    const at = Object.fromEntries([...m[1].matchAll(/(\w+)=(\S+)/g)].map((x) => [x[1], x[2]]));
    out.push({ index: m.index, length: m[0].length, key: `${at.session}|${at.start}`, start: at.start || '', total: Number(at.total), text: m[0] });
  }
  return out;
}
const sameText = (a, b) => a.replace(/\r\n/g, '\n').trimEnd() === b.replace(/\r\n/g, '\n').trimEnd();

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
// Cross-process lock (lock file created exclusively). A lock older than 30 s is a crash leftover.
function withHistoryLock(fn) {
  fs.mkdirSync(HIST_DIR, { recursive: true });
  const lock = path.join(HIST_DIR, '.lock');
  const t0 = Date.now();
  let fd;
  for (;;) {
    try { fd = fs.openSync(lock, 'wx'); fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}`); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) { fs.unlinkSync(lock); continue; } } catch { /* released meanwhile */ }
      if (Date.now() - t0 > LOCK_WAIT_MS) throw new Error('history is locked by another process');
      sleepMs(40 + Math.floor(Math.random() * 80));
    }
  }
  try { return fn(); } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lock); } catch { /* ignore */ }
  }
}

// Writes/updates the entries. Under the lock the file is re-read, so concurrent writers merge.
// An entry is only replaced by one with at least as many tokens (late data wins, a stale or
// truncated transcript never shrinks a saved entry). Returns counts + file names.
// token-usage.log: one JSON line per prompt, same key + same "never shrink" rule as the Markdown.
function upsertLog(entries) {
  const out = { added: 0, updated: 0, unchanged: 0, kept: 0 };
  withHistoryLock(() => {
    let raw = null;
    try { raw = fs.readFileSync(LOG_FILE, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const rows = (raw || '').split(/\r?\n/).filter((l) => l.trim()).map((line) => {
      try { const o = JSON.parse(line); return { line, key: o.key, start: o.start || '', total: o.totals?.total }; } catch { return { line, key: null, start: '', total: NaN }; } // unparseable lines are kept untouched
    });
    let changed = raw === null; // create the file when missing
    for (const e of [...entries].sort((a, b) => a.ts.localeCompare(b.ts))) {
      const i = rows.findIndex((x) => x.key === e.key);
      const item = { line: e.line, key: e.key, start: e.ts, total: e.total };
      if (i >= 0) {
        if (Number.isFinite(rows[i].total) && e.total < rows[i].total) out.kept++;
        else if (rows[i].line === e.line) out.unchanged++;
        else { rows[i] = item; out.updated++; changed = true; }
      } else {
        const j = rows.findIndex((x) => x.key && x.start > e.ts);
        if (j >= 0) rows.splice(j, 0, item); else rows.push(item);
        out.added++; changed = true;
      }
    }
    if (changed) {
      const tmp = `${LOG_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, rows.map((x) => x.line).join('\n') + (rows.length ? '\n' : ''));
      fs.renameSync(tmp, LOG_FILE); // atomic replace
    }
  });
  return out;
}

function saveEntries(entries) {
  const res = { added: 0, updated: 0, unchanged: 0, kept: 0, files: new Set(), log: upsertLog(entries) };
  const byMonth = new Map();
  for (const e of entries) (byMonth.get(e.ym) || byMonth.set(e.ym, []).get(e.ym)).push(e);
  for (const [ym, list] of byMonth) {
    const file = path.join(HIST_DIR, `${ym}.md`);
    withHistoryLock(() => {
      let content = '';
      try { content = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (!content) content = `# Token usage history ${ym}\n\nWritten by .claude/scripts/token-usage.mjs. Exact token numbers; local time. Entries are updated in place and never removed.\n\n`;
      let changed = false;
      for (const e of list.sort((a, b) => a.ts.localeCompare(b.ts))) {
        const found = parseEntries(content).find((x) => x.key === e.key);
        if (found) {
          if (Number.isFinite(found.total) && e.total < found.total) res.kept++;
          else if (sameText(found.text, e.text)) res.unchanged++;
          else { content = content.slice(0, found.index) + e.text + content.slice(found.index + found.length); res.updated++; changed = true; }
        } else {
          const next = parseEntries(content).find((x) => x.start > e.ts);
          if (next) content = content.slice(0, next.index) + e.text + '\n' + content.slice(next.index);
          else content = `${content.replace(/\s*$/, '\n\n')}${e.text}`;
          res.added++; changed = true;
        }
      }
      if (changed) {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, content);
        fs.renameSync(tmp, file); // atomic replace
      }
      res.files.add(file);
    });
  }
  return res;
}

// --watch: save a prompt once its work has finished (no agent running; for the newest prompt
// also no transcript write for HIST_QUIET_MS). Saved again when later usage changes it.
const histSeen = new Map(); // key -> entry text last written or confirmed
let histStatus = '';
let histWrites = 0;
function autoSave(M, sess) {
  const now = Date.now();
  let lastWrite = sess.main.mtimeMs || 0;
  for (const a of sess.agentFiles.values()) lastWrite = Math.max(lastWrite, a.state.mtimeMs || 0);
  const newest = M.promptStarts.length - 1;
  const todo = [];
  for (const p of M.promptData) {
    if (p.idx < 0 || p.ag.some((a) => a.status === 'running')) continue;
    if (p.idx === newest && now - lastWrite < HIST_QUIET_MS) continue;
    const e = historyEntry(M, p);
    if (e && histSeen.get(e.key) !== e.text) todo.push(e);
  }
  if (!histStatus) histStatus = 'History: waiting for a finished prompt';
  if (!todo.length) return;
  try {
    const r = saveEntries(todo);
    for (const e of todo) histSeen.set(e.key, e.text);
    histWrites += r.added + r.updated;
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const shown = [...r.files].map((f) => { const rel = path.relative(root, f); return (rel.startsWith('..') ? f : rel).split(path.sep).join('/'); }).join(', ');
    histStatus = `History: ${shown} - ${histWrites} saved, last ${new Date().toLocaleTimeString('en-GB')}`;
  } catch (e) {
    histStatus = `History: save failed, will retry (${String(e.message || e).slice(0, 80)})`;
  }
}

// --log (Claude Code hooks): silent, quick, never fails the hook. Re-checks every prompt of the session.
function logError(where, err) {
  try {
    fs.mkdirSync(HIST_DIR, { recursive: true });
    try { if (fs.statSync(ERR_FILE).size > 262144) fs.writeFileSync(ERR_FILE, fs.readFileSync(ERR_FILE, 'utf8').slice(-131072)); } catch { /* none yet */ }
    fs.appendFileSync(ERR_FILE, `${new Date().toISOString()} | ${where} | ${String((err && err.message) || err).replace(/\s+/g, ' ').slice(0, 300)}\n`);
  } catch { /* nothing more we can do - stay silent */ }
}
function runLogMode() {
  let event = 'unknown';
  try {
    LOCK_WAIT_MS = 4000;
    let input = {};
    if (opt.transcript) input = { transcript_path: opt.transcript, hook_event_name: 'manual' };
    else if (!process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8'));
    event = input.hook_event_name || 'unknown';
    let tp = input.transcript_path;
    if (!tp || typeof tp !== 'string') throw new Error('hook input has no transcript_path');
    tp = path.resolve(tp);
    let id = path.basename(tp).replace(/\.jsonl$/, '');
    if (/^agent-/.test(path.basename(tp)) && path.basename(path.dirname(tp)) === 'subagents') { // an agent file: use its main session
      const sdir = path.dirname(path.dirname(tp));
      id = path.basename(sdir);
      tp = path.join(path.dirname(sdir), `${id}.jsonl`);
    }
    if (!fs.existsSync(tp)) throw new Error(`transcript not found (${path.basename(tp)})`);
    const sess = new Session(id, tp);
    sess.refresh(false); // a half-written last line is left for the next run
    if (sess.main.readError) throw new Error(`transcript unreadable: ${sess.main.readError}`);
    const M = build(sess);
    saveEntries(M.promptData.map((p) => historyEntry(M, p)).filter(Boolean));
  } catch (e) {
    logError(event, e);
  }
}

// --view-log: token-usage.log -> token-usage-report.md. Read-only on the log.
function viewLog() {
  let raw;
  try { raw = fs.readFileSync(LOG_FILE, 'utf8'); } catch (e) { console.error(`Cannot read ${LOG_FILE}: ${e.code || e.message}`); process.exit(1); }
  const best = new Map(); // key -> latest revision (highest total; later line wins a tie)
  let skipped = 0, revisions = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { skipped++; continue; }
    if (!o || typeof o.key !== 'string' || !o.start || Number.isNaN(Date.parse(o.start)) || !o.totals || typeof o.totals !== 'object' || !Array.isArray(o.rows)) { skipped++; continue; }
    const prev = best.get(o.key);
    if (prev) { revisions++; if (!((o.totals.total ?? -1) < (prev.totals.total ?? -1))) best.set(o.key, o); } else best.set(o.key, o);
  }
  const prompts = [...best.values()].sort((a, b) => b.start.localeCompare(a.start)); // newest first

  const acc = () => ({ prompts: 0, requests: 0, input: 0, cw: 0, cr: 0, out: 0, total: 0, partial: false });
  const addRow = (a, r, isAgent) => {
    a.requests += r.requests || 0; a.input += r.input || 0; a.cw += r.cache_write || 0;
    a.cr += r.cache_read || 0; a.out += r.output || 0; a.total += r.total || 0;
    if (r.partial || (isAgent && r.requests == null)) a.partial = true;
  };
  const num = (v, partial) => (v == null ? 'n/a' : `${fmt(v)}${partial ? '*' : ''}`);
  const accCells = (a, withPrompts) => [...(withPrompts ? [fmt(a.prompts)] : []), ...[a.requests, a.input, a.cw, a.cr, a.out, a.total].map((v) => `${fmt(v)}${a.partial ? '*' : ''}`)];
  const table = (head, rows, right) => [
    `| ${head.join(' | ')} |`,
    `|${head.map((_, i) => (right.includes(i) ? '---:' : '---')).join('|')}|`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ];

  const byDay = new Map(), byAgent = new Map(), byModel = new Map(), sessions = new Set();
  const days = new Map(); // date -> prompts (already newest first)
  for (const p of prompts) {
    const lp = localParts(p.start);
    sessions.add(p.session || String(p.key).split('|')[0]);
    const d = byDay.get(lp.ymd) || byDay.set(lp.ymd, acc()).get(lp.ymd);
    d.prompts++; addRow(d, { requests: p.totals.requests, input: p.totals.input, cache_write: p.totals.cache_write, cache_read: p.totals.cache_read, output: p.totals.output, total: p.totals.total, partial: p.totals.partial }, false);
    (days.get(lp.ymd) || days.set(lp.ymd, []).get(lp.ymd)).push({ p, lp });
    for (const r of p.rows) {
      const ak = r.agent || '(main session)', mk = r.model || 'unknown';
      addRow(byAgent.get(ak) || byAgent.set(ak, acc()).get(ak), r, !!r.agent);
      addRow(byModel.get(mk) || byModel.set(mk, acc()).get(mk), r, !!r.agent);
    }
  }
  const cols = ['Requests', 'Input', 'Cache write', 'Cache read', 'Output', 'Total'];
  const sorted = (m) => [...m].sort((a, b) => b[1].total - a[1].total);
  const grand = acc();
  for (const a of byDay.values()) { grand.prompts += a.prompts; for (const k of ['requests', 'input', 'cw', 'cr', 'out', 'total']) grand[k] += a[k]; grand.partial = grand.partial || a.partial; }

  const out = [
    '# Token usage report', '',
    `Generated from \`.claude/token-history/token-usage.log\` on ${localParts(new Date().toISOString()).ymd} ${localParts(new Date().toISOString()).hm} (local time). Token numbers are exact; the newest prompts are first.`,
    `${fmt(prompts.length)} prompt(s) in ${fmt(sessions.size)} session(s) over ${fmt(byDay.size)} day(s). Skipped ${fmt(skipped)} unreadable line(s)${revisions ? `; ${fmt(revisions)} older revision(s) ignored` : ''}.`,
    '`*` = some usage data was missing, so the number may be too low. `n/a` = no data.', '',
    '## Daily totals', '',
    ...table(['Date', 'Prompts', ...cols], [...[...byDay].sort((a, b) => b[0].localeCompare(a[0])).map(([d, a]) => [d, ...accCells(a, true)]), ['**All days**', ...accCells(grand, true).map((x) => `**${x}**`)]], [1, 2, 3, 4, 5, 6, 7]), '',
    '## Totals by agent type', '', 'Own requests of each agent type; the main session is its own line.', '',
    ...table(['Agent type', ...cols], sorted(byAgent).map(([k, a]) => [mdCell(k), ...accCells(a, false)]), [1, 2, 3, 4, 5, 6]), '',
    '## Totals by model', '', 'Grouped by the model text of each row. A row that used two models is listed under both names together.', '',
    ...table(['Model', ...cols], sorted(byModel).map(([k, a]) => [mdCell(k), ...accCells(a, false)]), [1, 2, 3, 4, 5, 6]), '',
  ];
  for (const [date, list] of [...days].sort((a, b) => b[0].localeCompare(a[0]))) {
    const d = byDay.get(date);
    out.push(`## ${date}`, '', `Day total: ${fmt(d.prompts)} prompt(s), ${fmt(d.total)}${d.partial ? '*' : ''} tokens.`, '');
    for (const { p, lp } of list) {
      const t = p.totals;
      out.push(`### ${lp.hm} - Prompt ${p.prompt ?? '?'} - "${mdCell(p.title || '(no title)')}"`, '',
        `Session ${String(p.session || String(p.key).split('|')[0]).slice(0, 8)} | ${fmt(t.requests ?? 0)} request(s) | ${fmt(p.rows.filter((r) => r.agent).length)} agent(s)`, '');
      const rows = p.rows.map((r) => [
        `${(r.depth || 0) > 1 ? '+ ' : ''}${mdCell(r.task || '')}`, mdCell(r.agent || '-'), mdCell(r.model || 'n/a'),
        ...['input', 'cache_write', 'cache_read', 'output', 'total'].map((k) => num(r[k], r.partial)),
      ]);
      rows.push(['**Prompt total**', '', '', ...['input', 'cache_write', 'cache_read', 'output', 'total'].map((k) => `**${num(t[k], t.partial)}**`)]);
      out.push(...table(['Task', 'Agent', 'Model', 'Input', 'Cache write', 'Cache read', 'Output', 'Total'], rows, [3, 4, 5, 6, 7]), '');
    }
  }
  fs.mkdirSync(HIST_DIR, { recursive: true });
  const tmp = `${REPORT_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${out.join('\n')}\n`);
  fs.renameSync(tmp, REPORT_FILE); // atomic replace
  console.log(`Wrote ${REPORT_FILE}`);
  console.log(`  ${prompts.length} prompt(s), ${sessions.size} session(s), ${byDay.size} day(s); skipped ${skipped} unreadable line(s)${revisions ? `, ${revisions} older revision(s) ignored` : ''}.`);
}

function saveAllMarkdown(M) { // --save-md: every prompt of the session, finished or not
  const entries = M.promptData.map((p) => historyEntry(M, p)).filter(Boolean);
  const r = saveEntries(entries);
  const skipped = M.promptData.filter((p) => p.idx >= 0).length - entries.length;
  console.log(`Session ${M.sess.id}: ${entries.length} prompt(s) - ${r.added} added, ${r.updated} updated, ${r.unchanged} unchanged${r.kept ? `, ${r.kept} kept (saved entry already had more tokens)` : ''}${skipped ? `, ${skipped} skipped (no start time)` : ''}.`);
  for (const f of r.files) console.log(`  ${f}`);
  console.log(`  ${LOG_FILE}: ${r.log.added} added, ${r.log.updated} updated, ${r.log.unchanged} unchanged${r.log.kept ? `, ${r.log.kept} kept` : ''}`);
}

// ---------------------------------------------------------------- watch view
// Display only: sections (header / usage table / summary) drawn with box borders.
// NO_COLOR disables colour; FORCE_COLOR enables it when piped; TOKEN_WATCH_ASCII=1 (or a
// terminal that cannot show box characters) switches to plain ASCII borders.
const useColor = !process.env.NO_COLOR && (!!process.stdout.isTTY || !!process.env.FORCE_COLOR);
const SGR = { bold: '1', dim: '2', red: '31', green: '32', yellow: '33', grey: '90' };
const sty = (text, k) => (useColor && k ? `\x1b[${SGR[k]}m${text}\x1b[0m` : text);
const STATUS_STYLE = { done: 'green', running: 'yellow', unknown: 'grey', failed: 'red', killed: 'red' };

function supportsUnicode() {
  const e = process.env;
  if (e.TOKEN_WATCH_ASCII) return false;
  const loc = e.LC_ALL || e.LC_CTYPE || e.LANG || '';
  if (loc && !/utf-?8/i.test(loc)) return false;
  if (process.platform === 'win32') {
    return !!(e.WT_SESSION || e.TERM_PROGRAM === 'vscode' || e.ConEmuTask || e.TERM === 'xterm-256color' || e.TERM === 'alacritty' || e.TERMINAL_EMULATOR === 'JetBrains-JediTerm');
  }
  return e.TERM !== 'linux' && e.TERM !== 'dumb';
}
const G = supportsUnicode()
  ? { tl: '┌', tr: '┐', bl: '└', br: '┘', h: '─', v: '│', tj: '┬', bj: '┴', lj: '├', rj: '┤', x: '┼', full: '█', empty: '░', ell: '…', dot: '·' }
  : { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|', tj: '+', bj: '+', lj: '+', rj: '+', x: '+', full: '#', empty: '.', ell: '~', dot: '-' };

const shortModel = (m) => m.replace(/^claude-/, '');
const agentLabel = (t) => (t || 'unknown').replace(/^emlynk-/, '').replace(/-specialist$/, '');
const cut = (s, n) => (n <= 0 ? '' : s.length > n ? (n === 1 ? s.slice(0, 1) : `${s.slice(0, n - 1)}${G.ell}`) : s);

// Clip to n visible characters, keeping colour codes intact - a row must never wrap.
function clipVisible(s, n) {
  let out = '', vis = 0, i = 0, cutOff = false;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i, i + 12));
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    if (vis >= n) { cutOff = true; break; }
    out += s[i]; vis++; i++;
  }
  return cutOff && out.includes('\x1b') ? `${out}\x1b[0m` : out;
}

function compactNum(n) {
  if (n < 1000) return String(n);
  if (n < 999_950) return `${(n / 1e3).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}
function numCells(b, compact) {
  if (!b.reqs) return ['n/a', 'n/a', 'n/a', 'n/a', 'n/a', 'n/a'];
  const f = (v) => (compact ? compactNum(v) : fmt(v)) + (b.partial ? '*' : '');
  return [String(b.reqs), f(b.in), f(b.cw), f(b.cr), f(b.out), f(total(b))];
}

function watchRows(M, p) {
  const rows = [];
  const mm = [...new Set(p.mainReq.map((r) => r.model).filter(Boolean))].map(shortModel).join(',') || 'n/a';
  rows.push({ task: 'main session', type: '-', model: mm, status: '-', b: p.mainTotals, ok: true });
  for (const a of p.ag) {
    rows.push({
      task: (a.depth > 1 ? `${' '.repeat(a.depth - 2)}+ ` : '') + mask(a.desc || '(no description)'),
      type: agentLabel(a.type), model: agentModels(a).map(shortModel).join(',') || 'n/a',
      status: a.status, b: sum(a.requests), ok: a.readable,
    });
  }
  return rows;
}

const COLS = {
  task: ['Task', false], agent: ['Agent', false], model: ['Model', false], status: ['Status', false],
  reqs: ['Requests', true], in: ['Input', true], cw: ['Cache write', true], cr: ['Cache read', true],
  out: ['Output', true], total: ['Total', true], share: ['Share', false],
};
const FULL_KEYS = ['task', 'agent', 'model', 'status', 'reqs', 'in', 'cw', 'cr', 'out', 'total', 'share'];
const NARROW_KEYS = ['task', 'status', 'out', 'total', 'share']; // narrow panels
const TIERS = [ // first one that fits wins; `task` = minimum width of the Task column
  { keys: FULL_KEYS, bar: 8, task: 16, agent: 16, model: 14 },
  { keys: FULL_KEYS, bar: 4, task: 12, agent: 12, model: 10 },
  { keys: NARROW_KEYS, bar: 8, task: 14 },
  { keys: NARROW_KEYS, bar: 4, task: 10 },
  { keys: NARROW_KEYS, bar: 0, task: 6 },
];

function cellText(key, r, n, share, bw) {
  switch (key) {
    case 'task': return r.task;
    case 'agent': return r.type;
    case 'model': return r.model;
    case 'status': return r.status;
    case 'reqs': return n[0];
    case 'in': return n[1];
    case 'cw': return n[2];
    case 'cr': return n[3];
    case 'out': return n[4];
    case 'total': return n[5];
    default: { // share: percentage plus a small bar
      if (share == null) return 'n/a';
      const pct = `${(share * 100).toFixed(1)}%`.padStart(6);
      if (!bw) return pct;
      let f = Math.round(share * bw);
      if (share > 0 && f === 0) f = 1;
      return `${pct} ${G.full.repeat(f)}${G.empty.repeat(bw - f)}`;
    }
  }
}
function cellStyle(key, r) {
  if (r.isTotal) return 'bold';
  if (key === 'status') return STATUS_STYLE[r.status] || null;
  if (key === 'total') return 'bold';
  if (key === 'cr') return 'dim';
  return null;
}

function watchFrame(M, width, interval, pinned) {
  const W = Math.min(width, 160);
  const iw = W - 4; // text width inside a box
  const inner = (t) => `${G.v} ${cut(t, iw).padEnd(iw)} ${G.v}`;
  const box = (texts) => [`${G.tl}${G.h.repeat(W - 2)}${G.tr}`, ...texts.map(inner), `${G.bl}${G.h.repeat(W - 2)}${G.br}`];
  const split = (left, right) => (left.length + 2 + right.length <= iw ? left + ' '.repeat(iw - left.length - right.length) + right : left);

  const p = [...M.promptData].reverse().find((x) => x.idx >= 0) || M.promptData[0];
  const clock = new Date().toLocaleTimeString('en-GB');
  const nPrompts = M.promptStarts.length;

  // 1. header: session, prompt title, time (the clock is line 1 - ignored when de-duplicating piped output)
  const head = [
    split(`Session ${M.sess.id.slice(0, 8)}${pinned ? ' (pinned)' : ''}`, `Time ${clock}`),
    p ? `${p.idx >= 0 ? `Prompt ${p.idx + 1}/${nPrompts}  ` : ''}${p.title.startsWith('(') ? p.title : `"${p.title}"`}` : 'Waiting for data...',
  ];
  const L = box(head);
  const done = () => { const out = L.map((l) => clipVisible(l, width)); out.volatile = 1; return out; };
  if (!p) return done();

  // 2. usage table
  const rows = watchRows(M, p);
  const totalRow = { task: 'TOTAL', type: '', model: '', status: '', b: p.totals, ok: true, isTotal: true };
  const all = [...rows, totalRow];
  const nums = all.map((r) => numCells(r.ok ? r.b : zero(), true));
  const grand = total(p.totals);
  const shares = all.map((r) => (r.ok && r.b.reqs && grand > 0 ? total(r.b) / grand : null));

  let plan = null, last = null;
  for (const t of TIERS) {
    const widths = t.keys.map((k) => {
      if (k === 'task') return 0;
      const nat = Math.max(COLS[k][0].length, ...all.map((r, i) => cellText(k, r, nums[i], shares[i], t.bar).length));
      return k === 'agent' ? Math.min(nat, t.agent) : k === 'model' ? Math.min(nat, t.model) : nat;
    });
    const taskW = W - (3 * t.keys.length + 1) - widths.reduce((s, x) => s + x, 0);
    last = { t, widths, taskW };
    if (taskW >= t.task) { plan = last; break; }
  }
  if (!plan) plan = last; // terminal narrower than any layout: rows are clipped, never wrapped
  const { t: tier, widths } = plan;
  widths[0] = Math.max(4, plan.taskW);
  const rule = (l, m, r) => l + widths.map((w) => G.h.repeat(w + 2)).join(m) + r;
  const line = (r, i) => G.v + tier.keys.map((k, c) => {
    const text = cut(r === null ? COLS[k][0] : cellText(k, r, nums[i], shares[i], tier.bar), widths[c]);
    const padded = COLS[k][1] ? text.padStart(widths[c]) : text.padEnd(widths[c]);
    return ` ${r === null ? padded : sty(padded, cellStyle(k, r))} `;
  }).join(G.v) + G.v;
  L.push(rule(G.tl, G.tj, G.tr), line(null, 0), rule(G.lj, G.x, G.rj));
  rows.forEach((r, i) => L.push(line(r, i)));
  L.push(rule(G.lj, G.x, G.rj), line(totalRow, rows.length), rule(G.bl, G.bj, G.br));

  // 3. summary + legend
  const other = [...M.agents.values()].filter((a) => a.promptIdx !== p.idx).length;
  const cnt = (s) => p.ag.filter((a) => a.status === s).length;
  const parts = [`${cnt('running')} running`, `${cnt('done')} done`, `${cnt('unknown')} unknown`];
  if (cnt('failed')) parts.push(`${cnt('failed')} failed`);
  if (cnt('killed')) parts.push(`${cnt('killed')} killed`);
  const uniqProblems = new Set(M.problems.map((x) => `${x.where}|${x.what}`)).size;
  const sep = ` ${G.dot} `;
  const legendLong = 'Cache write: text saved for reuse. Cache read: saved text reused at a lower cost.';
  const legendShort = 'Cache write = saved for reuse; cache read = reused cheaply.';
  L.push(...box([
    `Agents: ${p.ag.length} this prompt (${parts.join(sep)})${other ? `, ${other} on other prompts` : ''}`,
    `${uniqProblems ? `Data problems: ${uniqProblems} (run without --watch for details)` : 'Data problems: none'}${sep}* partial, n/a no data${sep}Ctrl+C quits`,
    legendLong.length <= iw ? legendLong : legendShort,
    ...(histStatus ? [histStatus] : []),
  ]));
  return done();
}

function runWatch() {
  const tty = !!process.stdout.isTTY;
  let sess = null, lastBody = '';
  let follow = { pinned: !!opt.session };

  const pickTarget = () => {
    const list = listSessions();
    if (!list.length) return null;
    if (opt.session) {
      const m = list.filter((s) => s.id === opt.session || s.id.startsWith(opt.session));
      return m.length === 1 ? m[0] : null;
    }
    let best = null;
    for (const s of list.slice(0, 4)) { // activity = newest write to the main or any agent transcript
      let act = s.mtime;
      for (const f of walk(path.join(projectDir, s.id))) {
        if (!f.endsWith('.jsonl')) continue;
        try { act = Math.max(act, fs.statSync(f).mtimeMs); } catch { /* vanished */ }
      }
      if (!best || act > best.act) best = { ...s, act };
    }
    return best;
  };

  const draw = (lines) => {
    if (tty) {
      process.stdout.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join('\n')}\n\x1b[J`);
    } else {
      const body = lines.filter((_, i) => i !== (lines.volatile ?? 0)).join('\n'); // one line holds the clock
      if (body === lastBody) return;
      lastBody = body;
      process.stdout.write(`${lines.join('\n')}\n\n`);
    }
  };
  const width = () => Math.max(30, (process.stdout.columns || Number(process.env.COLUMNS) || 100) - 1);

  const tick = () => {
    let lines;
    try {
      const target = pickTarget();
      if (!target) lines = ['Token watch', opt.session ? `Session "${opt.session}" not found or ambiguous.` : 'No session transcripts yet - waiting...'];
      else {
        if (!sess || sess.id !== target.id) sess = new Session(target.id, target.file); // new session started: load it from scratch
        sess.refresh(false);
        const M = build(sess);
        autoSave(M, sess);
        lines = watchFrame(M, width(), opt.interval, follow.pinned);
      }
    } catch (e) {
      lines = ['Token watch', `Refresh failed (will retry): ${clip(String(e.message || e), width() - 28)}`];
    }
    draw(lines);
  };

  if (tty) {
    process.stdout.write('\x1b[?25l\x1b[2J');
    process.stdout.on('resize', () => { process.stdout.write('\x1b[2J'); tick(); });
  }
  const restore = () => { if (tty) process.stdout.write('\x1b[?25h'); };
  process.on('exit', restore);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  tick();
  let deb = null;
  const soon = () => { if (!deb) deb = setTimeout(() => { deb = null; tick(); }, 250); };
  try {
    const w = fs.watch(projectDir, { recursive: true }, soon);
    w.on('error', () => { /* fall back to the timer alone */ });
  } catch { /* recursive watch unsupported: timer only */ }
  setInterval(tick, opt.interval * 1000);
}

// ---------------------------------------------------------------- main
if (opt.log) {
  runLogMode();
  process.exit(0);
} else if (opt.viewLog) {
  viewLog();
} else if (opt.watch) {
  runWatch();
} else {
  let sessions;
  try { sessions = listSessions(); } catch (e) { console.error(`Cannot read ${projectDir}: ${e.message}`); process.exit(1); }
  if (!sessions.length) { console.error(`No session transcripts in ${projectDir}`); process.exit(1); }
  let session;
  if (opt.session) {
    const m = sessions.filter((s) => s.id === opt.session || s.id.startsWith(opt.session));
    if (m.length !== 1) { console.error(m.length ? `Ambiguous session prefix "${opt.session}"` : `Session not found: ${opt.session}`); process.exit(1); }
    session = m[0];
  } else session = sessions[0];

  const sess = new Session(session.id, session.file);
  sess.refresh(true);
  if (sess.main.readError) {
    console.error(problemLines([{ where: `session ${session.id.slice(0, 8)}`, what: `transcript unreadable: ${sess.main.readError}` }]).join('\n'));
    process.exit(1);
  }
  const M = build(sess);
  if (opt.csv) printCsv(M); else if (opt.saveMd) saveAllMarkdown(M); else printText(M, session.id === sessions[0].id);
}
