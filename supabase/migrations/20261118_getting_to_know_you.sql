-- ══════════════════════════════════════════════════════════════════════════════
-- "GETTING TO KNOW YOU" QUESTIONNAIRE + THE 'recognition' ROLE
--
-- Run ONE statement at a time in the Supabase SQL editor, in order. Safe to re-run.
--
--   1–9    The questionnaire table: one row per hire, removed with the hire's profile (ON DELETE
--          CASCADE). Service role only: RLS on, no policies, nothing for anon or authenticated.
--          A sent row is locked by a trigger (any UPDATE of it fails with SQLSTATE 55000).
--   10–14  The 'recognition' role: the two profiles checks and new accounts. sync_roles_to_auth
--          copies whatever is in profiles.role / roles and has no role list, so it is unchanged.
--   15     Reload.
--   VERIFY (V1–V6) read-only, expected results in the comments. ROLLBACK commented out at the end.
--
-- Question 3 (people and pets) is stored only as AES-256-GCM ciphertext (important_people_enc);
-- every other answer is plain text inside answers. Nothing here touches audit_log.
-- ══════════════════════════════════════════════════════════════════════════════

-- 1. The table. user_id is the primary key, so it is also the index on the foreign key.
CREATE TABLE IF NOT EXISTS public.getting_to_know_you (
  user_id              uuid        PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  status               text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted')),
  answers              jsonb       NOT NULL DEFAULT '{}'::jsonb
                                   CHECK (jsonb_typeof(answers) = 'object' AND octet_length(answers::text) <= 131072),
  important_people_enc text        CHECK (important_people_enc IS NULL OR length(important_people_enc) <= 8192),
  submitted_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT getting_to_know_you_sent_has_date CHECK ((status = 'submitted') = (submitted_at IS NOT NULL))
);

-- 2. The recognition list filters on status and sorts by submitted_at
CREATE INDEX IF NOT EXISTS getting_to_know_you_status_submitted_idx
  ON public.getting_to_know_you (status, submitted_at DESC);

-- 3.
ALTER TABLE public.getting_to_know_you ENABLE ROW LEVEL SECURITY;

-- 4. No browser access of any kind (no policies are created)
REVOKE ALL ON public.getting_to_know_you FROM PUBLIC, anon, authenticated;

-- 5.
GRANT ALL ON public.getting_to_know_you TO service_role;

-- 6. Once sent, a row can never be changed (deleting it with the profile still works)
CREATE OR REPLACE FUNCTION public.getting_to_know_you_lock() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.status = 'submitted' THEN
    RAISE EXCEPTION 'getting_to_know_you: a submitted questionnaire cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

-- 7.
REVOKE ALL ON FUNCTION public.getting_to_know_you_lock() FROM PUBLIC, anon, authenticated;

-- 8.
DROP TRIGGER IF EXISTS getting_to_know_you_lock ON public.getting_to_know_you;

-- 9.
CREATE TRIGGER getting_to_know_you_lock BEFORE UPDATE ON public.getting_to_know_you
  FOR EACH ROW EXECUTE FUNCTION public.getting_to_know_you_lock();

-- 10. The 'recognition' role: profiles checks
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;

-- 11.
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check
  CHECK (role IN ('hr','newhire','stakeholder','payroll','manager','project_mgmt','clearance','recognition'));

-- 12.
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_roles_valid;

-- 13.
ALTER TABLE public.profiles ADD CONSTRAINT profiles_roles_valid CHECK (
  cardinality(roles) >= 1
  AND roles <@ ARRAY['hr','newhire','stakeholder','payroll','manager','project_mgmt','clearance','recognition']::text[]
  AND role = ANY(roles));

-- 14. New accounts (same as 20261111 statement 18, with 'recognition' allowed). An OAuth sign-in
--     still never creates a profile.
CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role text := coalesce(new.raw_app_meta_data->>'role', 'newhire');
BEGIN
  IF coalesce(new.raw_app_meta_data->>'provider', 'email') <> 'email' THEN
    RETURN new;
  END IF;
  IF v_role NOT IN ('hr','newhire','stakeholder','payroll','manager','project_mgmt','clearance','recognition') THEN
    v_role := 'newhire';
  END IF;
  INSERT INTO public.profiles (id, full_name, aem_email, role, roles)
  VALUES (new.id, coalesce(new.raw_user_meta_data->>'full_name',''), new.email, v_role, ARRAY[v_role]);
  RETURN new;
END; $$;

-- 15.
NOTIFY pgrst, 'reload schema';


-- ── VERIFY (read-only; run each on its own) ───────────────────────────────────

-- V1. Expected: rls_on = true, policies = 0, anon_select = false, auth_select = false, auth_insert = false
-- SELECT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.getting_to_know_you'::regclass) AS rls_on,
--        (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'getting_to_know_you') AS policies,
--        has_table_privilege('anon', 'public.getting_to_know_you', 'SELECT') AS anon_select,
--        has_table_privilege('authenticated', 'public.getting_to_know_you', 'SELECT') AS auth_select,
--        has_table_privilege('authenticated', 'public.getting_to_know_you', 'INSERT') AS auth_insert;

-- V2. Expected: one row, on_delete = 'c' (cascade from profiles)
-- SELECT conname, confdeltype AS on_delete FROM pg_constraint
--  WHERE conrelid = 'public.getting_to_know_you'::regclass AND contype = 'f';

-- V3. Expected: 2 rows (the primary key and getting_to_know_you_status_submitted_idx)
-- SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'getting_to_know_you';

-- V4. Expected: one row, getting_to_know_you_lock, enabled 'O'
-- SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = 'public.getting_to_know_you'::regclass AND NOT tgisinternal;

-- V5. Expected: anon_exec = false, auth_exec = false
-- SELECT has_function_privilege('anon', 'public.getting_to_know_you_lock()', 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', 'public.getting_to_know_you_lock()', 'EXECUTE') AS auth_exec;

-- V6. Expected: both definitions list 'recognition'
-- SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conname IN ('profiles_role_check', 'profiles_roles_valid');


-- ── ROLLBACK (only if needed; removes every questionnaire) ────────────────────
-- Remove the role from every account first, or statements R4/R5 fail:
--   SELECT count(*) FROM public.profiles WHERE 'recognition' = ANY(roles);   -- must be 0
-- R1. DROP TRIGGER IF EXISTS getting_to_know_you_lock ON public.getting_to_know_you;
-- R2. DROP FUNCTION IF EXISTS public.getting_to_know_you_lock();
-- R3. DROP TABLE IF EXISTS public.getting_to_know_you;
-- R4. ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
--     ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check
--       CHECK (role IN ('hr','newhire','stakeholder','payroll','manager','project_mgmt','clearance'));
-- R5. ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_roles_valid;
--     ALTER TABLE public.profiles ADD CONSTRAINT profiles_roles_valid CHECK (cardinality(roles) >= 1
--       AND roles <@ ARRAY['hr','newhire','stakeholder','payroll','manager','project_mgmt','clearance']::text[] AND role = ANY(roles));
-- R6. Re-run 20261111_microsoft_sign_in.sql statement 18 (handle_new_user without 'recognition').
-- R7. NOTIFY pgrst, 'reload schema';
