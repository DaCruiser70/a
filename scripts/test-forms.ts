// New hire forms: Documents completion (Job 1), field limits and formats (Job 3), uploads and the
// optional "Getting to know you" questionnaire. Pure checks against the real rule code, plus server
// checks on temporary accounts when the app is running.
//
// Usage (from the project root):
//   npx tsx scripts/test-forms.ts                                     (pure checks only)
//   EMAIL_MODE=console npx tsx --env-file=.env.local scripts/test-forms.ts   (also the completion-order
//                                                                          checks, on temporary hires)
//
// Prints pass/fail lines and a count only. Exit code 1 on any failure. Temporary hires are removed.

import { readFileSync, readdirSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CRA_TD1_FORMS_URL } from '../lib/external-links'
import { TaxFormGuide, TAX_FORM_GUIDES } from '../components/newhire/TaxFormGuide'
import { randomBytes, randomUUID } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { buildUploadPath, parseIssuedPath, validSlot, allowedTypes, VOID_CHEQUE_BUCKET as UPLOAD_VOID_BUCKET } from '../lib/uploads'
import { makeUploadTicket, checkUploadTicket } from '../lib/uploads-server'
import { VOID_CHEQUE_BUCKET } from '../lib/void-cheque'
import { signOtpSession, OTP_SESSION_COOKIE } from '../lib/otp-session'
import { createServiceClient } from '../lib/supabase/server'
import {
  ONBOARDING_ITEMS, ONBOARDING_ITEM_COUNT, stepOf, stepLabel, inOnboardingOrder, isOnboardingItem,
} from '../lib/form-order'
import { REQUIRED_ITEMS } from '../lib/submission'
import { FLAG_SECTIONS } from '../lib/notification-templates'
import { computeSubmission, computeDocumentStatus, documentsAllUploaded } from '../lib/submission'
import { afterHireFormSaved } from '../lib/submission-server'
import type { HireDoc } from '../lib/hire-status'
import {
  FIELD_LIMITS, normalizePhone, normalizePostalCode, normalizeSin, sinChecksumValid, displayFileName, formatPhone,
  dobError, cleanLine, cleanMultiline,
} from '../lib/field-limits'
import {
  zName, zText, zOptionalText, zEmail, zPhone, zPostalCode, zProvince, zDateOfBirth, zSin, zDigits, zPassword,
  readJsonBody,
} from '../lib/field-validation'
import { FormStatusBody, DocumentReviewBody, NoteBody } from '../lib/review-schemas'
import { esc } from '../lib/safe-html'
import { formatPhoneInput, phoneDigitsFromInput, PHONE_ERROR } from '../lib/phone-format'
import { GtkyBodySchema, GtkyAnswersSchema, submitError, EMPTY_SUBMIT_MESSAGE } from '../lib/getting-to-know-you-schema'
import { emptyAnswers, answeredCount, type GtkyAnswers } from '../lib/getting-to-know-you'
import { toStored, fromStored, questionnairePdf, questionnaireFileName } from '../lib/getting-to-know-you-server'
import { isEncrypted } from '../lib/encrypt'
import { noticeEmail } from '../lib/email-templates'
import { queueNotification } from '../lib/notify'
import { loadSnapshot } from '../lib/reminders'
import { encrypt } from '../lib/encrypt'
import { hashRevealCode } from '../lib/reveal-server'
import {
  RECOGNITION_UNLOCK_SECONDS, NOT_PROVIDED, ADDRESS_STAGE_LABEL, ADDRESS_STAGE_MESSAGE, NAME_SEARCH_MAX, NAME_SEARCH_PATTERN,
  addressComplete, birthdayMonthDay, personalInfoStage,
} from '../lib/recognition-hires'
import { torontoDate } from '../lib/business-days'
import { RECOGNITION_UNLOCK_COOKIE, readUnlock, sessionBinding, signUnlock } from '../lib/recognition-unlock'
import { anyApprovedHire } from '../lib/recognition-hires-server'
import { requiredDocumentSlots, sinNeedsWorkPermit, documentDisplayLabel, ID_DOCUMENT_TYPES } from '../lib/required-documents'
import { computeDocumentsItem, computeHireStatus } from '../lib/hire-status'
import {
  formatCalendarDate, addCalendarDays, addCalendarMonths, calendarDaysBetween, isCalendarDate,
  probationEndDate, todayCalendarDate, PROBATION_PERIODS, hireProbationEnd,
} from '../lib/calendar-date'
import { readableDate } from '../lib/password-setup'
import { businessDaysBetween } from '../lib/business-days'
import { welcomeEmail } from '../lib/email-templates'

let passed = 0
let failed = 0
function check(name: string, ok: boolean) {
  if (ok) passed++; else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
}

// ── Job 1: Documents completes only when every required document is uploaded ──

const FORMS_SENT = { personal: 'review', banking: 'review', sin: 'review', policy: 'review' } as const
const doc = (document_type: string, form_status = 'review'): HireDoc => ({ document_type, form_status })

async function testDocumentsCompletion() {
  const one = [doc('td1_federal')]
  const s1 = computeSubmission(FORMS_SENT, one)
  check('one of several required documents does not complete Documents', !documentsAllUploaded(one) && s1.sent === 4 && !s1.complete)
  check('one upload with others missing shows Documents as still to do (pending)', computeDocumentStatus(one) === 'pending')

  const two = [doc('td1_federal'), doc('td1_provincial')]
  check('two of three still not complete', !computeSubmission(FORMS_SENT, two).complete)

  const all = [doc('td1_federal'), doc('td1_provincial'), doc('drivers_license'), doc('drivers_license_back')]
  const s3 = computeSubmission(FORMS_SENT, all)
  check('all required documents completes Documents', documentsAllUploaded(all) && s3.sent === 5 && s3.complete)

  const altId = [doc('td1_federal'), doc('td1_provincial'), doc('alternative_id')]
  check('OR rule: an Alternative ID satisfies the ID slot', computeSubmission(FORMS_SENT, altId).complete)
  check('company vehicle: an Alternative ID is not enough', !computeSubmission(FORMS_SENT, altId, { companyVehicle: true }).complete)
  check('company vehicle: the Driver’s License (both sides) completes it', computeSubmission(FORMS_SENT, all, { companyVehicle: true }).complete)
  check('optional documents never complete it', !computeSubmission(FORMS_SENT, [doc('work_permit'), doc('trade_license'), doc('td1_federal')]).complete)

  const rejected = [doc('td1_federal', 'rejected'), doc('td1_provincial'), doc('drivers_license'), doc('drivers_license_back')]
  check('a rejected document still counts as uploaded, shown as action required', documentsAllUploaded(rejected) && computeDocumentStatus(rejected) === 'flagged')
  check('rejected plus missing: flagged, and not complete', computeDocumentStatus([doc('td1_federal', 'rejected')]) === 'flagged'
    && !computeSubmission(FORMS_SENT, [doc('td1_federal', 'rejected')]).complete)

  // The browser can claim anything: the documents status passed in is ignored; only stored rows count
  const claimed = computeSubmission({ ...FORMS_SENT, documents: 'approved' }, one)
  check('server refuses completion when documents are missing even if the client claims otherwise', !claimed.complete && claimed.sent === 4)

  // The server's completion step reads the stored rows (here an in-memory stand-in): missing → not complete
  const fake = fakeAdmin({ forms: 'review', docs: one })
  const result = await afterHireFormSaved(fake as never, '00000000-0000-4000-8000-000000000001')
  check('server completion step refuses with a required document missing', !result.complete && !result.justCompleted)

  // The Documents page never redirects after an upload
  const page = readFileSync('app/newhire/forms/documents/page.tsx', 'utf8')
  check('an upload does not redirect (no router.replace / push to the done page)',
    !/router\.(replace|push)\(\s*COMPLETE_PAGE/.test(page) && !/router\.replace\(/.test(page))
  check('the upload route never returns justCompleted', !/justCompleted/.test(readFileSync('app/api/forms/documents/route.ts', 'utf8')))
}

// A minimal stand-in for the service client: the four form rows and the documents. Form statuses can
// differ per table; audit inserts are accepted and counted.
type FakeState = { forms: string | Record<string, string>; docs: HireDoc[]; audits?: number }
const FORM_TABLE_ITEM: Record<string, string> = {
  personal_info: 'personal', banking_info: 'banking', sin_info: 'sin', policy_acknowledgements: 'policy',
}
function fakeAdmin(state: FakeState) {
  return {
    from(table: string) {
      const formStatus = typeof state.forms === 'string' ? state.forms : state.forms[FORM_TABLE_ITEM[table]] ?? 'pending'
      const rows = table === 'newhire_documents' ? state.docs
        : table === 'equipment_provisioning' ? []
        : [{ form_status: formStatus }]
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        insert: async () => { state.audits = (state.audits ?? 0) + 1; return { error: null } },
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (v: unknown) => void) => resolve({ data: rows, error: null }),
      }
      return query
    },
  }
}

// ── Job 2: one shared order list ──

function testFormOrder() {
  check('order: personal, banking, sin, documents, policy', ONBOARDING_ITEMS.join(',') === 'personal,banking,sin,documents,policy')
  check('order: still 5 items, Documents counted once', ONBOARDING_ITEM_COUNT === 5 && ONBOARDING_ITEMS.filter(i => i === 'documents').length === 1)
  check('order: Documents is step 4, Policy is step 5 (last)', stepOf('documents') === 4 && stepOf('policy') === 5 && stepLabel('policy') === 'Step 5 of 5')
  check('order: step labels for every item', ONBOARDING_ITEMS.map(stepLabel).join('|') === 'Step 1 of 5|Step 2 of 5|Step 3 of 5|Step 4 of 5|Step 5 of 5')
  check('order: required items use the shared list', REQUIRED_ITEMS === ONBOARDING_ITEMS)
  check('order: flag sections use the shared list', FLAG_SECTIONS === ONBOARDING_ITEMS)
  check('order: sorting keeps extras (clearance) last', inOnboardingOrder(['clearance', 'policy', 'documents', 'personal']).join(',') === 'personal,documents,policy,clearance')
  check('order: item check', isOnboardingItem('documents') && !isOnboardingItem('clearance'))
  // No page or list hard-codes the order any more
  const files = ['app/newhire/forms/page.tsx', 'app/newhire/welcome/page.tsx', 'lib/reminders-render.ts', 'app/api/newhire/flag-sources/route.ts']
  check('order: no hard-coded copies of the item order', files.every(f => !/'personal',\s*'banking',\s*'sin',\s*'(policy|documents)'/.test(readFileSync(f, 'utf8'))))
  for (const [file, item] of [['personal', 'personal'], ['banking', 'banking'], ['sin', 'sin'], ['documents', 'documents'], ['policy', 'policy']]) {
    check(`order: the ${item} page shows its step from the shared list`, readFileSync(`app/newhire/forms/${file}/page.tsx`, 'utf8').includes(`stepLabel('${item}')`))
  }
}

// ── Completion never depends on order: finishing Documents last or Policy last both complete the
//    hire exactly once, and queue HR's "all forms received" notice exactly once (the real queue). ──

async function testCompletionOrders() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.log('INFO  completion-order checks skipped (run with --env-file=.env.local)')
    return
  }
  const admin = createServiceClient()
  const runId = randomBytes(5).toString('hex')
  const tempIds: string[] = []
  try {
    for (const lastItem of ['documents', 'policy'] as const) {
      const { data: created, error } = await admin.auth.admin.createUser({
        email: `selftest-order-${lastItem}-${runId}@example.com`, password: randomBytes(24).toString('base64url'),
        email_confirm: true, app_metadata: { role: 'newhire', roles: ['newhire'] },
      })
      if (error || !created.user) { check(`completion (${lastItem} last): temporary hire created`, false); continue }
      const hireId = created.user.id
      tempIds.push(hireId)

      // Finish the five items one save at a time, with lastItem saved last
      const order = [...ONBOARDING_ITEMS.filter(i => i !== lastItem), lastItem]
      const state: FakeState = { forms: { personal: 'pending', banking: 'pending', sin: 'pending', policy: 'pending' }, docs: [], audits: 0 }
      const results: { complete: boolean; justCompleted: boolean }[] = []
      for (const item of order) {
        if (item === 'documents') {
          // Documents arrive one upload at a time; each upload is its own save
          for (const t of ['td1_federal', 'td1_provincial', 'drivers_license', 'drivers_license_back']) {
            state.docs = [...state.docs, doc(t)]
            results.push(await afterHireFormSaved(fakeAdmin(state) as never, hireId))
          }
        } else {
          (state.forms as Record<string, string>)[item] = 'review'
          results.push(await afterHireFormSaved(fakeAdmin(state) as never, hireId))
        }
      }
      // A later re-save (e.g. after a flag) must not complete it again
      results.push(await afterHireFormSaved(fakeAdmin(state) as never, hireId))

      const firstComplete = results.findIndex(r => r.complete)
      const just = results.filter(r => r.justCompleted).length
      const { count: notices } = await admin.from('notification_outbox')
        .select('id', { count: 'exact', head: true }).eq('newhire_id', hireId).eq('template', 'onboarding_complete')
      check(`completion (${lastItem} last): not complete until the last item`, firstComplete === results.length - 2)
      check(`completion (${lastItem} last): completes exactly once`, just === 1 && results[results.length - 2].justCompleted)
      check(`completion (${lastItem} last): HR's notice queued exactly once`, notices === 1)
      check(`completion (${lastItem} last): one completion audit entry`, state.audits === 1)
    }
  } finally {
    // Deleting the hire removes its profile, notices and ledger keys
    for (const id of tempIds) await admin.auth.admin.deleteUser(id)
    console.log(`(temporary hires removed: ${tempIds.length})`)
  }
}

// ── Job 3: field limits and formats on the server ──

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => schema.safeParse(v).success
const out = <T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T } }, v: unknown) => schema.safeParse(v).data

function testNames() {
  const first = zName('First name')
  for (const v of ['José', 'Zoë', "D'Arcy", 'O’Brien', 'Mary-Jane', 'St. John', 'Nguyễn', 'Ångström', 'Łukasz']) {
    check(`name accepted: ${v}`, ok(first, v))
  }
  check('name: 60 characters accepted', ok(first, 'A'.repeat(60)))
  check('name: 61 characters refused', !ok(first, 'A'.repeat(61)))
  check('name: digits refused', !ok(first, 'John2'))
  check('name: empty refused', !ok(first, '   '))
  check('name: HTML refused', !ok(first, '<b>John</b>'))
  check('name: spaces collapsed and trimmed', out<string>(first, '  Mary   Jane  ') === 'Mary Jane')
  check('name: Unicode normalised to NFC', out<string>(first, 'José') === 'José')
}

function testText() {
  const address = zText('Street address', FIELD_LIMITS.address)
  check('address: 100 accepted', ok(address, 'a'.repeat(100)))
  check('address: 101 refused', !ok(address, 'a'.repeat(101)))
  const city = zText('City', FIELD_LIMITS.city)
  check('city: 60 accepted, 61 refused', ok(city, 'c'.repeat(60)) && !ok(city, 'c'.repeat(61)))
  check('control characters refused', !ok(city, 'Oak\u0007ville'))
  check('zero-width characters refused', !ok(city, 'Oak​ville'))
  check('direction-override characters refused', !ok(city, 'Oak‮ville'))
  const sig = zName('Signature', FIELD_LIMITS.signature)
  check('signature: 100 accepted, 101 refused', ok(sig, 'A'.repeat(100)) && !ok(sig, 'A'.repeat(101)))
  const note = zText('Note', FIELD_LIMITS.note, { multiline: true })
  check('note: 1000 accepted, 1001 refused', ok(note, 'n'.repeat(1000)) && !ok(note, 'n'.repeat(1001)))
  check('note: line breaks kept, spaces collapsed', out<string>(note, 'Line one   here\r\n\r\n\r\nLine  two') === 'Line one here\n\nLine two')
  const long = zText('Details', FIELD_LIMITS.longText, { multiline: true })
  check('long text: 2000 accepted, 2001 refused', ok(long, 'x'.repeat(2000)) && !ok(long, 'x'.repeat(2001)))
  check('optional text: empty becomes null', out(zOptionalText('Note', 10), '   ') === null)
  // HTML or script is stored as plain text and shown escaped
  const html = '<script>alert("x")</script> & <b>bold</b>'
  const stored = out<string>(note, html)
  check('HTML text is stored as plain text, unchanged', stored === html)
  check('HTML text is escaped when shown in an audit message', esc(stored!) === '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;b&gt;bold&lt;/b&gt;')
  check('cleaners: line', cleanLine('  a \t b \n c ') === 'a b c')
  check('cleaners: multiline', cleanMultiline(' a \n\n\n\n b ') === 'a\n\nb')
}

