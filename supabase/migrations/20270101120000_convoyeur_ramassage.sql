-- Convoyeur des ramassages (vocaux du 01/01/2027)
--
-- Les guichets des villes intermédiaires déclarent des ramassages : en plus du chauffeur, ils
-- doivent pouvoir indiquer le convoyeur, et le ticket du ramassage doit l'afficher.
--   1. Nouveau rôle « convoyeur » : l'administrateur crée les convoyeurs dans Admin › Utilisateurs,
--      comme les chauffeurs (liste actuelle des rôles de la base gardée telle quelle).
--   2. Le ramassage garde son convoyeur (nom et compte), à côté du nom du chauffeur.
-- Les guichetiers lisent déjà les comptes du personnel : aucune règle d'accès à changer.
-- Aucune donnée existante n'est modifiée. On peut relancer ce script sans risque.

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
    CONTINUE WHEN v_def IS NULL OR v_def ~ '\mconvoyeur\M';
    -- Two spellings: ARRAY['admin'::text, …] or '{admin,…}'::text[] (after a rewrite)
    IF position('{' IN v_def) > 0 THEN
      SELECT array_agg(DISTINCT trim(x) ORDER BY trim(x)) INTO v_roles
        FROM unnest(string_to_array(substring(v_def FROM '\{([^}]*)\}'), ',')) AS x;
    ELSE
      SELECT array_agg(DISTINCT r.m[1] ORDER BY r.m[1]) INTO v_roles
        FROM regexp_matches(v_def, '''([a-z_]+)''', 'g') AS r(m);
    END IF;
    IF v_roles IS NULL OR NOT ('chauffeur' = ANY (v_roles)) THEN
      RAISE EXCEPTION 'Liste des rôles de % illisible : %', v_name, v_def;
    END IF;
    v_roles := v_roles || 'convoyeur'::text;
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', v_table, v_name);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (role = ANY (%L::text[]))', v_table, v_name, v_roles);
  END LOOP;
END $$;

-- 2. Le convoyeur du ramassage, à côté du chauffeur (driver_name)
ALTER TABLE public.ramassage_notifications ADD COLUMN IF NOT EXISTS convoyeur_id uuid REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.ramassage_notifications ADD COLUMN IF NOT EXISTS convoyeur_name text;
COMMENT ON COLUMN public.ramassage_notifications.convoyeur_name IS 'Convoyeur du ramassage (facultatif), imprimé sous le chauffeur sur le bordereau';

COMMIT;
