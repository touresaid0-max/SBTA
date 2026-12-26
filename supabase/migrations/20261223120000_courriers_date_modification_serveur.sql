-- Courriers : date de dernière modification tenue par le serveur (23/12/2026)
--
-- Les postes lisent maintenant seulement les courriers modifiés depuis leur dernière lecture, au lieu
-- de tout relire toutes les 30 secondes. Or updated_at venait du poste (heure du poste, parfois
-- celle d'un enregistrement hors ligne fait des heures plus tôt) et certaines fonctions, comme la
-- réception par scan, ne la changeaient pas. Le serveur la met désormais à chaque écriture.
-- Aucune donnée existante n'est modifiée ; les règles d'accès (RLS) ne changent pas.

CREATE OR REPLACE FUNCTION public.parcels_set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_parcels_updated_at ON public.parcels;
CREATE TRIGGER trg_parcels_updated_at
  BEFORE INSERT OR UPDATE ON public.parcels
  FOR EACH ROW EXECUTE FUNCTION public.parcels_set_updated_at();

CREATE INDEX IF NOT EXISTS idx_parcels_updated_at ON public.parcels (updated_at);
