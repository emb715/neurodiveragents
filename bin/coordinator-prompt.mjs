#!/usr/bin/env node
/**
 * coordinator-prompt.mjs: build the coordinator system prompt for one host.
 *
 *   Flow's body (agents/ndv-flow.md, frontmatter stripped, read live and never edited)
 * + coordinator mode (skills/ndv-coordinator/SKILL.md, up to "# Host bindings")
 * + the one host block for this host (the "## Host:" sections after it)
 *
 * Everything that runs Flow as a coordinator loads the prompt through this
 * file, so they can't drift: `claude-flow --coordinator` (through --print),
 * the ndv-coordinator host in experiments/flow-coordinator/host, and the evals.
 *
 *   node bin/coordinator-prompt.mjs terminal     # print the prompt for a host
 *   node bin/coordinator-prompt.mjs --list       # list the hosts the skill binds
 */

import { readFileSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const SKILL_FILE = join(REPO_ROOT, 'skills', 'ndv-coordinator', 'SKILL.md')

// Same rule as bin/claude-flow: drop only the first frontmatter block.
export function stripFrontmatter(text) {
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').trim()
}

export function flowBody(agentsDir = join(REPO_ROOT, 'agents')) {
  return stripFrontmatter(readFileSync(join(agentsDir, 'ndv-flow.md'), 'utf8'))
}

function skillParts() {
  const body = stripFrontmatter(readFileSync(SKILL_FILE, 'utf8'))
  const at = body.search(/^# Host bindings$/m)
  if (at === -1) throw new Error(`${SKILL_FILE} has no "# Host bindings" section`)
  return { core: body.slice(0, at).trim(), bindings: body.slice(at) }
}

// Coordinator mode without any host block.
export function adapterBody() {
  return skillParts().core
}

// Host blocks are "## Host: <label> (...)" headings.
export function hostBlocks() {
  const parts = skillParts().bindings.split(/^(?=## Host: )/m).slice(1)
  return Object.fromEntries(parts.map(p => {
    const label = p.split('\n')[0].replace('## Host: ', '').split(' (')[0].trim()
    return [hostId(label), p.trim()]
  }))
}

function hostId(label) {
  if (label.startsWith('terminal')) return 'terminal'
  if (label.startsWith('claude.ai')) return 'claude-ai'
  if (label.startsWith('ndv-coordinator')) return 'sdk-host'
  if (label.startsWith('MCP client')) return 'mcp'
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-')
}

export function assemble(host, { agentsDir } = {}) {
  const blocks = hostBlocks()
  if (!blocks[host]) throw new Error(`Unknown host "${host}". Known: ${Object.keys(blocks).join(', ')}`)
  return [flowBody(agentsDir), adapterBody(), blocks[host]].join('\n\n')
}

// Coordinator mode with its host block, for a host that already carries Flow.
export function adapterOnly(host) {
  const blocks = hostBlocks()
  if (!blocks[host]) throw new Error(`Unknown host "${host}". Known: ${Object.keys(blocks).join(', ')}`)
  return [adapterBody(), blocks[host]].join('\n\n')
}

// Compared by real path: through a symlink (macOS /tmp, an npm bin link) the
// two spellings differ, and a plain compare would skip the CLI and print nothing.
function isMain() {
  if (!process.argv[1]) return false
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

if (isMain()) {
  const host = process.argv[2]
  if (!host || host === '--list') {
    console.log(Object.keys(hostBlocks()).join('\n'))
    process.exit(host ? 0 : 1)
  }
  process.stdout.write(assemble(host) + '\n')
}
