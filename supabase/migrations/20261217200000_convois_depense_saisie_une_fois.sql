-- Dépenses d'un convoi : saisies à un seul endroit, par type (17/12/2026)
--
-- Le convoi est maintenant dans la liste des départs : sa ration pouvait être saisie avec lui, puis
-- une deuxième fois dans « Nouvelles dépenses », et comptait double. Règle, par type (ration,
-- carburant, péage, autres) :
--   * déjà dans le convoi      → refusée comme dépense du départ (aller et retour : les dépenses du
--                                convoi valent pour les deux trajets) ;
--   * déjà sur le départ       → refusée dans le convoi (modification ou demande de modification).
-- Les écrans le disent avant ; la base le refuse aussi (poste hors ligne, demande exécutée).
-- Aucune donnée n'est modifiée. Aucune policy n'est touchée.

-- Trajet aller d'un convoi (lui-même s'il n'est pas un retour) : c'est son montant qui est compté
CREATE OR REPLACE FUNCTION public.convoy_outward_id(p_schedule_id uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT coalesce((SELECT o.id FROM convoys o WHERE o.return_convoy_id = c.id ORDER BY o.created_at LIMIT 1), c.id)
  FROM convoys c WHERE c.schedule_id = p_schedule_id
  ORDER BY c.created_at LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.counter_charges_not_in_convoy()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_convoy uuid;
  v_amount numeric;
BEGIN
  IF NEW.schedule_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.schedule_id IS NOT DISTINCT FROM OLD.schedule_id AND NEW.charge_type = OLD.charge_type THEN
    RETURN NEW;
  END IF;
  v_convoy := convoy_outward_id(NEW.schedule_id);
  IF v_convoy IS NULL THEN RETURN NEW; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('convoy_charge:' || v_convoy::text));
  SELECT CASE NEW.charge_type
           WHEN 'ration' THEN c.ratio_amount
           WHEN 'carburant_complement' THEN c.carburant_amount
           WHEN 'peage' THEN c.peage_amount
           ELSE c.autres_amount END
  INTO v_amount FROM convoys c WHERE c.id = v_convoy;

  IF coalesce(v_amount, 0) > 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = 'unique_violation',
      MESSAGE = format('Dépense « %s » déjà enregistrée dans le convoi (%s F) : ne la saisissez pas une deuxième fois sur le départ.',
        CASE NEW.charge_type WHEN 'ration' THEN 'Ratio' WHEN 'carburant_complement' THEN 'Carburant' WHEN 'peage' THEN 'Péage' ELSE 'Autres' END,
        trim(to_char(v_amount, '999999999990')));
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.convoys_charges_not_on_departure()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_new  jsonb := to_jsonb(NEW);
  v_old  jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
  v_type record;
  v_found numeric;
BEGIN
  -- Le retour n'est pas compté : rien à vérifier sur sa ligne
  IF EXISTS (SELECT 1 FROM convoys o WHERE o.return_convoy_id = NEW.id) THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('convoy_charge:' || NEW.id::text));

  FOR v_type IN SELECT * FROM (VALUES
      ('ratio_amount', 'ration', 'Ratio'), ('carburant_amount', 'carburant_complement', 'Carburant'),
      ('peage_amount', 'peage', 'Péage'), ('autres_amount', 'autres', 'Autres')) t(col, charge, label)
  LOOP
    -- Seulement une dépense ajoutée : corriger un montant déjà dans le convoi reste possible
    CONTINUE WHEN coalesce((v_new ->> v_type.col)::numeric, 0) <= 0 OR coalesce((v_old ->> v_type.col)::numeric, 0) > 0;
    SELECT sum(cc.amount) INTO v_found
    FROM counter_charges cc
    WHERE cc.charge_type = v_type.charge
      AND cc.status IS DISTINCT FROM 'rejete'
      AND cc.schedule_id IN (NEW.schedule_id, (SELECT r.schedule_id FROM convoys r WHERE r.id = NEW.return_convoy_id));
    IF v_found IS NOT NULL THEN
      RAISE EXCEPTION USING
        ERRCODE = 'unique_violation',
        MESSAGE = format('Dépense « %s » déjà saisie au guichet pour ce départ (%s F) : ne l''ajoutez pas au convoi.',
          v_type.label, trim(to_char(v_found, '999999999990')));
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.convoy_outward_id(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.counter_charges_not_in_convoy() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.convoys_charges_not_on_departure() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_counter_charges_not_in_convoy ON public.counter_charges;
CREATE TRIGGER trg_counter_charges_not_in_convoy
  BEFORE INSERT OR UPDATE OF schedule_id, charge_type ON public.counter_charges
  FOR EACH ROW EXECUTE FUNCTION public.counter_charges_not_in_convoy();

DROP TRIGGER IF EXISTS trg_convoys_charges_not_on_departure ON public.convoys;
CREATE TRIGGER trg_convoys_charges_not_on_departure
  BEFORE INSERT OR UPDATE OF ratio_amount, carburant_amount, peage_amount, autres_amount ON public.convoys
  FOR EACH ROW EXECUTE FUNCTION public.convoys_charges_not_on_departure();
