/*
# Reçu courrier du guichet : « VILLE DES » vide (15/12/2026)

Le téléphone « VILLE DES » du reçu est celui de l'agent courrier affecté à la gare de destination
(Admin › Gares › Agents courrier affectés, table station_agents). Le guichetier (service courrier
du guichet) ne pouvait pas lire station_agents : le numéro restait vide sur ses reçus.
Seul changement : le guichetier peut LIRE station_agents.
*/
DROP POLICY IF EXISTS "Guichetier can read station_agents" ON public.station_agents;
CREATE POLICY "Guichetier can read station_agents"
  ON public.station_agents FOR SELECT
  TO authenticated
  USING ((SELECT public.get_my_role()) = 'guichetier');

NOTIFY pgrst, 'reload schema';
