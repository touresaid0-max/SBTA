-- Gestion Agboville : « Rapports détaillés voyage » limité à ses 8 trajets (08/12/2026).
--
-- Même rapport que le DAF (voyage_report_rows), mais seulement les départs de ces trajets, rangés
-- sous le nom du trajet (les guichets donnent des noms de ligne différents pour un même trajet) :
--   Agboville → Adjamé · Adjamé → Agboville · Agboville → Yopougon · Yopougon → Agboville
--   Agboville → Gagnoa · Gagnoa → Agboville · Agboville → Divo · Divo → Agboville
-- Gares d'Agboville : nom qui commence par AGBOVILLE (AGBOVILLE-ADJAME, AGBOVILLE-YOPOUGON…).
-- Même règle que l'écran (src/services/abg.service.ts, classifyAgboville).

CREATE OR REPLACE FUNCTION public.agboville_trajet(p_dep uuid, p_arr uuid, p_route text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH s AS (
    SELECT
      (SELECT translate(upper(name), 'ÉÈÊËÀÂÄÔÖÛÜÎÏÇ', 'EEEEAAAOOUUIIC') FROM stations WHERE id = p_dep) AS dn,
      (SELECT translate(upper(name), 'ÉÈÊËÀÂÄÔÖÛÜÎÏÇ', 'EEEEAAAOOUUIIC') FROM stations WHERE id = p_arr) AS an,
      upper(coalesce(p_route, '')) AS rt
  ), f AS (
    SELECT dn, an, rt,
           (p_dep = '61c66685-897b-45a6-bd87-99d2810fb75b' OR coalesce(dn, '') LIKE 'AGBOVILLE%') AS from_agbo,
           (p_arr = '61c66685-897b-45a6-bd87-99d2810fb75b' OR coalesce(an, '') LIKE 'AGBOVILLE%') AS to_agbo
    FROM s
  )
  SELECT CASE
    WHEN from_agbo = to_agbo THEN NULL
    WHEN from_agbo THEN CASE
      WHEN p_arr = '6e4fbaa3-836a-4a94-883e-42e6330cd4f0' OR coalesce(an, '') LIKE '%GAGNOA%' THEN 'Agboville → Gagnoa'
      WHEN coalesce(an, '') LIKE '%DIVO%' THEN 'Agboville → Divo'
      WHEN coalesce(dn, '') LIKE '%YOP%' OR p_arr = '232639e7-86ef-4506-a46f-b0a36868859a' OR coalesce(an, '') ~ '^(GARE )?YOP' THEN 'Agboville → Yopougon'
      WHEN p_arr IN ('51000001-0000-0000-0000-000000000001', '6b93c7fa-06e2-4d90-8b83-aab9c73f5b98', '5b5a48ba-06a8-4cda-8be1-0f80e9a6d54e')
           OR coalesce(an, '') ~ '(ADJAME|ABOBO|MIRADOR)'
           OR (p_arr IS NULL AND (rt LIKE '%ABIDJAN%' OR rt LIKE '%ADJAME%')) THEN 'Agboville → Adjamé'
      ELSE NULL END
    ELSE CASE
      WHEN p_dep = '6e4fbaa3-836a-4a94-883e-42e6330cd4f0' OR coalesce(dn, '') LIKE '%GAGNOA%' THEN 'Gagnoa → Agboville'
      WHEN coalesce(dn, '') LIKE '%DIVO%' THEN 'Divo → Agboville'
      WHEN p_dep = '232639e7-86ef-4506-a46f-b0a36868859a' OR coalesce(dn, '') ~ '^(GARE )?YOP' THEN 'Yopougon → Agboville'
      WHEN p_dep IN ('51000001-0000-0000-0000-000000000001', '6b93c7fa-06e2-4d90-8b83-aab9c73f5b98', '5b5a48ba-06a8-4cda-8be1-0f80e9a6d54e')
           OR coalesce(dn, '') ~ '(ADJAME|ABOBO|MIRADOR)' THEN 'Adjamé → Agboville'
      ELSE NULL END
  END
  FROM f;
$$;

REVOKE ALL ON FUNCTION public.agboville_trajet(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agboville_trajet(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.get_agboville_voyage_report(p_from date, p_to date)
 RETURNS TABLE(schedule_id uuid, departure_datetime timestamp with time zone, departure_number integer, status text, route_id uuid, route_name text, station_id uuid, station_name text, arrival_station_name text, counter_id uuid, counter_number text, bus_id uuid, bus_registration text, company_id uuid, company_name text, capacity integer, seats_sold integer, tickets_amount numeric, baggage_count integer, baggage_amount numeric, ramassage_amount numeric, exp_ration numeric, exp_carburant numeric, exp_peage numeric, exp_autres numeric, share_role text, seat_from integer, seat_to integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
BEGIN
  IF NOT (coalesce(public.get_my_role(), '') = 'gestion_agboville'
          OR coalesce(public.get_user_role(), '') IN ('gestion_agboville', 'admin')) THEN
    RAISE EXCEPTION 'Rapport réservé à Gestion Agboville' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT r.schedule_id, r.departure_datetime, r.departure_number, r.status,
         md5(t.trajet)::uuid AS route_id, t.trajet AS route_name,
         r.station_id, r.station_name, r.arrival_station_name, r.counter_id, r.counter_number,
         r.bus_id, r.bus_registration, r.company_id, r.company_name, r.capacity, r.seats_sold,
         r.tickets_amount, r.baggage_count, r.baggage_amount, r.ramassage_amount,
         r.exp_ration, r.exp_carburant, r.exp_peage, r.exp_autres, r.share_role, r.seat_from, r.seat_to
  FROM public.voyage_report_rows(p_from, p_to, NULL) r
  JOIN schedules s ON s.id = r.schedule_id
  CROSS JOIN LATERAL (SELECT public.agboville_trajet(s.departure_station_id, s.arrival_station_id, s.route_name) AS trajet) t
  WHERE t.trajet IS NOT NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_agboville_voyage_report(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_agboville_voyage_report(date, date) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
