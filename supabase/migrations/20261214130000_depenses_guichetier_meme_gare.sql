/*
# Dépenses de guichet : acceptées d'un guichetier de la même gare (14/12/2026)

## Constat (ADJAME-BOUAKE, 10/12/2026)
Tickets et bagages justes, mais 0 F de dépenses sur la plateforme contre 268 500 F au bordereau.
Le poste du guichet est partagé (HONORAT le 10, SAADA le 11). Depuis le 23/11 le poste envoie aussi
les opérations restées en attente du guichetier précédent, avec la session de celui qui est connecté.
`save_counter_charge` n'acceptait une dépense que du compte affecté au guichet du départ : toutes
les dépenses du 10/12 ont été refusées (« ce départ n'est pas celui de votre guichet »).

## Changement
Seule la règle d'accès change : une dépense est aussi acceptée (création, modification) quand le
compte connecté est affecté à un guichet de la MÊME GARE que le départ. Le reste de la fonction est
repris tel quel de la migration 20261104160000.
*/

CREATE OR REPLACE FUNCTION public.save_counter_charge(
  p_id          uuid,
  p_schedule_id uuid,
  p_charge_type text,
  p_amount      numeric,
  p_description text DEFAULT NULL,
  p_charge_date date DEFAULT NULL,
  p_counter_id  uuid DEFAULT NULL,
  p_station_id  uuid DEFAULT NULL,
  p_bus_id      uuid DEFAULT NULL,
  p_created_at  timestamptz DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_row     counter_charges%ROWTYPE;
  v_counter uuid;
  v_station uuid;
  v_bus     uuid;
  v_id      uuid;
  v_same_station boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Connexion requise pour enregistrer une dépense.';
  END IF;
  IF p_schedule_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Départ manquant pour la dépense.';
  END IF;
  IF p_charge_type IS NULL OR p_charge_type NOT IN ('ration', 'carburant_complement', 'peage', 'autres') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = format('Type de dépense inconnu : %s.', p_charge_type);
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Le montant de la dépense doit être supérieur à 0.';
  END IF;

  -- A guichetier of the departure's station (14/12/2026): a guichet PC shared by two guichetiers
  -- sent the expenses of the first one with the session of the second, and the server refused
  -- them all (ADJAME-BOUAKE, 10/12/2026: 268 500 F of expenses missing from the platform)
  SELECT EXISTS (
    SELECT 1 FROM schedules s
    JOIN counters c ON c.assigned_user_id = v_uid AND c.station_id = s.departure_station_id
    WHERE s.id = p_schedule_id
  ) INTO v_same_station;

  PERFORM pg_advisory_xact_lock(hashtext('counter_charge:' || p_schedule_id::text || ':' || p_charge_type));

  -- The device's expense, or the one already recorded for this departure and type
  SELECT * INTO v_row FROM counter_charges WHERE id = p_id;
  IF FOUND AND (v_row.schedule_id IS DISTINCT FROM p_schedule_id OR v_row.charge_type IS DISTINCT FROM p_charge_type) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Cette dépense appartient à un autre départ ou à un autre type.';
  END IF;
  IF NOT FOUND THEN
    SELECT * INTO v_row FROM counter_charges
    WHERE schedule_id = p_schedule_id AND charge_type = p_charge_type
    ORDER BY created_at, id
    LIMIT 1;
  END IF;

  IF v_row.id IS NOT NULL THEN
    IF NOT (
      v_row.created_by = v_uid
      OR EXISTS (SELECT 1 FROM counters c WHERE c.id = v_row.counter_id AND c.assigned_user_id = v_uid)
      OR v_same_station
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Modification refusée : cette dépense est celle d''un autre guichet.';
    END IF;

    -- Replaced, not added; a changed amount must be validated again
    UPDATE counter_charges SET
      amount           = p_amount,
      description      = COALESCE(p_description, description),
      charge_date      = COALESCE(p_charge_date, charge_date),
      status           = CASE WHEN amount IS DISTINCT FROM p_amount THEN 'en_attente' ELSE status END,
      validated_by     = CASE WHEN amount IS DISTINCT FROM p_amount THEN NULL ELSE validated_by END,
      validated_at     = CASE WHEN amount IS DISTINCT FROM p_amount THEN NULL ELSE validated_at END,
      rejection_reason = CASE WHEN amount IS DISTINCT FROM p_amount THEN NULL ELSE rejection_reason END,
      updated_at       = now()
    WHERE id = v_row.id;

    -- Former entries of the same type on this departure (added up before this rule)
    DELETE FROM counter_charges cc
    WHERE cc.schedule_id = p_schedule_id
      AND cc.charge_type = p_charge_type
      AND cc.id <> v_row.id
      AND (
        cc.created_by = v_uid
        OR EXISTS (SELECT 1 FROM counters c WHERE c.id = cc.counter_id AND c.assigned_user_id = v_uid)
        OR v_same_station
      );

    RETURN v_row.id;
  END IF;

  -- First expense of this type for the departure: the counter's guichetier only
  SELECT s.counter_id, s.departure_station_id, s.bus_id INTO v_counter, v_station, v_bus
  FROM schedules s WHERE s.id = p_schedule_id;
  v_counter := COALESCE(p_counter_id, v_counter);
  IF NOT EXISTS (SELECT 1 FROM counters c WHERE c.id = v_counter AND c.assigned_user_id = v_uid) AND NOT v_same_station THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Dépense refusée : ce départ n''est pas celui de votre guichet.';
  END IF;

  v_id := COALESCE(p_id, gen_random_uuid());
  INSERT INTO counter_charges (
    id, schedule_id, counter_id, station_id, bus_id, charge_type, description, amount,
    charge_date, status, created_by, created_at
  ) VALUES (
    v_id, p_schedule_id, v_counter, COALESCE(p_station_id, v_station), COALESCE(p_bus_id, v_bus),
    p_charge_type, COALESCE(p_description, ''), p_amount,
    COALESCE(p_charge_date, (now() AT TIME ZONE 'Africa/Abidjan')::date), 'en_attente', v_uid,
    COALESCE(p_created_at, now())
  );
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_counter_charge(uuid, uuid, text, numeric, text, date, uuid, uuid, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.save_counter_charge(uuid, uuid, text, numeric, text, date, uuid, uuid, uuid, timestamptz) TO authenticated;

NOTIFY pgrst, 'reload schema';
