/*
  Code courrier affiché sans le poste ni les zéros (22/12/2026).

  Le code enregistré reste départ (2) + arrivée (2) + poste (1) + numéro (3) : 17271002. Il est
  affiché sans le chiffre du poste ni les zéros du numéro : 17272, puis 172710, 1727100 — sur le
  reçu (en gros caractères), dans la référence et sur les écrans. La forme à 7 chiffres de la
  veille (1727002) reste reconnue quand elle est tapée.
  1. parcel_display_code : 17271002 → 17272 ; parcel_code_padded : 17271002 → 1727002.
  2. Scan d'arrivée et retrait avant l'arrivée : un code tapé de 5 chiffres et plus est reconnu.
  Aucune donnée n'est modifiée.
*/

CREATE OR REPLACE FUNCTION public.parcel_display_code(p_code text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$'
              THEN substr(p_code, 1, 4) || (substr(p_code, 6)::bigint)::text
              ELSE p_code END;
$$;

-- Forme à 7 chiffres (sans le poste, avec les zéros), affichée le 21/12 sur test
CREATE OR REPLACE FUNCTION public.parcel_code_padded(p_code text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' THEN substr(p_code, 1, 4) || substr(p_code, 6) ELSE p_code END;
$$;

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

  -- Code affiché (sans le poste ni les zéros : 17272), ou à 7 chiffres (1727002) : le courrier de cette gare qui l'a
  IF NOT FOUND AND v_code ~ '^[0-9]{5,13}$' THEN
    SELECT count(*) INTO v_count FROM parcels
    WHERE destination_station_id = p_station_id AND status <> 'livre'
      AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND (public.parcel_display_code(parcel_code) = v_code OR public.parcel_code_padded(parcel_code) = v_code);
    IF v_count > 1 THEN
      RETURN jsonb_build_object('success', false, 'code', 'ambiguous',
        'message', 'Plusieurs courriers ont ce code : scannez le QR code du colis.', 'parcel_id', null);
    END IF;
    SELECT * INTO v_parcel FROM parcels
    WHERE destination_station_id = p_station_id AND status <> 'livre'
      AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND (public.parcel_display_code(parcel_code) = v_code OR public.parcel_code_padded(parcel_code) = v_code)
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
  IF v_code !~ '^[0-9A-Z]{5,13}$' THEN
    RAISE EXCEPTION 'Code courrier invalide : %', p_parcel_code;
  END IF;
  SELECT full_name INTO v_name FROM public.users WHERE id = auth.uid();

  SELECT * INTO v_parcel FROM public.parcels WHERE parcel_code = v_code;
  -- Code affiché (sans le poste) : le seul courrier de cette gare, pas encore retiré, qui l'a
  IF v_parcel.id IS NULL AND v_code ~ '^[0-9]{5,13}$' THEN
    IF (SELECT count(*) FROM public.parcels
        WHERE destination_station_id = p_station_id AND status <> 'livre'
          AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND (public.parcel_display_code(parcel_code) = v_code OR public.parcel_code_padded(parcel_code) = v_code)) = 1 THEN
      SELECT * INTO v_parcel FROM public.parcels
      WHERE destination_station_id = p_station_id AND status <> 'livre'
        AND parcel_code ~ '^[0-9]{4}[1-9][0-9]{3,8}$' AND (public.parcel_display_code(parcel_code) = v_code OR public.parcel_code_padded(parcel_code) = v_code);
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
    WHERE parcel_code IN (public.parcel_display_code(NEW.parcel_code), public.parcel_code_padded(NEW.parcel_code)) AND matched_parcel_id IS NULL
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
               AND e.parcel_code IN (public.parcel_display_code(NEW.parcel_code), public.parcel_code_padded(NEW.parcel_code))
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

GRANT EXECUTE ON FUNCTION public.parcel_display_code(text) TO authenticated, anon;
GRANT EXECUTE ON FUNCTION public.parcel_code_padded(text) TO authenticated, anon;

NOTIFY pgrst, 'reload schema';
