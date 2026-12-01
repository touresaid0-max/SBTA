/*
# Flotte & lignes (logistique, puis RH le 01/12/2026) : lecture seule des cars, de leur société et de leurs derniers départs

Demande (01/12/2026) : le profil logistique doit voir, pour un car, son groupe (société), la ligne
qu'il fait et son chauffeur, sans pouvoir rien modifier. Ses droits ne lui permettent pas de lire
les départs, les sociétés ni les noms des chauffeurs : cette fonction les lui donne, en lecture
seule, et seulement à la logistique, à l'admin et au DG.

get_fleet_overview(p_days) rend deux sortes de lignes :
- kind = 'bus'  : chaque car (matricule, marque, places, état, archivé, société) ;
- kind = 'trip' : chaque départ non annulé des p_days derniers jours (car, ligne, chauffeur, gare, date).
Aucune donnée n'est modifiée.
*/
CREATE OR REPLACE FUNCTION public.get_fleet_overview(p_days integer DEFAULT 30)
RETURNS TABLE (
  kind text, bus_id uuid, plate text, brand text, seats integer, status text, archived boolean,
  company_id uuid, company text, route_id uuid, route text, driver text, station text, at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF coalesce(public.get_user_role(), '') NOT IN ('logistique', 'responsable_logistique', 'rh', 'admin', 'dg') THEN
    RAISE EXCEPTION 'Consultation réservée à la logistique, aux RH, à l''administrateur et au DG' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT 'bus'::text, b.id, b.registration_number::text, b.brand::text, b.total_seats::integer, b.status::text,
         (b.archived_at IS NOT NULL), b.company_id, c.name::text,
         NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz
    FROM buses b
    LEFT JOIN companies c ON c.id = b.company_id
  UNION ALL
  SELECT * FROM (
    SELECT 'trip'::text, s.bus_id, NULL::text, NULL::text, NULL::integer, NULL::text, NULL::boolean,
           NULL::uuid, NULL::text,
           s.route_id, coalesce(r.name, s.route_name, 'Ligne inconnue')::text, u.full_name::text, st.name::text,
           s.departure_datetime
      FROM schedules s
      LEFT JOIN routes r   ON r.id = s.route_id
      LEFT JOIN users u    ON u.id = s.driver_id
      LEFT JOIN stations st ON st.id = s.departure_station_id
     WHERE s.bus_id IS NOT NULL
       AND coalesce(s.status, '') <> 'annule'
       AND s.departure_datetime >= now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 120)))
     ORDER BY s.departure_datetime DESC
     LIMIT 5000
  ) t;
END;
$$;

REVOKE ALL ON FUNCTION public.get_fleet_overview(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_fleet_overview(integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
