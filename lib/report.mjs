// Pure: a session's recorded events → what it was asked, what it did, and what deserves a look.
// Two readers in mind: someone checking the agent did what it was asked and nothing else (audit),
// and someone making the agent or its instructions better (where the time and the repeats went).
// Everything here comes from the recorded events; nothing is judged that the events do not show.

const base = (p) => String(p || '').replace(/\/+$/, '').split('/').pop() || String(p || '');
const iso = (ts) => (ts ? new Date(ts).toISOString().replace('.000Z', 'Z') : '');
const dur = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${Math.floor(ms / 3_600_000)} h ${Math.round((ms % 3_600_000) / 60_000)} min`);
const under = (p, dir) => !dir || p === dir || String(p).startsWith(`${String(dir).replace(/\/+$/, '')}/`);
const TEMP = /^(\/private)?\/tmp\/|^\/var\/folders\/|^\/dev\/(null|stdout|stderr|tty)$|\\Temp\\/i;

const CHANGE_OPS = { edit: 'changed', write: 'written', delete: 'deleted', move: 'moved', copy: 'copied', mkdir: 'created', perm: 'permissions changed' };

/** Events (oldest first) → a structured account of the session. */
export function summarize(events) {
  const evs = events.filter((e) => e && e.type).sort((a, b) => a.ts - b.ts);
  const first = evs[0] || {}; const cwd = evs.find((e) => e.cwd)?.cwd || '';
  const tools = new Map();
  const turns = []; let turn = null;
  const open = (prompt, at) => { turn = { prompt, at, actions: [], said: [], end: null }; turns.push(turn); };
  for (const e of evs) {
    if (e.type === 'prompt') { open(e.text, e.ts); continue; }
    if (e.type === 'session') continue;
    if (!turn) open(null, e.ts);
    if (e.type === 'tool') { const a = { id: e.id, at: e.ts, tool: e.tool, title: e.title, command: e.command, steps: (e.steps || []).map((s) => ({ ...s })), done: false, ok: null, ms: null }; tools.set(e.id, a); turn.actions.push(a); }
    else if (e.type === 'result') { const a = tools.get(e.id); if (a) { a.done = true; a.ok = e.ok !== false; a.ms = e.ts - a.at > 0 ? e.ts - a.at : e.ms ?? null; /* the log's own times */ a.interrupted = !!e.interrupted; (e.steps || []).forEach((p, i) => a.steps[i] && Object.assign(a.steps[i], p)); } }
    else if (e.type === 'say') turn.said.push({ at: e.ts, text: e.text });
    else if (e.type === 'turn-end') turn.end = e.ts;
  }
  const actions = turns.flatMap((t) => t.actions);
  const files = new Map(); // path → Set(what happened)
  const touch = (p, what) => { if (!p) return; if (!files.has(p)) files.set(p, new Set()); files.get(p).add(what); };
  const hosts = new Map(); const git = []; const tests = []; const flags = []; const commands = new Map(); const reads = new Map();
  const flag = (kind, a, text) => flags.push({ kind, at: a.at, text, title: a.title });
  for (const a of actions) {
    if (a.command) { const k = a.command.trim(); commands.set(k, (commands.get(k) || 0) + 1); }
    if (a.done && a.ok === false) flag(a.interrupted ? 'interrupted' : 'failed', a, a.command || a.title);
    if (!a.done) flag('no result recorded', a, a.command || a.title);
    if (/(^|[\s;&|(])sudo\s/.test(a.command || '')) flag('ran as administrator (sudo)', a, a.command);
    for (const s of a.steps) {
      const paths = (s.files || []).map((f) => f.path).filter(Boolean);
      if (s.op === 'read' || s.op === 'count' || s.op === 'search') for (const p of paths) { if (s.op === 'read') reads.set(p, (reads.get(p) || 0) + 1); touch(p, s.op === 'search' ? 'searched' : 'read'); }
      if (CHANGE_OPS[s.op]) {
        for (const p of paths) { touch(p, CHANGE_OPS[s.op]); if (!under(p, cwd) && !TEMP.test(p)) flag('changed a file outside the project folder', a, `${CHANGE_OPS[s.op]}: ${p}`); }
        if (s.to?.path) { touch(s.to.path, s.op === 'move' ? 'moved here' : 'copied here'); if (!under(s.to.path, cwd) && !TEMP.test(s.to.path)) flag('changed a file outside the project folder', a, `${CHANGE_OPS[s.op]} to: ${s.to.path}`); }
        if (s.op === 'delete') flag(s.recursive ? 'deleted files (recursive)' : 'deleted files', a, paths.join(', ') || s.label);
      }
      if (s.op === 'net' || s.op === 'web') { const h = s.host || (() => { try { return new URL(s.url).host; } catch { return s.url || s.label; } })(); if (h) hosts.set(h, (hosts.get(h) || 0) + 1); if (s.remote) flag('ran a command on another machine', a, `${h}: ${s.remote}`); if (s.method && !/^(GET|HEAD)$/i.test(s.method)) flag('sent data over the network', a, `${s.method} ${s.url || h}`); }
      if (s.op === 'git') { git.push({ at: a.at, sub: s.sub, message: s.message, label: s.label }); if (/^(push|reset|rebase|clean|checkout|restore|branch|tag|merge|commit)$/.test(s.sub || '') && (s.sub === 'push' || s.sub === 'reset' || s.sub === 'clean' || (s.args || []).some((x) => /^(-f|--force|--hard|-D|--force-with-lease)$/.test(x)))) flag(s.sub === 'push' ? 'pushed to a remote' : `git ${s.sub}`, a, s.label || a.command); }
      if (s.op === 'test') tests.push({ at: a.at, label: s.label, passed: s.passed, failed: s.failed, ok: a.ok });
      if (s.op === 'deploy') flag('deployed', a, s.label || a.command);
      if (s.op === 'install') flag('installed software', a, s.label || a.command);
    }
  }
  const toolTime = actions.reduce((n, a) => n + (a.ms || 0), 0);
  const start = first.ts || 0; const end = evs.at(-1)?.ts || 0;
  const by = (set) => [...files].filter(([, w]) => [...w].some((x) => set.includes(x))).map(([p, w]) => ({ path: p, what: [...w] })).sort((a, b) => a.path.localeCompare(b.path));
  return {
    session: first.session, agent: first.agent, model: evs.find((e) => e.model)?.model || null, cwd, start, end,
    turns, actions: actions.length,
    files: { changed: by(Object.values(CHANGE_OPS).concat(['moved here', 'copied here'])), readOnly: [...files].filter(([, w]) => [...w].every((x) => x === 'read' || x === 'searched')).map(([p]) => p).sort() },
    hosts: [...hosts].map(([host, n]) => ({ host, n })).sort((a, b) => b.n - a.n), git, tests, flags,
    stats: {
      wall: end - start, toolTime, failed: actions.filter((a) => a.done && a.ok === false).length, unfinished: actions.filter((a) => !a.done).length,
      repeatedCommands: [...commands].filter(([, n]) => n > 1).map(([command, n]) => ({ command, n })).sort((a, b) => b.n - a.n).slice(0, 15),
      rereadFiles: [...reads].filter(([, n]) => n > 2).map(([p, n]) => ({ path: p, n })).sort((a, b) => b.n - a.n).slice(0, 15),
      slowest: actions.filter((a) => a.ms).sort((a, b) => b.ms - a.ms).slice(0, 8).map((a) => ({ title: a.title, ms: a.ms, at: a.at })),
    },
  };
}

const md = (s) => String(s ?? '').replace(/\r/g, '');
const one = (s, n = 160) => { const t = md(s).split('\n').map((l) => l.trim()).filter(Boolean).join(' ⏎ '); return t.length > n ? `${t.slice(0, n)}…` : t; };
const code = (s, n = 160) => `\`${one(s, n).replace(/`/g, 'ˋ')}\``;
const quote = (s, n = 1200) => md(s).slice(0, n).split('\n').map((l) => `> ${l}`).join('\n') + (md(s).length > n ? '\n> …' : '');

