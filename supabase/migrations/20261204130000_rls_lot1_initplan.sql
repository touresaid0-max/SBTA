-- Règles d'accès de buses, cities, counters, routes, schedules, stations, users : rôle et identité calculés une seule
-- fois par requête au lieu d'une fois par ligne (get_my_role() relisait employees pour chaque utilisateur, chaque car,
-- chaque guichet consulté). Mêmes conditions, seules les fonctions sont mises entre (SELECT ...). Exécuté sur la base le 04/12/2026.

-- ===== buses =====
-- DELETE
ALTER POLICY "Admin can delete buses" ON public.buses
  USING (((SELECT get_user_role()) = 'admin'::text));

-- INSERT
ALTER POLICY "Admin can insert buses" ON public.buses
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

-- UPDATE
ALTER POLICY "Admin can update buses" ON public.buses
  USING (((SELECT get_user_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

-- SELECT
ALTER POLICY "Agent carburant can select all active buses" ON public.buses
  USING (((SELECT get_my_role_carburant()) = 'carburant'::text));

-- UPDATE
ALTER POLICY "Chef garage can update bus status" ON public.buses
  USING (((SELECT get_user_role()) = 'chef_garage'::text))
  WITH CHECK (((SELECT get_user_role()) = 'chef_garage'::text));

-- SELECT
ALTER POLICY "buses_select_admin_daf" ON public.buses
  USING (((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = ANY (ARRAY['admin'::text, 'daf'::text, 'dg'::text])));

-- SELECT
ALTER POLICY "buses_select_bagagiste" ON public.buses
  USING (((SELECT get_my_role()) = 'bagagiste'::text));

-- SELECT
ALTER POLICY "buses_select_colis_and_related" ON public.buses
  USING (((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = ANY (ARRAY['agent_colis'::text, 'superviseur_colis'::text, 'chauffeur'::text, 'comptable'::text, 'rh'::text, 'charge_achat'::text, 'agent_reservation'::text, 'agent_qhse'::text])));

-- SELECT
ALTER POLICY "buses_select_gerant_principal" ON public.buses
  USING (((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gerant_principal'::text));

-- SELECT
ALTER POLICY "buses_select_gestion_agboville" ON public.buses
  USING (((SELECT get_my_role()) = 'gestion_agboville'::text));

-- SELECT
ALTER POLICY "buses_select_logistique" ON public.buses
  USING (((SELECT get_my_role_logistique()) = 'responsable_logistique'::text));

-- SELECT
ALTER POLICY "buses_select_logistique_read" ON public.buses
  USING (((SELECT get_my_role_logistique()) = 'logistique'::text));

-- SELECT
ALTER POLICY "buses_select_responsable_assurance" ON public.buses
  USING (((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'responsable_assurance'::text));

-- SELECT
ALTER POLICY "buses_select_staff" ON public.buses
  USING (((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = ANY (ARRAY['chef_garage'::text, 'planificateur'::text, 'mecanicien'::text, 'pompiste'::text, 'guichetier'::text, 'chef_gare'::text])));

-- INSERT
ALTER POLICY "gestionnaire_insert_company_buses" ON public.buses
  WITH CHECK ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (company_id = (SELECT get_my_company_id()))));

-- SELECT
ALTER POLICY "gestionnaire_select_company_buses" ON public.buses
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (company_id = (SELECT get_my_company_id()))));

-- UPDATE
ALTER POLICY "gestionnaire_update_company_buses" ON public.buses
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (company_id = (SELECT get_my_company_id()))))
  WITH CHECK ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (company_id = (SELECT get_my_company_id()))));

-- UPDATE
ALTER POLICY "logistique can update bus plate" ON public.buses
  USING (((SELECT get_my_role_logistique()) = ANY (ARRAY['responsable_logistique'::text, 'admin'::text])))
  WITH CHECK (((SELECT get_my_role_logistique()) = ANY (ARRAY['responsable_logistique'::text, 'admin'::text])));

-- ===== cities =====
-- ALL
ALTER POLICY "Admin can manage cities" ON public.cities
  USING (((SELECT get_user_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

-- ===== counters =====
-- ALL
ALTER POLICY "Admin can manage counters" ON public.counters
  USING (((SELECT get_user_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

-- SELECT
ALTER POLICY "Guichetier can view own counter" ON public.counters
  USING ((assigned_user_id = (SELECT auth.uid())));

-- SELECT
ALTER POLICY "Staff can view counters" ON public.counters
  USING (((SELECT get_user_role()) = ANY (ARRAY['admin'::text, 'guichetier'::text, 'planificateur'::text, 'chef_gare'::text, 'comptable'::text, 'gestionnaire'::text, 'daf'::text])));

-- SELECT
ALTER POLICY "gestion_agboville_view_counters" ON public.counters
  USING (((SELECT get_my_role()) = 'gestion_agboville'::text));

-- ===== routes =====
-- ALL
ALTER POLICY "Admin can manage routes" ON public.routes
  USING (((SELECT get_user_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

-- ALL
ALTER POLICY "Planificateur can manage routes" ON public.routes
  USING (((SELECT get_user_role()) = 'planificateur'::text))
  WITH CHECK (((SELECT get_user_role()) = 'planificateur'::text));

-- ===== stations =====
-- ALL
ALTER POLICY "Admin can manage stations" ON public.stations
  USING (((SELECT get_user_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_user_role()) = 'admin'::text));

-- ===== schedules =====
-- DELETE
ALTER POLICY "Admin can delete schedules" ON public.schedules
  USING (((SELECT get_user_role()) = 'admin'::text));

-- UPDATE
ALTER POLICY "Chauffeur can update own schedules" ON public.schedules
  USING ((((SELECT get_user_role()) = 'chauffeur'::text) AND (driver_id = (SELECT auth.uid()))))
  WITH CHECK ((((SELECT get_user_role()) = 'chauffeur'::text) AND (driver_id = (SELECT auth.uid()))));

-- UPDATE
ALTER POLICY "Copilot can update own schedules" ON public.schedules
  USING ((copilot_id = (SELECT auth.uid())))
  WITH CHECK ((copilot_id = (SELECT auth.uid())));

-- INSERT
ALTER POLICY "Guichetier can create schedules from POS" ON public.schedules
  WITH CHECK ((((SELECT get_user_role()) = 'admin'::text) OR (((SELECT get_user_role()) = 'guichetier'::text) AND ((EXISTS ( SELECT 1 FROM counters WHERE ((counters.assigned_user_id = (SELECT auth.uid())) AND (counters.station_id = schedules.departure_station_id) AND (counters.is_active = true)))) OR (EXISTS ( SELECT 1 FROM users WHERE ((users.id = (SELECT auth.uid())) AND (users.station_id = schedules.departure_station_id)))) OR (EXISTS ( SELECT 1 FROM counters WHERE ((counters.assigned_user_id = (SELECT auth.uid())) AND (counters.station_id = schedules.arrival_station_id) AND (counters.is_active = true)))) OR (EXISTS ( SELECT 1 FROM users WHERE ((users.id = (SELECT auth.uid())) AND (users.station_id = schedules.arrival_station_id))))))));

-- UPDATE
ALTER POLICY "Guichetier can update own schedules from POS" ON public.schedules
  USING ((((SELECT get_user_role()) = 'admin'::text) OR (((SELECT get_user_role()) = 'guichetier'::text) AND ((created_by = (SELECT auth.uid())) OR (EXISTS ( SELECT 1 FROM counters WHERE ((counters.assigned_user_id = (SELECT auth.uid())) AND (counters.station_id = schedules.departure_station_id))))))))
  WITH CHECK ((((SELECT get_user_role()) = 'admin'::text) OR ((SELECT get_user_role()) = 'guichetier'::text)));

-- UPDATE
ALTER POLICY "Guichetier can update schedules assigned to their counter" ON public.schedules
  USING ((((SELECT get_my_role()) = 'guichetier'::text) AND (EXISTS ( SELECT 1 FROM (departure_sequence ds JOIN counters c ON ((c.id = ds.counter_id))) WHERE ((ds.schedule_id = schedules.id) AND (c.assigned_user_id = (SELECT auth.uid())))))))
  WITH CHECK ((((SELECT get_my_role()) = 'guichetier'::text) AND (EXISTS ( SELECT 1 FROM (departure_sequence ds JOIN counters c ON ((c.id = ds.counter_id))) WHERE ((ds.schedule_id = schedules.id) AND (c.assigned_user_id = (SELECT auth.uid())))))));

-- INSERT
ALTER POLICY "Planificateur can insert schedules" ON public.schedules
  WITH CHECK (((SELECT get_user_role()) = ANY (ARRAY['admin'::text, 'planificateur'::text])));

-- UPDATE
ALTER POLICY "Planificateur can update schedules" ON public.schedules
  USING (((SELECT get_user_role()) = ANY (ARRAY['admin'::text, 'planificateur'::text])))
  WITH CHECK (((SELECT get_user_role()) = ANY (ARRAY['admin'::text, 'planificateur'::text])));

-- INSERT
ALTER POLICY "chef_gare can create schedules for own station" ON public.schedules
  WITH CHECK ((((SELECT get_my_role()) = 'chef_gare'::text) AND (departure_station_id = (SELECT get_my_station_id()))));

-- UPDATE
ALTER POLICY "chef_gare can update own station schedules" ON public.schedules
  USING ((((SELECT get_my_role()) = 'chef_gare'::text) AND (departure_station_id = (SELECT get_my_station_id()))))
  WITH CHECK ((((SELECT get_my_role()) = 'chef_gare'::text) AND (departure_station_id = (SELECT get_my_station_id()))));

-- UPDATE
ALTER POLICY "daf_update_schedules_for_breakdowns" ON public.schedules
  USING ((EXISTS ( SELECT 1 FROM users u WHERE ((u.id = (SELECT auth.uid())) AND (u.role = 'daf'::text)))))
  WITH CHECK ((EXISTS ( SELECT 1 FROM users u WHERE ((u.id = (SELECT auth.uid())) AND (u.role = 'daf'::text)))));

-- ===== users =====
-- SELECT
ALTER POLICY "Agent carburant can select all drivers" ON public.users
  USING ((((SELECT get_my_role_carburant()) = 'carburant'::text) AND (role = 'chauffeur'::text)));

-- SELECT
ALTER POLICY "agent_colis_read_other_colis_agents" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = ANY (ARRAY['agent_colis'::text, 'superviseur_colis'::text])) AND (role = ANY (ARRAY['agent_colis'::text, 'superviseur_colis'::text]))));

-- SELECT
ALTER POLICY "agent_colis_select_chauffeurs" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = ANY (ARRAY['agent_colis'::text, 'superviseur_colis'::text])) AND (role = 'chauffeur'::text)));

-- SELECT
ALTER POLICY "agent_resa_select_clients" ON public.users
  USING ((((SELECT get_my_role()) = ANY (ARRAY['agent_reservation'::text, 'admin'::text])) AND (role = 'client'::text)));

-- UPDATE
ALTER POLICY "agent_resa_update_clients" ON public.users
  USING ((((SELECT get_my_role()) = ANY (ARRAY['agent_reservation'::text, 'admin'::text])) AND (role = 'client'::text)))
  WITH CHECK ((((SELECT get_my_role()) = ANY (ARRAY['agent_reservation'::text, 'admin'::text])) AND (role = 'client'::text)));

-- SELECT
ALTER POLICY "gerant_principal_select_mecaniciens" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gerant_principal'::text) AND (role = 'mecanicien'::text)));

-- INSERT
ALTER POLICY "gestionnaire_insert_company_chauffeurs" ON public.users
  WITH CHECK ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (role = 'chauffeur'::text) AND (company_id = (SELECT get_my_company_id()))));

-- SELECT
ALTER POLICY "gestionnaire_select_company_staff" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (role <> 'client'::text) AND (company_id = (SELECT get_my_company_id()))));

-- UPDATE
ALTER POLICY "gestionnaire_update_company_chauffeurs" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (role = 'chauffeur'::text) AND (company_id = (SELECT get_my_company_id()))))
  WITH CHECK ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'gestionnaire'::text) AND (role = 'chauffeur'::text) AND (company_id = (SELECT get_my_company_id()))));

