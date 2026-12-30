-- Pompiste : suivi des bons de commande, photo du bon de livraison, corrections notifiées (30/12/2026)
--
-- Demandes du responsable carburant et de M. Tunde (vocaux du 29/12/2026) :
--   1. Un bon de commande est souvent livré en plusieurs citernes : son statut suit maintenant ce
--      qui est arrivé (somme des dépotages liés) : « Livré partiellement », puis « Livré
--      totalement » quand la quantité commandée est atteinte.
--   2. À la fin du dépotage, le pompiste photographie le bon de livraison ; le superviseur la voit.
--   3. Le pompiste peut demander la correction de son dépotage ou de son enlèvement, sans limite de
--      temps. La demande (anciennes et nouvelles valeurs, motif) va au superviseur pompiste (la
--      cloche) ; RIEN n'est modifié avant son autorisation. Autorisée, la correction s'applique : le
--      stock de la cuve, la dépense « carburant » du bus et le statut du bon suivent, et les champs
--      corrigés s'affichent en rouge ; refusée (avec sa raison), rien ne change. Le pompiste est
--      prévenu de la décision. Une seule demande en attente par ligne ; il peut l'annuler.
-- Aucune donnée existante n'est modifiée. Le pompiste ne reçoit aucun droit d'écriture direct sur
-- les dépotages et enlèvements : demandes et décisions passent par les fonctions ci-dessous, qui
-- font les contrôles.

BEGIN;

-- ── 1. Photo du bon de livraison ───────────────────────────────────────────
ALTER TABLE public.fuel_depotages ADD COLUMN IF NOT EXISTS delivery_note_photo text;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('fuel-bons', 'fuel-bons', false, 2097152, ARRAY['image/jpeg'])
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = 2097152, allowed_mime_types = ARRAY['image/jpeg'];

DROP POLICY IF EXISTS "Photos des bons carburant lisibles par l'equipe carburant" ON storage.objects;
CREATE POLICY "Photos des bons carburant lisibles par l'equipe carburant"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'fuel-bons' AND EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = auth.uid()
      AND u.role IN ('pompiste', 'superviseur_pompiste', 'carburant', 'admin', 'daf', 'dg')));

DROP POLICY IF EXISTS "Photos des bons carburant deposees dans son dossier" ON storage.objects;
CREATE POLICY "Photos des bons carburant deposees dans son dossier"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'fuel-bons' AND (storage.foldername(name))[1] = auth.uid()::text);

-- ── 2. Demandes de correction, journal des corrections appliquées, notifications ──
-- A request waits for the superviseur pompiste; nothing is changed before his authorisation
CREATE TABLE IF NOT EXISTS public.fuel_correction_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity        text NOT NULL CHECK (entity IN ('depotage', 'enlevement')),
  entity_id     uuid NOT NULL,
  tank_id       uuid,
  changes       jsonb NOT NULL,          -- values asked (as sent by the screen)
  preview       jsonb NOT NULL,          -- { champ: { "old": …, "new": … } } at the time of the request
  reason        text NOT NULL,
  requested_by  uuid REFERENCES auth.users(id),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL DEFAULT 'en_attente' CHECK (status IN ('en_attente', 'autorisee', 'refusee', 'annulee')),
  decided_by    uuid REFERENCES auth.users(id),
  decided_at    timestamptz,
  decision_note text
);
CREATE INDEX IF NOT EXISTS idx_fuel_corr_req_entity ON public.fuel_correction_requests (entity, entity_id, requested_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fuel_corr_req_pending ON public.fuel_correction_requests (entity, entity_id) WHERE status = 'en_attente';
ALTER TABLE public.fuel_correction_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Equipe carburant lit les demandes de correction" ON public.fuel_correction_requests;
CREATE POLICY "Equipe carburant lit les demandes de correction" ON public.fuel_correction_requests FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid()
    AND u.role IN ('pompiste', 'superviseur_pompiste', 'carburant', 'admin', 'daf', 'dg')));
GRANT SELECT ON public.fuel_correction_requests TO authenticated;

