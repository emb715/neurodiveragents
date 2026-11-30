#!/usr/bin/env node
/**
 * guard-hook.js: the write guard as a Claude Code PreToolUse hook.
 *
 *   node guard-hook.js <thread checkout dir>     (tool call JSON on stdin)
 *
 * Used by runners/cli.js, where there is no canUseTool callback. Exit 2 with a
 * reason on stderr blocks the call and tells the model why; exit 0 allows it.
 */

import { inside } from './guard.js'

const FILE_KEYS = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' }

export function check(event, cwd) {
  const key = FILE_KEYS[event?.tool_name]
  const path = key && event.tool_input?.[key]
  if (path && !inside(cwd, path)) return `Write outside this thread's checkout refused: ${path}. Use a path relative to ${cwd}.`
  return null
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const cwd = process.argv[2]
  let input = ''
  process.stdin.on('data', d => { input += d })
  process.stdin.on('end', () => {
    let event = null
    try { event = JSON.parse(input) } catch { /* not a tool call: allow */ }
    const reason = cwd ? check(event, cwd) : null
    if (reason) {
      process.stderr.write(reason + '\n')
      process.exit(2)
    }
    process.exit(0)
  })
}
