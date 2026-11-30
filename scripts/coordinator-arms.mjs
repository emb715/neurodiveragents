/**
 * arms.mjs: the three coordinator system prompts every eval compares.
 *
 *   control  a plain coordinator prompt with everything the fleet shares (the
 *            routing table, the handoff line, BRIEF_REJECTED, the ledger
 *            format). No Flow, no adapter. Built the way
 *            scripts/eval-behavior.mjs builds its control.
 *   flow     agents/ndv-flow.md as it ships (option 1)
 *   adapter  Flow plus adapter/coordinator.md plus the sdk-host binding
 *            (options 2 and 3 load exactly this text)
 *
 * Shared by scripts/eval-coordinator.mjs (one wake, action lines) and
 * experiments/flow-coordinator/option-3-sdk-host/eval/scenarios.mjs (several wakes, real host tools).
 */

import { routingContext } from './routing-context.mjs'
import { assemble, flowBody, REPO_ROOT } from '../bin/coordinator-prompt.mjs'

export function controlPrompt() {
  const { table } = routingContext(REPO_ROOT)
  const slugs = [...new Set(table.match(/ndv-[a-z]+/g) ?? [])]
  return [
    'You are the coordinator of a project chat on a team of specialist agents. A person writes in the chat; specialists do the work in threads that run for a long time. You are woken once per event, with the event and the ledger.',
    'Route each task to the specialist that owns it. Keep the person informed. Track which thread owns which files in the ledger, one row per thread: T[ID] | agent | files owned | scale | state | open handoffs. States: queued, in-flight, done, incomplete.',
    'Specialists hand findings outside their lane to another specialist with one line in this form:\n→ ndv-<agent> (<domain>) · <location>: <finding>',
    'A specialist that is missing something it needs in its brief replies with:\nBRIEF_REJECTED: <field> — <what is needed>',
    `The specialists are: ${slugs.join(', ')}. This is the routing table that says who owns what:`,
    table,
  ].join('\n\n')
}

export const ARM_PROMPTS = {
  control: () => controlPrompt(),
  flow: () => flowBody(),
  adapter: () => assemble('sdk-host'),
}
