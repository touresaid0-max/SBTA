/*
# Codes courrier par poste + retrait avant l'arrivée du courrier sur le serveur (11/12/2026)

## Besoin
Les gares doivent imprimer le vrai code du courrier même sans connexion (ticket du client et
ticket collé sur le colis), sans code « H » et sans marge à deviner, et tout doit être relié au
serveur au retour de la connexion. À la gare d'arrivée, le client doit pouvoir retirer son colis
avec son ticket même si le courrier n'est pas encore sur le serveur (gare de départ sans réseau).

## Règle des codes
Chaque poste (navigateur d'un PC) qui enregistre du courrier reçoit une fois, en ligne, un numéro
de poste dans sa gare (01 à 99). Il fabrique ensuite lui-même ses codes, avec ou sans connexion :
  code agence + numéro de poste sur 2 chiffres + numéro qui se suit (4 chiffres au moins)
  ex. ADJAME-AGBOVILLE (15), poste 01 : 15010001, 15010002… ; poste 02 : 15020001…
Deux postes n'ont jamais le même numéro de poste dans une gare : leurs codes ne peuvent pas se
rencontrer. Aucun numéro n'est réservé ni perdu. Le déclencheur garde le code fourni (inchangé).
Les courriers déjà enregistrés gardent leur code (6 chiffres ou « H »).

## Retrait avant l'arrivée
record_early_withdrawal : la gare d'arrivée enregistre le retrait d'un code inconnu du serveur.
Quand le courrier arrive (envoyé par la gare de départ), il est enregistré directement « Retiré »
avec les informations du retrait ; les changements de statut envoyés ensuite par la gare de départ
(mis en paquet, expédié) ne le font plus revenir en arrière. Si le courrier est déjà sur le
serveur, le retrait lui est appliqué tout de suite. Un courrier destiné à une autre gare n'est
pas marqué retiré : le retrait est gardé avec la mention « autre gare » pour vérification.

## Sécurité
Tables nouvelles avec RLS activée sans politique : lues et écrites seulement par les fonctions
ci-dessous (SECURITY DEFINER), exécutables par les utilisateurs connectés ; le retrait est réservé
aux rôles du courrier. reserve_parcel_codes (numéros réservés d'avance, déjà retirée le
10/11/2026 et revenue depuis) est supprimée : plus aucun poste ne réserve de numéros.
Aucune politique RLS existante modifiée, aucune donnée existante modifiée ni supprimée.
*/

-- 1. Postes qui enregistrent du courrier
CREATE TABLE IF NOT EXISTS public.parcel_posts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id    uuid NOT NULL REFERENCES public.stations(id) ON DELETE CASCADE,
  agency_code   text NOT NULL,
  post_number   integer NOT NULL CHECK (post_number BETWEEN 1 AND 99),
  registered_by uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agency_code, post_number)
);
ALTER TABLE public.parcel_posts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.parcel_posts FROM anon, authenticated;

-- Plus grand numéro déjà utilisé par un poste (codes envoyés au serveur)
CREATE OR REPLACE FUNCTION public.parcel_post_last_sequence(p_agency_code text, p_post_number integer)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT coalesce(max(substr(p.parcel_code, length(p_agency_code) + 3)::integer), 0)
  FROM public.parcels p
  WHERE p.parcel_code ~ ('^' || p_agency_code || lpad(p_post_number::text, 2, '0') || '[0-9]{4,9}$');
$$;
REVOKE ALL ON FUNCTION public.parcel_post_last_sequence(text, integer) FROM PUBLIC, anon, authenticated;

-- 2. Numéro de poste d'un navigateur : le même s'il est déjà connu pour la gare, sinon le premier libre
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
    FROM generate_series(1, 99) AS n
    WHERE NOT EXISTS (SELECT 1 FROM public.parcel_posts pp WHERE pp.agency_code = v_agency AND pp.post_number = n);
    IF v_number IS NULL THEN
      RAISE EXCEPTION 'Plus de numéro de poste libre pour le code agence % (99 postes)', v_agency;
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

