/*
# Suppression d'un départ même s'il contient des ventes (11/12/2026, demandé par la direction)

## Règle
- Départ vide : suppression après avoir tapé le nom de l'itinéraire (inchangé).
- Départ avec ventes : suppression FORCÉE, administrateur seulement, motif obligatoire.
  1. Copie complète dans activity_logs (action 'schedule_deleted_with_sales') AVANT d'effacer :
     le départ, son contenu compté, le motif, et toutes les lignes qui pointent vers lui
     (tickets, bagages, dépenses, courriers, n° de départ, convoi…), table par table.
  2. Courriers : NON supprimés, seulement détachés du départ (schedule_id = NULL), statut inchangé.
  3. Départs récurrents rattachés (parent_schedule_id) : détachés, pas supprimés.
  4. Bagages et tickets du départ : supprimés.
  5. Toute autre ligne qui pointe vers le départ sans règle de suppression automatique :
     colonne facultative → mise à vide ; colonne obligatoire → ligne supprimée
     (dépenses du guichet, n° de départ, convoi…).
  6. Le départ.
  Tout se fait en une seule transaction : en cas d'erreur, rien n'est effacé.

## Signature
admin_delete_schedule(p_schedule_id uuid, p_force boolean DEFAULT false, p_reason text DEFAULT NULL)
remplace admin_delete_schedule(uuid) ; un appel avec le seul p_schedule_id garde l'ancien
comportement (refus 'DEPART_NON_VIDE' si le départ contient quelque chose).
schedule_delete_check renvoie en plus 'montant_tickets'.
*/

