// Keeps what each session did, so it can be replayed and exported later.
// One JSON-lines file per session under <home>/.agentpeek/recordings (AGENTPEEK_HOME moves it). Each line
// is an event exactly as the window received it. Files older than `keepDays` are removed.
import * as fs from 'node:fs';
import * as path from 'node:path';

const RECORDED = new Set(['session', 'prompt', 'think', 'say', 'tool', 'result', 'turn-end']);
const safe = (key) => String(key).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 150);
/** What makes an event the same event when a session log is read a second time. */
export const signature = (e) => `${e.type}|${e.id ?? ''}|${e.ts}|${String(e.text ?? '').slice(0, 40)}`;

export function recordingsDir(home, env = process.env) { return path.join(env.AGENTPEEK_HOME || path.join(home, '.agentpeek'), 'recordings'); }

export function createRecorder({ dir, keepDays = 30, now = Date.now } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const seen = new Map(); // file → Set(signature), loaded when the file is first written to
  const fileOf = (key) => path.join(dir, `${safe(key)}.jsonl`);
  const read = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
  const sweep = () => { for (const n of fs.readdirSync(dir)) { if (!n.endsWith('.jsonl')) continue; const f = path.join(dir, n); try { if (now() - fs.statSync(f).mtimeMs > keepDays * 86_400_000) fs.rmSync(f); } catch { /* gone */ } } };
  if (keepDays > 0) { try { sweep(); } catch { /* unreadable */ } }
  const cache = new Map(); // file → { size, meta }
  return {
    dir,
    /** Called with every event the hub emits. */
    write(ev) {
      if (!ev.session || !RECORDED.has(ev.type)) return;
      const file = fileOf(ev.session);
      let set = seen.get(file);
      if (!set) { set = new Set(read(file).map(signature)); seen.set(file, set); if (seen.size > 200) seen.delete(seen.keys().next().value); }
      const sig = signature(ev); if (set.has(sig)) return;
      set.add(sig);
      const { seq: _s, replay: _r, ...keep } = ev; void _s; void _r;
      try { fs.appendFileSync(file, `${JSON.stringify(keep)}\n`); } catch { /* disk full or read-only: watching goes on */ }
    },
    /** Recorded sessions, newest first: { id, key, agent, cwd, title, first, last, events, tools, prompts, firstPrompt }. */
    list() {
      const out = [];
      for (const n of fs.readdirSync(dir)) {
        if (!n.endsWith('.jsonl')) continue;
        const f = path.join(dir, n); let st; try { st = fs.statSync(f); } catch { continue; }
        let c = cache.get(f);
        if (!c || c.size !== st.size) {
          const evs = read(f); if (!evs.some((e) => e.type === 'tool' || e.type === 'prompt' || e.type === 'say')) { cache.set(f, { size: st.size, meta: null }); continue; } // a process that was seen but did nothing
          const cwd = evs.find((e) => e.cwd)?.cwd || '';
          c = { size: st.size, meta: { id: n.slice(0, -6), key: evs[0].session, agent: evs[0].agent, cwd, title: path.basename(cwd) || evs.find((e) => e.type === 'session' && e.title)?.title || '', first: evs[0].ts, last: evs.at(-1).ts, events: evs.length, tools: evs.filter((e) => e.type === 'tool').length, prompts: evs.filter((e) => e.type === 'prompt').length, firstPrompt: String(evs.find((e) => e.type === 'prompt')?.text || '').slice(0, 200) } };
          cache.set(f, c);
        }
        if (c.meta) out.push(c.meta);
      }
      return out.sort((a, b) => b.last - a.last);
    },
    /** One recording's events, oldest first (by id from list(), or by session key). */
    load(id) { const evs = read(path.join(dir, `${safe(id)}.jsonl`)); return evs.sort((a, b) => a.ts - b.ts); },
  };
}
