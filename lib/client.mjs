// Send events to agentpeek from your own agent. No dependency: fetch to the local watcher.
//
//   import { createReporter } from '@greg4fun/agentpeek';
//   const viz = createReporter({ agent: 'my-agent' });
//   viz.prompt('fix the failing test');
//   const id = viz.tool('bash', { command: 'npm test | tail -5' });
//   viz.result(id, output, { ok: exitCode === 0 });
//   viz.say('Done.'); viz.end();
//
// Or hand it the chat messages you already have (OpenAI, Ollama and Anthropic shapes):
//   viz.message(assistantMessage); viz.message(toolResultMessage);
//
// Nothing here throws or blocks the agent: if the watcher is not running, events are dropped.
// Tool names and arguments are free-form; the common ones (bash/shell with `command`, read/write/
// edit with `path` or `file_path`, grep with `pattern`, …) are drawn as their own scenes.

export const DEFAULT_PORT = 7348;

export function createReporter({ agent = 'agent', session = `${process.pid}-${Date.now().toString(36)}`, cwd = process.cwd(), port = Number(process.env.AGENTPEEK_PORT) || DEFAULT_PORT, url = `http://127.0.0.1:${port}`, fetch: f = globalThis.fetch } = {}) {
  const key = `${agent}:${session}`;
  let chain = Promise.resolve(); let n = 0; let started = false;
  const waiting = []; // tool ids whose result has not come, for results that carry no id (Ollama)
  const send = (ev) => {
    const events = started ? [ev] : [{ type: 'session', cwd }, ev]; started = true;
    chain = chain.then(() => f(`${url}/ingest`, { method: 'POST', body: JSON.stringify({ agent, session: key, events: events.map((e) => ({ cwd, ...e })) }), signal: AbortSignal.timeout(1500) })).then(() => {}, () => {});
  };
  const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n') : c == null ? '' : JSON.stringify(c));
  const api = {
    session: key,
    prompt(t) { send({ type: 'prompt', text: String(t) }); },
    think(t = '') { send({ type: 'think', text: String(t) }); },
    say(t) { send({ type: 'say', text: String(t) }); },
    /** A tool call is starting. Returns the id to pass to result(). */
    tool(name, input = {}, id = `t${++n}`) { waiting.push(id); send({ type: 'tool', id, tool: String(name), input }); return id; },
    /** The call finished. `output` is what the tool returned (text); ok:false marks a failure. */
    result(id, output = '', { ok = true } = {}) { const i = waiting.indexOf(id); if (i >= 0) waiting.splice(i, 1); send({ type: 'result', id, ok, output: text(output) }); },
    /** The agent finished its turn and is waiting for the person. */
    end() { send({ type: 'turn-end' }); },
    /** One chat message in OpenAI / Ollama / Anthropic shape → the matching events. */
    message(m) {
      if (!m || typeof m !== 'object') return;
      const args = (a) => { if (typeof a !== 'string') return a || {}; try { return JSON.parse(a); } catch { return { value: a }; } };
      if (m.role === 'tool') { api.result(m.tool_call_id || waiting[0], m.content); return; }
      if (Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool_result' || b?.type === 'tool_use' || b?.type === 'thinking')) {
        for (const b of m.content) {
          if (b.type === 'thinking' && b.thinking) api.think(b.thinking);
          else if (b.type === 'text' && b.text?.trim()) m.role === 'user' ? api.prompt(b.text) : api.say(b.text);
          else if (b.type === 'tool_use') api.tool(b.name, b.input, b.id);
          else if (b.type === 'tool_result') api.result(b.tool_use_id, b.content, { ok: !b.is_error });
        }
        return;
      }
      if (m.role === 'user') { if (text(m.content).trim()) api.prompt(text(m.content)); return; }
      if (m.role !== 'assistant') return;
      const thought = m.reasoning_content || m.reasoning || m.thinking;
      if (thought) api.think(text(thought));
      if (text(m.content).trim()) api.say(text(m.content));
      for (const c of m.tool_calls || []) api.tool(c.function?.name || c.name, args(c.function?.arguments ?? c.arguments), c.id || undefined);
      if (!(m.tool_calls || []).length && text(m.content).trim()) api.end();
    },
    /** Resolves when everything sent so far has been delivered (or dropped). */
    flush() { return chain; },
  };
  return api;
}
