/*
# Codes courrier par agent, réglés dans Admin › Gares (11/12/2026)

## Besoin
Dans une gare où plusieurs agents courrier travaillent, on doit savoir qui a fait quoi en lisant
le code du courrier. L'administrateur règle pour chaque agent de la gare un chiffre de 1 à 9 :
ses courriers sont numérotés code agence + ce chiffre + numéro (gare 15, agent 2 : 1520001…),
quel que soit le PC sur lequel il travaille.

## Changements
1. station_agents.parcel_post_number (1 à 9, facultatif) : le chiffre de l'agent dans la gare ;
   deux agents d'une même gare n'ont jamais le même (index unique).
2. parcel_posts.agent_id : le poste appartient à cet agent (et non à un PC).
3. register_parcel_post(p_station_id, p_post_id) renvoie en plus is_agent :
   - agent avec un chiffre réglé : son poste (créé ou repris), quel que soit le PC ;
   - sinon (« auto ») : le numéro du PC, comme avant, mais jamais un chiffre réservé à un agent
     de la gare (un PC qui l'avait reçoit un autre numéro libre).
   Le numéro suivant repart du plus grand code de ce poste déjà sur le serveur : pas de doublon
   quand l'agent change de PC (sauf deux PC du même agent en même temps sans réseau).

## Sécurité
Colonnes ajoutées sans valeur par défaut gênante ; aucune donnée existante modifiée ni supprimée.
La fonction reste SECURITY DEFINER, réservée aux utilisateurs connectés. Aucune règle d'accès
(RLS) modifiée : l'administrateur règle les chiffres comme il règle déjà les agents de la gare.
*/

ALTER TABLE public.station_agents ADD COLUMN IF NOT EXISTS parcel_post_number integer;
ALTER TABLE public.station_agents DROP CONSTRAINT IF EXISTS station_agents_parcel_post_number_check;
ALTER TABLE public.station_agents ADD CONSTRAINT station_agents_parcel_post_number_check
  CHECK (parcel_post_number IS NULL OR parcel_post_number BETWEEN 1 AND 9);
CREATE UNIQUE INDEX IF NOT EXISTS station_agents_unique_parcel_post
  ON public.station_agents (station_id, parcel_post_number) WHERE parcel_post_number IS NOT NULL;

ALTER TABLE public.parcel_posts ADD COLUMN IF NOT EXISTS agent_id uuid;

DROP FUNCTION IF EXISTS public.register_parcel_post(uuid, uuid);
CREATE FUNCTION public.register_parcel_post(p_station_id uuid, p_post_id uuid DEFAULT NULL)
RETURNS TABLE (post_id uuid, agency_code text, post_number integer, last_sequence integer, is_agent boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
#variable_conflict use_column
DECLARE
  v_agency   text;
  v_assigned integer;
  v_post     public.parcel_posts%ROWTYPE;
  v_number   integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Utilisateur non authentifié';
  END IF;
  v_agency := public.station_parcel_agency_code(p_station_id);
  -- Un seul enregistrement à la fois par code agence : deux postes n'ont jamais le même numéro
  PERFORM pg_advisory_xact_lock(hashtext('parcel_posts:' || v_agency));

  -- 1. L'agent connecté a un chiffre réglé dans cette gare : son poste, quel que soit le PC
  SELECT sa.parcel_post_number INTO v_assigned
  FROM public.station_agents sa
  WHERE sa.station_id = p_station_id AND sa.agent_id = auth.uid();
  IF v_assigned IS NOT NULL THEN
    SELECT * INTO v_post FROM public.parcel_posts pp WHERE pp.agency_code = v_agency AND pp.post_number = v_assigned;
    IF v_post.id IS NULL THEN
      INSERT INTO public.parcel_posts (station_id, agency_code, post_number, registered_by, agent_id)
      VALUES (p_station_id, v_agency, v_assigned, auth.uid(), auth.uid())
      RETURNING * INTO v_post;
    ELSE
      UPDATE public.parcel_posts SET agent_id = auth.uid(), station_id = p_station_id, last_seen_at = now()
      WHERE id = v_post.id RETURNING * INTO v_post;
    END IF;
    RETURN QUERY SELECT v_post.id, v_post.agency_code, v_post.post_number,
                        public.parcel_post_last_sequence(v_post.agency_code, v_post.post_number), true;
    RETURN;
  END IF;

  -- 2. « auto » : le numéro du PC, gardé s'il n'est ni à un agent ni réservé à un agent de la gare
  IF p_post_id IS NOT NULL THEN
    SELECT * INTO v_post FROM public.parcel_posts pp
    WHERE pp.id = p_post_id AND pp.station_id = p_station_id AND pp.agency_code = v_agency
      AND pp.agent_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.station_agents sa
                      WHERE sa.station_id = p_station_id AND sa.parcel_post_number = pp.post_number);
  END IF;
  IF v_post.id IS NULL THEN
    SELECT min(n) INTO v_number
    FROM generate_series(1, 9) AS n
    WHERE NOT EXISTS (SELECT 1 FROM public.parcel_posts pp WHERE pp.agency_code = v_agency AND pp.post_number = n)
      AND NOT EXISTS (SELECT 1 FROM public.station_agents sa WHERE sa.station_id = p_station_id AND sa.parcel_post_number = n);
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
                      public.parcel_post_last_sequence(v_post.agency_code, v_post.post_number), false;
END;
$$;
REVOKE ALL ON FUNCTION public.register_parcel_post(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_parcel_post(uuid, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