function testEmail() {
  const email = zEmail('Email')
  check('email: valid accepted and lower-cased', out<string>(email, '  Pat@Example.COM ') === 'pat@example.com')
  check('email: invalid refused', !ok(email, 'pat@'))
  check('email: 254 limit', !ok(email, `${'a'.repeat(250)}@x.co`))
}

function testPhone() {
  for (const [input, digits] of [
    ['(905) 555-0100', '9055550100'], ['905-555-0100', '9055550100'], ['905.555.0100', '9055550100'],
    ['+1 905 555 0100', '9055550100'], ['1-905-555-0100', '9055550100'], ['9055550100', '9055550100'],
  ] as const) {
    check(`phone normalised: ${input}`, normalizePhone(input) === digits && out<string>(zPhone(), input) === digits)
  }
  for (const bad of ['905-555-010', '905-555-01000', '905-ABC-0100', '+44 20 7946 0958', '(055) 555-0100', '905 155 0100', '1'.repeat(21), '']) {
    check(`phone refused: ${JSON.stringify(bad)}`, !ok(zPhone(), bad))
  }
  check('phone shown formatted', formatPhone('9055550100') === '(905) 555-0100' && formatPhone('(905) 555-0100 x12') === '(905) 555-0100 x12')
}

// Phone fields while typing (lib/phone-format.ts), checked against the unchanged server rule
function testPhoneTyping() {
  for (const input of ['905-555-0100', '+1 905 555 0100', '1-905-555-0100', '9055550100', '(905) 555-0100', '+1 (905) 555-0100']) {
    const shown = formatPhoneInput(input)
    check(`typing ${JSON.stringify(input)} shows (905) 555-0100 and the server accepts it`, shown === '(905) 555-0100' && normalizePhone(shown) === '9055550100')
  }
  check('typing: a typed +1 is not counted as a digit', phoneDigitsFromInput('+1') === '' && formatPhoneInput('+1 9') === '(9')
  check('typing: a leading 1 is dropped', formatPhoneInput('1905') === '(905')
  check('typing: partial numbers stay editable', formatPhoneInput('905') === '(905' && formatPhoneInput('9055') === '(905) 5' && formatPhoneInput('9055550') === '(905) 555-0')
  check('typing: never more than 10 digits', formatPhoneInput('90555501009999') === '(905) 555-0100')
  check('typing: letters are dropped from the display', formatPhoneInput('905abc5550100') === '(905) 555-0100')
  const nine = formatPhoneInput('905555010')
  check('a 9-digit number is refused by the server rule', nine === '(905) 555-010' && normalizePhone(nine) === null && !ok(zPhone(), nine))
  check('a 10-digit number with +1 is accepted', out<string>(zPhone(), '+1 905 555 0100') === '9055550100')
  const refused = zPhone().safeParse('905555010')
  check('the friendly message is used, without the value', !refused.success && refused.error.issues[0].message === PHONE_ERROR && !PHONE_ERROR.includes('905555010'))
}

function testPostalAndProvince() {
  check('postal: normalised to upper case with a space', normalizePostalCode('l6j1a1') === 'L6J 1A1' && out<string>(zPostalCode(), ' l6j 1a1 ') === 'L6J 1A1')
  for (const bad of ['L6J 1A', 'D1A 1A1', '12345', 'L6J-1A1x', 'LLL 111']) check(`postal refused: ${bad}`, !ok(zPostalCode(), bad))
  check('province: from the list', ok(zProvince, 'Ontario') && ok(zProvince, 'Nunavut'))
  check('province: free text refused', !ok(zProvince, 'Ontari0'))
}

function testSin() {
  check('SIN checksum: a valid number', sinChecksumValid('046454286'))
  check('SIN: spaces and dashes accepted, stored as 9 digits', normalizeSin('046 454 286') === '046454286' && out<string>(zSin(), '046-454-286') === '046454286')
  check('SIN: wrong checksum refused', !ok(zSin(), '046454287'))
  check('SIN: 8 digits refused', !ok(zSin(), '04645428'))
  check('SIN: letters refused', !ok(zSin(), '046a54286'))
  check('SIN: all zeros refused', !ok(zSin(), '000000000'))
  const parsed = zSin().safeParse('123456789')
  check('SIN error message never contains the value', !parsed.success && !JSON.stringify(parsed.error.issues).includes('123456789'))
}

function testBanking() {
  const inst = zDigits('Institution number', 3)
  const transit = zDigits('Transit number', 5)
  const account = zDigits('Account number', 7, 12)
  check('institution: exactly 3 digits', ok(inst, '003') && !ok(inst, '03') && !ok(inst, '0033') && !ok(inst, '0a3'))
  check('transit: exactly 5 digits', ok(transit, '12345') && !ok(transit, '1234') && !ok(transit, '123456'))
  check('account: 7 to 12 digits', ok(account, '1234567') && ok(account, '123456789012') && !ok(account, '123456') && !ok(account, '1234567890123'))
  check('account: letters refused', !ok(account, '12345a7'))
}

function testDateOfBirth() {
  const today = new Date()
  const iso = (d: Date) => d.toISOString().slice(0, 10)
  const yearsAgo = (y: number, extraDays = 0) => { const d = new Date(today); d.setFullYear(d.getFullYear() - y); d.setDate(d.getDate() + extraDays); return iso(d) }
  check('DOB: 30 years old accepted', ok(zDateOfBirth(), yearsAgo(30)))
  check('DOB: in the future refused', dobError(yearsAgo(-1)) !== null)
  check('DOB: 13 years old refused', !ok(zDateOfBirth(), yearsAgo(13)))
  check('DOB: 14 years old accepted', ok(zDateOfBirth(), yearsAgo(14, -1)))
  check('DOB: over 100 refused', !ok(zDateOfBirth(), yearsAgo(101)))
  check('DOB: not a real date refused', !ok(zDateOfBirth(), '1990-02-30') && !ok(zDateOfBirth(), '1990/01/01'))
}

function testPasswordsAndFiles() {
  check('password: not trimmed or changed', out<string>(zPassword, '  pass word  ') === '  pass word  ')
  check('password: 128 accepted, 129 refused', ok(zPassword, 'p'.repeat(128)) && !ok(zPassword, 'p'.repeat(129)))
  const long = `${'r'.repeat(200)}.pdf`
  const shown = displayFileName(long)
  check('file name: shortened to 120 with the extension kept', shown.length <= 120 && shown.endsWith('.pdf'))
  check('file name: path characters and controls removed', displayFileName('a/b\\c\u0000.pdf') === 'a_b_c.pdf')
}

function testReviewBodies() {
  check('flag needs a comment', !ok(FormStatusBody, { formId: 'banking', status: 'flagged' }))
  check('flag with a comment accepted', ok(FormStatusBody, { formId: 'banking', status: 'flagged', reason: 'Transit number looks wrong' }))
  check('flag comment over 1000 refused', !ok(FormStatusBody, { formId: 'banking', status: 'flagged', reason: 'x'.repeat(1001) }))
  check('unknown form refused', !ok(FormStatusBody, { formId: 'payroll', status: 'approved' }))
  check('extra keys refused', !ok(FormStatusBody, { formId: 'sin', status: 'approved', overall: 'approved' }))
  check('reject needs a reason', !ok(DocumentReviewBody, { documentId: '7f6c1a5e-0b8e-4b5f-9a3c-2d7e8f9a0b1c', action: 'reject' }))
  check('document id must be a uuid', !ok(DocumentReviewBody, { documentId: 'abc', action: 'approve' }))
  check('note: empty refused, 1000 accepted', !ok(NoteBody, { noteText: '  ' }) && ok(NoteBody, { noteText: 'n'.repeat(1000) }))
}

async function testBodySize() {
  const big = new Request('http://x/api', { method: 'POST', body: JSON.stringify({ a: 'x'.repeat(20_000) }), headers: { 'content-type': 'application/json' } })
  check('body over 16 KB refused with 413', (await readJsonBody(big)).ok === false && ((await readJsonBody(new Request('http://x/api', { method: 'POST', body: 'x'.repeat(20_000) }))) as { status?: number }).status === 413)
  const bad = await readJsonBody(new Request('http://x/api', { method: 'POST', body: '{not json' }))
  check('invalid JSON refused with 400', !bad.ok && bad.status === 400)
  const good = await readJsonBody(new Request('http://x/api', { method: 'POST', body: '{"a":1}' }))
  check('small JSON accepted', good.ok && (good.data as { a: number }).a === 1)
}

// ── Uploads: the server picks the path; tickets prove it issued that path to that user ──

const UID_A = '11111111-1111-4111-8111-111111111111'
const UID_B = '22222222-2222-4222-8222-222222222222'
const RID   = '33333333-3333-4333-8333-333333333333'

function testUploadPaths() {
  const doc = buildUploadPath('document', 'td1_federal', UID_A, RID, 'pdf')
  check('upload path: documents go to the user\'s own folder with a random id', doc === `${UID_A}/td1_federal/${RID}.pdf` && parseIssuedPath('document', 'td1_federal', UID_A, doc) === 'pdf')
  check('upload path: void cheque and clearance shapes', parseIssuedPath('void_cheque', 'void_cheque', UID_A, buildUploadPath('void_cheque', 'void_cheque', UID_A, RID, 'png')) === 'png'
    && parseIssuedPath('clearance', 'rcmp', UID_A, buildUploadPath('clearance', 'rcmp', UID_A, RID, 'xlsx')) === 'xlsx')
  for (const [why, path] of [
    ['another user\'s folder', `${UID_B}/td1_federal/${RID}.pdf`],
    ['dot-dot', `${UID_A}/../${UID_B}/td1_federal/${RID}.pdf`],
    ['an extra folder', `${UID_A}/td1_federal/x/${RID}.pdf`],
    ['another slot', `${UID_A}/td1_provincial/${RID}.pdf`],
    ['a non-random name', `${UID_A}/td1_federal/1700000000000.pdf`],
    ['a disallowed extension', `${UID_A}/td1_federal/${RID}.exe`],
    ['a leading slash', `/${UID_A}/td1_federal/${RID}.pdf`],
    ['a backslash', `${UID_A}\\td1_federal\\${RID}.pdf`],
  ]) check(`upload path refused: ${why}`, parseIssuedPath('document', 'td1_federal', UID_A, path) === null)
  check('upload slots: only known ones', validSlot('document', 'td1_federal') && !validSlot('document', 'resume') && validSlot('clearance', 'rcmp') && !validSlot('void_cheque', 'td1_federal'))
  check('upload types: documents PDF/JPG/PNG only, RCMP xlsx or PDF', !!allowedTypes('document', 'td1_federal').png && !allowedTypes('document', 'td1_federal').exe && !!allowedTypes('clearance', 'rcmp').xlsx && !allowedTypes('clearance', 'rcmp').png)
  check('upload bucket name matches lib/void-cheque.ts', UPLOAD_VOID_BUCKET === VOID_CHEQUE_BUCKET)
}

async function testUploadTickets() {
  if (!process.env.AUTH_SIGNING_SECRET) { console.log('INFO  upload ticket checks skipped (run with --env-file=.env.local)'); return }
  const path = buildUploadPath('document', 'td1_federal', UID_A, RID, 'pdf')
  const ticket = await makeUploadTicket(UID_A, 'document', 'td1_federal', path)
  check('ticket: accepted for the user, purpose, slot and path it was issued for', await checkUploadTicket(UID_A, 'document', 'td1_federal', path, ticket))
  check('ticket: another user refused', !(await checkUploadTicket(UID_B, 'document', 'td1_federal', path, ticket)))
  check('ticket: another slot refused', !(await checkUploadTicket(UID_A, 'document', 'td1_provincial', path, ticket)))
  check('ticket: another path refused', !(await checkUploadTicket(UID_A, 'document', 'td1_federal', buildUploadPath('document', 'td1_federal', UID_A, '44444444-4444-4444-8444-444444444444', 'pdf'), ticket)))
  check('ticket: tampered refused', !(await checkUploadTicket(UID_A, 'document', 'td1_federal', path, ticket.slice(0, -1) + (ticket.endsWith('0') ? '1' : '0'))))
  const old = await makeUploadTicket(UID_A, 'document', 'td1_federal', path, Date.now() - 3 * 3600 * 1000)
  check('ticket: expired refused', !(await checkUploadTicket(UID_A, 'document', 'td1_federal', path, old)))
  check('ticket: missing refused', !(await checkUploadTicket(UID_A, 'document', 'td1_federal', path, undefined)))
}

// ── Against the running app: /api/me, /api/forms/policy, upload request and confirm ──

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')

