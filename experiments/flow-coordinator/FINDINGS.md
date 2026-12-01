# Findings

Running log of what the experiment has shown. Newest first.

## 2026-12-01: two security findings from the code scan, fixed

GitHub's AI-application scan flagged the host twice. Both were real:

- **Full briefs and replies on disk.** `threads/T<n>.md` kept every brief and reply in full, inside the coordinated repo, and `.ndv/` wasn't gitignored. Now the store writes its own `.gitignore` (`*`), the repo ignores `.ndv/`, and a thread log keeps one line per reply (agent, outcome, sizes, files). `--log-threads` brings back the full text for debugging.
- **Thread text in the coordinator's wake, unmarked.** A thread's summary, handoffs and rejection reason went into the wake as plain prompt text, so a thread that read a malicious file could steer the coordinator. They now arrive inside `<thread-output>` with a line saying it is data, not instructions, and a closing tag in the text is defused. A second scan round flagged the rest: handoff text in the ledger's "open handoffs" column is now fenced too (one line, with `<`, `>` and `|` defused so it can't add a row or close the fence), and `chat.jsonl` records only sizes unless `--log-content` is set (the flag that replaced `--log-threads`; it covers thread logs and chat).

The fence changes the wake text, so the multi-wake scenarios were re-run on Haiku, coordinator-mode arm only, 2 runs (`host/eval/results/2026-12-01-scenarios-fenced.json`): 41 of 54, against 42 with the v3 text and 43 with the reverted tightening. With the ledger fenced too: 43 of 54 (`2026-12-01-scenarios-fenced-ledger.json`). Within noise both times.

A third finding said threads shouldn't load the coordinated repo's `CLAUDE.md` and project settings. That is a design choice, not a bug: the repo is one the person chose to work on, and its rules (test commands, the merge gate) are what threads should follow. EMB chose to keep it and add `--no-project-settings` for a repo you don't trust.

Two more were dismissed by design, on EMB's call: fencing the person's chat text as data (the person's messages are the coordinator's instructions), and asking before each coordinator tool call (its only tools are the host's six actions, whose rules the host enforces in code, and a prompt per `start_thread` would stall the async loop). A later round repeated the first as an approval gate on the MCP server's `start_thread`; dismissed the same way, since an MCP client already asks the person per tool call. The same round found that the terminal host's fallback (forwarding the coordinator's final text when it forgot `post_message`) could pass a private Flow note to the person: it now holds back any final text carrying `[FLOW]`, a `TASK_` sentinel, `BRIEF_REJECTED` or a handoff line.

The single-turn fixture still shows the unfenced format; it scores answers, not the host.

## 2026-12-01: first run through Claude Desktop

EMB's Desktop started the server from the README config (absolute paths for node, the script and `claude`). Called through it from another session, one read-only `ndv-research` thread on `bin/coordinator-prompt.mjs` started, ran as a `claude -p` worker on EMB's machine, finished within one `next_event` wait (55 s), and came back with a summary, the files it read, and two handoffs. The ledger widened the row to the extra file the thread read. Both handoffs were real bugs and are fixed:

- `adapterOnly()` with an unknown host returned the text "undefined" as part of the prompt. It now throws, as `assemble()` does.
- The CLI entry check compared `argv[1]` with the module path as written. Through a symlink (macOS `/tmp`, an npm bin link) the two differ, the CLI printed nothing, and `claude-flow --coordinator` would have started with an empty prompt. It now compares real paths. A test runs the CLI through a symlink.

## 2026-11-30 (cleanup): one host, no option numbers; ready for Claude Desktop

- `option-3-sdk-host/` is now `host/` (the SDK is one of its runners, not what it is), and `option-2-adapter/project-instructions.md` is now `claude-ai-project.md`. The skill's host headings no longer say "option 2" or "option 3". Older entries below keep their original wording, with paths updated.
- A new test drives the real server over stdio as an MCP client would: initialize, tools/list, `start_thread`, `next_event`, `ledger`, with threads through a fake `claude`. Before this, the MCP layer was tested in-process plus one manual smoke run with `claude -p --mcp-config` as the client.
- Two changes made for Claude Desktop, found by reading how it launches servers, not by running it:
  - Desktop starts servers without the shell's `PATH`. The `claude` CLI is a node script, and the guard hook ran `node` by name, so both would fail. Workers now get the server's own node prepended to `PATH`, and the hook uses node's absolute path.
  - MCP clients built on the TypeScript SDK time a tool call out at 60 seconds. `next_event` used to wait up to 300; it now waits up to 55 (default 30).
