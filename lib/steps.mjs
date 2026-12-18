// A tool call (from any agent) → the steps to draw, with real facts from the disk and, once the
// call has finished, from its own output.
//
// Nothing here runs the agent's command again. Facts come from stat/readdir/read of the files the
// call names (what a person would see by looking at the same files) and from the output the agent
// itself received.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseCommand, summarize } from './shell.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__', '.cache', 'target', '.turbo']);
const MAX_READ = 1_500_000;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };
const lines = (s, n, w = 180) => String(s ?? '').split('\n').slice(0, n).map((l) => clip(l.replace(/\t/g, '  '), w));

function fileRef(p, cwd) {
  const abs = path.resolve(cwd || '/', String(p || '').replace(/^~(?=\/|$)/, os.homedir()));
  return { path: abs, given: String(p || '') };
}

// ── tool call → steps (pure) ────────────────────────────────────────────────────────────────────

const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };

/**
 * @param {string} tool   the agent's own tool name (Bash, Read, exec_command, read, mcp__x__y, …)
 * @param {object} input  its arguments
 * @returns {{ title: string, command?: string, steps: object[] }}
 */
export function toolSteps(tool, input = {}, { cwd = process.cwd() } = {}) {
  const name = String(tool || 'tool');
  const low = name.toLowerCase();
  const inp = input && typeof input === 'object' ? input : { value: input };

  if (['bash', 'shell', 'sh', 'execute_command', 'exec_command', 'local_shell', 'run_command', 'execute', 'run_shell_command', 'terminal', 'container.exec', 'shell_command'].includes(low)) {
    let command = pick(inp, 'command', 'cmd', 'script', 'value');
    if (Array.isArray(command)) command = command.length >= 3 && /(^|\/)(ba|z)?sh$/.test(command[0]) && /^-l?c$/.test(command[1]) ? command[2] : command.join(' ');
    command = String(command || '');
    const dir = pick(inp, 'workdir', 'cwd', 'dir', 'directory', 'dir_path');
    const { steps } = parseCommand(command, { cwd: dir ? path.resolve(cwd, dir) : cwd });
    return { title: clip(pick(inp, 'description') || summarize(steps), 140), command, steps: steps.length ? steps : [{ op: 'run', prog: 'sh', raw: command, label: clip(command, 70), join: 'start', cwd }] };
  }
  const one = (step, title) => ({ title: clip(title || step.label, 140), steps: [{ join: 'start', cwd, ...step }] });
  const fp = pick(inp, 'file_path', 'path', 'filePath', 'absolute_path', 'filename', 'file', 'notebook_path', 'target_file', 'dir_path', 'directory');

  if (['read', 'read_file', 'view', 'cat', 'notebookread', 'view_file', 'read_many_files', 'readfile', 'fs_read'].includes(low)) {
    const offset = Number(pick(inp, 'offset', 'start_line') || 0); const limit = Number(pick(inp, 'limit') || 0);
    const slice = offset || limit ? { side: 'range', from: Math.max(1, offset || 1), to: limit ? Math.max(1, offset || 1) + limit - 1 : null } : undefined;
    return one({ op: 'read', prog: name, files: [fileRef(fp, cwd)], slice, label: `read ${path.basename(String(fp || 'file'))}${slice ? ` (lines ${slice.from}–${slice.to ?? 'end'})` : ''}` });
  }
  if (['edit', 'str_replace', 'str_replace_editor', 'multiedit', 'edit_file', 'notebookedit', 'replace', 'search_replace'].includes(low)) {
    const edits = Array.isArray(inp.edits) ? inp.edits : [inp];
    const del = []; const add = [];
    for (const e of edits) { del.push(...lines(pick(e, 'old_string', 'old_str', 'old_text', 'oldString', 'oldText', 'search') ?? '', 8)); add.push(...lines(pick(e, 'new_string', 'new_str', 'new_text', 'newString', 'newText', 'replace', 'new_source') ?? '', 10)); }
    return one({ op: 'edit', prog: name, files: [fileRef(fp, cwd)], del: del.slice(0, 10), add: add.slice(0, 12), edits: edits.length, label: `edit ${path.basename(String(fp || 'file'))}` });
  }
  if (['write', 'write_file', 'create_file', 'create', 'writefile', 'fs_write'].includes(low)) {
    const content = String(pick(inp, 'content', 'contents', 'text', 'file_text') ?? '');
    return one({ op: 'write', prog: name, files: [fileRef(fp, cwd)], preview: lines(content, 14), lineCount: content ? content.split('\n').length : 0, bytes: Buffer.byteLength(content), label: `write ${path.basename(String(fp || 'file'))}` });
  }
  if (low === 'apply_patch' || low === 'patch') {
    const patch = String(pick(inp, 'patch', 'input', 'value', 'diff') ?? '');
    return { title: 'apply a patch', steps: patchSteps(patch, cwd) };
  }
  if (['grep', 'search', 'search_files', 'grep_search', 'ripgrep', 'search_file_content'].includes(low)) {
    const pattern = String(pick(inp, 'pattern', 'query', 'regex') ?? '');
    const where = pick(inp, 'path', 'dir', 'directory') || '.';
    return one({ op: 'search', prog: name, pattern, files: [fileRef(where, cwd)], recursive: true, include: pick(inp, 'glob', 'include', 'type'), ignoreCase: !!inp['-i'], namesOnly: (inp.output_mode || 'files_with_matches') === 'files_with_matches', label: `search for “${clip(pattern, 40)}” in ${path.basename(path.resolve(cwd, String(where))) || where}` });
  }
  if (['glob', 'find', 'list_files', 'file_search', 'find_files'].includes(low)) {
    const pattern = String(pick(inp, 'pattern', 'glob', 'query') ?? '*');
    return one({ op: 'find', prog: name, pattern, dirs: [fileRef(pick(inp, 'path', 'dir') || '.', cwd)], label: `find files matching ${clip(pattern, 50)}` });
  }
  if (['ls', 'list', 'list_dir', 'list_directory'].includes(low)) return one({ op: 'list', prog: name, files: [fileRef(fp || '.', cwd)], label: `list ${fp || '.'}` });
  if (['webfetch', 'web_fetch', 'fetch', 'open_url', 'browse'].includes(low)) {
    const url = String(pick(inp, 'url') ?? ''); let host = url; try { host = new URL(url).host; } catch { /* keep */ }
    return one({ op: 'net', prog: name, url, host, note: clip(pick(inp, 'prompt') || '', 200), label: `fetch ${host}` });
  }
  if (['websearch', 'web_search', 'search_web', 'google_web_search'].includes(low)) return one({ op: 'web', prog: name, query: clip(pick(inp, 'query', 'q') || '', 200), label: `search the web: ${clip(pick(inp, 'query', 'q') || '', 60)}` });
  if (['todowrite', 'update_plan', 'todo_write', 'taskcreate', 'taskupdate', 'write_todos', 'todolist', 'settodolist'].includes(low)) {
    const todos = (pick(inp, 'todos', 'plan', 'items') || (inp.subject ? [{ content: inp.subject, status: inp.status || 'pending' }] : [])).slice?.(0, 14) || [];
    return one({ op: 'plan', prog: name, todos: todos.map((t) => ({ text: clip(pick(t, 'content', 'step', 'title', 'text', 'subject', 'description') || '', 120), status: pick(t, 'status') || 'pending' })), label: 'update the plan' });
  }
  if (['askuserquestion', 'ask_user', 'ask', 'exitplanmode', 'request_user_input'].includes(low)) {
    const qs = Array.isArray(inp.questions) ? inp.questions : [inp];
    return one({ op: 'ask', prog: name, questions: qs.slice(0, 4).map((q) => ({ text: clip(pick(q, 'question', 'prompt', 'plan', 'text') || '', 300), options: (q.options || []).slice(0, 6).map((o) => clip(typeof o === 'string' ? o : o.label, 60)) })), label: 'ask you a question' });
  }
  if (['agent', 'task', 'spawn_agent', 'subagent', 'delegate'].includes(low)) return one({ op: 'agent', prog: name, who: pick(inp, 'subagent_type', 'agent', 'name') || 'helper', text: clip(pick(inp, 'description', 'prompt', 'task') || '', 300), label: `hand work to ${pick(inp, 'subagent_type', 'agent', 'name') || 'a helper agent'}` });
  if (low === 'skill') return one({ op: 'skill', prog: name, skill: String(pick(inp, 'skill', 'name') || ''), label: `load skill ${pick(inp, 'skill', 'name') || ''}` });
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  return one({ op: 'tool', prog: name, server: mcp?.[1], action: mcp?.[2] || name, args: Object.entries(inp).slice(0, 8).map(([k, v]) => [k, clip(typeof v === 'string' ? v : JSON.stringify(v), 140)]), label: mcp ? `${mcp[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')}: ${mcp[2].replace(/_/g, ' ')}` : `use ${name}` });
}