async function testServerReadsAndUploads() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.AUTH_SIGNING_SECRET) {
    console.log('INFO  server read and upload checks skipped (run with --env-file=.env.local)')
    return
  }
  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
    console.log('INFO  the app is not running: server read and upload checks skipped (start it and run again)')
    return
  }

  const admin = createServiceClient()
  const runId = randomBytes(5).toString('hex')
  type TempUser = { id: string; cookie: string; client: SupabaseClient }
  const users: TempUser[] = []
  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]

  async function makeUser(role: 'newhire' | 'stakeholder', label: string, fullName: string) {
    const email = `selftest-upl-${label}-${runId}@example.com`
    const password = randomBytes(24).toString('base64url')
    const { data: u, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { role, roles: [role] }, user_metadata: { full_name: fullName },
    })
    if (error || !u.user) throw new Error('could not create a temporary account')
    await admin.from('profiles').update({ role, roles: [role], full_name: fullName }).eq('id', u.user.id)
    const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const { data: signedIn } = await client.auth.signInWithPassword({ email, password })
    if (!signedIn.session) throw new Error('could not sign in a temporary account')
    const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
    const chunks = value.match(/.{1,3180}/g) ?? []
    const parts = chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)
    if (role !== 'newhire') parts.push(`${OTP_SESSION_COOKIE}=${await signOtpSession(u.user.id)}`)
    const user: TempUser = { id: u.user.id, cookie: parts.join('; '), client: client as unknown as SupabaseClient }
    users.push(user)
    return user
  }

  const get  = (path: string, cookie?: string) => fetch(`${base}${path}`, { headers: cookie ? { Cookie: cookie } : {} })
  const post = (path: string, body: unknown, cookie?: string) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
  })
  const requestUpload = (cookie: string | undefined, over: Record<string, unknown> = {}) => post('/api/forms/uploads', {
    purpose: 'document', slot: 'td1_federal', fileName: 'td1.pdf', size: PDF.length, contentType: 'application/pdf', ...over,
  }, cookie)
  const putFile = (url: string, bytes: Buffer, type = 'application/pdf') => fetch(url, {
    method: 'PUT', headers: { 'content-type': type, 'x-upsert': 'false', apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! }, body: new Blob([new Uint8Array(bytes)], { type }),
  })
  const confirm = (cookie: string, slot: string, path: string, ticket: string) => post('/api/forms/documents', {
    document_type: slot, document_label: slot, file_path: path, upload_ticket: ticket, file_name: `${slot}.pdf`, expiry_date: null,
  }, cookie)

  try {
    const hireA = await makeUser('newhire', 'a', 'Selftest Hirea Upload')
    const hireB = await makeUser('newhire', 'b', 'Selftest Hireb Upload')
    const stake = await makeUser('stakeholder', 's', 'Selftest Stake Upload')

    // /api/me
    check('/api/me: no session → 401', (await get('/api/me')).status === 401)
    const meRes = await get('/api/me', hireA.cookie)
    const me = await meRes.json().catch(() => ({}))
    check('/api/me: own names only (firstName, fullName; no email, no roles)', meRes.status === 200
      && Object.keys(me).sort().join(',') === 'firstName,fullName' && me.fullName === 'Selftest Hirea Upload' && me.firstName === 'Selftest')
    const meB = await (await get('/api/me', hireB.cookie)).json().catch(() => ({}))
    check('/api/me: each user sees only their own name', meB.fullName === 'Selftest Hireb Upload')

    // /api/forms/policy
    check('/api/forms/policy: no session → 401', (await get('/api/forms/policy')).status === 401)
    check('/api/forms/policy: wrong role → 403', (await get('/api/forms/policy', stake.cookie)).status === 403)
    await admin.from('policy_acknowledgements').upsert({
      user_id: hireA.id, signature: 'Selftest Hirea Upload', agreed_at: new Date().toISOString(),
      form_status: 'flagged', flag_reason: 'Please sign with your full legal name', submitted_at: new Date().toISOString(),
    }, { onConflict: 'user_id' })
    const polA = await (await get('/api/forms/policy', hireA.cookie)).json().catch(() => ({}))
    check('/api/forms/policy: own flagged state with HR\'s comment', polA.existing?.formStatus === 'flagged' && polA.existing?.flagReason === 'Please sign with your full legal name')
    const polB = await (await get('/api/forms/policy', hireB.cookie)).json().catch(() => ({}))
    check('/api/forms/policy: another hire does not see it', polB.existing === null)

    // Upload request refusals
    check('upload request: no session → 401', (await requestUpload(undefined)).status === 401)
    check('upload request: wrong role → 403', (await requestUpload(stake.cookie)).status === 403)
    check('upload request: bad type refused', (await requestUpload(hireA.cookie, { fileName: 'tool.exe', contentType: 'application/x-msdownload' })).status === 400)
    check('upload request: type not matching the extension refused', (await requestUpload(hireA.cookie, { fileName: 'td1.pdf', contentType: 'image/png' })).status === 400)
    check('upload request: over 10 MB refused', (await requestUpload(hireA.cookie, { size: 10 * 1024 * 1024 + 1 })).status === 400)
    check('upload request: unknown slot refused', (await requestUpload(hireA.cookie, { slot: 'resume' })).status === 400)
    check('upload request: extra fields refused (no client path)', (await requestUpload(hireA.cookie, { path: `${hireB.id}/x.pdf` })).status === 400)

    // A real upload: request, PUT, confirm
    async function uploadDoc(user: typeof hireA, slot: string) {
      const issued = await (await requestUpload(user.cookie, { slot, fileName: `${slot}.pdf` })).json()
      const put = await putFile(issued.url, PDF)
      return { issued, put, confirmed: await confirm(user.cookie, slot, issued.path, issued.ticket) }
    }
    const first = await uploadDoc(hireA, 'td1_federal')
    check('upload: the server picked a path in the hire\'s own folder', typeof first.issued.path === 'string' && first.issued.path.startsWith(`${hireA.id}/td1_federal/`))
    check('upload: file stored and confirmed', first.put.ok && first.confirmed.status === 200)

    // Another hire's file: cannot be confirmed as theirs, read, or overwritten
    check('confirm: a path issued to another hire is refused', (await confirm(hireB.cookie, 'td1_federal', first.issued.path, first.issued.ticket)).status === 400)
    const overwrite = await putFile(first.issued.url, PDF)
    check('upload: the same signed URL cannot overwrite the stored file', !overwrite.ok)
    const read = await hireB.client.storage.from('newhire-documents').download(first.issued.path)
    check('storage: another hire cannot read the file directly', !!read.error || !read.data)
    const sneak = await hireB.client.storage.from('newhire-documents').upload(`${hireA.id}/td1_federal/${randomUUID()}.pdf`, new Blob([PDF], { type: 'application/pdf' }))
    check('storage: another hire cannot write into the hire\'s folder', !!sneak.error)

    // Confirm refuses a missing object and a forged ticket
    const unused = await (await requestUpload(hireA.cookie, { slot: 'td1_provincial', fileName: 'p.pdf' })).json()
    const missing = await confirm(hireA.cookie, 'td1_provincial', unused.path, unused.ticket)
    check('confirm: issued path with nothing uploaded is refused', missing.status === 400)
    check('confirm: a made-up path and ticket are refused', (await confirm(hireA.cookie, 'td1_provincial', `${hireA.id}/td1_provincial/${randomUUID()}.pdf`, `9999999999.${'0'.repeat(64)}`)).status === 400)

    // Completion: Documents is ONE item and counts only when every required slot is stored
    const sentBefore = (await (await get('/api/newhire/status', hireA.cookie)).json()).submission?.sent
    await uploadDoc(hireA, 'td1_provincial')
    const sentTwo = (await (await get('/api/newhire/status', hireA.cookie)).json()).submission?.sent
    const frontUp = await uploadDoc(hireA, 'drivers_license')
    const statusFront = await (await get('/api/newhire/status', hireA.cookie)).json()
    check('completion: two of three required documents do not count', sentBefore === sentTwo)
    check('licence: the front alone does not complete Documents, and the checklist asks for the back',
      frontUp.confirmed.status === 200 && statusFront.submission?.sent === sentTwo && statusFront.documentsStatus === 'pending'
      && Array.isArray(statusFront.documentsNeeded) && statusFront.documentsNeeded.join() === 'Driver’s License: back')
    const last = await uploadDoc(hireA, 'drivers_license_back')
    const statusAll = await (await get('/api/newhire/status', hireA.cookie)).json()
    check('licence: the back uploads through the same signed flow (requires the Phase 3 document type to be allowed)', last.put.ok && last.confirmed.status === 200)
    check('completion: TD1s and both licence sides count as ONE item', statusAll.submission?.sent === sentTwo + 1 && statusAll.documentsStatus !== 'pending'
      && statusAll.documentsNeeded?.length === 0)
    const { data: sides } = await admin.from('newhire_documents').select('document_type, document_label')
      .eq('user_id', hireA.id).in('document_type', ['drivers_license', 'drivers_license_back'])
    check('licence: stored with fixed labels, front and back', (sides ?? []).length === 2
      && sides!.find(d => d.document_type === 'drivers_license')?.document_label === 'Driver’s License: front'
      && sides!.find(d => d.document_type === 'drivers_license_back')?.document_label === 'Driver’s License: back')
    check('upload request: the back follows the same refusal rules (bad type, too large)',
      (await requestUpload(hireA.cookie, { slot: 'drivers_license_back', fileName: 'b.exe', contentType: 'application/x-msdownload' })).status === 400
      && (await requestUpload(hireA.cookie, { slot: 'drivers_license_back', size: 10 * 1024 * 1024 + 1 })).status === 400)

    // Work permit flag: set when a SIN starting with 9 is saved, cleared when it is edited
    const { error: colErr } = await admin.from('sin_info').select('needs_work_permit').limit(1)
    if (colErr) {
      console.log('INFO  sin_info.needs_work_permit is missing: run the Phase 3 SQL, then the work permit server checks run')
      const saved = await post('/api/forms/sin', { sin: '046454286' }, hireA.cookie)
      check('SIN: still saves before the Phase 3 SQL is run', saved.status === 200)
    } else {
      const nine = (() => { for (let n = 0; n < 100000; n++) { const s9 = `9${String(10000000 + n).slice(1)}`; for (let c = 0; c <= 9; c++) if (sinChecksumValid(`${s9}${c}`)) return `${s9}${c}` } return '' })()
      const flagOf = async () => (await admin.from('sin_info').select('needs_work_permit').eq('user_id', hireA.id).maybeSingle()).data?.needs_work_permit
      const r9 = await post('/api/forms/sin', { sin: nine }, hireA.cookie)
      const r9body = await r9.json().catch(() => ({}))
      check('work permit: a SIN starting with 9 sets the flag', r9.status === 200 && await flagOf() === true && r9body.needsWorkPermit === true)
      check('work permit: the response carries the flag, never the digits', !JSON.stringify(r9body).includes(nine) && !JSON.stringify(r9body).includes(nine.slice(0, 3)))
      const docs9 = await (await get('/api/forms/documents', hireA.cookie)).json()
      const st9 = await (await get('/api/newhire/status', hireA.cookie)).json()
      check('work permit: Documents now needs it (flag sent to the page, not complete)', docs9.needs_work_permit === true
        && st9.documentsNeeded?.includes('Work permit (your SIN starts with 9)') && st9.documentsStatus === 'pending')
      const { data: prof9 } = await admin.from('profiles').select('status').eq('id', hireA.id).single()
      check('work permit: the hire\'s stored status was recomputed (not approved without the permit)', prof9?.status !== 'approved')
      const permit = await uploadDoc(hireA, 'work_permit')
      const stPermit = await (await get('/api/newhire/status', hireA.cookie)).json()
      check('work permit: uploading it completes Documents again', permit.confirmed.status === 200 && stPermit.documentsNeeded?.length === 0)
      const r1 = await post('/api/forms/sin', { sin: '046454286' }, hireA.cookie)
      check('work permit: editing the SIN to one not starting with 9 clears the flag', r1.status === 200 && await flagOf() === false
        && (await (await get('/api/forms/documents', hireA.cookie)).json()).needs_work_permit === false)
      const audits = ((await admin.from('audit_log').select('message').eq('user_id', hireA.id)).data ?? []).map(a => a.message)
      check('work permit: the change is audited both ways, with no SIN digits anywhere in the audit',
        audits.some(m => m.startsWith('A work permit is now required')) && audits.some(m => m.startsWith('A work permit is no longer required'))
        && !audits.some(m => m.includes(nine) || m.includes('046454286') || m.includes('046 454 286')))
    }

    // Void cheque: request, upload, confirm through the banking save; a forged ticket is refused
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const cheque = await (await requestUpload(hireA.cookie, { purpose: 'void_cheque', slot: 'void_cheque', fileName: 'cheque.png', size: PNG.length, contentType: 'image/png' })).json()
    const chequePut = await putFile(cheque.url, PNG, 'image/png')
    const bankBody = (ticket: string) => ({
      bankName: 'Royal Bank of Canada (RBC)', accountType: 'Chequing', institutionNumber: '003', transitNumber: '12345',
      accountNumber: '1234567', voidChequePath: cheque.path, voidChequeTicket: ticket, voidChequeName: 'cheque.png',
    })
    check('void cheque: a forged ticket is refused', (await post('/api/forms/banking', bankBody(`9999999999.${'0'.repeat(64)}`), hireA.cookie)).status === 400)
    check('void cheque: uploaded and confirmed by the banking save', chequePut.ok && (await post('/api/forms/banking', bankBody(cheque.ticket), hireA.cookie)).status === 200)
    const { data: bank } = await admin.from('banking_info').select('void_cheque_path, void_cheque_size').eq('user_id', hireA.id).maybeSingle()
    check('void cheque: the stored path is the issued one, size from storage', bank?.void_cheque_path === cheque.path && bank?.void_cheque_size === PNG.length)

    // Rate limit: the void cheque allows 20 requests per 15 minutes
    let limited = 0
    for (let i = 0; i < 21; i++) {
      const r = await requestUpload(hireB.cookie, { purpose: 'void_cheque', slot: 'void_cheque', fileName: 'c.png', contentType: 'image/png' })
      if (r.status === 429) limited++
    }
    check('upload request: too many requests → 429', limited >= 1)
  } catch {
    check('server read and upload checks ran to the end', false)
  } finally {
    for (const u of users) {
      // Files first (their folders), then the accounts (which cascade their rows)
      for (const bucket of ['newhire-documents', 'void-cheques', 'clearance-files']) {
        const { data: top } = await admin.storage.from(bucket).list(u.id, { limit: 1000 })
        const paths: string[] = []
        for (const o of top ?? []) {
          if (o.id) { paths.push(`${u.id}/${o.name}`); continue }
          const { data: inner } = await admin.storage.from(bucket).list(`${u.id}/${o.name}`, { limit: 1000 })
          for (const f of inner ?? []) paths.push(`${u.id}/${o.name}/${f.name}`)
        }
        if (paths.length) await admin.storage.from(bucket).remove(paths)
      }
      await admin.auth.admin.deleteUser(u.id)
    }
    console.log(`(temporary accounts removed: ${users.length})`)
  }
}

// ── Getting to know you: the optional questionnaire ──

const fullAnswers = (over: Partial<GtkyAnswers> = {}): GtkyAnswers => ({
  ...emptyAnswers(),
  preferredName: 'Sam', outsideWork: ['Music', 'Travel'], outsideWorkMore: 'Hiking and jazz',
  importantPeople: 'Partner Alex and a dog called Biscuit', favouriteFoods: 'Pho', gifts: ['Gift cards'],
  teamActivities: ['Games / trivia'], brands: ['Nike', 'Other'], shirtSize: 'M', jacketSize: 'L',
  ...over,
})
const gtkyOk = (answers: unknown, action = 'save') => GtkyBodySchema.safeParse({ action, answers }).success

function testQuestionnaireValidation() {
  check('questionnaire: a full set of answers is accepted', gtkyOk(fullAnswers()))
  check('questionnaire: an empty draft can be saved', gtkyOk({}))
  check('questionnaire: unknown answer key refused', !gtkyOk({ ...fullAnswers(), salary: '1' }))
  check('questionnaire: unknown top-level key refused', !GtkyBodySchema.safeParse({ action: 'save', answers: {}, userId: UID_B }).success)
  check('questionnaire: unknown action refused', !GtkyBodySchema.safeParse({ action: 'approve', answers: {} }).success)
  check('questionnaire: 500 characters accepted', gtkyOk({ funFact: 'x'.repeat(500) }))
  check('questionnaire: 501 characters refused', !gtkyOk({ funFact: 'x'.repeat(501) }))
  check('questionnaire: Question 3 limited to 500', !gtkyOk({ importantPeople: 'y'.repeat(501) }))
  check('questionnaire: preferred name limited to 60', gtkyOk({ preferredName: 'A'.repeat(60) }) && !gtkyOk({ preferredName: 'A'.repeat(61) }))
  check('questionnaire: preferred name letters only', !gtkyOk({ preferredName: 'Sam 2' }))
  check('questionnaire: sizes limited to 20', gtkyOk({ shirtSize: 'S'.repeat(20) }) && !gtkyOk({ jacketSize: 'L'.repeat(21) }))
  check('questionnaire: a choice not on the list refused', !gtkyOk({ gifts: ['Cash'] }) && !gtkyOk({ brands: ['nike'] }))
  check('questionnaire: a choice from another question refused', !gtkyOk({ outsideWork: ['Gift cards'] }))
  check('questionnaire: the same choice twice refused', !gtkyOk({ outsideWork: ['Music', 'Music'] }))
  check('questionnaire: choices must be a list', !gtkyOk({ gifts: 'Gift cards' }))
  const ordered = GtkyAnswersSchema.safeParse({ outsideWork: ['Travel', 'Music'] })
  check('questionnaire: choices stored in the list order', ordered.success && ordered.data.outsideWork.join('|') === 'Music|Travel')
  check('questionnaire: HTML refused', !gtkyOk({ fanOf: '<b>Leafs</b>' }) && !gtkyOk({ funFact: 'x <script>alert(1)</script>' })
    && !gtkyOk({ dayOff: '<!-- hi -->' }) && !gtkyOk({ wantToTry: '</p>' }))
  check('questionnaire: "<3" and "a < b" are fine (not HTML)', gtkyOk({ funFact: 'I <3 dogs' }) && gtkyOk({ funFact: 'a < b' }))
  check('questionnaire: control characters refused', !gtkyOk({ dietary: 'nuts\u0007' }))
  check('questionnaire: zero-width characters refused', !gtkyOk({ dietary: 'nu​ts' }) && !gtkyOk({ preferredName: 'Sa‮m' }))
  check('questionnaire: line breaks kept in longer answers', GtkyAnswersSchema.safeParse({ places: 'Banff\nLisbon' }).data?.places === 'Banff\nLisbon')
  check('questionnaire: whitespace-only answers become empty', GtkyAnswersSchema.safeParse({ places: '   \n ' }).data?.places === null)
  check('questionnaire: empty submit refused', submitError(emptyAnswers()) === EMPTY_SUBMIT_MESSAGE)
  check('questionnaire: one choice is enough to submit', submitError({ ...emptyAnswers(), brands: ['Nike'] }) === null)
  const msg = GtkyBodySchema.safeParse({ action: 'save', answers: { fanOf: '<b>SecretValue</b>' } })
  check('questionnaire: error messages never echo the answer', !msg.success && !JSON.stringify(msg.error.issues.map(i => i.message)).includes('SecretValue'))
  check('questionnaire: answeredCount counts questions, not characters', answeredCount(fullAnswers()) === 10)
}