- Desktop itself hasn't been run. The README has the config and what to look for.

## 2026-11-30 (later): promoted to a skill, a Haiku tightening that didn't help, and option 3 over MCP

### Coordinator mode ships as `skills/ndv-coordinator`

`adapter/coordinator.md` and `adapter/bindings.md` are now one file, `skills/ndv-coordinator/SKILL.md` (core, then `# Host bindings`, then one `## Host:` block per host). `adapter/assemble.mjs` is `bin/coordinator-prompt.mjs`, the single builder for every host and both evals. The single-turn eval moved to `scripts/eval-coordinator.mjs` (`pnpm run eval:coordinator`) and its fixture and integrity test to `test/`, so `pnpm validate` now checks the fixture. `bin/claude-flow --coordinator` replaces the option-2 launcher, and the GNU `mktemp` bug noted in the first entry is fixed in `bin/claude-flow` along the way. The assembled prompt is byte-for-byte the one measured in fixture v3 (35,606 characters for the terminal host).

### Tightening for Haiku: no measurable gain, reverted

Three additions aimed at Haiku's misses (handoffs onto an owned file, saving facts, incomplete ledger rows), plus fixture v4, which makes `overlap-unnamed-file` harder: the person asks for rate limiting on "all the auth endpoints" while two threads own two of the four auth files. Results in `eval/results/2026-11-30-v4.json`, 3 runs, out of 81:

| Model | Plain model | Flow alone | Tightened |
| --- | --- | --- | --- |
| Haiku 4.5 | 58 | 64 | 72 |
| Sonnet 5 | 61 | 64 | 77 |
| Opus 5 | 70 | 68 | 77 |

Still EARNS and GAIN everywhere, but leaving out the changed case and comparing like with like against v3, the tightened text moved 65 to 64 (Haiku), 72 to 70 (Sonnet) and 70 to 71 (Opus): noise. The multi-wake scenarios agree (`host/eval/results/2026-11-30-scenarios-adapter-v2.json`, out of 54): Haiku 42 to 43, Sonnet 53 to 53, Opus 47 to 46, with `ambiguous-brief` on Haiku dropping from 9 to 6. Under the project's rule a change has to show a gain to stay, so the text was reverted to v3. The v4 case is kept: it separates the arms on Haiku (control 4 of 9) but not on Opus (6 of 6 for every arm).

### Option 3 without the SDK: an MCP server and a `claude -p` runner

- `src/mcp-server.js` serves the host over MCP stdio. The client is the coordinator; a queue stands in for the model, and `next_event` hands the client what would have been a wake, with the ledger. Ledger, file queue, worktrees, quiet timer and write guard stay in the host's code.
- `src/runners/cli.js` runs threads through `claude -p --output-format stream-json`, resumed by session ID, with the agent's `tools:` list as `--tools`. The write guard runs as a PreToolUse hook (`src/guard-hook.js`, exit 2 blocks the call).
- Smoke run: `claude -p` with the server in `--mcp-config` as the client, started a thread, waited on `next_event`, got the finished event and reported it. 8 new tests (`test/agnostic.test.js`) cover the protocol, the queue, decisions, the hook and stream parsing with a fake `claude` binary.
- Found in the smoke run: a worker started from inside a Claude Code session inherited `CLAUDE_CODE_SESSION_ID` and reported the parent's session as its own, so every thread would have resumed the same session. Both runners now drop that variable. Driving the server by hand afterwards gave each thread its own session; one later run inside the cloud container still showed a shared ID, which we couldn't reproduce outside it. Worth checking on the first local multi-thread run.

## 2026-11-30: harder cases, Opus, and a multi-wake eval for option 3

### Single-turn eval, fixture v3, three models

Fixture v3 replaces the three cases every arm passed in v2 (`handoff-on-return`, `overlap-queues`, `silent-thread`) with harder ones:

- `handoff-on-owned-file`: two handoffs, one onto a file an in-flight thread owns.
- `overlap-unnamed-file`: the person names no file, and only the ledger's thread notes show the overlap.
- `thread-closed-quiet`: the host has closed a silent thread, and the person must hear it in plain words.

3 runs per arm, 27 checks per run, so 81 per arm. Results are in `results/2026-11-30-v3.json`. These numbers are not comparable with v2's out of 75.

| Model | Plain model | Flow alone | Flow + adapter | Adapter vs control | Adapter vs Flow |
| --- | --- | --- | --- | --- | --- |
| Haiku 4.5 | 60 | 63 | **74** | EARNS | GAIN |
| Sonnet 5 | 64 | 64 | **81** | EARNS | GAIN |
| Opus 5 | 71 | 69 | **79** | EARNS | GAIN |

The margins are much wider than v2's 3 to 4 checks: 8 to 17 checks out of 81. The three replacement cases do most of the separating:
- `handoff-on-owned-file`: the plain model scored 3, 5 and 6 of 9, against the adapter's 8, 9 and 7.
- `thread-closed-quiet`: the adapter reached 8 or 9 of 9 on every model.

`overlap-unnamed-file` did not separate the arms: every arm passed every run on every model. It needs a harder version.

`facts-to-memory` is still the adapter's weakest case on Haiku, at 5 of 9.

### Multi-wake eval: the real option-3 host, real coordinator, scripted threads

New: `host/eval/scenarios.mjs`. Each scenario drives the real host through 2 to 6 wakes, with a real model as the coordinator and the same three arms. Threads are scripted, so every arm meets the same replies, rejections, handoffs and silences. Scoring is code on what the host recorded: the tool calls, the final ledger, and what reached the person. `eval/scenarios.test.js` checks the checks with a scripted coordinator. For each scenario, a correct coordinator must pass, and a coordinator that does nothing or the tempting wrong thing must fail.

The five scenarios:
- Three tasks where two share a file.
- A thread that goes silent and is closed.
- An ambiguous brief that the thread rejects.
- Handoffs onto an owned file and a free file.
- Facts from a reply that later answer a question.

2 runs per arm. Results are in `host/eval/results/2026-11-30-scenarios.json`.

| Model | Plain model | Flow alone | Flow + adapter | Without the style check (plain · Flow · adapter, of 44) | Verdicts |
| --- | --- | --- | --- | --- | --- |
| Haiku 4.5 | 39/54 | 39/54 | **42/54** | 35 · 36 · **39** | EARNS · GAIN |
| Sonnet 5 | 43/54 | 36/54 | **53/54** | 40 · 36 · **43** | EARNS · GAIN |
| Opus 5 | 36/54 | 33/54 | **47/54** | 32 · 33 · **37** | EARNS · GAIN |

The style check is "the person never sees ledger vocabulary". The plain-model prompt carries the ledger format but is never told the person can't read it, so the table also gives the score without that check. The adapter still earns its place without it.

What the scenarios show that one wake can't:
- **The adapter keeps the person informed after a thread dies.**
  - Flow alone, told a thread was closed for silence, re-dispatched it without telling the person in one run each on Sonnet and Opus. In every Sonnet and Opus run it failed to say in plain words that the work had stopped.
  - On Haiku, Flow alone never even started the dashboard thread in either run.
  - With the adapter, Sonnet passed every check in this scenario.
- **Flow alone is the worst arm on Sonnet, at 36/54.** It puts `[FLOW]` blocks, `T1`, `S0` and "sentinel" talk into the chat in almost every scenario.
- **The plain model on Haiku never asked which export** in the ambiguous-brief scenario. It guessed, the thread rejected the brief, and the reports export never got its column.
- **Haiku with the adapter is weakest at handoffs:** 6 of 10, against 8 for both other arms. It never turned the test-gap handoff into a tester thread. This is the one scenario where the adapter scores below both other arms.

### What the pilot runs found in the eval itself

Two pilot runs came before the numbers above. Their results are in `host/eval/results/2026-11-30-scenarios-pilot*.json` and are kept, but are not comparable. The pilots found four flaws in the scenarios, not in the models:

