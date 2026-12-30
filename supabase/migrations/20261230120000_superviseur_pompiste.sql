-- Superviseur pompiste (30/12/2026)
--
-- L'espace pompiste réunissait deux métiers. Il est scindé :
--   - le pompiste saisit : tableau de bord, dépotages, mesures, enlèvements (ses cuves) ;
--   - le superviseur pompiste (nouveau rôle) gère les fournisseurs, les produits et les bons de
--     commande, et consulte tout le reste (toutes les cuves, dépotages, enlèvements, rapports),
--     sans rien saisir à la place du pompiste.
-- Les deux interfaces lisent les mêmes tables : ce que l'un crée apparaît aussitôt chez l'autre.
--
-- Ce script :
--   1. ajoute « superviseur_pompiste » aux rôles autorisés (comptes et fiches RH), en gardant la
--      liste actuelle de la base telle qu'elle est ;
--   2. réserve la création et la modification des fournisseurs, produits et bons de commande au
--      superviseur pompiste, à l'administrateur et au DAF (le pompiste les lit toujours, pour ses
--      fiches de dépotage).
-- Rien d'autre ne change : le superviseur voit déjà toutes les cuves, tous les dépotages et
-- enlèvements (les règles ne limitent que le pompiste), et il ne peut ni enregistrer un dépotage
-- ou un enlèvement ni saisir une mesure (réservés au pompiste, à l'agent carburant, à l'admin et au
-- DAF). Aucune donnée existante n'est modifiée.

BEGIN;

-- 1. Rôle autorisé, ajouté à la liste actuelle (quelle qu'elle soit dans cette base)
DO $$
DECLARE
  v_table text;
  v_name  text;
  v_def   text;
  v_roles text[];
BEGIN
  FOR v_table, v_name IN VALUES ('users', 'users_role_check'), ('employees', 'employees_role_check') LOOP
    SELECT pg_get_constraintdef(c.oid) INTO v_def
      FROM pg_constraint c
     WHERE c.conrelid = to_regclass('public.' || v_table) AND c.conname = v_name;
    CONTINUE WHEN v_def IS NULL OR v_def ~ '\msuperviseur_pompiste\M';
    -- Two spellings: ARRAY['admin'::text, …] or '{admin,…}'::text[] (after a rewrite)
    IF position('{' IN v_def) > 0 THEN
      SELECT array_agg(DISTINCT trim(x) ORDER BY trim(x)) INTO v_roles
        FROM unnest(string_to_array(substring(v_def FROM '\{([^}]*)\}'), ',')) AS x;
    ELSE
      SELECT array_agg(DISTINCT r.m[1] ORDER BY r.m[1]) INTO v_roles
        FROM regexp_matches(v_def, '''([a-z_]+)''', 'g') AS r(m);
    END IF;
    IF v_roles IS NULL OR NOT ('pompiste' = ANY (v_roles)) THEN
      RAISE EXCEPTION 'Liste des rôles de % illisible : %', v_name, v_def;
    END IF;
    v_roles := v_roles || 'superviseur_pompiste'::text;
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', v_table, v_name);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (role = ANY (%L::text[]))', v_table, v_name, v_roles);
  END LOOP;
END $$;

-- 2. Fournisseurs, produits, bons de commande : gérés par le superviseur pompiste, l'admin et le DAF
DROP POLICY IF EXISTS "Pompiste and admin can insert fuel suppliers" ON public.fuel_suppliers;
DROP POLICY IF EXISTS "Pompiste and admin can update fuel suppliers" ON public.fuel_suppliers;
DROP POLICY IF EXISTS "Superviseur pompiste and admin can insert fuel suppliers" ON public.fuel_suppliers;
DROP POLICY IF EXISTS "Superviseur pompiste and admin can update fuel suppliers" ON public.fuel_suppliers;
CREATE POLICY "Superviseur pompiste and admin can insert fuel suppliers"
  ON public.fuel_suppliers FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')));
CREATE POLICY "Superviseur pompiste and admin can update fuel suppliers"
  ON public.fuel_suppliers FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')));

DROP POLICY IF EXISTS "Pompiste and admin can insert fuel products" ON public.fuel_products;
DROP POLICY IF EXISTS "Pompiste and admin can update fuel products" ON public.fuel_products;
DROP POLICY IF EXISTS "Superviseur pompiste and admin can insert fuel products" ON public.fuel_products;
DROP POLICY IF EXISTS "Superviseur pompiste and admin can update fuel products" ON public.fuel_products;
CREATE POLICY "Superviseur pompiste and admin can insert fuel products"
  ON public.fuel_products FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')));
CREATE POLICY "Superviseur pompiste and admin can update fuel products"
  ON public.fuel_products FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')));

DROP POLICY IF EXISTS "Pompiste and admin can insert fuel purchase orders" ON public.fuel_purchase_orders;
DROP POLICY IF EXISTS "Pompiste and admin can update fuel purchase orders" ON public.fuel_purchase_orders;
DROP POLICY IF EXISTS "Superviseur pompiste and admin can insert fuel purchase orders" ON public.fuel_purchase_orders;
DROP POLICY IF EXISTS "Superviseur pompiste and admin can update fuel purchase orders" ON public.fuel_purchase_orders;
CREATE POLICY "Superviseur pompiste and admin can insert fuel purchase orders"
  ON public.fuel_purchase_orders FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')));
CREATE POLICY "Superviseur pompiste and admin can update fuel purchase orders"
  ON public.fuel_purchase_orders FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')))
  WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role IN ('superviseur_pompiste', 'admin', 'daf')));

COMMIT;