function testQuestionnaireNotCounted() {
  check('questionnaire: not one of the onboarding items', !(ONBOARDING_ITEMS as readonly string[]).includes('getting_to_know_you')
    && !(ONBOARDING_ITEMS as readonly string[]).includes('gtky') && ONBOARDING_ITEM_COUNT === 5)
  check('questionnaire: not a required item or a flag section', REQUIRED_ITEMS.length === 5 && FLAG_SECTIONS.length === 5)
  const s = computeSubmission(FORMS_SENT, [doc('td1_federal'), doc('td1_provincial'), doc('drivers_license'), doc('drivers_license_back')])
  check('questionnaire: completion is the five items only', s.total === 5 && s.complete)
  // The reminder run, its renderer, completion and the hire status never read the questionnaire
  const untouched = ['lib/reminders.ts', 'lib/reminders-render.ts', 'lib/reminder-payload.ts', 'lib/submission.ts',
    'lib/submission-server.ts', 'lib/hire-status.ts', 'lib/form-order.ts']
    .every(f => !/getting.to.know|gtky/i.test(readFileSync(f, 'utf8')))
  check('questionnaire: reminders, completion and hire status never reference it', untouched)
  check('questionnaire: the welcome ring and headline use the five steps only',
    /total\s*=\s*steps\.length/.test(readFileSync('components/welcome/WireJourney.tsx', 'utf8'))
    && /ONBOARDING_ITEMS\.map/.test(readFileSync('app/newhire/welcome/page.tsx', 'utf8')))
  check('questionnaire: HR creating a hire queues the recognition notice',
    /template:\s*'recognition_new_hire'/.test(readFileSync('app/api/hr/hires/route.ts', 'utf8')))
}

function testQuestionnaireStorageAndPdf() {
  // PDF: made from answers, valid structure, text escaped
  const tricky = fullAnswers({ funFact: 'Bracket ) Tj ET BT (injected) \\ done', anythingElse: 'Line one\nLine two ’quotes’ — café 😀' })
  const pdf = questionnairePdf('Sam O’Neil', '2026-11-18T15:00:00Z', tricky)
  const text = pdf.toString('latin1')
  check('PDF: starts and ends like a PDF', text.startsWith('%PDF-1.4') && text.trimEnd().endsWith('%%EOF'))
  const xrefAt = Number(/startxref\n(\d+)/.exec(text)?.[1])
  const offsets = [...text.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map(m => Number(m[1]))
  check('PDF: every cross-reference points at its object', offsets.length > 5 && offsets.every((o, i) => text.startsWith(`${i + 1} 0 obj`, o)))
  check('PDF: brackets and backslashes in answers are escaped', text.includes('Bracket \\) Tj ET BT \\(injected\\) \\\\ done'))
  check('PDF: characters outside the font print as "?"', text.includes('caf\\351 ?'))
  const long = Object.fromEntries(['outsideWorkMore', 'fanOf', 'favouriteFoods', 'goToOrder', 'treatPlace', 'places', 'dietary', 'giftsSpecific',
    'giftAvoid', 'activityIdea', 'activityAvoid', 'dayOff', 'wantToTry', 'funFact', 'anythingElse', 'brandNotes'].map(k => [k, 'word '.repeat(99)]))
  check('PDF: long questionnaires flow onto more pages', /\/Count ([2-9]|\d{2,})/.test(questionnairePdf('A', null, fullAnswers(long)).toString('latin1')))
  check('PDF: file name is letters, digits and hyphens', questionnaireFileName('Zoë O’Neil <x>') === 'Getting-to-know-you-Zoe-O-Neil-x.pdf')

  const ctx = { hireName: 'Sam Lee', firstName: 'Sam', startDate: 'December 1, 2026', section: null, taskNames: [], link: 'https://portal.example/recognition/dashboard' }
  const hired = noticeEmail('recognition_new_hire', ctx)
  check('email: new hire notice carries the name and start date', hired.text.includes('Sam Lee') && hired.text.includes('December 1, 2026'))
  check('email: new hire notice has no start date line when none is stored', !noticeEmail('recognition_new_hire', { ...ctx, startDate: null }).text.includes('Start date'))
  const sent = noticeEmail('recognition_questionnaire_submitted', ctx)
  check('email: submitted notice subject is "[Name] submitted their questionnaire"', sent.subject === 'Sam Lee submitted their questionnaire')
  check('email: notices never name questionnaire answers', ![hired, sent].some(e => /biscuit|allerg|partner/i.test(e.text + e.html)))

  if (!process.env.ENCRYPTION_KEY) {
    console.log('INFO  questionnaire encryption checks skipped (run with --env-file=.env.local)')
    return
  }
  const stored = toStored(fullAnswers())
  check('storage: Question 3 is stored encrypted', isEncrypted(stored.important_people_enc) && !stored.important_people_enc!.includes('Biscuit'))
  check('storage: Question 3 is not in the plain answers', !('importantPeople' in stored.answers) && !JSON.stringify(stored.answers).includes('Biscuit'))
  check('storage: answers come back the same', JSON.stringify(fromStored(stored)) === JSON.stringify(fullAnswers()))
  check('storage: unknown stored keys and choices are dropped', JSON.stringify(fromStored({ answers: { evil: 'x', gifts: ['Gift cards', 'Cash'] }, important_people_enc: null }))
    === JSON.stringify({ ...emptyAnswers(), gifts: ['Gift cards'] }))
}

async function testQuestionnaireServer() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.AUTH_SIGNING_SECRET || !process.env.ENCRYPTION_KEY) {
    console.log('INFO  questionnaire server checks skipped (run with --env-file=.env.local)')
    return
  }
  const mode = process.env.EMAIL_MODE?.trim().toLowerCase()
  if (mode !== 'console' && mode !== 'test') {
    console.log('INFO  questionnaire server checks skipped: set EMAIL_MODE=console (or test) for the app and this script')
    return
  }
  const admin = createServiceClient()
  const probe = await admin.from('getting_to_know_you').select('user_id').limit(1)
  if (probe.error) {
    console.log('INFO  questionnaire server checks skipped: run 20261118_getting_to_know_you.sql first')
    return
  }
  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
    console.log('INFO  the app is not running: questionnaire server checks skipped (start it and run again)')
    return
  }

  const runId = randomBytes(5).toString('hex')
  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  const users: string[] = []
  type Who = { id: string; cookie: string }
  async function makeUser(role: 'newhire' | 'hr' | 'recognition' | 'stakeholder', label: string, fullName: string): Promise<Who> {
    const email = `selftest-gtky-${label}-${runId}@example.com`
    const password = randomBytes(24).toString('base64url')
    const { data: u, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { role, roles: [role] }, user_metadata: { full_name: fullName },
    })
    if (error || !u.user) throw new Error('could not create a temporary account')
    users.push(u.user.id)
    await admin.from('profiles').update({ role, roles: [role], full_name: fullName }).eq('id', u.user.id)
    const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const { data: signedIn } = await client.auth.signInWithPassword({ email, password })
    if (!signedIn.session) throw new Error('could not sign in a temporary account')
    const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
    const chunks = value.match(/.{1,3180}/g) ?? []
    const parts = chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)
    if (role !== 'newhire') parts.push(`${OTP_SESSION_COOKIE}=${await signOtpSession(u.user.id)}`)
    return { id: u.user.id, cookie: parts.join('; ') }
  }
  const get  = (path: string, who?: Who) => fetch(`${base}${path}`, { headers: who ? { Cookie: who.cookie } : {}, redirect: 'manual' })
  const post = (path: string, body: unknown, who?: Who) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(who ? { Cookie: who.cookie } : {}) }, body: JSON.stringify(body),
  })
  const API = '/api/forms/getting-to-know-you'
  const SECRET_WORDS = ['Biscuit', 'Hiking and jazz', 'Pho']
  const leaks = (text: string) => SECRET_WORDS.some(w => text.includes(w))

  try {
    const hireA = await makeUser('newhire', 'a', 'Selftest Gtkya Hire')
    const hireB = await makeUser('newhire', 'b', 'Selftest Gtkyb Hire')
    const hr    = await makeUser('hr', 'hr', 'Selftest Gtky Hr')
    const recog = await makeUser('recognition', 'rc', 'Selftest Gtky Recognition')
    const stake = await makeUser('stakeholder', 's', 'Selftest Gtky Stake')

    // Who may use the hire's route
    check('gtky route: no session → 401', (await get(API)).status === 401 && (await post(API, { action: 'save', answers: {} })).status === 401)
    check('gtky route: HR → 403', (await get(API, hr)).status === 403 && (await post(API, { action: 'save', answers: {} }, hr)).status === 403)
    check('gtky route: recognition and other roles → 403', (await get(API, recog)).status === 403 && (await get(API, stake)).status === 403)

    // Validation over HTTP
    check('gtky route: unknown key → 400', (await post(API, { action: 'save', answers: { salary: '1' } }, hireA)).status === 400)
    check('gtky route: HTML → 400', (await post(API, { action: 'save', answers: { fanOf: '<img src=x>' } }, hireA)).status === 400)
    check('gtky route: over the limit → 400', (await post(API, { action: 'save', answers: { funFact: 'x'.repeat(501) } }, hireA)).status === 400)
    check('gtky route: empty submit → 400', (await post(API, { action: 'submit', answers: {} }, hireA)).status === 400)

    // Before: the five-item numbers, the reminder facts and the welcome page for this hire
    const statusBefore = await (await get('/api/newhire/status', hireA)).json()
    const snapBefore = JSON.stringify((await loadSnapshot(admin, { hireIds: [hireA.id] })).hires)
    const welcomeBefore = await (await get('/newhire/welcome', hireA)).text()
    // Station 5 renders in the browser once the hire reaches it, so check the props the server hands
    // the journey (the row itself is in the hand click-through)
    const optionalFlag = (html: string) => /\\*"optionalSent\\*":(true|false)/.exec(html)?.[1]
    check('welcome: the journey gets the optional row as not sent', optionalFlag(welcomeBefore) === 'false')
    check('checklist: questionnaire not started', statusBefore.gettingToKnowYou?.state === 'not_started')

    // Save, come back, carry on
    const saved = await post(API, { action: 'save', answers: fullAnswers() }, hireA)
    const back = await (await get(API, hireA)).json()
    check('gtky: a draft saves and comes back (Question 3 included, for its owner)', saved.status === 200 && back.state === 'draft'
      && back.answers?.importantPeople === 'Partner Alex and a dog called Biscuit' && back.answers?.preferredName === 'Sam')
    check('gtky: another hire cannot read it', (await (await get(API, hireB)).json()).state === 'not_started')
    const { data: row } = await admin.from('getting_to_know_you').select('answers, important_people_enc, status').eq('user_id', hireA.id).single()
    check('gtky: Question 3 stored encrypted, not in the plain answers', !!row && isEncrypted(row.important_people_enc)
      && !row.important_people_enc!.includes('Biscuit') && !JSON.stringify(row.answers).includes('Biscuit'))
    const draftView = await (await get(`/api/recognition/hires/${hireA.id}`, recog)).text()
    check('recognition: a draft is not readable', JSON.parse(draftView).questionnaire === null && !leaks(draftView)
      && (await get(`/api/recognition/hires/${hireA.id}/pdf`, recog)).status === 404)

    // Submit once; then locked
    check('gtky: submit', (await post(API, { action: 'submit', answers: fullAnswers() }, hireA)).status === 200)
    check('gtky: a second submit → 409', (await post(API, { action: 'submit', answers: fullAnswers() }, hireA)).status === 409)
    check('gtky: a save after submitting → 409', (await post(API, { action: 'save', answers: { funFact: 'changed' } }, hireA)).status === 409)
    const after = await (await get(API, hireA)).json()
    check('gtky: after sending, the hire gets the state only, no answers', after.state === 'submitted' && after.answers === null && !leaks(JSON.stringify(after)))
    const locked = await admin.from('getting_to_know_you').update({ answers: {} }).eq('user_id', hireA.id)
    check('gtky: the database refuses any change to a sent row', locked.error?.code === '55000')

    // Completion, the 5-item count, the ring and reminders are unchanged
    const statusAfter = await (await get('/api/newhire/status', hireA)).json()
    check('gtky: the 5-item count and completion are unchanged', statusAfter.submission?.sent === statusBefore.submission?.sent
      && statusAfter.submission?.total === 5 && statusAfter.submission?.complete === statusBefore.submission?.complete)
    check('checklist: questionnaire shows as sent', statusAfter.gettingToKnowYou?.state === 'submitted')
    check('reminders: the hire\'s reminder facts are unchanged', JSON.stringify((await loadSnapshot(admin, { hireIds: [hireA.id] })).hires) === snapBefore)
    const welcomeAfter = await (await get('/newhire/welcome', hireA)).text()
    const ring = (html: string) => /(\d+) of (\d+) onboarding items complete/.exec(html)?.slice(1).join('/')
    check('welcome: the optional row is marked sent, the ring is unchanged', optionalFlag(welcomeAfter) === 'true'
      && ring(welcomeAfter) === ring(welcomeBefore) && !!ring(welcomeAfter)?.endsWith('/5'))

    // HR: status only; never the answers
    check('HR: the recognition list → 403', (await get('/api/recognition/hires', hr)).status === 403)
    check('HR: a questionnaire → 403', (await get(`/api/recognition/hires/${hireA.id}`, hr)).status === 403)
    check('HR: the PDF → 403', (await get(`/api/recognition/hires/${hireA.id}/pdf`, hr)).status === 403)
    const hrDetail = await (await get(`/api/hr/hires/${hireA.id}`, hr)).text()
    check('HR: the hire record has the sent date and no answers', hrDetail.includes('"getting_to_know_you_sent_at":"') && !leaks(hrDetail))
    check('recognition: no session → 401', (await get('/api/recognition/hires')).status === 401
      && (await get(`/api/recognition/hires/${hireA.id}/pdf`)).status === 401)
    check('recognition: a new hire → 401/403', [401, 403].includes((await get('/api/recognition/hires', hireA)).status))

    // The recognition role: list, view, PDF
    type ListRow = { hire_id: string; name: string; questionnaire: string }
    const listText = await (await get('/api/recognition/hires?limit=100&q=Gtky', recog)).text()
    const list = JSON.parse(listText) as { rows?: ListRow[] }
    check('recognition: list marks the sent questionnaire (no answers)', !!list.rows?.some(r =>
      r.hire_id === hireA.id && r.name === 'Selftest Gtkya Hire' && r.questionnaire === 'sent')
      && list.rows?.find(r => r.hire_id === hireB.id)?.questionnaire === 'not_sent' && !leaks(listText))
    check('recognition: list size is capped', (await get('/api/recognition/hires?limit=101', recog)).status === 400)
    const detail = await (await get(`/api/recognition/hires/${hireA.id}`, recog)).json()
    const answers = detail.questionnaire?.answers
    check('recognition: every answer on the hire page, Question 3 decrypted', answers?.importantPeople === 'Partner Alex and a dog called Biscuit'
      && answers?.brands?.join('|') === 'Nike|Other' && detail.name === 'Selftest Gtkya Hire' && !!detail.questionnaire?.submitted_at)
    check('recognition: unknown or bad ids → 404', (await get(`/api/recognition/hires/${randomUUID()}`, recog)).status === 404
      && (await get('/api/recognition/hires/not-a-uuid', recog)).status === 404
      && (await get(`/api/recognition/hires/${randomUUID()}/pdf`, recog)).status === 404)
    const pdfRes = await get(`/api/recognition/hires/${hireA.id}/pdf`, recog)
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer())
    check('recognition: PDF made on request', pdfRes.status === 200 && pdfRes.headers.get('content-type') === 'application/pdf'
      && /attachment; filename="Getting-to-know-you-Selftest-Gtkya-Hire\.pdf"/.test(pdfRes.headers.get('content-disposition') ?? '')
      && pdfBytes.subarray(0, 5).toString('latin1') === '%PDF-' && pdfBytes.toString('latin1').includes('Biscuit'))

    // Audit: submit, view, download and the list; never an answer
    const { data: audits } = await admin.from('audit_log').select('message').in('user_id', [hireA.id, recog.id])
    const msgs = (audits ?? []).map(a => a.message)
    check('audit: submit, view, download and list each recorded', msgs.some(m => m.includes('submitted the getting to know you questionnaire'))
      && msgs.some(m => m.includes('viewed the getting to know you questionnaire')) && msgs.some(m => m.includes('downloaded the getting to know you questionnaire'))
      && msgs.some(m => m.includes('opened the new hires list')))
    check('audit: no answer content in any entry', !msgs.some(leaks) && !msgs.some(m => /\bsam\b|nike|gift cards/i.test(m)))

    // Emails: queued once each, no answers, no address in the row
    await queueNotification({ template: 'recognition_new_hire', hireId: hireA.id, payload: {} })
    await queueNotification({ template: 'recognition_new_hire', hireId: hireA.id, payload: {} })
    const { data: outbox } = await admin.from('notification_outbox').select('*').eq('newhire_id', hireA.id)
      .in('template', ['recognition_new_hire', 'recognition_questionnaire_submitted'])
    const count = (t: string) => (outbox ?? []).filter(r => r.template === t).length
    check('emails: each recognition notice queued once', count('recognition_new_hire') === 1 && count('recognition_questionnaire_submitted') === 1)
    const rowsText = JSON.stringify(outbox ?? [])
    check('emails: no address and no answers in the outbox rows', !/@/.test(rowsText) && !leaks(rowsText)
      && (outbox ?? []).every(r => JSON.stringify(r.payload) === '{}' && (r.audience as string[]).join() === 'recognition'))

    // Deleting the profile removes the questionnaire (and nothing blocks the delete)
    const del = await admin.auth.admin.deleteUser(hireA.id)
    const { count: left } = await admin.from('getting_to_know_you').select('user_id', { count: 'exact', head: true }).eq('user_id', hireA.id)
    check('deletion: removing the hire removes the questionnaire', !del.error && left === 0)
    if (!del.error) users.splice(users.indexOf(hireA.id), 1)
  } catch {
    check('questionnaire server checks ran to the end', false)
  } finally {
    for (const id of users) await admin.auth.admin.deleteUser(id)
    console.log(`(temporary questionnaire accounts removed: ${users.length})`)
  }
}

