// Local script, read-only: how many new hires the Driver's License front/back split affects. Prints
// counts only (never a name, email, id, file name or path). Changes nothing.
//
// Every licence uploaded before the split is one file and now counts as the FRONT. A hire who has
// the front but no back is asked for the back. If the licence was their ID (no Alternative ID on
// file) or they have a company vehicle, their Documents item is no longer complete until the back is
// uploaded and approved.
//
// Usage: npx tsx --env-file=.env.local scripts/check-licence-sides.ts

import { createClient } from '@supabase/supabase-js'
import type { Database } from '../types'
import { DRIVERS_LICENSE_TYPE, DRIVERS_LICENSE_BACK_TYPE, ALTERNATIVE_ID_TYPE } from '../lib/required-documents'
import { companyVehicleHires } from '../lib/hire-status'

async function main() {
  const missing = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter(n => !process.env[n])
  if (missing.length) { console.error(`Missing environment variables: ${missing.join(', ')}`); process.exit(1) }
  const admin = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } })

  const { data: hires, error } = await admin.from('profiles').select('id').eq('role', 'newhire')
  if (error) { console.error(`Profiles lookup failed (code ${error.code}).`); process.exit(1) }
  const ids = (hires ?? []).map(h => h.id)
  const { data: docs } = ids.length
    ? await admin.from('newhire_documents').select('user_id, document_type, form_status')
        .in('user_id', ids).in('document_type', [DRIVERS_LICENSE_TYPE, DRIVERS_LICENSE_BACK_TYPE, ALTERNATIVE_ID_TYPE])
    : { data: [] }
  const vehicle = await companyVehicleHires(admin, ids)
  const has = (id: string, type: string) => (docs ?? []).some(d => d.user_id === id && d.document_type === type && d.form_status !== 'rejected')

  const frontOnly = ids.filter(id => has(id, DRIVERS_LICENSE_TYPE) && !has(id, DRIVERS_LICENSE_BACK_TYPE))
  const idIncomplete = frontOnly.filter(id => vehicle.has(id) || !has(id, ALTERNATIVE_ID_TYPE))
  console.log('READ-ONLY: nothing was changed.')
  console.log(`  new hires: ${ids.length}`)
  console.log(`  with a licence on file (now the front): ${ids.filter(id => has(id, DRIVERS_LICENSE_TYPE)).length}`)
  console.log(`  front but no back (asked for the back): ${frontOnly.length}`)
  console.log(`  of those, Documents no longer complete (licence was their ID, or company vehicle): ${idIncomplete.length}`)
  console.log(`    with a company vehicle: ${idIncomplete.filter(id => vehicle.has(id)).length}`)
}

main().catch(() => { console.error('Check failed.'); process.exit(1) })