/** Codex/OpenAI apply_patch text → one edit/write/delete step per file. */
export function patchSteps(patch, cwd) {
  const steps = []; let cur = null;
  for (const l of String(patch).split('\n')) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(l) || /^(?:\+\+\+) b\/(.+)$/.exec(l);
    if (m) {
      const kind = m.length === 3 ? m[1] : 'Update'; const f = m.length === 3 ? m[2] : m[1];
      cur = { join: steps.length ? ';' : 'start', cwd, prog: 'apply_patch', op: kind === 'Add' ? 'write' : kind === 'Delete' ? 'delete' : 'edit', files: [fileRef(f.trim(), cwd)], del: [], add: [], preview: [], label: `${kind === 'Add' ? 'write' : kind === 'Delete' ? 'delete' : 'edit'} ${path.basename(f.trim())}` };
      steps.push(cur); continue;
    }
    if (!cur || /^(\*\*\*|---|@@|diff )/.test(l)) continue;
    if (l.startsWith('+')) { if (cur.op === 'write') { if (cur.preview.length < 14) cur.preview.push(clip(l.slice(1), 180)); cur.lineCount = (cur.lineCount || 0) + 1; } else if (cur.add.length < 12) cur.add.push(clip(l.slice(1), 180)); }
    else if (l.startsWith('-') && cur.del.length < 10) cur.del.push(clip(l.slice(1), 180));
  }
  return steps.length ? steps : [{ join: 'start', cwd, op: 'edit', prog: 'apply_patch', files: [], del: [], add: lines(patch, 10), label: 'apply a patch' }];
}

