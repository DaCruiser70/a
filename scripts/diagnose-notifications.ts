// Local script: read-only look at the notification outbox, to see why an email did or did not go
// out. Not an HTTP route. It changes nothing and prints ids, template names, statuses, error codes,
// regions and counts only: never a name, an email address, a subject or a message body.
//
// Usage (from the project root):
//   npx tsx --env-file=.env.local scripts/diagnose-notifications.ts            last 14 days
//   npx tsx --env-file=.env.local scripts/diagnose-notifications.ts --days 60
//
// Sections:
//   1. How email is set up here (EMAIL_MODE and whether the dispatcher can deliver)
//   2. Outbox rows by template and status, with error codes
//   3. Every hire with a submitted manager plan: the clearance type, whether a project region is
//      set, the project management request, the region's active team size, and that request's
//      outbox rows. This is the chain behind "the PM team got no email".

import { createClient } from '@supabase/supabase-js'
import type { Database } from '../types'
import { mailConfig } from '../lib/mailer'
import { needsPmRequest, isRegion } from '../lib/pm'

const args = process.argv.slice(2)
const daysAt = args.indexOf('--days')
const DAYS = daysAt >= 0 ? Number(args[daysAt + 1]) : 14
if (!Number.isInteger(DAYS) || DAYS < 1 || DAYS > 365 || args.some((a, i) => a !== '--days' && i !== daysAt + 1)) {
  console.error('Usage: --days N (1 to 365)')
  process.exit(1)
}

async function main() {
  const missing = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter(name => !process.env[name])
  if (missing.length > 0) {
    console.error(`Missing environment variables: ${missing.join(', ')}`)
    process.exit(1)
  }
  const admin = createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  )

  // 1. Email set-up (mode only; never the addresses)
  const cfg = mailConfig()
  console.log('1. Email set-up')
  console.log(`  EMAIL_MODE: ${cfg.mode}${cfg.ready ? '' : ' (NOT READY: settings missing)'}`)
  console.log(`  dispatcher can deliver: ${cfg.ready && cfg.mode !== 'console' ? 'yes' : 'no (rows stay queued; nothing is sent)'}`)
  console.log(`  NEXT_PUBLIC_APP_URL set: ${process.env.NEXT_PUBLIC_APP_URL ? 'yes' : 'no (rows fail with no_app_url)'}`)

  // 2. Outbox by template and status
  const since = new Date(Date.now() - DAYS * 86_400_000).toISOString()
  const { data: rows, error } = await admin.from('notification_outbox')
    .select('id, template, newhire_id, status, last_error, attempts, payload, created_at')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(2000)
  if (error) { console.error(`Outbox lookup failed (code ${error.code}).`); process.exit(1) }
  const groups: Record<string, number> = {}
  for (const r of rows ?? []) {
    const k = `${r.template} · ${r.status}${r.last_error ? ` · ${r.last_error}` : ''}`
    groups[k] = (groups[k] ?? 0) + 1
  }
  console.log(`\n2. Outbox rows in the last ${DAYS} days: ${rows?.length ?? 0}`)
  for (const [k, v] of Object.entries(groups).sort()) console.log(`  ${v}  ${k}`)

  // 3. The project management chain
  const { data: plans } = await admin.from('manager_plans')
    .select('newhire_id, status, clearance_type, project_region, submitted_at')
    .eq('status', 'submitted')
    .order('submitted_at', { ascending: false })
    .limit(50)
  const hireIds = (plans ?? []).map(p => p.newhire_id)
  const [{ data: reqs }, { data: teams }] = await Promise.all([
    hireIds.length ? admin.from('pm_requests').select('newhire_id, status, region').in('newhire_id', hireIds) : Promise.resolve({ data: [] as { newhire_id: string; status: string; region: string }[] }),
    admin.from('region_teams').select('region').eq('active', true),
  ])
  const teamSize: Record<string, number> = {}
  for (const t of teams ?? []) teamSize[t.region] = (teamSize[t.region] ?? 0) + 1
  const reqMap = Object.fromEntries((reqs ?? []).map(r => [r.newhire_id, r]))
  console.log(`\n3. Submitted manager plans (newest ${plans?.length ?? 0}) and their project management request`)
  console.log(`  Active project management team members by region: ${Object.entries(teamSize).map(([r, n]) => `${r} ${n}`).join(', ') || 'none'}`)
  for (const p of plans ?? []) {
    const req = reqMap[p.newhire_id]
    const pmRows = (rows ?? []).filter(r => r.template === 'pm_request_created' && r.newhire_id === p.newhire_id)
    const needs = needsPmRequest({ status: p.status as 'submitted', clearance_type: p.clearance_type as 'none' | 'rcmp' | 'pspc_rcmp' | null })
    const region = isRegion(p.project_region) ? p.project_region : null
    console.log(`  ${p.newhire_id}  clearance ${p.clearance_type ?? 'none'} · project region ${region ?? 'not set'} · `
      + `PM request ${needs ? (req ? `${req.status} (${req.region}, team ${teamSize[req.region] ?? 0})` : 'MISSING') : 'not needed (only PSPC & RCMP opens one)'}`)
    for (const r of pmRows) {
      console.log(`      outbox pm_request_created: ${r.status}${r.last_error ? ` (${r.last_error})` : ''}, attempts ${r.attempts}, region ${(r.payload as { region?: string })?.region ?? '?'}`)
    }
    if (needs && req && pmRows.length === 0) console.log(`      no pm_request_created row in the last ${DAYS} days`)
  }
}

main().catch(() => { console.error('Diagnosis failed.'); process.exit(1) })