CREATE OR REPLACE FUNCTION public.schedule_delete_check(p_schedule_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_tickets int := 0; v_bagages int := 0; v_courriers int := 0; v_depenses int := 0;
  v_ramassages int := 0; v_lies int := 0; v_autres int := 0; n int; v_montant numeric := 0;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;

  SELECT count(*), coalesce(sum(total_price), 0) INTO v_tickets, v_montant
    FROM reservations WHERE schedule_id = p_schedule_id AND status IS DISTINCT FROM 'annulee';
  SELECT count(*) INTO v_lies FROM schedules WHERE parent_schedule_id = p_schedule_id;
  IF to_regclass('public.baggage_tickets') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.baggage_tickets WHERE schedule_id = $1' INTO v_bagages USING p_schedule_id;
  END IF;
  IF to_regclass('public.parcels') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.parcels WHERE schedule_id = $1' INTO v_courriers USING p_schedule_id;
  END IF;
  IF to_regclass('public.counter_charges') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.counter_charges WHERE schedule_id = $1' INTO v_depenses USING p_schedule_id;
  END IF;
  IF to_regclass('public.ramassage_collections') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.ramassage_collections WHERE schedule_id = $1' INTO v_ramassages USING p_schedule_id;
  END IF;
  IF to_regclass('public.convoys') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.convoys WHERE schedule_id = $1' INTO n USING p_schedule_id;
    v_autres := v_autres + n;
  END IF;
  IF to_regclass('public.driver_daily_logs') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM public.driver_daily_logs WHERE schedule_id = $1' INTO n USING p_schedule_id;
    v_autres := v_autres + n;
  END IF;

  RETURN jsonb_build_object('tickets', v_tickets, 'bagages', v_bagages, 'courriers', v_courriers,
    'depenses', v_depenses, 'ramassages', v_ramassages, 'departs_lies', v_lies, 'autres', v_autres,
    'montant_tickets', v_montant);
END;
$$;
REVOKE ALL ON FUNCTION public.schedule_delete_check(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.schedule_delete_check(uuid) TO authenticated;

DROP FUNCTION IF EXISTS public.admin_delete_schedule(uuid);

CREATE OR REPLACE FUNCTION public.admin_delete_schedule(p_schedule_id uuid, p_force boolean DEFAULT false, p_reason text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  c jsonb;
  v_total int;
  v_s schedules%ROWTYPE;
  v_route text;
  v_bus text;
  v_by text;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
  v_snap jsonb := '{}'::jsonb;
  v_rows jsonb;
  r record;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;
  SELECT * INTO v_s FROM schedules WHERE id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEPART_INTROUVABLE';
  END IF;
  c := public.schedule_delete_check(p_schedule_id);
  v_total := (c->>'tickets')::int + (c->>'bagages')::int + (c->>'courriers')::int + (c->>'depenses')::int
           + (c->>'ramassages')::int + (c->>'departs_lies')::int + (c->>'autres')::int;
  IF v_total > 0 AND NOT coalesce(p_force, false) THEN
    RAISE EXCEPTION 'DEPART_NON_VIDE';
  END IF;
  IF v_total > 0 AND length(coalesce(v_reason, '')) < 5 THEN
    RAISE EXCEPTION 'MOTIF_OBLIGATOIRE';
  END IF;

  -- 1. Copie de tout ce qui pointe vers le départ (clés étrangères à une colonne vers schedules)
  FOR r IN
    SELECT con.conrelid::regclass AS tbl, a.attname AS col
    FROM pg_constraint con
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE con.contype = 'f' AND con.confrelid = 'public.schedules'::regclass AND array_length(con.conkey, 1) = 1
  LOOP
    EXECUTE format('SELECT jsonb_agg(to_jsonb(t)) FROM %s t WHERE %I = $1', r.tbl, r.col) INTO v_rows USING p_schedule_id;
    IF v_rows IS NOT NULL THEN
      v_snap := v_snap || jsonb_build_object(r.tbl::text || '.' || r.col, v_rows);
    END IF;
  END LOOP;

  SELECT ro.name INTO v_route FROM routes ro WHERE ro.id = v_s.route_id;
  SELECT b.registration_number INTO v_bus FROM buses b WHERE b.id = v_s.bus_id;
  SELECT coalesce(nullif(trim(u.full_name), ''), nullif(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email)
    INTO v_by FROM users u WHERE u.id = auth.uid();

  INSERT INTO public.activity_logs (user_id, target_id, target_type, action, description, old_values)
  VALUES (
    auth.uid(), p_schedule_id, 'schedule',
    CASE WHEN v_total > 0 THEN 'schedule_deleted_with_sales' ELSE 'schedule_deleted' END,
    format('Suppression du départ %s du %s%s par %s%s',
           coalesce(nullif(v_s.route_name, ''), v_route, '?'),
           to_char(v_s.departure_datetime AT TIME ZONE 'Africa/Abidjan', 'DD/MM/YYYY à HH24:MI'),
           CASE WHEN v_bus IS NOT NULL THEN ' (car ' || v_bus || ')' ELSE '' END,
           coalesce(v_by, '?'),
           CASE WHEN v_total > 0 THEN format(' — AVEC %s ticket(s) (%s FCFA), %s bagage(s), %s dépense(s), %s courrier(s) détaché(s) — motif : %s',
                c->>'tickets', c->>'montant_tickets', c->>'bagages', c->>'depenses', c->>'courriers', v_reason)
                ELSE '' END),
    jsonb_build_object('depart', to_jsonb(v_s), 'contenu', c, 'motif', v_reason, 'lignes', v_snap)
  );

  -- 2. Courriers : détachés, pas supprimés
  IF to_regclass('public.parcels') IS NOT NULL THEN
    EXECUTE 'UPDATE public.parcels SET schedule_id = NULL WHERE schedule_id = $1' USING p_schedule_id;
  END IF;
  -- 3. Départs récurrents rattachés : détachés
  UPDATE schedules SET parent_schedule_id = NULL WHERE parent_schedule_id = p_schedule_id;
  -- 4. Bagages puis tickets du départ
  IF to_regclass('public.baggage_tickets') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.baggage_tickets WHERE schedule_id = $1' USING p_schedule_id;
  END IF;
  DELETE FROM reservations WHERE schedule_id = p_schedule_id;
  -- 5. Le reste sans règle automatique : vidé si facultatif, supprimé si obligatoire
  FOR r IN
    SELECT con.conrelid::regclass AS tbl, a.attname AS col, a.attnotnull AS notnull
    FROM pg_constraint con
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE con.contype = 'f' AND con.confrelid = 'public.schedules'::regclass AND array_length(con.conkey, 1) = 1
      AND con.confdeltype IN ('a', 'r') AND con.conrelid <> 'public.schedules'::regclass
  LOOP
    IF r.notnull THEN
      EXECUTE format('DELETE FROM %s WHERE %I = $1', r.tbl, r.col) USING p_schedule_id;
    ELSE
      EXECUTE format('UPDATE %s SET %I = NULL WHERE %I = $1', r.tbl, r.col, r.col) USING p_schedule_id;
    END IF;
  END LOOP;
  -- 6. Le départ (les tables en ON DELETE CASCADE / SET NULL suivent d'elles-mêmes)
  DELETE FROM schedules WHERE id = p_schedule_id;
  RETURN 'supprime';
END;
$$;
REVOKE ALL ON FUNCTION public.admin_delete_schedule(uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_schedule(uuid, boolean, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
