# Experiment: Flow as a project coordinator

Can ndv-flow coordinate a project chat with long-running threads, tools and a person who comes and goes, instead of one blocking terminal session? This folder built every option side by side and measured them against a plain model. Coordinator mode earned its place on every model, so it has been promoted out of the experiment: the text now ships as `skills/ndv-coordinator`, and `agents/ndv-flow.md` is still untouched.

Results: [FINDINGS.md](FINDINGS.md).

## What's where

Shipped (checked by `pnpm validate`):

| Path | What it is |
|---|---|
| `skills/ndv-coordinator/SKILL.md` | Coordinator mode, loaded after Flow. Maps Flow's Task calls, sentinels, register and reports onto threads, wakes, a saved ledger and a chat. Six host-neutral actions, then one `## Host:` block per host naming the real tool for each: terminal, claude.ai project, the ndv-coordinator host, an MCP client |
| `bin/coordinator-prompt.mjs` | Builds the prompt: Flow's body (read live) + coordinator mode + one host block. Every host and both evals load prompts through it. `node bin/coordinator-prompt.mjs --list` |
| `bin/claude-flow --coordinator` | Coordinator mode in a terminal |
| `scripts/eval-coordinator.mjs`, `scripts/coordinator-arms.mjs` | The single-turn eval and the three arms both evals use |
| `test/fixtures/coordinator-cases.json`, `test/validate-coordinator.test.js` | 10 single-turn cases and their integrity test |

Still experimental (here):

| Path | What it is |
|---|---|
| `claude-ai-project.md` | Coordinator mode in a claude.ai project: the block to paste into project instructions |
| `host/` | The ndv-coordinator host. Event loop, saved ledger, file-ownership queue, one worker session per thread in its own git worktree. Runs with a terminal chat, or as an MCP server so any MCP client is the coordinator |
| `host/eval/` | 5 multi-wake scenarios on the real host, scored from its recorded tool calls, ledger and chat |
| `eval/results/` | Raw single-turn results |

## Running it

**In a terminal, threads as subagents.** Shipped:

```bash
bin/claude-flow --coordinator                                  # ledger in ./.ndv/
node bin/coordinator-prompt.mjs terminal | less                # the exact prompt it loads
```

**In a claude.ai project.** Paste the block in `claude-ai-project.md` into the project instructions. The project's own coordinator prompt can't be replaced, so the block tells it to read Flow and the skill from the repo.

**With the ndv-coordinator host (`host/`).** Same text, but the host enforces in code what a prompt can only ask for: file ownership and queueing, the quiet-thread timer, resume after a restart, the write guard, and the coordinator never seeing a worker's transcript. Each thread is a real session in its own git worktree, on branch `ndv/T<ID>`; merging those branches back is yours to do. State lives in `<repo>/.ndv/coordinator/`.

```bash
cd experiments/flow-coordinator/host
pnpm install --ignore-workspace                     # its own lockfile, outside the repo's workspace
pnpm test                                           # fake model and fake `claude` binary, no tokens
```

The host runs two ways:

- **As an MCP server: your MCP client is the coordinator.** This is the main way. See the next section.
- **With its own terminal chat, where the host runs the coordinator** (Agent SDK):

  ```bash
  node src/cli.js --repo /path/to/project                   # chat in the terminal
  node src/cli.js --repo /path/to/project --workers cli     # threads through `claude -p` instead of the SDK
  node src/cli.js --print-prompt                            # the coordinator's system prompt
  ```

  Plain text goes to the coordinator, `/t 3 <text>` writes into thread T3, `/d 1 <answer>` answers decision D1, and `/ledger` prints the ledger. `--quiet` hides the progress lines.

## The MCP server

`host/src/mcp-server.js` turns the host into an MCP server. The client you already use (Claude Code, Claude Desktop, any MCP client) becomes the coordinator, and you talk to it as usual. The server does the rest:

- **On connect**, it hands the client Flow plus coordinator mode as its instructions. They are also available as the `coordinator_prompt` tool, for clients that drop server instructions.
- **Tools.** The six actions are `start_thread`, `message_thread`, `post_message`, `request_decision`, `write_ledger` and `save_fact`. Four more support them: `next_event` waits for something to happen, `answer_decision` records your answer to a decision, `ledger` shows the table, and `person_says` logs a chat message.
- **Threads.** `start_thread` checks file ownership first: a thread whose files another thread holds is queued behind it. Otherwise the server starts a real `claude -p` session for the agent, in its own worktree, with only that agent's `tools:` list. A hook refuses any write outside the worktree.
- **Events.** When a thread finishes, replies, goes quiet or is closed, the event waits in a queue. The client collects it with `next_event`, along with the ledger. MCP has no way to wake the client, so the client asks. Each call waits up to 55 seconds, under the 60-second tool timeout most clients use.

Add it to Claude Code:

```bash
claude mcp add ndv-coordinator -- node /abs/path/to/host/src/mcp-server.js --repo /abs/path/to/project
```

Add it to **Claude Desktop** in `claude_desktop_config.json` (Settings → Developer → Edit Config). Restart Desktop afterwards.

```json
{
  "mcpServers": {
    "ndv-coordinator": {
      "command": "/abs/path/to/node",
      "args": ["/abs/path/to/host/src/mcp-server.js", "--repo", "/abs/path/to/project"],
      "env": { "NDV_CLAUDE_BIN": "/abs/path/to/claude" }
    }
  }
}
```

- **Use absolute paths everywhere.** Desktop starts servers without your shell's `PATH`, so it can find neither `node` nor `claude` by name. Use `which node` and `which claude` to get them.
- **Install first.** Run `pnpm install --ignore-workspace` in `host/` once.
- **Threads need the `claude` CLI** on the same machine, signed in. Desktop is only the coordinator; each thread is a `claude -p` session.
- **To try it:** start a new chat and ask for something that needs two specialists, such as "add rate limiting to the login endpoint and review it for security". You should see `start_thread` calls, then `next_event` calls while the threads run, then a plain-language report. Check `/abs/path/to/project/.ndv/coordinator/` for the ledger, and `git worktree list` for the threads' checkouts.
- **Logs** are in `~/Library/Logs/Claude/mcp-server-ndv-coordinator.log` (macOS) or `%APPDATA%\Claude\logs\` (Windows).

Run by hand: `node src/mcp-server.js --repo /path [--workers cli|sdk] [--worker-model m] [--no-worktrees] [--log-content] [--no-project-settings]`. Threads read the coordinated repo's `CLAUDE.md` and `.claude/settings.json`, as `claude` does there; `--no-project-settings` turns that off for a repo you don't trust. Thread and chat logs keep sizes and outcomes only, unless `--log-content` is set; the store ignores itself in git.

## Measuring it

```bash
pnpm run eval:coordinator -- --dry                             # what would run
pnpm run eval:coordinator -- --runs 3 --out experiments/flow-coordinator/eval/results/<name>.json
node --test test/validate-coordinator.test.js                  # fixture integrity, no tokens (part of validate)

# Multi-wake: the real host, a real coordinator, scripted threads
cd experiments/flow-coordinator/host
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

- **The host on a real project with several threads at once.** Queueing, the quiet timer and restart are covered by fake-model tests and scripted scenarios only.
- **Coordinator mode inside a claude.ai project.** It can't be scored by this harness; it needs a hand run.
- **Claude Desktop as the coordinator.** Configured as above; not yet run.
- **Promote the host** if those hold up: the MCP server fits every MCP client, so it is the candidate to ship.
