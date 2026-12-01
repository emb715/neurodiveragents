/**
 * runners/cli.js: thread workers through the `claude -p` command line, no SDK.
 *
 * Same contract as SdkRunner.worker: one session per thread, in the thread's
 * own checkout, resumed by session ID, with the agent's `tools:` list as the
 * only tools. The write guard (guard.js) runs as a PreToolUse hook, so a file
 * write outside the checkout is blocked the same way the SDK's canUseTool
 * blocks it.
 *
 * The coordinator side has no CLI runner: the MCP server (mcp-server.js) is
 * the host-agnostic way to run the coordinator, with any MCP client as it.
 */

import { spawn } from 'node:child_process'
import { join, dirname, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toolCalls } from '../progress.js'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'guard-hook.js')

export function workerArgs({ systemPrompt, cwd, tools, sessionId, model, maxTurns, projectSettings = true }) {
  const list = tools.join(',')
  const settings = {
    hooks: {
      PreToolUse: [{
        matcher: 'Write|Edit|MultiEdit|NotebookEdit',
        hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(HOOK)} ${JSON.stringify(cwd)}` }],
      }],
    },
  }
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--system-prompt', systemPrompt,
    '--tools', list,
    '--allowedTools', list, // nothing outside the list exists; the hook guards writes
    // The repo's CLAUDE.md and .claude/settings.json, as in a normal session
    // there. --no-project-settings drops them for a repo you don't trust.
    '--setting-sources', projectSettings ? 'project' : '',
    '--settings', JSON.stringify(settings),
    '--strict-mcp-config',
    ...(sessionId ? ['--resume', sessionId] : []),
    ...(model ? ['--model', model] : []),
    ...(maxTurns ? ['--max-turns', String(maxTurns)] : []),
  ]
}

// Reads stream-json lines: session id from any line, tool calls from
// assistant messages, the final text from the result line.
export function parseStream(onLine) {
  let buf = ''
  return chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try { onLine(JSON.parse(line)) } catch { /* a non-JSON line, e.g. a warning */ }
    }
  }
}

// Found in the first MCP smoke run: started from inside a Claude Code session,
// the child inherited CLAUDE_CODE_SESSION_ID and reported the parent's session
// as its own, so every thread would have resumed the same session.
//
// Claude Desktop starts MCP servers without the shell's PATH, so `claude`
// (a node script) couldn't find node. The node running this server goes first.
export function childEnv(env = process.env) {
  const { CLAUDE_CODE_SESSION_ID, ...rest } = env
  rest.PATH = [dirname(process.execPath), rest.PATH].filter(Boolean).join(delimiter)
  return rest
}

export class CliRunner {
  constructor({ workerModel, maxTurns, projectSettings = true, bin = process.env.NDV_CLAUDE_BIN || 'claude' } = {}) {
    Object.assign(this, { workerModel, maxTurns, projectSettings, bin })
  }

  async coordinator() {
    throw new Error('CliRunner runs threads only. Run the coordinator through SdkRunner, or serve the host over MCP (src/mcp-server.js).')
  }

  worker({ systemPrompt, prompt, cwd, tools, sessionId, signal, onActivity, onProgress }) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, workerArgs({ systemPrompt, cwd, tools, sessionId, model: this.workerModel, maxTurns: this.maxTurns, projectSettings: this.projectSettings }), {
        cwd, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(),
      })
      let sid = sessionId
      let result = null
      let err = ''
      const read = parseStream(m => {
        if (m.session_id) sid = m.session_id
        onActivity?.(sid)
        for (const call of toolCalls(m)) onProgress?.(call.name, call.input)
        if (m.type === 'result') result = m
      })
      child.stdout.on('data', d => read(d.toString()))
      child.stderr.on('data', d => { err += d })
      const abort = () => child.kill('SIGTERM')
      signal?.addEventListener('abort', abort, { once: true })
      child.on('error', reject)
      child.on('close', code => {
        signal?.removeEventListener('abort', abort)
        if (signal?.aborted) return reject(new Error('aborted'))
        if (!result) return reject(new Error(`claude exited ${code} with no result${err ? `: ${err.trim().slice(0, 300)}` : ''}`))
        if (result.subtype !== 'success' || result.is_error) return reject(new Error(`session ended: ${result.subtype}`))
        resolve({ text: result.result ?? '', sessionId: sid })
      })
      child.stdin.end(prompt)
    })
  }
}
