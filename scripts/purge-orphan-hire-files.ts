// Removes stored files left behind by a deleted new hire (Phase 6): files in the per-hire folders of
// newhire-documents, void-cheques and clearance-files whose hire no longer exists. Only needed when
// a delete reported that some files could not be removed.
//
// DRY RUN by default: prints counts per bucket only (never a path, a file name or an id).
//
// Usage (from the project root):
//   npx tsx --env-file=.env.local scripts/purge-orphan-hire-files.ts            (dry run)
//   npx tsx --env-file=.env.local scripts/purge-orphan-hire-files.ts --apply    (removes them)
// Safe to re-run: a second run finds nothing.

import { createServiceClient } from '../lib/supabase/server'

const apply = process.argv.slice(2).includes('--apply')
const admin = createServiceClient()
type Rpc = (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string } | null }>
const rpc = admin.rpc.bind(admin) as unknown as Rpc

async function orphans(): Promise<{ bucket: string; path: string }[] | null> {
  const { data, error } = await rpc('orphan_hire_files')
  if (error) { console.log(`Could not list orphaned files (code ${error.code}). Run 20261127_delete_new_hire.sql first.`); return null }
  return (data as { bucket: string; path: string }[]) ?? []
}

async function main() {
  const found = await orphans()
  if (!found) { process.exitCode = 1; return }
  const byBucket = new Map<string, string[]>()
  for (const f of found) byBucket.set(f.bucket, [...(byBucket.get(f.bucket) ?? []), f.path])
  console.log(`Orphaned files: ${found.length}`)
  for (const [bucket, paths] of byBucket) console.log(`  ${bucket}: ${paths.length}`)
  if (!apply) { console.log('Dry run: nothing removed. Run again with --apply to remove them.'); return }

  let failed = 0
  for (const [bucket, paths] of byBucket) {
    for (let i = 0; i < paths.length; i += 100) {
      const chunk = paths.slice(i, i + 100)
      const { error } = await admin.storage.from(bucket).remove(chunk)
      if (error) { failed += chunk.length; console.log(`  ${bucket}: ${chunk.length} could not be removed`) }
    }
  }
  const after = await orphans()
  console.log(`Removed. Still orphaned: ${after ? after.length : 'unknown'}${failed ? ` (${failed} removal errors)` : ''}`)
  if (failed || !after || after.length) process.exitCode = 1
}

main().catch(() => { console.log('Stopped early.'); process.exitCode = 1 })