// ── facts from the disk ─────────────────────────────────────────────────────────────────────────

function countLines(buf) { let n = 0; for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++; return buf.length && buf[buf.length - 1] !== 10 ? n + 1 : n; }
const looksBinary = (buf) => buf.subarray(0, 4096).includes(0);

function facts(f, { read = false } = {}) {
  try {
    const st = fs.statSync(f.path);
    f.exists = true; f.dir = st.isDirectory() || undefined; f.size = st.size;
    if (read && st.isFile() && st.size <= MAX_READ) {
      const buf = fs.readFileSync(f.path);
      if (looksBinary(buf)) f.binary = true; else { f.lines = countLines(buf); f._text = buf.toString('utf8'); }
    }
  } catch { f.exists = false; }
  return f;
}

function expandGlobs(files, cap = 40) {
  const out = [];
  for (const f of files || []) {
    if (!f.glob || typeof fs.globSync !== 'function') { out.push(f); continue; }
    let hits = [];
    try { hits = fs.globSync(f.path).slice(0, cap); } catch { /* unreadable */ }
    if (!hits.length) { out.push(f); continue; }
    const baseGiven = f.given.includes('/') ? f.given.slice(0, f.given.lastIndexOf('/') + 1) : '';
    for (const h of hits.sort()) out.push({ path: h, given: baseGiven && !/[*?[]/.test(baseGiven) ? baseGiven + path.basename(h) : path.basename(h), fromGlob: f.given });
  }
  return out;
}

function listDir(dir, cap = 60) {
  try {
    const all = fs.readdirSync(dir, { withFileTypes: true });
    const entries = all.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name)).slice(0, cap).map((e) => ({ name: e.name, dir: e.isDirectory() || undefined }));
    return { entries, total: all.length };
  } catch { return { entries: [], total: 0, missing: true }; }
}

/** Files under a directory, breadth first, skipping vendored trees. Stops at `budget` visited entries. */
function walk(root, { cap = 48, budget = 4000, match = null } = {}) {
  const found = []; let total = 0; let dirs = 0; let truncated = false;
  const queue = [root];
  while (queue.length) {
    const d = queue.shift(); dirs++;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) queue.push(path.join(d, e.name)); continue; }
      if (match && !match(e.name)) continue;
      total++;
      if (found.length < cap) found.push(path.join(d, e.name));
    }
    if (total + dirs > budget) { truncated = true; break; }
  }
  return { found, total, dirs, truncated };
}

function globMatcher(glob) {
  if (!glob) return null;
  const last = String(glob).split('/').pop();
  const alts = last.replace(/[.+^$()|\\]/g, '\\$&').replace(/\{([^}]+)\}/g, (_, a) => `(${a.split(',').join('|')})`).replace(/\*/g, '.*').replace(/\?/g, '.');
  try { const re = new RegExp(`^${alts}$`, 'i'); return (n) => re.test(n); } catch { return null; }
}