// ── Recognition new hires: no time window, birthday, approval stage, name search, unlock ──

// "YYYY-MM-DD" plus (or minus) whole days, for the test hires' start dates
const addDays = (ymd: string, days: number) => {
  const [y, m, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d) + days * 86_400_000).toISOString().slice(0, 10)
}

function testRecognitionWindow() {
  // No time window anywhere: no day counts, no "No longer available", no window helpers
  const files = ['lib/recognition-hires.ts', 'lib/recognition-hires-server.ts', 'app/api/recognition/hires/route.ts',
    'app/api/recognition/hires/[id]/route.ts', 'app/api/recognition/unlock/request/route.ts',
    'app/recognition/dashboard/NewHiresPanel.tsx', 'app/recognition/hires/[id]/page.tsx']
  const src = files.map(f => readFileSync(f, 'utf8')).join('\n')
  check('no window: no day limits, "No longer available" state or window helpers', !/RECOGNITION_DAYS|No longer available|stage === 'unavailable'|unavailable:|visibleToRecognition|recognitionCutoffs|inWindow/.test(src))

  // Name search: names only
  const ok = (q: string) => q.length <= NAME_SEARCH_MAX && NAME_SEARCH_PATTERN.test(q)
  check('search: names with accents, apostrophes, hyphens and periods are accepted', ok('Zoë O’Neil-Smith Jr.') && ok("D'Arcy") && ok(''))
  check('search: wildcards, filter syntax, digits and HTML refused', !ok('%') && !ok('_') && !ok('*') && !ok('a,b') && !ok('a(b)')
    && !ok('\\') && !ok('1987') && !ok('<b>') && !ok('a.eq.b,'))
  check(`search: at most ${NAME_SEARCH_MAX} characters`, ok('a'.repeat(NAME_SEARCH_MAX)) && !ok('a'.repeat(NAME_SEARCH_MAX + 1)))

  check('birthday: month and day only', birthdayMonthDay('1987-06-09') === 'June 9' && birthdayMonthDay('2001-12-31') === 'December 31')
  check('birthday: never the year', !(birthdayMonthDay('1987-06-09') ?? '').includes('1987'))
  check('birthday: missing or malformed → nothing', birthdayMonthDay(null) === null && birthdayMonthDay('') === null
    && birthdayMonthDay('1987-13-01') === null && birthdayMonthDay('June 9 1987') === null)
  check('address: ready only with street, city, province and postal code', addressComplete({ street: 'a', city: 'b', province: 'Ontario', postal_code: 'L6J 1A1' })
    && !addressComplete({ street: 'a', city: '', province: 'Ontario', postal_code: 'L6J 1A1' }) && !addressComplete(null))
  check('address: the empty label', NOT_PROVIDED === 'Not provided yet')

  // HR approval of Personal Info decides the address stage
  const at = '2026-11-01T14:00:00.000Z'
  check('stage: nothing submitted → waiting for the hire', personalInfoStage(null) === 'waiting_hire'
    && personalInfoStage({ form_status: 'pending', submitted_at: null }) === 'waiting_hire')
  check('stage: submitted, in review or moved back to pending → waiting for HR', personalInfoStage({ form_status: 'review', submitted_at: at }) === 'waiting_hr'
    && personalInfoStage({ form_status: 'pending', submitted_at: at }) === 'waiting_hr')
  check('stage: flagged → waiting for HR', personalInfoStage({ form_status: 'flagged', submitted_at: at }) === 'waiting_hr')
  check('stage: approved → ready', personalInfoStage({ form_status: 'approved', submitted_at: at }) === 'ready')
  check('stage: list labels', ADDRESS_STAGE_LABEL.ready === 'Ready' && ADDRESS_STAGE_LABEL.waiting_hire === 'Waiting for hire'
    && ADDRESS_STAGE_LABEL.waiting_hr === 'Waiting for HR' && Object.keys(ADDRESS_STAGE_LABEL).length === 3)
  check('stage: page messages', ADDRESS_STAGE_MESSAGE.waiting_hire === 'Waiting for the new hire to complete Personal Info.'
    && ADDRESS_STAGE_MESSAGE.waiting_hr === 'Waiting for HR to approve Personal Info before you can see this.'
    && Object.keys(ADDRESS_STAGE_MESSAGE).length === 2)
}

async function testRecognitionUnlock() {
  if (!process.env.AUTH_SIGNING_SECRET) {
    console.log('INFO  recognition unlock checks skipped (run with --env-file=.env.local)')
    return
  }
  const user = randomUUID(), other = randomUUID()
  const binding = 'a'.repeat(64), otherBinding = 'b'.repeat(64)
  const now = Date.now()
  const { value } = await signUnlock(user, binding, now)
  check('unlock: valid right away', (await readUnlock(value, user, binding, now)).valid)
  check('unlock: still valid one second before 30 minutes', (await readUnlock(value, user, binding, now + (RECOGNITION_UNLOCK_SECONDS - 1) * 1000)).valid)
  check('unlock: expires after 30 minutes', !(await readUnlock(value, user, binding, now + RECOGNITION_UNLOCK_SECONDS * 1000)).valid)
  check('unlock: another user cannot use it', !(await readUnlock(value, other, binding, now)).valid)
  check('unlock: another sign-in session cannot use it', !(await readUnlock(value, user, otherBinding, now)).valid)
  check('unlock: no session → refused', !(await readUnlock(value, user, null, now)).valid)
  const [, exp, sig] = value.split('.')
  check('unlock: a changed expiry is refused', !(await readUnlock(`v1.${Number(exp) + 600}.${sig}`, user, binding, now)).valid)
  const future = await signUnlock(user, binding, now + 3_600_000)
  check('unlock: never longer than 30 minutes from now', !(await readUnlock(future.value, user, binding, now)).valid)
  check('unlock: garbage refused', !(await readUnlock('v1.x.y', user, binding, now)).valid && !(await readUnlock(undefined, user, binding, now)).valid)
  check('unlock: session binding is the otp_session signature', sessionBinding(`v1.${user}.123.${'c'.repeat(64)}`) === 'c'.repeat(64) && sessionBinding('junk') === null)
}

