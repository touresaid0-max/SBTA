/*
# Gestionnaire : plusieurs sociétés, une active à la fois (14/12/2026)

## Demande
Comme pour le comptable, l'administrateur coche une ou plusieurs sociétés pour un gestionnaire.
Le gestionnaire travaille sur UNE société à la fois et en change par un sélecteur.

## Principe
La société active reste `users.company_id` : tous les écrans, rapports et règles d'accès du
gestionnaire (get_gestionnaire_company_id, RLS…) continuent de fonctionner sans changement.
1. Table `gestionnaire_companies` (comme `comptable_companies`) : les sociétés permises.
2. `sync_gestionnaire_companies(utilisateur, sociétés)` : l'administrateur enregistre la liste ;
   si la société active n'en fait plus partie, la première de la liste devient active.
3. `set_gestionnaire_active_company(société)` : le gestionnaire change de société active,
   seulement vers une société de sa liste.
4. Les gestionnaires existants gardent leur société : elle est recopiée dans la table.
*/

CREATE TABLE IF NOT EXISTS public.gestionnaire_companies (
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, company_id)
);

ALTER TABLE public.gestionnaire_companies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gestionnaire_companies_select ON public.gestionnaire_companies;
CREATE POLICY gestionnaire_companies_select ON public.gestionnaire_companies
  FOR SELECT TO authenticated
  USING (user_id = auth.uid()
         OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role = 'admin'));

-- Écritures : uniquement par les fonctions ci-dessous (aucune règle d'écriture directe)

-- Les gestionnaires existants : leur société actuelle devient leur première société permise
INSERT INTO public.gestionnaire_companies (user_id, company_id)
SELECT u.id, u.company_id
FROM public.users u
JOIN auth.users au ON au.id = u.id
WHERE u.role = 'gestionnaire' AND u.company_id IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.sync_gestionnaire_companies(p_user_id uuid, p_company_ids uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ids uuid[] := ARRAY(SELECT DISTINCT x FROM unnest(coalesce(p_company_ids, '{}')) AS x WHERE x IS NOT NULL);
  v_active uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = auth.uid() AND role = 'admin') THEN
    RAISE EXCEPTION 'Seul un administrateur peut affecter les sociétés d''un gestionnaire';
  END IF;
  IF cardinality(v_ids) = 0 THEN
    RAISE EXCEPTION 'Affectez au moins une société au gestionnaire';
  END IF;

  DELETE FROM gestionnaire_companies WHERE user_id = p_user_id AND NOT (company_id = ANY (v_ids));
  INSERT INTO gestionnaire_companies (user_id, company_id)
  SELECT p_user_id, x FROM unnest(v_ids) AS x
  ON CONFLICT DO NOTHING;

  -- La société active doit être une société permise
  SELECT company_id INTO v_active FROM users WHERE id = p_user_id;
  IF v_active IS NULL OR NOT (v_active = ANY (v_ids)) THEN
    UPDATE users SET company_id = v_ids[1] WHERE id = p_user_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_gestionnaire_companies(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_gestionnaire_companies(uuid, uuid[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_gestionnaire_active_company(p_company_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = auth.uid() AND role = 'gestionnaire') THEN
    RAISE EXCEPTION 'Réservé aux gestionnaires';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM gestionnaire_companies WHERE user_id = auth.uid() AND company_id = p_company_id) THEN
    RAISE EXCEPTION 'Cette société ne vous est pas affectée';
  END IF;
  UPDATE users SET company_id = p_company_id WHERE id = auth.uid();
END;
$$;

REVOKE ALL ON FUNCTION public.set_gestionnaire_active_company(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_gestionnaire_active_company(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
