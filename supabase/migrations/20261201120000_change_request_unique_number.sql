/*
# Demandes de modification : plus d'erreur « duplicate key ... request_number »

Le numéro d'une demande (CR-AAAAMM-NNNN) était calculé comme « nombre de demandes du mois + 1 ».
Des demandes du mois ayant été supprimées, ce nombre retombe sur un numéro déjà donné : la
demande est refusée (« duplicate key value violates unique constraint
operation_change_requests_request_number_key »), et le guichet ne peut plus rien demander.

Correction, sans toucher à la fonction d'envoi ni aux demandes existantes : juste avant
l'enregistrement, si le numéro existe déjà, la base donne le numéro suivant le plus grand du
mois. Un verrou évite que deux demandes envoyées au même moment prennent le même numéro.
*/
CREATE OR REPLACE FUNCTION public.trg_change_request_unique_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prefix text;
  v_next   int;
BEGIN
  -- One request numbered at a time
  PERFORM pg_advisory_xact_lock(hashtext('operation_change_requests.request_number'));
  v_prefix := coalesce(substring(NEW.request_number from '^(CR-\d{6})-'), 'CR-' || to_char(now(), 'YYYYMM'));
  IF NEW.request_number IS NULL
     OR EXISTS (SELECT 1 FROM operation_change_requests r WHERE r.request_number = NEW.request_number) THEN
    SELECT coalesce(max(substring(r.request_number from '-(\d+)$')::int), 0) + 1 INTO v_next
      FROM operation_change_requests r
     WHERE r.request_number LIKE v_prefix || '-%';
    NEW.request_number := v_prefix || '-' || lpad(v_next::text, 4, '0');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_change_request_unique_number ON public.operation_change_requests;
CREATE TRIGGER trg_change_request_unique_number
  BEFORE INSERT ON public.operation_change_requests
  FOR EACH ROW EXECUTE FUNCTION public.trg_change_request_unique_number();

-- Contrôle : le prochain numéro du mois en cours
SELECT 'CR-' || to_char(now(), 'YYYYMM') || '-' ||
       lpad((coalesce(max(substring(request_number from '-(\d+)$')::int), 0) + 1)::text, 4, '0') AS prochain_numero
FROM operation_change_requests
WHERE request_number LIKE 'CR-' || to_char(now(), 'YYYYMM') || '-%';
