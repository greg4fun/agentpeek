#!/usr/bin/env node
// A whole coding agent in one file, drawn by agentpeek as it works: any OpenAI-compatible endpoint
// (Ollama, LM Studio, llama.cpp, vLLM, OpenRouter, …) plus one tool, `bash`.
//
//   agentpeek                                             # open the window
//   MODEL=qwen3-coder:30b node examples/openai-compatible-agent.mjs "count the lines in every .mjs file here"
//
// BASE_URL defaults to Ollama (http://localhost:11434/v1). API_KEY is sent when set.
// The two lines that matter for agentpeek are marked ←.
import { exec } from 'node:child_process';
import { createReporter } from '../lib/client.mjs';

const BASE = process.env.BASE_URL || 'http://localhost:11434/v1';
const MODEL = process.env.MODEL || 'qwen3-coder:30b';
const task = process.argv.slice(2).join(' ');
if (!task) { console.error('usage: openai-compatible-agent.mjs "<task>"'); process.exit(2); }

const viz = createReporter({ agent: process.env.AGENT_NAME || 'my-agent' });
const tools = [{ type: 'function', function: { name: 'bash', description: 'Run a shell command in the current folder and get its output.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }];
const sh = (command) => new Promise((resolve) => exec(command, { timeout: 120_000, maxBuffer: 4_000_000 }, (err, stdout, stderr) => resolve({ ok: !err, output: `${stdout}${stderr}`.slice(0, 20_000) })));

const messages = [{ role: 'system', content: 'You are a coding agent. Use the bash tool to look at files and run commands. Answer briefly when done.' }, { role: 'user', content: task }];
viz.message(messages[1]); // ←
for (let turn = 0; turn < 20; turn++) {
  const res = await fetch(`${BASE}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.API_KEY ? { authorization: `Bearer ${process.env.API_KEY}` } : {}) }, body: JSON.stringify({ model: MODEL, messages, tools }) });
  if (!res.ok) { console.error(`model answered ${res.status}: ${(await res.text()).slice(0, 300)}`); process.exitCode = 1; break; }
  const msg = (await res.json()).choices[0].message;
  messages.push(msg);
  viz.message(msg); // ← thinking, text and tool calls, whatever the model sent
  if (!msg.tool_calls?.length) { console.log(msg.content); break; }
  for (const call of msg.tool_calls) {
    let args = call.function.arguments; if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
    const r = await sh(String(args.command || 'true'));
    const reply = { role: 'tool', tool_call_id: call.id, content: r.output || (r.ok ? '(no output)' : '(failed)') };
    messages.push(reply);
    viz.result(call.id, r.output, { ok: r.ok });
  }
}
await viz.flush();
