/*
  Rôle du compte de connexion aligné sur la fiche utilisateur (17/12/2026).

  Problème : les règles d'accès lisent le rôle du compte de connexion (auth.users,
  raw_app_meta_data ->> 'role'). Il n'est fixé qu'à la création du compte : changé ensuite dans
  Admin → Utilisateurs (public.users.role), il gardait l'ancien rôle. 8 guichetiers étaient encore
  « agent_colis », « chef_gare » ou sans rôle : leur lecture des fiches des agents était refusée et
  « VILLE DES » restait vide sur leurs reçus courrier.

  Correction :
  1. Les comptes décalés reprennent le rôle de leur fiche.
  2. Chaque changement de rôle de la fiche met aussi à jour le compte de connexion.
  Le nouveau rôle s'applique à la reconnexion (au plus une heure).
*/

-- 1. Les comptes déjà décalés
UPDATE auth.users au
SET raw_app_meta_data = coalesce(au.raw_app_meta_data, '{}'::jsonb) || jsonb_build_object('role', u.role),
    updated_at = now()
FROM public.users u
WHERE u.id = au.id
  AND u.role IS NOT NULL
  AND coalesce(au.raw_app_meta_data ->> 'role', '') IS DISTINCT FROM u.role;

-- 2. Les changements de rôle à venir
CREATE OR REPLACE FUNCTION public.fn_users_role_to_auth()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth'
AS $function$
BEGIN
  IF NEW.role IS NOT NULL THEN
    UPDATE auth.users
    SET raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || jsonb_build_object('role', NEW.role),
        updated_at = now()
    WHERE id = NEW.id
      AND coalesce(raw_app_meta_data ->> 'role', '') IS DISTINCT FROM NEW.role;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_users_role_to_auth() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_users_role_to_auth ON public.users;
CREATE TRIGGER trg_users_role_to_auth
  AFTER UPDATE OF role ON public.users
  FOR EACH ROW
  WHEN (OLD.role IS DISTINCT FROM NEW.role)
  EXECUTE FUNCTION public.fn_users_role_to_auth();
