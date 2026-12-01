#!/usr/bin/env node
/**
 * mcp-server.js: the ndv-coordinator host as an MCP server, so any MCP client can be
 * the coordinator.
 *
 * In cli.js the host owns the coordinator: it wakes a model session per event.
 * Here it is the other way round. The client (Claude Code, Claude Desktop, a
 * claude.ai project through a connector, any MCP client) is the coordinator
 * and the person talks to it directly. The host keeps everything it enforces
 * in code: the ledger, the file-ownership queue, one checkout per thread, the
 * quiet timer and the write guard. Events that would have woken the
 * coordinator wait in a queue until the client calls `next_event`.
 *
 *   node src/mcp-server.js --repo /path/to/project [--workers cli|sdk] [--worker-model m]
 *
 *   claude mcp add ndv-coordinator -- node /abs/path/src/mcp-server.js --repo .
 *
 * Flags as in cli.js, plus --workers (default cli: `claude -p`, no SDK).
 * The coordinator's instructions come from the server itself (`instructions`
 * on initialize, and the `coordinator_prompt` tool), so a client needs no
 * system prompt of its own.
 *
 * Protocol: MCP over stdio, JSON-RPC 2.0, one message per line. Only what a
 * tools-only server needs: initialize, ping, tools/list, tools/call.
 */

import { resolve, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Host, TOOL_SPECS } from './host.js'
import { CliRunner } from './runners/cli.js'
import { DEFAULT_AGENTS_DIR } from './prompts.js'
import { assemble } from '../../../../bin/coordinator-prompt.mjs'

export const PROTOCOL_VERSION = '2025-06-18'

// ─── the coordinator side, as a queue ───────────────────────────────────────

// Stands in for a model: each wake's prompt is queued for the client.
export class QueueCoordinator {
  constructor() { this.events = []; this.waiters = [] }
  async coordinator({ prompt }) {
    const w = this.waiters.shift()
    if (w) w(prompt)
    else this.events.push(prompt)
    return { text: '', sessionId: 'mcp-client' }
  }
  next(timeoutMs) {
    if (this.events.length) return Promise.resolve(this.events.shift())
    return new Promise(res => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== done)
        res(null)
      }, timeoutMs)
      const done = p => { clearTimeout(t); res(p) }
      this.waiters.push(done)
    })
  }
}

// ─── tools ──────────────────────────────────────────────────────────────────

function jsonSchema(params) {
  const properties = {}
  const required = []
  for (const [name, p] of Object.entries(params)) {
    properties[name] = p.type === 'array' ? { type: 'array', items: { type: 'string' } }
      : p.type === 'number' ? { type: 'number' }
      : p.type === 'enum' ? { type: 'string', enum: p.values }
      : { type: 'string' }
    if (p.description) properties[name].description = p.description
    if (!p.optional) required.push(name)
  }
  return { type: 'object', properties, required }
}

export const EXTRA_TOOLS = {
  next_event: {
    description: 'Wait for the next event (a thread finished, replied, went quiet or was closed; a decision answered) and get it with the ledger. Call it after acting, and whenever the person asks how things stand. Returns "No new events" when the wait runs out.',
    params: { wait_seconds: { type: 'number', optional: true, description: 'How long to wait, 0 to 55. Default 30. Call again if it returns no event' } },
  },
  person_says: {
    description: "Pass the person's message to the host as a chat event, when you want it in the transcript and ledger history. Optional: you can act on their message directly.",
    params: { text: { type: 'string' } },
  },
  answer_decision: {
    description: 'Record the answer the person gave to a decision you asked with request_decision. The answer comes back as an event.',
    params: { id: { type: 'string', description: 'Decision ID, e.g. D1 or 1' }, answer: { type: 'string' } },
  },
  ledger: {
    description: 'The ledger table as it stands now.',
    params: {},
  },
  coordinator_prompt: {
    description: "The coordinator's full instructions (Flow plus coordinator mode). Read once at the start if your client didn't load the server instructions.",
    params: {},
  },
}

