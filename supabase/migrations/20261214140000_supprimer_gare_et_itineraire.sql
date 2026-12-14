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
   SMS, rapports, services de guichet…) : sans p_force, refus « A_CONFIRMER:{…} » qui donne tout
   ce qui serait effacé ; avec p_force et un motif (la direction teste d'abord sur la base de test,
   14/12/2026), chaque ligne est copiée dans activity_logs puis effacée, avec ce qui en dépend.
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

-- Résumé des départs d'une liste : combien ont des ventes, tickets, montant, courriers
CREATE OR REPLACE FUNCTION public._admin_schedules_summary(p_ids uuid[])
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
  RETURN jsonb_build_object('departs', v_full, 'tickets', v_tickets, 'montant', v_montant,
    'courriers', v_courriers, 'total_departs', cardinality(coalesce(p_ids, '{}')));
END;
$$;

-- Efface les lignes de p_tbl qui répondent à p_where, après avoir détaché / effacé ce qui pointe
-- vers elles ; chaque table effacée est d'abord copiée dans activity_logs (suppression forcée)
CREATE OR REPLACE FUNCTION public._admin_purge(p_tbl regclass, p_where text, p_reason text, p_depth int DEFAULT 0)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r record;
  v_sub text;
BEGIN
  IF p_depth > 5 THEN
    RAISE EXCEPTION 'Suppression trop profonde (%)', p_tbl;
  END IF;
  FOR r IN
    SELECT con.conrelid::regclass AS tbl, a.attname AS col, NOT a.attnotnull AS nullable
    FROM pg_constraint con
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = con.confkey[1]
    WHERE con.contype = 'f' AND con.confrelid = p_tbl AND array_length(con.conkey, 1) = 1 AND ra.attname = 'id'
  LOOP
    v_sub := format('%I IN (SELECT id FROM %s WHERE %s)', r.col, p_tbl, p_where);
    IF r.nullable THEN
      EXECUTE format('UPDATE %s SET %I = NULL WHERE %s', r.tbl, r.col, v_sub);
    ELSIF r.tbl <> p_tbl THEN
      PERFORM public._admin_purge(r.tbl, v_sub, p_reason, p_depth + 1);
    END IF;
  END LOOP;
  EXECUTE format(
    'INSERT INTO activity_logs (user_id, target_type, action, description, old_values)
     SELECT auth.uid(), %L, %L, %L, jsonb_build_object(%L, count(*), %L, jsonb_agg(to_jsonb(x)))
     FROM %s x WHERE %s HAVING count(*) > 0',
    p_tbl::text, 'history_deleted', format('Suppression forcée (%s) : %s', p_tbl, coalesce(p_reason, '')),
    'lignes', 'contenu', p_tbl, p_where);
  EXECUTE format('DELETE FROM %s WHERE %s', p_tbl, p_where);
END;
$$;

