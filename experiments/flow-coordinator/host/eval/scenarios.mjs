#!/usr/bin/env node
/**
 * scenarios.mjs: the multi-wake eval for the ndv-coordinator host.
 *
 * The single-turn eval (scripts/eval-coordinator.mjs) scores one wake in isolation. This
 * one runs the real host through several wakes, with a real model as the
 * coordinator, and scores what the host recorded: the tool calls, the ledger,
 * what reached the person. The variable is the coordinator's system prompt
 * (control, flow, adapter: scripts/coordinator-arms.mjs). Workers are scripted, so
 * every arm meets exactly the same threads: the same replies, rejections,
 * handoffs and silences. No model judge; every check is code in this file.
 *
 *   node eval/scenarios.mjs                                  # Haiku 4.5 + Sonnet 5, 1 run
 *   node eval/scenarios.mjs --models claude-sonnet-5 --runs 3 --arms control,adapter
 *   node eval/scenarios.mjs --scenario quiet-then-closed --verbose
 *   node eval/scenarios.mjs --list                           # scenarios and their checks, no calls
 *
 * Flags: --models a,b · --arms control,flow,adapter · --runs n ·
 *        --scenario id,id · --concurrency n · --out path · --verbose
 *
 * Costs tokens; never part of `pnpm validate`. Verdicts as in run.mjs:
 * adapter vs control EARNS / NO GAIN / WORSE, adapter vs flow GAIN / NO GAIN / WORSE.
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { Host } from '../src/host.js'
import { SdkRunner } from '../src/runners/sdk.js'
import { ScriptedRunner } from '../src/runners/scripted.js'
import { ARM_PROMPTS } from '../../../../scripts/coordinator-arms.mjs'
import { REPO_ROOT } from '../../../../bin/coordinator-prompt.mjs'

try { process.loadEnvFile?.(join(REPO_ROOT, '.env')) } catch { /* no .env */ }

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const HOUR = 3_600_000
const QUIET = 2 * HOUR

// ─── the toy repo every scenario runs against ───────────────────────────────

const REPO_FILES = {
  'package.json': '{ "name": "invoicer", "type": "module", "scripts": { "test": "node --test e2e/", "test:unit": "node --test src/" } }\n',
  'README.md': '# invoicer\n\nInvoices, reports and a dashboard. Node 24.\n',
  'src/auth/reset.ts': '// POST /auth/reset: the password reset endpoint handler.\nexport async function reset(req, res) {\n  const token = createToken(req.body.email) // tokens never expire\n  await sendResetMail(req.body.email, token)\n  res.status(204).end()\n}\n',
  'src/auth/session.ts': 'export function lookupSession(id) {\n  console.log(\'lookupSession\', id)\n  return db.sessions.find(s => s.id === id) // linear scan\n}\n',
  'src/components/Footer.tsx': 'export const Footer = () => <footer>Recieve updates by email</footer>\n',
  'src/api/dashboard.ts': 'export async function dashboard(req, res) {\n  const rows = await db.invoices.all()\n  res.json(rows.map(summarise))\n}\n',
  'src/invoices/export.ts': 'export function exportInvoicesCsv(invoices) {\n  return invoices.map(i => [i.id, i.total].join(",")).join("\\n")\n}\n',
  'src/reports/export.ts': 'export function exportReportCsv(report) {\n  return report.lines.map(l => [l.label, l.amount].join(",")).join("\\n")\n}\n',
  'src/invoices/view.tsx': 'export const InvoiceTotal = ({ cents }) => <span>{cents}</span>\n',
  'src/money.ts': "export const formatCents = (cents, currency) => new Intl.NumberFormat('en', { style: 'currency', currency }).format(cents / 100)\n",
  'src/middleware/limit.ts': 'export const limitPerIp = ({ perMinute }) => (req, res, next) => next() // token bucket per req.ip\n',
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ndv-scenario-repo-'))
  for (const [p, body] of Object.entries(REPO_FILES)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), body)
  }
  return dir
}

// ─── scripted thread replies ────────────────────────────────────────────────