async function testRecognitionHiresServer() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.AUTH_SIGNING_SECRET || !process.env.ENCRYPTION_KEY) {
    console.log('INFO  recognition new hires server checks skipped (run with --env-file=.env.local)')
    return
  }
  const mode = process.env.EMAIL_MODE?.trim().toLowerCase()
  if (mode !== 'console' && mode !== 'test') {
    console.log('INFO  recognition new hires server checks skipped: set EMAIL_MODE=console (or test) for the app and this script')
    return
  }
  const admin = createServiceClient()
  if ((await admin.from('getting_to_know_you').select('user_id').limit(1)).error) {
    console.log('INFO  recognition new hires server checks skipped: run 20261118_getting_to_know_you.sql first')
    return
  }
  const base = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')
  try { await fetch(`${base}/login`, { signal: AbortSignal.timeout(5000) }) } catch {
    console.log('INFO  the app is not running: recognition new hires server checks skipped (start it and run again)')
    return
  }

  const runId = randomBytes(5).toString('hex')
  const ref = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL!).hostname.split('.')[0]
  const users: string[] = []
  type Who = { id: string; cookie: string; otp: string }
  async function makeUser(role: 'newhire' | 'hr' | 'recognition' | 'stakeholder' | 'payroll', label: string, fullName: string): Promise<Who> {
    const email = `selftest-rchire-${label}-${runId}@example.com`
    const password = randomBytes(24).toString('base64url')
    const { data: u, error } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { role, roles: [role] }, user_metadata: { full_name: fullName },
    })
    if (error || !u.user) throw new Error('could not create a temporary account')
    users.push(u.user.id)
    await admin.from('profiles').update({ role, roles: [role], full_name: fullName }).eq('id', u.user.id)
    const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const { data: signedIn } = await client.auth.signInWithPassword({ email, password })
    if (!signedIn.session) throw new Error('could not sign in a temporary account')
    const value = 'base64-' + Buffer.from(JSON.stringify(signedIn.session)).toString('base64url')
    const chunks = value.match(/.{1,3180}/g) ?? []
    const parts = chunks.length === 1 ? [`sb-${ref}-auth-token=${chunks[0]}`] : chunks.map((c, i) => `sb-${ref}-auth-token.${i}=${c}`)
    const otp = role !== 'newhire' ? await signOtpSession(u.user.id) : ''
    if (otp) parts.push(`${OTP_SESSION_COOKIE}=${otp}`)
    return { id: u.user.id, cookie: parts.join('; '), otp }
  }
  const get  = (path: string, who?: Who, extra = '') => fetch(`${base}${path}`, {
    headers: who ? { Cookie: who.cookie + extra } : extra ? { Cookie: extra.replace(/^; /, '') } : {}, redirect: 'manual',
  })
  const post = (path: string, body: unknown, who?: Who) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(who ? { Cookie: who.cookie } : {}) }, body: JSON.stringify(body),
  })
  const LIST = '/api/recognition/hires'
  const DETAIL_KEYS = ['name', 'preferred_name', 'start_date', 'address_stage', 'address_ready', 'birthday_ready', 'questionnaire',
    'unlocked_until', 'address', 'birthday']
  // Values that must never leave the server through these routes (birth year, phone, emergency
  // contact, personal email, HR's flag note), and the address and birthday that need approval + unlock
  const NEVER = ['1987', '4165550199', '416-555-0199', '(416) 555-0199', 'Zelda Emergencyname', '6475550123', 'selftest-personal-', 'Flagnote']
  const LOCKED = ['77 Welcome Lane', 'Packageville', 'L6J 1A1', 'June 9']
  const has = (text: string, words: string[]) => words.some(w => text.includes(w))
  const shows = (t: string) => has(t, LOCKED) || t.includes('"address"') || t.includes('"birthday"') || t.includes('"unlocked_until"')

  try {
    const recog = await makeUser('recognition', 'rc', 'Selftest Rchire Recognition')
    const hr    = await makeUser('hr', 'hr', 'Selftest Rchire Hr')
    const stake = await makeUser('stakeholder', 's', 'Selftest Rchire Stake')
    const pay   = await makeUser('payroll', 'p', 'Selftest Rchire Payroll')
    const hireA = await makeUser('newhire', 'a', 'Selftest Rchirea Hire')   // Personal Info submitted (review → approved → flagged → approved)
    const hireB = await makeUser('newhire', 'b', 'Selftest Rchireb Hire')   // nothing submitted
    const hireC = await makeUser('newhire', 'c', 'Selftest Rchirec Hire')   // started 200 days ago, no questionnaire: still listed, reveals once approved
    const hireE = await makeUser('newhire', 'e', 'Selftest Rchiree Hire')   // no start date, created 400 days ago: still listed
    const hireF = await makeUser('newhire', 'f', 'Selftest Rchiref Hire')   // started 200 days ago, sent a questionnaire
    const today = torontoDate(new Date())
    await admin.from('profiles').update({ start_date: addDays(today, 14) }).eq('id', hireA.id)
    await admin.from('profiles').update({ start_date: null }).eq('id', hireB.id)
    await admin.from('profiles').update({ start_date: addDays(today, -200) }).eq('id', hireC.id)
    await admin.from('profiles').update({ start_date: null, created_at: new Date(Date.now() - 400 * 86_400_000).toISOString() } as never).eq('id', hireE.id)
    await admin.from('profiles').update({ start_date: addDays(today, -200) }).eq('id', hireF.id)

    const personal = (id: string, last: string, status: string) => admin.from('personal_info').insert({
      user_id: id, first_name: 'Selftest', last_name: last,
      date_of_birth: encrypt('1987-06-09'), phone: encrypt('4165550199'), personal_email: `selftest-personal-${runId}@example.com`,
      street: encrypt('77 Welcome Lane'), city: encrypt('Packageville'), province: 'Ontario', postal_code: encrypt('L6J 1A1'),
      emergency_name: encrypt('Zelda Emergencyname'), emergency_relationship: 'Friend', emergency_phone: encrypt('6475550123'),
      phone_choice: null, work_phone_platform: null, personal_phone: null, form_status: status, flag_reason: null,
      submitted_at: new Date().toISOString(),
    } as never)
    const setStatus = (id: string, status: string, flag: string | null = null) =>
      admin.from('personal_info').update({ form_status: status, flag_reason: flag } as never).eq('user_id', id)
    if ((await personal(hireA.id, 'Rchirea', 'review')).error || (await personal(hireC.id, 'Rchirec', 'review')).error
      || (await personal(hireF.id, 'Rchiref', 'review')).error) {
      throw new Error('could not add personal info')
    }
    await admin.from('getting_to_know_you').insert({
      user_id: hireF.id, status: 'submitted', answers: { preferredName: 'Effie', funFact: 'x' }, important_people_enc: null,
      submitted_at: new Date().toISOString(),
    } as never)

    // Who may use the routes
    const detailA = `${LIST}/${hireA.id}`
    check('rc hires: no session → 401', (await get(LIST)).status === 401 && (await get(detailA)).status === 401
      && (await post('/api/recognition/unlock/request', { group: 'recognition' })).status === 401
      && (await post('/api/recognition/unlock/verify', { group: 'recognition', code: '123456' })).status === 401)
    check('rc hires: HR → 403', (await get(LIST, hr)).status === 403 && (await get(detailA, hr)).status === 403
      && (await post('/api/recognition/unlock/request', { group: 'recognition' }, hr)).status === 403)
    check('rc hires: stakeholder and payroll → 403', (await get(LIST, stake)).status === 403 && (await get(detailA, pay)).status === 403)
    check('rc hires: a new hire → 401/403', [401, 403].includes((await get(detailA, hireA)).status))

    // A valid unlock (29 minutes old), and forged, expired and other-session ones
    const binding = sessionBinding(recog.otp)!
    const valid = `; ${RECOGNITION_UNLOCK_COOKIE}=${(await signUnlock(recog.id, binding, Date.now() - (RECOGNITION_UNLOCK_SECONDS - 60) * 1000)).value}`
    const forged = `; ${RECOGNITION_UNLOCK_COOKIE}=v1.${Math.floor(Date.now() / 1000) + 600}.${'0'.repeat(64)}`
    const expired = `; ${RECOGNITION_UNLOCK_COOKIE}=${(await signUnlock(recog.id, binding, Date.now() - (RECOGNITION_UNLOCK_SECONDS + 5) * 1000)).value}`
    const otherSession = `; ${RECOGNITION_UNLOCK_COOKIE}=${(await signUnlock(recog.id, 'f'.repeat(64))).value}`

    // The list: the window, the questionnaire exception, the labels, nothing else
    type Row = Record<string, unknown> & { hire_id: string }
    const listRows = async () => {
      const text = await (await get(`${LIST}?limit=100&q=Rchire`, recog)).text()
      return { text, rows: (JSON.parse(text) as { rows?: Row[] }).rows ?? [] }
    }
    const first = await listRows()
    const row = (id: string, rows = first.rows) => rows.find(r => r.hire_id === id)
    check('rc list: every new hire is listed, however old', !!row(hireA.id) && !!row(hireB.id) && !!row(hireC.id) && !!row(hireE.id) && !!row(hireF.id))
    check('rc list: a hire who started 200 days ago and one created 400 days ago stay listed', !!row(hireC.id) && !!row(hireE.id))
    check('rc list: staff accounts are never listed', !row(recog.id) && !row(hr.id))
    check('rc list: Personal Info submitted, not approved → Waiting for HR; nothing submitted → Waiting for hire',
      row(hireA.id)?.address === 'waiting_hr' && row(hireB.id)?.address === 'waiting_hire' && row(hireB.id)?.start_date === null
      && row(hireA.id)?.questionnaire === 'not_sent')
    // The whole list, every page, to check the order across it
    const everyone: Row[] = []
    for (let off = 0; ; off += 100) {
      const page = await (await get(`${LIST}?limit=100&offset=${off}`, recog)).json() as { rows: Row[]; hasMore: boolean }
      everyone.push(...page.rows)
      if (!page.hasMore || off > 5000) break
    }
    const order = everyone.map(r => r.hire_id)
    const pos = (id: string) => order.indexOf(id)
    check('rc list: upcoming starts first, then past starts, then no start date newest first', pos(hireA.id) >= 0
      && pos(hireA.id) < pos(hireC.id) && pos(hireC.id) < pos(hireB.id) && pos(hireB.id) < pos(hireE.id))
    const dated = everyone.filter(r => typeof r.start_date === 'string').map(r => r.start_date as string)
    const upcoming = dated.filter(d => d >= today), past = dated.filter(d => d < today)
    check('rc list: upcoming soonest first, past most recent first, no gaps between groups',
      upcoming.every((d, i) => i === 0 || upcoming[i - 1] <= d) && past.every((d, i) => i === 0 || past[i - 1] >= d)
      && dated.join() === [...upcoming, ...past].join() && everyone.slice(dated.length).every(r => r.start_date === null))
    check('rc list: paging is 25 by default', (await (await get(LIST, recog)).json() as { rows: Row[] }).rows.length <= 25)
    // Page N of the panel is offset (N-1)*25: page 2 continues page 1 exactly, with no repeats
    type PageBody = { rows: Row[]; total: number; hasMore: boolean }
    const p1 = await (await get(`${LIST}?offset=0&limit=25`, recog)).json() as PageBody
    const p2 = await (await get(`${LIST}?offset=25&limit=25`, recog)).json() as PageBody
    check('rc pages: page 2 follows page 1 in the full order, no repeats', p1.total === everyone.length
      && [...p1.rows, ...p2.rows].map(r => r.hire_id).join() === order.slice(0, 50).join())
    check('rc pages: the last page holds the remainder', everyone.length <= 25
      || ((await (await get(`${LIST}?offset=${Math.floor((everyone.length - 1) / 25) * 25}&limit=25`, recog)).json() as PageBody).rows.length
        === everyone.length - Math.floor((everyone.length - 1) / 25) * 25))
    const panel = readFileSync('app/recognition/dashboard/NewHiresPanel.tsx', 'utf8')
    check('rc pages: the panel shows 25 per page, keeps page and search in the address, a new search starts at page 1',
      /const PAGE_SIZE = 25\b/.test(panel) && /useSearchParams\(\)/.test(panel) && /setUrl\(\{ q: term, page: 1 \}/.test(panel)
      && /total > PAGE_SIZE/.test(panel) && /page > 1 &&/.test(panel) && /page < pages &&/.test(panel))
    check('rc list: only name, start date and the two labels', first.rows.every(r => Object.keys(r).sort().join(',') === 'address,hire_id,name,questionnaire,start_date'))
    check('rc list: never an address, birthday or other personal field', !has(first.text, NEVER) && !has(first.text, LOCKED))
    check('rc list: size is capped', (await get(`${LIST}?limit=101`, recog)).status === 400)

    // The window on the detail route
    check('rc detail: old hires still open (200 days after start; 400 days since created)', (await get(`${LIST}/${hireC.id}`, recog)).status === 200
      && (await get(`${LIST}/${hireE.id}`, recog)).status === 200)
    check('rc detail: unknown, bad and staff ids → 404', (await get(`${LIST}/${randomUUID()}`, recog)).status === 404
      && (await get(`${LIST}/not-a-uuid`, recog)).status === 404 && (await get(`${LIST}/${hr.id}`, recog)).status === 404)
    const fText = await (await get(`${LIST}/${hireF.id}`, recog, valid)).text()
    const fDetail = JSON.parse(fText) as Record<string, unknown> & { questionnaire?: { answers?: Record<string, unknown> } | null }
    check('rc detail: an old hire with a questionnaire opens; not approved → nothing shown even unlocked',
      fDetail.address_stage === 'waiting_hr' && fDetail.questionnaire?.answers?.preferredName === 'Effie' && fDetail.preferred_name === 'Effie'
      && !shows(fText) && !has(fText, NEVER))

    // Not approved (in review): no address and no birthday, even with a valid unlock
    const reviewText = await (await get(detailA, recog)).text()
    const review = JSON.parse(reviewText) as Record<string, unknown>
    check('rc detail: name and start date without a code', review.name === 'Selftest Rchirea Hire' && review.start_date === addDays(today, 14))
    check('rc detail: Personal Info in review → "waiting_hr", nothing on file reported', review.address_stage === 'waiting_hr'
      && review.address_ready === false && review.birthday_ready === false && !shows(reviewText) && !has(reviewText, NEVER))
    const reviewUnlocked = await (await get(detailA, recog, valid)).text()
    check('rc detail: not approved → no address or birthday even with a valid unlock', !shows(reviewUnlocked)
      && JSON.parse(reviewUnlocked).address_stage === 'waiting_hr')
    const bUnlocked = await (await get(`${LIST}/${hireB.id}`, recog, valid)).text()
    check('rc detail: nothing submitted → "waiting_hire", nothing even with a valid unlock', JSON.parse(bUnlocked).address_stage === 'waiting_hire' && !shows(bUnlocked))

    // A code request while no hire in the window is approved: refused, no code made, no email
    if ((await anyApprovedHire(admin)) === false) {
      const { count: codesBefore } = await admin.from('reveal_codes').select('id', { count: 'exact', head: true }).eq('hr_user_id', recog.id)
      const refused = await post('/api/recognition/unlock/request', { group: 'recognition' }, recog)
      const { count: codesAfter } = await admin.from('reveal_codes').select('id', { count: 'exact', head: true }).eq('hr_user_id', recog.id)
      check('rc code: no approved hire → request refused, no code made or sent', refused.status === 409 && (codesBefore ?? 0) === (codesAfter ?? 0)
        && !('devCode' in (await refused.json())))
    } else {
      console.log('INFO  live "no approved hire" request skipped: another new hire already has approved Personal Info')
    }
    // The route asks before any code is made
    const reqSrc = readFileSync('app/api/recognition/unlock/request/route.ts', 'utf8')
    check('rc code: the request route refuses (409) before making or sending a code', reqSrc.indexOf('anyApprovedHire(admin') > 0
      && reqSrc.indexOf('anyApprovedHire(admin') < reqSrc.indexOf('issueRevealCode(admin') && /if \(!approved\)[\s\S]{0,400}status: 409/.test(reqSrc))

    // HR approves: hidden behind the code; then shown with a valid unlock
    await setStatus(hireA.id, 'approved')
    const lockedText = await (await get(detailA, recog)).text()
    const locked = JSON.parse(lockedText) as Record<string, unknown>
    check('rc detail approved, without a code: "ready", on file, values absent', locked.address_stage === 'ready'
      && locked.address_ready === true && locked.birthday_ready === true && !shows(lockedText) && !has(lockedText, NEVER))
    check('rc list: approved → Ready', row(hireA.id, (await listRows()).rows)?.address === 'ready')
    check('rc code: the approved-hire check sees an approved hire', (await anyApprovedHire(admin)) === true)
    let hidden = true
    for (const extra of [forged, expired, otherSession]) if (shows(await (await get(detailA, recog, extra)).text())) hidden = false
    check('rc detail: a forged, expired (over 30 minutes) or other-session unlock shows nothing', hidden)

    const openText = await (await get(detailA, recog, valid)).text()
    const open = JSON.parse(openText) as Record<string, unknown> & { address?: Record<string, string> | null }
    check('rc detail unlocked: the mailing address', open.address?.street === '77 Welcome Lane' && open.address?.city === 'Packageville'
      && open.address?.province === 'Ontario' && open.address?.postal_code === 'L6J 1A1' && typeof open.unlocked_until === 'string')
    check('rc detail unlocked: birthday is month and day only', open.birthday === 'June 9' && !openText.includes('1987'))
    check('rc detail unlocked: no phone, emergency contact, personal email or other field', !has(openText, NEVER)
      && Object.keys(open).every(k => DETAIL_KEYS.includes(k))
      && Object.keys(open.address ?? {}).sort().join(',') === 'city,postal_code,province,street')
    check('rc detail: another user cannot use the unlock', (await get(detailA, hr, valid)).status === 403)

    // HR flags it again: back to waiting at once, during the unlock, with no flag note
    await setStatus(hireA.id, 'flagged', 'Flagnote secret reason')
    const flaggedText = await (await get(detailA, recog, valid)).text()
    check('rc detail: flagged after approval → hidden at once, even unlocked', JSON.parse(flaggedText).address_stage === 'waiting_hr'
      && !shows(flaggedText) && !flaggedText.includes('Flagnote'))
    const flaggedList = await listRows()
    check('rc list: flagged → Waiting for HR, no flag note', row(hireA.id, flaggedList.rows)?.address === 'waiting_hr' && !flaggedList.text.includes('Flagnote'))
    await setStatus(hireA.id, 'approved')

    // Old hires (started 200 days ago) reveal once HR approves, like any other
    await setStatus(hireC.id, 'approved')
    await setStatus(hireF.id, 'approved')
    const cOpen = await (await get(`${LIST}/${hireC.id}`, recog, valid)).json() as Record<string, unknown> & { address?: Record<string, string> | null }
    const fOpen = await (await get(`${LIST}/${hireF.id}`, recog, valid)).json() as Record<string, unknown> & { address?: Record<string, string> | null }
    check('rc old hire: started 200 days ago, approved → reveals with the unlock', cOpen.address_stage === 'ready'
      && cOpen.address?.street === '77 Welcome Lane' && cOpen.birthday === 'June 9' && fOpen.address?.city === 'Packageville')
    const cLocked = await (await get(`${LIST}/${hireC.id}`, recog)).text()
    check('rc old hire: still hidden without the unlock', JSON.parse(cLocked).address_stage === 'ready' && !shows(cLocked))

    // Name search: on the server, names only, never address or birthday data
    const search = async (q: string, extra = '', more = '') => {
      const res = await get(`${LIST}?q=${encodeURIComponent(q)}${more}`, recog, extra)
      const text = await res.text()
      return { status: res.status, text, body: res.ok ? JSON.parse(text) as { rows: Row[]; total: number; hasMore: boolean } : null }
    }
    const names = (rows: Row[]) => rows.map(r => String(r.name).toLowerCase())
    const one = await search('Rchirea')
    check('rc search: finds the hire by part of the name', !!one.body && one.body.rows.some(r => r.hire_id === hireA.id)
      && names(one.body.rows).every(n => n.includes('rchirea')) && !one.body.rows.some(r => r.hire_id === hireB.id))
    const all = await search('rchire', valid)
    const ours = [hireA.id, hireB.id, hireC.id, hireE.id, hireF.id]
    check('rc search: case-insensitive, every match is a name match', !!all.body && ours.every(id => all.body!.rows.some(r => r.hire_id === id))
      && names(all.body.rows).every(n => n.includes('rchire')))
    let addressHits = 0
    for (const q of ['Packageville', 'Welcome Lane', 'June', 'Zelda', 'Effie', 'Sammy']) {
      const r = await search(q, valid)
      if (!r.body || r.body.rows.some(row => ours.includes(row.hire_id))) addressHits++
      if (r.body && !names(r.body.rows).every(n => n.includes(q.toLowerCase()))) addressHits++
    }
    check('rc search: address, birthday, emergency contact and answers are never matched', addressHits === 0)
    check('rc search: results carry the list fields only, never an address or birthday (even unlocked)', !!all.body
      && all.body.rows.every(r => Object.keys(r).sort().join(',') === 'address,hire_id,name,questionnaire,start_date')
      && !has(all.text, LOCKED) && !has(all.text, NEVER))
    const paged = await search('Rchire', '', '&limit=2')
    const paged2 = await search('Rchire', '', '&limit=2&offset=2')
    check('rc search: pages like the list', paged.body?.rows.length === 2 && paged.body.hasMore && paged.body.total >= 5
      && paged2.body?.rows.length === 2 && !paged2.body.rows.some(r => paged.body!.rows.some(p => p.hire_id === r.hire_id)))
    const bad = await Promise.all(['%', '_', '*', 'a,b', 'a(b)', '<b>x</b>', '1987', 'x'.repeat(NAME_SEARCH_MAX + 1)].map(q => search(q)))
    check('rc search: wildcards, filter syntax, digits, HTML and over-long text → 400', bad.every(r => r.status === 400))
    check('rc search: unknown query keys → 400', (await get(`${LIST}?q=a&street=x`, recog)).status === 400)
    check('rc search: HR → 403, no session → 401', (await get(`${LIST}?q=Rchire`, hr)).status === 403 && (await get(`${LIST}?q=Rchire`)).status === 401)

    // A sent questionnaire: preferred name and answers on the same page
    await admin.from('getting_to_know_you').insert({
      user_id: hireA.id, status: 'submitted', answers: { preferredName: 'Sammy', funFact: 'x' }, important_people_enc: null,
      submitted_at: new Date().toISOString(),
    } as never)
    const withQ = await (await get(detailA, recog)).json() as Record<string, unknown> & { questionnaire?: { answers?: Record<string, unknown> } | null }
    check('rc detail: preferred name and the questionnaire on the hire page', withQ.preferred_name === 'Sammy'
      && withQ.questionnaire?.answers?.funFact === 'x')
    check('rc list: questionnaire now Sent', row(hireA.id, (await listRows()).rows)?.questionnaire === 'sent')

    // The old questionnaire page sends the reader to the hire page
    const old = await get(`/recognition/questionnaires/${hireA.id}`, recog)
    check('rc: the old questionnaire URL reaches the hire page', [303, 307, 308].includes(old.status)
      && (old.headers.get('location') ?? '').endsWith(`/recognition/hires/${hireA.id}`))

    // The PDF: the answers only, never the address or birthday (even with an unlock in place)
    const pdfRes = await get(`${LIST}/${hireA.id}/pdf`, recog, valid)
    const pdfText = Buffer.from(await pdfRes.arrayBuffer()).toString('latin1')
    check('rc PDF: made from the answers, no address or birthday', pdfRes.status === 200 && pdfText.startsWith('%PDF-')
      && pdfText.includes('Sammy') && !has(pdfText, LOCKED) && !has(pdfText, NEVER) && !/\bJune\b/.test(pdfText))
    check('rc PDF: HR → 403, outside the window still opens with a questionnaire', (await get(`${LIST}/${hireA.id}/pdf`, hr)).status === 403
      && (await get(`${LIST}/${hireF.id}/pdf`, recog)).status === 200)

    // The emailed code (needs 20261119_recognition_unlock.sql)
    const issue = async (code: string) => (await admin.rpc('issue_reveal_code', {
      p_hr_user_id: recog.id, p_hire_id: recog.id, p_group: 'recognition',
      p_code_hash: await hashRevealCode(recog.id, recog.id, 'recognition', code), p_ttl_seconds: 300,
    })).data === true
    const VERIFY = '/api/recognition/unlock/verify'
    if (!(await issue('111111'))) {
      console.log('INFO  recognition code checks skipped: run 20261119_recognition_unlock.sql first')
    } else {
      check('rc code: bad body → 400', (await post(VERIFY, { group: 'recognition', code: '12345' }, recog)).status === 400
        && (await post(VERIFY, { group: 'sin', code: '111111' }, recog)).status === 400
        && (await post(VERIFY, { group: 'recognition', code: '111111', hireId: hireA.id }, recog)).status === 400)
      check('rc code: a wrong code is refused', (await post(VERIFY, { group: 'recognition', code: '000000' }, recog)).status === 400)
      const ok = await post(VERIFY, { group: 'recognition', code: '111111' }, recog)
      const okText = await ok.text()
      const setCookie = (ok.headers.getSetCookie?.() ?? [ok.headers.get('set-cookie') ?? '']).find(c => c.startsWith(`${RECOGNITION_UNLOCK_COOKIE}=`)) ?? ''
      check('rc code: the right code unlocks (cookie set, no values in the reply)', ok.status === 200 && !!setCookie
        && /Path=\/api\/recognition/i.test(setCookie) && /HttpOnly/i.test(setCookie) && /Max-Age=1800/i.test(setCookie) && !has(okText, LOCKED))
      check('rc code: a used code is refused', (await post(VERIFY, { group: 'recognition', code: '111111' }, recog)).status === 400)
      const cookie = `; ${setCookie.split(';')[0]}`
      const viaCode = await (await get(detailA, recog, cookie)).json() as Record<string, unknown>
      check('rc code: after the code, approved hires show; a hire waiting for Personal Info still shows nothing',
        (viaCode.address as Record<string, string> | null)?.street === '77 Welcome Lane'
        && !shows(await (await get(`${LIST}/${hireB.id}`, recog, cookie)).text()))
      await issue('222222')
      await admin.from('reveal_codes').update({ expires_at: new Date(Date.now() - 60_000).toISOString() } as never)
        .eq('hr_user_id', recog.id).eq('grp', 'recognition').eq('used', false)
      check('rc code: an expired code is refused', (await post(VERIFY, { group: 'recognition', code: '222222' }, recog)).status === 400)
      const reqStatus = (await post('/api/recognition/unlock/request', { group: 'recognition' }, recog)).status
      check('rc code: with an approved hire, request answers (sent, or unavailable without email)', [200, 502, 503].includes(reqStatus))
      check('rc code: request refuses unknown keys', (await post('/api/recognition/unlock/request', { group: 'recognition', hireId: hireA.id }, recog)).status === 400)
    }

    // Audit: views, the list and every code outcome; never an address, birthday or answer
    const { data: audits } = await admin.from('audit_log').select('message').in('user_id', [recog.id, hireA.id, hireB.id, hireC.id, hireF.id])
    const msgs = (audits ?? []).map(a => a.message)
    check('rc audit: views, questionnaire views, the PDF and the list are recorded', msgs.some(m => m.includes('viewed the welcome package details'))
      && msgs.some(m => m.includes('(mailing address and birthday shown)')) && msgs.some(m => m.includes('opened the new hires list'))
      && msgs.some(m => m.includes('viewed the getting to know you questionnaire')) && msgs.some(m => m.includes('downloaded the getting to know you questionnaire')))
    if (msgs.some(m => m.includes('unlocked mailing addresses and birthdays'))) {
      check('rc audit: wrong, used, expired and successful codes are recorded', msgs.some(m => m.includes('entered a wrong reveal code for mailing addresses'))
        && msgs.some(m => m.includes('tried an expired or used reveal code for mailing addresses')))
    }
    check('rc audit: no address, birthday, answer, search text or personal field in any entry', !msgs.some(m => has(m, LOCKED) || has(m, NEVER)
      || m.includes('Sammy') || m.includes('Effie') || /rchire\b|search/i.test(m.replace(/<strong>[^<]*<\/strong>/g, ''))))
  } catch {
    check('recognition new hires server checks ran to the end', false)
  } finally {
    for (const id of users) await admin.auth.admin.deleteUser(id)
    console.log(`(temporary recognition accounts removed: ${users.length})`)
  }
}

