// Checks the notification dispatcher end to end against the real database, without sending mail.
// Prints PASS/FAIL lines and counts only: never an address, a subject, a body or a secret.
//
// Needs 20261103_notification_dispatch.sql to have been run. Runs in console mode only (it refuses
// otherwise), and every dispatcher run here is limited to the rows this script creates, which are
// deleted at the end. Real queued notifications are never claimed. Safe to re-run.
//
// The project-management checks also create a temporary hire (an @example.com account that nobody
// can sign in to) and temporary active team rows for a few seconds, removed at the end. Do not run
// this against a database while a live cron run could pick up its queued rows.
//
// Usage (from the project root):
//   bash:        EMAIL_MODE=console npx tsx --env-file=.env.local scripts/test-notifications.ts
//   PowerShell:  $env:EMAIL_MODE='console'; npx tsx --env-file=.env.local scripts/test-notifications.ts
// (A variable already set in the shell wins over the same one in .env.local.)

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { applyFormStatus } from '../lib/form-status'
import { afterResubmit } from '../lib/submission-server'
import { loadSnapshot } from '../lib/reminders'
import { hireReminderState } from '../lib/reminders-render'
import { sinChecksumValid } from '../lib/field-limits'
import { torontoDate } from '../lib/business-days'
import { formatCalendarDate } from '../lib/calendar-date'
import { HR_CONFIRM_ITEMS, isHrConfirmerEmail } from '../lib/stakeholder-mapping'
import { createServiceClient } from '../lib/supabase/server'
import { queueNotification, hrNotifyEmails, dueNow } from '../lib/notify'
import { dispatchNotifications, mergeRecipients, resolveRecipients, type Recipient } from '../lib/notify-dispatch'
import { pmHeldInOtherRegion, pmRequestInRegion, pmRequestsInRegion, syncPmRequest } from '../lib/pm-server'
import { pmGreetingName, pmRegionWarnings } from '../lib/pm'
import { EMPTY_PLAN, PlanPutSchema, fieldErrors } from '../lib/manager-plan'
import { mailConfig, mailerCanDeliver, planNotice, graphMessage, sendNotice, type NoticeHooks, type NoticeMessage, type NoticeResult } from '../lib/mailer'
import { noticeEmail } from '../lib/email-templates'
import { GET as cronGET } from '../app/api/cron/dispatch-notifications/route'
import { GET as cleanupGET } from '../app/api/cron/cleanup-notifications/route'
import { createClient } from '@supabase/supabase-js'
import { signOtpSession, OTP_SESSION_COOKIE } from '../lib/otp-session'
import {
  OUTBOX_RETENTION_DAYS, clearDeadAuditMessage, cleanupAuditMessage, clearDeadNotifications, purgeOldNotifications,
} from '../lib/notify-retention'

const admin = createServiceClient()
const runId = randomBytes(6).toString('hex')
const created: string[] = []
let tempHireId: string | null = null
let tempTeamIds: string[] = []
const tempUserIds: string[] = []
let passed = 0
let failed = 0

