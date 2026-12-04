-- Lot 2 : toutes les règles d'accès restantes du schéma public, rôle et identité calculés une seule fois par requête.
-- Appels sans argument get_…() / auth.uid() / auth.jwt() / auth.role() (fonctions STABLE ou IMMUTABLE) mis entre (SELECT …),
-- règles d'origine sauvegardées dans sbta_maintenance.rls_backup_lot2. Exécuté sur la base le 04/12/2026 ; contrôle :
-- aucune règle n'appelle de fonction renvoyant plusieurs lignes.

CREATE SCHEMA IF NOT EXISTS sbta_maintenance;
REVOKE ALL ON SCHEMA sbta_maintenance FROM PUBLIC, anon, authenticated;
CREATE TABLE IF NOT EXISTS sbta_maintenance.rls_backup_lot2 (
  tablename text, policyname text, cmd text, qual text, with_check text, qual_new text, check_new text,
  saved_at timestamptz DEFAULT now(),
  PRIMARY KEY (tablename, policyname)
);

INSERT INTO sbta_maintenance.rls_backup_lot2 (tablename, policyname, cmd, qual, with_check, qual_new, check_new)
WITH fn AS (
  SELECT CASE WHEN n.nspname = 'auth' THEN 'auth\.' ELSE '' END || p.proname AS nom
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.pronargs = 0 AND p.provolatile IN ('s', 'i')
    AND ((n.nspname = 'public' AND p.proname LIKE 'get\_%') OR (n.nspname = 'auth' AND p.proname IN ('uid', 'jwt', 'role')))
),
motif AS (
  -- appel « nom() » qui n'est pas déjà précédé de « SELECT »
  SELECT '(?<!SELECT )\m(' || string_agg(nom, '|' ORDER BY length(nom) DESC) || ')\(\)' AS re FROM fn
),
regles AS (
  SELECT pol.tablename, pol.policyname, pol.cmd, pol.qual, pol.with_check,
         -- une règle qui contient un de ces noms à l'intérieur d'un texte entre apostrophes n'est pas touchée :
         -- on compte les appels avec et sans les textes entre apostrophes, ils doivent être égaux
         CASE WHEN (SELECT count(*) FROM regexp_matches(coalesce(pol.qual, '') || ' ' || coalesce(pol.with_check, ''), m.re, 'g'))
                 = (SELECT count(*) FROM regexp_matches(regexp_replace(coalesce(pol.qual, '') || ' ' || coalesce(pol.with_check, ''), '''([^'']|'''')*''', '''''', 'g'), m.re, 'g'))
              THEN regexp_replace(pol.qual, m.re, '(SELECT \1())', 'g') ELSE pol.qual END AS qual_new,
         CASE WHEN (SELECT count(*) FROM regexp_matches(coalesce(pol.qual, '') || ' ' || coalesce(pol.with_check, ''), m.re, 'g'))
                 = (SELECT count(*) FROM regexp_matches(regexp_replace(coalesce(pol.qual, '') || ' ' || coalesce(pol.with_check, ''), '''([^'']|'''')*''', '''''', 'g'), m.re, 'g'))
              THEN regexp_replace(pol.with_check, m.re, '(SELECT \1())', 'g') ELSE pol.with_check END AS check_new
  FROM pg_policies pol CROSS JOIN motif m
  WHERE pol.schemaname = 'public'
)
SELECT tablename, policyname, cmd, qual, with_check, qual_new, check_new
FROM regles
WHERE qual IS DISTINCT FROM qual_new OR with_check IS DISTINCT FROM check_new
ON CONFLICT (tablename, policyname) DO NOTHING;   -- une 2e exécution ne remplace pas la sauvegarde d'origine

DO $$
DECLARE r record; n int := 0;
BEGIN
  FOR r IN SELECT b.* FROM sbta_maintenance.rls_backup_lot2 b
           JOIN pg_policies p ON p.schemaname = 'public' AND p.tablename = b.tablename AND p.policyname = b.policyname
           WHERE p.qual IS NOT DISTINCT FROM b.qual AND p.with_check IS NOT DISTINCT FROM b.with_check   -- pas encore allégée
  LOOP
    EXECUTE format('ALTER POLICY %I ON public.%I', r.policyname, r.tablename)
         || CASE WHEN r.qual_new  IS NOT NULL THEN format(' USING (%s)', r.qual_new) ELSE '' END
         || CASE WHEN r.check_new IS NOT NULL THEN format(' WITH CHECK (%s)', r.check_new) ELSE '' END;
    n := n + 1;
  END LOOP;
  RAISE NOTICE '% règles allégées', n;
END $$;


-- Résultat : nombre de règles allégées par table
SELECT tablename AS table_, count(*) AS regles_allegees
FROM sbta_maintenance.rls_backup_lot2 GROUP BY 1 ORDER BY 2 DESC, 1;
