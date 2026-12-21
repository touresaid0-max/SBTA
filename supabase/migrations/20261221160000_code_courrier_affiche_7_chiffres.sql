/*
  Code courrier affiché à 7 chiffres (21/12/2026).

  Le code enregistré reste : départ (2) + arrivée (2) + poste (1) + numéro (3) — ex. 17271005.
  Le chiffre du poste n'est plus affiché : reçus et écrans montrent départ + arrivée + numéro,
  ex. 1727005 (agents peu à l'aise avec la lecture : un code court, de longueur fixe).
  1. parcel_display_code(code) : le code affiché.
  2. Un numéro par trajet (départ → arrivée), commun à tous les postes de la gare, donné par le
     serveur quand le poste est en ligne : les codes affichés se suivent sans doublon.
     Le compteur suit aussi les codes faits hors ligne qui arrivent ensuite.
  3. parcel_post_destination_sequences : le dernier numéro de chaque trajet de la gare (tous
     postes), pour que le poste continue la suite hors ligne.
  4. Le code à 7 chiffres tapé est reconnu au scan d'arrivée et au retrait avant l'arrivée.
  Aucune donnée n'est modifiée ; les codes déjà donnés ne changent pas.
*/

-- 1. Code affiché : sans le chiffre du poste (codes de 8 chiffres et plus seulement)
CREATE OR REPLACE FUNCTION public.parcel_display_code(p_code text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' THEN substr(p_code, 1, 4) || substr(p_code, 6) ELSE p_code END;
$$;

-- 2. Numéro par trajet
CREATE TABLE IF NOT EXISTS public.parcel_route_counters (
  route       text PRIMARY KEY CHECK (route ~ '^[0-9]{4}$'),
  last_number integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.parcel_route_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.parcel_route_counters FROM anon, authenticated;

-- Dernier numéro déjà donné sur ce trajet (tous postes)
CREATE OR REPLACE FUNCTION public.parcel_route_last_number(p_route text)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT coalesce(max(substr(p.parcel_code, 6)::integer), 0)
  FROM public.parcels p
  WHERE p.parcel_code ~ ('^' || p_route || '[1-9][0-9]{3,8}$');
$$;

CREATE OR REPLACE FUNCTION public.next_parcel_route_number(p_origin text, p_dest text, p_min integer DEFAULT 1)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_route text := coalesce(p_origin, '') || coalesce(p_dest, '');
  v_n     integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Utilisateur non authentifié';
  END IF;
  IF v_route !~ '^[0-9]{4}$' THEN
    RAISE EXCEPTION 'Codes agence invalides : % / %', p_origin, p_dest;
  END IF;
  INSERT INTO parcel_route_counters (route, last_number)
  VALUES (v_route, public.parcel_route_last_number(v_route))
  ON CONFLICT (route) DO NOTHING;
  UPDATE parcel_route_counters
  SET last_number = greatest(last_number + 1, coalesce(p_min, 1)), updated_at = now()
  WHERE route = v_route
  RETURNING last_number INTO v_n;
  RETURN v_n;
END;
$$;

-- Le compteur suit les codes faits hors ligne qui arrivent sur le serveur
CREATE OR REPLACE FUNCTION public.follow_parcel_route_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' THEN
    INSERT INTO parcel_route_counters (route, last_number)
    VALUES (substr(NEW.parcel_code, 1, 4), substr(NEW.parcel_code, 6)::integer)
    ON CONFLICT (route) DO UPDATE
      SET last_number = greatest(parcel_route_counters.last_number, EXCLUDED.last_number), updated_at = now();
  END IF;
  RETURN NEW;
EXCEPTION WHEN others THEN
  RETURN NEW; -- jamais bloquer l'enregistrement d'un courrier
END;
$$;

DROP TRIGGER IF EXISTS trg_follow_parcel_route_number ON public.parcels;
CREATE TRIGGER trg_follow_parcel_route_number
  AFTER INSERT ON public.parcels
  FOR EACH ROW EXECUTE FUNCTION public.follow_parcel_route_number();

-- 3. Dernier numéro de chaque trajet de la gare du poste (tous postes de la gare)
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
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Utilisateur non authentifié';
  END IF;
  SELECT pp.agency_code INTO v_agency FROM public.parcel_posts pp WHERE pp.id = p_post_id;
  IF v_agency IS NULL OR v_agency !~ '^[0-9]{2}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT d.dest_code, max(d.n)::integer
  FROM (
    SELECT substr(p.parcel_code, 3, 2) AS dest_code, substr(p.parcel_code, 6)::integer AS n
    FROM public.parcels p
    WHERE p.parcel_code ~ ('^' || v_agency || '[0-9]{2}[1-9][0-9]{3,8}$')
    UNION ALL
    SELECT substr(c.route, 3, 2), c.last_number
    FROM public.parcel_route_counters c
    WHERE c.route LIKE v_agency || '__'
  ) d
  GROUP BY d.dest_code;
END;
$$;

-- 4a. Scan d'arrivée : le code complet (QR) ou le code à 7 chiffres tapé
CREATE OR REPLACE FUNCTION public.receive_parcel_by_qr(p_parcel_code text, p_station_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parcel       parcels%ROWTYPE;
  v_performer_id uuid := auth.uid();
  v_code         text := btrim(coalesce(p_parcel_code, ''));
  v_count        integer;
BEGIN
  SELECT * INTO v_parcel FROM parcels WHERE parcel_code = v_code LIMIT 1;

  -- Code affiché (7 chiffres, sans le poste) : le courrier de cette gare qui l'a
  IF NOT FOUND AND v_code ~ '^[0-9]{7,11}$' THEN
    SELECT count(*) INTO v_count FROM parcels
    WHERE destination_station_id = p_station_id AND status <> 'livre'
      AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND public.parcel_display_code(parcel_code) = v_code;
    IF v_count > 1 THEN
      RETURN jsonb_build_object('success', false, 'code', 'ambiguous',
        'message', 'Plusieurs courriers ont ce code : scannez le QR code du colis.', 'parcel_id', null);
    END IF;
    SELECT * INTO v_parcel FROM parcels
    WHERE destination_station_id = p_station_id AND status <> 'livre'
      AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND public.parcel_display_code(parcel_code) = v_code
    LIMIT 1;
  END IF;

  IF v_parcel.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'not_found',
      'message', 'QR Code invalide ou colis introuvable.', 'parcel_id', null);
  END IF;
  IF v_parcel.status = 'arrive' THEN
    RETURN jsonb_build_object('success', false, 'code', 'already_arrived',
      'message', 'Ce colis a déjà été réceptionné.', 'parcel_id', v_parcel.id);
  END IF;
  IF v_parcel.status = 'livre' THEN
    RETURN jsonb_build_object('success', false, 'code', 'already_delivered',
      'message', 'Ce colis a déjà été livré au client.', 'parcel_id', v_parcel.id);
  END IF;
  IF v_parcel.status NOT IN ('expedie', 'mis_en_paquet', 'enregistre') THEN
    RETURN jsonb_build_object('success', false, 'code', 'invalid_status',
      'message', 'Ce colis ne peut pas être réceptionné dans son état actuel.', 'parcel_id', v_parcel.id);
  END IF;
  IF v_parcel.destination_station_id IS DISTINCT FROM p_station_id THEN
    RETURN jsonb_build_object('success', false, 'code', 'wrong_station',
      'message', 'Ce colis n''est pas destiné à votre gare.', 'parcel_id', v_parcel.id);
  END IF;

  UPDATE parcels SET status = 'arrive', arrived_at = now(), arrived_by = v_performer_id
  WHERE id = v_parcel.id;

  RETURN jsonb_build_object('success', true, 'code', 'ok',
    'message', 'Colis réceptionné avec succès.', 'parcel_id', v_parcel.id);
END;
$$;
GRANT EXECUTE ON FUNCTION public.receive_parcel_by_qr(text, uuid) TO authenticated;

-- 4b. Retrait avant l'arrivée : le code à 7 chiffres tapé retrouve le courrier de la gare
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
  -- Code affiché (sans le poste) : le seul courrier de cette gare, pas encore retiré, qui l'a
  IF v_parcel.id IS NULL AND v_code ~ '^[0-9]{7,11}$' THEN
    IF (SELECT count(*) FROM public.parcels
        WHERE destination_station_id = p_station_id AND status <> 'livre'
          AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND public.parcel_display_code(parcel_code) = v_code) = 1 THEN
      SELECT * INTO v_parcel FROM public.parcels
      WHERE destination_station_id = p_station_id AND status <> 'livre'
        AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND public.parcel_display_code(parcel_code) = v_code;
      v_code := v_parcel.parcel_code;
    END IF;
  END IF;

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

-- 4c. Courrier qui arrive sur le serveur après un retrait tapé avec le code affiché (7 chiffres)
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
  IF w.id IS NULL AND NEW.parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' THEN
    SELECT * INTO w FROM public.parcel_early_withdrawals
    WHERE parcel_code = public.parcel_display_code(NEW.parcel_code) AND matched_parcel_id IS NULL
      AND station_id = NEW.destination_station_id
    ORDER BY withdrawn_at LIMIT 1;
  END IF;
  IF w.id IS NULL THEN
    RETURN NEW;
  END IF;
  IF w.station_id IS DISTINCT FROM NEW.destination_station_id THEN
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
  WHERE id = (
    SELECT e.id FROM public.parcel_early_withdrawals e
    WHERE e.matched_parcel_id IS NULL AND NOT e.other_station
      AND (e.parcel_code = NEW.parcel_code
           OR (NEW.parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$'
               AND e.parcel_code = public.parcel_display_code(NEW.parcel_code)
               AND e.station_id = NEW.destination_station_id))
    ORDER BY (e.parcel_code = NEW.parcel_code) DESC, e.withdrawn_at
    LIMIT 1)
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

REVOKE ALL ON FUNCTION public.parcel_route_last_number(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.next_parcel_route_number(text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.next_parcel_route_number(text, text, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.parcel_display_code(text) TO authenticated, anon;

NOTIFY pgrst, 'reload schema';
