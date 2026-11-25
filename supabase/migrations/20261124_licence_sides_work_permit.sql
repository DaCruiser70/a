-- Phase 3 (Nov 23 demo feedback): Driver's License front and back, work permit for a SIN starting
-- with 9. Run the numbered statements one at a time in the Supabase SQL editor, in order.
--
-- What changes:
--   * newhire_documents gets a second licence type, 'drivers_license_back'. The existing
--     'drivers_license' rows are the FRONT (no data is changed: an existing single-file licence
--     counts as the front and the hire is asked for the back).
--   * sin_info.needs_work_permit: a boolean the SIN save route sets from the digits at that moment.
--     The SIN is never decrypted later for this. NULL for SINs saved before this column existed.
--   * start_vehicle_insurance: Marley's step now starts only when BOTH licence sides are approved.

-- 1. READ ONLY. Does newhire_documents restrict document_type? (The table was created in the
--    dashboard, so its checks are not in this repository.)
--    SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
--      WHERE conrelid = 'public.newhire_documents'::regclass AND contype = 'c';
--    If a check lists the document types (for example newhire_documents_document_type_check), run
--    statement 2 with that name. If no check names document types, skip statement 2.

-- 2. (Only if statement 1 found a document_type check; replace the name if it differs)
--    ALTER TABLE public.newhire_documents DROP CONSTRAINT newhire_documents_document_type_check;
--    ALTER TABLE public.newhire_documents ADD CONSTRAINT newhire_documents_document_type_check CHECK (document_type IN (
--      'td1_federal','td1_provincial','drivers_license','drivers_license_back','alternative_id','proof_of_insurance',
--      'cpic_background_check','work_permit','trade_license','safety_certification'));

-- 3. The work permit flag
ALTER TABLE public.sin_info ADD COLUMN IF NOT EXISTS needs_work_permit boolean;

-- 4. Marley's insurance step needs both sides of the licence approved
CREATE OR REPLACE FUNCTION public.start_vehicle_insurance(
  p_newhire_id uuid, p_marley_id uuid, p_task_name text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_rows integer;
BEGIN
  UPDATE public.vehicle_requests SET step = 'marley', updated_at = now()
    WHERE newhire_id = p_newhire_id AND step = 'license'
      AND EXISTS (SELECT 1 FROM public.newhire_documents d
                  WHERE d.user_id = p_newhire_id AND d.document_type = 'drivers_license' AND d.form_status = 'approved')
      AND EXISTS (SELECT 1 FROM public.newhire_documents d
                  WHERE d.user_id = p_newhire_id AND d.document_type = 'drivers_license_back' AND d.form_status = 'approved');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN RETURN false; END IF;

  UPDATE public.stakeholder_tasks SET status = 'pending', confirmed_at = NULL, hidden_from_stakeholder = false
    WHERE newhire_id = p_newhire_id AND assigned_to = p_marley_id AND task_key = 'vehicle_insurance';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    INSERT INTO public.stakeholder_tasks (newhire_id, assigned_to, task_key, task_name, status)
      VALUES (p_newhire_id, p_marley_id, 'vehicle_insurance', p_task_name, 'pending');
  END IF;
  RETURN true;
END; $$;

-- 5. Same access as before: the service role only
REVOKE EXECUTE ON FUNCTION public.start_vehicle_insurance(uuid, uuid, text) FROM PUBLIC, anon, authenticated;

-- 6.
GRANT EXECUTE ON FUNCTION public.start_vehicle_insurance(uuid, uuid, text) TO service_role;

-- 7.
NOTIFY pgrst, 'reload schema';

-- ── Verify (read only) ──
-- V1. The column exists and is a boolean:
--   SELECT data_type FROM information_schema.columns
--     WHERE table_schema = 'public' AND table_name = 'sin_info' AND column_name = 'needs_work_permit';   -- boolean
-- V2. The function needs both sides:
--   SELECT position('drivers_license_back' in pg_get_functiondef('public.start_vehicle_insurance(uuid, uuid, text)'::regprocedure)) > 0 AS needs_back;   -- true
-- V3. Only the service role can run it:
--   SELECT has_function_privilege('anon', 'public.start_vehicle_insurance(uuid, uuid, text)', 'EXECUTE') AS anon_can,
--          has_function_privilege('authenticated', 'public.start_vehicle_insurance(uuid, uuid, text)', 'EXECUTE') AS auth_can;   -- false, false
-- V4. How many SINs were saved before the flag existed (they get it on their next save):
--   SELECT count(*) FILTER (WHERE needs_work_permit IS NULL) AS not_yet_flagged, count(*) AS all_sins FROM public.sin_info;
