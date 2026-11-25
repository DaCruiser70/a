import type { SupabaseClient } from '@supabase/supabase-js'
import type { FormStatus, HireStatus, Database } from '@/types'
import { requiredDocumentSlots, DOCUMENT_TYPE_LABELS, type DocumentRequirements, type RequiredDocumentSlot } from './required-documents'

export const HIRE_STATUS_LABELS: Record<HireStatus, string> = {
  'not-started':  'Not Started',
  'in-progress':  'In Progress',
  'needs-review': 'Needs Review',
  'approved':     'Approved',
  'flagged':      'Flagged',
}

// ── The Documents item (one of the 5 onboarding items) ───────────────────────

export type HireDoc = { document_type: string; form_status: string }
export type SlotState = 'approved' | 'review' | 'flagged' | 'missing'

export type DocumentsItem = {
  status:           FormStatus                    // pending = waiting on the hire
  slots:            { key: string; label: string; short: string; state: SlotState }[]
  approvedRequired: number                        // required slots approved
  totalRequired:    number
  missing:          string[]                      // labels of slots the hire still has to upload
  flagged:          string[]                      // labels of slots rejected and waiting on the hire
}

// One document type: approved if any copy is approved; otherwise in review if any is awaiting HR;
// otherwise flagged if one was rejected; otherwise missing
function typeState(type: string, docs: HireDoc[]): SlotState {
  const mine = docs.filter(d => d.document_type === type)
  if (mine.some(d => d.form_status === 'approved')) return 'approved'
  if (mine.some(d => d.form_status === 'review'))   return 'review'
  if (mine.some(d => d.form_status === 'rejected')) return 'flagged'
  return 'missing'
}

// One option (a set of types that must all be on file): approved when every type is approved;
// flagged when any is rejected; missing when any is not uploaded; otherwise waiting on HR. So the
// front of a licence alone is "missing" (the back is still to come), never "in review".
function optionState(types: readonly string[], docs: HireDoc[]): SlotState {
  const states = types.map(t => typeState(t, docs))
  if (states.every(s => s === 'approved')) return 'approved'
  if (states.includes('flagged')) return 'flagged'
  if (states.includes('missing')) return 'missing'
  return 'review'
}

// One slot: met by any one option. Approved if any option is approved; otherwise in review if any is
// complete and awaiting HR; otherwise flagged; otherwise missing. So with two IDs uploaded, one
// approved is enough and a rejected extra ID never flags the hire.
function slotState(s: RequiredDocumentSlot, docs: HireDoc[]): SlotState {
  const states = s.options.map(o => optionState(o, docs))
  for (const want of ['approved', 'review', 'flagged'] as const) if (states.includes(want)) return want
  return 'missing'
}

// What the hire still has to do for a slot, named as precisely as possible: when one option is
// started (the front of a licence is on file), its remaining types ("Driver’s License: back");
// otherwise the slot's own label
function slotNeeds(s: RequiredDocumentSlot, docs: HireDoc[], want: 'missing' | 'flagged'): string {
  for (const o of s.options) {
    const states = o.map(t => typeState(t, docs))
    if (o.length > 1 && states.some(x => x !== 'missing') && states.includes(want)) {
      return o.filter((_, i) => states[i] === want).map(t => DOCUMENT_TYPE_LABELS[t] ?? t).join(' and ')
    }
  }
  return s.label
}

// req: what changes the required slots for this hire (a company vehicle needs the Driver's License,
// both sides; a SIN starting with 9 adds the work permit)
export function computeDocumentsItem(docs: HireDoc[], req: DocumentRequirements = {}): DocumentsItem {
  const defs  = requiredDocumentSlots(req)
  const slots = defs.map(s => ({ key: s.key, label: s.label, short: s.short, state: slotState(s, docs) }))
  const status: FormStatus =
    slots.every(s => s.state === 'approved') ? 'approved'
    : slots.some(s => s.state === 'flagged') ? 'flagged'
    : slots.some(s => s.state === 'review')  ? 'review'
    : 'pending'
  return {
    status,
    slots,
    approvedRequired: slots.filter(s => s.state === 'approved').length,
    totalRequired:    slots.length,
    missing:          defs.filter((_, i) => slots[i].state === 'missing').map(s => slotNeeds(s, docs, 'missing')),
    flagged:          defs.filter((_, i) => slots[i].state === 'flagged').map(s => slotNeeds(s, docs, 'flagged')),
  }
}

// ── Hire status: the single source of truth ──────────────────────────────────

export const TOTAL_ITEMS = 5   // the four forms + Documents

export interface HireStatusResult {
  status:        HireStatus
  approvedCount: number          // items approved, of TOTAL_ITEMS
  totalItems:    number
  formsApproved: number          // of the four forms only
  progressPct:   number          // approvedCount / TOTAL_ITEMS
  documents:     DocumentsItem
}