-- Corrections applied (after authorisation): what changed, why, who asked, who authorised
CREATE TABLE IF NOT EXISTS public.fuel_corrections (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity       text NOT NULL CHECK (entity IN ('depotage', 'enlevement')),
  entity_id    uuid NOT NULL,
  tank_id      uuid,
  changes      jsonb NOT NULL,          -- { champ: { "old": …, "new": … } }
  reason       text NOT NULL,
  corrected_by uuid REFERENCES auth.users(id),
  corrected_at timestamptz NOT NULL DEFAULT now(),
  request_id   uuid REFERENCES public.fuel_correction_requests(id),
  approved_by  uuid REFERENCES auth.users(id)
);
CREATE INDEX IF NOT EXISTS idx_fuel_corrections_entity ON public.fuel_corrections (entity, entity_id, corrected_at DESC);
ALTER TABLE public.fuel_corrections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Equipe carburant lit les corrections" ON public.fuel_corrections;
CREATE POLICY "Equipe carburant lit les corrections" ON public.fuel_corrections FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid()
    AND u.role IN ('pompiste', 'superviseur_pompiste', 'carburant', 'admin', 'daf', 'dg')));
GRANT SELECT ON public.fuel_corrections TO authenticated;

CREATE TABLE IF NOT EXISTS public.fuel_notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destinataire_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_id      uuid REFERENCES public.fuel_correction_requests(id) ON DELETE CASCADE,
  entity          text,
  message         text NOT NULL,
  lu              boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fuel_notifications_dest ON public.fuel_notifications (destinataire_id, created_at DESC);
ALTER TABLE public.fuel_notifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Chacun lit ses notifications carburant" ON public.fuel_notifications;
CREATE POLICY "Chacun lit ses notifications carburant" ON public.fuel_notifications FOR SELECT TO authenticated
  USING (destinataire_id = auth.uid());
DROP POLICY IF EXISTS "Chacun marque ses notifications carburant lues" ON public.fuel_notifications;
CREATE POLICY "Chacun marque ses notifications carburant lues" ON public.fuel_notifications FOR UPDATE TO authenticated
  USING (destinataire_id = auth.uid()) WITH CHECK (destinataire_id = auth.uid());
GRANT SELECT, UPDATE (lu) ON public.fuel_notifications TO authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'fuel_notifications') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.fuel_notifications;
  END IF;
END $$;