function slicePreview(text, slice, cap = 14) {
  const all = text.split('\n'); if (all.length && all[all.length - 1] === '') all.pop();
  let from = 1; let to = all.length;
  if (slice?.side === 'head') to = Math.min(all.length, slice.count);
  else if (slice?.side === 'tail') from = Math.max(1, all.length - slice.count + 1);
  else if (slice?.side === 'range') { from = Math.min(all.length || 1, slice.from || 1); to = slice.to ? Math.min(all.length, slice.to) : all.length; }
  const shown = all.slice(from - 1, Math.min(to, from - 1 + cap)).map((l) => clip(l.replace(/\t/g, '  '), 180));
  return { from, to, preview: shown, total: all.length };
}

/** Add what the disk says about each step. Mutates and returns `steps`. Never throws. */
export function enrich(steps, { home = os.homedir() } = {}) {
  for (const s of steps) {
    try {
      const rel = (p) => { const r = path.relative(s.cwd || '/', p); return r && !r.startsWith('..') ? r : p.startsWith(home) ? `~${p.slice(home.length)}` : p; };
      if (s.files) s.files = expandGlobs(s.files);
      switch (s.op) {
        case 'cd': {
          const l = listDir(s.dir, 14);
          s.exists = !l.missing; s.entries = l.entries; s.total = l.total; s.show = s.dir.startsWith(home) ? `~${s.dir.slice(home.length)}` : s.dir;
          break;
        }
        case 'read': {
          for (const f of s.files) {
            facts(f, { read: true });
            if (f._text !== undefined) { Object.assign(f, slicePreview(f._text, s.slice)); delete f._text; }
            f.show = rel(f.path);
          }
          break;
        }
        case 'count': {
          if (s.files.length) s.label = `count ${s.unit} in ${s.files.length} file${s.files.length > 1 ? 's' : ''}`;
          for (const f of s.files) { facts(f, { read: true }); if (f._text !== undefined) { if (s.unit === 'words') f.count = f._text.split(/\s+/).filter(Boolean).length; else if (s.unit === 'bytes') f.count = f.size; else f.count = (f._text.match(/\n/g) || []).length; delete f._text; } f.show = rel(f.path); }
          break;
        }
        case 'search': {
          const stack = []; let total = 0; let truncated = false;
          const match = globMatcher(s.include);
          for (const f of s.files) {
            facts(f); f.show = rel(f.path);
            if (f.dir) { const w = walk(f.path, { cap: 48 - Math.min(48, stack.length), match }); total += w.total; truncated ||= w.truncated; for (const p of w.found) stack.push({ path: p, show: rel(p) }); }
            else if (f.exists) { total++; if (stack.length < 48) stack.push({ path: f.path, show: rel(f.path) }); }
          }
          s.stack = stack; s.total = total; s.truncated = truncated || undefined;
          break;
        }
        case 'list': {
          for (const f of s.files) { facts(f); f.show = rel(f.path); if (f.dir) Object.assign(f, listDir(f.path)); }
          break;
        }
        case 'find': {
          const match = globMatcher(s.pattern && !String(s.pattern).includes('**/') ? s.pattern : String(s.pattern || '').split('/').pop());
          for (const d of s.dirs || []) {
            facts(d); d.show = rel(d.path) || '.';
            if (d.dir) { const w = walk(d.path, { cap: 30, match: s.type === 'd' ? () => false : match }); d.sample = w.found.map(rel); d.total = w.total; d.dirsWalked = w.dirs; d.truncated = w.truncated || undefined; }
          }
          break;
        }
        case 'edit': case 'write': case 'delete': case 'move': case 'copy': case 'mkdir': case 'perm': {
          for (const f of s.files || []) { facts(f, { read: s.op === 'delete' }); delete f._text; f.show = rel(f.path); }
          if (s.to) { facts(s.to); s.to.show = rel(s.to.path); }
          break;
        }
        case 'git': {
          const r = spawnSync('git', ['-C', s.dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 800 });
          if (r.status === 0) s.branch = r.stdout.trim();
          for (const f of s.files || []) f.show = rel(f.path);
          break;
        }
        default: {
          if (s.script?.path) { facts(s.script, { read: true }); if (s.script._text !== undefined) { s.script.preview = lines(s.script._text, 8); delete s.script._text; } s.script.show = rel(s.script.path); }
        }
      }
      for (const f of s.writes || []) f.show = rel(f.path);
      for (const f of s.reads || []) { facts(f); f.show = rel(f.path); }
    } catch (e) { s.enrichError = String(e?.message || e).slice(0, 120); }
  }
  return steps;
}

