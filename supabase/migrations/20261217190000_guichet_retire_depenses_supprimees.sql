/*
  Guichet : une dépense supprimée sur le serveur est retirée du poste (17/12/2026).

  Problème : une dépense supprimée par une demande de modification validée disparaissait du
  serveur, mais le guichet la gardait sur son poste et l'imprimait toujours sur le bordereau
  (Attécoubé, départ Attécoubé – Odienné du 17/12, car AA-146-GL-01 : rations 6 000 et péages
  7 000 saisis sur le mauvais départ, supprimés, encore sur le bordereau).

  Correction : pos_existing_ids sait aussi confirmer les dépenses (« counter_charges »). Le guichet
  ne retire une dépense de son poste que si le serveur confirme qu'elle n'existe plus.
  Aucune donnée n'est modifiée.
*/
CREATE OR REPLACE FUNCTION public.pos_existing_ids(p_kind text, p_ids uuid[])
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Connexion requise';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN
    RETURN;
  END IF;
  IF cardinality(p_ids) > 2000 THEN
    RAISE EXCEPTION 'Trop d''identifiants en une fois';
  END IF;
  IF p_kind = 'reservations' THEN
    RETURN QUERY SELECT r.id FROM reservations r WHERE r.id = ANY (p_ids);
  ELSIF p_kind = 'schedules' THEN
    RETURN QUERY SELECT s.id FROM schedules s WHERE s.id = ANY (p_ids);
  ELSIF p_kind = 'counter_charges' THEN
    RETURN QUERY SELECT c.id FROM counter_charges c WHERE c.id = ANY (p_ids);
  ELSE
    RAISE EXCEPTION 'Type inconnu : %', p_kind;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.pos_existing_ids(text, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_existing_ids(text, uuid[]) TO authenticated;

NOTIFY pgrst, 'reload schema';
