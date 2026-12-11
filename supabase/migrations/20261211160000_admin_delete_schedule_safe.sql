/*
# Suppression d'un départ par l'administrateur, sans perte de ventes (11/12/2026)

## Constat
Admin › Planification supprimait l'horaire directement. La base refusait (« violates foreign key
constraint departure_sequence_schedule_id_fkey » : le n° de départ du guichet pointe vers lui).
Sans ce refus, les tickets vendus sur le départ auraient été effacés avec lui
(reservations.schedule_id : ON DELETE CASCADE), et ses bagages, courriers, dépenses détachés.

## Règle
- schedule_delete_check : ce que contient un départ (tickets non annulés, bagages, courriers,
  dépenses, ramassages, départs partagés liés, autres : convoi, carnet du chauffeur).
- admin_delete_schedule : supprime un départ vide (son n° de départ du guichet compris), en une
  seule opération ; refuse un départ qui contient quelque chose (« DEPART_NON_VIDE »).
Un départ avec des ventes s'arrête en le mettant « Annulé » : il garde son historique.

## Sécurité
Fonctions SECURITY DEFINER réservées au rôle admin (refus sinon), exécutables par les
utilisateurs connectés. Aucune politique RLS modifiée, aucune donnée existante modifiée.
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
  v_ramassages int := 0; v_lies int := 0; v_autres int := 0; n int;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;

  SELECT count(*) INTO v_tickets FROM reservations WHERE schedule_id = p_schedule_id AND status IS DISTINCT FROM 'annulee';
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
    'depenses', v_depenses, 'ramassages', v_ramassages, 'departs_lies', v_lies, 'autres', v_autres);
END;
$$;
REVOKE ALL ON FUNCTION public.schedule_delete_check(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.schedule_delete_check(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_delete_schedule(p_schedule_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  c jsonb;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;
  c := public.schedule_delete_check(p_schedule_id);
  IF (c->>'tickets')::int + (c->>'bagages')::int + (c->>'courriers')::int + (c->>'depenses')::int
     + (c->>'ramassages')::int + (c->>'departs_lies')::int + (c->>'autres')::int > 0 THEN
    RAISE EXCEPTION 'DEPART_NON_VIDE';
  END IF;
  -- N° de départ du guichet, puis le départ (les journaux qui le suivent partent avec lui)
  DELETE FROM departure_sequence WHERE schedule_id = p_schedule_id;
  DELETE FROM schedules WHERE id = p_schedule_id;
  RETURN 'supprime';
END;
$$;
REVOKE ALL ON FUNCTION public.admin_delete_schedule(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_schedule(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
