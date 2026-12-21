/*
  Codes courrier par destination (21/12/2026).

  Depuis le 11/12, le code courrier était : code agence de la gare de départ + numéro du poste +
  numéro qui se suit pour toutes les destinations mélangées (Koumassi : 1710006 Bondoukou,
  1710007 Abengourou, 1710008 Divo…). À l'arrivée, une gare ne pouvait plus voir qu'un colis
  manquait. Le code devient :
    code agence de la gare de départ + code agence de la gare d'arrivée (2 chiffres)
    + numéro du poste (1 chiffre) + numéro qui se suit pour cette destination (3 chiffres au moins)
  ex. Koumassi (17) → Abengourou (27), poste 1 : 17271001, 17271002…
  Le poste fabrique ses codes lui-même, en ligne ou non. Cette fonction lui rend, pour chaque
  destination, le dernier numéro déjà sur le serveur (poste réinstallé, navigateur vidé).
  Aucune donnée n'est modifiée ; les codes déjà donnés ne changent pas.
*/
CREATE OR REPLACE FUNCTION public.parcel_post_destination_sequences(p_post_id uuid)
RETURNS TABLE (dest_code text, last_seq integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  v_agency text;
  v_post   integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Utilisateur non authentifié';
  END IF;
  SELECT pp.agency_code, pp.post_number INTO v_agency, v_post FROM public.parcel_posts pp WHERE pp.id = p_post_id;
  IF v_agency IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT substr(p.parcel_code, length(v_agency) + 1, 2) AS dest_code,
         max(substr(p.parcel_code, length(v_agency) + 4)::integer) AS last_seq
  FROM public.parcels p
  WHERE p.parcel_code ~ ('^' || v_agency || '[0-9]{2}' || v_post::text || '[0-9]{3,8}$')
  GROUP BY 1;
END;
$$;

REVOKE ALL ON FUNCTION public.parcel_post_destination_sequences(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.parcel_post_destination_sequences(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
