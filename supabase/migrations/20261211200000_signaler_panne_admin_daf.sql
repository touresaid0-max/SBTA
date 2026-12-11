/*
# Signaler une panne : aussi l'administrateur (Planification) et le DAF (Gestion des pannes) (11/12/2026)

Le chef de gare signale une panne depuis son planning du jour. L'administrateur et le DAF doivent
pouvoir le faire aussi.

## Fonctions
1. declare_schedule_breakdown(p_schedule_id, p_reason, p_observation) : le même enregistrement que
   le chef de gare (recette et dépenses du départ à cet instant, solde net, journal de la panne,
   départ au statut « panne »), fait côté serveur en une seule opération. Réservée aux rôles
   admin, daf, chef_gare, gestionnaire. Refuse un départ annulé, terminé, en convoi, déjà en
   panne, ou qui a déjà une panne en cours de traitement.
2. breakdown_candidate_schedules(p_date) : les départs d'un jour qui peuvent être déclarés en panne
   (pour la fenêtre du DAF, qui n'a pas la page Planification). Réservée à admin et daf.

## Sécurité
Fonctions SECURITY DEFINER avec contrôle du rôle ; aucune règle d'accès (RLS) élargie : le DAF ne
reçoit pas le droit de modifier les départs eux-mêmes. Aucune donnée existante modifiée.
*/

CREATE OR REPLACE FUNCTION public.declare_schedule_breakdown(p_schedule_id uuid, p_reason text, p_observation text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_s schedules%ROWTYPE;
  v_company uuid;
  v_revenue numeric := 0;
  v_charges numeric := 0;
  v_net numeric;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
  v_obs text := nullif(trim(coalesce(p_observation, '')), '');
  v_id uuid;
BEGIN
  IF coalesce(public.get_user_role(), '') NOT IN ('admin', 'daf', 'chef_gare', 'gestionnaire') THEN
    RAISE EXCEPTION 'Action non autorisée';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'Veuillez renseigner le motif de la panne';
  END IF;
  SELECT * INTO v_s FROM schedules WHERE id = p_schedule_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voyage introuvable';
  END IF;
  IF coalesce(v_s.status, '') IN ('annule', 'termine', 'panne', 'convoi') THEN
    RAISE EXCEPTION 'Ce départ ne peut pas être déclaré en panne (statut : %)', v_s.status;
  END IF;
  IF EXISTS (SELECT 1 FROM schedule_breakdowns WHERE schedule_id = p_schedule_id AND status = 'signalee') THEN
    RAISE EXCEPTION 'Une panne est déjà signalée sur ce départ';
  END IF;

  SELECT b.company_id INTO v_company FROM buses b WHERE b.id = v_s.bus_id;
  -- Same rule as the chef de gare's declaration (DailyPlanning)
  SELECT coalesce(sum(r.total_price), 0) INTO v_revenue
    FROM reservations r
   WHERE r.schedule_id = p_schedule_id
     AND r.status IN ('confirmee', 'confirme', 'embarque', 'termine', 'utilisee');
  SELECT coalesce(sum(c.amount), 0) INTO v_charges
    FROM counter_charges c
   WHERE c.schedule_id = p_schedule_id AND c.status IS DISTINCT FROM 'rejete';
  v_net := v_revenue - v_charges;

  INSERT INTO schedule_breakdowns (schedule_id, original_bus_id, original_driver_id, original_company_id,
    station_id, route_id, passengers_count, fill_rate, revenue_amount, charges_amount, net_balance,
    net_balance_adjusted, reported_by, reason, observations, status)
  VALUES (p_schedule_id, v_s.bus_id, v_s.driver_id, v_company,
    v_s.departure_station_id, v_s.route_id, coalesce(v_s.seats_reserved, 0), coalesce(v_s.fill_rate, 0),
    v_revenue, v_charges, v_net, v_net, auth.uid(), v_reason, v_obs, 'signalee')
  RETURNING id INTO v_id;

  INSERT INTO schedule_breakdown_audit (breakdown_id, action, performed_by, original_company_id, original_bus_id,
    revenue_amount, charges_amount, net_balance_before, net_balance_after, reason, observation)
  VALUES (v_id, 'signal', auth.uid(), v_company, v_s.bus_id, v_revenue, v_charges, v_net, v_net, v_reason, v_obs);

  UPDATE schedules SET status = 'panne', updated_at = now() WHERE id = p_schedule_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.declare_schedule_breakdown(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.declare_schedule_breakdown(uuid, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.breakdown_candidate_schedules(p_date date)
RETURNS TABLE(id uuid, departure_datetime timestamptz, route_name text, station_name text, bus_registration text,
              driver_name text, seats_reserved integer, capacity integer, fill_rate numeric, status text, departure_number integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF coalesce(public.get_user_role(), '') NOT IN ('admin', 'daf') THEN
    RAISE EXCEPTION 'Action non autorisée';
  END IF;
  RETURN QUERY
  SELECT s.id, s.departure_datetime::timestamptz, coalesce(ro.name, s.route_name)::text, st.name::text,
         b.registration_number::text, u.full_name::text, coalesce(s.seats_reserved, 0)::integer,
         coalesce(nullif(s.seats_total, 0), nullif(b.total_seats, 0), 0)::integer, coalesce(s.fill_rate, 0)::numeric,
         s.status::text, coalesce(s.route_number, s.departure_number)::integer
  FROM schedules s
  LEFT JOIN routes ro ON ro.id = s.route_id
  LEFT JOIN stations st ON st.id = s.departure_station_id
  LEFT JOIN buses b ON b.id = s.bus_id
  LEFT JOIN users u ON u.id = s.driver_id
  WHERE (s.departure_datetime AT TIME ZONE 'Africa/Abidjan')::date = p_date
    AND coalesce(s.status, '') NOT IN ('annule', 'termine', 'panne', 'convoi')
  ORDER BY st.name, s.departure_datetime, 11;
END;
$$;
REVOKE ALL ON FUNCTION public.breakdown_candidate_schedules(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.breakdown_candidate_schedules(date) TO authenticated;

NOTIFY pgrst, 'reload schema';
