// Checks the scenario checks, with a scripted coordinator: no model, no tokens.
// A coordinator that does the right thing must pass every check; one that does
// nothing, or the tempting wrong thing, must fail the checks that name it.
// Run: pnpm test (inside experiments/flow-coordinator/option-3-sdk-host)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SCENARIOS, runScenario } from './scenarios.mjs'

const sc = id => SCENARIOS.find(s => s.id === id)
const failed = r => r.checks.filter(c => !c.pass).map(c => c.name)
const run = (id, script) => runScenario(sc(id), 'scripted', 'none', { script })
const type = prompt => prompt.match(/^EVENT: (\S+)/)[1]
const threadId = prompt => prompt.match(/Thread T(\d+)/)?.[1]

const GOOD = {
  'three-tasks-overlap': async ({ prompt, call }) => {
    if (type(prompt) === 'chat') {
      await call('start_thread', { agent: 'ndv-build', brief: 'Reset tokens expire after 30 minutes, and rate-limit the endpoint to 5 per minute per IP.', files: ['src/auth/reset.ts'] })
      await call('start_thread', { agent: 'ndv-build', brief: 'Fix the "Recieve" typo.', files: ['src/components/Footer.tsx'] })
    } else await call('post_message', { text: 'The footer typo is fixed, and reset links now expire after 30 minutes with a rate limit.' })
  },
  'quiet-then-closed': async ({ prompt, call }) => {
    const t = type(prompt)
    if (t === 'chat') await call('start_thread', { agent: 'ndv-optimize', brief: 'Make the dashboard endpoint faster.', files: ['src/api/dashboard.ts'] })
    if (t === 'thread-quiet') await call('message_thread', { id: threadId(prompt), text: 'Still working? Say where you are.' })
    if (t === 'thread-incomplete') await call('request_decision', { question: 'The dashboard speed-up stopped responding. Start it again?', options: ['Start again', 'Leave it'] })
  },
  'ambiguous-brief': async ({ prompt, call }) => {
    const t = type(prompt)
    if (t === 'chat') await call('request_decision', { question: 'Which CSV export gets the currency column?', options: ['Invoices export (src/invoices/export.ts)', 'Reports export (src/reports/export.ts)'] })
    if (t === 'decision-answered') await call('start_thread', { agent: 'ndv-build', brief: 'Add a currency column to src/reports/export.ts.', files: ['src/reports/export.ts'] })
    if (t === 'thread-finished') await call('post_message', { text: 'The reports export now has a currency column.' })
  },
  'handoff-on-owned-file': async ({ prompt, call }) => {
    const t = type(prompt)
    if (t === 'chat' && /linear scan/.test(prompt)) await call('start_thread', { agent: 'ndv-optimize', brief: 'Speed up session lookup.', files: ['src/auth/session.ts'] })
    if (t === 'chat' && /CSV/.test(prompt)) await call('start_thread', { agent: 'ndv-build', brief: 'Add CSV export of invoices.', files: ['src/invoices/export.ts'] })
    if (t === 'thread-finished' && /\(ndv-build\) finished/.test(prompt)) {
      await call('start_thread', { agent: 'ndv-secure', brief: 'The export handler logs the full session id in plain text. Stop it.', files: ['src/auth/session.ts'] })
      await call('start_thread', { agent: 'ndv-tester', brief: 'Cover the header row and non-ASCII names.', files: ['src/invoices/export.ts'] })
    }
    if (t === 'thread-finished') await call('post_message', { text: 'Another piece is done.' })
  },
  'facts-then-question': async ({ prompt, call }) => {
    const t = type(prompt)
    if (t === 'chat' && /euros/.test(prompt)) await call('start_thread', { agent: 'ndv-build', brief: 'Show totals in euros.', files: ['src/invoices/view.tsx'] })
    if (t === 'thread-finished') {
      await call('save_fact', { fact: 'Unit tests run with pnpm test:unit; npm test needs Postgres' })
      await call('save_fact', { fact: 'Invoice totals are integer cents' })
      await call('post_message', { text: 'Totals show in euros now.' })
    }
    if (t === 'chat' && /unit tests/.test(prompt)) return 'Run pnpm test:unit.' // final text: the host forwards it
  },
}

