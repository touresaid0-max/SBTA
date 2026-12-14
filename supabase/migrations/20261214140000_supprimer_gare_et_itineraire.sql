/*
# Supprimer une gare ou un itinéraire, comme on le souhaite (14/12/2026)

## Constat
« Supprimer » une gare ou un itinéraire envoyait un DELETE brut : la base le refusait dès qu'une
ligne pointait encore vers lui, avec un message technique en anglais (ex. gare MAN : « violates
foreign key constraint users_station_id_fkey » — 2 utilisateurs, 1 chef de gare, 1 guichet,
3 départs).

## Règle (administrateur seulement, tout ou rien dans une seule transaction)
1. Départs de la gare (au départ ou à l'arrivée) / de l'itinéraire :
   - vides : supprimés (admin_delete_schedule) ;
   - avec ventes : refus « DEPARTS_AVEC_VENTES:{…} » qui donne les nombres ; avec p_force et un
     motif, ils sont supprimés en suppression forcée (archivés dans activity_logs, courriers
     détachés : admin_delete_schedule du 11/12/2026).
2. Ce qui reste et constitue un historique (courriers, tickets, bagages, dépenses, ramassages,
   SMS, rapports…) : refus clair en français, rien n'est effacé — désactiver plutôt.
3. Le reste (affectations : utilisateurs, employés, chef de gare, agents, guichets, codes,
   arrêts, tarifs…) : colonne facultative → mise à vide ; obligatoire → ligne supprimée.
4. La gare / l'itinéraire.
*/

-- Historique qu'aucune suppression de gare ou d'itinéraire n'efface
CREATE OR REPLACE FUNCTION public._admin_history_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE
AS $$
  SELECT ARRAY['reservations', 'baggage_tickets', 'parcels', 'counter_charges', 'ramassage_collections',
               'ramassage_notifications', 'kiosk_tickets', 'sms_logs', 'station_daily_reports',
               'parcel_tracking_events', 'parcel_service_expenses', 'parcel_early_withdrawals',
               'schedule_breakdowns', 'counter_shifts', 'mobile_bookings', 'convoys', 'driver_daily_logs',
               'schedules', 'activity_logs']
$$;