// ── facts from the call's own output ────────────────────────────────────────────────────────────

const OUTPUT_OPS = new Set(['read', 'count', 'search', 'list', 'find', 'run', 'test', 'build', 'install', 'deploy', 'net', 'git', 'system', 'print', 'filter', 'slice', 'transform', 'tool', 'web']);

/**
 * What the finished call's output says about each step: one patch per step (same index), holding
 * only what changed. `ok` false marks the call as failed.
 */
export function applyOutput(steps, output, { ok = true } = {}) {
  const text = String(output ?? '');
  const outLines = text.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.length);
  const patches = steps.map(() => ({}));
  const lastOut = steps.map((s) => OUTPUT_OPS.has(s.op)).lastIndexOf(true);
  const producers = steps.filter((s, i) => OUTPUT_OPS.has(s.op) && !s.quiet && !s.writes?.length && steps[i + 1]?.join !== '|');
  steps.forEach((s, i) => {
    const p = patches[i];
    const sole = producers.length === 1 && producers[0] === s;
    if (s.op === 'count' && s.files?.length) {
      const got = {};
      for (const l of outLines) { const m = /^\s*(\d+)(?:\s+\d+){0,2}\s+(\S.*)$/.exec(l); if (m) got[m[2]] = Number(m[1]); }
      const counts = s.files.map((f) => got[f.given] ?? got[f.path] ?? got[path.basename(f.path)]);
      if (counts.some((c) => c !== undefined)) { p.counts = counts.map((c) => c ?? null); if (got.total !== undefined) p.totalCount = got.total; }
    } else if (s.op === 'count' && sole && /^\s*\d+\s*$/.test(outLines[0] || '')) p.totalCount = Number(outLines[0]);
    if (s.op === 'search' && (sole || steps.filter((x) => x.op === 'search').length === 1 || i === lastOut)) {
      const hits = new Map();
      const single = (s.files || []).length === 1 && s.files[0].exists && !s.files[0].dir; // one file: grep prints no file name
      for (const l of outLines) {
        let name = null; let sample = '';
        const m = /^(.+?):(\d+):(.*)$/.exec(l) || /^(.+?):(\d+)$/.exec(l);
        const numbered = single && /^(\d+)[:-](.*)$/.exec(l);
        if (numbered) { name = s.files[0].given; sample = numbered[2].trim(); }
        else if (m) { name = m[1]; sample = (m[3] || '').trim(); }
        else if (/^[^\s:]+$/.test(l) && (l.includes('/') || /\.\w{1,8}$/.test(l))) name = l; // a bare path: no spaces, no colon
        else if (sole && single) { name = s.files[0].given; sample = l; }
        if (!name || name.length > 300) continue;
        const h = hits.get(name) || { name, n: 0, sample: '' };
        h.n++; if (!h.sample && sample) h.sample = clip(sample, 120);
        hits.set(name, h);
      }
      if (hits.size || (sole && !outLines.length)) { p.hits = [...hits.values()].slice(0, 40); p.hitFiles = hits.size; p.hitLines = [...hits.values()].reduce((a, h) => a + h.n, 0); }
    }
    if ((s.op === 'list' || s.op === 'find') && sole) { p.found = outLines.slice(0, 60).map((l) => clip(l, 160)); p.foundCount = outLines.length; }
    if (s.op === 'test' || (s.op === 'run' && /\b(pass|fail)/i.test(text))) {
      const num = (re) => { let v; for (const m of text.matchAll(re)) v = Number(m[1]); return v; };
      const pass = num(/(?:^|\s)#?\s*pass(?:ed|ing)?[: ]\s*(\d+)/gim) ?? num(/(\d+)\s+(?:tests?\s+)?pass(?:ed|ing)?\b/gi);
      const fail = num(/(?:^|\s)#?\s*fail(?:ed|ing|ures)?[: ]\s*(\d+)/gim) ?? num(/(\d+)\s+(?:tests?\s+)?fail(?:ed|ing|ures)?\b/gi);
      if (pass !== undefined || fail !== undefined) { p.pass = pass ?? 0; p.fail = fail ?? 0; }
    }
    if (i === lastOut) { p.tail = outLines.slice(-14).map((l) => clip(l, 200)); p.outLines = outLines.length; }
    p.done = true;
    if (!ok && i === steps.length - 1) p.failed = true;
  });
  return patches;
}
