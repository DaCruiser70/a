import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'
import { encrypt } from '@/lib/encrypt'
import { esc } from '@/lib/safe-html'
import { queueNotification } from '@/lib/notify'
import { VEHICLE_TASK_KEYS } from '@/lib/vehicle'
import { RETIRED_TASK_KEYS, EQUIPMENT_LABELS, isHrConfirmItem } from '@/lib/stakeholder-mapping'
import { isNamedHrConfirmer } from '@/lib/hr-confirmers'

// Server only. The ONE way an equipment task is confirmed, used by the stakeholder portal
// (PATCH /api/stakeholder/tasks/[taskId]) and the HR Equipment page (POST
// /api/hr/hires/[id]/equipment/confirm). Same rules, same completion, same audit and same HR email
// for both:
//   stakeholder  the task must be assigned to them, and must not be an HR-confirmed item
//   hr           the task must be an HR-confirmed item (lib/stakeholder-mapping.ts) and the person a
//                named HR confirmer (Kavi or Charmaine) holding the hr role. Either one can confirm,
//                whoever the task row was assigned to. The shared hr@ account and other HR users are
//                refused, so the confirmation always names a real person.
// The update only changes a task that is still pending, so a double click, a second tab or the other
// HR confirmer finds it already confirmed (409). confirmed_by records who confirmed; the audit entry
// and the "[Hire]: [item] confirmed by [person] on [date]" email to HR follow once.

type Admin = SupabaseClient<Database>

export type ConfirmVia = 'stakeholder' | 'hr'
export type ConfirmResult =
  | { ok: true }
  | { ok: false; status: 403 | 404 | 409 | 500; error: string }

const fail = (status: 403 | 404 | 409 | 500, error: string): ConfirmResult => ({ ok: false, status, error })

export async function confirmEquipmentTask(admin: Admin, opts: {
  taskId:  string
  actorId: string
  via:     ConfirmVia
  note:    string          // optional completion note ('' for none); stored encrypted, never logged
  hireId?: string          // the HR route's hire: the task must belong to it
}): Promise<ConfirmResult> {
  const { taskId, actorId, via, note, hireId } = opts

  const { data: task } = await admin
    .from('stakeholder_tasks')
    .select('id, assigned_to, status, task_key, newhire_id')
    .eq('id', taskId)
    .maybeSingle()
  if (!task || (hireId && task.newhire_id !== hireId)) return fail(404, 'Not found')

  // Who may confirm
  if (via === 'stakeholder') {
    if (task.assigned_to !== actorId || isHrConfirmItem(task.task_key)) return fail(403, 'Forbidden')
  } else {
    if (!isHrConfirmItem(task.task_key)) return fail(404, 'Not found')
    if (!(await isNamedHrConfirmer(admin, actorId))) return fail(403, 'Forbidden')
  }

  if (task.status === 'confirmed') return fail(409, 'Task is already confirmed')
  if (RETIRED_TASK_KEYS.includes(task.task_key)) return fail(409, 'This item is no longer part of onboarding.')
  // A vehicle task that belongs to a vehicle request is completed only through the ordered vehicle
  // route (Rob → Heather → Marley). Old three-person vehicle tasks (no request) keep working as before.
  if (VEHICLE_TASK_KEYS.includes(task.task_key)) {
    const { data: request } = await admin.from('vehicle_requests').select('id').eq('newhire_id', task.newhire_id).maybeSingle()
    if (request) return fail(409, 'Use the vehicle form to complete this task.')
  }

  const now = new Date().toISOString()
  const change = { status: 'confirmed' as const, confirmed_at: now, completion_note_enc: note.length > 0 ? encrypt(note) : null }
  const confirmOnce = (fields: typeof change & { confirmed_by?: string }) => admin.from('stakeholder_tasks')
    .update(fields).eq('id', taskId).eq('status', 'pending').select('id')
  // Only a pending task is confirmed. confirmed_by needs the Phase 4 SQL; until then (PGRST204,
  // unknown column) the confirmation is still saved and the audit entry names the person.
  let { data: confirmed, error } = await confirmOnce({ ...change, confirmed_by: actorId })
  if (error?.code === 'PGRST204') {
    console.warn('[tasks] confirmed_by column missing: run the Phase 4 SQL')
    ;({ data: confirmed, error } = await confirmOnce(change))
  }
  if (error) {
    console.error(`stakeholder task update failed (code ${error.code})`)
    return fail(500, 'Could not save. Please try again.')
  }
  if (!confirmed || confirmed.length === 0) return fail(409, 'Task is already confirmed')

  // One audit entry with the item's fixed label (never the note) and performed_by. An HR confirmation
  // names the person (staff, not the hire) so the record always shows a real person; the time is the
  // entry's own. The HR email is keyed by the task, so it can never be sent twice.
  const label = EQUIPMENT_LABELS[task.task_key] ?? 'an equipment item'
  let who = 'Stakeholder'
  if (via === 'hr') {
    const { data: me } = await admin.from('profiles').select('full_name').eq('id', actorId).maybeSingle()
    who = `${me?.full_name?.trim() || 'Named HR confirmer'} (HR)`
  }
  await admin.from('audit_log').insert({
    user_id:      task.newhire_id,
    action_type:  'green',
    message:      `<strong>${esc(who)}</strong> confirmed ${esc(label)}`,
    performed_by: actorId,
  })
  await queueNotification({
    template: 'equipment_confirmed', hireId: task.newhire_id,
    payload:  { taskId: task.id, confirmedBy: actorId }, version: task.id,
  })
  return { ok: true }
}
