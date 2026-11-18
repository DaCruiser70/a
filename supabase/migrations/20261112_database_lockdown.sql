-- ══════════════════════════════════════════════════════════════════════════════
-- DATABASE LOCKDOWN
-- The browser never touches tables. Every table in public is service-role only; the server reaches
-- the database with the service role (which bypasses RLS) and storage only with the service role
-- and signed URLs.
--
-- Run ONE statement at a time in the Supabase SQL editor, in order. Safe to re-run.
--
--   PART 0  (1–3)    Look first: current policies, grants and buckets. Read-only.
--   PART A  (4–37)   Safe NOW. Drops every browser policy except the hire's own-profile read,
--                    revokes every browser grant except SELECT on profiles, locks functions,
--                    future objects, RLS everywhere, audit_log append-only, buckets private.
--   PART B  (38–41)  Run ONLY AFTER the code change that moves the five pages' name read and the
--                    three uploads to the server (signed upload URLs) is deployed. Removes the last
--                    browser read (own profile) and the storage policies the uploads still use.
--   VERIFY  (V1–V8)  Read-only checks, expected results in the comments.
--   ROLLBACK         Commented out at the bottom.
--
-- Nothing here touches the auth schema, service_role or postgres.
-- ══════════════════════════════════════════════════════════════════════════════


-- ── PART 0: look first (read-only) ────────────────────────────────────────────

-- 1. Every policy on public tables and on storage.objects
SELECT schemaname, tablename, policyname, cmd, roles
  FROM pg_policies WHERE schemaname IN ('public', 'storage') ORDER BY schemaname, tablename, policyname;

-- 2. Every grant to anon or authenticated on public tables
SELECT table_name, grantee, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
  FROM information_schema.role_table_grants
 WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')
 GROUP BY table_name, grantee ORDER BY table_name, grantee;

-- 3. Every storage bucket and its settings
SELECT id, public, file_size_limit, allowed_mime_types FROM storage.buckets ORDER BY id;


-- ── PART A: safe now ──────────────────────────────────────────────────────────

-- 4. Browser policies found on the live project and in supabase/schema.sql (named, one statement).
--    Kept for now: "Users can view own profile" (Part B removes it).
DROP POLICY IF EXISTS "Service can manage otp_codes"   ON public.otp_codes;

-- 5.
DROP POLICY IF EXISTS "Service can insert audit"       ON public.audit_log;

-- 6.
DROP POLICY IF EXISTS "HR can read audit log"          ON public.audit_log;

-- 7. The hire's own direct writes (the server writes these, validated and encrypted)
DROP POLICY IF EXISTS "Newhire can insert own"         ON public.personal_info;

-- 8.
DROP POLICY IF EXISTS "Newhire can update own"         ON public.personal_info;

-- 9.
DROP POLICY IF EXISTS "Newhire can insert own banking" ON public.banking_info;

-- 10.
DROP POLICY IF EXISTS "Newhire can update own banking" ON public.banking_info;

-- 11.
DROP POLICY IF EXISTS "Newhire can insert own sin"     ON public.sin_info;

-- 12.
DROP POLICY IF EXISTS "Newhire can update own sin"     ON public.sin_info;

-- 13.
DROP POLICY IF EXISTS "Newhire can insert own policy"  ON public.policy_acknowledgements;

-- 14.
DROP POLICY IF EXISTS "Newhire can update own policy"  ON public.policy_acknowledgements;

-- 15. "Users can update own profile" is the one that would let a person change their own roles
DROP POLICY IF EXISTS "Users can update own profile"   ON public.profiles;

-- 16. Every other browser policy on a public table (HR browser-side reads and updates,
--     equipment_provisioning, hr_notes, stakeholder_tasks, newhire_documents, anything made in the
--     dashboard): any policy for anon, authenticated or public, except the own-profile read.
DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT schemaname, tablename, policyname FROM pg_policies
     WHERE schemaname = 'public'
       AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
       AND NOT (tablename = 'profiles' AND policyname = 'Users can view own profile')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', p.policyname, p.schemaname, p.tablename);
  END LOOP;
END $$;

-- 17. RLS on for every table in public (with no browser policies, RLS on = no browser access)
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;

-- 18. No table or sequence grants for the browser roles (SELECT, REFERENCES, TRIGGER included)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;

-- 19.
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;

-- 20. Until Part B: the five new-hire pages still read their own name from profiles in the browser
--     (with "Users can view own profile", own row only). Part B revokes this.
GRANT SELECT ON public.profiles TO authenticated;

-- 21. No function can be called by the browser. Trigger functions (handle_new_user,
--     sync_roles_to_auth) are not checked for EXECUTE when a trigger fires, so the signup and roles
--     triggers keep working; every server-called function is granted back to service_role in 22.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- 22. The server keeps everything (re-stated; nothing was revoked from it)
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;

-- 23.
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- 24.
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

-- 25. Future tables, sequences and functions created by postgres (the SQL editor) are not granted to
--     the browser roles
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;

-- 26.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;

-- 27.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;

