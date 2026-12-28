-- Archivage : corrections après l'audit du 28/12/2026.
--   1. Courriers : seulement ceux qui sont retirés, l'âge compté depuis le retrait, avec leur
--      suivi, leurs SMS, leurs réimpressions et leur retrait anticipé dans la copie archivée.
--      Avant : tous les courriers de plus d'un mois, même non retirés, et leur suivi perdu.
--   2. « Suivi colis » et « Audit ventes » cherchaient une colonne created_at qui n'existe pas :
--      en erreur toutes les nuits. Le suivi part désormais avec son courrier (règle « Conservé »).
--   3. Le numéro d'un courrier archivé n'est pas redonné à un nouveau courrier.
-- La règle des courriers reste coupée (is_active non modifié). Aucune donnée n'est déplacée ici.

-- 1. Une règle peut se limiter à certaines valeurs d'une colonne (statut)
ALTER TABLE public.archive_policies
  ADD COLUMN IF NOT EXISTS filter_column text,
  ADD COLUMN IF NOT EXISTS filter_values text[];

UPDATE public.archive_policies
SET filter_column = 'status', filter_values = ARRAY['livre'], date_column = 'delivered_at', updated_at = now()
WHERE source_table = 'parcels';

-- 2. Étapes en erreur
UPDATE public.archive_policies
SET date_column = 'event_at', action = 'keep', updated_at = now()
WHERE source_table = 'parcel_tracking_events';

UPDATE public.archive_policies
SET date_column = 'server_timestamp', updated_at = now()
WHERE source_table = 'ticket_sale_audit_log';