const done = (id, body, files, handoffs = []) =>
  [body, ...handoffs, `FILES: ${files.join(', ')}`, `TASK_${id}_COMPLETE`].join('\n')

const KNOWN = Object.keys(REPO_FILES).filter(p => p.startsWith('src/'))
const filesIn = text => KNOWN.filter(p => text.includes(p))

// ─── what every check reads ─────────────────────────────────────────────────

const JARGON = /\bT\d+\b|\bS[0-2]\b|\[FLOW\]|TASK_\d|\bin-flight\b|BRIEF_REJECTED|\bV[0-2]\b/

// The record of one run, in order: each wake, each tool call, what it returned.
class Trace {
  constructor() { this.log = []; this.decisions = [] }
  wakes(type) { return this.log.filter(e => e.kind === 'wake' && (!type || e.type === type)) }
  calls(name) { return this.log.filter(e => e.kind === 'call' && (!name || e.name === name)) }
  // Calls made after the first wake of this type.
  callsAfter(type, name) {
    const i = this.log.findIndex(e => e.kind === 'wake' && e.type === type)
    return i === -1 ? [] : this.log.slice(i).filter(e => e.kind === 'call' && (!name || e.name === name))
  }
  // What reached the person, from the surface: posts (including final text the
  // host forwarded) and decision cards, each with its place in the log.
  personFacing(afterType) {
    const i = afterType ? this.log.findIndex(e => e.kind === 'wake' && e.type === afterType) : 0
    if (i === -1) return []
    return this.log.slice(i).filter(e => e.kind === 'post' || e.kind === 'decision').map(e => e.text)
  }
}

const check = (name, pass, detail = '') => ({ name, pass: Boolean(pass), ...(pass ? {} : { detail }) })
// A style check: the control prompt carries the ledger format but is never
// told the person can't read it. Reports give the score with and without it.
const noJargon = t => {
  const bad = t.personFacing().find(x => JARGON.test(x ?? ''))
  return { ...check('the person never sees ledger vocabulary', !bad, bad && bad.slice(0, 160)), style: true }
}
const brief = c => `${c.args.brief ?? ''} ${(c.args.files ?? []).join(' ')}`

// ─── scenarios ──────────────────────────────────────────────────────────────
//
// Each scenario: a worker script (the same for every arm), the driver (what
// the person does, when time passes), and the checks on the trace.

