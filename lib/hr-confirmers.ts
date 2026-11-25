import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'
import { isHrConfirmerEmail } from '@/lib/stakeholder-mapping'

// Server only. The named HR confirmers (Kavi, Charmaine: HR_CONFIRMER_EMAILS) who can sign in now:
// an active account holding the hr role, with an AEM email on the list. Sorted by email, so the task
// row is always assigned to the same person (either of them can confirm it). Never the shared hr@.

type Admin = SupabaseClient<Database>
export type HrConfirmer = { id: string; email: string; full_name: string | null }

export async function activeHrConfirmers(admin: Admin): Promise<HrConfirmer[]> {
  const { data, error } = await admin.rpc('notify_active_accounts', { p_role: 'hr', p_ids: null })
  if (error) {
    console.error(`[hr-confirmers] lookup failed (code ${error.code})`)
    throw new Error('lookup failed')
  }
  return (data ?? [])
    .filter(a => isHrConfirmerEmail(a.email))
    .sort((a, b) => a.email.toLowerCase().localeCompare(b.email.toLowerCase()))
}

// One person: their own AEM email is on the list AND their profile holds the hr role
export async function isNamedHrConfirmer(admin: Admin, userId: string): Promise<boolean> {
  const { data } = await admin.from('profiles').select('aem_email, roles').eq('id', userId).maybeSingle()
  return !!data && isHrConfirmerEmail(data.aem_email) && Array.isArray(data.roles) && data.roles.includes('hr')
}
