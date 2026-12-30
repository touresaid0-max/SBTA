/*
# Rapports détaillés voyage : un gestionnaire autorisé voit toutes les sociétés (30/12/2026)

Demande : l'administrateur peut permettre à un gestionnaire de voir les montants de toutes les
sociétés, comme le DAF, UNIQUEMENT dans « Rapports détaillés voyage ».

1. gestionnaire_voyage_report_access : une ligne = un gestionnaire autorisé (par qui, quand).
   Table à part et non une colonne de users : chacun peut modifier sa propre ligne de users
   (policy users_update_own) et aurait pu se donner l'autorisation. Ici, lecture seulement (la
   sienne, ou toutes pour l'admin) ; aucune écriture directe.
2. set_gestionnaire_voyage_all_companies(p_user_id, p_enabled) : réservée à l'admin ; inscrit
   l'autorisation ou son retrait au journal d'activité.
3. can_see_all_voyages() : vrai pour un gestionnaire autorisé.
4. get_gestionnaire_voyage_report : toutes les sociétés pour un gestionnaire autorisé ; sinon,
   comme avant, sa société et ses filiales.
5. get_daf_active_stations (liste des gares du rapport) : ouverte aussi au gestionnaire autorisé.

Les autres écrans du gestionnaire ne lisent pas cette autorisation : ils ne changent pas.
Aucune donnée existante modifiée.
*/

CREATE TABLE IF NOT EXISTS public.gestionnaire_voyage_report_access (
  user_id    uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  granted_by uuid,
  granted_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.gestionnaire_voyage_report_access ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gestionnaire_voyage_report_access FROM anon, authenticated;
GRANT SELECT ON public.gestionnaire_voyage_report_access TO authenticated;
GRANT ALL ON public.gestionnaire_voyage_report_access TO service_role;

DROP POLICY IF EXISTS gestionnaire_voyage_report_access_select ON public.gestionnaire_voyage_report_access;
CREATE POLICY gestionnaire_voyage_report_access_select ON public.gestionnaire_voyage_report_access
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT public.get_user_role()) = 'admin');

CREATE OR REPLACE FUNCTION public.can_see_all_voyages()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM gestionnaire_voyage_report_access a
    JOIN users u ON u.id = a.user_id
    WHERE a.user_id = auth.uid() AND u.role = 'gestionnaire');
$function$;
REVOKE ALL ON FUNCTION public.can_see_all_voyages() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_see_all_voyages() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.set_gestionnaire_voyage_all_companies(p_user_id uuid, p_enabled boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_changed integer;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Seul un administrateur peut donner cette autorisation' USING ERRCODE = '42501';
  END IF;

  IF coalesce(p_enabled, false) THEN
    IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id AND role = 'gestionnaire') THEN
      RAISE EXCEPTION 'Cette autorisation est réservée aux gestionnaires';
    END IF;
    INSERT INTO gestionnaire_voyage_report_access (user_id, granted_by)
    VALUES (p_user_id, auth.uid())
    ON CONFLICT (user_id) DO NOTHING;
  ELSE
    DELETE FROM gestionnaire_voyage_report_access WHERE user_id = p_user_id;
  END IF;
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  -- Only a real change is written in the journal (the form sends the value at each save)
  IF v_changed > 0 THEN
    INSERT INTO activity_logs (user_id, target_id, target_type, action, description)
    VALUES (auth.uid(), p_user_id, 'user', 'voyage_report_access',
      CASE WHEN p_enabled THEN 'Rapports détaillés voyage : toutes les sociétés autorisées'
           ELSE 'Rapports détaillés voyage : autorisation « toutes les sociétés » retirée' END);
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.set_gestionnaire_voyage_all_companies(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_gestionnaire_voyage_all_companies(uuid, boolean) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_gestionnaire_voyage_report(p_from date, p_to date)
 RETURNS TABLE(schedule_id uuid, departure_datetime timestamp with time zone, departure_number integer, status text, route_id uuid, route_name text, station_id uuid, station_name text, arrival_station_name text, counter_id uuid, counter_number text, bus_id uuid, bus_registration text, company_id uuid, company_name text, capacity integer, seats_sold integer, tickets_amount numeric, baggage_count integer, baggage_amount numeric, ramassage_amount numeric, exp_ration numeric, exp_carburant numeric, exp_peage numeric, exp_autres numeric, share_role text, seat_from integer, seat_to integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
DECLARE
  v_company   uuid;
  v_companies uuid[];
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'gestionnaire' THEN
    RAISE EXCEPTION 'Rapport réservé au gestionnaire' USING ERRCODE = '42501';
  END IF;

  -- Allowed by the admin (30/12/2026): every company, same rows as the DAF
  IF public.can_see_all_voyages() THEN
    RETURN QUERY SELECT * FROM public.voyage_report_rows(p_from, p_to, NULL);
    RETURN;
  END IF;

  v_company := public.get_gestionnaire_company_id();
  IF v_company IS NULL THEN
    RETURN;
  END IF;
  v_companies := array_append(coalesce(ARRAY(SELECT public.get_subsidiary_ids(v_company)), '{}'::uuid[]), v_company);

  RETURN QUERY SELECT * FROM public.voyage_report_rows(p_from, p_to, v_companies);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_daf_active_stations(p_from date, p_to date)
 RETURNS TABLE(station_id uuid, station_name text, last_login timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
BEGIN
  IF NOT (public.is_daf_user() OR coalesce(public.get_user_role(), '') IN ('daf', 'dg', 'admin')
          OR public.can_see_all_voyages()
          OR session_user = 'postgres') THEN
    RAISE EXCEPTION 'Réservé au DAF, au DG et à l''administrateur' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT st.id, st.name::text, max(us.logged_in_at)
  FROM user_sessions us
  JOIN stations st ON st.id = us.station_id
  WHERE us.logged_in_at >= p_from::timestamptz
    AND us.logged_in_at < (p_to + 1)::timestamptz
  GROUP BY st.id, st.name
  ORDER BY st.name;
END;
$function$;

NOTIFY pgrst, 'reload schema';