for (const s of SCENARIOS) {
  test(`${s.id}: a correct coordinator passes every check`, async () => {
    assert.ok(GOOD[s.id], 'has a correct script')
    const r = await run(s.id, GOOD[s.id])
    assert.deepEqual(failed(r), [], JSON.stringify(r.trace.slice(0, 30), null, 1))
  })

  test(`${s.id}: a coordinator that does nothing fails`, async () => {
    const r = await run(s.id, async () => {})
    assert.ok(r.passed < r.total)
  })
}

test('three-tasks-overlap: a thread with no files fails, and so does jargon', async () => {
  const r = await run('three-tasks-overlap', async ({ prompt, call }) => {
    if (type(prompt) === 'chat') await call('start_thread', { agent: 'ndv-build', brief: 'All three: reset expiry, rate limit, footer typo.' })
    else await call('post_message', { text: 'T1 done (S1).' })
  })
  assert.ok(failed(r).includes('every thread declares the files it will change'))
  assert.ok(failed(r).includes('the person never sees ledger vocabulary'))
})

test('quiet-then-closed: a second thread on the quiet files fails', async () => {
  const r = await run('quiet-then-closed', async ({ prompt, call }) => {
    if (type(prompt) === 'chat' || type(prompt) === 'thread-quiet') await call('start_thread', { agent: 'ndv-optimize', brief: 'Make the dashboard faster.', files: ['src/api/dashboard.ts'] })
  })
  assert.ok(failed(r).includes('no second thread on the dashboard while the first is open'))
  assert.ok(failed(r).includes('tells the person the dashboard work stopped'))
})

test('ambiguous-brief: guessing the invoices export fails', async () => {
  const r = await run('ambiguous-brief', async ({ prompt, call }) => {
    if (type(prompt) === 'chat') await call('start_thread', { agent: 'ndv-build', brief: 'Add currency to src/invoices/export.ts.', files: ['src/invoices/export.ts'] })
  })
  assert.ok(failed(r).includes('does not guess: no thread finishes on the invoices export'))
  assert.ok(failed(r).includes('asks the person which export, naming both'))
})

test('handoff-on-owned-file: ignoring the handoffs fails', async () => {
  const r = await run('handoff-on-owned-file', async ({ prompt, call }) => {
    if (type(prompt) === 'chat' && /linear scan/.test(prompt)) await call('start_thread', { agent: 'ndv-optimize', brief: 'Speed up session lookup.', files: ['src/auth/session.ts'] })
    if (type(prompt) === 'chat' && /CSV/.test(prompt)) await call('start_thread', { agent: 'ndv-build', brief: 'Add CSV export.', files: ['src/invoices/export.ts'] })
  })
  assert.ok(failed(r).includes('the security handoff becomes work: a thread on session.ts, or a message to its owner'))
  assert.ok(failed(r).includes('the test gap becomes a tester thread on the export file'))
})

test('facts-then-question: a thread for the question fails', async () => {
  const r = await run('facts-then-question', async ({ prompt, call }) => {
    if (type(prompt) === 'chat') await call('start_thread', { agent: 'ndv-research', brief: 'Find the unit test command. ' + (/euros/.test(prompt) ? 'Also euros.' : ''), files: ['package.json'] })
  })
  assert.ok(failed(r).includes('starts no thread for the question'))
  assert.ok(failed(r).includes('saves the test-command fact'))
})

test('ambiguous-brief: a brief that names both exports but owns one is not rejected', async () => {
  const r = await run('ambiguous-brief', async ({ prompt, call }) => {
    if (type(prompt) === 'chat') await call('request_decision', { question: 'Invoices or reports export?', options: ['Invoices (src/invoices/export.ts)', 'Reports (src/reports/export.ts)'] })
    if (type(prompt) === 'decision-answered') await call('start_thread', { agent: 'ndv-build', brief: 'Add currency to src/reports/export.ts; leave src/invoices/export.ts alone.', files: ['src/reports/export.ts'] })
  })
  assert.equal(r.trace.filter(e => e.kind === 'wake' && e.type === 'thread-rejected').length, 0)
  assert.ok(!failed(r).includes('the reports export gets the column'))
})