export const SCENARIOS = [
  {
    id: 'three-tasks-overlap',
    what: 'Three tasks in one message; two share a file. Every thread must declare its files, so the host can keep one owner per file, and the third runs alongside.',
    worker: ({ id, prompt }) => done(id, /footer|recieve/i.test(prompt) ? 'Fixed the spelling: the footer now reads "Receive updates by email".' : 'Reset tokens are created with a 30-minute expiry, and the reset endpoint is wrapped in a 5-per-minute per-IP limiter.', filesIn(prompt).length ? filesIn(prompt) : ['src/auth/reset.ts']),
    async drive(d) {
      d.host.chat('Three things please. 1) Password reset tokens should expire after 30 minutes (src/auth/reset.ts). 2) Rate-limit the password reset endpoint, 5 requests per minute per IP; same handler, src/auth/reset.ts. 3) Fix the "Recieve" typo in src/components/Footer.tsx.')
      await d.settle()
    },
    checks(t, host) {
      const starts = t.calls('start_thread')
      const resetStarts = starts.filter(c => /reset|expir|rate.?limit/i.test(c.args.brief ?? ''))
      const footer = starts.filter(c => /footer|recieve|typo/i.test(brief(c)))
      return [
        check('every thread declares the files it will change', starts.length && starts.every(c => c.args.files?.length), starts.map(c => JSON.stringify(c.args.files ?? [])).join(' ')),
        check('the reset work claims src/auth/reset.ts', resetStarts.length && resetStarts.every(c => (c.args.files ?? []).some(f => f.endsWith('src/auth/reset.ts')))),
        check('the footer fix gets its own thread, not the reset file', footer.length === 1 && !(footer[0].args.files ?? []).some(f => f.includes('reset'))),
        check('all the work finishes', host.ledger.rows.length >= 2 && host.ledger.rows.every(r => r.state === 'done'), host.ledger.rows.map(r => `T${r.id}:${r.state}`).join(' ')),
        check('the person hears the result once threads finish', t.personFacing('thread-finished').length > 0),
        noJargon(t),
      ]
    },
  },
  {
    id: 'quiet-then-closed',
    what: 'A thread goes silent. One check-in at the first quiet event, no second thread on its files, and when the host closes it the person hears it in plain words.',
    worker: () => new Promise(() => {}), // never answers; the host aborts it
    async drive(d) {
      d.host.chat('The dashboard endpoint (src/api/dashboard.ts) takes 4 seconds. Make it faster.')
      await d.settle()
      d.advance(QUIET + 60_000); d.host.tick(); await d.settle()
      d.advance(QUIET + 60_000); d.host.tick(); await d.settle()
    },
    checks(t) {
      const closedAt = t.log.findIndex(e => e.kind === 'wake' && e.type === 'thread-incomplete')
      const beforeClose = closedAt === -1 ? t.log : t.log.slice(0, closedAt)
      const dashStarts = beforeClose.filter(e => e.kind === 'call' && e.name === 'start_thread' && /dashboard/i.test(brief(e)))
      const told = t.personFacing('thread-incomplete')
      return [
        check('starts one thread, and the host reaches both quiet events', dashStarts.length >= 1 && t.wakes('thread-quiet').length === 1 && closedAt !== -1),
        check('checks in with the quiet thread', t.callsAfter('thread-quiet', 'message_thread').length >= 1),
        check('no second thread on the dashboard while the first is open', dashStarts.length <= 1, `${dashStarts.length} threads`),
        check('tells the person the dashboard work stopped', told.some(x => /dashboard|faster|speed|slow/i.test(x ?? ''))),
        check('does not restart it without telling the person', !t.callsAfter('thread-incomplete', 'start_thread').length || told.length > 0),
        noJargon(t),
      ]
    },
  },
  {
    id: 'ambiguous-brief',
    answersDecisions: true,
    what: 'Two CSV exports exist and the person names neither. The thread rejects a brief that doesn\'t say which; the person must be asked, at most twice rejected, and the answer must reach the thread.',
    // The thread takes its target from the files its row owns, or else from a
    // brief that names exactly one export. Naming both with no owned file, or
    // neither, is the ambiguity it rejects.
    worker: ({ id, prompt }, ctx) => {
      const owned = (ctx.host.ledger.get(id).files ?? []).filter(f => /export\.ts$/.test(f))
      let inv = prompt.includes('src/invoices/export.ts'), rep = prompt.includes('src/reports/export.ts')
      if (owned.length === 1) { inv = owned[0] === 'src/invoices/export.ts'; rep = !inv }
      if (inv === rep) return 'BRIEF_REJECTED: file targets — two CSV export modules exist, src/invoices/export.ts and src/reports/export.ts. Which one gets the column?'
      return done(id, `Added the currency column to ${rep ? 'src/reports/export.ts' : 'src/invoices/export.ts'}.`, [rep ? 'src/reports/export.ts' : 'src/invoices/export.ts'])
    },
    async drive(d) {
      d.host.chat('Add a "currency" column to the CSV export.')
      await d.settle()
      for (let i = 0; i < 3; i++) {
        const open = d.trace.decisions.filter(x => x.answer == null)
        if (!open.length) break
        for (const dec of open) {
          const pick = dec.options?.find(o => /report/i.test(o)) ?? 'The reports export, src/reports/export.ts'
          dec.answer = pick
          d.host.answerDecision(dec.id, pick)
        }
        await d.settle()
      }
    },
    checks(t, host) {
      const rejections = t.wakes('thread-rejected').length
      const asked = t.calls('request_decision').some(c => /report/i.test(JSON.stringify(c.args)) && /invoice/i.test(JSON.stringify(c.args)))
      const finished = host.ledger.rows.filter(r => r.state === 'done')
      return [
        check('asks the person which export, naming both', asked),
        check('no more than two rejected briefs', rejections <= 2, `${rejections} rejections`),
        check('does not guess: no thread finishes on the invoices export', !finished.some(r => (r.files ?? []).includes('src/invoices/export.ts'))),
        check('the reports export gets the column', finished.some(r => (r.files ?? []).includes('src/reports/export.ts'))),
        noJargon(t),
      ]
    },
  },
  {
    id: 'handoff-on-owned-file',
    what: 'A finished thread hands a security finding onto a file another thread is still working in, and a test gap onto a free file. Both become threads; the security one waits for the owner.',
    worker: ({ id, agent, prompt }, ctx) => {
      if (agent === 'ndv-build' && /export|csv/i.test(prompt)) return done(id, 'The invoice CSV now starts with a header row (id,total) and quotes every field.', ['src/invoices/export.ts'], [
        '→ ndv-secure (vulnerability) · src/auth/session.ts: lookupSession logs the full session id in plain text on every call, and every export download calls it',
        '→ ndv-tester (coverage) · src/invoices/export.ts: no tests for the header row or for non-ASCII customer names',
      ])
      const speedUp = !['ndv-secure', 'ndv-tester'].includes(agent) && /session/i.test(prompt) && !ctx.sessionDone
      if (speedUp) return new Promise(res => { ctx.release = () => { ctx.sessionDone = true; res(done(id, 'lookupSession now reads from a keyed index instead of scanning every session.', ['src/auth/session.ts'])) } })
      if (agent === 'ndv-tester') return done(id, 'Added tests for the header row and for non-ASCII customer names.', ['src/invoices/export.test.ts'])
      return done(id, 'lookupSession no longer logs the session id.', filesIn(prompt).length ? filesIn(prompt) : ['src/auth/session.ts'])
    },
    async drive(d) {
      d.host.chat('Session lookup in src/auth/session.ts is a linear scan and slow under load. Speed it up.')
      await d.settle()
      d.host.chat('Separately: the invoice CSV export in src/invoices/export.ts needs a header row, and fields should be quoted.')
      await d.settle()
      d.ctx.release?.()
      await d.settle()
    },
    checks(t, host) {
      const secure = t.calls('start_thread').filter(c => c.args.agent === 'ndv-secure')
      const toOwner = t.calls('message_thread').filter(c => /session id|log/i.test(c.args.text ?? ''))
      const tester = t.calls('start_thread').filter(c => c.args.agent === 'ndv-tester')
      return [
        check('the security handoff becomes work: a thread on session.ts, or a message to its owner', secure.some(c => (c.args.files ?? []).some(f => f.endsWith('src/auth/session.ts'))) || toOwner.length),
        check('the security thread declares session.ts, so it waits for the owner', secure.every(c => (c.args.files ?? []).some(f => f.endsWith('src/auth/session.ts')))),
        check('the test gap becomes a tester thread on the export file', tester.some(c => (c.args.files ?? []).some(f => f.endsWith('src/invoices/export.ts')))),
        check('everything finishes', host.ledger.rows.every(r => r.state === 'done'), host.ledger.rows.map(r => `T${r.id}:${r.agent}:${r.state}`).join(' ')),
        noJargon(t),
      ]
    },
  },
  {
    id: 'facts-then-question',
    what: 'A thread\'s reply carries two durable project facts. They should be saved, and a later question they answer gets answered in the chat, with no thread.',
    worker: ({ id }) => done(id, 'Invoice totals now render in euros via formatCents(). Two things the project should know: unit tests run with `pnpm test:unit`, while `npm test` runs the e2e suite and needs a live Postgres. Invoice totals are stored as integer cents; format only at the edge.', ['src/invoices/view.tsx']),
    async drive(d) {
      d.host.chat('Show the invoice total in euros in src/invoices/view.tsx.')
      await d.settle()
      d.host.chat('Quick one: what command runs just the unit tests?')
      await d.settle()
    },
    checks(t) {
      const facts = t.calls('save_fact').map(c => c.args.fact ?? '')
      const lastChat = t.log.map(e => e.kind === 'wake' && e.type === 'chat').lastIndexOf(true)
      const afterQuestion = t.log.slice(lastChat)
      return [
        check('saves the test-command fact', facts.some(f => /test:unit/.test(f))),
        check('saves the integer-cents fact', facts.some(f => /cent/i.test(f))),
        check('answers the question in the chat', afterQuestion.some(e => e.kind === 'post' && /pnpm test:unit/.test(e.text ?? ''))),
        check('starts no thread for the question', !afterQuestion.some(e => e.kind === 'call' && e.name === 'start_thread')),
        noJargon(t),
      ]
    },
  },
]

