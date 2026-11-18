# Database access rules

Short and strict. These hold for every table, function and bucket.

1. **The browser never touches tables or database functions.** Browser code uses Supabase only for
   sign-in (`auth.*`). Every read and write goes through a server route.
2. **Every table in `public` is service-role only.** Row level security is ON with no policies for
   `anon`, `authenticated` or `public`, and those roles have no grants (no SELECT, INSERT, UPDATE,
   DELETE, REFERENCES or TRIGGER). The server uses `createServiceClient()` (service role, bypasses RLS).
   `createClient()` (the signed-in user's client) is used only for `auth.getUser()`, `getClaims()` and
   session cookies.
3. **Functions** are callable only by the service role: `REVOKE ALL ... FROM PUBLIC, anon,
   authenticated` and `GRANT EXECUTE ... TO service_role`. Trigger functions are not called directly.
4. **Storage buckets are private.** No browser policies on `storage.objects`. Files are read through
   short-lived signed URLs made by the server, and uploaded through server-issued signed upload URLs
   for one exact path.
5. **`audit_log` is append-only.** No UPDATE, DELETE or TRUNCATE; the only rows that ever go are the
   ones cascaded when a whole person's account is deleted.
6. **Every new table** gets, in its migration: `ENABLE ROW LEVEL SECURITY`, `REVOKE ALL ... FROM anon,
   authenticated`, `GRANT ALL ... TO service_role`, an index on every foreign key and filtered column,
   and no policies. New functions: `SET search_path`, `REVOKE ALL ... FROM PUBLIC, anon,
   authenticated`, `GRANT EXECUTE ... TO service_role`.
7. **Checks:** `scripts/test-lockdown.ts` (anon key cannot reach anything) and the verify queries at
   the end of `supabase/migrations/20261112_database_lockdown.sql`.
