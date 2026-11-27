-- Phase 5 (Nov 23 demo feedback): Day One moves from the manager's plan to HR.
-- Run the numbered statements one at a time in the Supabase SQL editor, in order.
--
-- What changes:
--   * day_one_plans: one row per hire, written by HR only (the same two questions the manager form
--     had: "Who will meet them and show them around?" and "Any gear they need on day one?"). The
--     manager reads it. version goes up by one on every real change (it is the email dedupe version).
--   * day_one_notes: the manager's own notes, appended (never edited, never overwriting HR's text).
--   * save_day_one(): HR's submit as ONE statement (insert or change + version bump), so a double
--     click or two HR users at once can never send two emails for one change.
--   * The old manager_plans.day_one_contact / first_day_gear columns are NOT dropped or changed: the
--     app stops reading and writing them. Statement 8 copies what managers already entered.

-- 1. HR's Day One plan
CREATE TABLE IF NOT EXISTS public.day_one_plans (
  hire_id          uuid        PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  day_one_contact  text        CHECK (char_length(day_one_contact) <= 2000),
  first_day_gear   text        CHECK (char_length(first_day_gear) <= 2000),
  version          integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- 'hr': submitted by HR. 'manager_plan': carried over from the manager's plan by statement 8 (HR
  -- has not submitted it yet)
  source           text        NOT NULL DEFAULT 'hr' CHECK (source IN ('hr', 'manager_plan')),
  submitted_by     uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  submitted_at     timestamptz,
  updated_by       uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- 2. Lock it down (service role only, no policies) and index the foreign keys (hire_id is the key)
ALTER TABLE public.day_one_plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.day_one_plans FROM anon, authenticated;
GRANT ALL ON public.day_one_plans TO service_role;
CREATE INDEX IF NOT EXISTS idx_day_one_plans_submitted_by ON public.day_one_plans(submitted_by);
CREATE INDEX IF NOT EXISTS idx_day_one_plans_updated_by   ON public.day_one_plans(updated_by);

-- 3. The manager's notes (500 characters each, appended only)
CREATE TABLE IF NOT EXISTS public.day_one_notes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  hire_id     uuid        NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  author_id   uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  note        text        NOT NULL CHECK (char_length(note) BETWEEN 1 AND 500),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- 4. Lock it down and index (hire_id + created_at is the read pattern; author_id is a foreign key)
ALTER TABLE public.day_one_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.day_one_notes FROM anon, authenticated;
GRANT ALL ON public.day_one_notes TO service_role;
CREATE INDEX IF NOT EXISTS idx_day_one_notes_hire_created ON public.day_one_notes(hire_id, created_at);
CREATE INDEX IF NOT EXISTS idx_day_one_notes_author       ON public.day_one_notes(author_id);

-- 5. HR's submit, atomic. 'created' (HR's first submit, including the first submit of carried-over
--    text), 'updated' (a real change after that) or 'unchanged' (the same text again: no version bump,
--    so no second email).
CREATE OR REPLACE FUNCTION public.save_day_one(p_hire_id uuid, p_contact text, p_gear text, p_actor_id uuid)
RETURNS TABLE (outcome text, new_version integer)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v     integer;
  is_first boolean;
BEGIN
  INSERT INTO public.day_one_plans AS d
    (hire_id, day_one_contact, first_day_gear, version, source, submitted_by, submitted_at, updated_by, updated_at)
  VALUES (p_hire_id, p_contact, p_gear, 1, 'hr', p_actor_id, now(), p_actor_id, now())
  ON CONFLICT (hire_id) DO UPDATE
    SET day_one_contact = EXCLUDED.day_one_contact,
        first_day_gear  = EXCLUDED.first_day_gear,
        version         = d.version + 1,
        source          = 'hr',
        submitted_by    = COALESCE(d.submitted_by, EXCLUDED.submitted_by),
        submitted_at    = COALESCE(d.submitted_at, EXCLUDED.submitted_at),
        updated_by      = EXCLUDED.updated_by,
        updated_at      = now()
    WHERE d.source <> 'hr'
       OR d.day_one_contact IS DISTINCT FROM EXCLUDED.day_one_contact
       OR d.first_day_gear  IS DISTINCT FROM EXCLUDED.first_day_gear
  -- now() is the same within one statement: submitted_at = updated_at only on HR's first submit
  RETURNING d.version, (d.submitted_at = d.updated_at) INTO v, is_first;

  IF v IS NULL THEN
    RETURN QUERY SELECT 'unchanged'::text, p.version FROM public.day_one_plans p WHERE p.hire_id = p_hire_id;
  ELSIF is_first THEN
    RETURN QUERY SELECT 'created'::text, v;
  ELSE
    RETURN QUERY SELECT 'updated'::text, v;
  END IF;
