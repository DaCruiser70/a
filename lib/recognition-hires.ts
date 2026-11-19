// The recognition role's "New hires" list and each hire's page: welcome-package details and the
// "Getting to know you" questionnaire. Pure, no server imports, so the pages and the test scripts
// share the same rules.
//
// Every hire stays on the list and keeps their page for as long as their profile exists: there is no
// time window. The one number for this feature lives here: the unlock length.

import type { GtkyAnswers } from '@/lib/getting-to-know-you'

// ── Reveal unlock ──
// One emailed code unlocks mailing addresses and birthdays for every approved hire, for this long,
// in the session it was entered in. Then they are hidden again (server and page).
export const RECOGNITION_UNLOCK_MINUTES = 30
export const RECOGNITION_UNLOCK_SECONDS = RECOGNITION_UNLOCK_MINUTES * 60

export const NOT_PROVIDED = 'Not provided yet'

// ── Birthday: month and day only ──

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const

// "March 14" from a stored "YYYY-MM-DD". The year is dropped here, on the server, and never leaves it.
export function birthdayMonthDay(dateOfBirth: string | null | undefined): string | null {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(dateOfBirth ?? '')
  if (!m) return null
  const month = Number(m[1]), day = Number(m[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return `${MONTHS[month - 1]} ${day}`
}

// ── Mailing address ──

export type MailingAddress = { street: string; city: string; province: string; postal_code: string }

export function addressComplete(a: Partial<Record<keyof MailingAddress, string | null>> | null | undefined): boolean {
  return !!a && !!a.street?.trim() && !!a.city?.trim() && !!a.province?.trim() && !!a.postal_code?.trim()
}

// Two lines, as on an envelope: "123 Main St" / "Oakville, Ontario  L6J 1A1"
export function addressLines(a: MailingAddress): [string, string] {
  return [a.street, `${a.city}, ${a.province}  ${a.postal_code}`]
}

// ── HR approval ──
// The address and birthday follow HR's approval of the hire's Personal Info form
// (personal_info.form_status, one status per form). Only 'approved' opens them; a flag, a new
// submission or HR moving it back closes them again on the next request.
//   no row, or never submitted          → waiting_hire
//   submitted, not approved (incl. flag) → waiting_hr
//   approved                             → ready
export type AddressStage = 'ready' | 'waiting_hire' | 'waiting_hr'

export type PersonalInfoStatus = { form_status: string | null; submitted_at: string | null } | null | undefined

export function personalInfoStage(row: PersonalInfoStatus): AddressStage {
  if (!row || !row.submitted_at) return 'waiting_hire'
  return row.form_status === 'approved' ? 'ready' : 'waiting_hr'
}

// The list's label (after "Address: ") and the hire page's line for each stage
export const ADDRESS_STAGE_LABEL: Record<AddressStage, string> = {
  ready:        'Ready',
  waiting_hire: 'Waiting for hire',
  waiting_hr:   'Waiting for HR',
}
export const ADDRESS_STAGE_MESSAGE: Record<Exclude<AddressStage, 'ready'>, string> = {
  waiting_hire: 'Waiting for the new hire to complete Personal Info.',
  waiting_hr:   'Waiting for HR to approve Personal Info before you can see this.',
}

// ── Name search ──
// The list's search box: names only. Letters (any language), spaces, apostrophes, hyphens and
// periods, so it can never carry a wildcard or a filter of its own into the query.
export const NAME_SEARCH_MAX = 60
export const NAME_SEARCH_PATTERN = /^[\p{L}\p{M} '’.-]*$/u

// ── API shapes ──

export type RecognitionHireRow = {
  hire_id:       string
  name:          string
  start_date:    string | null
  questionnaire: 'sent' | 'not_sent'
  address:       AddressStage
}

export type RecognitionHireDetail = {
  name:           string
  preferred_name: string | null
  start_date:     string | null
  address_stage:  AddressStage
  // Whether each is on file; false unless address_stage is 'ready'
  address_ready:  boolean
  birthday_ready: boolean
  // Only when address_stage is 'ready' and the session is unlocked; otherwise absent from the response
  unlocked_until?: string
  address?:        MailingAddress | null
  birthday?:       string | null
  // The sent questionnaire (a draft is never included), or null
  questionnaire:  { submitted_at: string | null; answers: GtkyAnswers } | null
}
