// Confirms the browser's PUBLIC (anon) key cannot touch any table or function in public.
// Uses ONLY the anon key. Prints table names and counts only, never values.
//
// Usage (from the project root):
//   npx tsx --env-file=.env.local scripts/test-lockdown.ts --project=<project ref>            (before or after)
//   npx tsx --env-file=.env.local scripts/test-lockdown.ts --project=<project ref> --after    (after Part A only)
//
// --project must equal the ref in NEXT_PUBLIC_SUPABASE_URL (https://<ref>.supabase.co), or nothing runs.
//
// Default (safe before AND after the lockdown): SELECT, and UPDATE / DELETE filtered to match no row,
// so nothing can be changed even if a table were open.
// --after: also INSERT, calls to every function, and direct storage upload / list in every app bucket. Run it only AFTER Part A of
// 20261112_database_lockdown.sql: before it, a function the anon key could still execute would really
// run. An INSERT that is not refused is reported as OPEN (the anon key cannot delete it again).

import { createClient } from '@supabase/supabase-js'

const args = process.argv.slice(2)
const projectArg = args.find(a => a.startsWith('--project='))?.slice('--project='.length) ?? ''
const after = args.includes('--after')

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? ''
const ref = /^https:\/\/([a-z0-9]+)\.supabase\.co\/?$/.exec(url)?.[1] ?? ''
if (!ref || !anonKey || projectArg !== ref) {
  console.log('Refusing to run: pass --project=<ref> matching the project in NEXT_PUBLIC_SUPABASE_URL.')
  process.exit(1)
}

// One column per table to filter on (a value no row has), so UPDATE / DELETE can never match
const ZERO = '00000000-0000-0000-0000-000000000000'
const PROBE = '__lockdown_probe_no_such_row__'
const TABLES: Record<string, { col: string; value: string | boolean }> = {
  audit_log: { col: 'id', value: ZERO }, banking_info: { col: 'id', value: ZERO },
  clearance_info: { col: 'id', value: ZERO }, clearance_stage_history: { col: 'id', value: ZERO },
  clearance_tracking: { col: 'id', value: ZERO }, equipment_provisioning: { col: 'id', value: ZERO },
  day_one_notes: { col: 'id', value: ZERO }, day_one_plans: { col: 'hire_id', value: ZERO },
  getting_to_know_you: { col: 'user_id', value: ZERO },
  hr_notes: { col: 'id', value: ZERO }, manager_plans: { col: 'id', value: ZERO },
  managers: { col: 'id', value: ZERO }, microsoft_identities: { col: 'id', value: ZERO },
  newhire_documents: { col: 'id', value: ZERO }, notification_keys: { col: 'dedupe_key', value: PROBE },
  notification_outbox: { col: 'id', value: ZERO }, otp_codes: { col: 'id', value: ZERO },
  password_setup_tokens: { col: 'id', value: ZERO }, personal_info: { col: 'id', value: ZERO },
  pm_requests: { col: 'id', value: ZERO }, policy_acknowledgements: { col: 'id', value: ZERO },
  profiles: { col: 'id', value: ZERO }, rate_limits: { col: 'key', value: PROBE },
  region_teams: { col: 'id', value: ZERO }, reminder_settings: { col: 'id', value: false },
  reveal_codes: { col: 'id', value: ZERO }, sign_in_events: { col: 'id', value: ZERO },
  sin_info: { col: 'id', value: ZERO }, staff_login_flags: { col: 'user_id', value: ZERO },
  stakeholder_tasks: { col: 'id', value: ZERO }, vehicle_requests: { col: 'id', value: ZERO },
}