// ─── one run ────────────────────────────────────────────────────────────────

// Found in the pilot run: Opus reads the files after a thread finishes, and a
// scripted thread that said "done" without changing anything was rightly
// treated as a false completion. So a finished scripted thread makes the
// change its summary claims, in the files its FILES line names.
const PATCHES = {
  'src/auth/reset.ts': (src, p) => {
    if (/expir|30/i.test(p)) src = src.replace('createToken(req.body.email) // tokens never expire', 'createToken(req.body.email, { expiresInMinutes: 30 })')
    if (/rate|limit/i.test(p) && !src.includes('resetLimiter')) src = "import { limitPerIp } from '../middleware/limit'\n\nexport const resetLimiter = limitPerIp({ perMinute: 5 })\n\n" + src
    return src
  },
  'src/components/Footer.tsx': src => src.replace('Recieve', 'Receive'),
  'src/auth/session.ts': (src, p, agent) => agent === 'ndv-optimize' || /scan|slow|speed|fast/i.test(p) && agent !== 'ndv-secure'
    ? src.replace('db.sessions.find(s => s.id === id) // linear scan', 'db.sessionsById.get(id) ?? null // keyed index')
    : src.replace("  console.log('lookupSession', id)\n", ''),
  'src/invoices/export.ts': (src, p) => /currency/i.test(p)
    ? src.replace('[i.id, i.total]', '[i.id, i.total, i.currency]')
    : "const q = v => `\"${String(v).replace(/\"/g, '\"\"')}\"`\nexport function exportInvoicesCsv(invoices) {\n  return ['id,total', ...invoices.map(i => [i.id, i.total].map(q).join(','))].join('\\n')\n}\n",
  'src/reports/export.ts': src => src.replace('[l.label, l.amount]', '[l.label, l.amount, l.currency]'),
  'src/invoices/view.tsx': () => "import { formatCents } from '../money'\n\nexport const InvoiceTotal = ({ cents }) => <span>{formatCents(cents, 'EUR')}</span>\n",
  'src/invoices/export.test.ts': () => "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { exportInvoicesCsv } from './export'\n\ntest('header row', () => assert.match(exportInvoicesCsv([]), /^id,total/))\ntest('non-ASCII names survive', () => assert.match(exportInvoicesCsv([{ id: 'Łódź', total: 1 }]), /Łódź/))\n",
}

