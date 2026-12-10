/*
# Codes courrier par poste : 7 chiffres au lieu de 8 (11/12/2026)

## Besoin
Le code d'un courrier fait par un poste avait 8 chiffres : code agence + n° de poste sur 2
chiffres + numéro (15010001). Demande : plus court, 7 chiffres.

## Règle
  code agence (2 chiffres) + n° de poste (1 chiffre, 1 à 9) + numéro (4 chiffres au moins)
  ex. ADJAME-AGBOVILLE (15), poste 1 : 1510001, 1510002… ; poste 2 : 1520001…
Au plus 9 postes par code agence. Les codes déjà imprimés gardent leur forme.

## Changements
- parcel_posts.post_number : 1 à 9 (au lieu de 1 à 99).
- register_parcel_post : premier numéro libre de 1 à 9.
- parcel_post_last_sequence : codes du poste sur 1 chiffre.

## Sécurité
Aucune politique RLS modifiée, aucune donnée supprimée. Droits des fonctions inchangés.
*/

ALTER TABLE public.parcel_posts DROP CONSTRAINT IF EXISTS parcel_posts_post_number_check;
ALTER TABLE public.parcel_posts ADD CONSTRAINT parcel_posts_post_number_check CHECK (post_number BETWEEN 1 AND 9);

CREATE OR REPLACE FUNCTION public.parcel_post_last_sequence(p_agency_code text, p_post_number integer)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT coalesce(max(substr(p.parcel_code, length(p_agency_code) + 2)::integer), 0)
  FROM public.parcels p
  WHERE p.parcel_code ~ ('^' || p_agency_code || p_post_number::text || '[0-9]{4,9}$')
    AND length(p.parcel_code) BETWEEN length(p_agency_code) + 5 AND length(p_agency_code) + 10;
$$;
REVOKE ALL ON FUNCTION public.parcel_post_last_sequence(text, integer) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.register_parcel_post(p_station_id uuid, p_post_id uuid DEFAULT NULL)
RETURNS TABLE (post_id uuid, agency_code text, post_number integer, last_sequence integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  v_agency text;
  v_post   public.parcel_posts%ROWTYPE;
  v_number integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Utilisateur non authentifié';
  END IF;
  v_agency := public.station_parcel_agency_code(p_station_id);

  IF p_post_id IS NOT NULL THEN
    SELECT * INTO v_post FROM public.parcel_posts pp
    WHERE pp.id = p_post_id AND pp.station_id = p_station_id AND pp.agency_code = v_agency;
  END IF;

  IF v_post.id IS NULL THEN
    -- Un seul enregistrement à la fois par code agence : deux postes n'ont jamais le même numéro
    PERFORM pg_advisory_xact_lock(hashtext('parcel_posts:' || v_agency));
    SELECT min(n) INTO v_number
    FROM generate_series(1, 9) AS n
    WHERE NOT EXISTS (SELECT 1 FROM public.parcel_posts pp WHERE pp.agency_code = v_agency AND pp.post_number = n);
    IF v_number IS NULL THEN
      RAISE EXCEPTION 'Plus de numéro de poste libre pour le code agence % (9 postes) : libérez un poste qui ne sert plus', v_agency;
    END IF;
    INSERT INTO public.parcel_posts (station_id, agency_code, post_number, registered_by)
    VALUES (p_station_id, v_agency, v_number, auth.uid())
    RETURNING * INTO v_post;
  ELSE
    UPDATE public.parcel_posts SET last_seen_at = now() WHERE id = v_post.id;
  END IF;

  RETURN QUERY SELECT v_post.id, v_post.agency_code, v_post.post_number,
                      public.parcel_post_last_sequence(v_post.agency_code, v_post.post_number);
END;
$$;
REVOKE ALL ON FUNCTION public.register_parcel_post(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_parcel_post(uuid, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