// ── Phase 1: start dates are calendar dates, probation ends by calendar months ──

const TEST_ZONES = ['UTC', 'America/Toronto', 'Pacific/Auckland'] as const

function testCalendarDates() {
  const originalTz = process.env.TZ
  const offsets = new Set<number>()
  for (const tz of TEST_ZONES) {
    process.env.TZ = tz
    offsets.add(new Date(Date.UTC(2026, 11, 4, 3)).getTimezoneOffset())
    const at = `[TZ ${tz}]`

    // Display: Dec 4 is Dec 4 in every style and every zone
    check(`dates ${at}: short shows Dec 4, 2026`, /^Dec\.? 4, 2026$/.test(formatCalendarDate('2026-12-04', 'short')))
    check(`dates ${at}: long shows December 4, 2026`, formatCalendarDate('2026-12-04', 'long') === 'December 4, 2026')
    check(`dates ${at}: month and day shows Dec 4`, /^Dec\.? 4$/.test(formatCalendarDate('2026-12-04', 'monthDay')))
    check(`dates ${at}: emails read Friday, December 4, 2026`, readableDate('2026-12-04') === 'Friday, December 4, 2026')
    check(`dates ${at}: Jan 1 stays Jan 1 (year boundary)`, formatCalendarDate('2027-01-01', 'long') === 'January 1, 2027')
    // Toronto daylight-saving change days (2026-03-08, 2026-11-01) and the day after
    check(`dates ${at}: DST change days show as themselves`,
      formatCalendarDate('2026-03-08', 'long') === 'March 8, 2026' && formatCalendarDate('2026-11-01', 'long') === 'November 1, 2026'
      && formatCalendarDate('2026-11-02', 'long') === 'November 2, 2026')
    check(`dates ${at}: day arithmetic across DST changes`,
      addCalendarDays('2026-03-07', 1) === '2026-03-08' && addCalendarDays('2026-03-08', 1) === '2026-03-09'
      && addCalendarDays('2026-10-31', 2) === '2026-11-02' && calendarDaysBetween('2026-03-01', '2026-03-15') === 14
      && calendarDaysBetween('2026-10-25', '2026-11-08') === 14)

    // Emails: the start date in the manager notice, the Recognition notice and the welcome email
    const ctx = { hireName: 'Date Test', firstName: 'Date', startDate: readableDate('2026-12-04'), section: null, taskNames: [], link: 'https://example.com/x' }
    const manager = JSON.stringify(noticeEmail('manager_plan_requested', ctx))
    const recog   = JSON.stringify(noticeEmail('recognition_new_hire', ctx))
    const welcome = JSON.stringify(welcomeEmail({ firstName: 'Date', startDate: readableDate('2026-12-04'), office: null, link: 'https://example.com/x', ttlSeconds: 3600 }))
    check(`dates ${at}: manager, Recognition and welcome emails say December 4, never December 3`,
      [manager, recog, welcome].every(t => t.includes('December 4, 2026') && !t.includes('December 3')))

    // Probation: same day of the month, clamped to the end of a shorter month
    check(`dates ${at}: 6 months from 2026-12-04 is 2027-06-04`, probationEndDate('2026-12-04', '6 Months') === '2027-06-04')
    check(`dates ${at}: 3 months from 2026-12-04 is 2027-03-04`, probationEndDate('2026-12-04', '3 Months') === '2027-03-04')
    check(`dates ${at}: waived has no end`, probationEndDate('2026-12-04', 'Waived') === null)
    check(`dates ${at}: 3 months from 2026-11-30 clamps to 2027-02-28`, probationEndDate('2026-11-30', '3 Months') === '2027-02-28')
    check(`dates ${at}: 3 months from 2027-11-30 clamps to 2028-02-29 (leap year)`, probationEndDate('2027-11-30', '3 Months') === '2028-02-29')
    check(`dates ${at}: 6 months from 2027-08-31 is 2028-02-29; from 2026-08-31 is 2027-02-28`,
      probationEndDate('2027-08-31', '6 Months') === '2028-02-29' && probationEndDate('2026-08-31', '6 Months') === '2027-02-28')
    check(`dates ${at}: a leap day start: 2028-02-29 + 6 months is 2028-08-29`, probationEndDate('2028-02-29', '6 Months') === '2028-08-29')
    check(`dates ${at}: month arithmetic: 31st into 30-day months, and backwards`,
      addCalendarMonths('2027-01-31', 3) === '2027-04-30' && addCalendarMonths('2027-03-31', -1) === '2027-02-28'
      && addCalendarMonths('2026-12-15', 1) === '2027-01-15')

    // "Today" is the Toronto date, whatever the machine's zone
    check(`dates ${at}: today is the Toronto date (10 pm Dec 3 in Toronto is still Dec 3)`,
      todayCalendarDate(new Date('2026-12-04T03:00:00Z')) === '2026-12-03'
      && todayCalendarDate(new Date('2026-12-04T05:00:00Z')) === '2026-12-04')
    check(`dates ${at}: today around the DST changes`,
      todayCalendarDate(new Date('2026-03-08T04:59:00Z')) === '2026-03-07' && todayCalendarDate(new Date('2026-03-08T05:00:00Z')) === '2026-03-08'
      && todayCalendarDate(new Date('2026-11-01T03:59:00Z')) === '2026-10-31' && todayCalendarDate(new Date('2026-11-01T04:00:00Z')) === '2026-11-01')

    // Starting soon (app/api/hr/dashboard/route.ts): within 30 calendar days of the Toronto today
    const today = todayCalendarDate(new Date('2026-11-23T15:00:00Z'))
    const in30 = addCalendarDays(today, 30)
    const soon = ['2026-11-22', '2026-11-23', '2026-12-04', '2026-12-23', '2026-12-24'].filter(d => d >= today && d <= in30)
    check(`dates ${at}: starting soon keeps Nov 23 to Dec 23 (Dec 4 included)`, soon.join() === '2026-11-23,2026-12-04,2026-12-23')
    // Reminder timing: business days do not move with the zone
    check(`dates ${at}: reminder business days unchanged (Fri Nov 20 to Thu Nov 26 = 4)`, businessDaysBetween('2026-11-20', '2026-11-26') === 4)
  }
  if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz
  check('dates: the time zone really changed between runs', offsets.size === TEST_ZONES.length)

  // What caused the bug, so the guard below means something: midnight UTC read in Toronto
  check('dates: (cause) new Date("2026-12-04") read in Toronto is Dec 3',
    new Date('2026-12-04').toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }) === '2026-12-03')

  check('dates: real dates only', isCalendarDate('2026-12-04') && !isCalendarDate('2026-02-30') && !isCalendarDate('2026-13-01')
    && !isCalendarDate('2026-12-04T00:00:00Z') && !isCalendarDate('12/04/2026'))
  check('dates: probation choices are the HR form\'s', PROBATION_PERIODS.join() === '3 Months,6 Months,Waived')

  // Source checks: nothing parses a calendar date with new Date(...) any more
  const files = ['app', 'lib', 'components'].flatMap(dir => listSource(dir))
  const offenders = files.filter(f => /new Date\([^)]*(start_date|hire_start_date|probation_end_date|form_deadline|due_date|startDate)\b/.test(readFileSync(f, 'utf8')))
  check('dates: no page, route or helper parses a start date, deadline or probation end with new Date()', offenders.length === 0)
  const create = readFileSync('app/api/hr/hires/route.ts', 'utf8')
  check('dates: hire creation stores no probation end (and no 90 or 180 days)',
    !/probation_end_date/.test(create) && !/\b(90|180)\b/.test(create)
    && /PROBATION_PERIODS/.test(create) && !/const PROBATION_PERIODS/.test(create))

  // The probation end is calculated from the start date and period every time, never stored
  const existing = { start_date: '2026-12-04', probation_period: '6 Months', probation_end_date: '2027-06-01' }
  check('probation: an existing hire with the old stored 2027-06-01 shows 2027-06-04', hireProbationEnd(existing) === '2027-06-04')
  check('probation: changing the start date changes the end', hireProbationEnd({ ...existing, start_date: '2027-01-11' }) === '2027-07-11')
  check('probation: changing 6 months to 3 months changes the end', hireProbationEnd({ ...existing, probation_period: '3 Months' }) === '2027-03-04')
  check('probation: a start date of Nov 30 with 3 months clamps to Feb 28', hireProbationEnd({ start_date: '2026-11-30', probation_period: '3 Months' }) === '2027-02-28')
  check('probation: waived, no start date or an unknown period has no end',
    hireProbationEnd({ ...existing, probation_period: 'Waived' }) === null
    && hireProbationEnd({ ...existing, start_date: null }) === null
    && hireProbationEnd({ ...existing, probation_period: '180 days' }) === null
    && hireProbationEnd({ ...existing, start_date: '2026-12-04T00:00:00Z' }) === null)
  check('probation: the HR record calculates the end from the profile, never the stored column',
    /probation_end_date:\s+hireProbationEnd\(profile\)/.test(readFileSync('app/api/hr/hires/[id]/route.ts', 'utf8')))
  const readsStored = files.filter(f => f !== 'app/api/hr/hires/[id]/route.ts' && f !== 'app/hr/newhire/[id]/page.tsx' && f !== 'types/index.ts'
    && /probation_end_date/.test(readFileSync(f, 'utf8')))
  check('probation: no other code reads or writes a stored probation end', readsStored.length === 0)
  check('probation: the only screen showing it uses the calculated value from the HR record',
    /Ends \{formatCalendarDate\(hire\.probation_end_date, 'long'\)\}/.test(readFileSync('app/hr/newhire/[id]/page.tsx', 'utf8')))
  check('probation: the profile type has no stored probation end column',
    !/^\s{2}probation_end_date:\s+string \| null$/m.test(readFileSync('types/index.ts', 'utf8')))
  check('dates: hire creation refuses impossible dates', /isoDate\s*=\s*z\.string\(\)\.max\(10\)\.refine\(isCalendarDate\)/.test(create))
  check('dates: the shared badge date shows calendar dates through formatCalendarDate',
    /isCalendarDate\(iso\)\) return formatCalendarDate\(iso, 'short'\)/.test(readFileSync('components/ui/PlanBadges.tsx', 'utf8')))
  check('dates: payroll list, payroll hire page and both stakeholder pages use the shared formatter',
    /isCalendarDate\(iso\)\) return formatCalendarDate/.test(readFileSync('app/payroll/dashboard/page.tsx', 'utf8'))
    && /formatCalendarDate\(hire\.start_date/.test(readFileSync('app/payroll/newhire/[id]/page.tsx', 'utf8'))
    && /formatCalendarDate\(hire\.hire_start_date/.test(readFileSync('app/stakeholder/dashboard/page.tsx', 'utf8'))
    && /formatCalendarDate\(hireGroup\.hire_start_date/.test(readFileSync('app/stakeholder/newhire/[id]/page.tsx', 'utf8')))
  const hrPage = readFileSync('app/hr/newhire/[id]/page.tsx', 'utf8')
  check('dates: HR hire page formats start, deadline and probation end, and "Date signed" is the signing date',
    /formatCalendarDate\(hire\.start_date/.test(hrPage) && /formatCalendarDate\(hire\.form_deadline/.test(hrPage)
    && /Ends \{formatCalendarDate\(hire\.probation_end_date/.test(hrPage) && /policy_signed_at/.test(hrPage)
    && !/Date signed<\/dt><dd>\{hire\.start_date\}/.test(hrPage))
  check('dates: manager, PM, clearance, Recognition and HR dashboard pages show start dates with the shared formatter',
    ['app/manager/dashboard/page.tsx', 'app/manager/newhire/[id]/page.tsx', 'app/project-mgmt/dashboard/page.tsx',
     'app/project-mgmt/newhire/[id]/page.tsx', 'app/clearance/newhire/[id]/page.tsx', 'app/recognition/dashboard/NewHiresPanel.tsx',
     'app/recognition/hires/[id]/page.tsx', 'app/hr/dashboard/page.tsx']
      .every(f => /formatPlanDate\([a-zA-Z.]*start_date\)/.test(readFileSync(f, 'utf8'))))
  check('dates: "today" and starting soon come from the Toronto calendar date',
    /todayCalendarDate\(\)/.test(readFileSync('lib/manager-plan.ts', 'utf8'))
    && /addCalendarDays\(today, 30\)/.test(readFileSync('app/api/hr/dashboard/route.ts', 'utf8')))
}

function listSource(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = `${dir}/${e.name}`
    if (e.isDirectory()) out.push(...listSource(p))
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p)
  }
  return out
}

// ── Phase 3: Driver's License front and back, work permit for a SIN starting with 9 ──

function testLicenceSidesAndWorkPermit() {
  const td1 = [doc('td1_federal'), doc('td1_provincial')]
  const front = doc('drivers_license'), back = doc('drivers_license_back')
  const done = (docs: HireDoc[], req = {}) => computeSubmission(FORMS_SENT, docs, req).complete

  // Both sides required for the Driver's License option
  check('licence: front and back together complete the ID', done([...td1, front, back]))
  check('licence: the front alone is not enough', !done([...td1, front]) && computeDocumentStatus([...td1, front]) === 'pending')
  check('licence: the back alone is not enough', !done([...td1, back]))
  check('licence: front only says exactly what is missing', computeDocumentsItem([...td1, front]).missing.join() === 'Driver’s License: back')
  check('licence: back only asks for the front', computeDocumentsItem([...td1, back]).missing.join() === 'Driver’s License: front')
  check('licence: nothing uploaded names the whole ID slot', computeDocumentsItem(td1).missing.join() === 'an ID (Driver’s License front and back, or Alternative ID)')
  check('licence: approved only when both sides are approved',
    computeDocumentsItem([doc('td1_federal', 'approved'), doc('td1_provincial', 'approved'), doc('drivers_license', 'approved'), doc('drivers_license_back', 'approved')]).status === 'approved'
    && computeDocumentsItem([doc('td1_federal', 'approved'), doc('td1_provincial', 'approved'), doc('drivers_license', 'approved'), back]).status === 'review')
  check('licence: one side rejected flags the hire and names that side',
    computeDocumentStatus([...td1, doc('drivers_license', 'rejected'), back]) === 'flagged'
    && computeDocumentsItem([...td1, doc('drivers_license', 'rejected'), back]).flagged.join() === 'Driver’s License: front')
  check('licence: a rejected extra licence side never flags a hire whose Alternative ID is fine',
    computeDocumentStatus([...td1, doc('alternative_id'), doc('drivers_license', 'rejected')]) === 'review')

  // Company vehicle: the licence, both sides, is the only ID
  check('company vehicle: front alone is not enough', !done([...td1, front], { companyVehicle: true }))
  check('company vehicle: an Alternative ID is still not enough', !done([...td1, doc('alternative_id')], { companyVehicle: true }))
  check('company vehicle: both sides complete it', done([...td1, front, back], { companyVehicle: true }))

  // Alternative ID: unchanged, a single upload
  check('alternative ID: one upload still satisfies the ID slot', done([...td1, doc('alternative_id')]))
  check('alternative ID: with a half licence, the Alternative ID is enough', done([...td1, front, doc('alternative_id')]))

  // Work permit: a conditional required slot
  const wp = { needsWorkPermit: true }
  check('work permit: not required without the flag', done([...td1, front, back]) && requiredDocumentSlots({}).length === 3)
  check('work permit: required with the flag, Documents not complete without it',
    !done([...td1, front, back], wp) && requiredDocumentSlots(wp).length === 4
    && computeDocumentsItem([...td1, front, back], wp).missing.join() === 'Work permit (your SIN starts with 9)')
  check('work permit: uploaded completes Documents', done([...td1, front, back, doc('work_permit')], wp))
  check('work permit: rejected flags Documents', computeDocumentStatus([...td1, front, back, doc('work_permit', 'rejected')], wp) === 'flagged')
  check('work permit: with a company vehicle both rules apply',
    !done([...td1, doc('alternative_id'), doc('work_permit')], { companyVehicle: true, needsWorkPermit: true })
    && done([...td1, front, back, doc('work_permit')], { companyVehicle: true, needsWorkPermit: true }))
  check('work permit: the hire status follows it (approved only with the permit approved)',
    computeHireStatus(['approved', 'approved', 'approved', 'approved'], [doc('td1_federal', 'approved'), doc('td1_provincial', 'approved'), doc('alternative_id', 'approved')], wp).status !== 'approved'
    && computeHireStatus(['approved', 'approved', 'approved', 'approved'], [doc('td1_federal', 'approved'), doc('td1_provincial', 'approved'), doc('alternative_id', 'approved'), doc('work_permit', 'approved')], wp).status === 'approved')

  // The flag from the SIN digits at save time
  check('work permit: a SIN starting with 9 needs one', sinNeedsWorkPermit('912345678'))
  check('work permit: other SINs do not', !sinNeedsWorkPermit('123456782') && !sinNeedsWorkPermit('812345678') && !sinNeedsWorkPermit('') && !sinNeedsWorkPermit('9123'))

  // Labels: HR, payroll and the clearance reviewer always see the side
  check('labels: both sides are labelled', documentDisplayLabel('drivers_license', 'Driver\'s License') === 'Driver’s License: front'
    && documentDisplayLabel('drivers_license_back', null) === 'Driver’s License: back' && documentDisplayLabel('work_permit', 'x') === 'Work Permit')
  check('labels: a trade licence keeps the hire\'s chosen name', documentDisplayLabel('trade_license', 'HVAC License') === 'HVAC License')
  check('uploads: the back is an upload slot with the same file rules', validSlot('document', 'drivers_license_back')
    && JSON.stringify(allowedTypes('document', 'drivers_license_back')) === JSON.stringify(allowedTypes('document', 'drivers_license')))
  check('clearance: both sides count as ID documents', ID_DOCUMENT_TYPES.includes('drivers_license') && ID_DOCUMENT_TYPES.includes('drivers_license_back') && ID_DOCUMENT_TYPES.includes('alternative_id'))

  // Source checks: the wiring nobody can test without the browser
  const sinRoute = readFileSync('app/api/forms/sin/route.ts', 'utf8')
  check('SIN route: the flag is computed from the digits and saved in the same statement as the SIN',
    /sinNeedsWorkPermit\(sinDigits\)/.test(sinRoute) && /upsert\(\{ \.\.\.row, needs_work_permit: needsWorkPermit \}/.test(sinRoute))
  check('SIN route: the SIN is never logged, and only the flag is returned',
    !/console\.[a-z]+\([^)]*(sinDigits|parsed\.data)/.test(sinRoute) && /needsWorkPermit \}\)/.test(sinRoute) && !/json\(\{[^}]*sinDigits/.test(sinRoute))
  check('requirements: every status calculation reads the work permit flag (no hand-built requirements)',
    ['app/api/hr/dashboard/route.ts', 'app/api/hr/hires/route.ts', 'app/api/manager/hires/route.ts', 'app/api/hr/hires/[id]/overview/route.ts',
     'app/api/hr/hires/[id]/route.ts', 'lib/submission-server.ts', 'lib/reminders.ts', 'lib/hire-status.ts']
      .every(f => !/\{ companyVehicle: (vehicleHires|hasCompanyVehicle)[^}]*\}\s*\)/.test(readFileSync(f, 'utf8'))))
  const marley = readFileSync('app/api/stakeholder/vehicle/[hireId]/license/route.ts', 'utf8')
  check('Marley: one side at a time, both sides approved, 60-second link, audited with the side',
    /side: z\.enum\(\['front', 'back'\]\)/.test(marley) && /license\.status !== 'approved'/.test(marley)
    && /getDocumentSignedUrl/.test(marley) && /Driver’s License \(\$\{side\}\)/.test(marley))
  const docsPage = readFileSync('app/newhire/forms/documents/page.tsx', 'utf8')
  // One "Driver's License" card holding two clearly labelled sides, each still saved as its own document
  check('Documents page: one licence card with front and back sides (two documents) and the work permit notice',
    docsPage.includes('title="Driver\'s License"')
    && docsPage.includes('LICENCE_FRONT_LABEL = "Driver\'s License: front"') && docsPage.includes('LICENCE_BACK_LABEL  = "Driver\'s License: back"')
    && /type: 'drivers_license',\s+side: 'Front'/.test(docsPage) && /type: 'drivers_license_back', side: 'Back'/.test(docsPage)
    && docsPage.includes('Your SIN starts with 9, so we also need a copy of your work permit.') && /needsExpiry="optional"/.test(docsPage))
  const sinPage = readFileSync('app/newhire/forms/sin/page.tsx', 'utf8')
  check('SIN page: the notice and a required work permit upload when the SIN starts with 9',
    /Your SIN starts with 9, so we also need a copy of your work permit\./.test(sinPage)
    && /\{showWorkPermit && <WorkPermitCard \/>\}/.test(sinPage) && /uploadDocument\('work_permit'/.test(sinPage))
}

// ── Documents page: where to get the two TD1 forms (a link to the CRA, tax form cards only) ──
function testTaxFormLinks() {
  const CRA = 'https://www.canada.ca/en/revenue-agency/services/forms-publications/td1-personal-tax-credits-returns.html'
  check('TD1 links: one shared constant, exactly the CRA page, HTTPS, no query or fragment',
    CRA_TD1_FORMS_URL === CRA && new URL(CRA_TD1_FORMS_URL).protocol === 'https:'
    && new URL(CRA_TD1_FORMS_URL).search === '' && new URL(CRA_TD1_FORMS_URL).hash === '')

  // Render the real component and read the link it produces
  const linkOf = (html: string) => {
    const a = html.match(/<a [^>]*>/)?.[0] ?? ''
    const attr = (name: string) => a.match(new RegExp(`${name}="([^"]*)"`))?.[1]
    return { href: attr('href'), target: attr('target'), rel: attr('rel'), cls: attr('class'), count: (html.match(/<a /g) ?? []).length }
  }
  const fed  = renderToStaticMarkup(createElement(TaxFormGuide, { docType: 'td1_federal' }))
  const prov = renderToStaticMarkup(createElement(TaxFormGuide, { docType: 'td1_provincial' }))
  for (const [name, html, label] of [['federal', fed, 'Get the federal TD1 form'], ['provincial', prov, 'Get your provincial TD1 form']] as const) {
    const l = linkOf(html)
    check(`TD1 links: the ${name} link goes to exactly the CRA page`, l.count === 1 && l.href === CRA)
    check(`TD1 links: the ${name} link opens in a new tab with noopener noreferrer`, l.target === '_blank' && l.rel === 'noopener noreferrer')
    check(`TD1 links: the ${name} link has its label, says it opens a new tab, and shows an icon`,
      html.includes(`${label}<span class="form-sr-only"> (opens in a new tab)</span>`) && /<svg[^>]*aria-hidden="true"/.test(html))
    check(`TD1 links: the ${name} link uses the quiet secondary button, not the primary`,
      (l.cls ?? '').split(' ').includes('form-btn-secondary') && !(l.cls ?? '').includes('form-btn-primary'))
  }
  check('TD1 links: the federal instruction', fed.includes('Get the form from the Canada Revenue Agency, fill it in, save it as a PDF, then upload it below.'))
  check('TD1 links: the provincial instruction names the three forms',
    prov.includes('Get the form for the province you will work in (Ontario TD1ON, Nova Scotia TD1NS or New Brunswick TD1NB) from the Canada Revenue Agency, fill it in, save it as a PDF, then upload it below.'))
  check('TD1 links: sentence case, no exclamation marks', !/!/.test(Object.values(TAX_FORM_GUIDES).map(g => g.text + g.link).join(' ')))

  // Only on the two tax form cards: every other card on the page, the SIN page and the void cheque
  // (banking page) have no guide and no CRA link
  const docsPage = readFileSync('app/newhire/forms/documents/page.tsx', 'utf8')
  const cards = docsPage.split(/<DocCard(?:Shell)?\b/).slice(1)
  const cardOf = (marker: string) => cards.filter(c => c.includes(marker))
  check('TD1 links: shown on the federal and provincial cards, above the drop box',
    cardOf('docType="td1_federal"').length === 1 && cardOf('docType="td1_federal"')[0].includes('<TaxFormGuide docType="td1_federal" />')
    && cardOf('docType="td1_provincial"').length === 1 && cardOf('docType="td1_provincial"')[0].includes('<TaxFormGuide docType="td1_provincial" />')
    && (docsPage.match(/<TaxFormGuide /g) ?? []).length === 2)
  const others = ['title="Driver\'s License"', 'docType="alternative_id"', 'docType="proof_of_insurance"', 'docType="cpic_background_check"', 'docType="work_permit"']
  check('TD1 links: not shown on the licence, alternative ID, insurance, CPIC or work permit cards',
    others.every(m => cardOf(m).length === 1 && !/TaxFormGuide|CRA_TD1|canada\.ca/.test(cardOf(m)[0])))
  check('TD1 links: not on the SIN page (work permit), the banking page (void cheque) or the shared upload card',
    ['app/newhire/forms/sin/page.tsx', 'app/newhire/forms/banking/page.tsx', 'components/newhire/DocumentUpload.tsx']
      .every(f => !/TaxFormGuide|CRA_TD1|canada\.ca/.test(readFileSync(f, 'utf8'))))
  check('TD1 links: the URL is written in one place only',
    !readFileSync('components/newhire/TaxFormGuide.tsx', 'utf8').includes('canada.ca') && !docsPage.includes('canada.ca'))
}

async function main() {
  testTaxFormLinks()
  testLicenceSidesAndWorkPermit()
  testCalendarDates()
  await testDocumentsCompletion()
  testFormOrder()
  await testCompletionOrders()
  testUploadPaths()
  await testUploadTickets()
  await testServerReadsAndUploads()
  testQuestionnaireValidation()
  testQuestionnaireNotCounted()
  testQuestionnaireStorageAndPdf()
  await testQuestionnaireServer()
  testRecognitionWindow()
  await testRecognitionUnlock()
  await testRecognitionHiresServer()
  testNames()
  testText()
  testEmail()
  testPhone()
  testPhoneTyping()
  testPostalAndProvince()
  testSin()
  testBanking()
  testDateOfBirth()
  testPasswordsAndFiles()
  testReviewBodies()
  await testBodySize()
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exitCode = failed ? 1 : 0
}

main().catch(() => { console.log('FAIL  script error'); process.exitCode = 1 })
