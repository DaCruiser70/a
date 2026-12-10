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
import { hireReminderState, loadReminderView } from '../lib/reminders-render'
import { DailyReminderPayloadSchema } from '../lib/reminder-payload'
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
import { DayOneNoteSchema } from '../lib/day-one'
import { encrypt } from '../lib/encrypt'
import { mailConfig, mailerCanDeliver, planNotice, graphMessage, sendNotice, type NoticeHooks, type NoticeMessage, type NoticeResult } from '../lib/mailer'
import { noticeEmail, revealCodeEmail } from '../lib/email-templates'
import { hashRevealCode } from '../lib/reveal-server'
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
  await testPhase5()
  await testPhase6()
  await testPayroll()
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
  // Two outcomes are both correct, depending on timing: the two requests overlap (the updated_at guard
  // refuses the second: 200 + 409), or the second reads the row after the first saved and finds it
  // already sent back (200 + 200, the same as "rejecting again" below). Either way the emails go once,
  // which the next check holds strictly.
  const pair = [r1.status, r2.status].sort().join()
  check('clearance: a double-clicked reject never fails (200 + 409, or 200 + 200 when the second saw it sent back)', pair === '200,409' || pair === '200,200')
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

// ── Phase 5 (Nov 23): Day One moves from the manager to HR ──
// HR writes Day One; the hire's own manager reads it and appends notes; everyone else is refused.
// One email per submit or change (a double click sends one), with a link only. Route checks need the
// app running and 20261126_day_one.sql run; otherwise they are skipped with a note.
async function testPhase5() {
  // Pure: Day One is gone from the manager form, its schema and its route
  check('day one: not in the manager plan answers any more', !('day_one_contact' in EMPTY_PLAN) && !('first_day_gear' in EMPTY_PLAN))
  check('day one: the manager plan save refuses Day One fields (strict)', !PlanPutSchema.safeParse({
    action: 'draft', plan: { ...EMPTY_PLAN, day_one_contact: 'x' },
  }).success)
  const managerPage = readFileSync('app/manager/newhire/[id]/page.tsx', 'utf8')
  check('day one: the manager form has no Day One inputs, only the read-only box',
    !/field="day_one_contact"|field="first_day_gear"/.test(managerPage) && /<DayOneBox hireId=\{hireId\} \/>/.test(managerPage))
  const managerRoute = readFileSync('app/api/manager/hires/[id]/day-one/route.ts', 'utf8')
  check('day one: the manager route can read and add notes only (no PUT, PATCH or DELETE)',
    /export async function GET/.test(managerRoute) && /export async function POST/.test(managerRoute)
    && !/export async function (PUT|PATCH|DELETE)/.test(managerRoute))
  const planCode = readFileSync('app/api/manager/hires/[id]/plan/route.ts', 'utf8') + readFileSync('lib/manager-plan.ts', 'utf8').replace(/^\s*\/\/.*$/gm, '')
  check('day one: the plan save no longer reads or writes the old Day One columns', !/day_one_contact|first_day_gear/.test(planCode))
  check('day one: notes are 1 to 500 characters', DayOneNoteSchema.safeParse({ note: 'a'.repeat(500) }).success
    && !DayOneNoteSchema.safeParse({ note: 'a'.repeat(501) }).success && !DayOneNoteSchema.safeParse({ note: '   ' }).success)

  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
    console.log('INFO  the app is not running: Day One route checks skipped (start it and run again)')
    return
  }
  if ((await admin.from('day_one_plans').select('hire_id', { head: true, count: 'exact' })).error) {
    console.log('INFO  day_one_plans is missing: run the Phase 5 SQL (20261126_day_one.sql), then the Day One route checks run')
    return
  }

  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  const local: string[] = []
  const managerRows: string[] = []
  async function account(role: 'hr' | 'manager' | 'stakeholder' | 'newhire', label: string, fullName: string) {
    const email = `selftest-p5-${label}-${runId}@example.com`
    const password = randomBytes(24).toString('base64url')
    const { data: u, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { role, roles: [role] }, user_metadata: { full_name: fullName },
    })
    if (error || !u.user) throw new Error('could not create a test account')
    local.push(u.user.id)
    await admin.from('profiles').update({ role, roles: [role], full_name: fullName }).eq('id', u.user.id)
    if (role === 'newhire') return { id: u.user.id, email, cookie: '', name: fullName, managerId: '' }
    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const { data: signedIn } = await anon.auth.signInWithPassword({ email, password })
    if (!signedIn.session) throw new Error('could not sign in a test account')
    const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
    const chunks = value.match(/.{1,3180}/g) ?? []
    const cookie = [
      ...(chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)),
      `${OTP_SESSION_COOKIE}=${await signOtpSession(u.user.id)}`,
    ].join('; ')
    let managerId = ''
    if (role === 'manager') {
      const { data: m } = await admin.from('managers').insert({ full_name: fullName, email, user_id: u.user.id, active: true }).select('id').single()
      if (!m) throw new Error('could not create a test managers row')
      managerRows.push(m.id)
      managerId = m.id
    }
    return { id: u.user.id, email, cookie, name: fullName, managerId }
  }

  try {
    const hire  = await account('newhire', 'hire', `Selftest Dayone ${runId}`)
    const hire2 = await account('newhire', 'hire2', `Selftest Carried ${runId}`)
    const hr    = await account('hr', 'hr', `Selftest Dayonehr ${runId}`)
    const mgrA  = await account('manager', 'mgra', `Selftest Managera ${runId}`)
    const mgrB  = await account('manager', 'mgrb', `Selftest Managerb ${runId}`)
    const stake = await account('stakeholder', 'st', `Selftest Dayonestake ${runId}`)
    await admin.from('manager_plans').insert({ newhire_id: hire.id, manager_id: mgrA.managerId, status: 'requested' })
    await admin.from('manager_plans').insert({ newhire_id: hire2.id, manager_id: mgrA.managerId, status: 'requested' })

    const call = (path: string, method: string, body: unknown, cookie?: string) => fetch(`${base}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const hrPath  = (id: string) => `/api/hr/hires/${id}/day-one`
    const mgrPath = (id: string) => `/api/manager/hires/${id}/day-one`
    const CONTACT = `Selftest contact ${runId} meets them at reception`
    const GEAR    = `Selftest gear ${runId} boots and hard hat`
    const NOTE    = `Selftest manager note ${runId}`
    const body = { day_one_contact: CONTACT, first_day_gear: GEAR }
    const hasContent = (t: string) => t.includes('Selftest contact') || t.includes('Selftest gear') || t.includes('Selftest manager note')

    // Who may write
    check('day one: no session → 401', (await call(hrPath(hire.id), 'PUT', body)).status === 401)
    check('day one: the manager cannot write HR\'s Day One (403)', (await call(hrPath(hire.id), 'PUT', body, mgrA.cookie)).status === 403)
    check('day one: a stakeholder cannot write it (403)', (await call(hrPath(hire.id), 'PUT', body, stake.cookie)).status === 403)
    check('day one: the manager cannot use the HR route to read it either (403)', (await call(hrPath(hire.id), 'GET', undefined, mgrA.cookie)).status === 403)
    check('day one: unknown fields refused (strict)', (await call(hrPath(hire.id), 'PUT', { ...body, version: 9 }, hr.cookie)).status === 400)
    check('day one: both questions empty refused', (await call(hrPath(hire.id), 'PUT', { day_one_contact: '', first_day_gear: ' ' }, hr.cookie)).status === 400)
    check('day one: over 2000 characters refused', (await call(hrPath(hire.id), 'PUT', { day_one_contact: 'a'.repeat(2001), first_day_gear: null }, hr.cookie)).status === 400)
    check('day one: a staff account has no Day One (404)', (await call(hrPath(hr.id), 'PUT', body, hr.cookie)).status === 404)
    const before = await (await call(mgrPath(hire.id), 'GET', undefined, mgrA.cookie)).json()
    check('day one: before HR submits, the manager sees nothing', before.plan === null)
    check('day one: the manager cannot add notes before HR shares it (409)', (await call(mgrPath(hire.id), 'POST', { note: NOTE }, mgrA.cookie)).status === 409)
    check('day one: nothing queued before HR submits', (await outboxFor(hire.id, 'day_one_shared')).length === 0)

    // HR submits, double-clicked: one change, one email
    const [p1, p2] = await Promise.all([call(hrPath(hire.id), 'PUT', body, hr.cookie), call(hrPath(hire.id), 'PUT', body, hr.cookie)])
    const outs = [(await p1.json()).outcome, (await p2.json()).outcome].sort().join()
    check('day one: a double-clicked submit saves once (created + unchanged)', p1.status === 200 && p2.status === 200 && outs === 'created,unchanged')
    const shared = await outboxFor(hire.id, 'day_one_shared')
    check('day one: the manager is emailed once', shared.length === 1 && shared[0].audience.join() === 'manager')
    check('day one: the queued row holds the manager id only', JSON.stringify(shared[0]?.payload) === JSON.stringify({ managerId: mgrA.managerId }))
    const [sm] = await capture(shared.map(r => r.id))
    check('day one: the email goes to the hire\'s manager only', !!sm && sm.recipients.length === 1 && sm.recipients[0] === mgrA.email)
    check('day one: the email links to the manager\'s Day 1 box', !!sm && sm.text.includes(`/manager/newhire/${hire.id}#day-one`))
    check('day one: no Day One content in the email', !!sm && ![sm.subject, sm.html, sm.text].some(hasContent))

    // The manager reads it (read only) and adds notes
    const v1 = await (await call(mgrPath(hire.id), 'GET', undefined, mgrA.cookie)).json()
    check('day one: the manager sees HR\'s text, not marked updated', v1.plan?.day_one_contact === CONTACT && v1.plan?.first_day_gear === GEAR
      && v1.plan?.updated === false && v1.plan?.carried_over === false && v1.plan?.submitted_by === hr.name)
    check('day one: the manager has no way to change it (PUT → 405)', (await call(mgrPath(hire.id), 'PUT', body, mgrA.cookie)).status === 405)
    check('day one: another manager cannot read it (404)', (await call(mgrPath(hire.id), 'GET', undefined, mgrB.cookie)).status === 404)
    check('day one: another manager cannot add a note (404)', (await call(mgrPath(hire.id), 'POST', { note: NOTE }, mgrB.cookie)).status === 404)
    check('day one: HR and stakeholders cannot use the manager route (403)', (await call(mgrPath(hire.id), 'GET', undefined, hr.cookie)).status === 403
      && (await call(mgrPath(hire.id), 'POST', { note: NOTE }, stake.cookie)).status === 403)
    check('day one: a note over 500 characters is refused', (await call(mgrPath(hire.id), 'POST', { note: 'a'.repeat(501) }, mgrA.cookie)).status === 400)
    check('day one: a note with unknown fields is refused', (await call(mgrPath(hire.id), 'POST', { note: NOTE, author_id: hr.id }, mgrA.cookie)).status === 400)
    check('day one: the manager adds a note', (await call(mgrPath(hire.id), 'POST', { note: NOTE }, mgrA.cookie)).status === 200)
    const v2 = await (await call(mgrPath(hire.id), 'GET', undefined, mgrA.cookie)).json()
    check('day one: the note is labelled with who and when, and HR\'s text is unchanged', v2.notes?.length === 1 && v2.notes[0].note === NOTE
      && v2.notes[0].author === mgrA.name && !!v2.notes[0].created_at && v2.plan?.day_one_contact === CONTACT && v2.plan?.version === 1)
    const hrView = await (await call(hrPath(hire.id), 'GET', undefined, hr.cookie)).json()
    check('day one: HR sees the manager\'s note', hrView.notes?.length === 1 && hrView.notes[0].author === mgrA.name && hrView.has_manager === true)

    // HR changes it, double-clicked: "Updated" for the manager and one more email
    const changed = { day_one_contact: `${CONTACT} at 8`, first_day_gear: GEAR }
    const [u1, u2] = await Promise.all([call(hrPath(hire.id), 'PUT', changed, hr.cookie), call(hrPath(hire.id), 'PUT', changed, hr.cookie)])
    check('day one: a double-clicked change saves once (updated + unchanged)',
      [(await u1.json()).outcome, (await u2.json()).outcome].sort().join() === 'unchanged,updated')
    const updatedRows = await outboxFor(hire.id, 'day_one_updated')
    check('day one: the manager is emailed once for the change', updatedRows.length === 1 && (await outboxFor(hire.id, 'day_one_shared')).length === 1)
    const v3 = await (await call(mgrPath(hire.id), 'GET', undefined, mgrA.cookie)).json()
    check('day one: the manager sees the latest version marked Updated, the note kept', v3.plan?.day_one_contact === changed.day_one_contact
      && v3.plan?.updated === true && v3.plan?.version === 2 && v3.notes?.length === 1)
    const [um] = await capture(updatedRows.map(r => r.id))
    check('day one: the update email goes to the manager, with no content', !!um && um.subject.includes('Day One plan updated')
      && um.recipients.join() === mgrA.email && ![um.subject, um.html, um.text].some(hasContent))
    check('day one: saving the same text again sends nothing', (await (await call(hrPath(hire.id), 'PUT', changed, hr.cookie)).json()).outcome === 'unchanged'
      && (await outboxFor(hire.id, 'day_one_updated')).length === 1)

    // Audit: codes only, never the text or the note
    const { data: audits } = await admin.from('audit_log').select('message, performed_by').eq('user_id', hire.id)
    const msgs = (audits ?? []).map(a => a.message)
    check('day one: audit entries for share, update and note, once each, by the right person',
      msgs.filter(m => m === '<strong>HR</strong> shared the Day One plan with the manager').length === 1
      && msgs.filter(m => m === '<strong>HR</strong> updated the Day One plan (version 2)').length === 1
      && (audits ?? []).filter(a => a.message === '<strong>Manager</strong> added a Day One note' && a.performed_by === mgrA.id).length === 1)
    const rows = JSON.stringify((await admin.from('notification_outbox').select('payload, dedupe_key').eq('newhire_id', hire.id)).data ?? [])
    check('day one: no Day One text or note in any audit entry or queued row', !msgs.some(hasContent) && !hasContent(rows) && !rows.includes('@'))

    // Carried over from a manager's old plan (what SQL statement 8 does): the manager still sees it, no
    // email until HR submits it, and HR's first submit counts as sharing it
    await admin.from('day_one_plans').insert({ hire_id: hire2.id, day_one_contact: CONTACT, first_day_gear: null, version: 1, source: 'manager_plan' } as never)
    const c1 = await (await call(mgrPath(hire2.id), 'GET', undefined, mgrA.cookie)).json()
    check('carried over: the manager still sees what they had entered, marked as carried over',
      c1.plan?.carried_over === true && c1.plan?.day_one_contact === CONTACT && (await outboxFor(hire2.id, 'day_one_shared')).length === 0)
    const c2 = await (await call(hrPath(hire2.id), 'PUT', { day_one_contact: CONTACT, first_day_gear: null }, hr.cookie)).json()
    check('carried over: HR submitting it unchanged shares it (one email)', c2.outcome === 'created' && (await outboxFor(hire2.id, 'day_one_shared')).length === 1)
    const c3 = await (await call(mgrPath(hire2.id), 'GET', undefined, mgrA.cookie)).json()
    check('carried over: it then shows as HR\'s, not marked updated', c3.plan?.carried_over === false && c3.plan?.updated === false)
  } finally {
    // Hires first (their plans, Day One rows, notes and notices go with them), then the managers rows
    const hireIds = local.slice(0, 2)
    for (const id of local) await admin.auth.admin.deleteUser(id)
    if (managerRows.length) await admin.from('managers').delete().in('id', managerRows)
    for (const id of hireIds) await admin.from('notification_keys').delete().like('dedupe_key', `day_one_%:${id}:%`)
  }
}