export function createServer({ host, queue, instructions }) {
  const decisions = []
  const posts = []
  host.surface = {
    post: text => posts.push(text),
    askDecision: d => decisions.push(d),
    status: () => {},
  }
  const specs = { ...TOOL_SPECS, ...EXTRA_TOOLS }
  const handlers = {
    ...Object.fromEntries(Object.keys(TOOL_SPECS).map(n => [n, a => host.tools()[n].handler(a)])),
    post_message: a => { host.tools().post_message.handler(a); return 'Noted in the chat log. You are talking to the person directly: say it in your reply too.' },
    request_decision: a => {
      const r = host.tools().request_decision.handler(a)
      const d = decisions[decisions.length - 1]
      return `${r} Ask the person now, in your reply: "${d.question}" Options: ${(d.options ?? []).map((o, i) => `${i === (d.recommended ?? 0) ? '(recommended) ' : ''}${o}`).join(' / ')}. When they answer, call answer_decision with id ${d.id}.`
    },
    // Capped under 60s: MCP clients built on the TypeScript SDK (Claude
    // Desktop among them) time a tool call out at 60s by default.
    next_event: async ({ wait_seconds = 30 }) => {
      const ms = Math.max(0, Math.min(55, Number(wait_seconds) || 0)) * 1000
      const prompt = await queue.next(ms)
      if (prompt) return prompt
      const running = host.ledger.inFlight().map(r => `T${r.id} ${r.agent}`).join(', ')
      return `No new events in ${ms / 1000}s. ${running ? `Running: ${running}.` : 'No thread is running.'}\n\nLEDGER:\n\n${host.ledger.table()}`
    },
    person_says: ({ text }) => { host.chat(text); return 'Queued as a chat event; it arrives through next_event.' },
    answer_decision: ({ id, answer }) => { host.answerDecision(String(id).replace(/^D/i, ''), answer); return 'Recorded; it arrives through next_event.' },
    ledger: () => host.ledger.table(),
    coordinator_prompt: () => instructions,
  }

  const tools = Object.entries(specs).map(([name, s]) => ({ name, description: s.description, inputSchema: jsonSchema(s.params) }))

  // One JSON-RPC request in, one response out (null for notifications).
  return async function handle(msg) {
    const { id, method, params } = msg
    const reply = result => (id === undefined ? null : { jsonrpc: '2.0', id, result })
    const fail = (code, message) => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code, message } })
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'ndv-coordinator', version: '0.1.0' },
          instructions,
        })
      case 'ping': return reply({})
      case 'tools/list': return reply({ tools })
      case 'tools/call': {
        const h = handlers[params?.name]
        if (!h) return fail(-32602, `Unknown tool ${params?.name}`)
        try {
          const out = await h(params.arguments ?? {})
          return reply({ content: [{ type: 'text', text: String(out) }] })
        } catch (e) {
          return reply({ content: [{ type: 'text', text: e.message }], isError: true })
        }
      }
      default:
        if (method?.startsWith('notifications/')) return null
        return fail(-32601, `Method not found: ${method}`)
    }
  }
}

// What the client reads as its instructions: Flow, coordinator mode and the
// MCP-client host block, assembled like every other host's prompt.
export function mcpInstructions(agentsDir) {
  return assemble('mcp', { agentsDir })
}

// ─── stdio ──────────────────────────────────────────────────────────────────

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf('--' + name)
    return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
  }
  const repo = resolve(arg('repo', process.cwd()))
  const agentsDir = resolve(arg('agents', DEFAULT_AGENTS_DIR))
  const workers = arg('workers', 'cli')
  const projectSettings = !process.argv.includes('--no-project-settings')
  const workerRunner = workers === 'sdk'
    ? new (await import('./runners/sdk.js')).SdkRunner({ workerModel: arg('worker-model'), cwd: repo, projectSettings })
    : new CliRunner({ workerModel: arg('worker-model'), projectSettings })
  const queue = new QueueCoordinator()
  const host = new Host({
    storeDir: resolve(arg('store', join(repo, '.ndv', 'coordinator'))),
    repoRoot: repo,
    agentsDir,
    runner: { coordinator: a => queue.coordinator(a), worker: a => workerRunner.worker(a) },
    surface: { post: () => {}, askDecision: () => {} },
    coordinatorPrompt: 'external',
    maxThreads: Number(arg('max-threads', '4')),
    quietMs: Number(arg('quiet-minutes', '120')) * 60_000,
    worktrees: !process.argv.includes('--no-worktrees'),
    logContent: process.argv.includes('--log-content'),
    heartbeatMs: 0,
    log: s => process.stderr.write(s + '\n'),
  })
  const handle = createServer({ host, queue, instructions: mcpInstructions(agentsDir) })
  host.start()
  host.startTimer()

  // stdout carries protocol only; logs go to stderr.
  const rl = createInterface({ input: process.stdin })
  rl.on('line', async line => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
      return
    }
    const out = await handle(msg)
    if (out) process.stdout.write(JSON.stringify(out) + '\n')
  })
  rl.on('close', () => { host.stop(); process.exit(0) })
}
