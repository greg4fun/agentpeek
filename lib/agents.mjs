// The agents agentpeek knows by name: where each keeps its session records and how to read them.
//
// Adding an agent is one entry here plus a pure translator (record → raw events, see
// lib/sources.mjs for the contract). An agent with no entry still shows: its shell commands are
// drawn from the process tree (lib/server.mjs, "generic sessions"), and any program can send
// events itself (lib/client.mjs, `agentpeek emit`, POST /ingest).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { claudeEvents, codexEvents, lphEvents } from './sources.mjs';
import { geminiEvents, kimiEvents, opencodeEvents, piEvents, qwenEvents } from './sources-more.mjs';

const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; } };
const files = (d, re) => { try { return fs.readdirSync(d).filter((n) => re.test(n)).map((n) => path.join(d, n)); } catch { return []; } };
const firstLine = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n')[0].trim(); } catch { return null; } };
const xdgData = (home, env) => env.XDG_DATA_HOME || path.join(home, '.local', 'share');

/**
 * Each agent: id, label, bins (process names), and sources(home, env) → the session stores that
 * exist now: { file, id, kind: 'jsonl' | 'json' | 'sqlite', cwd? }.
 *   jsonl   one record per line, appended                    → translate(record, state)
 *   json    one document rewritten whole ({ messages: [] })  → translate(message, state)
 *   sqlite  a database polled for changed rows               → rows(db, since) + translate(row, state)
 */
export const AGENTS = [
  {
    id: 'claude', label: 'Claude Code', bins: ['claude'], translate: claudeEvents,
    sources: (home, env) => [env.CLAUDE_CONFIG_DIR && path.join(env.CLAUDE_CONFIG_DIR, 'projects'), path.join(home, '.claude', 'projects'), path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'claude', 'projects')].filter(Boolean)
      .flatMap((root) => dirs(root).flatMap((d) => files(d, /\.jsonl$/).map((f) => ({ file: f, id: path.basename(f, '.jsonl'), kind: 'jsonl' })))),
  },
  {
    id: 'codex', label: 'Codex', bins: ['codex'], translate: codexEvents,
    // Rollouts live under year/month/day; only the last days can be active.
    sources: (home, env) => {
      const root = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'sessions'); const out = []; const now = Date.now();
      for (let back = 0; back < 3; back++) {
        const t = new Date(now - back * 86_400_000);
        for (const z of [[t.getFullYear(), t.getMonth() + 1, t.getDate()], [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]]) {
          const d = path.join(root, String(z[0]), String(z[1]).padStart(2, '0'), String(z[2]).padStart(2, '0'));
          for (const f of files(d, /\.jsonl$/)) if (!out.some((o) => o.file === f)) out.push({ file: f, id: (/([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/.exec(f) || [])[1] || path.basename(f, '.jsonl'), kind: 'jsonl' });
        }
      }
      return out;
    },
  },
  {
    id: 'gemini', label: 'Gemini CLI', bins: ['gemini'], translate: geminiEvents,
    sources: (home, env) => dirs(path.join(env.GEMINI_CLI_HOME || home, '.gemini', 'tmp')).flatMap((d) => {
      const cwd = firstLine(path.join(d, '.project_root')) || undefined;
      return files(path.join(d, 'chats'), /^session-.*\.jsonl?$/).map((f) => ({ file: f, id: path.basename(f).replace(/\.jsonl?$/, ''), kind: f.endsWith('.json') ? 'json' : 'jsonl', cwd }));
    }),
  },
  {
    id: 'qwen', label: 'Qwen Code', bins: ['qwen'], translate: qwenEvents,
    sources: (home) => dirs(path.join(home, '.qwen', 'projects')).flatMap((d) => files(path.join(d, 'chats'), /\.jsonl$/).map((f) => ({ file: f, id: path.basename(f, '.jsonl'), kind: 'jsonl' }))),
  },
  {
    id: 'kimi', label: 'Kimi Code', bins: ['kimi'], translate: kimiEvents,
    sources: (home) => dirs(path.join(home, '.kimi-code', 'sessions')).flatMap((w) => dirs(w).map((s) => ({ file: path.join(s, 'agents', 'main', 'wire.jsonl'), id: path.basename(s).replace(/^session_/, ''), kind: 'jsonl' }))),
  },
  {
    id: 'pi', label: 'Pi', bins: ['pi'], translate: piEvents,
    sources: (home) => dirs(path.join(home, '.pi', 'agent', 'sessions')).flatMap((d) => files(d, /\.jsonl$/).map((f) => ({ file: f, id: path.basename(f, '.jsonl').replace(/^.*_/, ''), kind: 'jsonl' }))),
  },
  {
    id: 'opencode', label: 'OpenCode', bins: ['opencode'], translate: opencodeEvents,
    sources: (home, env) => [{ file: path.join(xdgData(home, env), 'opencode', 'opencode.db'), id: 'db', kind: 'sqlite' }],
    /** Parts changed since `since` (ms), oldest first, with their session and the message's role. */
    rows: (db, since) => db.prepare('SELECT p.id AS id, p.session_id AS session, p.time_updated AS time_updated, p.data AS data, s.directory AS cwd, m.data AS mdata FROM part p JOIN session s ON s.id = p.session_id JOIN message m ON m.id = p.message_id WHERE p.time_updated > ? ORDER BY p.time_updated LIMIT 500').all(since)
      .map((r) => { let data = null; let role = null; try { data = JSON.parse(r.data); role = JSON.parse(r.mdata).role; } catch { /* skip */ } return { id: r.id, session: r.session, cwd: r.cwd, time_updated: r.time_updated, data, role }; }),
  },
  {
    id: 'lph', label: 'lph', bins: ['lph'], translate: lphEvents,
    sources: (home, env) => dirs(path.join(env.LPH_HOME || path.join(home, '.lph'), 'sessions')).map((d) => ({ file: path.join(d, 'events.jsonl'), id: path.basename(d), kind: 'jsonl' })),
  },
];

