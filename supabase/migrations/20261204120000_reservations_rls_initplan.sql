-- Règles d'accès de la table des billets (reservations) : rôle et identité calculés une seule fois par lecture.
-- La lecture des billets du guichet (toutes les 30 s) prenait 76 % du temps de la base : get_user_role(),
-- get_my_role() et auth.uid() étaient recalculés pour chaque billet. Mesure sur 1 013 billets : 48 ms -> 16 ms.
-- Mêmes conditions qu'avant, seules les fonctions sont mises entre (SELECT ...). Exécuté sur la base le 04/12/2026.

-- SELECT
ALTER POLICY "Admin staff can view all reservations" ON public.reservations
  USING (((SELECT get_user_role()) = ANY (ARRAY['admin'::text, 'daf'::text, 'comptable'::text, 'planificateur'::text])));

-- SELECT
ALTER POLICY "Bagagiste can view reservations of assigned stations" ON public.reservations
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'bagagiste'::text) AND (EXISTS ( SELECT 1 FROM (schedules s JOIN station_baggage_handlers sbh ON ((sbh.station_id = s.departure_station_id))) WHERE ((s.id = reservations.schedule_id) AND (sbh.handler_id = (SELECT auth.uid())))))));

-- SELECT
ALTER POLICY "Chauffeur can view own trip reservations" ON public.reservations
  USING ((((SELECT get_user_role()) = 'chauffeur'::text) AND (EXISTS ( SELECT 1 FROM schedules WHERE ((schedules.id = reservations.schedule_id) AND (schedules.driver_id = (SELECT auth.uid())))))));

-- SELECT
ALTER POLICY "Chef gare can view station reservations" ON public.reservations
  USING ((((SELECT get_user_role()) = 'chef_gare'::text) AND (EXISTS ( SELECT 1 FROM schedules s WHERE ((s.id = reservations.schedule_id) AND (s.departure_station_id = (SELECT get_my_station_id())))))));

-- UPDATE
ALTER POLICY "Client can cancel own reservations" ON public.reservations
  USING ((((SELECT get_user_role()) = 'client'::text) AND (customer_id = (SELECT auth.uid()))))
  WITH CHECK ((((SELECT get_user_role()) = 'client'::text) AND (customer_id = (SELECT auth.uid()))));

-- INSERT
ALTER POLICY "Client can insert own reservations" ON public.reservations
  WITH CHECK ((((SELECT get_user_role()) = 'client'::text) AND (customer_id = (SELECT auth.uid()))));

-- SELECT
ALTER POLICY "Clients can view own reservations" ON public.reservations
  USING ((((SELECT get_user_role()) = 'client'::text) AND (customer_id = (SELECT auth.uid()))));

-- INSERT
ALTER POLICY "Guichetier can insert reservations" ON public.reservations
  WITH CHECK (((SELECT get_user_role()) = ANY (ARRAY['admin'::text, 'guichetier'::text, 'chef_gare'::text])));

-- UPDATE
ALTER POLICY "Guichetier can update own reservations" ON public.reservations
  USING ((((SELECT get_user_role()) = 'admin'::text) OR (((SELECT get_user_role()) = 'guichetier'::text) AND (booked_by = (SELECT auth.uid())))))
  WITH CHECK ((((SELECT get_user_role()) = 'admin'::text) OR (((SELECT get_user_role()) = 'guichetier'::text) AND (booked_by = (SELECT auth.uid())))));

-- SELECT
ALTER POLICY "Guichetier can view reservations of own counter schedules" ON public.reservations
  USING ((((SELECT get_user_role()) = 'guichetier'::text) AND (EXISTS ( SELECT 1 FROM (schedules s JOIN counters c ON ((c.id = s.counter_id))) WHERE ((s.id = reservations.schedule_id) AND (c.assigned_user_id = (SELECT auth.uid())))))));

-- SELECT
ALTER POLICY "Guichetier can view reservations of shared departures of own st" ON public.reservations
  USING ((((SELECT get_user_role()) = 'guichetier'::text) AND guichetier_station_shares_schedule(schedule_id)));

-- SELECT
ALTER POLICY "Guichetier can view reservations on shared bus schedules" ON public.reservations
  USING ((((SELECT get_user_role()) = 'guichetier'::text) AND ((booked_by = (SELECT auth.uid())) OR (EXISTS ( SELECT 1 FROM (schedules s_res JOIN schedules s_mine ON (((s_mine.bus_id = s_res.bus_id) AND (s_mine.departure_datetime = s_res.departure_datetime) AND (s_mine.departure_station_id = (SELECT get_guichetier_station_id()))))) WHERE (s_res.id = reservations.schedule_id))))));

-- SELECT
ALTER POLICY "gestion_agboville_view_reservations" ON public.reservations
  USING (((SELECT get_my_role()) = 'gestion_agboville'::text));

