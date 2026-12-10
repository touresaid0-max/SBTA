-- Destinations du courrier par guichet (11/12/2026).
--
-- Au guichet, la liste « Gare d'arrivée » du courrier est calculée à partir des lignes du guichet : gare
-- d'arrivée de chaque ligne, toutes les gares de sa ville d'arrivée et de ses villes d'arrêt, ses gares
-- d'arrêt. Pour une ligne vers Abidjan, le guichet voyait ainsi toutes les gares d'Abidjan (ADZOPE).
-- Comme pour les agents courrier (migration 20261207120000), l'administrateur peut maintenant, pour
-- chaque guichet, retirer une de ces gares ou en ajouter une autre (Admin › Guichets › fiche du guichet).
--
-- Les réglages sont des écarts par rapport au calcul : une ligne ajoutée plus tard au guichet ajoute ses
-- gares d'elle-même, sauf celles que l'administrateur a retirées.
--
-- Sécurité : table nouvelle ; l'administrateur lit et modifie tout, le guichetier lit seulement les
-- réglages de son guichet. Aucune politique existante modifiée, aucune donnée modifiée ni supprimée.

CREATE TABLE IF NOT EXISTS public.counter_courier_destinations (
  counter_id uuid        NOT NULL REFERENCES public.counters(id) ON DELETE CASCADE,
  -- Pas de clé étrangère vers stations : avec les deux clés (guichet et gare) dans la clé primaire, le
  -- serveur d'API voyait un deuxième lien guichets ↔ gares et les écrans qui lisent « la gare du
  -- guichet » (Admin › Guichets, connexion du guichet) recevaient une erreur.
  station_id uuid        NOT NULL,
  mode       text        NOT NULL CHECK (mode IN ('ajout', 'retrait')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid        DEFAULT auth.uid(),
  PRIMARY KEY (counter_id, station_id)
);

COMMENT ON TABLE public.counter_courier_destinations IS
  'Écarts réglés par l''administrateur sur les destinations courrier d''un guichet : ajout d''une gare ou retrait d''une gare proposée par les lignes du guichet.';

ALTER TABLE public.counter_courier_destinations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "counter_courier_destinations_admin_all" ON public.counter_courier_destinations;
CREATE POLICY "counter_courier_destinations_admin_all" ON public.counter_courier_destinations
  FOR ALL TO authenticated
  USING (((SELECT get_user_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

DROP POLICY IF EXISTS "counter_courier_destinations_select_own_counter" ON public.counter_courier_destinations;
CREATE POLICY "counter_courier_destinations_select_own_counter" ON public.counter_courier_destinations
  FOR SELECT TO authenticated
  USING (counter_id IN (SELECT c.id FROM public.counters c WHERE c.assigned_user_id = (SELECT auth.uid())));

-- Gares proposées par les lignes d'un guichet (sans sa propre gare), et le nom de ces lignes.
-- Lu par l'écran de l'administrateur (même calcul que courier_line_destinations, pour un seul guichet).
CREATE OR REPLACE FUNCTION public.courier_counter_line_destinations(p_counter_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH guichet AS (
    SELECT id, station_id FROM counters WHERE id = p_counter_id
  ),
  lignes AS (
    SELECT DISTINCT r.id, r.name, r.destination_station_id, r.destination_city_id
    FROM guichet g
    JOIN counter_routes cr ON cr.counter_id = g.id
    JOIN routes r ON r.id = cr.route_id AND r.is_active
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
      SELECT jsonb_agg(gs.station_id)
      FROM gares gs JOIN stations s ON s.id = gs.station_id AND s.is_active
      WHERE gs.station_id IS DISTINCT FROM (SELECT station_id FROM guichet)
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.courier_counter_line_destinations(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_counter_line_destinations(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