/** Agent CLIs recognised in the process tree that have no reader yet: drawn from their processes. */
export const PROCESS_ONLY = ['agy', 'antigravity', 'aider', 'goose', 'crush', 'amp', 'droid', 'cursor-agent', 'grok', 'vibe', 'cline', 'continue', 'plandex', 'openhands', 'atomize', 'apex'];

export const AGENT_BY_ID = new Map(AGENTS.map((a) => [a.id, a]));
export const AGENT_BINS = new Map([...AGENTS.flatMap((a) => a.bins.map((b) => [b, a.id])), ...PROCESS_ONLY.map((b) => [b, b])]);
export const LABELS = Object.fromEntries(AGENTS.map((a) => [a.id, a.label]));
export const hasReader = (id) => AGENT_BY_ID.has(id);

/** Every session store that exists now, with size and mtime. */
export function listSources(home, env = process.env) {
  const out = [];
  for (const a of AGENTS) {
    let found = [];
    try { found = a.sources(home, env); } catch { /* unreadable home */ }
    for (const s of found) { try { const st = fs.statSync(s.file); out.push({ ...s, agent: a.id, size: st.size, mtime: st.mtimeMs }); } catch { /* not there */ } }
  }
  return out;
}

/**
 * What the window offers for steering each agent, beyond typing: sent to the agent's terminal as
 * text and keys. Only commands these tools document are listed. `menu` marks a command that opens
 * a list in the agent (its model picker): the window then shows that list as the agent drew it and
 * the choice is made there, so no model name is ever kept or guessed here. It also marks a command
 * that opens a screen which waits for a key (a usage report): the window shows that screen and the
 * keys that leave it, instead of leaving the agent stuck behind it. `needs: 'prompt'`: only once the
 * conversation has something in it (an agent may run another command when this one does not apply). Every agent also gets Stop (the Esc key) and, as a last
 * resort, an interrupt signal to its process, which needs no terminal.
 */
const stop = { id: 'stop', label: 'Stop', hint: 'Interrupt what it is doing (Esc)', keys: ['esc'] };
export const CONTROLS = {
  '*': [stop],
  claude: [stop,
    { id: 'model', label: 'Model…', hint: 'Choose from the models the agent offers', text: '/model', enter: true, menu: true },
    { id: 'mode', label: 'Mode', hint: 'Cycle permission mode (Shift+Tab)', keys: ['shift-tab'] },
    { id: 'compact', label: 'Compact', hint: 'Summarise the conversation to free context', text: '/compact', enter: true, needs: 'prompt' },
    { id: 'clear', label: 'New chat', hint: 'Clear the conversation', text: '/clear', enter: true, confirm: 'Clear this conversation in the agent?' },
    { id: 'cost', label: 'Cost', hint: 'Show cost and usage (the agent’s own report, shown here)', text: '/cost', enter: true, menu: true }],
  codex: [stop,
    { id: 'model', label: 'Model…', hint: 'Choose from the models the agent offers', text: '/model', enter: true, menu: true },
    { id: 'permissions', label: 'Permissions…', hint: 'Choose from the permission modes the agent offers', text: '/permissions', enter: true, menu: true },
    { id: 'compact', label: 'Compact', hint: 'Summarise the conversation to free context', text: '/compact', enter: true, needs: 'prompt' },
    { id: 'new', label: 'New chat', hint: 'Start a new conversation', text: '/new', enter: true, confirm: 'Start a new conversation in the agent?' }],
  gemini: [stop,
    { id: 'model', label: 'Model…', hint: 'Choose from the models the agent offers', text: '/model', enter: true, menu: true },
    { id: 'compress', label: 'Compress', hint: 'Summarise the conversation to free context', text: '/compress', enter: true, needs: 'prompt' },
    { id: 'clear', label: 'New chat', hint: 'Clear the conversation', text: '/clear', enter: true, confirm: 'Clear this conversation in the agent?' }],
  opencode: [stop,
    { id: 'model', label: 'Model…', hint: 'Choose from the models the agent offers', text: '/models', enter: true, menu: true },
    { id: 'compact', label: 'Compact', hint: 'Summarise the conversation to free context', text: '/compact', enter: true, needs: 'prompt' },
    { id: 'new', label: 'New chat', hint: 'Start a new conversation', text: '/new', enter: true, confirm: 'Start a new conversation in the agent?' }],
};