-- 3. Retraits enregistrés avant que le courrier soit sur le serveur
CREATE TABLE IF NOT EXISTS public.parcel_early_withdrawals (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parcel_code              text NOT NULL UNIQUE,
  station_id               uuid REFERENCES public.stations(id),
  delivery_recipient_name  text,
  delivery_recipient_phone text,
  delivery_id_type         text CHECK (delivery_id_type IS NULL OR delivery_id_type IN ('cni', 'phone', 'name')),
  delivery_id_number       text,
  withdrawn_at             timestamptz NOT NULL DEFAULT now(),
  withdrawn_by             uuid,
  withdrawn_by_name        text,
  matched_parcel_id        uuid REFERENCES public.parcels(id) ON DELETE SET NULL,
  matched_at               timestamptz,
  other_station            boolean NOT NULL DEFAULT false,
  created_at               timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.parcel_early_withdrawals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.parcel_early_withdrawals FROM anon, authenticated;

-- 4. Retrait d'un code par la gare d'arrivée (en ligne, ou envoyé au retour de la connexion)
CREATE OR REPLACE FUNCTION public.record_early_withdrawal(
  p_parcel_code text,
  p_station_id uuid,
  p_recipient_name text,
  p_recipient_phone text,
  p_id_type text,
  p_id_number text,
  p_withdrawn_at timestamptz DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_code   text := upper(btrim(coalesce(p_parcel_code, '')));
  v_at     timestamptz := LEAST(coalesce(p_withdrawn_at, now()), now());
  v_parcel public.parcels%ROWTYPE;
  v_name   text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Utilisateur non authentifié';
  END IF;
  IF coalesce(public.get_user_role(), '') NOT IN ('agent_colis', 'guichetier', 'chef_gare', 'superviseur_colis', 'admin') THEN
    RAISE EXCEPTION 'Retrait réservé aux agents du courrier';
  END IF;
  IF v_code !~ '^[0-9A-Z]{6,12}$' THEN
    RAISE EXCEPTION 'Code courrier invalide : %', p_parcel_code;
  END IF;
  SELECT full_name INTO v_name FROM public.users WHERE id = auth.uid();

  SELECT * INTO v_parcel FROM public.parcels WHERE parcel_code = v_code;
  IF v_parcel.id IS NOT NULL THEN
    IF v_parcel.status = 'livre' THEN
      RETURN 'deja_retire';
    END IF;
    IF v_parcel.destination_station_id IS DISTINCT FROM p_station_id THEN
      RETURN 'autre_gare';
    END IF;
    UPDATE public.parcels SET
      status = 'livre',
      delivered_at = v_at,
      arrived_at = coalesce(arrived_at, v_at),
      delivery_recipient_name = nullif(btrim(p_recipient_name), ''),
      delivery_recipient_phone = nullif(btrim(p_recipient_phone), ''),
      delivery_id_type = p_id_type,
      delivery_id_number = nullif(btrim(p_id_number), ''),
      updated_at = now()
    WHERE id = v_parcel.id;
    -- Gardé aussi : les statuts envoyés plus tard par la gare de départ ne le font pas revenir en arrière
    INSERT INTO public.parcel_early_withdrawals (
      parcel_code, station_id, delivery_recipient_name, delivery_recipient_phone, delivery_id_type,
      delivery_id_number, withdrawn_at, withdrawn_by, withdrawn_by_name, matched_parcel_id, matched_at)
    VALUES (v_code, p_station_id, nullif(btrim(p_recipient_name), ''), nullif(btrim(p_recipient_phone), ''), p_id_type,
      nullif(btrim(p_id_number), ''), v_at, auth.uid(), v_name, v_parcel.id, now())
    ON CONFLICT (parcel_code) DO NOTHING;
    RETURN 'retire';
  END IF;

  INSERT INTO public.parcel_early_withdrawals (
    parcel_code, station_id, delivery_recipient_name, delivery_recipient_phone,
    delivery_id_type, delivery_id_number, withdrawn_at, withdrawn_by, withdrawn_by_name)
  VALUES (v_code, p_station_id, nullif(btrim(p_recipient_name), ''), nullif(btrim(p_recipient_phone), ''),
    p_id_type, nullif(btrim(p_id_number), ''), v_at, auth.uid(), v_name)
  ON CONFLICT (parcel_code) DO NOTHING;
  RETURN 'en_attente';
END;
$$;
REVOKE ALL ON FUNCTION public.record_early_withdrawal(text, uuid, text, text, text, text, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_early_withdrawal(text, uuid, text, text, text, text, timestamptz) TO authenticated;

-- 5. Courrier qui arrive sur le serveur alors que son retrait est déjà enregistré : « Retiré » d'emblée
--    (BEFORE INSERT, après trg_auto_fill_parcel_codes qui donne le code : ordre alphabétique)
CREATE OR REPLACE FUNCTION public.apply_early_withdrawal_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  w public.parcel_early_withdrawals%ROWTYPE;
BEGIN
  SELECT * INTO w FROM public.parcel_early_withdrawals
  WHERE parcel_code = NEW.parcel_code AND matched_parcel_id IS NULL;
  IF w.id IS NULL THEN
    RETURN NEW;
  END IF;
  IF w.station_id IS DISTINCT FROM NEW.destination_station_id THEN
    -- Retiré dans une autre gare que la destination du courrier : rien n'est changé, à vérifier
    UPDATE public.parcel_early_withdrawals SET other_station = true WHERE id = w.id;
    RETURN NEW;
  END IF;
  NEW.status                   := 'livre';
  NEW.arrived_at               := coalesce(NEW.arrived_at, w.withdrawn_at);
  NEW.delivered_at             := w.withdrawn_at;
  NEW.delivery_recipient_name  := w.delivery_recipient_name;
  NEW.delivery_recipient_phone := w.delivery_recipient_phone;
  NEW.delivery_id_type         := w.delivery_id_type;
  NEW.delivery_id_number       := w.delivery_id_number;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_early_withdrawal_on_insert ON public.parcels;
CREATE TRIGGER trg_early_withdrawal_on_insert
  BEFORE INSERT ON public.parcels
  FOR EACH ROW EXECUTE FUNCTION public.apply_early_withdrawal_on_insert();

-- Après l'enregistrement : retrait rattaché et ligne de suivi « remis au destinataire »
CREATE OR REPLACE FUNCTION public.link_early_withdrawal_after_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  w public.parcel_early_withdrawals%ROWTYPE;
BEGIN
  IF NEW.status <> 'livre' THEN
    RETURN NEW;
  END IF;
  UPDATE public.parcel_early_withdrawals SET matched_parcel_id = NEW.id, matched_at = now()
  WHERE parcel_code = NEW.parcel_code AND matched_parcel_id IS NULL AND NOT other_station
  RETURNING * INTO w;
  IF w.id IS NOT NULL THEN
    INSERT INTO public.parcel_tracking_events (parcel_id, event_type, description, station_id, performed_by, performer_name, event_at, metadata)
    VALUES (NEW.id, 'livre',
      'Colis remis au destinataire' || CASE WHEN w.withdrawn_by_name IS NOT NULL THEN ' par Agent ' || w.withdrawn_by_name ELSE '' END
        || ' (retrait enregistré avant l''arrivée du courrier sur le serveur)',
      w.station_id, w.withdrawn_by, w.withdrawn_by_name, w.withdrawn_at,
      jsonb_build_object('delivery_recipient_name', w.delivery_recipient_name, 'delivery_recipient_phone', w.delivery_recipient_phone,
                         'delivery_id_number', w.delivery_id_number, 'delivery_id_type', w.delivery_id_type, 'early_withdrawal', true));
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_early_withdrawal_link ON public.parcels;
CREATE TRIGGER trg_early_withdrawal_link
  AFTER INSERT ON public.parcels
  FOR EACH ROW EXECUTE FUNCTION public.link_early_withdrawal_after_insert();

-- 6. Courrier retiré avant son arrivée : les statuts envoyés ensuite par la gare de départ
--    (mis en paquet, expédié, arrivé) ne le font plus revenir en arrière
CREATE OR REPLACE FUNCTION public.keep_early_withdrawal_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF OLD.status = 'livre' AND NEW.status IN ('enregistre', 'mis_en_paquet', 'expedie', 'arrive')
     AND EXISTS (SELECT 1 FROM public.parcel_early_withdrawals WHERE matched_parcel_id = OLD.id) THEN
    NEW.status                   := OLD.status;
    NEW.delivered_at             := OLD.delivered_at;
    NEW.delivery_recipient_name  := OLD.delivery_recipient_name;
    NEW.delivery_recipient_phone := OLD.delivery_recipient_phone;
    NEW.delivery_id_type         := OLD.delivery_id_type;
    NEW.delivery_id_number       := OLD.delivery_id_number;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_keep_early_withdrawal_status ON public.parcels;
CREATE TRIGGER trg_keep_early_withdrawal_status
  BEFORE UPDATE ON public.parcels
  FOR EACH ROW EXECUTE FUNCTION public.keep_early_withdrawal_status();

-- 7. Plus de numéros réservés d'avance
DROP FUNCTION IF EXISTS public.reserve_parcel_codes(uuid, integer);

NOTIFY pgrst, 'reload schema';
