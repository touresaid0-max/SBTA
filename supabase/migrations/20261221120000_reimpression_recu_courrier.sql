/*
  Réimpression du reçu courrier autorisée par le superviseur (21/12/2026).

  L'agent courrier n'imprimait le reçu qu'une fois, à l'enregistrement : un reçu raté ou perdu ne
  pouvait plus être réimprimé par la gare. Comme pour les tickets de voyage :
  1. le superviseur courrier (ou l'admin) autorise la réimpression d'un courrier, avec un motif ;
  2. tout agent de la gare de départ du courrier (agent courrier, ou guichetier qui fait le
     courrier) le réimprime une fois, marqué « DUPLICATA » ; l'autorisation est alors utilisée.
  Les écritures passent uniquement par les fonctions ci-dessous.
*/

CREATE TABLE IF NOT EXISTS public.parcel_reprint_authorizations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parcel_id          uuid NOT NULL REFERENCES public.parcels(id) ON DELETE CASCADE,
  parcel_code        text NOT NULL,
  origin_station_id  uuid NOT NULL REFERENCES public.stations(id) ON DELETE CASCADE,
  reason             text NOT NULL,
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'used', 'revoked')),
  authorized_by      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  authorized_by_name text,
  authorized_at      timestamptz NOT NULL DEFAULT now(),
  used_by            uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  used_by_name       text,
  used_at            timestamptz
);

CREATE INDEX IF NOT EXISTS idx_parcel_reprint_station_status
  ON public.parcel_reprint_authorizations (origin_station_id, status);
-- Une seule autorisation en attente par courrier
CREATE UNIQUE INDEX IF NOT EXISTS uq_parcel_reprint_pending
  ON public.parcel_reprint_authorizations (parcel_id) WHERE status = 'pending';

ALTER TABLE public.parcel_reprint_authorizations ENABLE ROW LEVEL SECURITY;
-- Lecture seulement (règle ci-dessous) ; aucune écriture directe
REVOKE ALL ON public.parcel_reprint_authorizations FROM anon, authenticated;
GRANT SELECT ON public.parcel_reprint_authorizations TO authenticated;

-- L'utilisateur fait-il partie de cette gare ? (sa fiche, ou la liste des agents courrier de la gare)
CREATE OR REPLACE FUNCTION public.courier_user_at_station(p_station_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = auth.uid() AND u.station_id = p_station_id)
      OR EXISTS (SELECT 1 FROM station_agents sa WHERE sa.agent_id = auth.uid() AND sa.station_id = p_station_id);
$$;

DROP POLICY IF EXISTS "parcel_reprint_select" ON public.parcel_reprint_authorizations;
CREATE POLICY "parcel_reprint_select" ON public.parcel_reprint_authorizations
  FOR SELECT TO authenticated
  USING (
    (SELECT public.get_my_role()) IN ('admin', 'superviseur_colis')
    OR public.courier_user_at_station(origin_station_id)
  );

-- Superviseur courrier / admin : autoriser la réimpression d'un courrier
CREATE OR REPLACE FUNCTION public.authorize_parcel_reprint(p_parcel_id uuid, p_reason text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_code    text;
  v_station uuid;
  v_id      uuid;
BEGIN
  IF COALESCE(get_my_role(), '') NOT IN ('superviseur_colis', 'admin') THEN
    RETURN json_build_object('success', false, 'error', 'Réservé au superviseur courrier');
  END IF;
  IF length(trim(COALESCE(p_reason, ''))) < 3 THEN
    RETURN json_build_object('success', false, 'error', 'Indiquez le motif de la réimpression');
  END IF;

  SELECT p.parcel_code, p.origin_station_id INTO v_code, v_station FROM parcels p WHERE p.id = p_parcel_id;
  IF v_code IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Courrier introuvable');
  END IF;

  SELECT id INTO v_id FROM parcel_reprint_authorizations WHERE parcel_id = p_parcel_id AND status = 'pending';
  IF v_id IS NOT NULL THEN
    RETURN json_build_object('success', true, 'id', v_id, 'already_pending', true);
  END IF;

  INSERT INTO parcel_reprint_authorizations (parcel_id, parcel_code, origin_station_id, reason, authorized_by, authorized_by_name)
  VALUES (p_parcel_id, v_code, v_station, trim(p_reason), auth.uid(), (SELECT full_name FROM users WHERE id = auth.uid()))
  RETURNING id INTO v_id;
  RETURN json_build_object('success', true, 'id', v_id, 'already_pending', false);
END;
$$;

-- Superviseur courrier / admin : annuler une autorisation pas encore utilisée
CREATE OR REPLACE FUNCTION public.revoke_parcel_reprint(p_authorization_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF COALESCE(get_my_role(), '') NOT IN ('superviseur_colis', 'admin') THEN
    RETURN json_build_object('success', false, 'error', 'Réservé au superviseur courrier');
  END IF;
  UPDATE parcel_reprint_authorizations SET status = 'revoked'
  WHERE id = p_authorization_id AND status = 'pending';
  RETURN json_build_object('success', FOUND);
END;
$$;

-- Agent de la gare de départ : utiliser l'autorisation après la réimpression
CREATE OR REPLACE FUNCTION public.consume_parcel_reprint(p_authorization_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_station uuid;
BEGIN
  SELECT origin_station_id INTO v_station
  FROM parcel_reprint_authorizations WHERE id = p_authorization_id AND status = 'pending';
  IF v_station IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Autorisation déjà utilisée ou annulée');
  END IF;
  IF COALESCE(get_my_role(), '') NOT IN ('admin', 'superviseur_colis')
     AND NOT public.courier_user_at_station(v_station) THEN
    RETURN json_build_object('success', false, 'error', 'Ce courrier n''a pas été enregistré dans votre gare');
  END IF;
  UPDATE parcel_reprint_authorizations
  SET status = 'used', used_by = auth.uid(), used_at = now(),
      used_by_name = (SELECT full_name FROM users WHERE id = auth.uid())
  WHERE id = p_authorization_id AND status = 'pending';
  IF NOT FOUND THEN
    RETURN json_build_object('success', false, 'error', 'Autorisation déjà utilisée ou annulée');
  END IF;
  RETURN json_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.courier_user_at_station(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.authorize_parcel_reprint(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.revoke_parcel_reprint(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.consume_parcel_reprint(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_user_at_station(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.authorize_parcel_reprint(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_parcel_reprint(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.consume_parcel_reprint(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