END;
$$;

-- 6. The function: service role only
REVOKE ALL ON FUNCTION public.save_day_one(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_day_one(uuid, text, text, uuid) TO service_role;

-- 7.
NOTIFY pgrst, 'reload schema';

-- ── Existing Day One answers entered by managers ──
-- D1. DRY RUN (read only): what statement 8 would copy. Run this first and keep the numbers.
--   SELECT count(*)                                             AS plans_with_day_one,
--          count(*) FILTER (WHERE mp.status = 'submitted')      AS in_submitted_plans,
--          count(*) FILTER (WHERE mp.status <> 'submitted')     AS in_unsubmitted_plans,
--          count(*) FILTER (WHERE NULLIF(btrim(mp.day_one_contact), '') IS NOT NULL) AS with_contact,
--          count(*) FILTER (WHERE NULLIF(btrim(mp.first_day_gear), '')  IS NOT NULL) AS with_gear,
--          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.day_one_plans d WHERE d.hire_id = mp.newhire_id)) AS already_in_day_one
--     FROM public.manager_plans mp
--    WHERE NULLIF(btrim(mp.day_one_contact), '') IS NOT NULL
--       OR NULLIF(btrim(mp.first_day_gear), '')  IS NOT NULL;
--   -- statement 8 copies (plans_with_day_one - already_in_day_one) rows

-- 8. Copy them (safe to re-run: a hire that already has a Day One row is skipped, so nothing HR
--    wrote is ever overwritten). The manager_plans columns are left exactly as they are. No email is
--    sent. The copied text shows to the manager as carried over from their plan, and to HR as a
--    prefilled Day One that HR can submit or change.
INSERT INTO public.day_one_plans (hire_id, day_one_contact, first_day_gear, version, source, submitted_at, updated_at)
SELECT mp.newhire_id,
       NULLIF(btrim(mp.day_one_contact), ''),
       NULLIF(btrim(mp.first_day_gear), ''),
       1, 'manager_plan', NULL, mp.updated_at
  FROM public.manager_plans mp
 WHERE NULLIF(btrim(mp.day_one_contact), '') IS NOT NULL
    OR NULLIF(btrim(mp.first_day_gear), '')  IS NOT NULL
ON CONFLICT (hire_id) DO NOTHING;

-- ── Verify (read only) ──
-- V1. Both tables exist with RLS on and no policies:
--   SELECT c.relname, c.relrowsecurity, (SELECT count(*) FROM pg_policies p WHERE p.tablename = c.relname) AS policies
--     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--    WHERE n.nspname = 'public' AND c.relname IN ('day_one_plans', 'day_one_notes');      -- 2 rows: true, 0
-- V2. anon / authenticated have no grants on them or on the function:
--   SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
--    WHERE table_schema = 'public' AND table_name IN ('day_one_plans', 'day_one_notes')
--      AND grantee IN ('anon', 'authenticated');                                          -- 0 rows
--   SELECT has_function_privilege('anon', 'public.save_day_one(uuid, text, text, uuid)', 'EXECUTE') AS anon_exec,
--          has_function_privilege('authenticated', 'public.save_day_one(uuid, text, text, uuid)', 'EXECUTE') AS auth_exec;   -- false, false
-- V3. Indexes:
--   SELECT indexname FROM pg_indexes WHERE tablename IN ('day_one_plans', 'day_one_notes') ORDER BY 1;
--   -- day_one_notes_pkey, day_one_plans_pkey, idx_day_one_notes_author, idx_day_one_notes_hire_created,
--   -- idx_day_one_plans_submitted_by, idx_day_one_plans_updated_by
-- V4. After statement 8: every manager Day One answer has a Day One row, and the copies match:
--   SELECT count(*) AS not_copied FROM public.manager_plans mp
--    WHERE (NULLIF(btrim(mp.day_one_contact), '') IS NOT NULL OR NULLIF(btrim(mp.first_day_gear), '') IS NOT NULL)
--      AND NOT EXISTS (SELECT 1 FROM public.day_one_plans d WHERE d.hire_id = mp.newhire_id);   -- 0
--   SELECT count(*) AS differs FROM public.manager_plans mp JOIN public.day_one_plans d ON d.hire_id = mp.newhire_id
--    WHERE d.source = 'manager_plan'
--      AND (d.day_one_contact IS DISTINCT FROM NULLIF(btrim(mp.day_one_contact), '')
--        OR d.first_day_gear  IS DISTINCT FROM NULLIF(btrim(mp.first_day_gear), ''));          -- 0
-- V5. No email was queued by the copy:
--   SELECT count(*) FROM public.notification_outbox WHERE template IN ('day_one_shared', 'day_one_updated');   -- 0 until HR submits
