import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types'

// Phase 6: delete a new hire completely and permanently. Server only.
//   1. delete_new_hire() (20261127_delete_new_hire.sql): ONE transaction for every database row,
//      the login account (which ends every session) and the one audit entry. It refuses anything that
//      is not exactly a new-hire account and re-checks the typed name itself.
//   2. Storage: the files it listed are removed through the Storage API, bucket by bucket.
//   3. hire_leftovers(): every table, the three buckets and the auth tables are searched for the id.
//      Anything found is reported, never hidden.
// Logs carry error codes and counts only: never a name, an email, a path or a file name.
//
// TODO(SharePoint mirror): when the SharePoint mirror of hires is built, deleting a hire here must also
// delete the hire's mirrored row (by hire id), in the same request and reported the same way.

type Admin = SupabaseClient<Database>
type Rpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string } | null }>

export type DeleteHireResult =
  | { ok: true; counts: Record<string, number>; files: { found: number; removed: number; failed: number }; leftovers: string[] }
  | { ok: false; reason: 'not_found' | 'refused' | 'name_mismatch' | 'blocked' | 'not_ready' | 'error'; blockers?: string[] }

const MISSING = new Set(['PGRST202', '42883'])
const BUCKETS = ['newhire-documents', 'void-cheques', 'clearance-files'] as const

// Untyped RPC: the two functions are not in the generated Database type on purpose (service only)
const rpc = (admin: Admin): Rpc => admin.rpc.bind(admin) as unknown as Rpc

export async function hireLeftovers(admin: Admin, hireId: string): Promise<{ location: string; n: number }[] | null> {
  const { data, error } = await rpc(admin)('hire_leftovers', { p_hire_id: hireId })
  if (error) {
    console.error(`[delete-hire] leftover check failed (code ${error.code})`)
    return null
  }
  return (data as { location: string; n: number }[] | null) ?? []
}

export async function deleteNewHire(admin: Admin, hireId: string, actorId: string, typedName: string): Promise<DeleteHireResult> {
  const { data, error } = await rpc(admin)('delete_new_hire', { p_hire_id: hireId, p_actor_id: actorId, p_confirm_name: typedName })
  if (error) {
    if (error.code && MISSING.has(error.code)) return { ok: false, reason: 'not_ready' }
    console.error(`[delete-hire] delete failed (code ${error.code})`)
    return { ok: false, reason: 'error' }
  }
  const out = data as { outcome: string; counts?: Record<string, number>; files?: { bucket: string; path: string }[]; blockers?: string[] }
  if (out.outcome === 'not_found' || out.outcome === 'refused' || out.outcome === 'name_mismatch') return { ok: false, reason: out.outcome }
  if (out.outcome === 'blocked') {
    console.error(`[delete-hire] blocked by ${(out.blockers ?? []).length} reference(s)`)
    return { ok: false, reason: 'blocked', blockers: out.blockers ?? [] }
  }
  if (out.outcome !== 'deleted') return { ok: false, reason: 'error' }

  // The rows are gone. Now the files, one bucket at a time (in chunks), each failure counted.
  const files = (out.files ?? []).filter(f => (BUCKETS as readonly string[]).includes(f.bucket))
  let removed = 0
  let failed = 0
  for (const bucket of BUCKETS) {
    const paths = files.filter(f => f.bucket === bucket).map(f => f.path)
    for (let i = 0; i < paths.length; i += 100) {
      const chunk = paths.slice(i, i + 100)
      const { data: gone, error: removeError } = await admin.storage.from(bucket).remove(chunk)
      if (removeError) {
        failed += chunk.length
        console.error(`[delete-hire] storage removal failed in ${bucket}: ${chunk.length} file(s)`)
        continue
      }
      const n = (gone ?? []).length
      removed += n
      failed += chunk.length - n
    }
  }

  // Verify: nothing anywhere still points at the id (the deletion's own audit entry is not counted)
  const left = await hireLeftovers(admin, hireId)
  const leftovers = left === null ? ['the check could not run'] : left.map(l => `${l.location} (${l.n})`)
  const storageLeft = left?.find(l => l.location === 'storage')?.n ?? 0
  if (storageLeft > failed) failed = storageLeft
  if (leftovers.length) console.error(`[delete-hire] ${leftovers.length} leftover location(s) after delete`)

  return { ok: true, counts: out.counts ?? {}, files: { found: files.length, removed, failed }, leftovers }
}
