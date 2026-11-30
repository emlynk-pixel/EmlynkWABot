#!/usr/bin/env node
// Token usage report for Claude Code sessions of this project.
//
//   node .claude/scripts/token-usage.mjs                 latest session, text report
//   node .claude/scripts/token-usage.mjs --session <id>  a given session (id or unique prefix)
//   node .claude/scripts/token-usage.mjs --csv           CSV on stdout (warnings go to stderr)
//   node .claude/scripts/token-usage.mjs --watch         live view of the current prompt (Ctrl+C quits)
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
// --watch
//  - Follows the most recently active session (main or agent transcript written last) and
//    switches when another session becomes more active. --session pins one session instead.
//  - Transcripts are tailed: only newly appended bytes are parsed; a half-written last line
//    is kept and retried on the next refresh.
//  - Agent status: done (meta.finished or harness notification "completed"), failed/killed
//    (harness notification), running (not finished and its transcript changed in the last
//    90 s), otherwise unknown. "unknown" is shown whenever it cannot be told reliably.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- CLI
const args = process.argv.slice(2);
const opt = { csv: false, session: null, projectDir: null, help: false, watch: false, interval: 3 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--csv') opt.csv = true;
  else if (a === '--watch') opt.watch = true;
  else if (a === '--session') opt.session = args[++i];
  else if (a === '--project-dir') opt.projectDir = args[++i];
  else if (a === '--interval') opt.interval = Number(args[++i]);
  else if (a === '--help' || a === '-h') opt.help = true;
  else { console.error(`Unknown argument: ${a}`); process.exit(2); }
}
if (opt.help) {
  console.log('Usage: node .claude/scripts/token-usage.mjs [--session <id|prefix>] [--csv | --watch] [--interval <sec>] [--project-dir <dir>]');
  process.exit(0);
}
if (args.includes('--session') && !opt.session) { console.error('--session needs a value'); process.exit(2); }
if (opt.watch && opt.csv) { console.error('--watch cannot be combined with --csv'); process.exit(2); }
if (!Number.isFinite(opt.interval) || opt.interval < 1 || opt.interval > 120) { console.error('--interval must be 1-120 seconds'); process.exit(2); }

// ---------------------------------------------------------------- locate transcripts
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
const projectDir = findProjectDir();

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

// ---------------------------------------------------------------- watch view
const useColor = !!process.stdout.isTTY && !process.env.NO_COLOR;
const STATUS_COLOR = { running: '32', done: '2', unknown: '33', failed: '31', killed: '31' };
const paint = (text, status) => (useColor && STATUS_COLOR[status] ? `\x1b[${STATUS_COLOR[status]}m${text}\x1b[0m` : text);
const shortModel = (m) => m.replace(/^claude-/, '');

function compactNum(n) {
  if (n < 1000) return String(n);
  if (n < 999_950) return `${(n / 1e3).toFixed(1)}k`;
  return `${(n / 1e6).toFixed(2)}M`;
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
      type: (a.type || 'unknown').replace(/^emlynk-/, ''), model: agentModels(a).map(shortModel).join(',') || 'n/a',
      status: a.status, b: sum(a.requests), ok: a.readable,
    });
  }
  return rows;
}