-- 28. Same for objects created by supabase_admin (the dashboard's Table editor). If this says
--     "permission denied", skip it: the verify queries still catch any new grant.
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;

-- 29. audit_log is append-only: no UPDATE, no TRUNCATE, and no DELETE of single entries. The one
--     exception: rows removed by the ON DELETE CASCADE when a whole person (auth user → profile) is
--     deleted, so removing a test or departed account still works. A direct DELETE runs at trigger
--     depth 1 and is refused; a cascade delete runs inside the foreign-key trigger (depth 2+).
CREATE OR REPLACE FUNCTION public.audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;   -- cascade from deleting the person
  END IF;
  RAISE EXCEPTION 'audit_log is append-only (% refused)', TG_OP USING ERRCODE = '42501';
END; $$;

-- 30.
DROP TRIGGER IF EXISTS audit_log_no_update_delete ON public.audit_log;

-- 31.
CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_append_only();

-- 32.
DROP TRIGGER IF EXISTS audit_log_no_truncate ON public.audit_log;

-- 33.
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_log_append_only();

-- 34. The new function: server-side only like every other
REVOKE ALL ON FUNCTION public.audit_log_append_only() FROM PUBLIC, anon, authenticated;

-- 35. Storage: every app bucket private; documents and void cheques limited to 10 MB of PDF/JPG/PNG
--     (the same rule the server checks). Clearance buckets keep their own type list.
UPDATE storage.buckets SET public = false
 WHERE id IN ('newhire-documents', 'void-cheques', 'clearance-files', 'clearance-templates');

-- 36.
UPDATE storage.buckets
   SET file_size_limit = 10485760, allowed_mime_types = ARRAY['application/pdf', 'image/jpeg', 'image/png']
 WHERE id IN ('newhire-documents', 'void-cheques');

-- 37.
NOTIFY pgrst, 'reload schema';


-- ── PART B: ONLY after the server-side name read and signed upload URLs are deployed ────────────

-- 38. The last browser table read
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;

-- 39.
REVOKE ALL ON public.profiles FROM authenticated;

-- 40. Every browser policy on storage.objects (the clearance "own folder" ones from
--     20261013_clearance.sql and whatever the dashboard made for newhire-documents and void-cheques).
--     Uploads then work only through server-issued signed upload URLs; reads only through signed URLs.
DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT policyname FROM pg_policies
     WHERE schemaname = 'storage' AND tablename = 'objects'
       AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', p.policyname);
  END LOOP;
END $$;

-- 41.
NOTIFY pgrst, 'reload schema';


-- ── VERIFY (read-only; run after Part A, and again after Part B) ──────────────

-- V1. Policies left in public. After A: only "Users can view own profile". After B: none.
-- SELECT tablename, policyname, roles FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename;

-- V2. Policies on storage.objects. After B: none for anon / authenticated / public.
-- SELECT policyname, cmd, roles FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects';

-- V3. Table grants to the browser roles. After A: only authenticated SELECT on profiles. After B: none.
-- SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
--  WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated') ORDER BY 1, 2, 3;

-- V4. Function EXECUTE for the browser roles. Expected: 0 rows.
--     (A grant to PUBLIC shows up here too, because anon and authenticated inherit it.)
-- SELECT p.proname, r.rolname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--   CROSS JOIN (VALUES ('anon'), ('authenticated')) AS r(rolname)
--  WHERE n.nspname = 'public' AND has_function_privilege(r.rolname, p.oid, 'EXECUTE');

-- V5. RLS on every public table. Expected: 0 rows.
-- SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity;

-- V6. Buckets private. Expected: 0 rows.
-- SELECT id FROM storage.buckets WHERE public;

-- V7. The server still has every table and function. Expected: 0 rows each.
-- SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT has_table_privilege('service_role', format('public.%I', tablename), 'SELECT,INSERT,UPDATE,DELETE');
-- SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE');

-- V8. Triggers still in place: on_auth_user_created (auth.users), profiles_sync_roles, the two audit ones.
-- SELECT tgname, tgrelid::regclass FROM pg_trigger WHERE NOT tgisinternal
--    AND tgname IN ('on_auth_user_created', 'profiles_sync_roles', 'audit_log_no_update_delete', 'audit_log_no_truncate');


-- ── ROLLBACK (only if something breaks; run the needed lines one at a time) ────
-- Browser read grants as they were before (REFERENCES, SELECT, TRIGGER for authenticated):
-- GRANT REFERENCES, SELECT, TRIGGER ON public.audit_log, public.banking_info, public.equipment_provisioning,
--   public.hr_notes, public.newhire_documents, public.personal_info, public.policy_acknowledgements,
--   public.profiles, public.sin_info TO authenticated;
-- GRANT REFERENCES, TRIGGER ON public.stakeholder_tasks TO authenticated;
-- The own-profile read (Part B):
-- CREATE POLICY "Users can view own profile" ON public.profiles FOR SELECT USING (id = auth.uid());
-- GRANT SELECT ON public.profiles TO authenticated;
-- The clearance own-folder storage policies: re-run that section of 20261013_clearance.sql.
-- Default privileges (Supabase's original defaults):
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO PUBLIC, anon, authenticated;
-- audit_log append-only (if it blocks something needed):
-- DROP TRIGGER IF EXISTS audit_log_no_update_delete ON public.audit_log;
-- DROP TRIGGER IF EXISTS audit_log_no_truncate ON public.audit_log;
-- A function the server can no longer call (should not happen; service_role is re-granted in 24):
-- GRANT EXECUTE ON FUNCTION public.<name>(<args>) TO service_role;
-- The other dropped policies are not restored on purpose: the app never used them.
