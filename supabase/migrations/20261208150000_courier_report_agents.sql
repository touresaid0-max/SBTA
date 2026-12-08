-- Rapport Global Consolidé du courrier (08/12/2026) : filtre par agent courrier.
-- La liste des agents qui ont enregistré des courriers sur une période (et une gare),
-- avec leur nombre de courriers. Le responsable logistique et le superviseur courrier
-- ne peuvent pas lire les fiches des guichetiers dans users : la fonction ne rend que
-- le nom, le rôle et la gare de ces agents, aux seuls rôles qui ouvrent ce rapport.

CREATE OR REPLACE FUNCTION public.courier_report_agents(
  p_from timestamptz,
  p_to timestamptz,
  p_station_id uuid DEFAULT NULL
)
RETURNS TABLE (user_id uuid, full_name text, role text, station_name text, parcel_count bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.id, u.full_name, u.role, s.name, count(*)
  FROM parcels p
  JOIN users u ON u.id = p.registered_by
  LEFT JOIN stations s ON s.id = u.station_id
  WHERE (SELECT get_user_role()) IN ('admin', 'daf', 'dg', 'superviseur_colis', 'responsable_logistique', 'logistique')
    AND p.created_at >= p_from
    AND p.created_at <= p_to
    AND (p_station_id IS NULL OR p.origin_station_id = p_station_id)
  GROUP BY u.id, u.full_name, u.role, s.name
  ORDER BY count(*) DESC, u.full_name;
$$;

REVOKE ALL ON FUNCTION public.courier_report_agents(timestamptz, timestamptz, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_report_agents(timestamptz, timestamptz, uuid) TO authenticated;