// Every function, with harmless arguments (no row matches the zero ids), only for --after
const FUNCTIONS: Record<string, Record<string, unknown>> = {
  rate_limit_hit: { p_key: PROBE, p_window_seconds: 60, p_max: 1000 },
  verify_otp: { p_user_id: ZERO, p_code_hash: PROBE },
  issue_reveal_code: { p_hr_user_id: ZERO, p_hire_id: ZERO, p_group: 'sin', p_code_hash: PROBE, p_ttl_seconds: 60 },
  verify_reveal_code: { p_hr_user_id: ZERO, p_hire_id: ZERO, p_group: 'sin', p_code_hash: PROBE },
  issue_password_token: { p_user_id: ZERO, p_token_hash: '0'.repeat(64), p_purpose: 'reset', p_ttl_seconds: 60, p_created_by: null },
  consume_password_token: { p_token_hash: '0'.repeat(64) },
  revoke_user_sessions: { p_user_id: ZERO },
  start_vehicle_request: { p_newhire_id: ZERO, p_rob_id: ZERO, p_task_name: PROBE },
  advance_vehicle_request: { p_newhire_id: ZERO, p_expected: 'rob', p_actor_id: ZERO, p_details_enc: null, p_gas_card: null, p_next_assignee: null, p_next_task_key: null, p_next_task_name: null },
  start_vehicle_insurance: { p_newhire_id: ZERO, p_marley_id: ZERO, p_task_name: PROBE },
  cancel_vehicle_request: { p_newhire_id: ZERO },
  move_clearance_stage: { p_newhire_id: ZERO, p_expected: 'unsent', p_to: 'needs_review', p_actor_id: null, p_note: null },
  reassign_manager_plan: { p_newhire_id: ZERO, p_manager_id: ZERO },
  claim_notifications: { p_limit: 0, p_only_ids: [ZERO] },
  fail_notification: { p_id: ZERO, p_code: PROBE },
  enqueue_notification: { p_dedupe_key: PROBE, p_template: PROBE, p_newhire_id: ZERO, p_audience: [], p_payload: {} },
  notify_active_accounts: { p_role: PROBE, p_ids: [ZERO] },
  microsoft_sign_in_candidates: { p_email: 'probe@example.invalid' },
  remove_microsoft_identities: { p_user_id: ZERO },
  microsoft_member_candidates: { p_email: 'probe@example.invalid' },
  microsoft_pm_account: { p_region: PROBE },
  save_day_one: { p_hire_id: ZERO, p_contact: null, p_gear: null, p_actor_id: ZERO },
  delete_new_hire: { p_hire_id: ZERO, p_actor_id: ZERO, p_confirm_name: PROBE },
  hire_leftovers: { p_hire_id: ZERO },
  orphan_hire_files: {},
  is_hr: {},
}

type Outcome = 'refused' | 'open' | 'missing' | 'inconclusive'
const tally: Record<Outcome, number> = { refused: 0, open: 0, missing: 0, inconclusive: 0 }
const openList: string[] = []
const otherList: string[] = []

function classify(error: { code?: string } | null): Outcome {
  if (!error) return 'open'
  if (error.code === '42501') return 'refused'               // permission denied / RLS
  if (error.code === 'PGRST205' || error.code === '42P01' || error.code === 'PGRST202' || error.code === '42883') return 'missing'
  return 'inconclusive'
}
function record(label: string, error: { code?: string } | null) {
  const o = classify(error)
  tally[o]++
  if (o === 'open') openList.push(label)
  if (o === 'missing' || o === 'inconclusive') otherList.push(`${label} (${o}${error?.code ? `, ${error.code}` : ''})`)
}

async function main() {
  const anon = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } })

  for (const [table, key] of Object.entries(TABLES)) {
    // Not a HEAD request: a refused HEAD has no body, so its error carries no code and looked
    // "inconclusive". One row at most is asked for, and only the outcome is counted, never printed.
    const read = await anon.from(table).select(key.col).limit(1)
    // A SELECT that "succeeds" with 0 rows can still be RLS hiding rows: counted as open, so it is seen
    record(`${table}: select`, read.error)
    const upd = await anon.from(table).update({ [key.col]: key.value }).eq(key.col, key.value)
    record(`${table}: update`, upd.error)
    const del = await anon.from(table).delete().eq(key.col, key.value)
    record(`${table}: delete`, del.error)
    if (after) {
      const ins = await anon.from(table).insert({})
      record(`${table}: insert`, ins.error)
    }
  }

  if (after) {
    for (const [fn, fnArgs] of Object.entries(FUNCTIONS)) {
      const { error } = await anon.rpc(fn, fnArgs)
      record(`function ${fn}`, error)
    }
  }

  if (after) {
    // Storage: the anon key can neither upload into nor list any app bucket
    for (const bucket of ['newhire-documents', 'void-cheques', 'clearance-files', 'clearance-templates']) {
      const up = await anon.storage.from(bucket).upload(`lockdown-probe/${Date.now()}.txt`, new Blob(['probe'], { type: 'text/plain' }))
      if (up.error) { tally.refused++ } else { tally.open++; openList.push(`storage ${bucket}: upload`) }
      const listed = await anon.storage.from(bucket).list('', { limit: 1 })
      if (listed.error || (listed.data ?? []).length === 0) { tally.refused++ } else { tally.open++; openList.push(`storage ${bucket}: list`) }
    }
  }

  console.log(`Mode: ${after ? 'after (tables + inserts + functions)' : 'before/after safe (tables: select, update, delete)'}`)
  console.log(`Refused: ${tally.refused}  Open: ${tally.open}  Not found: ${tally.missing}  Inconclusive: ${tally.inconclusive}`)
  if (openList.length) console.log(`OPEN to the anon key (must be fixed):\n  ${openList.join('\n  ')}`)
  if (otherList.length) console.log(`Not found or inconclusive (check the names):\n  ${otherList.join('\n  ')}`)
  process.exitCode = tally.open ? 1 : 0
}

main().catch(() => { console.log('check failed'); process.exitCode = 1 })
