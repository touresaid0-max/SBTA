/*
  Message de fin de ticket personnalisable (17/12/2026).

  « Merci de votre confiance ! » était écrit dans le code du reçu courrier ; pour les fêtes, la
  direction veut changer ce message. Admin › Personnalisation d'impression › « Message de fin de
  ticket » : une ou plusieurs lignes imprimées en bas du ticket de voyage, du ticket bagage et du
  reçu courrier (partie client). Vide : chaque ticket garde son message actuel.
*/
ALTER TABLE public.print_customization
  ADD COLUMN IF NOT EXISTS ticket_footer_lines text[] NOT NULL DEFAULT '{}';

NOTIFY pgrst, 'reload schema';