-- ── 3. Statut du bon de commande suivant les citernes livrées ──────────────
CREATE OR REPLACE FUNCTION public.refresh_fuel_po_status(p_po uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_qty numeric; v_status text; v_done numeric; v_new text;
BEGIN
  IF p_po IS NULL THEN RETURN; END IF;
  SELECT quantity, status INTO v_qty, v_status FROM fuel_purchase_orders WHERE id = p_po FOR UPDATE;
  -- A draft or a cancelled order keeps its status
  IF NOT FOUND OR v_status NOT IN ('valide', 'livre_partiel', 'livre_total') THEN RETURN; END IF;
  SELECT coalesce(sum(quantity_liters), 0) INTO v_done FROM fuel_depotages WHERE purchase_order_id = p_po;
  v_new := CASE WHEN v_qty > 0 AND v_done >= v_qty THEN 'livre_total' WHEN v_done > 0 THEN 'livre_partiel' ELSE 'valide' END;
  IF v_new <> v_status THEN UPDATE fuel_purchase_orders SET status = v_new WHERE id = p_po; END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.after_depotage_refresh_po()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN PERFORM refresh_fuel_po_status(NEW.purchase_order_id); END IF;
  IF TG_OP = 'DELETE' THEN
    PERFORM refresh_fuel_po_status(OLD.purchase_order_id);
  ELSIF TG_OP = 'UPDATE' AND OLD.purchase_order_id IS DISTINCT FROM NEW.purchase_order_id THEN
    PERFORM refresh_fuel_po_status(OLD.purchase_order_id);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_depotage_refresh_po ON public.fuel_depotages;
CREATE TRIGGER trg_depotage_refresh_po
  AFTER INSERT OR DELETE OR UPDATE OF purchase_order_id, quantity_liters ON public.fuel_depotages
  FOR EACH ROW EXECUTE FUNCTION public.after_depotage_refresh_po();

-- ── 4. Photo du bon : attachée par le pompiste de la cuve ──────────────────
CREATE OR REPLACE FUNCTION public.attach_depotage_photo(p_depotage_id uuid, p_path text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role text; v_dep fuel_depotages%ROWTYPE; v_owner uuid;
BEGIN
  SELECT role INTO v_role FROM users WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('pompiste', 'admin') THEN
    RAISE EXCEPTION 'Photo réservée au pompiste de la cuve' USING ERRCODE = '42501';
  END IF;
  IF p_path IS NULL OR p_path !~ ('^' || auth.uid()::text || '/') THEN
    RAISE EXCEPTION 'Chemin de photo invalide' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_dep FROM fuel_depotages WHERE id = p_depotage_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Dépotage introuvable' USING ERRCODE = 'P0002'; END IF;
  SELECT pompiste_id INTO v_owner FROM fuel_tanks WHERE id = v_dep.tank_id;
  IF v_role = 'pompiste' AND v_owner IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Cette cuve ne vous est pas affectée' USING ERRCODE = '42501';
  END IF;
  -- The first photo is added at once; replacing it is a correction, authorised by the supervisor
  IF v_dep.delivery_note_photo IS NOT NULL THEN
    RAISE EXCEPTION 'Ce dépotage a déjà sa photo : pour la remplacer, demandez une correction' USING ERRCODE = '23514';
  END IF;
  UPDATE fuel_depotages SET delivery_note_photo = p_path WHERE id = p_depotage_id;
END;
$$;

-- ── 5. Correction d'un enlèvement : contrôles, écarts, et application (p_apply) ───
-- Internal: rights, reason and journal are handled by request/decide below
CREATE OR REPLACE FUNCTION public._fuel_correction_enlevement(p_id uuid, p_changes jsonb, p_apply boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_e      fuel_enlevements%ROWTYPE;
  v_tank   fuel_tanks%ROWTYPE;
  v_qty    numeric; v_price numeric; v_date date; v_bus uuid; v_driver uuid; v_obs text;
  v_company uuid; v_plate text; v_delta numeric;
  v_diff   jsonb := '{}'::jsonb;
  v_old_driver text; v_new_driver text;
BEGIN
  SELECT * INTO v_e FROM fuel_enlevements WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Enlèvement introuvable' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO v_tank FROM fuel_tanks WHERE id = v_e.tank_id FOR UPDATE;

  v_qty    := CASE WHEN p_changes ? 'quantity_liters' THEN (p_changes->>'quantity_liters')::numeric ELSE v_e.quantity_liters END;
  v_price  := CASE WHEN p_changes ? 'unit_price' THEN (p_changes->>'unit_price')::numeric ELSE v_e.unit_price END;
  v_date   := CASE WHEN p_changes ? 'enlevement_date' THEN (p_changes->>'enlevement_date')::date ELSE v_e.enlevement_date END;
  v_bus    := CASE WHEN p_changes ? 'bus_id' THEN nullif(p_changes->>'bus_id', '')::uuid ELSE v_e.bus_id END;
  v_driver := CASE WHEN p_changes ? 'driver_id' THEN nullif(p_changes->>'driver_id', '')::uuid ELSE v_e.driver_id END;
  v_obs    := CASE WHEN p_changes ? 'observation' THEN nullif(btrim(p_changes->>'observation'), '') ELSE v_e.observation END;

  IF v_qty IS NULL OR v_qty <= 0 THEN RAISE EXCEPTION 'Quantité invalide' USING ERRCODE = '23514'; END IF;
  IF v_price IS NULL OR v_price < 0 THEN RAISE EXCEPTION 'Prix invalide' USING ERRCODE = '23514'; END IF;
  IF v_bus IS NULL THEN RAISE EXCEPTION 'Le bus est obligatoire' USING ERRCODE = '23514'; END IF;
  IF v_date IS NULL OR v_date > current_date THEN RAISE EXCEPTION 'Date invalide' USING ERRCODE = '23514'; END IF;

  v_delta := v_qty - v_e.quantity_liters;
  IF v_delta > 0 AND v_tank.current_level_liters - v_delta < 0 THEN
    RAISE EXCEPTION 'Stock insuffisant dans la cuve : % L disponibles pour % L de plus', v_tank.current_level_liters, v_delta USING ERRCODE = '23514';
  END IF;

  IF v_bus IS DISTINCT FROM v_e.bus_id THEN
    SELECT company_id, registration_number INTO v_company, v_plate FROM buses WHERE id = v_bus;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bus introuvable' USING ERRCODE = 'P0002'; END IF;
    v_diff := v_diff || jsonb_build_object('bus', jsonb_build_object('old', v_e.license_plate, 'new', v_plate));
  ELSE
    v_company := v_e.company_id; v_plate := v_e.license_plate;
  END IF;
  IF v_qty <> v_e.quantity_liters THEN v_diff := v_diff || jsonb_build_object('quantity_liters', jsonb_build_object('old', v_e.quantity_liters, 'new', v_qty)); END IF;
  IF v_price <> v_e.unit_price THEN v_diff := v_diff || jsonb_build_object('unit_price', jsonb_build_object('old', v_e.unit_price, 'new', v_price)); END IF;
  IF v_date <> v_e.enlevement_date THEN v_diff := v_diff || jsonb_build_object('enlevement_date', jsonb_build_object('old', v_e.enlevement_date, 'new', v_date)); END IF;
  IF v_driver IS DISTINCT FROM v_e.driver_id THEN
    SELECT full_name INTO v_old_driver FROM users WHERE id = v_e.driver_id;
    SELECT full_name INTO v_new_driver FROM users WHERE id = v_driver;
    v_diff := v_diff || jsonb_build_object('driver', jsonb_build_object('old', v_old_driver, 'new', v_new_driver));
  END IF;
  IF v_obs IS DISTINCT FROM v_e.observation THEN v_diff := v_diff || jsonb_build_object('observation', jsonb_build_object('old', v_e.observation, 'new', v_obs)); END IF;
  IF v_diff = '{}'::jsonb THEN RAISE EXCEPTION 'Aucune modification' USING ERRCODE = '23514'; END IF;
  IF NOT p_apply THEN RETURN v_diff; END IF;

  UPDATE fuel_enlevements
     SET quantity_liters = v_qty, unit_price = v_price, enlevement_date = v_date, bus_id = v_bus,
         company_id = v_company, license_plate = v_plate, driver_id = v_driver, observation = v_obs
   WHERE id = p_id;
  IF v_delta <> 0 THEN
    UPDATE fuel_tanks SET current_level_liters = current_level_liters - v_delta WHERE id = v_e.tank_id;
  END IF;

  -- The bus's « carburant » expense created with the fill-up follows (found as it was created)
  BEGIN
    UPDATE bus_expenses
       SET bus_id = v_bus, expense_date = v_date, amount = round(v_qty * v_price, 2),
           description = 'Enlèvement carburant – ' || (v_qty::numeric(12,2))::text || ' L'
     WHERE id = (
       SELECT b.id FROM bus_expenses b
        WHERE b.bus_id = v_e.bus_id AND b.expense_type = 'carburant' AND b.expense_date = v_e.enlevement_date
          AND b.amount = v_e.total_amount AND b.description = 'Enlèvement carburant – ' || v_e.quantity_liters::text || ' L'
        ORDER BY abs(extract(epoch FROM b.created_at - v_e.created_at))
        LIMIT 1);
  EXCEPTION WHEN undefined_table OR undefined_column THEN NULL;
  END;

  RETURN v_diff;
END;
$$;

-- ── 6. Correction d'un dépotage : contrôles, écarts, et application (p_apply) ─────
CREATE OR REPLACE FUNCTION public._fuel_correction_depotage(p_id uuid, p_changes jsonb, p_apply boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_d         fuel_depotages%ROWTYPE;
  v_tank      fuel_tanks%ROWTYPE;
  v_supplier  uuid; v_product uuid; v_po uuid; v_bl text; v_price numeric; v_obs text; v_photo text;
  v_announced numeric; v_citerne numeric; v_stock numeric; v_measured numeric;
  v_qty       numeric; v_delta numeric;
  v_diff      jsonb := '{}'::jsonb;
  v_a text; v_b text;
BEGIN
  SELECT * INTO v_d FROM fuel_depotages WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Dépotage introuvable' USING ERRCODE = 'P0002'; END IF;
  SELECT * INTO v_tank FROM fuel_tanks WHERE id = v_d.tank_id FOR UPDATE;

  v_supplier  := CASE WHEN p_changes ? 'supplier_id' THEN nullif(p_changes->>'supplier_id', '')::uuid ELSE v_d.supplier_id END;
  v_product   := CASE WHEN p_changes ? 'product_id' THEN nullif(p_changes->>'product_id', '')::uuid ELSE v_d.product_id END;
  v_po        := CASE WHEN p_changes ? 'purchase_order_id' THEN nullif(p_changes->>'purchase_order_id', '')::uuid ELSE v_d.purchase_order_id END;
  v_bl        := CASE WHEN p_changes ? 'delivery_note_number' THEN nullif(btrim(p_changes->>'delivery_note_number'), '') ELSE v_d.delivery_note_number END;
  v_price     := v_d.unit_price;
  -- A delivery is bought at its purchase order's price (30/12/2026): another order brings its
  -- supplier, product and purchase price; the order cannot be removed
  IF p_changes ? 'purchase_order_id' AND v_po IS DISTINCT FROM v_d.purchase_order_id THEN
    IF v_po IS NULL THEN RAISE EXCEPTION 'Le bon de commande est obligatoire' USING ERRCODE = '23514'; END IF;
    SELECT supplier_id, product_id, unit_price INTO v_supplier, v_product, v_price FROM fuel_purchase_orders WHERE id = v_po;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bon de commande introuvable' USING ERRCODE = 'P0002'; END IF;
  END IF;
  v_obs       := CASE WHEN p_changes ? 'observation' THEN nullif(btrim(p_changes->>'observation'), '') ELSE v_d.observation END;
  v_announced := CASE WHEN p_changes ? 'announced_quantity' THEN (p_changes->>'announced_quantity')::numeric ELSE v_d.announced_quantity END;
  v_citerne   := CASE WHEN p_changes ? 'citerne_variance' THEN (p_changes->>'citerne_variance')::numeric ELSE v_d.citerne_variance END;
  v_stock     := CASE WHEN p_changes ? 'stock_before' THEN (p_changes->>'stock_before')::numeric ELSE v_d.stock_before END;
  v_measured  := CASE WHEN p_changes ? 'measured_level_after' THEN (p_changes->>'measured_level_after')::numeric ELSE v_d.measured_level_after END;
  v_photo     := CASE WHEN p_changes ? 'delivery_note_photo' THEN nullif(p_changes->>'delivery_note_photo', '') ELSE v_d.delivery_note_photo END;

  IF v_supplier IS NULL OR v_product IS NULL THEN RAISE EXCEPTION 'Fournisseur et produit obligatoires' USING ERRCODE = '23514'; END IF;
  IF v_price IS NULL OR v_price < 0 THEN RAISE EXCEPTION 'Prix invalide' USING ERRCODE = '23514'; END IF;
  IF v_announced IS NULL OR v_announced <= 0 THEN RAISE EXCEPTION 'La quantité annoncée doit être positive' USING ERRCODE = '23514'; END IF;
  IF v_citerne IS NULL OR abs(v_citerne) >= v_announced THEN RAISE EXCEPTION 'Écart citerne impossible' USING ERRCODE = '23514'; END IF;
  IF v_stock IS NULL OR v_stock < 0 THEN RAISE EXCEPTION 'Le stock de départ ne peut pas être négatif' USING ERRCODE = '23514'; END IF;
  IF p_changes ? 'measured_level_after' AND v_d.measure_status <> 'mesure' THEN
    RAISE EXCEPTION 'Ce dépotage n''est pas encore mesuré : saisissez la mesure avec « Mesurer »' USING ERRCODE = '23514';
  END IF;

  -- What the tank received, and what changes in the tank
  IF v_d.measure_status = 'mesure' THEN
    IF v_measured IS NULL OR v_measured < 0 OR (v_tank.capacity_liters > 0 AND v_measured > v_tank.capacity_liters) THEN
      RAISE EXCEPTION 'Niveau mesuré invalide' USING ERRCODE = '23514';
    END IF;
    v_qty := v_measured - v_stock + v_d.withdrawn_during_rest;
    IF v_qty < 0 THEN RAISE EXCEPTION 'Mesure incohérente : % L mesurés pour un stock de départ de % L', v_measured, v_stock USING ERRCODE = '23514'; END IF;
    v_delta := v_measured - v_d.measured_level_after;
  ELSE
    -- Waiting for its measurement (or recorded without one): the tank holds the announced quantity
    IF v_tank.capacity_liters > 0 AND v_d.measure_status = 'en_attente_mesure' AND v_stock + v_announced > v_tank.capacity_liters THEN
      RAISE EXCEPTION 'Dépassement de la capacité de la cuve : % L + % L pour % L', v_stock, v_announced, v_tank.capacity_liters USING ERRCODE = '23514';
    END IF;
    v_qty := v_announced;
    v_delta := v_announced - v_d.quantity_liters;
  END IF;
  IF v_tank.current_level_liters + v_delta < 0 THEN
    RAISE EXCEPTION 'Correction impossible : la cuve passerait sous zéro' USING ERRCODE = '23514';
  END IF;

  IF v_supplier IS DISTINCT FROM v_d.supplier_id THEN
    SELECT name INTO v_a FROM fuel_suppliers WHERE id = v_d.supplier_id; SELECT name INTO v_b FROM fuel_suppliers WHERE id = v_supplier;
    v_diff := v_diff || jsonb_build_object('supplier', jsonb_build_object('old', v_a, 'new', v_b));
  END IF;
  IF v_product IS DISTINCT FROM v_d.product_id THEN
    SELECT designation INTO v_a FROM fuel_products WHERE id = v_d.product_id; SELECT designation INTO v_b FROM fuel_products WHERE id = v_product;
    v_diff := v_diff || jsonb_build_object('product', jsonb_build_object('old', v_a, 'new', v_b));
  END IF;
  IF v_po IS DISTINCT FROM v_d.purchase_order_id THEN
    SELECT order_number INTO v_a FROM fuel_purchase_orders WHERE id = v_d.purchase_order_id; SELECT order_number INTO v_b FROM fuel_purchase_orders WHERE id = v_po;
    v_diff := v_diff || jsonb_build_object('purchase_order', jsonb_build_object('old', v_a, 'new', v_b));
  END IF;
  IF v_bl IS DISTINCT FROM v_d.delivery_note_number THEN v_diff := v_diff || jsonb_build_object('delivery_note_number', jsonb_build_object('old', v_d.delivery_note_number, 'new', v_bl)); END IF;
  IF v_price <> v_d.unit_price THEN v_diff := v_diff || jsonb_build_object('unit_price', jsonb_build_object('old', v_d.unit_price, 'new', v_price)); END IF;
  IF v_obs IS DISTINCT FROM v_d.observation THEN v_diff := v_diff || jsonb_build_object('observation', jsonb_build_object('old', v_d.observation, 'new', v_obs)); END IF;
  IF v_announced <> v_d.announced_quantity THEN v_diff := v_diff || jsonb_build_object('announced_quantity', jsonb_build_object('old', v_d.announced_quantity, 'new', v_announced)); END IF;
  IF v_citerne <> v_d.citerne_variance THEN v_diff := v_diff || jsonb_build_object('citerne_variance', jsonb_build_object('old', v_d.citerne_variance, 'new', v_citerne)); END IF;
  IF v_stock <> v_d.stock_before THEN v_diff := v_diff || jsonb_build_object('stock_before', jsonb_build_object('old', v_d.stock_before, 'new', v_stock)); END IF;
  IF v_measured IS DISTINCT FROM v_d.measured_level_after THEN v_diff := v_diff || jsonb_build_object('measured_level_after', jsonb_build_object('old', v_d.measured_level_after, 'new', v_measured)); END IF;
  IF v_qty <> v_d.quantity_liters THEN v_diff := v_diff || jsonb_build_object('quantity_liters', jsonb_build_object('old', v_d.quantity_liters, 'new', v_qty)); END IF;
  IF v_photo IS DISTINCT FROM v_d.delivery_note_photo THEN v_diff := v_diff || jsonb_build_object('photo', jsonb_build_object('old', v_d.delivery_note_photo, 'new', v_photo)); END IF;
  IF v_diff = '{}'::jsonb THEN RAISE EXCEPTION 'Aucune modification' USING ERRCODE = '23514'; END IF;
  IF NOT p_apply THEN RETURN v_diff; END IF;

  UPDATE fuel_depotages
     SET supplier_id = v_supplier, product_id = v_product, purchase_order_id = v_po, delivery_note_number = v_bl,
         unit_price = v_price, observation = v_obs, announced_quantity = v_announced, citerne_variance = v_citerne,
         stock_before = v_stock, measured_level_after = v_measured, quantity_liters = v_qty,
         delivery_note_photo = v_photo
   WHERE id = p_id;
  IF v_delta <> 0 THEN
    UPDATE fuel_tanks SET current_level_liters = current_level_liters + v_delta WHERE id = v_d.tank_id;
  END IF;

  RETURN v_diff;
END;
$$;

-- ── 7. Demande, autorisation, refus, annulation ────────────────────────────
-- Short description of the line, for the notifications
CREATE OR REPLACE FUNCTION public._fuel_line_label(p_entity text, p_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE p_entity
    WHEN 'enlevement' THEN (SELECT 'Enlèvement ' || coalesce(e.license_plate, '—') || ' du ' || to_char(e.enlevement_date, 'DD/MM/YYYY') FROM fuel_enlevements e WHERE e.id = p_id)
    ELSE (SELECT 'Dépotage ' || coalesce(t.name, 'cuve') || ', BL ' || coalesce(d.delivery_note_number, '—') FROM fuel_depotages d LEFT JOIN fuel_tanks t ON t.id = d.tank_id WHERE d.id = p_id)
  END;
$$;

-- The pompiste of the tank asks; nothing is changed. Checked now, applied only once authorised.
CREATE OR REPLACE FUNCTION public.request_fuel_correction(p_entity text, p_id uuid, p_changes jsonb, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role    text;
  v_reason  text := nullif(btrim(coalesce(p_reason, '')), '');
  v_tank    uuid;
  v_owner   uuid;
  v_preview jsonb;
  v_req     uuid;
  v_label   text;
BEGIN
  SELECT role INTO v_role FROM users WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('pompiste', 'admin') THEN
    RAISE EXCEPTION 'Demande de correction réservée au pompiste de la cuve' USING ERRCODE = '42501';
  END IF;
  IF p_entity NOT IN ('depotage', 'enlevement') THEN RAISE EXCEPTION 'Ligne inconnue' USING ERRCODE = '22023'; END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'Indiquez le motif de la correction' USING ERRCODE = '23514'; END IF;
  IF p_entity = 'enlevement' THEN SELECT tank_id INTO v_tank FROM fuel_enlevements WHERE id = p_id;
  ELSE SELECT tank_id INTO v_tank FROM fuel_depotages WHERE id = p_id; END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Ligne introuvable' USING ERRCODE = 'P0002'; END IF;
  SELECT pompiste_id INTO v_owner FROM fuel_tanks WHERE id = v_tank;
  IF v_role = 'pompiste' AND v_owner IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Cette cuve ne vous est pas affectée' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM fuel_correction_requests r WHERE r.entity = p_entity AND r.entity_id = p_id AND r.status = 'en_attente') THEN
    RAISE EXCEPTION 'Une demande de correction attend déjà le superviseur pour cette ligne' USING ERRCODE = '23505';
  END IF;
  -- Same checks as when it will be applied (stock, capacity, measure…), without changing anything
  v_preview := CASE p_entity WHEN 'enlevement' THEN _fuel_correction_enlevement(p_id, p_changes, false)
                             ELSE _fuel_correction_depotage(p_id, p_changes, false) END;
  INSERT INTO fuel_correction_requests (entity, entity_id, tank_id, changes, preview, reason, requested_by)
  VALUES (p_entity, p_id, v_tank, p_changes, v_preview, v_reason, auth.uid())
  RETURNING id INTO v_req;
  v_label := _fuel_line_label(p_entity, p_id);
  INSERT INTO fuel_notifications (destinataire_id, request_id, entity, message)
  SELECT u.id, v_req, p_entity, 'Correction à autoriser : ' || v_label || ' — ' || v_reason
    FROM users u
   WHERE u.role = 'superviseur_pompiste' AND coalesce(u.is_active, true) AND u.id IS DISTINCT FROM auth.uid();
  RETURN v_req;
END;
$$;

-- The superviseur pompiste (or the admin) authorises — the correction is applied — or refuses
CREATE OR REPLACE FUNCTION public.decide_fuel_correction(p_request uuid, p_approve boolean, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role  text;
  v_note  text := nullif(btrim(coalesce(p_note, '')), '');
  v_req   fuel_correction_requests%ROWTYPE;
  v_diff  jsonb;
  v_label text;
BEGIN
  SELECT role INTO v_role FROM users WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('superviseur_pompiste', 'admin') THEN
    RAISE EXCEPTION 'Décision réservée au superviseur pompiste' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_req FROM fuel_correction_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Demande introuvable' USING ERRCODE = 'P0002'; END IF;
  IF v_req.status <> 'en_attente' THEN RAISE EXCEPTION 'Cette demande a déjà été traitée' USING ERRCODE = '23514'; END IF;
  v_label := _fuel_line_label(v_req.entity, v_req.entity_id);

  IF NOT p_approve THEN
    IF v_note IS NULL THEN RAISE EXCEPTION 'Indiquez la raison du refus' USING ERRCODE = '23514'; END IF;
    UPDATE fuel_correction_requests SET status = 'refusee', decided_by = auth.uid(), decided_at = now(), decision_note = v_note WHERE id = p_request;
    INSERT INTO fuel_notifications (destinataire_id, request_id, entity, message)
    VALUES (v_req.requested_by, p_request, v_req.entity, 'Correction refusée : ' || v_label || ' — ' || v_note);
    RETURN jsonb_build_object('status', 'refusee');
  END IF;

  -- Applied as it stands now (the checks run again: stock, capacity…)
  v_diff := CASE v_req.entity WHEN 'enlevement' THEN _fuel_correction_enlevement(v_req.entity_id, v_req.changes, true)
                              ELSE _fuel_correction_depotage(v_req.entity_id, v_req.changes, true) END;
  INSERT INTO fuel_corrections (entity, entity_id, tank_id, changes, reason, corrected_by, request_id, approved_by)
  VALUES (v_req.entity, v_req.entity_id, v_req.tank_id, v_diff, v_req.reason, v_req.requested_by, p_request, auth.uid());
  UPDATE fuel_correction_requests SET status = 'autorisee', decided_by = auth.uid(), decided_at = now(), decision_note = v_note WHERE id = p_request;
  INSERT INTO fuel_notifications (destinataire_id, request_id, entity, message)
  VALUES (v_req.requested_by, p_request, v_req.entity, 'Correction autorisée et appliquée : ' || v_label);
  RETURN jsonb_build_object('status', 'autorisee', 'changes', v_diff);
END;
$$;

-- The pompiste withdraws his request while it waits
CREATE OR REPLACE FUNCTION public.cancel_fuel_correction(p_request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_req fuel_correction_requests%ROWTYPE;
BEGIN
  SELECT * INTO v_req FROM fuel_correction_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Demande introuvable' USING ERRCODE = 'P0002'; END IF;
  IF v_req.requested_by IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'Seul l''auteur peut annuler sa demande' USING ERRCODE = '42501'; END IF;
  IF v_req.status <> 'en_attente' THEN RAISE EXCEPTION 'Cette demande a déjà été traitée' USING ERRCODE = '23514'; END IF;
  UPDATE fuel_correction_requests SET status = 'annulee', decided_at = now() WHERE id = p_request;
  -- The supervisors' notifications of this request no longer need an action
  UPDATE fuel_notifications SET lu = true WHERE request_id = p_request AND destinataire_id <> auth.uid();
END;
$$;

-- Former names of a first version of this script, never run in production
DROP FUNCTION IF EXISTS public.correct_fuel_enlevement(uuid, jsonb, text);
DROP FUNCTION IF EXISTS public.correct_fuel_depotage(uuid, jsonb, text);
DROP FUNCTION IF EXISTS public._log_fuel_correction(text, uuid, uuid, jsonb, text, text);

REVOKE ALL ON FUNCTION public.refresh_fuel_po_status(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._fuel_correction_enlevement(uuid, jsonb, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._fuel_correction_depotage(uuid, jsonb, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._fuel_line_label(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attach_depotage_photo(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.request_fuel_correction(text, uuid, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.decide_fuel_correction(uuid, boolean, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_fuel_correction(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attach_depotage_photo(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.request_fuel_correction(text, uuid, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decide_fuel_correction(uuid, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_fuel_correction(uuid) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
