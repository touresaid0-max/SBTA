/*
# Rapport bagages du chef de gare : une journée seulement pour ses gares (01/12/2026)

Le chef de gare peut maintenant choisir entre ses gares dans « Rapport bagages ». La règle qui lui
permet de créer la journée d'une gare (station_daily_reports, INSERT) devait vérifier qu'il est
rattaché à cette gare, mais la condition comparait la gare du rattachement à elle-même
(« sm.station_id = station_id » : station_id désignait la colonne de station_managers) : tout chef
rattaché à une gare pouvait créer la journée de n'importe quelle gare.

La règle est recréée avec la gare de la journée (station_daily_reports.station_id). Rien d'autre ne
change : même nom, mêmes rôles (admin, chef_gare). RLS reste activée ; aucune donnée modifiée.
*/

DROP POLICY IF EXISTS "chef_gare_insert_own_station_reports" ON public.station_daily_reports;
CREATE POLICY "chef_gare_insert_own_station_reports"
  ON public.station_daily_reports FOR INSERT
  TO authenticated
  WITH CHECK (
    ((auth.jwt() -> 'app_metadata') ->> 'role') IN ('admin', 'chef_gare')
    AND (
      ((auth.jwt() -> 'app_metadata') ->> 'role') = 'admin'
      OR EXISTS (
        SELECT 1 FROM public.station_managers sm
        WHERE sm.station_id = station_daily_reports.station_id
          AND sm.manager_id = auth.uid()
      )
    )
  );
