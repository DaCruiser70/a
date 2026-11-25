// The documents a hire must have approved for the "Documents" item (one of the 5 onboarding items).
// The ONLY place the required slots and their rules are defined. No server imports.
//
// A slot lists one or more OPTIONS; an option is a set of document types that must ALL be on file.
// The slot is met by any one option:
//   TD1 Federal, TD1 Provincial   one type each
//   ID                            Driver's License (front AND back), or an Alternative ID (passport
//                                 or other government photo ID): one of the two options is enough
//   ID, company vehicle           Driver's License (front AND back) only: insurance needs it
//   Work permit                   only when the hire's SIN starts with 9 (a temporary resident). The
//                                 SIN route stores sin_info.needs_work_permit when the SIN is saved;
//                                 the SIN is never read again for this.
// Every other document type is optional and never affects progress or status.
//
// Driver's License sides: 'drivers_license' is the FRONT (every licence uploaded before the sides
// were split is a single file, so it counts as the front and the hire is asked for the back), and
// 'drivers_license_back' is the back.

export type RequiredDocumentSlot = {
  key:     string
  label:   string                            // used in "Waiting on hire: …"
  short:   string                            // compact label
  options: readonly (readonly string[])[]    // any one option, with every type in it, meets the slot
  types:   readonly string[]                 // every type the slot accepts (all options together)
}

export const DRIVERS_LICENSE_TYPE      = 'drivers_license'        // the front
export const DRIVERS_LICENSE_BACK_TYPE = 'drivers_license_back'
export const DRIVERS_LICENSE_SIDES     = [DRIVERS_LICENSE_TYPE, DRIVERS_LICENSE_BACK_TYPE] as const
export const ALTERNATIVE_ID_TYPE       = 'alternative_id'
export const WORK_PERMIT_TYPE          = 'work_permit'

// Fixed labels for the document types the rules name. HR, payroll and the clearance reviewer see
// these (not the label the browser sent), so both licence sides are always told apart.
export const DOCUMENT_TYPE_LABELS: Record<string, string> = {
  td1_federal:           'TD1 Federal Tax Form',
  td1_provincial:        'TD1 Provincial Tax Form',
  drivers_license:       'Driver’s License: front',
  drivers_license_back:  'Driver’s License: back',
  alternative_id:        'Alternative ID',
  proof_of_insurance:    'Proof of Insurance',
  cpic_background_check: 'CPIC Background Check',
  work_permit:           'Work Permit',
}

// The label to show for a stored document: the fixed one for a known type, else what was stored
// (trade licences and certifications carry the hire's chosen name)
export function documentDisplayLabel(documentType: string, storedLabel: string | null | undefined): string {
  return DOCUMENT_TYPE_LABELS[documentType] ?? storedLabel ?? 'Document'
}

const slot = (key: string, label: string, short: string, options: (readonly string[])[]): RequiredDocumentSlot =>
  ({ key, label, short, options, types: [...new Set(options.flat())] })

export const REQUIRED_DOCUMENT_SLOTS: readonly RequiredDocumentSlot[] = [
  slot('td1_federal',    'TD1 Federal Tax Form',    'TD1 Federal',    [['td1_federal']]),
  slot('td1_provincial', 'TD1 Provincial Tax Form', 'TD1 Provincial', [['td1_provincial']]),
  slot('id', 'an ID (Driver’s License front and back, or Alternative ID)', 'ID', [DRIVERS_LICENSE_SIDES, [ALTERNATIVE_ID_TYPE]]),
]

export type RequiredSlotKey = 'td1_federal' | 'td1_provincial' | 'id' | 'work_permit'

// The accepted ID types (used by the clearance package too, which needs an ID on file)
export const ID_DOCUMENT_TYPES: readonly string[] = REQUIRED_DOCUMENT_SLOTS.find(s => s.key === 'id')!.types

// What changes the required slots for one hire
export type DocumentRequirements = { companyVehicle?: boolean; needsWorkPermit?: boolean }

// The ID slot for a company-vehicle hire: the Driver's License, both sides
const VEHICLE_ID_SLOT = slot('id', 'Driver’s License front and back (required for company vehicle)', 'Driver’s License', [DRIVERS_LICENSE_SIDES])

const WORK_PERMIT_SLOT = slot('work_permit', 'Work permit (your SIN starts with 9)', 'Work permit', [[WORK_PERMIT_TYPE]])

// The required slots for one hire: TD1 Federal, TD1 Provincial and ID for everyone (a company vehicle
// changes what meets the ID slot), plus the work permit when the SIN starts with 9.
export function requiredDocumentSlots(req: DocumentRequirements = {}): readonly RequiredDocumentSlot[] {
  const base = req.companyVehicle ? REQUIRED_DOCUMENT_SLOTS.map(s => (s.key === 'id' ? VEHICLE_ID_SLOT : s)) : REQUIRED_DOCUMENT_SLOTS
  return req.needsWorkPermit ? [...base, WORK_PERMIT_SLOT] : base
}

export function slotForType(documentType: string) {
  return [...REQUIRED_DOCUMENT_SLOTS, WORK_PERMIT_SLOT].find(s => s.types.includes(documentType)) ?? null
}

// The work permit flag, from the SIN digits at the moment the SIN is saved (never stored or logged:
// only the boolean is kept). SINs starting with 9 are issued to temporary residents.
export function sinNeedsWorkPermit(sinDigits: string): boolean {
  return /^9\d{8}$/.test(sinDigits)
}
