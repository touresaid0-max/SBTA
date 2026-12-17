/*
  Chef de gare de plusieurs gares (17/12/2026, adou@sbta.ci : Abengourou et Bouaké).

  Problème : Paramètres → Gares permet d'inscrire un chef sur plusieurs gares (station_managers),
  mais get_my_station_id() ne rendait qu'une gare : celle où il est principal, sinon la première
  inscrite. Tous ses écrans (tableau de bord, planning, guichets, ventes, ramassage, rapports) et
  les règles d'accès passent par cette fonction : la deuxième gare n'apparaissait jamais.

  Correction :
  1. chef_gare_active_station : la gare choisie par le chef (une ligne par chef).
  2. get_my_station_id() rend cette gare quand le chef y est toujours inscrit ; sinon, comme avant.
     Sans choix, rien ne change pour personne.
  3. list_my_chef_stations() : les gares du chef, pour le sélecteur.
  4. set_chef_gare_active_station(gare) : seulement vers une gare où il est inscrit.
*/

CREATE TABLE IF NOT EXISTS public.chef_gare_active_station (
  user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  station_id uuid NOT NULL REFERENCES public.stations(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Lue et écrite uniquement par les fonctions ci-dessous
ALTER TABLE public.chef_gare_active_station ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.get_my_station_id()
RETURNS uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
SELECT COALESCE(
  -- La gare choisie, tant que le chef y est inscrit
  (SELECT a.station_id FROM chef_gare_active_station a
     JOIN station_managers sm ON sm.manager_id = a.user_id AND sm.station_id = a.station_id
    WHERE a.user_id = auth.uid() LIMIT 1),
  (SELECT station_id FROM station_managers WHERE manager_id = auth.uid()
     ORDER BY is_primary DESC, created_at ASC LIMIT 1),
  (SELECT id FROM stations WHERE station_manager_id = auth.uid() LIMIT 1)
);
$function$;

CREATE OR REPLACE FUNCTION public.list_my_chef_stations()
RETURNS TABLE (id uuid, name text, active boolean)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
SELECT s.id, s.name::text, s.id = public.get_my_station_id()
FROM station_managers sm
JOIN stations s ON s.id = sm.station_id
WHERE sm.manager_id = auth.uid()
GROUP BY s.id, s.name
ORDER BY s.name;
$function$;

CREATE OR REPLACE FUNCTION public.set_chef_gare_active_station(p_station_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Non connecté';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM station_managers WHERE manager_id = auth.uid() AND station_id = p_station_id) THEN
    RAISE EXCEPTION 'Cette gare ne vous est pas affectée';
  END IF;
  INSERT INTO chef_gare_active_station (user_id, station_id, updated_at)
  VALUES (auth.uid(), p_station_id, now())
  ON CONFLICT (user_id) DO UPDATE SET station_id = EXCLUDED.station_id, updated_at = now();
END;
$function$;

REVOKE ALL ON FUNCTION public.list_my_chef_stations() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_chef_gare_active_station(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_my_chef_stations() TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_chef_gare_active_station(uuid) TO authenticated;
