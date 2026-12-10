import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database, HireStatus } from '@/types'
import { computeHireStatus, loadHireStatusInputs } from './hire-status'
import { queueNotification } from './notify'

// Server only. The ONE place a hire's overall status is written (lib/form-status.ts and
// recomputeProfileStatus both use it), so every way a hire becomes Approved is seen the same way.
//
//   * First time Approved: entered_payroll_queue_at is set (once, never cleared) and the caller is told
//     (enteredPayrollQueue), which queues "ready for payroll" and the hire's "you're all set".
//   * Approved AGAIN while already in the payroll queue (it was flagged, or went back to the hire or
//     HR, and HR approved it again): one "ready for payroll again" email to payroll per return.
//
// The change to Approved is a conditional update (only when the status is not already Approved), so
// exactly one request sees each return, even on a double click or two HR tabs at once: a repeat finds
// the hire already Approved and queues nothing. The email's version is that return's time.

type Admin = SupabaseClient<Database>

export async function saveHireStatus(
  admin: Admin, userId: string, status: HireStatus, progress: number,
): Promise<{ enteredPayrollQueue: boolean; readyAgain: boolean }> {
  const now = new Date().toISOString()

  if (status !== 'approved') {
    await admin.from('profiles').update({ status, progress, updated_at: now }).eq('id', userId)
    return { enteredPayrollQueue: false, readyAgain: false }
  }

  // Only the request that changes the status gets the row back (and the queue time as it was)
  const { data: turned } = await admin.from('profiles')
    .update({ status, progress, updated_at: now })
    .eq('id', userId).or('status.is.null,status.neq.approved')
    .select('entered_payroll_queue_at')
  if (!turned?.length) {
    await admin.from('profiles').update({ progress, updated_at: now }).eq('id', userId)
  }

  // New payroll queueing only on full approval (all 5 items). Never cleared: a hire already queued
  // keeps its payroll record if it later drops out of Approved (lib/payroll-access.ts).
  const { data: queued } = await admin.from('profiles').update({ entered_payroll_queue_at: now })
    .eq('id', userId).is('entered_payroll_queue_at', null).select('id')
  const enteredPayrollQueue = (queued?.length ?? 0) > 0

  const readyAgain = !!turned?.length && !!turned[0].entered_payroll_queue_at
  if (readyAgain) {
    await queueNotification({ template: 'hire_ready_again', hireId: userId, payload: {}, version: `ready-again:${now}` })
  }
  return { enteredPayrollQueue, readyAgain }
}

// Recomputes and stores the overall status from the five items. enteredPayrollQueue is true only for
// the call that queued the hire (the caller sends the "ready for payroll" notice).
export async function recomputeProfileStatus(admin: Admin, userId: string): Promise<{ enteredPayrollQueue: boolean }> {
  const { forms, docs, req } = await loadHireStatusInputs(admin, userId)
  const result = computeHireStatus(forms, docs, req)
  const { enteredPayrollQueue } = await saveHireStatus(admin, userId, result.status, result.progressPct)
  return { enteredPayrollQueue }
}