function check(name: string, ok: boolean) {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// A test row: "all forms received" (audience HR, so no hire account is involved), no hire
async function makeRow(label: string): Promise<string> {
  const version = `selftest-${runId}-${label}`
  await queueNotification({ template: 'onboarding_complete', hireId: null, payload: {}, version })
  const { data } = await admin.from('notification_outbox').select('id').like('dedupe_key', `%:${version}`).single()
  if (!data) throw new Error('test row was not created')
  created.push(data.id)
  return data.id
}

async function rowOf(id: string) {
  const { data } = await admin.from('notification_outbox').select('*').eq('id', id).single()
  if (!data) throw new Error('test row disappeared')
  return data
}

// A stand-in for the mailer that behaves like live mode (one message per recipient, honouring the
// hooks) and only counts. Nothing leaves this process.
function countingSender(delayMs = 0) {
  const deliveries: string[] = []
  const send = async (msg: NoticeMessage, hooks: NoticeHooks): Promise<NoticeResult> => {
    if (delayMs) await sleep(delayMs)
    for (const to of msg.recipients) {
      if (await hooks.isDone?.(to)) continue
      const gate = await hooks.beforeSend?.(to)
      if (gate && !gate.ok) return { outcome: 'deferred', retryAfterSeconds: gate.retryAfterSeconds }
      deliveries.push(to.toLowerCase())
      await hooks.afterSend?.(to)
    }
    return { outcome: 'sent' }
  }
  return { send, deliveries }
}

async function main() {
  const config = mailConfig()
  if (!config.ready || config.mode !== 'console' || process.env.NODE_ENV === 'production') {
    console.error('Refusing to run: set EMAIL_MODE=console (see the usage notes at the top of this file).')
    process.exit(1)
  }
  const hrCount = hrNotifyEmails().length
  console.log(`HR_NOTIFY_EMAILS addresses: ${hrCount}`)

  // 1. The same event queued twice: one row
  {
    const version = `selftest-${runId}-dedupe`
    const first  = await queueNotification({ template: 'onboarding_complete', hireId: null, payload: {}, version })
    const second = await queueNotification({ template: 'onboarding_complete', hireId: null, payload: {}, version })
    const { data } = await admin.from('notification_outbox').select('id').like('dedupe_key', `%:${version}`)
    created.push(...(data ?? []).map(r => r.id))
    check('same event queued twice → one row', first === true && second === false && (data?.length ?? 0) === 1)
  }

  // 2. No address stored anywhere in a row
  {
    const id  = await makeRow('noaddr')
    const row = await rowOf(id)
    check('outbox row holds no address', !JSON.stringify(row).includes('@') && !('to_emails' in row))
  }

  // 3. Two dispatcher runs at the same time: sent once
  {
    const id = await makeRow('race')
    const sender = countingSender(300)
    const [a, b] = await Promise.all([
      dispatchNotifications({ onlyIds: [id], deps: { send: sender.send } }),
      dispatchNotifications({ onlyIds: [id], deps: { send: sender.send } }),
    ])
    const row = await rowOf(id)
    check('two runs at once → claimed by one run only', a.claimed + b.claimed === 1)
    check('two runs at once → each recipient sent once', sender.deliveries.length === hrCount && new Set(sender.deliveries).size === hrCount)
    check('two runs at once → row is sent', row.status === 'sent' && !!row.sent_at)
  }

  // 4. Provider failure: retried with backoff, dead after 5
  {
    const id = await makeRow('fail')
    const failing = async (): Promise<NoticeResult> => ({ outcome: 'failed', error: 'network' })
    const expected = [60, 300, 1800, 7200]
    let backoffOk = true
    let statusOk  = true
    for (let attempt = 1; attempt <= 5; attempt++) {
      const run = await dispatchNotifications({ onlyIds: [id], deps: { send: failing } })
      const row = await rowOf(id)
      // Statuses, counts and a fixed error code only
      const want = `status=${attempt < 5 ? 'failed' : 'dead'} attempts=${attempt} error_code=network delay=${attempt < 5 ? expected[attempt - 1] : 'n/a'}`
      const got  = `status=${row.status} attempts=${row.attempts} error_code=${row.last_error} delay=${Math.round((new Date(row.send_after).getTime() - Date.now()) / 1000)}`
      console.log(`      attempt ${attempt}: claimed=${run.claimed}\n        expected ${want}\n        got      ${got}`)
      if (row.attempts !== attempt || row.last_error !== 'network') statusOk = false
      if (attempt < 5) {
        if (row.status !== 'failed') statusOk = false
        // Both timestamps come from the database's clock, so this machine's clock plays no part
        const wait = (new Date(row.send_after).getTime() - new Date(row.updated_at).getTime()) / 1000
        if (Math.abs(wait - expected[attempt - 1]) > 3) backoffOk = false
        // Make it due again so the next attempt runs
        await admin.from('notification_outbox').update({ send_after: dueNow() }).eq('id', id)
      } else if (row.status !== 'dead') {
        statusOk = false
      }
    }
    check('provider failure → failed, attempts counted, error code stored', statusOk)
    check('provider failure → backoff 1 min, 5 min, 30 min, 2 h', backoffOk)
    // Due, so only its 'dead' status can keep it from being claimed
    await admin.from('notification_outbox').update({ send_after: dueNow() }).eq('id', id)
    const again = await dispatchNotifications({ onlyIds: [id], deps: { send: failing } })
    check('dead row is never claimed again', again.claimed === 0)
  }

  // 5. A row stuck in 'sending' over 10 minutes goes back and is sent; a recent one is left alone
  {
    const stuck  = await makeRow('stuck')
    const recent = await makeRow('recent')
    await admin.from('notification_outbox').update({ status: 'sending', claimed_at: new Date(Date.now() - 11 * 60_000).toISOString() }).eq('id', stuck)
    await admin.from('notification_outbox').update({ status: 'sending', claimed_at: new Date(Date.now() - 2 * 60_000).toISOString() }).eq('id', recent)
    const sender = countingSender()
    await dispatchNotifications({ onlyIds: [stuck, recent], deps: { send: sender.send } })
    check('stuck sending row (11 min) recovers and is sent', (await rowOf(stuck)).status === 'sent')
    check('recent sending row (2 min) is left alone', (await rowOf(recent)).status === 'sending')
  }

  // 6. A person reached through two roles gets one email
  {
    const merged = mergeRecipients([
      { email: 'person.one@example.com', audience: 'hr' },
      { email: 'Person.One@example.com', audience: 'payroll' },
      { email: 'person.two@example.com', audience: 'payroll' },
    ])
    check('merge: two roles, one person → one address', merged.emails.length === 2)
    check('merge: labels name both roles', merged.labels.join(', ') === 'HR, Payroll')

    const id = await makeRow('tworoles')
    const sender = countingSender()
    const resolve = async (): Promise<Recipient[]> => [
      { email: 'person.one@example.com', audience: 'hr' },
      { email: 'PERSON.ONE@example.com', audience: 'payroll' },
    ]
    await dispatchNotifications({ onlyIds: [id], deps: { send: sender.send, resolve } })
    check('dispatch: person with two roles gets one email', sender.deliveries.length === 1)
  }

  // 7. Test mode: one message, to the test mailbox only, "[TEST → …]" and "Would have gone to:"
  {
    const content = noticeEmail('hire_approved', {
      hireName: 'Priya Nair', firstName: '', startDate: null, section: null, taskNames: [], link: 'https://example.com/payroll/dashboard',
    })
    const testBox = 'test.inbox@example.com'
    const real    = ['payroll.one@example.com', 'manager.one@example.com']
    const single  = planNotice('test', testBox, { recipients: [real[0]], audienceLabels: ['Payroll'], ...content })
    check('test mode: subject "[TEST → Payroll] Ready for payroll: Priya Nair"', single[0]?.subject === '[TEST → Payroll] Ready for payroll: Priya Nair')

    const plan = planNotice('test', testBox, { recipients: real, audienceLabels: ['HR', 'Manager'], ...content })
    check('test mode: several recipients → one message', plan.length === 1)
    check('test mode: subject lists the roles', plan[0]?.subject.startsWith('[TEST → HR, Manager] ') === true)
    check('test mode: text starts with "Would have gone to:" and the real list', plan[0]?.text.startsWith(`Would have gone to: ${real.join(', ')}\n`) === true)
    check('test mode: HTML shows "Would have gone to:" at the top of the body', /<body[^>]*>\s*<div[^>]*>Would have gone to: /.test(plan[0]?.html ?? ''))

    const graph = plan.map(d => graphMessage(d.to, d.subject, d.html, true))
    const posted = JSON.stringify(graph)
    const onlyTestBox = graph.every(g => g.message.toRecipients.length === 1 && g.message.toRecipients[0].emailAddress.address === testBox)
    const noCopies = !/ccRecipients|bccRecipients|replyTo/i.test(posted)
    const realOnlyInBody = graph.every(g => !real.some(r => g.message.toRecipients.some(t => t.emailAddress.address === r)))
    check('test mode: the only recipient is EMAIL_TEST_RECIPIENT (no real address, no cc, no bcc)', onlyTestBox && noCopies && realOnlyInBody)
    check('test mode: no test mailbox configured → nothing planned', planNotice('test', null, { recipients: real, audienceLabels: ['HR'], ...content }).length === 0)
    check('live mode: one message per real recipient', planNotice('live', null, { recipients: real, audienceLabels: ['HR'], ...content }).length === 2)
  }

  // 8. Templates escape names
  {
    const content = noticeEmail('onboarding_complete', {
      hireName: '<script>alert(1)</script> & "x"', firstName: '', startDate: null, section: null, taskNames: [], link: 'https://example.com/hr/dashboard',
    })
    check('templates escape user text', !content.html.includes('<script>') && content.html.includes('&lt;script&gt;'))
  }

  // 9. Console mode sends nothing; production without EMAIL_MODE refuses
  {
    const msg = { recipients: ['person.one@example.com'], audienceLabels: ['HR'], subject: 's', html: '<p>h</p>', text: 't' }
    check('console mode: sendNotice only logs', (await sendNotice(msg)).outcome === 'logged')
    check('console mode: dispatcher claims nothing', (await dispatchNotifications({ onlyIds: [created[0]] })).skipped === 'email_off')

    const env = process.env as Record<string, string | undefined>
    const saved = { NODE_ENV: env.NODE_ENV, EMAIL_MODE: env.EMAIL_MODE }
    env.NODE_ENV = 'production'
    delete env.EMAIL_MODE
    try {
      check('production without EMAIL_MODE: not configured', !mailConfig().ready && !mailerCanDeliver())
      check('production without EMAIL_MODE: sendNotice refuses', (await sendNotice(msg)).outcome === 'not_configured')
      check('production without EMAIL_MODE: dispatcher claims nothing', (await dispatchNotifications({ onlyIds: [created[0]] })).skipped === 'email_off')
    } finally {
      env.NODE_ENV = saved.NODE_ENV
      if (saved.EMAIL_MODE === undefined) delete env.EMAIL_MODE
      else env.EMAIL_MODE = saved.EMAIL_MODE
    }
  }

  // 10. Cron route: 401 without the secret and with a wrong one
  {
    const env = process.env as Record<string, string | undefined>
    const savedSecret = env.CRON_SECRET
    if (!savedSecret) env.CRON_SECRET = randomBytes(32).toString('hex')
    try {
      const url = 'http://localhost/api/cron/dispatch-notifications'
      const none  = await cronGET(new Request(url))
      const wrong = await cronGET(new Request(url, { headers: { Authorization: `Bearer ${randomBytes(32).toString('hex')}` } }))
      check('cron: no secret → 401', none.status === 401)
      check('cron: wrong secret → 401', wrong.status === 401)
      const noneBody = JSON.stringify(await none.json())
      check('cron: 401 says nothing more', noneBody === '{"error":"Unauthorized"}')
      // Console mode, so a correct call claims nothing
      const right = await cronGET(new Request(url, { headers: { Authorization: `Bearer ${env.CRON_SECRET}` } }))
      check('cron: right secret → 200 (console mode, nothing sent)', right.status === 200)
    } finally {
      if (savedSecret === undefined) delete env.CRON_SECRET
    }
  }

  await testPmRouting()
  const { data: manager } = await admin.from('managers').select('id').limit(1).single()
  if (!manager) throw new Error('no manager row to test with')
  await testPhase2(manager)
  await testPhase4()
  await testCleanup()
}

// Project-management routing: the plan's project region alone decides the team. The hire's own
// region is deliberately Ontario throughout, so any use of it would fail these checks.
async function testPmRouting() {
  const NB = 'New Brunswick' as const
  const ON = 'Ontario' as const

  const { data: manager } = await admin.from('managers').select('id').limit(1).single()
  if (!manager) throw new Error('no manager row to test with')

  const { data: authUser, error: authError } = await admin.auth.admin.createUser({
    email: `selftest-${runId}@example.com`, password: randomBytes(32).toString('base64url'), email_confirm: true,
    app_metadata: { role: 'newhire', roles: ['newhire'] }, user_metadata: { full_name: 'Selftest Hire' },
  })
  if (authError || !authUser.user) throw new Error('could not create the test hire')
  tempHireId = authUser.user.id
  const hireId = authUser.user.id
  await admin.from('profiles').update({ role: 'newhire', roles: ['newhire'], region: ON }).eq('id', hireId)

  const { data: team, error: teamError } = await admin.from('region_teams').insert([
    { region: NB, member_name: `Selftest NB ${runId}`, member_email: `selftest-nb-${runId}@example.com` },
    { region: ON, member_name: `Selftest ON ${runId}`, member_email: `selftest-on-${runId}@example.com` },
  ]).select('id, region, member_email')
  if (teamError || !team) throw new Error('could not create the test team rows')
  tempTeamIds = team.map(m => m.id)
  const nbMember = team.find(m => m.region === NB)!
  const onMember = team.find(m => m.region === ON)!

  const { error: planError } = await admin.from('manager_plans').insert({
    newhire_id: hireId, manager_id: manager.id, status: 'submitted', clearance_type: 'pspc_rcmp', project_number: 'SELFTEST', project_region: null,
  })
  if (planError) throw new Error('could not create the test plan')

  const actor = { by: null, label: 'Manager' } as const
  const setPlanRegion = (region: string | null) => admin.from('manager_plans')
    .update({ project_region: region as typeof NB | null }).eq('newhire_id', hireId)
  const request = async () => (await admin.from('pm_requests').select('status, region, claimed_by').eq('newhire_id', hireId).maybeSingle()).data
  const notices = async () => (await admin.from('notification_outbox').select('*')
    .eq('newhire_id', hireId).eq('template', 'pm_request_created').order('created_at', { ascending: true })).data ?? []
  const audits  = async () => (await admin.from('audit_log').select('message').eq('user_id', hireId)).data?.map(a => a.message) ?? []

  // No project region: no request, no fallback to the hire's region
  check('pm: no project region → no request, no fallback', await syncPmRequest(admin, hireId, actor) === 'needs_region' && !(await request()))

  // Created in the project region
  await setPlanRegion(NB)
  const opened = await syncPmRequest(admin, hireId, actor)
  let req = await request()
  check('pm: request is created in the project region, not the hire\'s region', opened === 'open' && req?.region === NB)
  check('pm: audit written when opened', (await audits()).some(m => m.includes('opened for the') && m.includes(NB)))

  // Unclaimed moves; the notice goes to the new region only and the earlier one is kept
  const first = (await notices())[0]
  await setPlanRegion(ON)
  await syncPmRequest(admin, hireId, actor)
  req = await request()
  let rows = await notices()
  check('pm: unclaimed request moves to the new region', req?.region === ON && req?.status === 'open')
  check('pm: audit names old and new region and the trigger', (await audits()).some(m =>
    m.includes(`from <strong>${NB}</strong> to <strong>${ON}</strong>`) && m.includes('triggered by <strong>Manager</strong>')))
  check('pm: a move queues a new notice, earlier one untouched', rows.length === 2
    && rows[0].id === first.id && rows[0].dedupe_key === first.dedupe_key && rows[0].status === first.status && rows[0].payload.region === NB)
  const onTo = (await resolveRecipients(admin, rows[1], 'pm_request_created')).map(r => r.email.toLowerCase())
  check('pm: the notice goes to the new region only', rows[1].payload.region === ON
    && onTo.includes(onMember.member_email) && !onTo.includes(nbMember.member_email))
  check('pm: outbox rows hold no address', !JSON.stringify(rows).includes('@'))

  // A move back is a new notice, not swallowed; a repeat sync adds nothing
  await setPlanRegion(NB)
  await syncPmRequest(admin, hireId, actor)
  rows = await notices()
  check('pm: moving back to a region is not swallowed by the dedupe key', rows.length === 3 && rows[2].payload.region === NB)
  await syncPmRequest(admin, hireId, actor)
  check('pm: syncing again changes nothing', (await notices()).length === 3)

  // Team members only see their own region
  const seen = async (region: typeof NB | typeof ON, memberId: string) => ({
    one:  !!(await pmRequestInRegion(admin, region, hireId)),
    list: ((await pmRequestsInRegion(admin, { region, memberId, tab: 'open', limit: 100, offset: 0 })).data ?? []).some(r => r.newhire_id === hireId),
  })
  const nbSeesNb = await seen(NB, nbMember.id)
  const onSeesNb = await seen(ON, onMember.id)
  check('pm: NB member sees an NB request (detail and Open list)', nbSeesNb.one && nbSeesNb.list)
  check('pm: Ontario member cannot see an NB request', !onSeesNb.one && !onSeesNb.list)

  // Claimed stays and flags, with no notice
  await admin.from('pm_requests').update({ status: 'claimed', claimed_by: nbMember.id, claimed_at: new Date().toISOString() }).eq('newhire_id', hireId)
  await setPlanRegion(ON)
  const held = await syncPmRequest(admin, hireId, actor)
  req = await request()
  check('pm: claimed request stays where it is, still claimed', held === 'claimed' && req?.region === NB && req?.claimed_by === nbMember.id)
  check('pm: claimed request queues no notice', (await notices()).length === 3)
  const warnings = pmRegionWarnings(req, ON, 1)
  check('pm: HR is warned the plan and request no longer match', warnings.length === 1 && warnings[0].includes(ON) && warnings[0].includes(NB))
  check('pm: held-in-other-region is detected for the audit', await pmHeldInOtherRegion(admin, hireId, ON))

  // Released: it can move now
  await admin.from('pm_requests').update({ status: 'open', claimed_by: null, claimed_at: null }).eq('newhire_id', hireId)
  await syncPmRequest(admin, hireId, actor)
  req = await request()
  check('pm: after release the request moves to the plan\'s region', req?.region === ON && (await notices()).length === 4)
  const nbSeesOn = await seen(NB, nbMember.id)
  const onSeesOn = await seen(ON, onMember.id)
  check('pm: NB member cannot see an Ontario request', !nbSeesOn.one && !nbSeesOn.list)
  check('pm: Ontario member sees an Ontario request', onSeesOn.one && onSeesOn.list)

  // Done never moves
  await admin.from('pm_requests').update({ status: 'done', completed_by: onMember.id, completed_at: new Date().toISOString() }).eq('newhire_id', hireId)
  await setPlanRegion(NB)
  check('pm: a done request never moves', await syncPmRequest(admin, hireId, actor) === 'done' && (await request())?.region === ON)

  // Empty team
  check('pm: empty team warns HR', pmRegionWarnings({ status: 'open', region: NB }, NB, 0).includes(`No active team for ${NB}`))
  check('pm: a team with members does not warn', pmRegionWarnings({ status: 'open', region: NB }, NB, 1).length === 0)

  // Plan validation: required, and only from the shared list
  const plan = (project_region: string) => ({ action: 'submit', plan: {
    ...EMPTY_PLAN, clearance_type: 'pspc_rcmp', project_number: 'P1', project_region,
    schedule_wk1_2: 'a', schedule_wk2_3: 'a', schedule_wk3_4: 'a', schedule_month2: 'a', schedule_month3: 'a',
  } })
  const regionError = (body: unknown) => {
    const r = PlanPutSchema.safeParse(body)
    return r.success ? null : fieldErrors(r.error).project_region ?? null
  }
  check('plan: a listed region is accepted', regionError(plan(NB)) === null && PlanPutSchema.safeParse(plan(NB)).success)
  check('plan: missing region is rejected with a clear message', regionError(plan('')) === 'Choose the project region.')
  check('plan: free text is rejected', ['new brunswick', 'New Brunswick ', 'NB', 'Quebec'].every(v => regionError(plan(v)) === 'Choose the project region from the list.'))
  check('plan: free text is rejected on a draft too', !PlanPutSchema.safeParse({ ...plan('NB'), action: 'draft' }).success)

  // Greeting
  check('greeting: team name is shown whole', pmGreetingName('New Brunswick Team') === 'New Brunswick Team' && pmGreetingName('New Brunswick') === 'New Brunswick')
  check('greeting: a person gets their first name', pmGreetingName('Jane Doe') === 'Jane')
}

// ── Phase 2 (Nov 23): the missing notices ──
// 2. HR sending the clearance form back emails the hire and HR (once per send-back, never the reason).
// 3. A hire resubmitting a sent-back form emails HR once, even on a double click; reminders stop.
// 4. Every equipment task confirmed emails HR once: item, confirmer, Toronto date.
// Contents are checked on the exact message the dispatcher builds (a capturing sender; nothing is
// sent). Items 2 to 4 go through the real routes, so they need the app running in console mode.

type Captured = { recipients: string[]; subject: string; html: string; text: string }

// Runs the real dispatcher on these rows with a sender that only records the message
async function capture(ids: string[]): Promise<Captured[]> {
  const out: Captured[] = []
  await admin.from('notification_outbox').update({ send_after: dueNow() }).in('id', ids)
  await dispatchNotifications({
    onlyIds: ids, limit: ids.length,
    deps: { send: async (msg: NoticeMessage) => {
      out.push({ recipients: msg.recipients.map(r => r.toLowerCase()), subject: msg.subject, html: msg.html, text: msg.text })
      return { outcome: 'sent' }
    } },
  })
  return out
}

const outboxFor = async (hireId: string, template: string) => (await admin.from('notification_outbox')
  .select('id, audience, payload, dedupe_key, status').eq('newhire_id', hireId).eq('template', template)
  .order('created_at', { ascending: true })).data ?? []

// A valid test SIN (checksum ok, starts with 1): never a real number, never printed
function testSin(): string {
  for (let n = 10000000; n < 10010000; n++) {
    for (let c = 0; c <= 9; c++) {
      const s = `1${String(n).slice(1)}${c}`
      if (sinChecksumValid(s)) return s
    }
  }
  throw new Error('no test SIN')
}

async function testPhase2(manager: { id: string }) {
  const hrEmails = hrNotifyEmails().map(e => e.toLowerCase()).sort()
  const NAME = `Selftest Phasetwo ${runId}`

  // A temporary hire with a PSPC & RCMP plan
  const { data: h, error: hErr } = await admin.auth.admin.createUser({
    email: `selftest-p2-${runId}@example.com`, password: randomBytes(32).toString('base64url'), email_confirm: true,
    app_metadata: { role: 'newhire', roles: ['newhire'] }, user_metadata: { full_name: NAME },
  })
  if (hErr || !h.user) throw new Error('could not create the phase 2 test hire')
  tempUserIds.push(h.user.id)
  const hireId = h.user.id
  await admin.from('profiles').update({ role: 'newhire', roles: ['newhire'], full_name: NAME, region: 'Ontario' }).eq('id', hireId)

  // ── These go through the real routes, so they need the running app ──
  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
    console.log('INFO  the app is not running: clearance, resubmission and equipment route checks skipped (start it and run again)')
    return
  }

  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  async function cookieFor(id: string, email: string, password: string, otp: boolean): Promise<string> {
    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const { data: signedIn } = await anon.auth.signInWithPassword({ email, password })
    if (!signedIn.session) throw new Error('could not sign in a test account')
    const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
    const chunks = value.match(/.{1,3180}/g) ?? []
    return [
      ...(chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)),
      ...(otp ? [`${OTP_SESSION_COOKIE}=${await signOtpSession(id)}`] : []),
    ].join('; ')
  }
  async function account(role: 'hr' | 'stakeholder', label: string, fullName: string) {
    const email = `selftest-p2-${label}-${runId}@example.com`
    const password = randomBytes(24).toString('base64url')
    const { data: u, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { role, roles: [role] }, user_metadata: { full_name: fullName },
    })
    if (error || !u.user) throw new Error('could not create a test account')
    tempUserIds.push(u.user.id)
    await admin.from('profiles').update({ role, roles: [role], full_name: fullName }).eq('id', u.user.id)
    return { id: u.user.id, cookie: await cookieFor(u.user.id, email, password, true) }
  }
  // The hire signs in with a password set here (newhire sessions carry no otp_session)
  const hirePassword = randomBytes(24).toString('base64url')
  await admin.auth.admin.updateUserById(hireId, { password: hirePassword })
  const hireCookie = await cookieFor(hireId, `selftest-p2-${runId}@example.com`, hirePassword, false)
  const hr = await account('hr', 'hr', `Selftest Hrperson ${runId}`)
  const STAKE_NAME = `Selftest Confirmer ${runId}`
  const stake = await account('stakeholder', 'st', STAKE_NAME)
  const send = (path: string, method: 'POST' | 'PATCH', body: unknown, cookie: string) => fetch(`${base}${path}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body),
  })

  // ── 2. HR sends the clearance form back ──
  const REASON = `Selftest reason ${runId} never emailed`
  await admin.from('manager_plans').insert({ newhire_id: hireId, manager_id: manager.id, status: 'submitted', clearance_type: 'rcmp' })
  await admin.from('clearance_info').insert({
    user_id: hireId, form_status: 'review', submitted_at: new Date().toISOString(), rcmp_path: `${hireId}/selftest-rcmp.pdf`, rcmp_review: 'pending',
  } as never)
  const reject = () => send(`/api/hr/hires/${hireId}/clearance/review`, 'POST', { kind: 'rcmp', action: 'reject', reason: REASON }, hr.cookie)
  const [r1, r2] = await Promise.all([reject(), reject()])   // a double click
  check('clearance: a double-clicked reject saves once (one 200, one 409)', [r1.status, r2.status].sort().join() === '200,409')
  const toHire = await outboxFor(hireId, 'clearance_changes_needed')
  const toHr   = await outboxFor(hireId, 'clearance_rejected')
  check('clearance: the hire is emailed once, HR once', toHire.length === 1 && toHr.length === 1
    && toHire[0].audience.join() === 'hire' && toHr[0].audience.join() === 'hr')
  check('clearance: neither queued row holds the reason', !JSON.stringify([...toHire, ...toHr]).includes('Selftest reason'))
  const again = await reject()   // already sent back: rejecting again adds nothing
  check('clearance: rejecting again while it is sent back adds no email', again.status === 200
    && (await outboxFor(hireId, 'clearance_changes_needed')).length === 1 && (await outboxFor(hireId, 'clearance_rejected')).length === 1)
  const cm = await capture([toHire[0].id, toHr[0].id])
  const hireMsg = cm.find(m => m.subject === 'Your security clearance form needs changes')
  const hrMsg   = cm.find(m => m.subject.startsWith('Clearance form sent back'))
  check('clearance: the hire\'s email goes to the hire only', !!hireMsg && hireMsg.recipients.length === 1 && hireMsg.recipients[0] === `selftest-p2-${runId}@example.com`)
  check('clearance: HR\'s email goes to the HR addresses only', !!hrMsg && hrMsg.recipients.slice().sort().join() === hrEmails.join())
  check('clearance: neither email carries the reason', cm.length === 2 && cm.every(m => !m.html.includes('Selftest reason') && !m.text.includes('Selftest reason')))
  check('clearance: links go to the hire\'s clearance form and HR\'s clearance tab',
    !!hireMsg?.text.includes('/newhire/forms/clearance') && !!hrMsg?.text.includes(`/hr/newhire/${hireId}?tab=clearance`))

  // Clearance resubmitted after a send-back: the route's call, and the helper's once-only behaviour
  const clearanceRoute = readFileSync('app/api/forms/clearance/route.ts', 'utf8')
  check('clearance: the clearance form route emails HR on a resubmission after a send-back',
    /existing\?\.form_status === 'flagged'[\s\S]{0,200}afterResubmit\(admin, user\.id, 'clearance', `clearance:\$\{existing\.updated_at\}`\)/.test(clearanceRoute))
  const v = `clearance:selftest-${runId}`
  const once = await Promise.all([afterResubmit(admin, hireId, 'clearance', v), afterResubmit(admin, hireId, 'clearance', v)])
  check('clearance: a resubmission notice is queued once for one send-back', once.filter(Boolean).length === 1
    && (await outboxFor(hireId, 'form_resubmitted')).filter(r => r.dedupe_key.endsWith(v)).length === 1)

  // ── 3. A sent-back form resubmitted (SIN), double-clicked ──
  const sin = testSin()
  const submitSin = () => send('/api/forms/sin', 'POST', { sin }, hireCookie)
  check('resubmit: the first SIN submission is accepted', (await submitSin()).status === 200)
  const resubmittedBefore = (await outboxFor(hireId, 'form_resubmitted')).length
  check('resubmit: a first submission (never sent back) emails nobody', resubmittedBefore === 1)   // only the clearance one above
  await applyFormStatus(admin, hireId, 'sin', 'flagged', REASON, hr.id, 'HR')
  const flaggedSnap = (await loadSnapshot(admin, { hireIds: [hireId] })).hires.find(x => x.id === hireId)
  check('resubmit: while sent back, the hire is due flagged-form reminders', !!flaggedSnap?.flagged.some(f => f.form === 'sin')
    && (await hireReminderState(admin, hireId)).flagged.includes('sin'))
  const [s1, s2] = await Promise.all([submitSin(), submitSin()])   // the double click
  check('resubmit: both clicks are accepted', s1.status === 200 && s2.status === 200)
  const sinRows = (await outboxFor(hireId, 'form_resubmitted')).filter(r => (r.payload as { section?: string }).section === 'sin')
  check('resubmit: a double click sends ONE email to HR', sinRows.length === 1 && sinRows[0].audience.join() === 'hr')
  check('resubmit: the queued row holds the section only', JSON.stringify(sinRows[0]?.payload) === '{"section":"sin"}')
  check('resubmit: one audit entry for the resubmission', ((await admin.from('audit_log').select('message').eq('user_id', hireId)).data ?? [])
    .filter(a => a.message.includes('resubmitted SIN after it was sent back')).length === 1)
  const afterSnap = (await loadSnapshot(admin, { hireIds: [hireId] })).hires.find(x => x.id === hireId)
  check('resubmit: flagged-form reminders stop once it is resubmitted (planned and at send time)',
    !afterSnap?.flagged.some(f => f.form === 'sin') && !(await hireReminderState(admin, hireId)).flagged.includes('sin'))
  await submitSin()
  check('resubmit: saving again while in review adds nothing', (await outboxFor(hireId, 'form_resubmitted')).filter(r => (r.payload as { section?: string }).section === 'sin').length === 1)
  await applyFormStatus(admin, hireId, 'sin', 'flagged', REASON, hr.id, 'HR')
  await submitSin()
  check('resubmit: the next send-back and fix emails HR again', (await outboxFor(hireId, 'form_resubmitted')).filter(r => (r.payload as { section?: string }).section === 'sin').length === 2)
  const [rm] = await capture([sinRows[0].id])
  check('resubmit: "[Hire name] resubmitted [form name]" to HR only', !!rm && rm.subject === `${NAME} resubmitted SIN` && rm.recipients.slice().sort().join() === hrEmails.join())
  check('resubmit: links to the hire\'s HR page', !!rm?.text.includes(`/hr/newhire/${hireId}`))
  check('resubmit: no SIN digits or reason anywhere in the email', !!rm && ![rm.subject, rm.html, rm.text].some(t => t.includes(sin) || t.includes('Selftest reason')))

  // ── 4. Equipment confirmed by a stakeholder, double-clicked, with a note ──
  const NOTE = `Selftest private note ${runId}`
  const { data: task } = await admin.from('stakeholder_tasks').insert({
    newhire_id: hireId, assigned_to: stake.id, task_key: 'laptop', task_name: 'Laptop / Computer', status: 'pending', task_details: null, confirmed_at: null,
  }).select('id').single()
  if (!task) throw new Error('could not create the test task')
  const confirm = () => send(`/api/stakeholder/tasks/${task.id}`, 'PATCH', { note: NOTE }, stake.cookie)
  const [c1, c2] = await Promise.all([confirm(), confirm()])
  check('equipment: a double-clicked confirm saves once (one 200, one 409)', [c1.status, c2.status].sort().join() === '200,409')
  const eq = await outboxFor(hireId, 'equipment_confirmed')
  check('equipment: HR is emailed exactly once for the item', eq.length === 1 && eq[0].audience.join() === 'hr')
  check('equipment: the queued row holds ids only', JSON.stringify(eq[0]?.payload) === JSON.stringify({ taskId: task.id, confirmedBy: stake.id }))
  check('equipment: one audit entry, the item label only', ((await admin.from('audit_log').select('message').eq('user_id', hireId)).data ?? [])
    .filter(a => a.message === '<strong>Stakeholder</strong> confirmed Laptop / Computer').length === 1)
  const { data: confirmedTask } = await admin.from('stakeholder_tasks').select('confirmed_at').eq('id', task.id).single()
  const day = formatCalendarDate(torontoDate(confirmedTask!.confirmed_at!), 'long')
  const [em] = await capture([eq[0].id])
  check('equipment: "[Hire]: [item] confirmed by [person] on [date]" (Toronto calendar date)',
    !!em && em.subject === `${NAME}: Laptop / Computer confirmed by ${STAKE_NAME} on ${day}`)
  check('equipment: to HR only, linking to the hire\'s equipment tab', !!em && em.recipients.slice().sort().join() === hrEmails.join()
    && em.text.includes(`/hr/newhire/${hireId}?tab=equipment`))
  check('equipment: the confirmer\'s note never appears', !!em && ![em.subject, em.html, em.text].some(t => t.includes('Selftest private note')))

  // No address in any phase 2 outbox row
  const all = (await admin.from('notification_outbox').select('payload, dedupe_key').eq('newhire_id', hireId)).data ?? []
  check('phase 2: no queued row holds an address, a name, a reason or a note',
    !JSON.stringify(all).includes('@') && !JSON.stringify(all).includes('Selftest '))
}

// ── Phase 4 (Nov 23): HR equipment confirmation by the named HR confirmers ──
// Two temporary "named confirmers" stand in for Kavi and Charmaine through TEST_HR_CONFIRMER_EMAILS
// (honoured outside production only, and only for @example.com addresses). The dev server must be
// started with the same value, or the route checks are skipped with a note.
const TEST_CONFIRMERS = ['selftest-hrconfirm-a@example.com', 'selftest-hrconfirm-b@example.com']

async function testPhase4() {
  // Pure rules
  check('hr confirm: the four HR-confirmed items', HR_CONFIRM_ITEMS.join() === 'phone,training,benefits,timesheet')
  check('hr confirm: only Kavi and Charmaine (case-insensitive), never hr@ or a stakeholder',
    isHrConfirmerEmail('KJegatheesan@aemltd.com') && isHrConfirmerEmail('ccamannong@AEMLTD.com')
    && !isHrConfirmerEmail('hr@aemltd.com') && !isHrConfirmerEmail('melement@aemltd.com') && !isHrConfirmerEmail(''))
  const env = process.env as Record<string, string | undefined>
  const savedList = env.TEST_HR_CONFIRMER_EMAILS
  env.TEST_HR_CONFIRMER_EMAILS = `${TEST_CONFIRMERS.join(',')},someone@aemltd.com`
  check('hr confirm: the test list accepts @example.com addresses only', isHrConfirmerEmail(TEST_CONFIRMERS[0]) && !isHrConfirmerEmail('someone@aemltd.com'))
  const savedNodeEnv = env.NODE_ENV
  env.NODE_ENV = 'production'
  check('hr confirm: the test list is ignored in production', !isHrConfirmerEmail(TEST_CONFIRMERS[0]))
  env.NODE_ENV = savedNodeEnv
  env.TEST_HR_CONFIRMER_EMAILS = TEST_CONFIRMERS.join(',')
  const stakeRoute = readFileSync('app/api/stakeholder/tasks/route.ts', 'utf8')
  check('stakeholder portal: HR-confirmed items are never listed', /\.not\('task_key', 'in', `\(\$\{HR_CONFIRM_ITEMS\.join\(','\)\}\)`\)/.test(stakeRoute))
  check('both routes use the one confirm function',
    /confirmEquipmentTask\(/.test(readFileSync('app/api/stakeholder/tasks/[taskId]/route.ts', 'utf8'))
    && /confirmEquipmentTask\(/.test(readFileSync('app/api/hr/hires/[id]/equipment/confirm/route.ts', 'utf8')))

  try {
    const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
    try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
      console.log('INFO  the app is not running: HR confirmation route checks skipped (start it and run again)')
      return
    }

    // Leftovers from an interrupted run
    for (const email of TEST_CONFIRMERS) {
      const { data: old } = await admin.from('profiles').select('id').eq('aem_email', email)
      for (const o of old ?? []) await admin.auth.admin.deleteUser(o.id)
    }

    const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
    async function account(roles: string[], email: string, fullName: string) {
      const password = randomBytes(24).toString('base64url')
      const { data: u, error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true, app_metadata: { role: roles[0], roles }, user_metadata: { full_name: fullName },
      })
      if (error || !u.user) throw new Error('could not create a test account')
      tempUserIds.push(u.user.id)
      await admin.from('profiles').update({ role: roles[0] as 'hr', roles: roles as ('hr')[], full_name: fullName }).eq('id', u.user.id)
      const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
      const { data: signedIn } = await anon.auth.signInWithPassword({ email, password })
      if (!signedIn.session) throw new Error('could not sign in a test account')
      const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
      const chunks = value.match(/.{1,3180}/g) ?? []
      const cookie = [
        ...(chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)),
        `${OTP_SESSION_COOKIE}=${await signOtpSession(u.user.id)}`,
      ].join('; ')
      return { id: u.user.id, cookie, name: fullName }
    }

    const NAME = `Selftest Phasefour ${runId}`
    const { data: h } = await admin.auth.admin.createUser({
      email: `selftest-p4-${runId}@example.com`, password: randomBytes(32).toString('base64url'), email_confirm: true,
      app_metadata: { role: 'newhire', roles: ['newhire'] }, user_metadata: { full_name: NAME },
    })
    if (!h.user) throw new Error('could not create the phase 4 hire')
    tempUserIds.push(h.user.id)
    const hireId = h.user.id
    await admin.from('profiles').update({ role: 'newhire', roles: ['newhire'], full_name: NAME }).eq('id', hireId)

    // Confirmer A also holds the stakeholder role, to prove the stakeholder portal never shows the items
    const confA = await account(['hr', 'stakeholder'], TEST_CONFIRMERS[0], `Selftest Confirmer A ${runId}`)
    const confB = await account(['hr'], TEST_CONFIRMERS[1], `Selftest Confirmer B ${runId}`)
    const otherHr = await account(['hr'], `selftest-p4-hr-${runId}@example.com`, `Selftest Otherhr ${runId}`)
    const stake = await account(['stakeholder'], `selftest-p4-st-${runId}@example.com`, `Selftest Stakeholder ${runId}`)
    const call = (path: string, method: string, body: unknown, cookie?: string) => fetch(`${base}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const tasksAs = async (cookie: string) => (await call(`/api/hr/hires/${hireId}/stakeholder-tasks`, 'GET', undefined, cookie)).json()

    const probe = await tasksAs(confA.cookie)
    if (probe.can_confirm !== true) {
      console.log(`INFO  the dev server does not have TEST_HR_CONFIRMER_EMAILS=${TEST_CONFIRMERS.join(',')}: HR confirmation route checks skipped (restart it with that variable)`)
      return
    }

    // HR (any HR user) saves Phone and Safety Training: one task per item, one notice to the confirmers
    const notify = () => call(`/api/hr/hires/${hireId}/equipment/notify`, 'POST', { newlyCheckedItems: ['phone', 'training'] }, otherHr.cookie)
    const n1 = await (await notify()).json()
    const n2 = await (await notify()).json()
    const { data: rows } = await admin.from('stakeholder_tasks').select('id, task_key, status, assigned_to').eq('newhire_id', hireId)
    check('hr tasks: one task per item, saving again adds none', n1.tasksCreated === 2 && n2.tasksCreated === 0
      && (rows ?? []).length === 2 && ['phone', 'training'].every(k => (rows ?? []).filter(r => r.task_key === k).length === 1))
    const phone = rows!.find(r => r.task_key === 'phone')!
    const training = rows!.find(r => r.task_key === 'training')!
    const notices = await outboxFor(hireId, 'hr_equipment_tasks_created')
    check('hr tasks: one notice, to the named HR confirmers', notices.length === 1 && notices[0].audience.join() === 'hr_confirmers')
    const [tm] = await capture(notices.map(r => r.id))
    check('hr tasks: the notice goes to both confirmers, not to other HR users',
      !!tm && TEST_CONFIRMERS.every(e => tm.recipients.includes(e)) && !tm.recipients.includes(`selftest-p4-hr-${runId}@example.com`))
    check('hr tasks: the email links to the hire\'s HR Equipment tab, not the stakeholder portal',
      !!tm && tm.text.includes(`/hr/newhire/${hireId}?tab=equipment`) && !tm.text.includes('/stakeholder/'))

    // Who may confirm
    const confirm = (taskId: string, cookie?: string, note?: string) => call(`/api/hr/hires/${hireId}/equipment/confirm`, 'POST', { taskId, ...(note ? { note } : {}) }, cookie)
    check('hr confirm: no session → 401', (await confirm(phone.id)).status === 401)
    check('hr confirm: a stakeholder → 403', (await confirm(phone.id, stake.cookie)).status === 403)
    check('hr confirm: another HR user (like the shared hr@) is refused (403)', (await confirm(phone.id, otherHr.cookie)).status === 403)
    check('hr confirm: other HR users see it read-only (can_confirm false)', (await tasksAs(otherHr.cookie)).can_confirm === false)
    check('hr confirm: still pending after the refusals', (await admin.from('stakeholder_tasks').select('status').eq('id', phone.id).single()).data?.status === 'pending')
    check('hr confirm: unknown fields refused (strict body)', (await call(`/api/hr/hires/${hireId}/equipment/confirm`, 'POST', { taskId: phone.id, confirmedBy: otherHr.id }, confA.cookie)).status === 400)
    check('stakeholder portal: an HR-confirmed item cannot be confirmed there', (await call(`/api/stakeholder/tasks/${phone.id}`, 'PATCH', {}, confA.cookie)).status === 403)

    // Confirmer A double-clicks; then B tries the same item
    const NOTE = `Selftest hr note ${runId}`
    const [c1, c2] = await Promise.all([confirm(phone.id, confA.cookie, NOTE), confirm(phone.id, confA.cookie, NOTE)])
    check('hr confirm: a double click confirms once (one 200, one 409)', [c1.status, c2.status].sort().join() === '200,409')
    check('hr confirm: the other confirmer finds it already confirmed (409)', (await confirm(phone.id, confB.cookie)).status === 409)
    const bView = (await tasksAs(confB.cookie)).tasks as { id: string; status: string; confirmed_by_name: string | null; hr_confirm: boolean }[]
    check('hr confirm: the other confirmer no longer sees it pending, and sees who confirmed',
      bView.find(t => t.id === phone.id)?.status === 'confirmed' && bView.find(t => t.id === phone.id)?.hr_confirm === true)
    const { data: col } = await admin.from('stakeholder_tasks').select('confirmed_by').eq('id', phone.id).maybeSingle()
    if (col === null) console.log('INFO  stakeholder_tasks.confirmed_by is missing: run the Phase 4 SQL, then "who confirmed" is stored')
    else check('hr confirm: confirmed_by records the person', (col as { confirmed_by: string | null }).confirmed_by === confA.id
      && bView.find(t => t.id === phone.id)?.confirmed_by_name === confA.name)
    check('hr confirm: either person can confirm (B confirms Safety Training)', (await confirm(training.id, confB.cookie)).status === 200)

    // Audit: the real person and the time, once each, never the note
    const { data: audits } = await admin.from('audit_log').select('message, performed_by, created_at').eq('user_id', hireId)
    const phoneAudits = (audits ?? []).filter(a => a.message === `<strong>${confA.name} (HR)</strong> confirmed Mobile Phone`)
    check('hr confirm: one audit entry naming who (and when)', phoneAudits.length === 1 && phoneAudits[0].performed_by === confA.id && !!phoneAudits[0].created_at)
    check('hr confirm: B\'s confirmation names B', (audits ?? []).some(a => a.message === `<strong>${confB.name} (HR)</strong> confirmed Safety Training` && a.performed_by === confB.id))
    check('hr confirm: the note is never in the audit', !(audits ?? []).some(a => a.message.includes('Selftest hr note')))

    // The Phase 2 email to HR, naming the confirmer
    const eq = await outboxFor(hireId, 'equipment_confirmed')
    check('hr confirm: one "item confirmed" email per item', eq.length === 2)
    const { data: phoneRow } = await admin.from('stakeholder_tasks').select('confirmed_at').eq('id', phone.id).single()
    const day = formatCalendarDate(torontoDate(phoneRow!.confirmed_at!), 'long')
    const mails = await capture(eq.map(r => r.id))
    check('hr confirm: "[Hire]: [item] confirmed by [person] on [date]" with the HR person\'s name',
      mails.some(m => m.subject === `${NAME}: Mobile Phone confirmed by ${confA.name} on ${day}`))
    check('hr confirm: the note never appears in the email', mails.every(m => !m.html.includes('Selftest hr note') && !m.text.includes('Selftest hr note')))

    // No leftover in the stakeholder portal (A also holds the stakeholder role)
    const portal = await (await call('/api/stakeholder/tasks', 'GET', undefined, confA.cookie)).json()
    check('stakeholder portal: no HR-confirmed task shows there', !JSON.stringify(portal).includes(phone.id) && !JSON.stringify(portal).includes(training.id))

    // Reminders: no personal stakeholder reminder for these (they stay in HR's digest)
    const snap = await loadSnapshot(admin, { hireIds: [hireId] })
    check('reminders: HR-confirmed tasks are marked, so they never get a stakeholder reminder',
      snap.tasks.filter(t => t.hireId === hireId).every(t => t.hrConfirm === true))
  } finally {
    if (savedList === undefined) delete env.TEST_HR_CONFIRMER_EMAILS; else env.TEST_HR_CONFIRMER_EMAILS = savedList
  }
}