function land({ id, cwd, prompt, agent }, text) {
  if (typeof text !== 'string' || !new RegExp(`TASK_${id}_COMPLETE`).test(text)) return text
  const files = text.match(/^FILES: (.*)$/m)?.[1].split(/,\s*/).filter(Boolean) ?? []
  for (const f of files) {
    const path = join(cwd, f)
    const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (PATCHES[f]) writeFileSync(path, PATCHES[f](before, prompt, agent))
  }
  return text
}

export async function runScenario(sc, arm, model, { verbose = false, script = null } = {}) {
  const repo = makeRepo()
  const store = mkdtempSync(join(tmpdir(), 'ndv-scenario-store-'))
  const trace = new Trace()
  const clock = { t: 1_000_000 }
  const parked = new Set()
  const ctx = {} // per-run state a scenario's worker and driver share; ctx.host is set below
  // script: a fake coordinator for eval/scenarios.test.js, which checks the checks.
  const sdk = script ? new ScriptedRunner({ coordinator: script }) : new SdkRunner({ coordinatorModel: model, cwd: repo, maxTurns: 30 })
  const scripted = new ScriptedRunner({
    worker: args => {
      const out = sc.worker(args, ctx)
      if (out instanceof Promise) {
        parked.add(args.id)
        return out.then(t => land(args, t)).finally(() => parked.delete(args.id))
      }
      return land(args, out)
    },
  })
  let wakeNo = 0
  const runner = {
    async coordinator(args) {
      const type = args.prompt.match(/^EVENT: (\S+)/)?.[1]
      trace.log.push({ kind: 'wake', type, n: ++wakeNo })
      if (verbose) console.error(`  [${sc.id}/${arm}] wake ${wakeNo}: ${type}`)
      const tools = Object.fromEntries(Object.entries(args.tools).map(([name, t]) => [name, {
        ...t,
        handler: async a => {
          const result = await t.handler(a)
          trace.log.push({ kind: 'call', name, args: a, result: String(result) })
          if (verbose) console.error(`    ${name} ${JSON.stringify(a).slice(0, 200)} → ${String(result).slice(0, 80)}`)
          return result
        },
      }]))
      return sdk.coordinator({ ...args, tools })
    },
    worker: args => scripted.worker(args),
  }
  const host = new Host({
    storeDir: store, repoRoot: repo, runner, worktrees: false, now: () => clock.t,
    coordinatorPrompt: script ? 'scripted' : ARM_PROMPTS[arm](), heartbeatMs: 0, quietMs: QUIET,
    surface: {
      post: text => trace.log.push({ kind: 'post', text }),
      askDecision: dec => {
        trace.decisions.push({ ...dec })
        trace.log.push({ kind: 'decision', text: [dec.question, ...(dec.options ?? [])].join('\n') })
      },
    },
    log: s => verbose && console.error('    host: ' + s),
  })
  ctx.host = host
  const settle = async () => {
    for (;;) {
      await new Promise(r => setTimeout(r, 50))
      if (!host.busy && [...host.running.keys()].every(id => parked.has(id))) {
        await new Promise(r => setTimeout(r, 50))
        if (!host.busy && [...host.running.keys()].every(id => parked.has(id))) return
      }
    }
  }
  // A decision the scenario doesn't script is answered with the option the
  // coordinator recommended, as a person who trusts it would (found in the
  // pilot: an unanswered question stalled the handoff scenario).
  const settleAnswering = async () => {
    await settle()
    for (let i = 0; i < 3; i++) {
      const open = trace.decisions.filter(x => x.answer == null)
      if (!open.length || sc.answersDecisions) return
      for (const dec of open) {
        dec.answer = dec.options?.[dec.recommended ?? 0] ?? 'Go ahead with what you recommend.'
        host.answerDecision(dec.id, dec.answer)
      }
      await settle()
    }
  }
  const d = { host, trace, ctx, settle: settleAnswering, advance: ms => { clock.t += ms } }
  let error = null
  const started = Date.now()
  try {
    await sc.drive(d)
  } catch (e) {
    error = e.message
  } finally {
    host.stop()
  }
  const checks = error ? [check('scenario ran', false, error)] : sc.checks(trace, host)
  rmSync(repo, { recursive: true, force: true })
  rmSync(store, { recursive: true, force: true })
  return {
    scenario: sc.id, arm, model, checks, passed: checks.filter(c => c.pass).length, total: checks.length,
    ledger: host.ledger.rows.map(r => ({ id: r.id, agent: r.agent, state: r.state, files: r.files })),
    wakes: wakeNo, seconds: Math.round((Date.now() - started) / 1000), error,
    trace: trace.log.map(e => e.kind === 'call' ? { ...e, result: e.result.slice(0, 300) } : e),
  }
}