// ── Phase 6 (Nov 23): delete a new hire, completely and permanently ──
// A temporary hire gets a row in every table that holds hire data and files in all three per-hire
// buckets (plus one older file outside the hire's folder, recorded only on a row). HR deletes it
// through the real route; hire_leftovers() then searches every table, the buckets and the auth tables.
async function testPhase6() {
  const route = readFileSync('app/api/hr/hires/[id]/delete/route.ts', 'utf8')
  check('delete: HR only, 5 per 15 minutes, strict body', /requireRole\('hr'\)/.test(route)
    && /rateLimitKey\('hr:delete-hire', user\.id\), 5, 15 \* 60\)/.test(route) && /z\.strictObject\(/.test(route))
  check('delete: SharePoint mirror TODO is in place', /TODO\(SharePoint mirror\)/.test(readFileSync('lib/delete-hire-server.ts', 'utf8')))

  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
    console.log('INFO  the app is not running: delete-hire route checks skipped (start it and run again)')
    return
  }
  type Rpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
  const rpc = admin.rpc.bind(admin) as unknown as Rpc
  const leftovers = async (id: string) => {
    const { data, error } = await rpc('hire_leftovers', { p_hire_id: id })
    if (error) return null
    return (data as { location: string; n: number }[]) ?? []
  }
  if ((await leftovers('00000000-0000-0000-0000-000000000000')) === null) {
    console.log('INFO  hire_leftovers() is missing: run the Phase 6 SQL (20261127_delete_new_hire.sql), then the delete checks run')
    return
  }

  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  const local: string[] = []
  let managerRow: string | null = null
  const otherOutbox: string[] = []   // other people's stored emails seeded below (removed at the end)
  const legacy =`selftest-legacy-${runId}/${randomBytes(16).toString('hex')}.pdf`
  async function account(roles: string[], label: string, fullName: string, otp: boolean) {
    const email = `selftest-p6-${label}-${runId}@example.com`
    const password = randomBytes(24).toString('base64url')
    const { data: u, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { role: roles[0], roles }, user_metadata: { full_name: fullName },
    })
    if (error || !u.user) throw new Error('could not create a test account')
    local.push(u.user.id)
    await admin.from('profiles').update({ role: roles[0] as 'hr', roles: roles as 'hr'[], full_name: fullName }).eq('id', u.user.id)
    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const { data: signedIn } = await anon.auth.signInWithPassword({ email, password })
    if (!signedIn.session) throw new Error('could not sign in a test account')
    const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
    const chunks = value.match(/.{1,3180}/g) ?? []
    const cookie = [
      ...(chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)),
      ...(otp ? [`${OTP_SESSION_COOKIE}=${await signOtpSession(u.user.id)}`] : []),
    ].join('; ')
    return { id: u.user.id, email, cookie, name: fullName }
  }

  try {
    const NAME  = `Selftest Deleteme ${runId}`
    const hire  = await account(['newhire'], 'hire', NAME, false)
    const hrA   = await account(['hr'], 'hra', `Selftest Deleterhra ${runId}`, true)
    const hrB   = await account(['hr'], 'hrb', `Selftest Deleterhrb ${runId}`, true)
    const stake = await account(['stakeholder'], 'st', `Selftest Deletestake ${runId}`, true)
    const mixed = await account(['newhire', 'stakeholder'], 'mixed', `Selftest Mixedroles ${runId}`, false)
    const H = hire.id
    const now = new Date().toISOString()
    const later = new Date(Date.now() + 3600_000).toISOString()
    const uuid = () => [8, 4, 4, 4, 12].map(n => randomBytes(n / 2).toString('hex')).join('-')

    // ── Files in all three buckets (and one older file outside the hire's folder) ──
    const pdf = () => new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a])], { type: 'application/pdf' })
    const files: [string, string][] = [
      ['newhire-documents', `${H}/drivers_license/${uuid()}.pdf`],
      ['newhire-documents', `${H}/drivers_license_back/${uuid()}.pdf`],
      ['newhire-documents', `${H}/work_permit/${uuid()}.pdf`],
      ['newhire-documents', legacy],
      ['void-cheques',      `${H}/void-cheque-${uuid()}.pdf`],
      ['clearance-files',   `${H}/rcmp-${uuid()}.pdf`],
      ['clearance-files',   `${H}/fingerprint-${uuid()}.pdf`],
    ]
    let uploadFailures = 0
    for (const [bucket, path] of files) {
      const { error } = await admin.storage.from(bucket).upload(path, pdf(), { contentType: 'application/pdf' })
      if (error) uploadFailures++
    }
    check('delete setup: 7 files stored across the three buckets', uploadFailures === 0)

    // ── A row in every table that holds hire data ──
    const { data: mgr } = await admin.from('managers').insert({ full_name: `Selftest Delmanager ${runId}`, email: `selftest-p6-mgr-${runId}@example.com`, active: true }).select('id').single()
    managerRow = mgr?.id ?? null
    const seeds: [string, Record<string, unknown>][] = [
      ['personal_info', { user_id: H, first_name: 'Selftest', last_name: 'Deleteme', date_of_birth: '1990-01-01', phone: '4165550100', personal_email: `selftest-p6-personal-${runId}@example.com`,
        street: '1 Test St', city: 'Toronto', province: 'ON', postal_code: 'M5V 1A1', emergency_name: 'Test Contact', emergency_relationship: 'Friend', emergency_phone: '4165550101', form_status: 'review', submitted_at: now }],
      ['banking_info', { user_id: H, bank_name: 'TD', account_type: 'Chequing', institution_number_enc: 'selftest', transit_number_enc: 'selftest', account_number_enc: 'selftest',
        void_cheque_path: files[4][1], form_status: 'review', submitted_at: now }],
      ['sin_info', { user_id: H, sin_enc: 'selftest', form_status: 'review', submitted_at: now }],
      ['policy_acknowledgements', { user_id: H, signature: 'Selftest', agreed_at: now, form_status: 'review', submitted_at: now }],
      ...files.slice(0, 4).map(([, path], i) => ['newhire_documents', {
        user_id: H, document_type: ['drivers_license', 'drivers_license_back', 'work_permit', 'other'][i], document_label: 'Selftest', file_path: path, file_name: 'selftest.pdf', form_status: 'review',
      }] as [string, Record<string, unknown>]),
      ['clearance_info', { user_id: H, rcmp_path: files[5][1], fingerprint_path: files[6][1], form_status: 'review' }],
      ['clearance_tracking', { newhire_id: H }],
      ['clearance_stage_history', { newhire_id: H, to_stage: 'needs_review', actor_id: hrA.id }],
      ['getting_to_know_you', { user_id: H, status: 'draft', answers: {} }],
      ['stakeholder_tasks', { newhire_id: H, assigned_to: hrA.id, task_key: 'phone', task_name: 'Mobile Phone', task_details: null, status: 'pending', confirmed_at: null }],
      ['vehicle_requests', { newhire_id: H, step: 'rob' }],
      ['equipment_provisioning', { user_id: H, items: { phone: true }, saved_by: hrA.id }],
      ['manager_plans', { newhire_id: H, manager_id: managerRow, status: 'requested' }],
      ['day_one_plans', { hire_id: H, day_one_contact: 'Selftest', version: 1, source: 'hr', submitted_by: hrA.id, submitted_at: now, updated_by: hrA.id }],
      ['day_one_notes', { hire_id: H, author_id: hrA.id, note: 'Selftest note' }],
      ['pm_requests', { newhire_id: H, region: 'Ontario', status: 'open' }],
      ['hr_notes', { user_id: H, note_text: 'Selftest', created_by: hrA.id }],
      ['reveal_codes', { hr_user_id: hrA.id, hire_id: H, grp: 'sin', purpose: 'reveal', code_hash: randomBytes(32).toString('hex'), expires_at: later }],
      ['password_setup_tokens', { user_id: H, token_hash: randomBytes(32).toString('hex'), purpose: 'welcome', expires_at: later, created_by: hrA.id, delivery_status: 'pending' }],
      ['otp_codes', { user_id: H, code_hash: randomBytes(32).toString('hex'), expires_at: later }],
      ['microsoft_identities', { profile_id: H, ms_issuer: 'selftest', ms_subject: `selftest-${runId}` }],
      ['staff_login_flags', { user_id: H }],
      ['sign_in_events', { method: 'password', outcome: 'refused', reason: 'selftest', user_id: H }],
      ['audit_log', { user_id: H, performed_by: H, action_type: 'navy', message: 'Selftest entry by the hire' }],
      ['audit_log', { user_id: H, performed_by: hrA.id, action_type: 'navy', message: 'Selftest entry by HR' }],
    ]
    const seedFailures: string[] = []
    for (const [table, row] of seeds) {
      const { error } = await admin.from(table as 'hr_notes').insert(row as never)
      if (error) seedFailures.push(`${table} (${error.code})`)
    }
    check(`delete setup: a row in every hire table${seedFailures.length ? ` (failed: ${seedFailures.join(', ')})` : ''}`, seedFailures.length === 0)
    // Queued emails for the hire (and their dedupe keys)
    await queueNotification({ template: 'item_flagged', hireId: H, payload: { section: 'sin' }, version: `selftest-${runId}-p6a` })
    await queueNotification({ template: 'hire_all_set', hireId: H, payload: {}, version: `selftest-${runId}-p6b` })
    const queued = await outboxFor(H, 'item_flagged')
    const queuedIds = [...queued, ...(await outboxFor(H, 'hire_all_set'))].map(r => r.id)
    check('delete setup: two emails queued for the hire', queuedIds.length === 2)

    // Other people's stored emails that mention the hire (follow-up fix): a manager's SENT reminder
    // and HR's digest not yet sent. Both also name another, living hire (the mixed account), who must
    // stay. The digest's send time is far ahead so nothing could claim it during the run.
    const OTHER = mixed.id
    const today = torontoDate(new Date())
    const managerTo = [{ kind: 'manager' as const, id: managerRow! }]
    const hrTo = [{ kind: 'hr' as const, h: randomBytes(16).toString('hex') }]
    const sentPayload = {
      date: today, person: randomBytes(16).toString('hex'), to: managerTo,
      sections: { plans: [H, OTHER], pmOpen: [{ hireId: H, region: 'Ontario' }, { hireId: OTHER, region: 'Ontario' }] },
      refs: [`mp:${H}:1`, `mp:${OTHER}:1`],
    }
    const digestPayload = {
      date: today, person: randomBytes(16).toString('hex'), to: hrTo,
      sections: { digest: {
        stalled: [H, OTHER], flagged: [{ hireId: H, form: 'sin' }], tasks: [], plans: [H],
        pm: [{ hireId: H, region: 'Ontario', state: 'open', atLimit: true }], payroll: [], needsCall: [H], noTeam: [], dead: 0,
      } },
      refs: [`hu:${H}`],
    }
    check('delete setup: the two stored reminders are valid reminder payloads',
      DailyReminderPayloadSchema.safeParse(sentPayload).success && DailyReminderPayloadSchema.safeParse(digestPayload).success)
    const othersRows: Record<'sent' | 'digest', string> = { sent: '', digest: '' }
    for (const [label, payload, audience, status] of [
      ['sent', sentPayload, ['manager'], 'sent'], ['digest', digestPayload, ['hr'], 'queued'],
    ] as const) {
      const { data: row } = await admin.from('notification_outbox').insert({
        dedupe_key: `daily_reminder:none:person:selftest-${runId}-p6-${label}`, template: 'daily_reminder', newhire_id: null,
        audience: [...audience], payload: payload as unknown as Record<string, unknown>, status,
        ...(status === 'sent' ? { sent_at: now } : { send_after: new Date(Date.now() + 30 * 86_400_000).toISOString() }),
      }).select('id').single()
      othersRows[label] = row?.id ?? ''
    }
    otherOutbox.push(...Object.values(othersRows).filter(Boolean))
    check('delete setup: another person\'s sent reminder and HR\'s queued digest mention the hire', !!othersRows.sent && !!othersRows.digest)
    const digestBefore = await loadReminderView(admin, DailyReminderPayloadSchema.parse(digestPayload), base)
    check('delete setup: before the delete, the digest lists both hires', !!digestBefore && JSON.stringify(digestBefore).includes('Stalled hires: 2'))

    const before = await leftovers(H)
    check('delete setup: the leftover search finds the hire across many tables, storage and sign-in', (before ?? []).length >= 20
      && (before ?? []).some(l => l.location === 'storage' && l.n === 6) && (before ?? []).some(l => l.location === 'auth.users'))

    const del = (id: string, body: unknown, cookie?: string) => fetch(`${base}/api/hr/hires/${id}/delete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
    })
    const exists = async (id: string) => !!(await admin.from('profiles').select('id').eq('id', id).maybeSingle()).data

    // ── Refusals (HR A uses five of its five attempts; the sixth is rate limited) ──
    check('delete: no session → 401', (await del(H, { confirmName: NAME })).status === 401)
    check('delete: a stakeholder → 403', (await del(H, { confirmName: NAME }, stake.cookie)).status === 403)
    const wrong = await del(H, { confirmName: `${NAME.toLowerCase()}` }, hrA.cookie)
    check('delete: a wrongly typed name (case differs) is refused, nothing deleted', wrong.status === 400 && await exists(H))
    check('delete: unknown fields refused (strict)', (await del(H, { confirmName: NAME, force: true }, hrA.cookie)).status === 400 && await exists(H))
    check('delete: an HR (staff) account is refused, even with its exact name', (await del(hrB.id, { confirmName: hrB.name }, hrA.cookie)).status === 404 && await exists(hrB.id))
    check('delete: an account with more than the new-hire role is refused', (await del(mixed.id, { confirmName: mixed.name }, hrA.cookie)).status === 404 && await exists(mixed.id))
    check('delete: a malformed id → 404', (await del('not-a-uuid', { confirmName: NAME }, hrA.cookie)).status === 404)
    check('delete: more than 5 attempts in 15 minutes → 429', (await del(H, { confirmName: NAME }, hrA.cookie)).status === 429 && await exists(H))
    check('delete: a stakeholder account is refused', (await del(stake.id, { confirmName: stake.name }, hrB.cookie)).status === 404 && await exists(stake.id))
    check('delete: still nothing removed after every refusal', JSON.stringify(await leftovers(H)) === JSON.stringify(before))

    // ── The delete, double-clicked ──
    const [d1, d2] = await Promise.all([del(H, { confirmName: NAME }, hrB.cookie), del(H, { confirmName: NAME }, hrB.cookie)])
    check('delete: a double click deletes once (one 200, one 404)', [d1.status, d2.status].sort().join() === '200,404')
    const ok = [d1, d2].find(r => r.status === 200)
    const out = ok ? await ok.json() : {}
    check('delete: every file removed, nothing left over, no warning', out.files?.found === 7 && out.files?.removed === 7 && out.files?.failed === 0
      && Array.isArray(out.leftovers) && out.leftovers.length === 0 && out.warning === null)
    check('delete: counts cover every table seeded', out.counts?.profile === 1 && out.counts?.newhire_documents === 4 && out.counts?.notifications_cancelled === 2
      && out.counts?.audit_entries >= 2 && ['personal_info', 'banking_info', 'sin_info', 'policy_acknowledgements', 'clearance_info', 'clearance_tracking', 'clearance_stage_history',
        'getting_to_know_you', 'stakeholder_tasks', 'vehicle_requests', 'equipment_provisioning', 'manager_plans', 'day_one_plans', 'day_one_notes', 'pm_requests', 'hr_notes',
        'reveal_codes', 'password_setup_tokens', 'otp_codes', 'microsoft_identities', 'staff_login_flags', 'sign_in_events'].every(t => out.counts?.[t] >= 1))
    check('delete: nothing remains in any table, storage folder or sign-in table', JSON.stringify(await leftovers(H)) === '[]')

    // Other people's stored emails: still there, same recipients and status, the hire's id gone,
    // the other hire kept, and still a valid reminder
    const { data: others } = await admin.from('notification_outbox').select('id, status, audience, payload, template, newhire_id')
      .in('id', [othersRows.sent, othersRows.digest])
    const sentRow = others?.find(r => r.id === othersRows.sent)
    const digestRow = others?.find(r => r.id === othersRows.digest)
    const sp = sentRow?.payload as typeof sentPayload | undefined
    const dp = digestRow?.payload as typeof digestPayload | undefined
    // jsonb keeps its own key order (shorter keys first), so objects are compared with sorted keys
    const canon = (v: unknown) => JSON.stringify(v, (_k, x) => x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x)
    check('delete: the scrub was counted (outbox_payloads_scrubbed 2)', out.counts?.outbox_payloads_scrubbed === 2)
    check('delete: another person\'s sent reminder remains, same recipient, without the hire id', !!sentRow && sentRow.status === 'sent'
      && sentRow.template === 'daily_reminder' && sentRow.newhire_id === null && JSON.stringify(sentRow.audience) === '["manager"]'
      && canon(sp?.to) === canon(managerTo) && !JSON.stringify(sp).includes(H)
      && JSON.stringify(sp?.sections.plans) === JSON.stringify([OTHER]) && canon(sp?.sections.pmOpen) === canon([{ hireId: OTHER, region: 'Ontario' }])
      && JSON.stringify(sp?.refs) === JSON.stringify([`mp:${OTHER}:1`]) && DailyReminderPayloadSchema.safeParse(sp).success)
    check('delete: HR\'s unsent digest remains, same recipient and status, without the hire id', !!digestRow && digestRow.status === 'queued'
      && JSON.stringify(digestRow.audience) === '["hr"]' && canon(dp?.to) === canon(hrTo) && !JSON.stringify(dp).includes(H)
      && JSON.stringify(dp?.sections.digest.stalled) === JSON.stringify([OTHER]) && dp?.sections.digest.flagged.length === 0
      && dp?.sections.digest.plans.length === 0 && dp?.sections.digest.pm.length === 0 && dp?.sections.digest.needsCall.length === 0
      && JSON.stringify(dp?.refs) === '[]' && DailyReminderPayloadSchema.safeParse(dp).success)
    const digestAfter = dp && DailyReminderPayloadSchema.safeParse(dp).success ? await loadReminderView(admin, DailyReminderPayloadSchema.parse(dp), base) : null
    check('delete: the digest still renders, with the other hire only', !!digestAfter && JSON.stringify(digestAfter).includes('Stalled hires: 1')
      && JSON.stringify(digestAfter).includes(mixed.name) && !JSON.stringify(digestAfter).includes('Deleteme') && !JSON.stringify(digestAfter).includes('reminder limit'))
    let stillStored = 0
    for (const [bucket, path] of files) if (!(await admin.storage.from(bucket).download(path)).error) stillStored++
    check('delete: every stored file is gone, including the older one outside the hire folder', stillStored === 0)
    check('delete: the login account is gone', !!(await admin.auth.admin.getUserById(H)).error)
    check('delete: the hire\'s open session is ended (their API calls → 401)', (await fetch(`${base}/api/newhire/flag-sources`, { headers: { Cookie: hire.cookie } })).status === 401)
    const sentAfter = await capture(queuedIds)
    check('delete: the hire\'s queued emails are cancelled and never send', sentAfter.length === 0
      && ((await admin.from('notification_outbox').select('id').in('id', queuedIds)).data ?? []).length === 0)
    check('delete: deleting again → 404', (await del(H, { confirmName: NAME }, hrB.cookie)).status === 404)
    const list = await (await fetch(`${base}/api/hr/dashboard`, { headers: { Cookie: hrB.cookie } })).text()
    check('delete: HR\'s list no longer shows the hire', !list.includes(H))

    // ── ONE audit entry: who, when, the id and counts; no personal data ──
    const { data: audits } = await admin.from('audit_log').select('user_id, performed_by, message, created_at').like('message', `%${H}%`)
    check('delete: exactly one audit entry, by the HR user, with the hire id', (audits ?? []).length === 1 && audits![0].performed_by === hrB.id
      && audits![0].user_id === hrB.id && !!audits![0].created_at && audits![0].message.startsWith(`<strong>HR</strong> permanently deleted a new hire (id ${H}). Removed: `))
    const msg = audits?.[0]?.message ?? ''
    check('delete: the audit entry holds no name, email or personal data', !msg.includes('Selftest') && !msg.includes('@') && !msg.includes('Deleteme')
      && !msg.includes('4165550100') && !msg.includes('Toronto') && /storage_files 7/.test(msg))
    check('delete: the audit entry counts the scrubbed stored emails (outbox_payloads_scrubbed 2)', /outbox_payloads_scrubbed 2/.test(msg))
  } finally {
    if (otherOutbox.length) await admin.from('notification_outbox').delete().in('id', otherOutbox)
    for (const id of local) await admin.auth.admin.deleteUser(id)
    if (managerRow) await admin.from('managers').delete().eq('id', managerRow)
    await admin.storage.from('newhire-documents').remove([legacy])
    // The deletion's audit entry lives under the temporary HR user and went with it
  }
}

// ── Payroll: view only, flag only ──
// A temporary, fully approved hire in the payroll queue, with real encrypted values and real files.
// Payroll can view a document and the void cheque (a 60-second inline link, audited, no file name),
// can never get a download link, can reveal (one audited click), can flag (the hire is emailed once),
// cannot approve, and assigns the employee ID. After the hire fixes a flagged form, only HR approves
// it, and the hire is back to Ready for payroll. HR's file links (and download) are unchanged.
async function testPayroll() {
  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
    console.log('INFO  the app is not running: payroll route checks skipped (start it and run again)')
    return
  }
  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  const local: string[] = []
  const stored: [string, string][] = []
  async function account(roles: string[], label: string, fullName: string, otp: boolean) {
    const email = `selftest-pay-${label}-${runId}@example.com`
    const password = randomBytes(24).toString('base64url')
    const { data: u, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { role: roles[0], roles }, user_metadata: { full_name: fullName },
    })
    if (error || !u.user) throw new Error('could not create a test account')
    local.push(u.user.id)
    await admin.from('profiles').update({ role: roles[0] as 'hr', roles: roles as 'hr'[], full_name: fullName }).eq('id', u.user.id)
    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const { data: signedIn } = await anon.auth.signInWithPassword({ email, password })
    if (!signedIn.session) throw new Error('could not sign in a test account')
    const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
    const chunks = value.match(/.{1,3180}/g) ?? []
    const cookie = [
      ...(chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)),
      ...(otp ? [`${OTP_SESSION_COOKIE}=${await signOtpSession(u.user.id)}`] : []),
    ].join('; ')
    return { id: u.user.id, cookie }
  }
  const call = (path: string, cookie?: string, method = 'GET', body?: unknown) => fetch(`${base}${path}`, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  // A signed link's token: how long it lives, and whether it is an attachment (download) link
  const tokenLife = (url: string) => {
    try {
      const token = new URL(url).searchParams.get('token') ?? ''
      const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { iat: number; exp: number }
      return p.exp - p.iat
    } catch { return -1 }
  }
  const disposition = async (url: string) => (await fetch(url)).headers.get('content-disposition') ?? ''

  try {
    const hire  = await account(['newhire'], 'hire', `Selftest Payhire ${runId}`, false)
    const other = await account(['newhire'], 'other', `Selftest Payother ${runId}`, false)
    const pay   = await account(['payroll'], 'payroll', `Selftest Payperson ${runId}`, true)
    const hr    = await account(['hr'], 'hr', `Selftest Payhr ${runId}`, true)
    const stake = await account(['stakeholder'], 'st', `Selftest Paystake ${runId}`, true)
    const H = hire.id
    const now = new Date().toISOString()
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString()
    const uuid = () => [8, 4, 4, 4, 12].map(n => randomBytes(n / 2).toString('hex')).join('-')

    // Files: the TD1 Federal and the void cheque
    const pdf = () => new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a])], { type: 'application/pdf' })
    const td1Path = `${H}/td1_federal/${uuid()}.pdf`
    const chequePath = `${H}/void-cheque-${uuid()}.pdf`
    let uploadFailures = 0
    for (const [bucket, path] of [['newhire-documents', td1Path], ['void-cheques', chequePath]] as const) {
      const { error } = await admin.storage.from(bucket).upload(path, pdf(), { contentType: 'application/pdf' })
      if (error) uploadFailures++; else stored.push([bucket, path])
    }

    // Every item approved by HR, and the hire in the payroll queue
    const sinDigits = testSin()
    const seeds: [string, Record<string, unknown>][] = [
      ['personal_info', { user_id: H, first_name: 'Selftest', last_name: 'Payhire', date_of_birth: '1990-01-01', phone: '4165550100', personal_email: `selftest-pay-personal-${runId}@example.com`,
        street: '1 Test St', city: 'Toronto', province: 'ON', postal_code: 'M5V 1A1', emergency_name: 'Test Contact', emergency_relationship: 'Friend', emergency_phone: '4165550101', form_status: 'approved', submitted_at: now }],
      ['banking_info', { user_id: H, bank_name: 'TD', account_type: 'Chequing', institution_number_enc: encrypt('004'), transit_number_enc: encrypt('12345'), account_number_enc: encrypt('1234567'),
        void_cheque_path: chequePath, form_status: 'approved', submitted_at: now }],
      ['sin_info', { user_id: H, sin_enc: encrypt(sinDigits), form_status: 'approved', submitted_at: now }],
      ['policy_acknowledgements', { user_id: H, signature: 'Selftest', agreed_at: now, form_status: 'approved', submitted_at: now }],
      ['newhire_documents', { user_id: H, document_type: 'td1_federal', document_label: 'TD1 Federal Tax Form', file_path: td1Path, file_name: `selftest-secret-${runId}.pdf`, form_status: 'approved' }],
      ['newhire_documents', { user_id: H, document_type: 'td1_provincial', document_label: 'TD1 Provincial Tax Form', file_path: `${H}/td1_provincial/${uuid()}.pdf`, file_name: 'selftest.pdf', form_status: 'approved' }],
      ['newhire_documents', { user_id: H, document_type: 'alternative_id', document_label: 'Alternative ID', file_path: `${H}/alternative_id/${uuid()}.pdf`, file_name: 'selftest.pdf', form_status: 'approved' }],
    ]
    const seedFailures: string[] = []
    for (const [table, row] of seeds) {
      const { error } = await admin.from(table as 'hr_notes').insert(row as never)
      if (error) seedFailures.push(`${table} (${error.code})`)
    }
    await admin.from('profiles').update({ status: 'approved', entered_payroll_queue_at: tenDaysAgo, start_date: '2027-01-11', region: 'Ontario' }).eq('id', H)
    check(`payroll setup: an approved hire in the payroll queue, with files${seedFailures.length || uploadFailures ? ` (failed: ${[...seedFailures, ...(uploadFailures ? ['uploads'] : [])].join(', ')})` : ''}`,
      seedFailures.length === 0 && uploadFailures === 0)
    const docId = async (type: string) => (await admin.from('newhire_documents').select('id').eq('user_id', H).eq('document_type', type).single()).data!.id as string
    const TD1 = await docId('td1_federal')
    const TD1P = await docId('td1_provincial')
    const ALT = await docId('alternative_id')
    const payrollAudits = async () => ((await admin.from('audit_log').select('message').eq('user_id', H).eq('performed_by', pay.id)).data ?? []).map(a => a.message)

    // ── The page data ──
    const detailRes = await call(`/api/payroll/hires/${H}`, pay.cookie)
    const detail = detailRes.ok ? (await detailRes.json()).detail : null
    check('payroll: the hire page loads, Ready for payroll, with region and every item status', !!detail && detail.status === 'approved'
      && detail.region === 'Ontario' && detail.documents_status === 'approved' && detail.policy_status === 'approved')
    check('payroll: only the tax and deposit documents are listed (never the ID)', !!detail
      && (detail.documents as { id: string }[]).map(d => d.id).sort().join() === [TD1, TD1P].sort().join() && !JSON.stringify(detail).includes(ALT))

    // ── View only ──
    const view = await call(`/api/payroll/hires/${H}/documents/${TD1}/view`, pay.cookie)
    const viewUrl = view.ok ? (await view.json()).url as string : ''
    check('payroll: can view a document (a 60-second link that opens in the browser, not an attachment)', view.status === 200
      && !!viewUrl && tokenLife(viewUrl) === 60 && !/[?&]download=/.test(viewUrl) && !/attachment/i.test(await disposition(viewUrl)))
    const cheque = await call(`/api/payroll/hires/${H}/void-cheque`, pay.cookie)
    const chequeUrl = cheque.ok ? (await cheque.json()).url as string : ''
    check('payroll: can view the void cheque (a 60-second link that opens in the browser, not an attachment)', cheque.status === 200
      && !!chequeUrl && tokenLife(chequeUrl) === 60 && !/[?&]download=/.test(chequeUrl) && !/attachment/i.test(await disposition(chequeUrl)))
    const viewed = (await payrollAudits()).filter(m => m.includes('viewed'))
    check('payroll: each view is audited (who and which file), with no file name or personal data', viewed.length === 2
      && viewed.includes('<strong>Payroll</strong> viewed TD1 Federal Tax Form') && viewed.includes('<strong>Payroll</strong> viewed the void cheque')
      && !viewed.some(m => m.includes('selftest-secret') || m.includes('@') || m.includes('Payhire')))

    const before = (await payrollAudits()).length
    const asks = [
      await call(`/api/payroll/hires/${H}/documents/${TD1}/view?download=1`, pay.cookie),
      await call(`/api/payroll/hires/${H}/void-cheque?download=1`, pay.cookie),
      await call(`/api/payroll/hires/${H}/void-cheque?download=true`, pay.cookie),
      await call(`/api/payroll/hires/${H}/documents/${TD1}/view?filename=x`, pay.cookie),
    ]
    const askBodies = await Promise.all(asks.map(r => r.text()))
    check('payroll: a download link is never issued (every ?download or other query is refused, no link returned)',
      asks.every(r => r.status === 400) && askBodies.every(b => !b.includes('http') && !b.includes('token')))
    check('payroll: a refused download is not audited as a view or a download', (await payrollAudits()).length === before
      && !(await payrollAudits()).some(m => m.includes('downloaded')))

    // HR's file access is unchanged: view and download both still work
    const hrDl = await call(`/api/hr/hires/${H}/documents/${TD1}/view?download=1`, hr.cookie)
    const hrDlUrl = hrDl.ok ? (await hrDl.json()).url as string : ''
    const hrChequeDl = await call(`/api/hr/hires/${H}/void-cheque?download=1`, hr.cookie)
    const hrChequeUrl = hrChequeDl.ok ? (await hrChequeDl.json()).url as string : ''
    check('HR: document and void cheque downloads are unchanged (attachment links)', hrDl.status === 200 && /attachment/i.test(await disposition(hrDlUrl))
      && hrChequeDl.status === 200 && /attachment/i.test(await disposition(hrChequeUrl)))
    // Clearance and Marley: their routes and the shared link helpers are untouched (their own suites cover them live)
    check('clearance and Marley: their file routes still offer view and download', [
      'app/api/clearance/hires/[id]/id-document/[docId]/route.ts', 'app/api/stakeholder/vehicle/[hireId]/license/route.ts',
    ].every(f => /getDocumentSignedUrl\(admin, hireId, (docId|doc\.id), \{ download \}\)/.test(readFileSync(f, 'utf8')))
      && /options\.download/.test(readFileSync('lib/document-view.ts', 'utf8')) && /options\.download/.test(readFileSync('lib/void-cheque.ts', 'utf8')))

    // ── Other roles are refused on every payroll route ──
    const refusals: [string, number, number][] = [
      ['no session: hire page',   401, (await call(`/api/payroll/hires/${H}`)).status],
      ['no session: void cheque', 401, (await call(`/api/payroll/hires/${H}/void-cheque`)).status],
      ['HR: hire page',           403, (await call(`/api/payroll/hires/${H}`, hr.cookie)).status],
      ['HR: document view',       403, (await call(`/api/payroll/hires/${H}/documents/${TD1}/view`, hr.cookie)).status],
      ['stakeholder: void cheque', 403, (await call(`/api/payroll/hires/${H}/void-cheque`, stake.cookie)).status],
      ['stakeholder: reveal code', 403, (await call(`/api/payroll/hires/${H}/reveal/request`, stake.cookie, 'POST', { group: 'sin' })).status],
      ['HR: flag',                403, (await call(`/api/payroll/hires/${H}/status`, hr.cookie, 'PATCH', { formId: 'sin', status: 'flagged', reason: 'Selftest' })).status],
      // A new hire has no staff one-time-code session, so the middleware refuses every /api/payroll
      // call with 401 before the route runs (middleware.ts, OTP_API_PREFIXES)
      ['the hire: employee ID',   401, (await call(`/api/payroll/hires/${H}/employee-id`, hire.cookie, 'POST', { employeeId: 'SELFTEST-X' })).status],
    ]
    const wrong = refusals.filter(([, want, got]) => want !== got).map(([what, want, got]) => `${what}: ${got}, expected ${want}`)
    check(`payroll routes: no session and the hire → 401, HR and stakeholder → 403${wrong.length ? ` (${wrong.join('; ')})` : ''}`, wrong.length === 0)
    // A hire not in the payroll queue is not found, including for a flag
    check('payroll: a hire not in the payroll queue → 404 (page, file and flag)',
      (await call(`/api/payroll/hires/${other.id}`, pay.cookie)).status === 404
      && (await call(`/api/payroll/hires/${other.id}/void-cheque`, pay.cookie)).status === 404
      && (await call(`/api/payroll/hires/${other.id}/documents`, pay.cookie, 'PATCH', { documentId: TD1, action: 'reject', reason: 'Selftest reason' })).status === 404)

    // ── Reveal: only with the 6-digit code emailed to the payroll user (HR's code system) ──
    const VERIFY = `/api/payroll/hires/${H}/reveal/verify`
    const REQUEST = `/api/payroll/hires/${H}/reveal/request`
    const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')
    // A code as the request route would store it: only its HMAC, bound to the user, the hire and the field
    const issue = async (userId: string, group: 'sin' | 'banking', code: string) => (await admin.rpc('issue_reveal_code', {
      p_hr_user_id: userId, p_hire_id: H, p_group: group, p_code_hash: await hashRevealCode(userId, H, group, code), p_ttl_seconds: 300,
    })).data === true
    const oneClick = await call(`/api/payroll/hires/${H}/reveal`, pay.cookie, 'POST', { group: 'sin' })
    const noCode = await call(VERIFY, pay.cookie, 'POST', { group: 'sin' })
    check('payroll reveal: no code, no value (the old one-click reveal is gone)', [404, 405].includes(oneClick.status)
      && !(await oneClick.text()).includes(sinDigits) && noCode.status === 400 && !(await noCode.text()).includes(sinDigits))
    const asked = await call(REQUEST, pay.cookie, 'POST', { group: 'sin' })
    check('payroll reveal: asking for a code answers (sent, or unavailable without email in console mode), never with a value',
      [200, 502, 503].includes(asked.status) && !(await asked.text()).includes(sinDigits))
    check('payroll reveal: only the SIN and the banking numbers, strict body',
      (await call(REQUEST, pay.cookie, 'POST', { group: 'personal' })).status === 400
      && (await call(REQUEST, pay.cookie, 'POST', { group: 'sin', hireId: H })).status === 400
      && (await call(VERIFY, pay.cookie, 'POST', { group: 'personal', code: '123456' })).status === 400
      && (await call(VERIFY, pay.cookie, 'POST', { group: 'sin', code: '12345' })).status === 400)
    if (!(await issue(pay.id, 'sin', '123456'))) {
      check('payroll reveal: a code can be issued for payroll', false)
    } else {
      const wrongCode = await call(VERIFY, pay.cookie, 'POST', { group: 'sin', code: '000000' })
      check('payroll reveal: a wrong code is refused, no value', wrongCode.status === 400 && !(await wrongCode.text()).includes(sinDigits))
      check('payroll reveal: another role is refused even with the code (HR, stakeholder → 403)',
        (await call(VERIFY, hr.cookie, 'POST', { group: 'sin', code: '123456' })).status === 403
        && (await call(VERIFY, stake.cookie, 'POST', { group: 'sin', code: '123456' })).status === 403)
      const good = await call(VERIFY, pay.cookie, 'POST', { group: 'sin', code: '123456' })
      const goodValues = good.ok ? (await good.json()).values : null
      check('payroll reveal: the right code reveals the SIN', good.status === 200 && digits(goodValues?.sin) === sinDigits
        && good.headers.get('cache-control') === 'no-store')
      const reused = await call(VERIFY, pay.cookie, 'POST', { group: 'sin', code: '123456' })
      check('payroll reveal: a used code is refused (single use)', reused.status === 400 && !(await reused.text()).includes(sinDigits))
      await issue(pay.id, 'sin', '222222')
      await admin.from('reveal_codes').update({ expires_at: new Date(Date.now() - 60_000).toISOString() } as never)
        .eq('hr_user_id', pay.id).eq('hire_id', H).eq('grp', 'sin').eq('used', false)
      const expired = await call(VERIFY, pay.cookie, 'POST', { group: 'sin', code: '222222' })
      check('payroll reveal: an expired code is refused', expired.status === 400 && !(await expired.text()).includes(sinDigits))
      await issue(hr.id, 'sin', '333333')
      check('payroll reveal: a code issued to someone else never works for payroll', (await call(VERIFY, pay.cookie, 'POST', { group: 'sin', code: '333333' })).status === 400)
      await issue(pay.id, 'sin', '555555')
      check('payroll reveal: a SIN code does not open the banking numbers', (await call(VERIFY, pay.cookie, 'POST', { group: 'banking', code: '555555' })).status === 400)
      await issue(pay.id, 'banking', '444444')
      const bank = await call(VERIFY, pay.cookie, 'POST', { group: 'banking', code: '444444' })
      check('payroll reveal: the banking numbers with their own code', bank.status === 200 && (await bank.json()).values?.account_number === '1234567')
      const revealAudits = (await payrollAudits()).filter(m => m.includes('reveal'))
      check('payroll reveal: audited (who and which field), never the hire\'s name, a code or a value',
        revealAudits.some(m => m.includes('revealed the SIN of this hire')) && revealAudits.some(m => m.includes('revealed the banking numbers of this hire'))
        && revealAudits.some(m => m.includes('entered a wrong reveal code for the SIN')) && revealAudits.some(m => m.includes('tried an expired or used reveal code'))
        && !revealAudits.some(m => m.includes('Payhire') || m.includes(sinDigits) || m.includes('1234567') || /\b(123456|222222|333333|444444|555555)\b/.test(m)))
    }
    const mail = JSON.stringify(revealCodeEmail('987654', 300, 'Social Insurance Number'))
    check('payroll reveal: the code email carries the code and the kind of record only (no hire, no value)',
      mail.includes('987654') && mail.includes('Social Insurance Number') && !mail.includes('Payhire') && !mail.includes(sinDigits)
      && /issueRevealCode\(admin, user\.id, user\.email, id, group\)/.test(readFileSync('app/api/payroll/hires/[id]/reveal/request/route.ts', 'utf8')))

    // ── The payroll daily reminder: ready (HR-approved) hires with no employee ID only ──
    const inReminder = async () => (await loadSnapshot(admin, { hireIds: [H] })).payroll.find(p => p.hireId === H) ?? null
    const payrollView = async () => loadReminderView(admin, DailyReminderPayloadSchema.parse({
      date: torontoDate(new Date()), person: 'a'.repeat(32), to: [{ kind: 'payroll', id: pay.id }], sections: { payroll: [H] }, refs: [],
    }), base)
    const listedAtFirst = await inReminder()
    check('payroll reminder: a ready hire is listed, counted from when it entered the queue', listedAtFirst?.at === torontoDate(tenDaysAgo)
      && JSON.stringify(await payrollView()).includes('Selftest Payhire'))

    // ── Approve is refused (forms and documents), nothing changes ──
    const sinStatus = async () => (await admin.from('sin_info').select('form_status').eq('user_id', H).single()).data?.form_status
    const docStatus = async (id: string) => (await admin.from('newhire_documents').select('form_status').eq('id', id).single()).data?.form_status
    await admin.from('sin_info').update({ form_status: 'review' }).eq('user_id', H)
    const ap1 = await call(`/api/payroll/hires/${H}/status`, pay.cookie, 'PATCH', { formId: 'sin', status: 'approved' })
    const ap2 = await call(`/api/payroll/hires/${H}/status`, pay.cookie, 'PATCH', { formId: 'sin', status: 'review' })
    check('payroll: approving a form is refused (403), nothing changed', ap1.status === 403 && ap2.status === 403 && await sinStatus() === 'review')
    await admin.from('sin_info').update({ form_status: 'approved' }).eq('user_id', H)
    await admin.from('newhire_documents').update({ form_status: 'review' }).eq('id', TD1P)
    const ap3 = await call(`/api/payroll/hires/${H}/documents`, pay.cookie, 'PATCH', { documentId: TD1P, action: 'approve' })
    check('payroll: approving a document is refused (403), nothing changed', ap3.status === 403 && await docStatus(TD1P) === 'review')
    await admin.from('newhire_documents').update({ form_status: 'approved' }).eq('id', TD1P)

    // ── Flag → the hire fixes it → only HR approves → back to Ready for payroll ──
    const reason = `Selftest payroll reason ${runId}`
    const f1 = await call(`/api/payroll/hires/${H}/status`, pay.cookie, 'PATCH', { formId: 'sin', status: 'flagged', reason })
    const f2 = await call(`/api/payroll/hires/${H}/status`, pay.cookie, 'PATCH', { formId: 'sin', status: 'flagged', reason })
    const flagged = await outboxFor(H, 'item_flagged')
    check('payroll: flagging a form works, and the hire is emailed once (never the reason)', f1.status === 200 && f2.status === 200
      && await sinStatus() === 'flagged' && flagged.length === 1 && (flagged[0].payload as { section?: string }).section === 'sin'
      && !JSON.stringify(flagged).includes('Selftest payroll reason'))
    const whileFlagged = await call(`/api/payroll/hires/${H}`, pay.cookie)
    check('payroll: the flagged hire stays in payroll\'s queue, shown as sent back', whileFlagged.ok && (await whileFlagged.json()).detail.status === 'flagged')
    const source = await (await call('/api/newhire/flag-sources', hire.cookie)).json()
    check('the hire sees the SIN was flagged by Payroll', source?.sources?.sin === 'Payroll')
    check('payroll reminder: a flagged hire is not listed (and drops out of a reminder already queued)',
      (await inReminder()) === null && !JSON.stringify(await payrollView()).includes('Selftest Payhire'))

    const resubmit = await call('/api/forms/sin', hire.cookie, 'POST', { sin: sinDigits })
    const resubmitted = await outboxFor(H, 'form_resubmitted')
    check('the hire resubmits: back in review, and HR gets the "resubmitted" email once', resubmit.status === 200 && await sinStatus() === 'review'
      && resubmitted.length === 1 && JSON.stringify(resubmitted[0].audience) === '["hr"]')
    const payApprove = await call(`/api/payroll/hires/${H}/status`, pay.cookie, 'PATCH', { formId: 'sin', status: 'approved' })
    check('after the resubmission payroll still cannot approve', payApprove.status === 403 && await sinStatus() === 'review')
    check('payroll reminder: still not listed while it is back with HR', (await inReminder()) === null)
    // HR approves, double-clicked
    const [hrApprove, hrApprove2] = await Promise.all([
      call(`/api/hr/hires/${H}/status`, hr.cookie, 'PATCH', { formId: 'sin', status: 'approved' }),
      call(`/api/hr/hires/${H}/status`, hr.cookie, 'PATCH', { formId: 'sin', status: 'approved' }),
    ])
    const back = await call(`/api/payroll/hires/${H}`, pay.cookie)
    check('HR approves it, and the hire is back to Ready for payroll', hrApprove.status === 200 && hrApprove2.status === 200
      && await sinStatus() === 'approved' && back.ok && (await back.json()).detail.status === 'approved')

    // Payroll is told once per return: "ready for payroll again" (link only)
    const again = await outboxFor(H, 'hire_ready_again')
    check('payroll is emailed "ready for payroll again" once (a double click sends one)', again.length === 1
      && JSON.stringify(again[0].audience) === '["payroll"]' && JSON.stringify(again[0].payload) === '{}')
    await call(`/api/hr/hires/${H}/status`, hr.cookie, 'PATCH', { formId: 'sin', status: 'approved' })
    check('approving again while it is already ready sends nothing more', (await outboxFor(H, 'hire_ready_again')).length === 1)
    check('the first-time "ready for payroll" email is not sent again on a return', (await outboxFor(H, 'hire_approved')).length === 0)
    const [againMsg] = await capture([again[0].id])
    check('the "ready again" email: payroll recipients, a link to the payroll queue, no form content or reason',
      !!againMsg && againMsg.subject.startsWith('Ready for payroll again') && againMsg.recipients.length > 0
      && againMsg.text.includes('/payroll') && !againMsg.text.includes('Selftest payroll reason') && !againMsg.text.includes(sinDigits)
      && !againMsg.html.includes('Selftest payroll reason'))
    const listedAgain = await inReminder()
    check('payroll reminder: listed again once ready, counted from the return (not the first entry)',
      listedAgain?.at === torontoDate(new Date()) && JSON.stringify(await payrollView()).includes('Selftest Payhire'))

    // Flag a document: the hire is emailed once
    const fd = await call(`/api/payroll/hires/${H}/documents`, pay.cookie, 'PATCH', { documentId: TD1P, action: 'reject', reason })
    const docFlags = (await outboxFor(H, 'item_flagged')).filter(r => (r.payload as { section?: string }).section === 'documents')
    check('payroll: flagging a document works, and the hire is emailed once', fd.status === 200 && await docStatus(TD1P) === 'rejected' && docFlags.length === 1)
    const docAudit = (await payrollAudits()).filter(m => m.includes('TD1 Provincial'))
    check('HR\'s activity log says the document was "flagged by Payroll" (never "rejected")', docAudit.length === 1
      && docAudit[0].startsWith('TD1 Provincial Tax Form was <strong>flagged by Payroll</strong>') && !docAudit[0].includes('rejected'))
    check('payroll reminder: a hire with a flagged document is not listed', (await inReminder()) === null)
    check('payroll: an unknown field or a missing reason is refused', (await call(`/api/payroll/hires/${H}/documents`, pay.cookie, 'PATCH', { documentId: TD1P, action: 'reject' })).status === 400
      && (await call(`/api/payroll/hires/${H}/status`, pay.cookie, 'PATCH', { formId: 'sin', status: 'flagged', reason, extra: 1 })).status === 400)

    // ── Employee ID ──
    const emp = await call(`/api/payroll/hires/${H}/employee-id`, pay.cookie, 'POST', { employeeId: `SELFTEST-${runId}` })
    const { data: prof } = await admin.from('profiles').select('employee_id, payroll_completed_at').eq('id', H).single()
    check('payroll: assigns the employee ID, and HR is told once', emp.status === 200 && prof?.employee_id === `SELFTEST-${runId}`
      && !!prof?.payroll_completed_at && (await outboxFor(H, 'payroll_done')).length === 1)
  } finally {
    for (const [bucket, path] of stored) await admin.storage.from(bucket).remove([path])
    for (const id of local) await admin.auth.admin.deleteUser(id)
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