// Outbox cleanup and HR's "Clear dead notifications". Every delete here is limited to this run's
// own rows (onlyIds); the real cleanup and the real clear are never run against other data.
async function testCleanup() {
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()
  const old = OUTBOX_RETENTION_DAYS.sent + 10
  const rows: Record<string, string> = {}
  const setup: [string, string, number][] = [
    ['queued-old', 'queued', old], ['sending-old', 'sending', old], ['failed-old', 'failed', old],
    ['sent-recent', 'sent', 2], ['sent-old', 'sent', old], ['dead-recent', 'dead', 2], ['dead-old', 'dead', old],
  ]
  for (const [label, status, age] of setup) {
    rows[label] = await makeRow(`cleanup-${label}`)
    await admin.from('notification_outbox').update({ status: status as 'sent', updated_at: daysAgo(age) }).eq('id', rows[label])
  }
  const ids = Object.values(rows)
  const exists = async (label: string) => !!(await admin.from('notification_outbox').select('id').eq('id', rows[label]).maybeSingle()).data

  const dry = await purgeOldNotifications(admin, { apply: false, onlyIds: ids })
  check('cleanup: dry run counts old sent and dead rows only, deletes nothing', dry.sent === 1 && dry.dead === 1 && (await Promise.all(Object.keys(rows).map(exists))).every(Boolean))

  const purged = await purgeOldNotifications(admin, { apply: true, onlyIds: ids })
  check('cleanup: older sent and dead rows are purged', purged.sent === 1 && purged.dead === 1 && !(await exists('sent-old')) && !(await exists('dead-old')))
  check('cleanup: queued, sending, failed and recent sent rows are untouched', await exists('queued-old') && await exists('sending-old')
    && await exists('failed-old') && await exists('sent-recent') && await exists('dead-recent'))

  // No duplicate after a purge: the same event and version is refused, though its row is gone
  const again = await queueNotification({ template: 'onboarding_complete', hireId: null, payload: {}, version: `selftest-${runId}-cleanup-sent-old` })
  const { count: reborn } = await admin.from('notification_outbox').select('id', { count: 'exact', head: true }).like('dedupe_key', `%:selftest-${runId}-cleanup-sent-old`)
  check('cleanup: a purged event can never be queued (or sent) again', again === false && reborn === 0)
  const { count: keyKept } = await admin.from('notification_keys').select('dedupe_key', { count: 'exact', head: true }).like('dedupe_key', `%:selftest-${runId}-cleanup-sent-old`)
  check('cleanup: the dedupe key is kept, with no address or content', keyKept === 1)

  // HR clear: dead rows only, any age
  const cleared = await clearDeadNotifications(admin, { apply: true, onlyIds: ids })
  check('clear dead: only dead rows are deleted', cleared === 1 && !(await exists('dead-recent'))
    && await exists('queued-old') && await exists('sending-old') && await exists('failed-old') && await exists('sent-recent'))

  // Audit messages: counts and fixed words only
  const m1 = cleanupAuditMessage({ sent: 12, dead: 3 })
  const m2 = clearDeadAuditMessage(4)
  check('audit: cleanup and clear messages carry counts only', m1.includes('12 sent') && m1.includes('3 dead') && m2.includes('cleared 4 dead')
    && ![m1, m2].some(m => m.includes('@') || /[0-9a-f]{8}-[0-9a-f]{4}/i.test(m)))

  // Cleanup route: secret checks (never called with the right secret: it would clean real rows)
  const env = process.env as Record<string, string | undefined>
  const savedSecret = env.CRON_SECRET
  try {
    const url = 'http://localhost/api/cron/cleanup-notifications'
    env.CRON_SECRET = randomBytes(32).toString('hex')
    check('cleanup cron: no secret → 401', (await cleanupGET(new Request(url))).status === 401)
    check('cleanup cron: wrong secret → 401', (await cleanupGET(new Request(url, { headers: { Authorization: `Bearer ${randomBytes(32).toString('hex')}` } }))).status === 401)
    env.CRON_SECRET = 'short-secret'
    check('cleanup cron: a short CRON_SECRET refuses even the matching header', (await cleanupGET(new Request(url, { headers: { Authorization: 'Bearer short-secret' } }))).status === 401)
  } finally {
    if (savedSecret === undefined) delete env.CRON_SECRET
    else env.CRON_SECRET = savedSecret
  }

  await testClearDeadRefusedForNonHr(ids)
  created.push(...ids.filter(id => !created.includes(id)))
}

