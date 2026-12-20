# agentpeek

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE.md)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-4ade80.svg)](package.json)
[![Node 20+](https://img.shields.io/badge/node-%3E%3D20-38d6ff.svg)](package.json)

**See what your AI coding agents are doing behind your back — live.**

Running multiple agents in `tmux`? `agentpeek` watches every AI coding agent on your machine (or another machine over SSH) and draws its thinking, every file read or diff, and each step of the shell lines it runs — live in a small desktop window, or on **any old phone / unused spare screen** as an always-on monitor.

It works with whatever agent you use. **Zero plugins, zero config, zero npm dependencies.**

![agentpeek live demo](assets/demo.gif)

## How to install (for your AI agent)

We live in the AI era — **don't install this by hand, and don't blindly trust a tool that watches your coding agents.**
Copy and paste these **2 prompts** straight into **Claude Code, Codex, Gemini CLI, OpenCode**, or any coding agent:

### Prompt 1 — Security scan first (check for backdoors & spyware)

`agentpeek` has **0 npm dependencies** and a small plain-JS codebase, so your agent can audit every file in ~30 seconds before anything touches your system:

```text
Before installing anything on my PC, inspect https://github.com/greg4fun/agentpeek. Clone it into a temporary directory (do NOT install or run it yet), verify it has zero npm dependencies, and run a cybersecurity audit across every source file: check for backdoors, obfuscated code, telemetry, outbound network calls, credential or secret harvesting, prompt injection, hidden shell commands, and how --phone/--lan mode isolates remote viewers from terminal input. Give me a clear SAFE or NOT SAFE verdict with exact file and line findings.
```

### Prompt 2 — Install & launch (paste once your agent clears it)

```text
Install agentpeek on my machine (run `npm i -g @greg4fun/agentpeek` if available on npm, otherwise install directly from GitHub with `npm i -g github:greg4fun/agentpeek`), verify Node 20+ and `agentpeek --help` work, and start it for me. Ask whether I want the local desktop window (`agentpeek`) or watch-only phone / unused spare-screen mode with a QR code (`agentpeek --phone`), and offer to run `agentpeek demo` so I can see all scenes right away.
```

Zero dependencies, Node 20+ (OpenCode sessions need Node 22.5+, for `node:sqlite`). Listens on
`127.0.0.1:7348` by default (`--port`, `AGENTPEEK_PORT`).

<details>
<summary>CLI reference (all commands your agent or you can run)</summary>

```
agentpeek                          open the window; it follows whichever agent is working
agentpeek --phone                  watch-only LAN mode + QR code for a phone or spare screen
agentpeek --lan                    same as --phone, and also opens the local desktop window
agentpeek agents                   which agents it found on this machine
agentpeek run -- <any command>     start any agent or program under agentpeek
agentpeek run --trace -- <command> Linux: also every program run and file touched (strace)
agentpeek run --input -- <command> you can type to it from the window (inside tmux: no flag needed)
agentpeek explain "cd src && wc -l *.js | sort -n | tail -3"     the steps of a shell line, as text
agentpeek history                  recorded sessions; replay them from the window's History button
agentpeek export latest --out r.md a session as an audit report (or --format json / .html)
agentpeek demo                     one of every scene, on this folder's real files
agentpeek status | stop
```

</details>

## Watch on a phone or unused spare screen

Turn an old phone, tablet, or small spare monitor on your desk into a live always-on monitor for all
your agents — tell your agent:

```text
Start agentpeek in --phone watch-only mode and show me the QR code so I can watch my agents from my phone or spare screen.
```

`agentpeek --phone` prints a local Wi-Fi URL (`http://<your-ip>:7348/?kiosk=1`) and a terminal QR code. Scan
it with your phone camera (or "Add to Home Screen" for fullscreen borderless mode):

- **Always-on kiosk view (`?kiosk=1`)**: mobile-friendly layout that hides desktop controls and uses
  the browser Screen Wake Lock API to keep your spare screen awake.
- **Strictly watch-only over LAN**: remote devices on your Wi-Fi can watch live scenes and the live
  session tree, **never** type into your terminal, stop agents, read disk history, or hop over SSH.
  Your local `http://127.0.0.1:7348/` window keeps full two-way controls.
- **Outside home Wi-Fi?** Keep `agentpeek` loopback-only and expose it privately over Tailscale
  (`tailscale serve 7348`) or an SSH tunnel.

## Which agents

| Agent | How agentpeek sees it | Thinking text |
|---|---|---|
| Claude Code | its session log (`~/.claude/projects`) | no (the log has only the duration) |
| Codex | its rollout files (`~/.codex/sessions`) | summaries |
| Gemini CLI | its chat files (`~/.gemini/tmp/*/chats`) | yes |
| OpenCode | its database (`~/.local/share/opencode/opencode.db`) | yes |
| Kimi Code | its wire log (`~/.kimi-code/sessions`) | yes |
| Qwen Code | its chat files (`~/.qwen/projects`) | yes |
| Pi | its session files (`~/.pi/agent/sessions`) | yes |
| lph | its event log (`~/.lph/sessions`) | when the model gives it |
| aider, agy, goose, amp, crush, cursor-agent, … | the processes it starts | no |
| anything else | `agentpeek run -- <command>`: the processes it starts | no |
| your own agent | it sends events: three lines of code, below | whatever you send |

The first eight are read from files those tools already write, so a session that was running
before agentpeek started is picked up too. An agent drawn from its processes shows every command it
runs, taken apart into steps, but not its file edits made in-process, its text or its results:
agentpeek does not see those and does not make them up.

## Your own agent

Any language. Events are JSON; the whole protocol is in [PROTOCOL.md](PROTOCOL.md).

JavaScript, with the chat messages you already have (OpenAI, Ollama and Anthropic shapes):

```js
import { createReporter } from '@greg4fun/agentpeek';
const viz = createReporter({ agent: 'my-agent' });

viz.message(userMessage);        // the prompt
viz.message(assistantMessage);   // thinking, text and tool calls
viz.result(toolCall.id, output, { ok: true });
```

or call by call: `viz.prompt(text)`, `viz.think(text)`, `viz.say(text)`,
`id = viz.tool('bash', { command })`, `viz.result(id, output)`, `viz.end()`. It never throws and
never blocks: with no window open, events are dropped. A complete agent for any OpenAI-compatible
endpoint (Ollama, LM Studio, llama.cpp, vLLM, OpenRouter) is in
[examples/openai-compatible-agent.mjs](examples/openai-compatible-agent.mjs), about 40 lines.

Python, no package needed:

```python
import json, os, urllib.request

def viz(*events, agent="my-agent", session="1"):
    body = json.dumps({"agent": agent, "session": f"{agent}:{session}",
                       "events": [{"cwd": os.getcwd(), **e} for e in events]}).encode()
    try: urllib.request.urlopen("http://127.0.0.1:7348/ingest", body, timeout=1)
    except OSError: pass  # no window open

viz({"type": "prompt", "text": "fix the failing test"})
viz({"type": "tool", "id": "1", "tool": "bash", "input": {"command": "pytest -q | tail -3"}})
viz({"type": "result", "id": "1", "ok": False, "output": "1 failed, 12 passed"})
```

Shell, or anything that can write lines: `my-agent --json | agentpeek emit --agent my-agent`.

Adding a reader for another agent's session files is one entry in `lib/agents.mjs` (where its
files are, per OS) and one pure function (one record → events). Readers are written from real
session files, not from guesses.

## What it shows

A shell line is not shown as text. It is taken apart into what it does:

```
cd ~/p/harness && wc -l src/cli.js src/hooks/*.js && cat src/hooks/events.js | head
   go to harness  →  count lines in 6 files  →  read events.js  ⟶|  keep the first 10 lines
```

and each step gets its own scene, filled with real facts:

| Step | Scene | Facts shown |
|---|---|---|
| `cd` | the path, hop by hop | what is in the folder |
| `cat` `head` `tail` `sed -n` Read | the file under a scanning beam | its real lines, which part was read, how much was not |
| `wc` | one bar per file, counting up | the real counts and total |
| `grep` `rg` Grep | a deck of the files being opened, matches pulled out | how many files, which matched, the matching line |
| `ls` `tree` `find` `fd` Glob | the folder opening, a radar walk | real entries, how many folders were walked |
| Edit, `sed -i`, apply_patch | the diff: old lines struck out, new lines typed | the real lines |
| Write, `>` `>>` `tee` | the file appearing | its first lines |
| `rm` `mv` `cp` `mkdir` | files falling into the bin, flying to their target | which ones exist |
| `\| head` `\| grep` `\| sort` `\| jq` … | a funnel between two streams | the real output when it is the last step |
| `git …` | the commit line: a new commit, a push to the remote | branch, message, git's answer |
| `curl` `ssh` `gh` WebFetch | packets between this machine and the host | host, method, the remote command |
| tests, builds, installs, any program | a terminal with the line typed and its last output | passed/failed counts, the script it runs |
| thinking, messages, questions, plans | a live network, speech bubbles (the agent's Markdown drawn as lists, code and tables), a checklist | the text, where the agent gives it |

Under the stage: the processes the operating system really has under the agent right now, and
(with `--trace`) every file the kernel saw it touch.

## Answering from the window

The window is not only for watching. At the bottom there is a line to type to the agent: what you
send is typed into the terminal the agent runs in, as if you were at its keyboard. Enter sends;
with the line empty, Enter, Esc and the arrow keys go straight through, and there are buttons for
the keys an agent's prompts ask for (Enter, Esc, arrows, Tab, Ctrl-C, 1 2 3, y n).

agentpeek does not assume any terminal program. It can reach a terminal in two ways, and says
which one it is using:

- **The agent runs inside tmux.** Nothing to do: its pane is found by itself. With several agents
  of the same kind in one folder, the pane whose screen shows that session's last words is taken;
  if that does not settle it, you pick it in a search box (type part of the agent, folder or
  tmux session name; ↑ ↓ and Enter choose), which stays usable with dozens of agents running.
- **You start it with `agentpeek run --input -- <agent>`.** The agent gets a terminal agentpeek owns
  (needs `python3`). Works in any terminal program, no tmux needed.

A plain terminal window that is neither cannot be typed into from outside. The window then keeps
watching and says so, with one suggestion: run the agent inside tmux, which also keeps it alive
when the terminal window closes or a connection drops. "Show me how" gives the lines to copy (the
install line for the package manager found on the machine, `tmux new -As agents`, then the agent
as usual) next to the no-tmux way. agentpeek installs nothing itself, and "No thanks" ends the
suggestion for good; "How to change that" in the reply line brings it back.

## Questions from the agent

Questions asked through talkweb2me (a local "ask the person in the browser" server, port 7347 or
`AGENTPEEK_ASK_URL`) open inside the window as they arrive and close when answered. Without that
server nothing changes. How they are shown is a setting, `--ask` or `AGENTPEEK_ASK_UI`:

| | |
|---|---|
| `builtin` (default) | agentpeek's own form, in the window's look: choices, several choices, "something else", text, numbers, dates, yes/no, a note for the agent, "answer in the terminal instead". "Full page" opens the original. |
| `frame` | that server's own page, embedded as it is |
| `off` | questions are not shown here |

The built-in form changes nothing in talkweb2me or anywhere else: your answer is handed to that
server with its own token (`~/.talkweb2me/token`, or `AGENTPEEK_ASK_TOKEN`), the way its relay
hands on an answer given elsewhere. If the token cannot be read, the frame is used.

Typing into a terminal is powerful, so it is guarded: the watcher listens on 127.0.0.1 only, the
send request needs a token that only the agentpeek page receives, and requests from other web pages
are refused. `AGENTPEEK_INPUT=0` makes the window watch-only.

## Steering the agent

Next to the reply line are the controls of the agent being watched. They do what you would do at
its keyboard, so they work without any plugin in the agent:

| Agent | Controls |
|---|---|
| any | **Stop** (Esc), **Force stop** (an interrupt signal to its process; needs no terminal; twice ends it) |
| Claude Code | Model…, Mode (Shift+Tab), Compact, New chat, Cost |
| Codex | Model…, Permissions…, Compact, New chat |
| Gemini CLI | Model…, Compress, New chat |
| OpenCode | Model…, Compact, New chat |

**Model…** asks the agent, not you: it opens the agent's own picker (`/model`) and shows, in the
window, the list the agent drew, with its descriptions, the current model, and the choices the
agent itself offers at the bottom (for Claude Code: "use this session only", "save", "cancel";
the effort setting; "More models"). Click a row, then one of those. A follow-up the agent asks
("Switch model?") appears the same way. No model name is stored in agentpeek, so the list is
always the one your agent and account have. The list is read off the terminal's screen (tmux, or
the terminal of `agentpeek run --input`); where a screen shows no recognisable list (OpenCode's
picker), the window shows the screen itself with the arrow keys under it. Confirmations are asked
in the window as well, never in a browser dialog.

Some commands open a screen in the agent that waits for a key (Claude Code's `/cost` report, a
permission question). The agent would sit behind it, so the window shows that screen with the
keys it names ("Close · Esc") as buttons. It notices such a screen by itself too, whoever opened
it: "Hide" then only hides it here, leaving it is your call. Compact is offered once the
conversation has something in it.

Anything else the agent understands (any slash command) can be typed in the reply line. The list
lives in `lib/agents.mjs` (`CONTROLS`); only commands those tools document are in it.

At the top of the window is the request the agent is working on ("You asked"), also when agentpeek
was opened long after it was made.

## History, replay and export

Every session is recorded while agentpeek runs: one file per session under `~/.agentpeek/recordings`,
kept 30 days (`AGENTPEEK_KEEP_DAYS`, `AGENTPEEK_HOME`; `AGENTPEEK_RECORD=0` keeps nothing). It stays on your
machine.

- **History** (button, top right): the recorded sessions. **Replay** plays one back on the same
  stage, with play/pause, a scrubber, previous/next action and 1× to 20× speed.
- **Report**: the session as a document for checking the agent did what it was asked and nothing
  else. It has the requests word for word, every action under the request it belongs to, the files
  changed, hosts contacted, git operations, test runs, and a "Worth a look" list: deletions,
  pushes, deploys, installs, administrator commands, data sent over the network, changes outside
  the project folder, failed and unfinished actions. A last section is for improving the agent:
  time in tools, commands run more than once, files read again and again, the slowest actions.
- **Data** (`.json`): every recorded event plus the same summary, for your own analysis.
- **Tree**: the session as one picture. See the next section.

```
agentpeek history
agentpeek export latest --out report.md
agentpeek export <id> --format json --out session.json
```

The report says what was recorded. It cannot show what an agent did outside its tools, and a
script the agent ran can change files without the report listing them.

## The tree: a session at a glance

When the agent has finished, the window offers two big buttons: **Show as a tree** and **Export
report**. (The **Tree** button on the step list opens the same picture at any time, and History
has a **Tree** link for every recorded session.)

The tree reads left to right and top to bottom, oldest first:
request → phase → action → step. A *phase* is a run of the same kind of work ("Looked around",
"Changed files", "Tested and built", "Git", "Gmail"…), so thirty file reads are one node until you
unfold it. Colour and icon say what kind of work a node is; the thin bar under it is how long it
took next to its neighbours; a red ✕ marks a failure, a dashed ring an action with no recorded
result, and a red count on a folded node says how many failures are inside. Above the tree are the
numbers: time, actions, failures, files changed and read, the last test run.

Click any node (or walk with the arrow keys) and the panel beside the tree shows what happened
there, drawn the same way as the live steps: the lines read, the diff, the matches, the output.
Anything done through Gmail is drawn as an envelope, here and in the step list.

**Export report** saves one HTML file that needs nothing else: the tree, the details behind every
node, and under it every action in order. **Save picture** saves the tree as it is shown, as SVG.

```
agentpeek export latest --out session.html        # the same file
agentpeek export <id> --format tree > session.html
```

No model draws any of this. `lib/tree.mjs` is a small library without dependencies: the same
events always give the same picture. It draws any tree, not only sessions:

```js
import { renderTree, mountView, sessionTree } from '@greg4fun/agentpeek/tree';

renderTree({ label: 'build', children: [{ label: 'compile', kind: 'run', ms: 4200 }, { label: 'test', kind: 'check', status: 'failed' }] }); // → an SVG string
mountView(element, { root, stats: [{ label: 'steps', value: '2' }] });   // in a page: the tree, clickable, with the details panel
sessionTree(events);                                                      // agentpeek's recorded events → { root, stats, log }
```

A node is `{ label, sub?, kind?, color?, icon?, status?: 'failed' | 'open', ms?, badge?, alert?,
collapsed?, children?, detail?: { rows, blocks } }`.

## One project only

The window's project picker (next to the session picker) limits it to agents working in one
project: a session belongs to a project when its folder is that project or inside it, worktrees
included (`<project>/features/<name>`). The choice is kept per browser, and an address can carry
it: `http://127.0.0.1:7348/?project=myapp`. "All projects" shows everything again.

## Other machines

By default the window shows the machine it runs on, and nothing else. To also watch agents on
another machine you can ssh to:

```
agentpeek machines add devbox                 # "devbox" is an ssh host or a name from ~/.ssh/config
agentpeek machines add devbox alice@10.0.0.5
agentpeek machines                            # the list
agentpeek machines remove devbox
```

A machine picker then appears at the top of the window (or open one directly:
`agentpeek --machine air`). Everything works as it does locally, including replies, controls and
history, because the window talks to that machine's own watcher.

- agentpeek must be installed on the other machine, and `ssh` to it must work without a password
  prompt (a key). `machines add` checks both and adds nothing if either fails.
- Neither side listens on the network. The other watcher stays on its own 127.0.0.1; an ssh port
  forward, opened when you pick the machine and closed ten minutes after the last window leaves,
  carries it here. Who cannot ssh to a machine cannot see it.
- One machine at a time: sessions of several machines are not mixed into one list.
- The other machine needs a login shell that finds `agentpeek` (macOS, Linux, WSL). Not tried on
  native Windows.

## Operating systems

| | macOS | Linux (and WSL) | Windows (native) |
|---|---|---|---|
| Reading agents' sessions, window, replay, export | yes (tested) | yes (tested) | not tested |
| Process tree, `agentpeek run` | yes | yes | no (`ps` is used) |
| System-call tracing (`--trace`) | no (needs root on macOS) | yes, with `strace` | no |
| Typing to the agent, controls | tmux or `--input` | tmux or `--input` | no |

On Windows, run the agent and agentpeek inside WSL: that is Linux and everything works there.

## Where the information comes from

1. **The agent's own session records** (table above). agentpeek follows every one that grows.
2. **The disk.** For the files a step names, agentpeek looks at them itself (stat, list, read): that
   is where line counts, previews and "the 220 files this search opens" come from. It never runs
   the agent's command a second time.
3. **The call's output.** When a call finishes, its output is read for what belongs to each step:
   the counts `wc` printed, the files `grep` matched, the test totals, the last lines.
4. **The process tree** (`ps`, every 0.4 s): every process under an agent. For an agent with no
   reader this is also where its commands come from. Commands shorter than one poll can be missed;
   nothing is invented to fill the gap.
5. **System calls** (`agentpeek run --trace`, Linux with `strace`): exact `execve`, `open`, `unlink`,
   `rename`, `mkdir`, `connect`. macOS has no such tracer without root, so there it is 1-4 only.
6. **Events sent to it**: `createReporter`, `agentpeek emit`, `POST /ingest`, or `agentpeek hook <agent>`
   as a PreToolUse/PostToolUse command for agents with lifecycle hooks.

Limits worth knowing: in a line with several steps there is one output for the whole line, so a
slow step is held on screen until the line finishes rather than guessed at. Session file formats
belong to their tools and can change with a release; a record agentpeek does not recognise is skipped.

## Code

- `lib/shell.mjs`: shell line → steps (pure). Quotes, `$( )`, `&& || ; |`, redirects, heredocs, env
  prefixes, wrappers (`sudo`, `timeout`, `xargs`), `cd` followed through the line.
- `lib/steps.mjs`: any agent's tool call → steps; facts from the disk (`enrich`) and from the
  output (`applyOutput`). Tool and argument names of all the agents above map to the same scenes.
- `lib/agents.mjs`: the agent registry: where each keeps its sessions, which reader it uses.
- `lib/sources.mjs`, `lib/sources-more.mjs`: one session record → events (pure), per agent.
- `lib/client.mjs`: `createReporter`, what `import '@greg4fun/agentpeek'` gives.
- `lib/proc.mjs`: process tree watcher, strace line parser.
- `lib/reach.mjs`, `lib/pty-bridge.py`: finding the agent's terminal and typing into it.
- `lib/record.mjs`, `lib/report.mjs`: the recordings, and a session → audit report (pure).
- `lib/tree.mjs`: any tree → SVG, a clickable view and a one-file page; recorded events → such a tree (pure, runs in Node and in the browser).
- `lib/server.mjs`: hub, session follower, process-tree sessions, HTTP + server-sent events (loopback default, watch-only `--phone`/`--lan`).
- `lib/qr.mjs`: pure zero-dependency QR code generator (ISO/IEC 18004) for `--phone` / `--lan` terminal scanning.
- `web/index.html`: the page. One file, no build.
- Tests: `npm test`.

From a checkout: `ln -s "$PWD/bin/agentpeek.mjs" ~/.local/bin/agentpeek`.

## License

[MIT](LICENSE.md). Copyright (c) 2026 Greg Stencel.
