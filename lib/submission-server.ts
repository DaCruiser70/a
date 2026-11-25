import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database, FormStatus } from '@/types'
import { computeDocumentStatus, computeSubmission, type RequiredItem, type Submission } from '@/lib/submission'
import { queueNotification } from '@/lib/notify'
import { computeDocumentsItem, documentRequirements } from '@/lib/hire-status'
import { esc } from '@/lib/safe-html'
import { RESUBMIT_SECTION_LABELS, type ResubmitSection } from '@/lib/notification-templates'

type Admin = SupabaseClient<Database>

// Reads the hire's stored statuses and derives what has been sent to HR. Server only.
export async function loadSubmission(admin: Admin, userId: string): Promise<{
  statuses:   Record<RequiredItem, FormStatus>
  submission: Submission
  // What the hire still has to upload or fix for Documents, by fixed label (e.g. "Driver’s License: back")
  documentsNeeded: string[]
}> {
  const [pi, bi, si, po, docs, req] = await Promise.all([
    admin.from('personal_info').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('banking_info').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('sin_info').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('policy_acknowledgements').select('form_status').eq('user_id', userId).maybeSingle(),
    admin.from('newhire_documents').select('document_type, form_status').eq('user_id', userId),
    documentRequirements(admin, userId),
  ])
  const statuses: Record<RequiredItem, FormStatus> = {
    personal:  pi.data?.form_status ?? 'pending',
    banking:   bi.data?.form_status ?? 'pending',
    sin:       si.data?.form_status ?? 'pending',
    policy:    po.data?.form_status ?? 'pending',
    documents: computeDocumentStatus(docs.data ?? [], req),
  }
  const item = computeDocumentsItem(docs.data ?? [], req)
  return { statuses, submission: computeSubmission(statuses, docs.data ?? [], req), documentsNeeded: [...item.flagged, ...item.missing] }
}

// ── Resubmitting a sent-back form (Phase 2, item 3) ──
// Before saving, a form route reads whether HR had sent the form back. If so, after a successful save
// it queues ONE "[Hire] resubmitted [form]" email to HR. The dedupe version names the sent-back
// submission (the same `${form}:${submitted_at}` the flag notice uses), so a double click, a retry or
// a second save of the same fix never sends a second email: either the second request reads the form
// already back in review, or it queues the same key, which the outbox ignores. The next send-back
// is a new submission, so its resubmission emails HR again.

const RESUBMIT_TABLES = {
  personal: 'personal_info',
  banking:  'banking_info',
  sin:      'sin_info',
  policy:   'policy_acknowledgements',
} as const
export type ResubmitForm = keyof typeof RESUBMIT_TABLES

// The sent-back submission's version, or null when the form is not currently sent back
export async function sentBackVersion(admin: Admin, userId: string, form: ResubmitForm): Promise<string | null> {
  const { data } = await admin.from(RESUBMIT_TABLES[form] as 'personal_info')
    .select('form_status, submitted_at').eq('user_id', userId).maybeSingle()
  return data?.form_status === 'flagged' ? `${form}:${data.submitted_at ?? 'none'}` : null
}

// Queues the email (when the form was sent back) and, for the request that queued it, one audit
// entry with no form content. Never fails the calling request.
export async function afterResubmit(admin: Admin, userId: string, section: ResubmitSection, version: string | null): Promise<boolean> {
  if (!version) return false
  try {
    const queued = await queueNotification({ template: 'form_resubmitted', hireId: userId, payload: { section }, version })
    if (queued) {
      await admin.from('audit_log').insert({
        user_id:      userId,
        action_type:  'navy',
        message:      `<strong>New hire</strong> resubmitted ${esc(RESUBMIT_SECTION_LABELS[section])} after it was sent back`,
        performed_by: userId,
      })
    }
    return queued
  } catch {
    console.error('[submission] resubmission notice failed')
    return false
  }
}

// Call after any required form or document is saved. When that save completes the set, it queues
// one onboarding_complete notice to HR and writes one audit entry. Idempotent: the notice's dedupe
// key means a second save, or a resave after a flag, adds nothing. Never fails the calling request.
export async function afterHireFormSaved(admin: Admin, userId: string): Promise<{ complete: boolean; justCompleted: boolean }> {
  try {
    const { submission } = await loadSubmission(admin, userId)
    if (!submission.complete) return { complete: false, justCompleted: false }

    const firstTime = await queueNotification({ template: 'onboarding_complete', hireId: userId, payload: {} })

    if (firstTime) {
      await admin.from('audit_log').insert({
        user_id:      userId,
        action_type:  'green',
        message:      '<strong>New hire</strong> has sent every required form to HR',
        performed_by: userId,
      })
    }
    return { complete: true, justCompleted: firstTime }
  } catch {
    console.error('[submission] completion check failed')
    return { complete: false, justCompleted: false }
  }
}