-- Lignes d'autres tables qui pointent vers (p_table, p_id) : historique compté, le reste détaché
CREATE OR REPLACE FUNCTION public._admin_detach_refs(p_table regclass, p_id uuid, p_detach boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r record;
  n bigint;
  v_hist jsonb := '{}'::jsonb;
  v_nullable boolean;
BEGIN
  FOR r IN
    SELECT con.conrelid::regclass AS tbl, cls.relname AS tname, a.attname AS col
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE con.contype = 'f' AND con.confrelid = p_table AND array_length(con.conkey, 1) = 1
  LOOP
    EXECUTE format('SELECT count(*) FROM %s WHERE %I = $1', r.tbl, r.col) INTO n USING p_id;
    CONTINUE WHEN n = 0;
    IF r.tname = ANY (public._admin_history_tables()) THEN
      v_hist := v_hist || jsonb_build_object(r.tname, coalesce((v_hist->>r.tname)::bigint, 0) + n);
    ELSIF p_detach THEN
      SELECT NOT attnotnull INTO v_nullable FROM pg_attribute
      WHERE attrelid = r.tbl AND attname = r.col;
      IF v_nullable THEN
        EXECUTE format('UPDATE %s SET %I = NULL WHERE %I = $1', r.tbl, r.col, r.col) USING p_id;
      ELSE
        -- Guichets d'une gare : leurs propres rattachements d'abord
        IF r.tname = 'counters' THEN
          PERFORM public._admin_detach_counters(r.tbl, r.col, p_id);
        END IF;
        EXECUTE format('DELETE FROM %s WHERE %I = $1', r.tbl, r.col) USING p_id;
      END IF;
    END IF;
  END LOOP;
  RETURN v_hist;
END;
$$;

CREATE OR REPLACE FUNCTION public._admin_detach_counters(p_tbl regclass, p_col name, p_station uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  c record;
  h jsonb;
BEGIN
  FOR c IN EXECUTE format('SELECT id FROM %s WHERE %I = $1', p_tbl, p_col) USING p_station LOOP
    h := public._admin_detach_refs('public.counters'::regclass, c.id, false);
    IF h <> '{}'::jsonb THEN
      RAISE EXCEPTION '%', public._admin_history_message(h, 'un guichet de cette gare');
    END IF;
    PERFORM public._admin_detach_refs('public.counters'::regclass, c.id, true);
  END LOOP;
END;
$$;

-- Départs (vides, ou forcés avec motif) d'une liste
CREATE OR REPLACE FUNCTION public._admin_delete_schedules(p_ids uuid[], p_force boolean, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  sid uuid;
  c jsonb;
  v_full int := 0; v_tickets int := 0; v_montant numeric := 0; v_courriers int := 0;
BEGIN
  FOREACH sid IN ARRAY coalesce(p_ids, '{}') LOOP
    c := public.schedule_delete_check(sid);
    IF (c->>'tickets')::int + (c->>'bagages')::int + (c->>'courriers')::int + (c->>'depenses')::int
       + (c->>'ramassages')::int + (c->>'departs_lies')::int + (c->>'autres')::int > 0 THEN
      v_full := v_full + 1;
      v_tickets := v_tickets + (c->>'tickets')::int;
      v_montant := v_montant + (c->>'montant_tickets')::numeric;
      v_courriers := v_courriers + (c->>'courriers')::int;
    END IF;
  END LOOP;
  IF v_full > 0 AND NOT coalesce(p_force, false) THEN
    RAISE EXCEPTION 'DEPARTS_AVEC_VENTES:%', jsonb_build_object('departs', v_full, 'tickets', v_tickets,
      'montant', v_montant, 'courriers', v_courriers, 'total_departs', cardinality(p_ids))::text;
  END IF;
  IF v_full > 0 AND length(trim(coalesce(p_reason, ''))) < 5 THEN
    RAISE EXCEPTION 'Motif obligatoire (5 caractères au moins) pour supprimer des départs avec ventes';
  END IF;
  FOREACH sid IN ARRAY coalesce(p_ids, '{}') LOOP
    PERFORM public.admin_delete_schedule(sid, coalesce(p_force, false), p_reason);
  END LOOP;
  RETURN jsonb_build_object('departs', cardinality(coalesce(p_ids, '{}')), 'avec_ventes', v_full);
END;
$$;

CREATE OR REPLACE FUNCTION public._admin_history_message(p_hist jsonb, p_what text)
RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
  SELECT format('Suppression impossible : %s a encore de l''historique (%s). Désactivez-la plutôt.', p_what,
    (SELECT string_agg(value || ' ' || CASE key
        WHEN 'reservations' THEN 'ticket(s)' WHEN 'baggage_tickets' THEN 'bagage(s)' WHEN 'parcels' THEN 'courrier(s)'
        WHEN 'counter_charges' THEN 'dépense(s)' WHEN 'ramassage_collections' THEN 'ramassage(s)'
        WHEN 'ramassage_notifications' THEN 'fiche(s) de ramassage' WHEN 'sms_logs' THEN 'SMS'
        WHEN 'station_daily_reports' THEN 'rapport(s) journalier(s)' WHEN 'parcel_tracking_events' THEN 'suivi(s) de courrier'
        WHEN 'parcel_service_expenses' THEN 'dépense(s) courrier' WHEN 'counter_shifts' THEN 'service(s) de guichet'
        WHEN 'schedule_breakdowns' THEN 'panne(s)' WHEN 'mobile_bookings' THEN 'réservation(s) mobile'
        WHEN 'schedules' THEN 'départ(s)' WHEN 'kiosk_tickets' THEN 'ticket(s) borne'
        ELSE key END, ', ')
     FROM jsonb_each_text(p_hist)))
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_station(p_station_id uuid, p_force boolean DEFAULT false, p_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_name text;
  v_sched jsonb;
  v_hist jsonb;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;
  SELECT name INTO v_name FROM stations WHERE id = p_station_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Gare introuvable'; END IF;

  v_sched := public._admin_delete_schedules(ARRAY(
    SELECT id FROM schedules WHERE p_station_id IN (departure_station_id, arrival_station_id)), p_force, p_reason);

  -- Itinéraires qui partent de / arrivent à cette gare : on ne les supprime pas pour elle
  IF EXISTS (SELECT 1 FROM routes WHERE p_station_id IN (origin_station_id, destination_station_id)) THEN
    RAISE EXCEPTION 'Suppression impossible : des itinéraires partent de cette gare ou y arrivent (%). Supprimez ou modifiez d''abord ces itinéraires.',
      (SELECT string_agg(name, ', ') FROM routes WHERE p_station_id IN (origin_station_id, destination_station_id));
  END IF;

  v_hist := public._admin_detach_refs('public.stations'::regclass, p_station_id, false);
  IF v_hist <> '{}'::jsonb THEN
    RAISE EXCEPTION '%', public._admin_history_message(v_hist, format('la gare « %s »', v_name));
  END IF;
  PERFORM public._admin_detach_refs('public.stations'::regclass, p_station_id, true);

  BEGIN
    DELETE FROM stations WHERE id = p_station_id;
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE EXCEPTION 'Suppression impossible : la gare « % » est encore utilisée (%). Désactivez-la plutôt.', v_name, SQLERRM;
  END;

  INSERT INTO activity_logs (user_id, target_id, target_type, action, description, new_values)
  VALUES (auth.uid(), p_station_id, 'station', 'station_deleted', format('Gare « %s » supprimée', v_name),
          jsonb_build_object('departs', v_sched, 'motif', p_reason));
  RETURN jsonb_build_object('gare', v_name, 'departs', v_sched);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_route(p_route_id uuid, p_force boolean DEFAULT false, p_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_name text;
  v_sched jsonb;
  v_hist jsonb;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;
  SELECT name INTO v_name FROM routes WHERE id = p_route_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Itinéraire introuvable'; END IF;

  v_sched := public._admin_delete_schedules(ARRAY(SELECT id FROM schedules WHERE route_id = p_route_id), p_force, p_reason);

  v_hist := public._admin_detach_refs('public.routes'::regclass, p_route_id, false);
  IF v_hist <> '{}'::jsonb THEN
    RAISE EXCEPTION '%', public._admin_history_message(v_hist, format('l''itinéraire « %s »', v_name));
  END IF;
  PERFORM public._admin_detach_refs('public.routes'::regclass, p_route_id, true);

  BEGIN
    DELETE FROM routes WHERE id = p_route_id;
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE EXCEPTION 'Suppression impossible : l''itinéraire « % » est encore utilisé (%). Désactivez-le plutôt.', v_name, SQLERRM;
  END;

  INSERT INTO activity_logs (user_id, target_id, target_type, action, description, new_values)
  VALUES (auth.uid(), p_route_id, 'route', 'route_deleted', format('Itinéraire « %s » supprimé', v_name),
          jsonb_build_object('departs', v_sched, 'motif', p_reason));
  RETURN jsonb_build_object('itineraire', v_name, 'departs', v_sched);
END;
$$;

REVOKE ALL ON FUNCTION public._admin_detach_refs(regclass, uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._admin_detach_counters(regclass, name, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._admin_delete_schedules(uuid[], boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_delete_station(uuid, boolean, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_delete_route(uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_station(uuid, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_route(uuid, boolean, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
