import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'
import { queueNotification } from '@/lib/notify'
import { DAY_ONE_NOTES_SHOWN, type DayOneView } from '@/lib/day-one'

// Day One (Phase 5), server side: reading the plan and notes for HR and the manager, HR's submit
// (save_day_one(), one statement) with its audit entry and manager email, and the manager's notes.
// Logs carry error codes only; audit messages carry no Day One text and no note.

type Admin = SupabaseClient<Database>

// Before 20261126_day_one.sql is run the tables and function do not exist
const MISSING = new Set(['PGRST205', '42P01', 'PGRST202', '42883'])
export class DayOneNotReady extends Error {}

function isMissing(error: { code?: string } | null): boolean {
  return !!error?.code && MISSING.has(error.code)
}

async function staffNames(admin: Admin, ids: (string | null)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((v): v is string => !!v))]
  if (unique.length === 0) return new Map()
  const { data, error } = await admin.from('profiles').select('id, full_name').in('id', unique)
  if (error) console.error(`[day-one] name lookup failed (code ${error.code})`)
  return new Map((data ?? []).map(p => [p.id, p.full_name?.trim() || 'Unknown']))
}

// The plan and the newest notes (shown oldest first). Throws DayOneNotReady before the SQL is run.
export async function loadDayOne(admin: Admin, hireId: string): Promise<DayOneView> {
  const [planRes, notesRes] = await Promise.all([
    admin.from('day_one_plans')
      .select('hire_id, day_one_contact, first_day_gear, version, source, submitted_by, submitted_at, updated_by, updated_at')
      .eq('hire_id', hireId).maybeSingle(),
    admin.from('day_one_notes')
      .select('id, author_id, note, created_at')
      .eq('hire_id', hireId)
      .order('created_at', { ascending: false })
      .limit(DAY_ONE_NOTES_SHOWN + 1),
  ])
  if (isMissing(planRes.error) || isMissing(notesRes.error)) throw new DayOneNotReady()
  if (planRes.error || notesRes.error) {
    console.error(`[day-one] read failed (code ${planRes.error?.code ?? notesRes.error?.code})`)
    throw new Error('read failed')
  }
  const plan  = planRes.data
  const rows  = notesRes.data ?? []
  const shown = rows.slice(0, DAY_ONE_NOTES_SHOWN).reverse()
  const names = await staffNames(admin, [plan?.submitted_by ?? null, plan?.updated_by ?? null, ...shown.map(n => n.author_id)])

  return {
    plan: plan ? {
      day_one_contact: plan.day_one_contact,
      first_day_gear:  plan.first_day_gear,
      version:         plan.version,
      carried_over:    plan.source === 'manager_plan',
      submitted_at:    plan.submitted_at,
      submitted_by:    plan.submitted_by ? names.get(plan.submitted_by) ?? null : null,
      updated_at:      plan.updated_at,
      updated_by:      plan.updated_by ? names.get(plan.updated_by) ?? null : null,
      updated:         plan.source === 'hr' && !!plan.submitted_at
                         && new Date(plan.updated_at).getTime() > new Date(plan.submitted_at).getTime(),
    } : null,
    notes: shown.map(n => ({
      id:         n.id,
      note:       n.note,
      author:     n.author_id ? names.get(n.author_id) ?? 'Unknown' : 'Former user',
      created_at: n.created_at,
    })),
    more_notes: rows.length > DAY_ONE_NOTES_SHOWN,
  }
}

export type SaveDayOneResult =
  | { ok: true; outcome: 'created' | 'updated' | 'unchanged'; version: number; emailed: boolean }
  | { ok: false; status: 404 | 500 | 503 }

// HR's submit. One statement decides created / updated / unchanged (so a double click or two HR users
// at once give one change and one email). The email goes to the manager the plan belongs to now; the
// dedupe version is the Day One version, so each change emails once.
export async function saveDayOne(admin: Admin, hireId: string, actorId: string, answers: {
  day_one_contact: string | null; first_day_gear: string | null
}): Promise<SaveDayOneResult> {
  // Only a new hire's record has a Day One
  const { data: hire, error: hireError } = await admin.from('profiles').select('id, roles').eq('id', hireId).maybeSingle()
  if (hireError) {
    console.error(`[day-one] hire lookup failed (code ${hireError.code})`)
    return { ok: false, status: 500 }
  }
  if (!hire || !(hire.roles ?? []).includes('newhire')) return { ok: false, status: 404 }

  const { data, error } = await admin.rpc('save_day_one', {
    p_hire_id: hireId, p_contact: answers.day_one_contact, p_gear: answers.first_day_gear, p_actor_id: actorId,
  })
  if (isMissing(error)) return { ok: false, status: 503 }
  if (error || !data?.[0]) {
    console.error(`[day-one] save failed (code ${error?.code ?? 'no row'})`)
    return { ok: false, status: 500 }
  }
  const { outcome, new_version: version } = data[0]
  if (outcome === 'unchanged') return { ok: true, outcome, version, emailed: false }

  await admin.from('audit_log').insert({
    user_id: hireId, performed_by: actorId,
    action_type: outcome === 'created' ? 'green' : 'navy',
    message: outcome === 'created'
      ? '<strong>HR</strong> shared the Day One plan with the manager'
      : `<strong>HR</strong> updated the Day One plan (version ${version})`,
  })

  // The manager this hire's plan belongs to now. No plan (no manager yet): no email; the manager sees
  // it when the plan is assigned.
  const { data: plan } = await admin.from('manager_plans').select('manager_id').eq('newhire_id', hireId).maybeSingle()
  let emailed = false
  if (plan?.manager_id) {
    emailed = await queueNotification({
      template: outcome === 'created' ? 'day_one_shared' : 'day_one_updated',
      hireId, payload: { managerId: plan.manager_id }, version: `v${version}`,
    })
  }
  return { ok: true, outcome, version, emailed }
}

export type AddNoteResult = { ok: true; id: string } | { ok: false; status: 409 | 500 | 503 }

// The manager's note, appended. Only once Day One exists (HR submitted it, or it was carried over).
export async function addDayOneNote(admin: Admin, hireId: string, authorId: string, note: string): Promise<AddNoteResult> {
  const { data: plan, error: planError } = await admin.from('day_one_plans').select('hire_id').eq('hire_id', hireId).maybeSingle()
  if (isMissing(planError)) return { ok: false, status: 503 }
  if (planError) {
    console.error(`[day-one] plan lookup failed (code ${planError.code})`)
    return { ok: false, status: 500 }
  }
  if (!plan) return { ok: false, status: 409 }

  const { data, error } = await admin.from('day_one_notes')
    .insert({ hire_id: hireId, author_id: authorId, note })
    .select('id').single()
  if (isMissing(error)) return { ok: false, status: 503 }
  if (error || !data) {
    console.error(`[day-one] note insert failed (code ${error?.code ?? 'no row'})`)
    return { ok: false, status: 500 }
  }
  await admin.from('audit_log').insert({
    user_id: hireId, performed_by: authorId, action_type: 'navy',
    message: '<strong>Manager</strong> added a Day One note',
  })
  return { ok: true, id: data.id }
}
