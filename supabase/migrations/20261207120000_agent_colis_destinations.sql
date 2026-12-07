-- Destinations des agents courrier exclusifs (07/12/2026).
--
-- Un agent courrier (rôle agent_colis) ne choisit plus sa gare d'arrivée parmi toutes les gares du réseau :
-- il voit les gares desservies par les lignes des guichets actifs de sa gare (même calcul que pour un
-- guichetier : gare d'arrivée de chaque ligne, toutes les gares de sa ville d'arrivée et de ses villes
-- d'arrêt, ses gares d'arrêt). L'administrateur peut, pour chaque agent, retirer une de ces gares ou en
-- ajouter une autre (Admin › Utilisateurs › fiche de l'agent).
--
-- Les réglages sont des écarts par rapport au calcul : une ligne ajoutée plus tard à un guichet de la gare
-- ajoute ses gares d'elle-même, sauf celles que l'administrateur a retirées.

CREATE TABLE IF NOT EXISTS public.agent_colis_destinations (
  user_id    uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  station_id uuid        NOT NULL REFERENCES public.stations(id) ON DELETE CASCADE,
  mode       text        NOT NULL CHECK (mode IN ('ajout', 'retrait')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        DEFAULT auth.uid(),
  PRIMARY KEY (user_id, station_id)
);

COMMENT ON TABLE public.agent_colis_destinations IS
  'Écarts réglés par l''administrateur sur les destinations d''un agent courrier : ajout d''une gare ou retrait d''une gare proposée par les lignes de sa gare.';

ALTER TABLE public.agent_colis_destinations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "agent_colis_destinations_admin_all" ON public.agent_colis_destinations;
CREATE POLICY "agent_colis_destinations_admin_all" ON public.agent_colis_destinations
  FOR ALL TO authenticated
  USING (((SELECT get_user_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

DROP POLICY IF EXISTS "agent_colis_destinations_select_own" ON public.agent_colis_destinations;
CREATE POLICY "agent_colis_destinations_select_own" ON public.agent_colis_destinations
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

-- Gares proposées par les lignes des guichets actifs d'une gare (sans la gare elle-même), et le nom de ces
-- lignes. Lu par l'écran de l'administrateur.
CREATE OR REPLACE FUNCTION public.courier_line_destinations(p_station_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH lignes AS (
    SELECT DISTINCT r.id, r.name, r.destination_station_id, r.destination_city_id
    FROM counters c
    JOIN counter_routes cr ON cr.counter_id = c.id
    JOIN routes r ON r.id = cr.route_id AND r.is_active
    WHERE c.station_id = p_station_id AND c.is_active
  ),
  villes AS (
    SELECT destination_city_id AS city_id FROM lignes WHERE destination_city_id IS NOT NULL
    UNION
    SELECT rcs.city_id FROM route_city_stops rcs JOIN lignes l ON l.id = rcs.route_id WHERE rcs.city_id IS NOT NULL
  ),
  gares AS (
    SELECT destination_station_id AS station_id FROM lignes WHERE destination_station_id IS NOT NULL
    UNION
    SELECT rs.station_id FROM route_stops rs JOIN lignes l ON l.id = rs.route_id WHERE rs.station_id IS NOT NULL
    UNION
    SELECT s.id FROM stations s JOIN villes v ON v.city_id = s.city_id
  )
  SELECT jsonb_build_object(
    'routes', COALESCE((SELECT jsonb_agg(name ORDER BY name) FROM lignes), '[]'::jsonb),
    'station_ids', COALESCE((
      SELECT jsonb_agg(g.station_id)
      FROM gares g JOIN stations s ON s.id = g.station_id AND s.is_active
      WHERE g.station_id <> p_station_id
    ), '[]'::jsonb)
  );
$$;

-- Destinations de l'agent courrier connecté : gares proposées par les lignes de sa gare, plus ses ajouts,
-- moins ses retraits (gares actives seulement). Vide si l'agent n'a pas de gare.
CREATE OR REPLACE FUNCTION public.my_courier_destinations()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH moi AS (
    SELECT id, station_id FROM users WHERE id = auth.uid() AND station_id IS NOT NULL
  ),
  proposees AS (
    SELECT (jsonb_array_elements_text(courier_line_destinations(moi.station_id) -> 'station_ids'))::uuid AS station_id
    FROM moi
  ),
  liste AS (
    SELECT station_id FROM proposees
    UNION
    SELECT d.station_id FROM agent_colis_destinations d JOIN moi ON moi.id = d.user_id WHERE d.mode = 'ajout'
    EXCEPT
    SELECT d.station_id FROM agent_colis_destinations d JOIN moi ON moi.id = d.user_id WHERE d.mode = 'retrait'
  )
  SELECT jsonb_build_object(
    'station_ids', COALESCE((
      SELECT jsonb_agg(l.station_id)
      FROM liste l JOIN stations s ON s.id = l.station_id AND s.is_active
      WHERE l.station_id <> (SELECT station_id FROM moi)
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.courier_line_destinations(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.my_courier_destinations() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_line_destinations(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.my_courier_destinations() TO authenticated;
