import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireRole } from '@/lib/roles'
import { RETIRED_TASK_KEYS, isHrConfirmItem } from '@/lib/stakeholder-mapping'
import { activeHrConfirmers, isNamedHrConfirmer } from '@/lib/hr-confirmers'
import { isUuid } from '@/lib/review-schemas'
import { driversLicense } from '@/lib/vehicle-server'

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireRole('hr')
  if (auth instanceof NextResponse) return auth
  const { user } = auth

  const admin = createServiceClient()

  const { id: hireId } = await params
  if (!isUuid(hireId)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // Can the signed-in HR user confirm the HR-confirmed items (Kavi or Charmaine)? Everyone else sees
  // them read-only.
  const canConfirm = await isNamedHrConfirmer(admin, user.id)

  // Select all columns including completion_note_enc so we can derive has_note.
  // The note ciphertext is NEVER included in the response — only the boolean flag.
  const COLUMNS = 'id, newhire_id, assigned_to, task_key, task_name, task_details, status, confirmed_at, completion_note_enc, created_at'
  const listTasks = (columns: string) => admin
    .from('stakeholder_tasks')
    .select(columns)
    .eq('newhire_id', hireId)
    .not('task_key', 'in', `(${RETIRED_TASK_KEYS.join(',')})`)
    .order('created_at', { ascending: true })
  // confirmed_by needs the Phase 4 SQL; until then the list loads without it
  let res = await listTasks(`${COLUMNS}, confirmed_by`)
  if (res.error) res = await listTasks(COLUMNS)
  type TaskRow = {
    id: string; newhire_id: string; assigned_to: string; task_key: string; task_name: string; task_details: string | null
    status: 'pending' | 'confirmed'; confirmed_at: string | null; completion_note_enc: string | null; created_at: string
    confirmed_by?: string | null
  }
  const tasks = res.data as unknown as TaskRow[] | null

  // Company vehicle request: the step and the Driver's License status only here (the reason the
  // insurance step has not started); the details come from the HR vehicle route on expand
  const { data: vehicleRow } = await admin.from('vehicle_requests').select('step').eq('newhire_id', hireId).maybeSingle()
  const vehicle = vehicleRow ? { step: vehicleRow.step, license: (await driversLicense(admin, hireId)).status } : null

  if (!tasks || tasks.length === 0) {
    return NextResponse.json({ tasks: [], vehicle, can_confirm: canConfirm })
  }

  // An HR-confirmed item waits on either named confirmer: "Awaiting confirmation from Kavi … or Charmaine …"
  let confirmerNames = 'the named HR confirmers'
  if (tasks.some(t => isHrConfirmItem(t.task_key) && t.status === 'pending')) {
    try {
      const names = (await activeHrConfirmers(admin)).map(c => c.full_name || c.email)
      if (names.length) confirmerNames = names.join(' or ')
    } catch { /* keep the generic wording */ }
  }

  // Enrich with stakeholder display names (safe — no hire PII); also whoever confirmed
  const assignedIds = [...new Set(tasks.flatMap(t => [t.assigned_to, t.confirmed_by]).filter((v): v is string => !!v))]
  const { data: stakeholderProfiles } = await admin
    .from('profiles')
    .select('id, full_name, aem_email')
    .in('id', assignedIds)

  const nameMap: Record<string, string> = Object.fromEntries(
    (stakeholderProfiles ?? []).map(p => [p.id, p.full_name || p.aem_email || '—'])
  )

  // Explicitly construct each response object — never spread t to avoid leaking completion_note_enc
  const enriched = tasks.map(t => ({
    id:               t.id,
    newhire_id:       t.newhire_id,
    assigned_to:      t.assigned_to,
    task_key:         t.task_key,
    task_name:        t.task_name,
    task_details:     t.task_details,
    status:           t.status,
    confirmed_at:     t.confirmed_at,
    created_at:       t.created_at,
    has_note:         !!t.completion_note_enc,
    // HR-confirmed items: whoever confirmed, or both confirmers while pending. Others: the assignee.
    stakeholder_name: isHrConfirmItem(t.task_key)
      ? (t.status === 'confirmed' ? nameMap[t.confirmed_by ?? t.assigned_to] ?? '—' : confirmerNames)
      : nameMap[t.assigned_to] ?? '—',
    hr_confirm:       isHrConfirmItem(t.task_key),
    confirmed_by_name: t.status === 'confirmed' ? nameMap[t.confirmed_by ?? t.assigned_to] ?? null : null,
  }))

  return NextResponse.json({ tasks: enriched, vehicle, can_confirm: canConfirm })
}
