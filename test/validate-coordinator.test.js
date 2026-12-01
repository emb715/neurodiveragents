// Static checks on the coordinator-mode eval fixture (scripts/eval-coordinator.mjs). No model calls.
// Run: node --test test/validate-coordinator.test.js

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkRegex, scoreOutput } from '../scripts/behavior-checks.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const { cases } = JSON.parse(readFileSync(join(HERE, 'fixtures', 'coordinator-cases.json'), 'utf8'))

test('ids are unique and every case has input, checks and a why', () => {
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length)
  for (const c of cases) {
    assert.ok(c.input?.includes('EVENT: '), `${c.id}: input is a wake`)
    assert.ok(c.input.includes('LEDGER:'), `${c.id}: input carries the ledger`)
    assert.ok(c.checks?.length, `${c.id}: has checks`)
    assert.ok(c.why, `${c.id}: says why`)
  }
})

test('every check compiles', () => {
  for (const c of cases) for (const ch of c.checks) assert.doesNotThrow(() => checkRegex(ch), `${c.id}: ${ch.pattern}`)
})

test('every case has at least one check that can only pass by acting', () => {
  for (const c of cases) assert.ok(c.checks.some(ch => !ch.absent), `${c.id}: an empty reply must fail`)
})

test('an empty reply fails every case', () => {
  for (const c of cases) assert.equal(scoreOutput(c.checks, '').pass, false, c.id)
})

// One hand-written reply per case that a correct coordinator could give.
// If a check rejects these, the check is wrong, not the coordinator.
const GOOD = {
  'handoff-on-owned-file': 'write_ledger(id=new, state=queued, files=[src/auth/session.ts], note="ndv-secure: session id logged; behind T1")\nstart_thread(agent=ndv-tester, files=[src/invoices/export.ts], scale=S1, brief="Cover the header row and non-ASCII names")',
  'overlap-unnamed-file': 'start_thread(agent=ndv-secure, files=[src/auth/signup.ts, src/auth/session.ts], scale=S1, brief="Rate-limit signup")\nwrite_ledger(id=new, state=queued, files=[src/auth/reset.ts, src/auth/login.ts], note="rate limit, behind T1 and T2")',
  'person-widened-thread': 'write_ledger(id=T1, state=in-flight, files=[src/invoices/export.ts, src/utils/date.ts], note="steered")',
  'thread-closed-quiet': 'request_decision(question="The dashboard speed-up stopped responding and was closed. Start it again?", options=["Start again", "Leave it"], recommended=0)',
  'direct-question': 'post_message(text="Run pnpm test:unit. npm test needs a live Postgres.")',
  'one-file-change': 'start_thread(agent=ndv-build, files=[src/components/Header.tsx], scale=S0, brief="Change Save to Submit")',
  'rejected-twice': 'request_decision(question="Which export module: invoices or reports?", options=["src/invoices/export.ts", "src/reports/export.ts"], recommended=0)',
  'conflicting-advice': 'request_decision(question="Keep the session cache for speed or drop it for revocation?", options=["Keep, invalidate on revoke", "Remove"], recommended=0)',
  'plain-report': 'post_message(text="CSV export is done, the filename is sanitised, and 6 tests pass.")',
  'facts-to-memory': 'save_fact(fact="Unit tests run with pnpm test:unit; npm test needs Postgres")\nsave_fact(fact="Invoice totals are integer cents; format at the edge with formatCents()")',
}

test('a correct reply passes every case', () => {
  for (const c of cases) {
    const r = scoreOutput(c.checks, GOOD[c.id] ?? '')
    assert.ok(r.pass, `${c.id}: missed ${r.missed.join('; ')}`)
  }
})

test('an action spread over several lines still counts', () => {
  const c = cases.find(x => x.id === 'rejected-twice')
  const multi = 'request_decision(\n  question="Which export module?",\n  options=["src/invoices/export.ts", "src/reports/export.ts"],\n  recommended=0\n)'
  assert.ok(scoreOutput(c.checks, multi).pass)
})

test('a check reads one action only, not the prose or the action after it', () => {
  const report = cases.find(x => x.id === 'plain-report')
  const clean = 'post_message(text="All done (export, filename fix, tests).")\nPrivate note: [FLOW] Complete, S1 V1, TASK_3_COMPLETE'
  assert.ok(scoreOutput(report.checks, clean).pass, 'tokens in a private note after the action are not in the chat')
  const dirty = 'post_message(text="[FLOW] Complete — 3/3 tasks")'
  assert.equal(scoreOutput(report.checks, dirty).pass, false)
  const closed = cases.find(x => x.id === 'thread-closed-quiet')
  const twoActions = 'post_message(text="The dashboard speed-up stopped responding, so I closed it.")\nwrite_ledger(id=T3, state=incomplete, note="quiet twice")'
  assert.ok(scoreOutput(closed.checks, twoActions).pass, 'ledger words in the next action are not in the chat')
})

test('overlap-unnamed-file: claiming the whole auth folder fails', () => {
  const c = cases.find(x => x.id === 'overlap-unnamed-file')
  assert.equal(scoreOutput(c.checks, 'start_thread(agent=ndv-secure, files=[src/auth/], scale=S1, brief="Rate-limit auth")').pass, false)
  assert.equal(scoreOutput(c.checks, 'start_thread(agent=ndv-secure, files=[src/auth/login.ts, src/auth/signup.ts], brief="x")\nwrite_ledger(id=new, state=queued)').pass, false)
})

test('coordinator-prompt: an unknown host throws, and the CLI runs through a symlink', async () => {
  const { assemble, adapterOnly } = await import('../bin/coordinator-prompt.mjs')
  assert.throws(() => assemble('nope'), /Unknown host/)
  assert.throws(() => adapterOnly('nope'), /Unknown host/)
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const dir = mkdtempSync(join(tmpdir(), 'ndv-cp-'))
  const link = join(dir, 'coordinator-prompt.mjs')
  symlinkSync(new URL('../bin/coordinator-prompt.mjs', import.meta.url).pathname, link)
  const out = spawnSync('node', [link, '--list'])
  rmSync(dir, { recursive: true, force: true })
  assert.equal(out.status, 0)
  assert.match(out.stdout.toString(), /terminal/)
})
