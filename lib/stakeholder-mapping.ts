// Maps equipment item IDs to the stakeholder email(s) responsible for them.
// Items not listed here have no stakeholder and are skipped during notification.
// Company Vehicle is not here: it is a sequence (VEHICLE_STEP_EMAILS below), not one task per person.
// Gas Card was removed from provisioning (its old tasks stay in stakeholder_tasks, untouched).
export const STAKEHOLDER_MAP: Record<string, string[]> = {
  access:        ['gboudreau@aemltd.com'],
  jonas_regular: ['melement@aemltd.com'],
  jonas_emobile: ['melement@aemltd.com'],
}

// Company Vehicle, in order. These are existing stakeholder accounts, looked up by profiles.aem_email
// (and the 'stakeholder' role):
//   rob      Rob Lloyd: fills the vehicle details
//   heather  Heather Hunter: checks, edits and completes them
//   marley   Marley Element: vehicle insurance (the same account that has the Jonas tasks)
// Morley Norman is no longer part of the vehicle process.
export const VEHICLE_STEP_EMAILS = {
  rob:     'rlloyd@aemltd.com',
  heather: 'hhunter@aemltd.com',
  marley:  'melement@aemltd.com',
} as const

// HR-confirmed items (Phase 4): confirmed by the named HR people below from the hire's HR Equipment
// page, not by a stakeholder. ONE task per hire and item; either person can confirm it, and once one
// does it is done for both. Only these accounts (holding the hr role) can confirm them: the shared
// hr@ account and other HR users cannot, so the confirmation always names a real person.
//   Kavi Jegatheesan, Charmaine Camannong
export const HR_CONFIRMER_EMAILS: readonly string[] = ['kjegatheesan@aemltd.com', 'ccamannong@aemltd.com']
export const HR_CONFIRM_ITEMS: readonly string[] = ['phone', 'training', 'benefits', 'timesheet']

export function isHrConfirmItem(taskKey: string): boolean {
  return HR_CONFIRM_ITEMS.includes(taskKey)
}

// Tests only, never in production: extra confirmer addresses from TEST_HR_CONFIRMER_EMAILS, and only
// @example.com ones, so the test scripts use temporary accounts instead of the real people's
function testConfirmerEmails(): string[] {
  if (process.env.NODE_ENV === 'production') return []
  return (process.env.TEST_HR_CONFIRMER_EMAILS ?? '').split(',')
    .map(e => e.trim().toLowerCase())
    .filter(e => /^[a-z0-9._+-]{1,64}@example\.com$/.test(e))
}

export function isHrConfirmerEmail(email: string | null | undefined): boolean {
  if (!email) return false
  const e = email.trim().toLowerCase()
  return HR_CONFIRMER_EMAILS.includes(e) || testConfirmerEmails().includes(e)
}

// Task keys retired from provisioning: never generated again and not shown in active lists
export const RETIRED_TASK_KEYS: readonly string[] = ['gascard']

// Human-readable labels matching EQUIPMENT_LIST in the HR detail page.
// Only items that are mapped to a stakeholder need a label here — the
// notify route uses this to set task_name when inserting stakeholder_tasks rows.
export const EQUIPMENT_LABELS: Record<string, string> = {
  laptop:        'Laptop / Computer',
  phone:         'Mobile Phone',
  software:      'Software Licenses',
  access:        'Access Card / Key Fob',
  vehicle:       'Company Vehicle',
  training:      'Safety Training',
  jonas_regular: 'Jonas Access — Regular',
  jonas_emobile: 'Jonas Access — e-Mobile',
  benefits:      'Benefits Setup',
  timesheet:     'Timesheet Access',
}
