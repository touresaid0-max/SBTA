-- Prix d'achat et prix de vente du carburant (vocal du 30/12/2026)
-- - Le prix du produit (Produits) est le PRIX DE VENTE : il sert aux enlèvements (bus servis).
-- - Le PRIX D'ACHAT est celui du bon de commande, saisi par le superviseur.
-- - Un dépotage est désormais toujours lié à un bon de commande validé (ou livré partiellement) :
--   la base lui donne le fournisseur, le produit et le prix d'achat de ce bon, quoi qu'envoie l'écran.
-- - Les dépotages déjà enregistrés gardent leur prix. Idempotent : on peut le relancer.

CREATE OR REPLACE FUNCTION public.fuel_depotage_prix_achat()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_po fuel_purchase_orders%ROWTYPE;
BEGIN
  IF NEW.purchase_order_id IS NULL THEN
    RAISE EXCEPTION 'Choisissez le bon de commande de cette citerne' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_po FROM fuel_purchase_orders WHERE id = NEW.purchase_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bon de commande introuvable' USING ERRCODE = 'P0002'; END IF;
  IF v_po.status NOT IN ('valide', 'livre_partiel') THEN
    RAISE EXCEPTION 'Le bon % n''est pas ouvert aux livraisons (statut : %)', v_po.order_number, v_po.status USING ERRCODE = '23514';
  END IF;
  NEW.supplier_id := v_po.supplier_id;
  NEW.product_id  := v_po.product_id;
  NEW.unit_price  := v_po.unit_price;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_depotage_prix_achat ON public.fuel_depotages;
CREATE TRIGGER trg_depotage_prix_achat BEFORE INSERT ON public.fuel_depotages
  FOR EACH ROW EXECUTE FUNCTION public.fuel_depotage_prix_achat();