/** The account as a Markdown report. */
export function toMarkdown(sum, { host = '', generated = Date.now() } = {}) {
  const L = []; const rel = (p) => (sum.cwd && String(p).startsWith(`${sum.cwd}/`) ? p.slice(sum.cwd.length + 1) : p);
  const time = (ts) => iso(ts).slice(11, 19);
  L.push(`# Agent session report`, '');
  L.push(`| | |`, `|---|---|`, `| Agent | ${sum.agent || '?'}${sum.model ? ` (${sum.model})` : ''} |`, `| Folder | \`${sum.cwd || '?'}\` |`, host ? `| Machine | ${host} |` : null, `| From | ${iso(sum.start)} |`, `| To | ${iso(sum.end)} (${dur(sum.stats.wall)}) |`, `| Session | \`${sum.session}\` |`, `| Requests from the person | ${sum.turns.filter((t) => t.prompt).length} |`, `| Actions taken | ${sum.actions} (${sum.stats.failed} failed, ${sum.stats.unfinished} with no result recorded) |`, '');
  L.push(`Recorded by agentpeek from the agent's own session records. Times are UTC. A report shows what was recorded, not what was not: actions an agent took outside its tools are not in it.`, '');

  L.push(`## Worth a look`, '');
  if (!sum.flags.length) L.push(`Nothing was flagged: no deletions, pushes, deploys, installs, administrator commands, data sent over the network, changes outside the project folder, or failed actions.`, '');
  else { const groups = new Map(); for (const f of sum.flags) { if (!groups.has(f.kind)) groups.set(f.kind, []); groups.get(f.kind).push(f); } for (const [kind, list] of groups) { L.push(`**${kind[0].toUpperCase()}${kind.slice(1)}** (${list.length})`, ''); for (const f of list.slice(0, 40)) L.push(`- ${time(f.at)} ${code(f.text, 200)}`); if (list.length > 40) L.push(`- … and ${list.length - 40} more`); L.push(''); } }

  L.push(`## Files changed`, '');
  if (!sum.files.changed.length) L.push(`None recorded.`, ''); else { for (const f of sum.files.changed) L.push(`- \`${rel(f.path)}\`: ${f.what.filter((w) => w !== 'read' && w !== 'searched').join(', ')}`); L.push(''); }
  L.push(`Files only read or searched: ${sum.files.readOnly.length}. Programs the agent ran (scripts, build tools, package managers) can change files too; such changes are not listed here, so compare with \`git status\` when it matters.`, '');

  if (sum.hosts.length) { L.push(`## Network`, ''); for (const h of sum.hosts) L.push(`- ${h.host} (${h.n}×)`); L.push(''); }
  if (sum.git.length) { L.push(`## Git`, ''); for (const g of sum.git) L.push(`- ${time(g.at)} ${g.label || `git ${g.sub}`}${g.message ? `: “${one(g.message, 100)}”` : ''}`); L.push(''); }
  if (sum.tests.length) { L.push(`## Tests`, ''); for (const t of sum.tests) L.push(`- ${time(t.at)} ${t.label}: ${t.passed != null || t.failed != null ? `${t.passed ?? '?'} passed, ${t.failed ?? 0} failed` : t.ok === false ? 'failed' : t.ok ? 'finished without error' : 'no result recorded'}`); L.push(''); }

  L.push(`## What was asked and what was done`, '');
  sum.turns.forEach((t, i) => {
    L.push(`### ${i + 1}. ${t.prompt ? `Request at ${time(t.at)}` : `Before the first recorded request (${time(t.at)})`}`, '');
    if (t.prompt) L.push(quote(t.prompt), '');
    if (!t.actions.length) L.push(`No actions.`, '');
    for (const a of t.actions) {
      const state = !a.done ? 'no result' : a.ok ? 'ok' : a.interrupted ? 'interrupted' : 'FAILED';
      L.push(`- ${time(a.at)} **${one(a.title || a.tool, 140)}** · ${state}${a.ms ? ` · ${dur(a.ms)}` : ''}`);
      if (a.command) L.push(`  - command: ${code(a.command, 400)}`);
      if (a.steps.length > 1 || !a.command) for (const s of a.steps) L.push(`  - ${s.label || s.op}${s.failed ? ' (failed)' : ''}`);
    }
    if (t.actions.length) L.push('');
    const last = t.said.at(-1);
    if (last) L.push(`Agent's answer at ${time(last.at)}:`, '', quote(last.text, 800), '');
  });

  L.push(`## For improving the agent`, '');
  L.push(`- Time in tools: ${dur(sum.stats.toolTime)} of ${dur(sum.stats.wall)} (the rest is the model thinking, or waiting for the person).`);
  L.push(`- Failed actions: ${sum.stats.failed} of ${sum.actions}.`);
  if (sum.stats.repeatedCommands.length) { L.push(`- Commands run more than once:`); for (const c of sum.stats.repeatedCommands) L.push(`  - ${c.n}× ${code(c.command, 140)}`); }
  if (sum.stats.rereadFiles.length) { L.push(`- Files read three times or more:`); for (const f of sum.stats.rereadFiles) L.push(`  - ${f.n}× \`${rel(f.path)}\``); }
  if (sum.stats.slowest.length) { L.push(`- Slowest actions:`); for (const a of sum.stats.slowest) L.push(`  - ${dur(a.ms)} · ${one(a.title, 120)}`); }
  L.push('', `Generated ${iso(generated)} by agentpeek.`, '');
  return L.filter((l) => l !== null).join('\n');
}
