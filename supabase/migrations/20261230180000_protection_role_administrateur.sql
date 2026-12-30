/*
# Un compte ne peut plus se donner le rôle d'administrateur (30/12/2026)

Constat (essai annulé sur la base de test) : la règle users_update_own laisse chacun modifier toute
sa ligne de users, y compris role, station_id, company_id et status. Un compte connecté pouvait donc
devenir administrateur sans passer par l'application. Deux autres chemins menaient au même résultat :
- employees.role, lu en premier par get_my_role() : le RH peut modifier toutes les fiches, la sienne
  comprise ;
- user_metadata, que chacun peut modifier pour lui-même, lu en dernier par get_my_role().

Correction. Les règles RLS restent actives et inchangées.
1. protect_user_rights (users) : par l'application ou l'API, un non-administrateur
   - ne change le rôle de personne ;
   - ne change pas ses propres droits : société, gare, statut, paie, réglages de poste…
   Restent permis : son nom, son téléphone, sa photo, sa présence ; la gare du guichet qui lui est
   affecté (connexion au guichet) ; accepter son invitation ; le repos obligatoire du chauffeur.
2. protect_employee_rights (employees) : un non-administrateur ne change ni rôle ni compte lié, et
   ne crée pas de fiche administrateur ou déjà liée à un compte.
3. get_my_role() ne lit plus user_metadata ; à défaut de fiche et de rôle de connexion : users.role.

Les fonctions du serveur (SECURITY DEFINER, service_role) font leurs propres contrôles et ne sont pas
concernées : changement de société du gestionnaire, création de compte, activation des chauffeurs…
Le nom des déclencheurs commence par « a_ » : ils passent avant les autres et ne voient que ce que
l'appelant a envoyé.

Aucune donnée modifiée.
*/

CREATE OR REPLACE FUNCTION public.protect_user_rights()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER   -- current_user must stay the caller: « authenticated » through the API
 SET search_path TO 'public'
AS $function$
DECLARE
  v_field text;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') OR public.get_user_role() = 'admin' THEN
    RETURN NEW;
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'Seul un administrateur peut changer un rôle' USING ERRCODE = '42501';
  END IF;

  IF OLD.id IS DISTINCT FROM auth.uid() THEN
    RETURN NEW;   -- someone else's row: the RLS policies decide (RH, gestionnaire, réservation)
  END IF;

  -- One's own row: the fields that give rights or set the pay
  SELECT n.key INTO v_field
  FROM jsonb_each(to_jsonb(NEW)) n
  JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
  WHERE n.value IS DISTINCT FROM o.value
    AND n.key = ANY (ARRAY[
      'id', 'auth_user_id', 'company_id', 'organization_id', 'is_active', 'account_status', 'employee_status',
      'employee_id', 'is_self_registered', 'created_by', 'suspended_at', 'suspended_by',
      'deactivated_at', 'deactivated_by', 'deletion_requested_at', 'deletion_requested_by',
      'salary', 'daily_rate', 'contract_type', 'contract_nature', 'contract_url', 'hire_date',
      'days_worked_this_month', 'current_month_earnings', 'bus_id', 'assigned_route_id',
      'technician_type_id', 'colis_direction', 'is_gp_assistant', 'assistance_gp',
      'tpe_pos_enabled', 'tpe_mode', 'tpe_counter_id'])
  LIMIT 1;
  IF v_field IS NOT NULL THEN
    RAISE EXCEPTION 'Vous ne pouvez pas modifier vous-même ce réglage de votre compte (%)', v_field
      USING ERRCODE = '42501';
  END IF;

  -- The e-mail of an employee goes with his login: changed by the admin (update-user-email)
  IF NEW.email IS DISTINCT FROM OLD.email AND OLD.role IS DISTINCT FROM 'client' THEN
    RAISE EXCEPTION 'Seul un administrateur peut changer l''e-mail d''un compte' USING ERRCODE = '42501';
  END IF;

  -- The station: only the one of the guichet assigned to him (POS login, 16/12/2026)
  IF NEW.station_id IS DISTINCT FROM OLD.station_id
     AND NOT EXISTS (SELECT 1 FROM counters c
                     WHERE c.assigned_user_id = auth.uid() AND c.is_active AND c.station_id = NEW.station_id) THEN
    RAISE EXCEPTION 'Seul un administrateur peut changer la gare d''un compte' USING ERRCODE = '42501';
  END IF;

  -- The status: accept one's invitation, or the driver's compulsory rest; never leave a suspension
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT (OLD.status = 'pending_confirmation' AND NEW.status = 'active')
     AND NOT (OLD.status = 'active' AND NEW.status = 'repos_obligatoire' AND OLD.role = 'chauffeur') THEN
    RAISE EXCEPTION 'Seul un administrateur peut changer le statut d''un compte' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS a_protect_user_rights ON public.users;
CREATE TRIGGER a_protect_user_rights BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.protect_user_rights();

CREATE OR REPLACE FUNCTION public.protect_employee_rights()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') OR public.get_user_role() = 'admin' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.role IN ('admin', 'super_admin') OR NEW.auth_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'Seul un administrateur peut créer cette fiche' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.role IS DISTINCT FROM OLD.role OR NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id THEN
    RAISE EXCEPTION 'Seul un administrateur peut changer un rôle ou le compte lié à une fiche' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS a_protect_employee_rights ON public.employees;
CREATE TRIGGER a_protect_employee_rights BEFORE INSERT OR UPDATE ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.protect_employee_rights();

-- user_metadata is written by the user himself: never a source of rights
CREATE OR REPLACE FUNCTION public.get_my_role()
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
SELECT COALESCE(
(SELECT role FROM public.employees WHERE auth_user_id = auth.uid() LIMIT 1),
auth.jwt() -> 'app_metadata' ->> 'role',
(SELECT role FROM public.users WHERE id = auth.uid() LIMIT 1)
);
$function$;