// A real HTTP call to the running app (TEST_BASE_URL, default http://localhost:3000): a signed-in
// stakeholder with a valid one-time-code session is refused, and so is a caller with no session.
// Skipped (INFO) when the app is not running.
async function testClearDeadRefusedForNonHr(ids: string[]) {
  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try {
    await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) })
  } catch {
    console.log('INFO  the app is not running: the non-HR clear test was skipped (start it and run again)')
    return
  }
  const deadId = await makeRow('cleanup-http-dead')
  ids.push(deadId)
  await admin.from('notification_outbox').update({ status: 'dead' }).eq('id', deadId)

  const password = randomBytes(24).toString('base64url')
  const { data: u, error } = await admin.auth.admin.createUser({
    email: `selftest-stake-${runId}@example.com`, password, email_confirm: true,
    app_metadata: { role: 'stakeholder', roles: ['stakeholder'] },
  })
  if (error || !u.user) throw new Error('could not create the test stakeholder')
  tempUserIds.push(u.user.id)
  await admin.from('profiles').update({ role: 'stakeholder', roles: ['stakeholder'] }).eq('id', u.user.id)

  const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
  const { data: signedIn } = await anon.auth.signInWithPassword({ email: `selftest-stake-${runId}@example.com`, password })
  if (!signedIn.session) throw new Error('could not sign in the test stakeholder')

  // The same cookies the app sets: the Supabase session (base64, in chunks) and a valid otp_session
  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
  const chunks = value.match(/.{1,3180}/g) ?? []
  const cookie = [
    ...(chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)),
    `${OTP_SESSION_COOKIE}=${await signOtpSession(u.user.id)}`,
  ].join('; ')

  const post = (headers: Record<string, string>) => fetch(`${base}/api/hr/outbox/clear-dead`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ confirm: true }),
  })
  const noSession = await post({})
  const stakeholder = await post({ Cookie: cookie })
  const stillThere = !!(await admin.from('notification_outbox').select('id').eq('id', deadId).maybeSingle()).data
  check('clear dead: no session → 401', noSession.status === 401)
  check('clear dead: a signed-in non-HR user is refused (403) and nothing is deleted', stakeholder.status === 403 && stillThere)
}

main()
  .catch(e => { failed++; console.error(`FAIL  the test run stopped early: ${e instanceof Error ? e.message : 'unknown'}`) })
  .finally(async () => {
    if (created.length) await admin.from('notification_outbox').delete().in('id', created)
    // Deleting the hire removes its profile, plan, request, notices and audit entries; the team rows
    // can only go once the request that references them is gone
    if (tempHireId) await admin.auth.admin.deleteUser(tempHireId)
    if (tempTeamIds.length) await admin.from('region_teams').delete().in('id', tempTeamIds)
    for (const id of tempUserIds) await admin.auth.admin.deleteUser(id)
    // This run's dedupe keys (the ledger is permanent for real notifications, not for test rows)
    await admin.from('notification_keys').delete().like('dedupe_key', `%selftest-${runId}%`)
    console.log(`\n${passed} passed, ${failed} failed. Test rows removed: ${created.length}, temporary hire: ${tempHireId ? 1 : 0}, temporary team rows: ${tempTeamIds.length}`)
    process.exit(failed ? 1 : 0)
  })
