# Experiment: Flow as a project coordinator

Can ndv-flow coordinate a project chat with long-running threads, tools and a person who comes and goes, instead of one blocking terminal session? This folder built every option side by side and measured them against a plain model. Coordinator mode earned its place on every model, so it has been promoted out of the experiment: the text now ships as `skills/ndv-coordinator`, and `agents/ndv-flow.md` is still untouched.

Results: [FINDINGS.md](FINDINGS.md).

## What's where

Shipped (checked by `pnpm validate`):

| Path | What it is |
|---|---|
| `skills/ndv-coordinator/SKILL.md` | Coordinator mode, loaded after Flow. Maps Flow's Task calls, sentinels, register and reports onto threads, wakes, a saved ledger and a chat. Six host-neutral actions, then one `## Host:` block per host naming the real tool for each: terminal, claude.ai project, the option-3 host, an MCP client |
| `bin/coordinator-prompt.mjs` | Builds the prompt: Flow's body (read live) + coordinator mode + one host block. Every host and both evals load prompts through it. `node bin/coordinator-prompt.mjs --list` |
| `bin/claude-flow --coordinator` | Option 2 in a terminal |
| `scripts/eval-coordinator.mjs`, `scripts/coordinator-arms.mjs` | The single-turn eval and the three arms both evals use |
| `test/fixtures/coordinator-cases.json`, `test/validate-coordinator.test.js` | 10 single-turn cases and their integrity test |

Still experimental (here):

| Path | What it is |
|---|---|
| `option-2-adapter/project-instructions.md` | Option 2 in a claude.ai project: the block to paste into project instructions |
| `option-3-sdk-host/` | Option 3: our own host. Event loop, saved ledger, file-ownership queue, one worker session per thread in its own git worktree. Runs with a terminal chat, or as an MCP server so any MCP client is the coordinator |
| `option-3-sdk-host/eval/` | 5 multi-wake scenarios on the real host, scored from its recorded tool calls, ledger and chat |
| `eval/results/` | Raw single-turn results |

## The three options

**Option 1: Flow as it ships.** `bin/claude-flow ndv-flow`. No threads, no chat. It is the `flow` arm of the eval, which is how we find out what coordinator mode adds.

**Option 2: coordinator mode, in a host that already has threads.**

```bash
bin/claude-flow --coordinator                                  # terminal: subagents stand in for threads, ledger in ./.ndv/
node bin/coordinator-prompt.mjs terminal | less                # the exact prompt it loads
```

For a claude.ai project, paste the block in `option-2-adapter/project-instructions.md` into the project instructions. The project's own coordinator prompt can't be replaced, so the block tells it to read Flow and the skill from the repo.

**Option 3: our own host.** Same text, but the host enforces in code what option 2 can only ask for in a prompt: file ownership and queueing, the quiet-thread timer, resume after a restart, the write guard, and the coordinator never seeing a worker's transcript.

```bash
cd experiments/flow-coordinator/option-3-sdk-host
pnpm install --ignore-workspace                     # its own lockfile, outside the repo's workspace
pnpm test                                           # fake model and fake `claude` binary, no tokens
```

It runs two ways.

*Terminal chat, the host owns the coordinator* (Agent SDK):

```bash
node src/cli.js --repo /path/to/project                   # chat in the terminal
node src/cli.js --repo /path/to/project --workers cli     # threads through `claude -p` instead of the SDK
node src/cli.js --repo /path/to/project --quiet           # without the progress lines
node src/cli.js --print-prompt                            # the coordinator's system prompt
```

In the terminal chat: plain text goes to the coordinator, `/t 3 <text>` writes into thread T3, `/d 1 <answer>` answers decision D1, `/ledger` prints the ledger. Dim progress lines show each tool the coordinator and threads call; `--quiet` turns them off.

*MCP server, any MCP client is the coordinator* (no SDK needed):

```bash
claude mcp add ndv-coordinator -- node /abs/path/to/option-3-sdk-host/src/mcp-server.js --repo .
# or run it by hand: node src/mcp-server.js --repo /path/to/project [--workers cli|sdk] [--worker-model m]
```

The client (Claude Code, Claude Desktop, any MCP client) is the coordinator and the person talks to it directly. The server sends Flow plus coordinator mode as its `instructions` on initialize (also as the `coordinator_prompt` tool), and exposes the six actions plus `next_event`, `answer_decision`, `person_says` and `ledger`. Events that would wake a hosted coordinator (a thread finished, went quiet, was closed; a decision answered) wait in a queue until the client calls `next_event`. Threads run through `claude -p` by default (`src/runners/cli.js`): one session per thread, resumed by ID, with the agent's own `tools:` list as the only tools, and the write guard wired in as a PreToolUse hook (`src/guard-hook.js`).

Either way, state lives in `<repo>/.ndv/coordinator/` and each thread works on branch `ndv/T<ID>` in its own worktree. Merging those branches back is yours to do.

## Measuring it

```bash
pnpm run eval:coordinator -- --dry                             # what would run
pnpm run eval:coordinator -- --runs 3 --out experiments/flow-coordinator/eval/results/<name>.json
node --test test/validate-coordinator.test.js                  # fixture integrity, no tokens (part of validate)

# Multi-wake: the real option-3 host, a real coordinator, scripted threads
cd experiments/flow-coordinator/option-3-sdk-host
node eval/scenarios.mjs --list
node eval/scenarios.mjs --models claude-sonnet-5 --runs 2 --out eval/results/<name>.json
```

Every arm gets the same action format and the same wake; the arms differ only in Flow and coordinator mode. The control is built the way `scripts/eval-behavior.mjs` builds its control. Scoring reuses `scripts/behavior-checks.mjs`. The rule: ship only if Flow plus coordinator mode beats the control (EARNS) and Flow alone (GAIN) on every model.

## Where it stands

Flow plus coordinator mode beats both the plain model and Flow alone on Haiku 4.5, Sonnet 5 and Opus 5, in both evals:
- **Single-turn (fixture v3):** by 8 to 17 checks out of 81.
- **Multi-wake scenarios on the real host:** by 3 to 11 checks out of 54.

Flow alone is no better than the plain model, and in a chat it leaks its own vocabulary. An attempt to tighten the text for Haiku measured no gain and was reverted, so the shipped text is the one measured. Details in [FINDINGS.md](FINDINGS.md).

## What's next

- **Option 3 on a real project with several threads at once.** Queueing, the quiet timer and restart are covered by fake-model tests and scripted scenarios only.
- **Option 2 inside a claude.ai project.** It can't be scored by this harness; it needs a hand run.
- **Promote option 3** if those hold up: the MCP server is the form that fits every host, so it is the candidate to ship.
