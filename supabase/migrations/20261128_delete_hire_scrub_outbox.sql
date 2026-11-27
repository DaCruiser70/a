-- Phase 6 follow-up: delete_new_hire() also takes the deleted hire's id out of OTHER people's stored
-- emails (notification_outbox.payload), so hire_leftovers() comes back empty after a normal delete.
-- Run the numbered statements one at a time in the Supabase SQL editor, in order. Safe to re-run.
--
-- Only change from 20261127_delete_new_hire.sql statement 1: a new step after the dedupe ledger, in
-- the same transaction. For every outbox row that is not the hire's own (those are deleted above),
-- whatever its status (queued, sending, sent, failed, dead):
--   * a list entry that is or holds the id (an id in a list, a {hireId: …} item, a "mp:<id>:1" ref)
--     is taken out of the list;
--   * a single value outside a list that holds the id is removed (its key is dropped).
-- Nothing else in the row changes: not the recipients (the "to" list is never scrubbed, by an explicit
-- rule; if the id were ever there, hire_leftovers() would report it), the template, the status or the
-- dates (updated_at too, so retention is unchanged), so nobody gets a different email. An unsent reminder left with nothing to say is skipped when it is
-- sent, exactly as before (lib/reminders-render.ts returns null when nothing is left).
-- The count of rows changed goes into the one audit entry as outbox_payloads_scrubbed.

-- 1. The delete (replaces the Phase 6 version; same name, arguments, security and search_path)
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
  t          record;
  v_scrubbed uuid[] := '{}';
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

    -- Other people's stored emails (daily reminders and HR's digest, sent or not) that mention the
    -- hire: the id is taken out of each payload. Every string that holds the id is found by walking
    -- the payload; the thing removed is the nearest enclosing list entry (an id in a list, a
    -- {hireId: …} item, a "mp:<id>:1" ref), or the key itself when no list encloses it. Removals run
    -- deepest first and, within one list, highest position first, so positions stay valid.
    -- Recipients ("to"), template, status and dates are not touched: nobody gets a different email.
    FOR t IN
      WITH RECURSIVE walk(row_id, path, elem, val) AS (
        SELECT o.id, ARRAY[]::text[], NULL::text[], o.payload
          FROM public.notification_outbox o
         WHERE o.newhire_id IS DISTINCT FROM p_hire_id
           AND position(id_text IN o.payload::text) > 0
        UNION ALL
        SELECT w.row_id, w.path || ch.k,
               CASE WHEN ch.in_list THEN w.path || ch.k ELSE w.elem END,
               ch.v
          FROM walk w
          CROSS JOIN LATERAL (
            SELECT e.key AS k, e.value AS v, false AS in_list
              FROM jsonb_each(CASE WHEN jsonb_typeof(w.val) = 'object' THEN w.val ELSE '{}'::jsonb END) e
            UNION ALL
            SELECT (a.ord - 1)::text, a.value, true
              FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::jsonb END)
                   WITH ORDINALITY AS a(value, ord)
          ) ch
         WHERE jsonb_typeof(w.val) IN ('object', 'array')
      )
      SELECT s.row_id, s.target
        FROM (SELECT DISTINCT walk.row_id, coalesce(walk.elem, walk.path) AS target
                FROM walk
               WHERE jsonb_typeof(walk.val) = 'string'
                 AND position(id_text IN (walk.val #>> '{}')) > 0) s
       WHERE cardinality(s.target) > 0 AND s.target[1] IS DISTINCT FROM 'to'   -- recipients are never changed
       ORDER BY cardinality(s.target) DESC,
                CASE WHEN s.target[cardinality(s.target)] ~ '^[0-9]+$' THEN s.target[cardinality(s.target)]::int END DESC NULLS LAST
    LOOP
      UPDATE public.notification_outbox SET payload = payload #- t.target WHERE id = t.row_id;
      IF NOT (t.row_id = ANY(v_scrubbed)) THEN v_scrubbed := v_scrubbed || t.row_id; END IF;
    END LOOP;
    c := c || jsonb_build_object('outbox_payloads_scrubbed', cardinality(v_scrubbed));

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

-- 4.
NOTIFY pgrst, 'reload schema';

-- 5. OPTIONAL, one-off: the test hire deleted before this fix (ad55ab47-…) still appears in one
--    other person's stored email. This runs the same scrub as statement 1 for that one id only, and
--    does nothing if a profile with that id exists. It writes no audit entry and changes no recipient.
DO $$
DECLARE
  v_id    uuid := 'ad55ab47-f3ac-43d9-bdaf-31c6d2a6039f';
  id_text text := v_id::text;
  t       record;
BEGIN
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = v_id) THEN
    RAISE NOTICE 'a profile with this id exists: nothing changed';
    RETURN;
  END IF;
  FOR t IN
    WITH RECURSIVE walk(row_id, path, elem, val) AS (
      SELECT o.id, ARRAY[]::text[], NULL::text[], o.payload
        FROM public.notification_outbox o
       WHERE position(id_text IN o.payload::text) > 0
      UNION ALL
      SELECT w.row_id, w.path || ch.k,
             CASE WHEN ch.in_list THEN w.path || ch.k ELSE w.elem END,
             ch.v
        FROM walk w
        CROSS JOIN LATERAL (
          SELECT e.key AS k, e.value AS v, false AS in_list
            FROM jsonb_each(CASE WHEN jsonb_typeof(w.val) = 'object' THEN w.val ELSE '{}'::jsonb END) e
          UNION ALL
          SELECT (a.ord - 1)::text, a.value, true
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::jsonb END)
                 WITH ORDINALITY AS a(value, ord)
        ) ch
       WHERE jsonb_typeof(w.val) IN ('object', 'array')
    )
    SELECT s.row_id, s.target
      FROM (SELECT DISTINCT walk.row_id, coalesce(walk.elem, walk.path) AS target
              FROM walk
             WHERE jsonb_typeof(walk.val) = 'string'
               AND position(id_text IN (walk.val #>> '{}')) > 0) s
     WHERE cardinality(s.target) > 0 AND s.target[1] IS DISTINCT FROM 'to'   -- recipients are never changed
     ORDER BY cardinality(s.target) DESC,
              CASE WHEN s.target[cardinality(s.target)] ~ '^[0-9]+$' THEN s.target[cardinality(s.target)]::int END DESC NULLS LAST
  LOOP
    UPDATE public.notification_outbox SET payload = payload #- t.target WHERE id = t.row_id;
  END LOOP;
END $$;

-- ── Verify (read only) ──
-- V1. Still SECURITY DEFINER with the fixed search_path, and only the service role can call it:
--   SELECT p.proname, p.prosecdef AS security_definer, p.proconfig,
--          has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--          has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--          has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
--     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public' AND p.proname = 'delete_new_hire';
--   -- 1 row: true, {"search_path=public, pg_temp"}, false, false, true
-- V2. The new step is in place:
--   SELECT position('outbox_payloads_scrubbed' IN pg_get_functiondef('public.delete_new_hire(uuid, uuid, text)'::regprocedure)) > 0 AS has_scrub;
--   -- true
-- V3. The earlier test hire: before statement 5, one row (notification_outbox.payload); after it,
--     no rows:
--   SELECT * FROM public.hire_leftovers('ad55ab47-f3ac-43d9-bdaf-31c6d2a6039f');