function watchFrame(M, width, interval, pinned) {
  const L = [];
  const p = [...M.promptData].reverse().find((x) => x.idx >= 0) || M.promptData[0];
  const clock = new Date().toLocaleTimeString('en-GB');
  const nPrompts = M.promptStarts.length;
  L.push(clip(`Token watch | session ${M.sess.id.slice(0, 8)}${pinned ? ' (pinned)' : ''} | ${p && p.idx >= 0 ? `prompt ${p.idx + 1}/${nPrompts}` : 'no prompt yet'} | ${clock}`, width));
  L.push(clip(p ? `"${p.title}"` : '', width));
  if (!p) { L.push('Waiting for data...'); return L; }

  const rows = watchRows(M, p);
  const totalRow = { task: 'TOTAL', type: '', model: '', status: '', b: p.totals, ok: true };
  const all = [...rows, totalRow];
  let plan = null;
  for (const [compact, minTask, minType, minModel] of [[false, 16, 10, 10], [true, 16, 10, 10], [true, 10, 6, 5]]) {
    const nums = all.map((r) => (r.ok ? numCells(r.b, compact) : numCells(zero(), compact)));
    const heads = ['reqs', 'input', 'c.write', 'c.read', 'output', 'total'];
    const numW = heads.map((h, i) => Math.max(h.length, ...nums.map((n) => n[i].length)));
    const statusW = Math.max(6, ...all.map((r) => r.status.length));
    const fixed = numW.reduce((s, x) => s + x, 0) + statusW + 9; // 9 single-space gaps
    if (fixed + minTask + minType + minModel <= width) {
      const rest = width - fixed;
      const typeNat = Math.max(4, ...all.map((r) => r.type.length));
      const modelNat = Math.max(5, ...all.map((r) => r.model.length));
      const typeW = Math.min(typeNat, Math.max(minType, Math.floor(rest * 0.25)));
      const modelW = Math.min(modelNat, Math.max(minModel, Math.floor(rest * 0.2)));
      const taskNat = Math.max(4, ...all.map((r) => r.task.length));
      const taskW = Math.min(taskNat, rest - typeW - modelW);
      plan = { compact, nums, numW, heads, statusW, typeW, modelW, taskW };
      break;
    }
  }
  if (plan) {
    const { nums, numW, heads, statusW, typeW, modelW, taskW } = plan;
    const row = (task, type, model, status, ns) => [
      clip(task, taskW).padEnd(taskW), clip(type, typeW).padEnd(typeW), clip(model, modelW).padEnd(modelW),
      paint(status.padEnd(statusW), status), ...ns.map((n, i) => n.padStart(numW[i])),
    ].join(' ');
    L.push(row('task', 'type', 'model', 'status', heads).replace(/\x1b\[[0-9;]*m/g, ''));
    rows.forEach((r, i) => L.push(row(r.task, r.type, r.model, r.status, nums[i])));
    L.push('-'.repeat(Math.min(width, taskW + typeW + modelW + statusW + numW.reduce((s, x) => s + x, 0) + 9)));
    L.push(row('TOTAL', '', '', '', nums[nums.length - 1]));
  } else { // narrow terminal: two lines per row
    const compactN = (b, ok) => {
      const n = ok ? numCells(b, true) : numCells(zero(), true);
      return `  ${n[0]}req in ${n[1]} cw ${n[2]} cr ${n[3]} out ${n[4]} =${n[5]}`;
    };
    for (const r of rows) {
      const tag = r.status === '-' ? '' : `[${r.status}] `;
      const head = `${tag}${r.task} (${r.type}${r.model !== 'n/a' ? `, ${r.model}` : ''})`;
      L.push(r.status === '-' ? clip(head, width) : `[${paint(r.status, r.status)}] ${clip(head.slice(tag.length), Math.max(0, width - tag.length))}`);
      L.push(clip(compactN(r.b, r.ok), width));
    }
    L.push('-'.repeat(width));
    L.push('TOTAL');
    L.push(clip(compactN(totalRow.b, true), width));
  }
  const ags = [...M.agents.values()];
  const other = ags.filter((a) => a.promptIdx !== p.idx).length;
  L.push('');
  L.push(clip(`agents ${p.ag.length} this prompt (${p.ag.filter((a) => a.status === 'running').length} running, ${p.ag.filter((a) => a.status === 'done').length} done, ${p.ag.filter((a) => a.status === 'unknown').length} unknown)${other ? `, ${other} on other prompts` : ''}`, width));
  const uniqProblems = new Set(M.problems.map((x) => `${x.where}|${x.what}`)).size;
  L.push(clip(`${uniqProblems ? `data problems: ${uniqProblems} (run without --watch for details)` : 'data problems: none'} | * = partial, n/a = no data | Ctrl+C quits`, width));
  return L;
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
      const body = lines.slice(1).join('\n'); // header line holds the clock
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
        lines = watchFrame(build(sess), width(), opt.interval, follow.pinned);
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
if (opt.watch) {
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
  if (opt.csv) printCsv(M); else printText(M, session.id === sessions[0].id);
}
