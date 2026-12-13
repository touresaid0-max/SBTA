/*
# Ramassage : la fiche du guichet et la collecte de la plateforme restent identiques (13/12/2026)

## Constat (audit Bouaké du 10/12/2026)
Un ramassage est enregistré deux fois :
- la fiche (`ramassage_notifications`, montant `collected_amount`), lue par le rapport du guichet ;
- la collecte (`ramassage_collections`, montant `amount`), lue par la plateforme (Rapports voyage,
  recettes des gestionnaires et du DAF).
Rien ne les tenait égales après coup :
- une demande de modification approuvée (montant, places) ne changeait que la fiche ;
- une demande de suppression approuvée ne supprimait que la fiche ;
- le trigger du 07/08/2026 ne recopiait le montant qu'au passage à « done », jamais ensuite ;
- un ramassage direct dont la collecte n'était pas arrivée au serveur manquait à la plateforme.

## Ce que fait cette migration
1. `fn_ramassage_to_collection` (fiche → collecte), sur INSERT, UPDATE et DELETE de la fiche :
   - ramassage direct validé : sa collecte (même `local_depart_id`) prend le montant de la fiche ;
     créée si elle manque ;
   - ramassage de ligne : comme avant au passage à « done », et désormais aussi quand le montant
     d'une fiche déjà validée change (la collecte créée par ce trigger suit) ;
   - fiche supprimée, ou qui n'est plus « done » : la collecte qui en vient est supprimée
     (pour une ligne, seule celle créée par ce trigger ; la saisie du chef de gare reste).
2. `fn_ramassage_collection_from_fiche` (collecte d'un ramassage direct) : à l'arrivée ou à la
   modification, le montant est celui de la fiche ; une deuxième collecte pour le même ramassage
   direct est ignorée (le poste envoie la sienne après que le serveur l'a déjà créée).
Les données déjà en écart ne sont PAS modifiées ici : voir APERCU / A_EXECUTER resync.
*/

CREATE OR REPLACE FUNCTION public.fn_ramassage_to_collection()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_schedule_id uuid;
BEGIN
  -- Fiche supprimée, ou qui n'est plus validée : la collecte qui en vient part avec elle
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.status = 'done' AND NEW.status IS DISTINCT FROM 'done') THEN
    IF OLD.status = 'done' AND coalesce(OLD.local_depart_id, '') <> '' THEN
      IF OLD.is_direct THEN
        DELETE FROM ramassage_collections WHERE local_depart_id = OLD.local_depart_id;
      ELSE
        DELETE FROM ramassage_collections
        WHERE local_depart_id = OLD.local_depart_id
          AND station_id = OLD.destination_station_id
          AND schedule_id IS NOT DISTINCT FROM CASE
                WHEN OLD.schedule_id IS NOT NULL THEN OLD.schedule_id
                WHEN OLD.local_depart_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN OLD.local_depart_id::uuid
              END;
      END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM 'done' THEN
    RETURN NEW;
  END IF;

  -- Ramassage direct : une collecte par fiche, au montant de la fiche
  IF NEW.is_direct THEN
    IF coalesce(NEW.local_depart_id, '') = '' THEN
      RETURN NEW;
    END IF;
    IF EXISTS (SELECT 1 FROM ramassage_collections WHERE local_depart_id = NEW.local_depart_id) THEN
      UPDATE ramassage_collections
      SET amount = coalesce(NEW.collected_amount, 0),
          station_id = coalesce(NEW.destination_station_id, station_id),
          updated_at = now()
      WHERE local_depart_id = NEW.local_depart_id
        AND (amount IS DISTINCT FROM coalesce(NEW.collected_amount, 0)
             OR station_id IS DISTINCT FROM coalesce(NEW.destination_station_id, station_id));
    ELSE
      INSERT INTO ramassage_collections (schedule_id, station_id, amount, collected_by, observation, local_depart_id, updated_at)
      VALUES (NEW.schedule_id, NEW.destination_station_id, coalesce(NEW.collected_amount, 0), NEW.created_by,
              'Ramassage direct', NEW.local_depart_id, now());
    END IF;
    RETURN NEW;
  END IF;

  -- Ramassage de ligne : au passage à « done » (comme avant), ou quand le montant d'une fiche
  -- validée change (demande de modification)
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;
  v_schedule_id := coalesce(NEW.schedule_id, nullif(NEW.local_depart_id, '')::uuid);
  IF OLD.status IS DISTINCT FROM 'done' THEN
    -- Validation : inchangé depuis le 07/08/2026
    INSERT INTO ramassage_collections (schedule_id, station_id, amount, collected_by, observation, local_depart_id, updated_at)
    VALUES (v_schedule_id, NEW.destination_station_id, coalesce(NEW.collected_amount, 0), NEW.created_by,
            'Ramassage validé par ' || coalesce(NEW.collected_by_name, 'Chef de gare'), NEW.local_depart_id, now())
    ON CONFLICT (schedule_id, station_id, local_depart_id)
    DO UPDATE SET amount = EXCLUDED.amount,
                  collected_by = EXCLUDED.collected_by,
                  observation = EXCLUDED.observation,
                  updated_at = now();
  ELSIF OLD.collected_amount IS DISTINCT FROM NEW.collected_amount THEN
    -- Montant corrigé après validation : la collecte créée à la validation suit (jamais de 2e ligne)
    UPDATE ramassage_collections
    SET amount = coalesce(NEW.collected_amount, 0), updated_at = now()
    WHERE schedule_id IS NOT DISTINCT FROM v_schedule_id
      AND station_id = NEW.destination_station_id
      AND local_depart_id IS NOT DISTINCT FROM NEW.local_depart_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ramassage_to_collection ON ramassage_notifications;
CREATE TRIGGER trg_ramassage_to_collection
  AFTER INSERT OR UPDATE OR DELETE ON ramassage_notifications
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_ramassage_to_collection();

-- La collecte d'un ramassage direct prend toujours le montant de sa fiche
CREATE OR REPLACE FUNCTION public.fn_ramassage_collection_from_fiche()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_amount numeric;
BEGIN
  IF coalesce(NEW.local_depart_id, '') = '' THEN
    RETURN NEW;
  END IF;
  SELECT coalesce(n.collected_amount, 0) INTO v_amount
  FROM ramassage_notifications n
  WHERE n.local_depart_id = NEW.local_depart_id AND n.is_direct AND n.status = 'done'
  ORDER BY n.created_at
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  -- Déjà créée par le serveur à l'arrivée de la fiche : la copie envoyée ensuite par le poste
  -- n'en fait pas une deuxième
  IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM ramassage_collections c WHERE c.local_depart_id = NEW.local_depart_id) THEN
    RETURN NULL;
  END IF;
  NEW.amount := v_amount;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ramassage_collection_from_fiche ON ramassage_collections;
CREATE TRIGGER trg_ramassage_collection_from_fiche
  BEFORE INSERT OR UPDATE ON ramassage_collections
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_ramassage_collection_from_fiche();

NOTIFY pgrst, 'reload schema';