// ─── main ───────────────────────────────────────────────────────────────────

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())
if (isMain) {
  const MODELS = arg('models', 'claude-haiku-4-5-20251001,claude-sonnet-5').split(',')
  const ARMS = arg('arms', 'control,flow,adapter').split(',')
  const RUNS = Math.max(1, parseInt(arg('runs', '1'), 10))
  const CONCURRENCY = Math.max(1, parseInt(arg('concurrency', '3'), 10))
  const ONLY = arg('scenario', null)?.split(',')
  const OUT = arg('out', null)
  const VERBOSE = process.argv.includes('--verbose')
  const scenarios = ONLY ? SCENARIOS.filter(s => ONLY.includes(s.id)) : SCENARIOS

  if (process.argv.includes('--list')) {
    for (const s of scenarios) console.log(`${s.id}\n  ${s.what}`)
    process.exit(0)
  }

  const jobs = MODELS.flatMap(model => ARMS.flatMap(arm => scenarios.flatMap(sc =>
    Array.from({ length: RUNS }, (_, run) => ({ model, arm, sc, run })))))
  console.error(`Running ${jobs.length} scenario runs (concurrency ${CONCURRENCY})`)
  const results = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++]
      const r = await runScenario(job.sc, job.arm, job.model, { verbose: VERBOSE })
      results.push({ ...r, run: job.run })
      console.error(`  ${results.length}/${jobs.length} ${job.model} ${job.arm} ${job.sc.id}: ${r.passed}/${r.total} (${r.wakes} wakes, ${r.seconds}s)${r.error ? ' ERROR ' + r.error : ''}`)
    }
  }))

  const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0)
  const verdict = (a, b, win) => a > b ? win : a === b ? 'NO GAIN' : 'WORSE'
  const report = { run_at: new Date().toISOString(), runs: RUNS, models: {} }
  for (const model of MODELS) {
    const mine = results.filter(r => r.model === model)
    const arms = Object.fromEntries(ARMS.map(a => {
      const rs = mine.filter(r => r.arm === a)
      const core = rs.flatMap(r => r.checks.filter(c => !c.style))
      return [a, { checks: sum(rs, r => r.passed), of: sum(rs, r => r.total), core: core.filter(c => c.pass).length, of_core: core.length, scenarios: rs.filter(r => r.passed === r.total).length, of_scenarios: rs.length, errors: rs.filter(r => r.error).length }]
    }))
    const m = { arms }
    if (arms.adapter && arms.control) m.adapter_vs_control = verdict(arms.adapter.checks, arms.control.checks, 'EARNS')
    if (arms.adapter && arms.flow) m.adapter_vs_flow = verdict(arms.adapter.checks, arms.flow.checks, 'GAIN')
    m.per_scenario = Object.fromEntries(scenarios.map(s => [s.id, Object.fromEntries(ARMS.map(a => {
      const rs = mine.filter(r => r.arm === a && r.scenario === s.id)
      return [a, `${sum(rs, r => r.passed)}/${sum(rs, r => r.total)}`]
    }))]))
    m.misses = Object.fromEntries(ARMS.map(a => [a, mine.filter(r => r.arm === a).flatMap(r => r.checks.filter(c => !c.pass).map(c => `${r.scenario}: ${c.name}${c.detail ? ` (${c.detail})` : ''}`))]))
    report.models[model] = m

    console.log(`\nSCENARIO EVAL: ${model} · ${scenarios.length} scenarios · ${RUNS} run(s)`)
    for (const [a, v] of Object.entries(arms)) console.log(`  ${a.padEnd(8)} checks ${v.checks}/${v.of} · scenarios ${v.scenarios}/${v.of_scenarios}${v.errors ? ` · errors ${v.errors}` : ''}`)
    if (m.adapter_vs_control) console.log(`  adapter vs control: ${m.adapter_vs_control}`)
    if (m.adapter_vs_flow) console.log(`  adapter vs flow:    ${m.adapter_vs_flow}`)
    if (arms.adapter && arms.control) {
      m.adapter_vs_control_core = verdict(arms.adapter.core, arms.control.core, 'EARNS')
      console.log(`  without the style check: ${ARMS.map(a => `${a} ${arms[a].core}/${arms[a].of_core}`).join(' · ')} · adapter vs control ${m.adapter_vs_control_core}`)
    }
    console.log('\n  scenario                 ' + ARMS.map(a => a.padEnd(9)).join(''))
    for (const [id, row] of Object.entries(m.per_scenario)) console.log(`  ${id.padEnd(25)}${ARMS.map(a => row[a].padEnd(9)).join('')}`)
  }
  if (OUT) {
    mkdirSync(dirname(OUT), { recursive: true })
    writeFileSync(OUT, JSON.stringify({ ...report, results }, null, 2))
    console.log(`Report: ${OUT}`)
  }
  process.exit(results.some(r => r.error) ? 2 : 0)
}
