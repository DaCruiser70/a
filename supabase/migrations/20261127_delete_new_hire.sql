-- Phase 6 (Nov 23 demo feedback): delete a new hire, completely and permanently.
-- Run the numbered statements one at a time in the Supabase SQL editor, in order. Safe to re-run.
--
-- What this adds:
--   * delete_new_hire(): every database row of one new hire, in ONE transaction, plus the one audit
--     entry. Refuses anything that is not exactly a new-hire account, re-checks the typed name, and
--     returns the storage files to remove (the server removes them through the Storage API after
--     the transaction, then checks none remain).
--   * hire_leftovers(): read-only. Searches EVERY table in public (every uuid and uuid[] column, and
--     the text of every text, text[] and jsonb column), the three per-hire storage buckets and the
--     auth tables for anything still pointing at one id. Used after a delete, by the tests and by
--     scripts/purge-orphan-hire-files.ts. It does not trust a list.
--
-- Both are SECURITY DEFINER (they read storage.objects and delete from auth.users, which the
-- service role cannot do through the API) and executable by the service role only.

-- 1. The delete
CREATE OR REPLACE FUNCTION public.delete_new_hire(p_hire_id uuid, p_actor_id uuid, p_confirm_name text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role     text;
  v_roles    text[];
  v_name     text;
  v_meta     jsonb;
  v_files    jsonb;
  c          jsonb := '{}'::jsonb;
  n          bigint;
  v_blockers text[] := '{}';
  v_summary  text;
  v_audit    uuid;
  r          record;
  id_text    text := p_hire_id::text;
BEGIN
  IF p_hire_id IS NULL OR p_actor_id IS NULL OR p_hire_id = p_actor_id THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- The person doing it must hold the hr role (the route checks this too)
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor_id AND 'hr' = ANY(roles::text[])) THEN
    RETURN jsonb_build_object('outcome', 'refused');
  END IF;

  -- Lock the hire's profile for the whole transaction (a second, simultaneous call waits, then finds
  -- nothing: not_found)
  SELECT role::text, roles::text[], full_name INTO v_role, v_roles, v_name
    FROM public.profiles WHERE id = p_hire_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- ONLY exactly a new-hire account: role newhire, roles exactly {newhire}, the same in the sign-in
  -- metadata, and not linked to a managers row. Staff, HR, stakeholder, payroll, manager, clearance,
  -- recognition, project management and any account with more than the new-hire role are refused.
  SELECT raw_app_meta_data INTO v_meta FROM auth.users WHERE id = p_hire_id;
  IF v_role IS DISTINCT FROM 'newhire'
     OR v_roles IS DISTINCT FROM ARRAY['newhire']::text[]
     OR (v_meta ? 'role'  AND v_meta ->> 'role' <> 'newhire')
     OR (v_meta ? 'roles' AND v_meta -> 'roles' <> '["newhire"]'::jsonb)
     OR EXISTS (SELECT 1 FROM public.managers WHERE user_id = p_hire_id) THEN
    RETURN jsonb_build_object('outcome', 'refused');
  END IF;

  -- The typed name must be the full name exactly (case-sensitive; runs of spaces count as one)
  IF btrim(coalesce(v_name, '')) = ''
     OR regexp_replace(btrim(v_name), '\s+', ' ', 'g') <> regexp_replace(btrim(coalesce(p_confirm_name, '')), '\s+', ' ', 'g') THEN
    RETURN jsonb_build_object('outcome', 'name_mismatch');
  END IF;

  -- Storage files to remove after the transaction: everything in the hire's folder in the three
  -- per-hire buckets, plus any older file whose path is recorded on one of the hire's rows
  SELECT coalesce(jsonb_agg(jsonb_build_object('bucket', o.bucket_id, 'path', o.name) ORDER BY o.bucket_id, o.name), '[]'::jsonb)
    INTO v_files
    FROM storage.objects o
   WHERE o.bucket_id IN ('newhire-documents', 'void-cheques', 'clearance-files')
     AND (o.name LIKE id_text || '/%'
       OR (o.bucket_id = 'newhire-documents' AND o.name IN (SELECT file_path FROM public.newhire_documents WHERE user_id = p_hire_id))
       OR (o.bucket_id = 'void-cheques' AND o.name IN (SELECT void_cheque_path FROM public.banking_info WHERE user_id = p_hire_id AND void_cheque_path IS NOT NULL))
       OR (o.bucket_id = 'clearance-files' AND o.name IN (
             SELECT x FROM public.clearance_info ci CROSS JOIN LATERAL (VALUES (ci.rcmp_path), (ci.fingerprint_path)) v(x)
              WHERE ci.user_id = p_hire_id AND x IS NOT NULL)));

  -- Counted before the profile goes (they are removed with it, by the existing cascade)
  SELECT count(*) INTO n FROM public.audit_log WHERE user_id = p_hire_id;
  c := c || jsonb_build_object('audit_entries', n);
  SELECT count(*) INTO n FROM public.notification_outbox WHERE newhire_id = p_hire_id AND status NOT IN ('sent', 'dead');
  c := c || jsonb_build_object('notifications_cancelled', n);

  BEGIN   -- a savepoint: anything that blocks the delete undoes all of it
    -- Children first, every table that holds the hire's rows (explicit, whatever its foreign key says)
    WITH d AS (DELETE FROM public.day_one_notes WHERE hire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('day_one_notes', n);
    WITH d AS (DELETE FROM public.day_one_plans WHERE hire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('day_one_plans', n);
    WITH d AS (DELETE FROM public.getting_to_know_you WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('getting_to_know_you', n);
    WITH d AS (DELETE FROM public.stakeholder_tasks WHERE newhire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('stakeholder_tasks', n);
    WITH d AS (DELETE FROM public.vehicle_requests WHERE newhire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('vehicle_requests', n);
    WITH d AS (DELETE FROM public.equipment_provisioning WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('equipment_provisioning', n);
    WITH d AS (DELETE FROM public.pm_requests WHERE newhire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('pm_requests', n);
    WITH d AS (DELETE FROM public.manager_plans WHERE newhire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('manager_plans', n);
    WITH d AS (DELETE FROM public.clearance_stage_history WHERE newhire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('clearance_stage_history', n);
    WITH d AS (DELETE FROM public.clearance_tracking WHERE newhire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('clearance_tracking', n);
    WITH d AS (DELETE FROM public.clearance_info WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('clearance_info', n);
    WITH d AS (DELETE FROM public.newhire_documents WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('newhire_documents', n);
    WITH d AS (DELETE FROM public.personal_info WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('personal_info', n);
    WITH d AS (DELETE FROM public.banking_info WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('banking_info', n);
    WITH d AS (DELETE FROM public.sin_info WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('sin_info', n);
    WITH d AS (DELETE FROM public.policy_acknowledgements WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('policy_acknowledgements', n);
    WITH d AS (DELETE FROM public.hr_notes WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('hr_notes', n);
    WITH d AS (DELETE FROM public.reveal_codes WHERE hire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('reveal_codes', n);
    WITH d AS (DELETE FROM public.password_setup_tokens WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('password_setup_tokens', n);
    WITH d AS (DELETE FROM public.otp_codes WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('otp_codes', n);
    WITH d AS (DELETE FROM public.microsoft_identities WHERE profile_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('microsoft_identities', n);
    WITH d AS (DELETE FROM public.staff_login_flags WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('staff_login_flags', n);
    WITH d AS (DELETE FROM public.sign_in_events WHERE user_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('sign_in_events', n);
    -- Queued and pending notifications for the hire: deleted, so nothing is sent
    WITH d AS (DELETE FROM public.notification_outbox WHERE newhire_id = p_hire_id RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('notification_outbox', n);
    -- The dedupe ledger: the hire's keys, and the hire's id inside other keys' reminder refs
    WITH d AS (DELETE FROM public.notification_keys WHERE newhire_id = p_hire_id OR position(id_text IN dedupe_key) > 0 RETURNING 1) SELECT count(*) INTO n FROM d;
    c := c || jsonb_build_object('notification_keys', n);
    UPDATE public.notification_keys
       SET refs = ARRAY(SELECT x FROM unnest(refs) x WHERE position(id_text IN x) = 0)
     WHERE EXISTS (SELECT 1 FROM unnest(refs) x WHERE position(id_text IN x) > 0);

    -- Anything else that would block the delete: a "who did it" column with no ON DELETE rule
    -- (NO ACTION / RESTRICT) that still points at the hire. Found from the catalog, not from a list.
    -- The hire's own audit entries (user_id = the hire) go with the profile, so only entries about
    -- someone else that the hire performed would block.
    FOR r IN
      SELECT cl.relname, a.attname, con.conrelid::regclass AS tbl
        FROM pg_constraint con
        JOIN pg_class cl      ON cl.oid = con.conrelid
        JOIN pg_namespace ns  ON ns.oid = cl.relnamespace
        JOIN pg_attribute a   ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
       WHERE con.contype = 'f' AND array_length(con.conkey, 1) = 1
         AND con.confrelid IN ('public.profiles'::regclass, 'auth.users'::regclass)
         AND con.confdeltype IN ('a', 'r')
         AND ns.nspname = 'public' AND cl.relname <> 'profiles'
    LOOP
      EXECUTE format('SELECT count(*) FROM %s WHERE %I = $1%s', r.tbl, r.attname,
                     CASE WHEN r.relname = 'audit_log' THEN ' AND user_id <> $1' ELSE '' END)
        INTO n USING p_hire_id;
      IF n > 0 THEN v_blockers := v_blockers || (r.relname || '.' || r.attname); END IF;
    END LOOP;
    IF array_length(v_blockers, 1) > 0 THEN
      RAISE EXCEPTION 'blocked' USING ERRCODE = 'P0001';
    END IF;

    -- The login account: ends every session, and removes the profile (and, by the existing cascade,
    -- the hire's audit entries and anything else keyed to the profile)
    DELETE FROM auth.users WHERE id = p_hire_id;
    DELETE FROM public.profiles WHERE id = p_hire_id;   -- only if it had no login account
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    RETURN jsonb_build_object('outcome', 'blocked', 'blockers', to_jsonb(v_blockers));
  END;

  c := c || jsonb_build_object('profile', 1, 'storage_files', jsonb_array_length(v_files));

  -- ONE audit entry: who (performed_by and the row's owner are the HR user, since the hire's own
  -- rows are gone) and when (created_at), the hire's id and counts. No name, email or other data.
  SELECT string_agg(k || ' ' || v, ', ' ORDER BY k) INTO v_summary
    FROM jsonb_each_text(c) AS e(k, v) WHERE v <> '0';
  INSERT INTO public.audit_log (user_id, performed_by, action_type, message)
  VALUES (p_actor_id, p_actor_id, 'red',
          '<strong>HR</strong> permanently deleted a new hire (id ' || id_text || '). Removed: ' || coalesce(v_summary, 'nothing else'))
  RETURNING id INTO v_audit;

  RETURN jsonb_build_object('outcome', 'deleted', 'counts', c, 'files', v_files, 'audit_id', v_audit);
END;
$$;

-- 2. Service role only
REVOKE ALL ON FUNCTION public.delete_new_hire(uuid, uuid, text) FROM PUBLIC, anon, authenticated;

-- 3.
GRANT EXECUTE ON FUNCTION public.delete_new_hire(uuid, uuid, text) TO service_role;

-- 4. What still points at an id, anywhere (read only). Rows: where, and how many. Empty = nothing.
--    The deletion's own audit entry (which carries the id on purpose) is not counted.
CREATE OR REPLACE FUNCTION public.hire_leftovers(p_hire_id uuid)
RETURNS TABLE (location text, n bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r       record;
  cnt     bigint;
  id_text text := p_hire_id::text;
BEGIN
  FOR r IN
    SELECT c.table_name, c.column_name, c.data_type, c.udt_name
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
       AND (c.data_type IN ('uuid', 'text', 'jsonb', 'character varying') OR c.udt_name IN ('_uuid', '_text'))
  LOOP
    IF r.data_type = 'uuid' THEN
      EXECUTE format('SELECT count(*) FROM public.%I WHERE %I = $1', r.table_name, r.column_name) INTO cnt USING p_hire_id;
    ELSIF r.udt_name = '_uuid' THEN
      EXECUTE format('SELECT count(*) FROM public.%I WHERE $1 = ANY(%I)', r.table_name, r.column_name) INTO cnt USING p_hire_id;
    ELSIF r.table_name = 'audit_log' AND r.column_name = 'message' THEN
      SELECT count(*) INTO cnt FROM public.audit_log
       WHERE position(id_text IN message) > 0 AND message NOT LIKE '<strong>HR</strong> permanently deleted a new hire (id %';
    ELSE
      EXECUTE format('SELECT count(*) FROM public.%I WHERE position($1 IN %I::text) > 0', r.table_name, r.column_name) INTO cnt USING id_text;
    END IF;
    IF cnt > 0 THEN
      location := r.table_name || '.' || r.column_name; n := cnt; RETURN NEXT;
    END IF;
  END LOOP;

  SELECT count(*) INTO cnt FROM storage.objects
   WHERE bucket_id IN ('newhire-documents', 'void-cheques', 'clearance-files') AND name LIKE id_text || '/%';
  IF cnt > 0 THEN location := 'storage'; n := cnt; RETURN NEXT; END IF;

  SELECT count(*) INTO cnt FROM auth.users WHERE id = p_hire_id;
  IF cnt > 0 THEN location := 'auth.users'; n := cnt; RETURN NEXT; END IF;
  SELECT count(*) INTO cnt FROM auth.sessions WHERE user_id = p_hire_id;
  IF cnt > 0 THEN location := 'auth.sessions'; n := cnt; RETURN NEXT; END IF;
  SELECT count(*) INTO cnt FROM auth.identities WHERE user_id = p_hire_id;
  IF cnt > 0 THEN location := 'auth.identities'; n := cnt; RETURN NEXT; END IF;
END;
$$;

-- 5. Service role only
REVOKE ALL ON FUNCTION public.hire_leftovers(uuid) FROM PUBLIC, anon, authenticated;

-- 6.
GRANT EXECUTE ON FUNCTION public.hire_leftovers(uuid) TO service_role;

-- 7. Orphaned files: per-hire folders in the three buckets whose hire no longer exists (read only;
--    used by scripts/purge-orphan-hire-files.ts after a storage removal failed)
CREATE OR REPLACE FUNCTION public.orphan_hire_files()
RETURNS TABLE (bucket text, path text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.bucket_id::text, o.name::text
    FROM storage.objects o
   WHERE o.bucket_id IN ('newhire-documents', 'void-cheques', 'clearance-files')
     AND split_part(o.name, '/', 1) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id::text = split_part(o.name, '/', 1))
   ORDER BY 1, 2;
$$;

-- 8. Service role only
REVOKE ALL ON FUNCTION public.orphan_hire_files() FROM PUBLIC, anon, authenticated;

-- 9.
GRANT EXECUTE ON FUNCTION public.orphan_hire_files() TO service_role;

-- 10.
NOTIFY pgrst, 'reload schema';

-- ── Verify (read only) ──
-- V1. The three functions exist, run as their owner, and only the service role can call them:
--   SELECT p.proname, p.prosecdef AS security_definer,
--          has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--          has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--          has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
--     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public' AND p.proname IN ('delete_new_hire', 'hire_leftovers', 'orphan_hire_files');
--   -- 3 rows: true, false, false, true
-- V2. What could block a delete: every "who did it" foreign key to a person with no ON DELETE rule.
--     A new hire never appears in these unless they acted for someone else; delete_new_hire checks
--     them at run time and refuses (nothing is deleted) if one still points at the hire.
--   SELECT cl.relname AS table_name, a.attname AS column_name, con.confdeltype AS on_delete
--     FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
--     JOIN pg_namespace ns ON ns.oid = cl.relnamespace
--     JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
--    WHERE con.contype = 'f' AND ns.nspname = 'public'
--      AND con.confrelid IN ('public.profiles'::regclass, 'auth.users'::regclass)
--    ORDER BY con.confdeltype, 1, 2;
--   -- a = no action, r = restrict, c = cascade, n = set null
-- V3. Nothing is orphaned in storage today (expected 0 unless an earlier removal failed):
--   SELECT count(*) FROM public.orphan_hire_files();