-- Suppression forcée : l'historique qui pointe vers (p_table, p_id), effacé après copie
CREATE OR REPLACE FUNCTION public._admin_purge_history(p_table regclass, p_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT con.conrelid::regclass AS tbl, cls.relname AS tname, a.attname AS col
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE con.contype = 'f' AND con.confrelid = p_table AND array_length(con.conkey, 1) = 1
      AND cls.relname = ANY (public._admin_history_tables()) AND cls.relname <> 'activity_logs'
  LOOP
    PERFORM public._admin_purge(r.tbl, format('%I = %L', r.col, p_id), p_reason, 0);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_station(p_station_id uuid, p_force boolean DEFAULT false, p_reason text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_name text;
  v_ids uuid[];
  v_sum jsonb;
  v_sched jsonb;
  v_hist jsonb;
  c record;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;
  SELECT name INTO v_name FROM stations WHERE id = p_station_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Gare introuvable'; END IF;

  -- Itinéraires qui partent de / arrivent à cette gare : on ne les supprime pas pour elle
  IF EXISTS (SELECT 1 FROM routes WHERE p_station_id IN (origin_station_id, destination_station_id)) THEN
    RAISE EXCEPTION 'Suppression impossible : des itinéraires partent de cette gare ou y arrivent (%). Supprimez ou modifiez d''abord ces itinéraires.',
      (SELECT string_agg(name, ', ') FROM routes WHERE p_station_id IN (origin_station_id, destination_station_id));
  END IF;

  v_ids := ARRAY(SELECT id FROM schedules WHERE p_station_id IN (departure_station_id, arrival_station_id));
  v_sum := public._admin_schedules_summary(v_ids);
  v_hist := public._admin_detach_refs('public.stations'::regclass, p_station_id, false) - 'schedules';
  -- Tout ce qui serait effacé est montré avant (départs avec ventes, historique)
  IF ((v_sum->>'departs')::int > 0 OR v_hist <> '{}'::jsonb) THEN
    IF NOT coalesce(p_force, false) THEN
      RAISE EXCEPTION 'A_CONFIRMER:%', jsonb_build_object('departs', v_sum, 'historique', v_hist,
        'message', CASE WHEN v_hist <> '{}'::jsonb THEN public._admin_history_message(v_hist, format('la gare « %s »', v_name)) END)::text;
    END IF;
    IF length(trim(coalesce(p_reason, ''))) < 5 THEN
      RAISE EXCEPTION 'Motif obligatoire (5 caractères au moins) pour une suppression forcée';
    END IF;
  END IF;

  v_sched := public._admin_delete_schedules(v_ids, p_force, p_reason);
  IF coalesce(p_force, false) THEN
    PERFORM public._admin_purge_history('public.stations'::regclass, p_station_id, p_reason);
    FOR c IN SELECT id FROM counters WHERE station_id = p_station_id LOOP
      PERFORM public._admin_purge_history('public.counters'::regclass, c.id, p_reason);
    END LOOP;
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
          jsonb_build_object('departs', v_sched, 'historique_efface', v_sum, 'motif', p_reason));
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
  v_ids uuid[];
  v_sum jsonb;
  v_sched jsonb;
  v_hist jsonb;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;
  SELECT name INTO v_name FROM routes WHERE id = p_route_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Itinéraire introuvable'; END IF;

  v_ids := ARRAY(SELECT id FROM schedules WHERE route_id = p_route_id);
  v_sum := public._admin_schedules_summary(v_ids);
  v_hist := public._admin_detach_refs('public.routes'::regclass, p_route_id, false) - 'schedules';
  IF ((v_sum->>'departs')::int > 0 OR v_hist <> '{}'::jsonb) THEN
    IF NOT coalesce(p_force, false) THEN
      RAISE EXCEPTION 'A_CONFIRMER:%', jsonb_build_object('departs', v_sum, 'historique', v_hist,
        'message', CASE WHEN v_hist <> '{}'::jsonb THEN public._admin_history_message(v_hist, format('l''itinéraire « %s »', v_name)) END)::text;
    END IF;
    IF length(trim(coalesce(p_reason, ''))) < 5 THEN
      RAISE EXCEPTION 'Motif obligatoire (5 caractères au moins) pour une suppression forcée';
    END IF;
  END IF;

  v_sched := public._admin_delete_schedules(v_ids, p_force, p_reason);
  IF coalesce(p_force, false) THEN
    PERFORM public._admin_purge_history('public.routes'::regclass, p_route_id, p_reason);
  END IF;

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
          jsonb_build_object('departs', v_sched, 'historique_efface', v_sum, 'motif', p_reason));
  RETURN jsonb_build_object('itineraire', v_name, 'departs', v_sched);
END;
$$;

REVOKE ALL ON FUNCTION public._admin_detach_refs(regclass, uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._admin_detach_counters(regclass, name, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._admin_delete_schedules(uuid[], boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._admin_schedules_summary(uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._admin_purge(regclass, text, text, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._admin_purge_history(regclass, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_delete_station(uuid, boolean, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_delete_route(uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_station(uuid, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_route(uuid, boolean, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