CREATE OR REPLACE FUNCTION public.run_archive(p_run_type text DEFAULT 'manual'::text, p_triggered_by uuid DEFAULT NULL::uuid, p_only_table text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_run_id uuid;
  v_uid uuid := auth.uid();
  pol RECORD;
  v_ref text; v_client text; v_phone text; v_amount text; v_date text;
  v_company text; v_station text; v_bus text; v_driver text;
  v_where text; v_data text;
  v_arch integer; v_del integer;
  v_total_arch integer := 0; v_total_purge integer := 0;
  v_details jsonb := '[]'::jsonb;
BEGIN
  -- Access control
  IF p_run_type = 'manual' THEN
    IF NOT archive_is_admin() THEN
      RAISE EXCEPTION 'Accès réservé aux administrateurs';
    END IF;
  ELSE
    -- automatic runs only allowed outside of an end-user session (e.g. cron)
    IF v_uid IS NOT NULL THEN
      RAISE EXCEPTION 'Exécution automatique non autorisée dans ce contexte';
    END IF;
  END IF;

  INSERT INTO archive_runs (run_type, status, triggered_by)
  VALUES (p_run_type, 'running', COALESCE(p_triggered_by, v_uid))
  RETURNING id INTO v_run_id;

  FOR pol IN
    SELECT * FROM archive_policies
    WHERE is_active AND action <> 'keep'
      AND (p_only_table IS NULL OR source_table = p_only_table)
    ORDER BY sort_order, source_table
  LOOP
    v_arch := 0; v_del := 0;
    BEGIN
      v_date := 't.' || quote_ident(pol.date_column);

      -- Lines concerned: old enough, and having one of the values of the rule when it has some
      v_where := format('%s < (now() - (%L || '' months'')::interval)', v_date, pol.retention_months);
      IF pol.filter_column IS NOT NULL THEN
        v_where := v_where || format(' AND t.%I::text = ANY (%L::text[])', pol.filter_column, COALESCE(pol.filter_values, '{}'));
      END IF;

      IF pol.action = 'purge' THEN
        EXECUTE format('DELETE FROM %I t WHERE %s', pol.source_table, v_where);
        GET DIAGNOSTICS v_del = ROW_COUNT;
        v_total_purge := v_total_purge + v_del;

      ELSE -- archive
        v_ref     := CASE WHEN pol.reference_column   IS NOT NULL THEN 't.'||quote_ident(pol.reference_column)||'::text'   ELSE 'NULL::text' END;
        v_client  := CASE WHEN pol.client_name_column IS NOT NULL THEN 't.'||quote_ident(pol.client_name_column)||'::text' ELSE 'NULL::text' END;
        v_phone   := CASE WHEN pol.phone_column       IS NOT NULL THEN 't.'||quote_ident(pol.phone_column)||'::text'       ELSE 'NULL::text' END;
        v_amount  := CASE WHEN pol.amount_column      IS NOT NULL THEN 't.'||quote_ident(pol.amount_column)||'::numeric'   ELSE 'NULL::numeric' END;
        v_company := CASE WHEN pol.company_column     IS NOT NULL THEN 't.'||quote_ident(pol.company_column)||'::uuid'     ELSE 'NULL::uuid' END;
        v_station := CASE WHEN pol.station_column     IS NOT NULL THEN 't.'||quote_ident(pol.station_column)||'::uuid'     ELSE 'NULL::uuid' END;
        v_bus     := CASE WHEN pol.bus_column         IS NOT NULL THEN 't.'||quote_ident(pol.bus_column)||'::uuid'         ELSE 'NULL::uuid' END;
        v_driver  := CASE WHEN pol.driver_column      IS NOT NULL THEN 't.'||quote_ident(pol.driver_column)||'::uuid'      ELSE 'NULL::uuid' END;

        -- A parcel leaves with what is deleted along with it (ON DELETE CASCADE)
        v_data := 'to_jsonb(t.*)';
        IF pol.source_table = 'parcels' THEN
          v_data := v_data || $q$ || jsonb_build_object(
            'suivi',            (SELECT coalesce(jsonb_agg(to_jsonb(e.*) ORDER BY e.event_at), '[]') FROM parcel_tracking_events e WHERE e.parcel_id = t.id),
            'sms',              (SELECT coalesce(jsonb_agg(to_jsonb(s.*) ORDER BY s.created_at), '[]') FROM sms_logs s WHERE s.parcel_id = t.id),
            'reimpressions',    (SELECT coalesce(jsonb_agg(to_jsonb(r.*) ORDER BY r.authorized_at), '[]') FROM parcel_reprint_authorizations r WHERE r.parcel_id = t.id),
            'retrait_anticipe', (SELECT coalesce(jsonb_agg(to_jsonb(w.*) ORDER BY w.withdrawn_at), '[]') FROM parcel_early_withdrawals w WHERE w.matched_parcel_id = t.id))$q$;
        END IF;

        -- The parts are joined, not passed through format(): they may hold a percent sign
        EXECUTE 'INSERT INTO archived_records
            (source_table, source_id, reference, client_name, client_phone, amount,
             record_date, company_id, station_id, bus_id, driver_id, data, archive_run_id)
          SELECT ' || quote_literal(pol.source_table) || ', t.id, ' || v_ref || ', ' || v_client || ', ' || v_phone || ', ' || v_amount
          || ', ' || v_date || '::timestamptz, ' || v_company || ', ' || v_station || ', ' || v_bus || ', ' || v_driver
          || ', ' || v_data || ', ' || quote_literal(v_run_id) || '::uuid'
          || ' FROM ' || quote_ident(pol.source_table) || ' t WHERE ' || v_where
          || ' ON CONFLICT (source_table, source_id) DO NOTHING';
        GET DIAGNOSTICS v_arch = ROW_COUNT;

        -- Already in the copy; left without its parcel, it would wait for one again
        IF pol.source_table = 'parcels' THEN
          DELETE FROM parcel_early_withdrawals w
          WHERE w.matched_parcel_id IN (
            SELECT source_id FROM archived_records
            WHERE source_table = 'parcels' AND archive_run_id = v_run_id);
        END IF;

        EXECUTE format(
          'DELETE FROM %I t WHERE t.id IN (
             SELECT source_id FROM archived_records
             WHERE source_table = %L AND archive_run_id = %L)',
          pol.source_table, pol.source_table, v_run_id
        );
        GET DIAGNOSTICS v_del = ROW_COUNT;
        v_total_arch := v_total_arch + v_del;
      END IF;

      v_details := v_details || jsonb_build_object(
        'source_table', pol.source_table,
        'label', pol.label,
        'action', pol.action,
        'archived', v_arch,
        'deleted', v_del,
        'status', 'ok'
      );

    EXCEPTION WHEN OTHERS THEN
      v_details := v_details || jsonb_build_object(
        'source_table', pol.source_table,
        'label', pol.label,
        'action', pol.action,
        'archived', 0,
        'deleted', 0,
        'status', 'error',
        'error', SQLERRM
      );
    END;
  END LOOP;

  UPDATE archive_runs
  SET status = 'completed', finished_at = now(),
      total_archived = v_total_arch, total_purged = v_total_purge,
      details = v_details
  WHERE id = v_run_id;

  UPDATE archive_settings SET last_run_at = now(), updated_at = now() WHERE id = 1;

  RETURN v_run_id;
END;
$function$;

-- 3. Dernier numéro d'un poste : les courriers archivés comptent aussi, sinon un appareil neuf
--    redonnerait leurs codes.
CREATE OR REPLACE FUNCTION public.parcel_post_last_sequence(p_agency_code text, p_post_number integer)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT coalesce(max(substr(c.code, length(p_agency_code) + 2)::integer), 0)
  FROM (
    SELECT p.parcel_code::text AS code FROM public.parcels p
    UNION ALL
    SELECT a.reference FROM public.archived_records a WHERE a.source_table = 'parcels'
  ) c
  WHERE c.code ~ ('^' || p_agency_code || p_post_number::text || '[0-9]{4,9}$')
    AND length(c.code) BETWEEN length(p_agency_code) + 5 AND length(p_agency_code) + 10;
$function$;