// formStatuses: personal, banking, sin, policy (in that order). docs: the hire's uploaded documents
// (any type; only the required slots count). req: { companyVehicle } from equipment provisioning,
// which makes the Driver's License the only accepted ID. Clearance is never part of this.
//   Flagged       anything rejected and waiting on the hire
//   Needs review  anything waiting on HR
//   Approved      all 5 items approved
//   Not started   nothing sent at all
//   In progress   otherwise
export function computeHireStatus(
  formStatuses: (FormStatus | null | undefined)[],
  docs: HireDoc[],
  req: DocumentRequirements = {},
): HireStatusResult {
  const forms     = formStatuses.map(s => s ?? 'pending') as FormStatus[]
  const documents = computeDocumentsItem(docs, req)
  const items     = [...forms, documents.status]
  const approvedCount = items.filter(s => s === 'approved').length

  let status: HireStatus
  if (items.some(s => s === 'flagged'))
    status = 'flagged'
  else if (items.some(s => s === 'review'))
    status = 'needs-review'
  else if (items.every(s => s === 'approved'))
    status = 'approved'
  else if (items.every(s => s === 'pending'))
    status = 'not-started'
  else
    status = 'in-progress'

  return {
    status,
    approvedCount,
    totalItems:    TOTAL_ITEMS,
    formsApproved: forms.filter(s => s === 'approved').length,
    progressPct:   Math.round(approvedCount / TOTAL_ITEMS * 100),
    documents,
  }
}

// Company Vehicle is ticked in the hire's equipment provisioning (the one place it is recorded)
export function hasCompanyVehicle(items: unknown): boolean {
  return !!items && typeof items === 'object' && (items as Record<string, unknown>).vehicle === true
}

// The hires (of ids) with Company Vehicle ticked. Server only; one query for a whole list.
export async function companyVehicleHires(admin: SupabaseClient<Database>, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { data } = await admin.from('equipment_provisioning').select('user_id, items').in('user_id', ids)
  return new Set((data ?? []).filter(r => hasCompanyVehicle(r.items)).map(r => r.user_id))
}

// The hires (of ids) whose SIN starts with 9: sin_info.needs_work_permit, stored by the SIN route
// when the SIN is saved. The SIN itself is never read here. Until the column exists (Phase 3 SQL),
// nobody needs a work permit and a warning is logged once.
let warnedNoColumn = false
export async function workPermitHires(admin: SupabaseClient<Database>, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { data, error } = await admin.from('sin_info').select('user_id, needs_work_permit').in('user_id', ids)
  if (error) {
    if (!warnedNoColumn) console.warn(`[documents] work permit flag unavailable (code ${error.code}): run the Phase 3 SQL`)
    warnedNoColumn = true
    return new Set()
  }
  return new Set((data ?? []).filter(r => r.needs_work_permit === true).map(r => r.user_id))
}

// What changes each hire's required documents (company vehicle, work permit). One pair of queries
// for a whole list. Every status calculation uses this, so the rules are the same everywhere.
export async function documentRequirementsFor(admin: SupabaseClient<Database>, ids: string[]): Promise<Map<string, DocumentRequirements>> {
  const [vehicle, permit] = await Promise.all([companyVehicleHires(admin, ids), workPermitHires(admin, ids)])
  return new Map(ids.map(id => [id, { companyVehicle: vehicle.has(id), needsWorkPermit: permit.has(id) }]))
}

export async function documentRequirements(admin: SupabaseClient<Database>, id: string): Promise<DocumentRequirements> {
  return (await documentRequirementsFor(admin, [id])).get(id) ?? {}
}

// Loads what computeHireStatus needs for one hire. Server only (pass the service client).
export async function loadHireStatusInputs(admin: SupabaseClient<Database>, userId: string) {
  const [pi, bi, si, po, docs, req] = await Promise.all([
    admin.from('personal_info').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('banking_info').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('sin_info').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('policy_acknowledgements').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('newhire_documents').select('document_type, form_status').eq('user_id', userId),
    documentRequirements(admin, userId),
  ])
  return {
    forms: [pi.data?.form_status, bi.data?.form_status, si.data?.form_status, po.data?.form_status] as (FormStatus | undefined)[],
    docs:  (docs.data ?? []) as HireDoc[],
    req,
  }
}

export async function recomputeProfileStatus(
  admin:  SupabaseClient<Database>,
  userId: string,
): Promise<{ enteredPayrollQueue: boolean }> {
  const { forms, docs, req } = await loadHireStatusInputs(admin, userId)
  const result = computeHireStatus(forms, docs, req)

  const now = new Date().toISOString()
  await admin.from('profiles').update({
    status:     result.status,
    progress:   result.progressPct,
    updated_at: now,
  }).eq('id', userId)

  // New payroll queueing only on full approval (all 5 items). Never cleared: a hire already queued
  // keeps its payroll record if it later drops out of Approved (lib/payroll-access.ts).
  // enteredPayrollQueue: true only for the call that queued the hire (the "ready for payroll" notice)
  if (result.status === 'approved') {
    const { data } = await admin.from('profiles').update({ entered_payroll_queue_at: now })
      .eq('id', userId).is('entered_payroll_queue_at', null).select('id')
    return { enteredPayrollQueue: (data?.length ?? 0) > 0 }
  }
  return { enteredPayrollQueue: false }
}
