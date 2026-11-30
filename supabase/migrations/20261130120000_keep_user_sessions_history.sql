/*
# Historique des connexions conservé (30/11/2026)

Le nettoyage de nuit (run_archive, 2 h) supprimait les user_sessions dont expires_at était passé
(règle « Sessions expirées », 0 mois) ; une connexion expire 24 h après son ouverture : l'historique
des connexions (Connexions en direct → historique d'un utilisateur) ne montrait que 1 ou 2 jours.
La règle garde maintenant 24 mois, comptés sur la date de connexion. Aucune donnée supprimée.
*/
UPDATE archive_policies
   SET date_column = 'logged_in_at',
       retention_months = 24,
       label = 'Historique des connexions'
 WHERE source_table = 'user_sessions';