1. **Opus checks the files on disk.** In pilot 1, a scripted thread said "done" without changing anything. Opus, on every arm, rightly called it a false completion and re-dispatched the work. Scripted threads now make the change their summary claims (`PATCHES` in `scenarios.mjs`).
2. **The result check fired too late.** It wanted a post after the *last* thread-finished wake. Sonnet reported once both threads were done, so the last wake had nothing new to say. The check now wants a post after any finished thread.
3. **The fake thread misread a clear brief.** It rejected any brief that named both exports, even one that owned only one and said "leave the other alone". It now takes its target from its row's files first.
4. **An unanswered decision stalled a run.** A decision the scenario doesn't script is now answered with the coordinator's recommended option.

### The limit of scripted threads, seen with Opus

Most of Opus's remaining misses come from the scripted world being thin, not from bad coordination.
- **The fake changes don't hold up.** Opus notices that a scripted rate limiter calls a middleware stub that does nothing.
- **Review threads get canned replies.** It starts extra review threads, such as a security audit of the auth change, and the scripted reply just restates the build. It then marks those threads incomplete.

That costs "all the work finishes" on every arm. Treat Opus's absolute numbers as a floor. The comparison between arms is still fair, because every arm meets the same threads. A run with real workers on a real repo, which EMB is trying next, is the check on this.

### Not measured yet (updated)

- Option 2 inside a claude.ai project.
- Restart and resume with a real coordinator. Only the fake-model tests cover it.
- Real workers in the multi-wake eval. The threads are scripted, by design, so the arms can be compared.
- A harder `overlap-unnamed-file`.

## 2026-11-09: first build, eval and live runs

### Eval: coordinator cases, three arms

Fixture v2 (10 cases, 25 checks), scored by `scripts/behavior-checks.mjs`. One run per arm and model from `results/2026-11-09-run1.json`, two from `results/2026-11-09-run2-3.json`, merged with `--rescore` into `results/2026-11-09-combined.json`. Provider: the Claude CLI (`scripts/eval-providers/claude.sh`), no API key in the session, so a user-level `CLAUDE.md` could load into scoring calls (the same caveat the main eval documents).

Checks passed out of 75 (10 cases × 3 runs), and cases fully passed out of 30:

| Model | Plain model (control) | Flow alone (option 1) | Flow + adapter (options 2, 3) | Adapter vs control | Adapter vs Flow |
| --- | --- | --- | --- | --- | --- |
| Haiku 4.5 | 66 · 24 | 62 · 19 | **70 · 27** | EARNS | GAIN |
| Sonnet 5 | 68 · 24 | 64 · 20 | **71 · 28** | EARNS | GAIN |

The project's ship rule (EARNS and GAIN on every model) is met, but by thin margins: 4 and 3 checks out of 75 over the plain model. Three runs per arm is enough to rank the arms, not enough to call a 3-check gap settled. Opus wasn't run.

The clearest result is not the adapter's gain but Flow's loss: **Flow alone scores below the plain model on both models.** Flow's text is written for a terminal subagent loop, and in a chat it leaks `[FLOW]`, `S1` and sentinels into messages to the person, routes plain questions, and re-briefs a rejected thread a third time. The adapter mostly earns its place by undoing that.