-- SELECT
ALTER POLICY "logistique_select_chef_gare" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'logistique'::text) AND (role = 'chef_gare'::text)));

-- SELECT
ALTER POLICY "responsable_logistique_select_chef_gare" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = 'responsable_logistique'::text) AND (role = 'chef_gare'::text)));

-- INSERT
ALTER POLICY "rh_insert_personnel" ON public.users
  WITH CHECK ((((SELECT get_my_role()) = ANY (ARRAY['rh'::text, 'admin'::text])) AND (role <> ALL (ARRAY['admin'::text, 'daf'::text, 'client'::text]))));

-- UPDATE
ALTER POLICY "rh_update_personnel" ON public.users
  USING ((((SELECT get_my_role()) = 'rh'::text) AND (role <> ALL (ARRAY['admin'::text, 'daf'::text, 'client'::text]))))
  WITH CHECK ((((SELECT get_my_role()) = 'rh'::text) AND (role <> ALL (ARRAY['admin'::text, 'daf'::text, 'client'::text]))));

-- DELETE
ALTER POLICY "users_delete_admin" ON public.users
  USING (((SELECT get_my_role()) = 'admin'::text));

-- INSERT
ALTER POLICY "users_insert_admin" ON public.users
  WITH CHECK (((SELECT get_my_role()) = 'admin'::text));

-- SELECT
ALTER POLICY "users_select_admin_daf" ON public.users
  USING (((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = ANY (ARRAY['admin'::text, 'daf'::text, 'dg'::text])));

-- SELECT
ALTER POLICY "users_select_own" ON public.users
  USING ((id = (SELECT auth.uid())));

-- SELECT
ALTER POLICY "users_select_staff" ON public.users
  USING ((((((SELECT auth.jwt()) -> 'app_metadata'::text) ->> 'role'::text) = ANY (ARRAY['comptable'::text, 'planificateur'::text, 'chef_garage'::text, 'guichetier'::text, 'chef_gare'::text, 'mecanicien'::text, 'pompiste'::text, 'rh'::text])) AND (role <> 'client'::text)));

-- UPDATE
ALTER POLICY "users_update_admin" ON public.users
  USING (((SELECT get_my_role()) = 'admin'::text))
  WITH CHECK (((SELECT get_my_role()) = 'admin'::text));

-- UPDATE
ALTER POLICY "users_update_own" ON public.users
  USING ((id = (SELECT auth.uid())))
  WITH CHECK ((id = (SELECT auth.uid())));