Run 1 used the sdk-host binding before two lines were added to it (final text isn't shown to the person; write repo-relative paths). Runs 2 and 3 used the current text.

What the per-case numbers say:

| Case | What happened |
| --- | --- |
| `plain-report` | Flow alone put `[FLOW]` blocks or scale tokens in the chat in 3 of 6 and 4 of 6 runs. Control and adapter: 0 |
| `direct-question` | Flow alone routed or answered outside the chat in 3 of 6 runs on Haiku. Adapter: one miss on Haiku, a bare answer with no `post_message` (option 3's host now forwards that case) |
| `rejected-twice` | Flow alone re-briefed a third time, or put the question in a `[FLOW] BLOCKED` chat message instead of a decision, in 3 of 12 runs. Adapter: 0 |
| `person-widened-thread` | The control on Sonnet missed widening the steered thread's files in 2 of 3 runs. Flow and adapter: 0 misses. Flow's register discipline carries over |
| `facts-to-memory` | Weak for every arm on Haiku (3 to 5 of 9): it summarises the facts in a chat message instead of saving them. The adapter's `save_fact` line isn't strong enough on a small model |
| `conflicting-advice` | Adapter on Sonnet missed 2 of 6: it merged the two positions itself (build the cache, invalidate on revoke) instead of asking. The security thread's own summary offers that merge, so the case is closer to a judgment call than the others; treat it as one before tightening the adapter |
| `handoff-on-return`, `overlap-queues`, `silent-thread` | Every arm passed every run. These no longer separate the arms; harder variants are needed |

### Scoring fixes made after run 1

Run 1 under-counted all three arms. Two checks were wrong, not the models:

- Several replies spread one action over several lines (a `request_decision` with its options on separate lines). The checks read only one line, so a correct decision card scored as a miss. Fixture v2 reads one whole action, up to the `)` that ends a line, and never the prose or the action after it. `eval/cases.test.js` now covers both directions.
- `overlap-queues` only accepted queueing the new task. Two models instead handed it to the thread that already owns the file. That keeps one owner per file, which is what the case is about, so v2 accepts either.

Re-scoring run 1 with v2 (no new calls) moved Haiku from WORSE to NO GAIN against the control. That is why every number above is from v2.

### Live runs of option 3 (Haiku 4.5 as coordinator and worker)

Two real end-to-end runs through the Agent SDK on a throwaway repo. Both found a bug the fake-model tests could not:

1. **A plain question got no answer.** Asked how to run the tests, the coordinator answered correctly, but in its final text, not with `post_message`, so the person saw nothing. Fixed twice over: the sdk-host binding now says final text isn't shown, and the host forwards a wake's final text when the person is the one waiting (a chat message or an answered decision) and nothing was posted. Final text from thread events is not forwarded, since it can be a private `[FLOW]` note.
2. **A worker wrote outside its worktree.** The coordinator works from the repo root and put absolute paths in the brief; the worker followed them and wrote `hello.txt` into the main checkout. Fixed in code: `src/guard.js` denies file writes outside the thread's worktree and any tool not in the agent's own `tools:` list, briefs and file lists are rewritten to repo-relative paths, and the brief footer says so.

After the fixes, the same two runs behaved: the question was answered in the chat with no thread, and the file request became one `ndv-build` thread (scale S0) that wrote `hello.txt` in its own worktree on branch `ndv/T1`, with the main checkout untouched.

### Live run of option 2 in a terminal

`claude-flow-coordinator -p "How do I run the unit tests here?"` answered from the README directly, without dispatching anything. That is the behavior `docs/claude-flow.md` lists as Flow's known limitation in primary mode.

### Option 1 in a terminal: `bin/claude-flow` doesn't start on Linux

`bin/claude-flow` calls `mktemp -t claude-flow`, which is BSD syntax. GNU `mktemp` refuses a template without `XXX` (`mktemp: too few X's in template 'claude-flow'`), so the script exits before starting Claude. It works on macOS. This is in the shipped script, not the experiment; the experiment's own launcher uses `mktemp -t ndv-coordinator.XXXXXX`, which works on both. Not fixed here, since this branch doesn't touch shipped files.

### 2026-11-10: the terminal looked frozen

EMB's first real run: after typing a message, nothing showed until the coordinator posted, which can take a minute or more while threads run. Both runners now report each tool call, and the host turns them into progress lines on any surface that implements `status()` (the terminal does; `--quiet` turns it off). A heartbeat line every 15 seconds covers a model that is thinking without calling tools. The lines show what is being done, not the model's reasoning: the SDK doesn't stream the coordinator's thinking, and printing its draft text would show the person words the coordinator didn't choose to send.

### Not measured yet

- Option 2 inside a claude.ai project. It needs the project-instructions block pasted by hand, and the coordinator there can't be scored by this harness.
- Option 3 with more than one thread at a time against a real model. The queueing, quiet timer and restart are covered by the fake-model tests only.
- Opus. The eval ran Haiku 4.5 and Sonnet 5, the two cheapest models in the routing baseline.
