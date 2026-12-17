-- Convois : montant et dépenses dans les rapports, même une fois le convoi terminé (17/12/2026)
--
-- Un convoi qui laisse des places est désormais vendu au guichet : son départ a un montant de convoi
-- ET des billets. Les rapports prenaient le montant du convoi seulement tant que le départ avait le
-- statut « convoi », et ignoraient alors ses billets ; une fois le départ terminé (la nuit suivante),
-- ils ne comptaient plus que les billets : 0 F pour les convois terminés.
--
-- Règle : un départ qui a un convoi compte le montant du convoi + ses billets, et les dépenses du
-- convoi + celles du guichet, quel que soit son statut. Un aller-retour a UN montant pour les deux
-- trajets : il est compté une fois, à l'aller. Un convoi annulé compte 0.
--
-- Aucune donnée n'est modifiée. Les droits des fonctions et des vues sont conservés.

-- Montants à compter pour chaque convoi (0 pour le trajet retour et pour un départ annulé)
CREATE OR REPLACE VIEW public.convoy_counted WITH (security_invoker = true) AS
SELECT c.id AS convoy_id,
       c.schedule_id,
       c.trip_type,
       c.passengers_count,
       c.amount AS amount_typed,
       k.is_return,
       CASE WHEN k.skip THEN 0 ELSE coalesce(c.amount, 0) END::numeric           AS amount,
       CASE WHEN k.skip THEN 0 ELSE coalesce(c.ratio_amount, 0) END::numeric     AS ratio_amount,
       CASE WHEN k.skip THEN 0 ELSE coalesce(c.carburant_amount, 0) END::numeric AS carburant_amount,
       CASE WHEN k.skip THEN 0 ELSE coalesce(c.peage_amount, 0) END::numeric     AS peage_amount,
       CASE WHEN k.skip THEN 0 ELSE coalesce(c.autres_amount, 0) END::numeric    AS autres_amount
FROM public.convoys c
JOIN public.schedules s ON s.id = c.schedule_id
CROSS JOIN LATERAL (
  SELECT r.is_return, (r.is_return OR coalesce(s.status, '') = 'annule') AS skip
  FROM (SELECT EXISTS (SELECT 1 FROM public.convoys o WHERE o.return_convoy_id = c.id) AS is_return) r
) k;

REVOKE ALL ON public.convoy_counted FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.convoy_counted FROM authenticated;
GRANT SELECT ON public.convoy_counted TO authenticated, service_role;

-- Remplace un passage exact d'une définition ; refuse si le passage n'y est pas une seule fois
CREATE OR REPLACE FUNCTION pg_temp.sub1(d text, a text, b text) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE n int := (length(d) - length(replace(d, a, ''))) / length(a);
BEGIN
  IF n <> 1 THEN RAISE EXCEPTION 'Passage trouvé % fois : %', n, left(a, 120); END IF;
  RETURN replace(d, a, b);
END $f$;

DO $mig$
DECLARE
  d text;
BEGIN
  IF position('convoy_counted' IN pg_get_functiondef('public.voyage_report_rows(date,date,uuid[])'::regprocedure)) > 0 THEN
    RAISE NOTICE 'Migration déjà passée';
    RETURN;
  END IF;

  -- 1. Rapports détaillés voyage (DAF, gestionnaire, Agboville)
  d := replace(pg_get_functiondef('public.voyage_report_rows(date,date,uuid[])'::regprocedure), E'\r', '');
  d := pg_temp.sub1(d, '      s.status::text AS b_status,',
    '      -- Un convoi reste « convoi » dans le rapport, même terminé' || E'\n' ||
    '      (CASE WHEN cv.schedule_id IS NOT NULL AND s.status IS DISTINCT FROM ''annule'' THEN ''convoi'' ELSE s.status END)::text AS b_status,');
  d := pg_temp.sub1(d, E'(CASE WHEN s.status = ''convoi'' THEN coalesce(cv.amount, 0)\n            ELSE coalesce(res.amount, 0) + coalesce(mob.amount, 0) END)',
    '(coalesce(cv.amount, 0) + coalesce(res.amount, 0) + coalesce(mob.amount, 0))');
  d := pg_temp.sub1(d, '(CASE WHEN s.status = ''convoi'' THEN coalesce(cv.ratio_amount, 0)     ELSE coalesce(chg.ration, 0) END)',
    '(coalesce(cv.ratio_amount, 0) + coalesce(chg.ration, 0))');
  d := pg_temp.sub1(d, '(CASE WHEN s.status = ''convoi'' THEN coalesce(cv.carburant_amount, 0) ELSE coalesce(chg.carburant, 0) END)',
    '(coalesce(cv.carburant_amount, 0) + coalesce(chg.carburant, 0))');
  d := pg_temp.sub1(d, '(CASE WHEN s.status = ''convoi'' THEN coalesce(cv.peage_amount, 0)     ELSE coalesce(chg.peage, 0) END)',
    '(coalesce(cv.peage_amount, 0) + coalesce(chg.peage, 0))');
  d := pg_temp.sub1(d, '(CASE WHEN s.status = ''convoi'' THEN coalesce(cv.autres_amount, 0)    ELSE coalesce(chg.autres, 0) END)',
    '(coalesce(cv.autres_amount, 0) + coalesce(chg.autres, 0))');
  d := pg_temp.sub1(d, 'LEFT JOIN convoys cv ', 'LEFT JOIN public.convoy_counted cv ');
  EXECUTE d;

  -- 2. Recette par départ et par société (tableaux de bord DAF et gestionnaire, rapports par ligne, bus, chauffeur)
  SELECT replace(pg_get_functiondef(p.oid), E'\r', '') INTO STRICT d FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'schedule_company_revenue';
  d := pg_temp.sub1(d, E'    CASE WHEN s.status = ''convoi''\n      THEN COALESCE(cv.amount, 0)\n      ELSE COALESCE(SUM(r.total_price), 0)\n    END\n',
    E'    COALESCE(cv.amount, 0)\n    + COALESCE(SUM(r.total_price), 0)\n');
  d := pg_temp.sub1(d, E'LEFT JOIN convoys cv\n', E'LEFT JOIN public.convoy_counted cv\n');
  EXECUTE d;

  -- 3. Dépenses par départ et par société
  SELECT replace(pg_get_functiondef(p.oid), E'\r', '') INTO STRICT d FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'schedule_company_charges';
  d := pg_temp.sub1(d, '-- Charges convoi par départ (status = ''convoi'' uniquement)', '-- Charges convoi par départ (quel que soit le statut ; une fois pour un aller-retour)');
  d := pg_temp.sub1(d, E'FROM convoys cv\nJOIN schedules s ON s.id = cv.schedule_id AND s.status = ''convoi''',
    E'FROM public.convoy_counted cv\nJOIN schedules s ON s.id = cv.schedule_id');
  EXECUTE d;

  -- 4. Rapport financier du gestionnaire, par ligne : les convois gardent leur ligne « Convoi (…) »
  SELECT replace(pg_get_functiondef(p.oid), E'\r', '') INTO STRICT d FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'get_gestionnaire_revenue_by_route';
  d := pg_temp.sub1(d, 'coalesce(s.status = ''convoi'', false) AS conv',
    'coalesce(s.status IS DISTINCT FROM ''annule'' AND EXISTS (SELECT 1 FROM convoys cvx WHERE cvx.schedule_id = x.schedule_id), false) AS conv');
  EXECUTE d;

  -- 5. Détail des départs du gestionnaire
  SELECT replace(pg_get_functiondef(p.oid), E'\r', '') INTO STRICT d FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'get_gestionnaire_route_departures';
  d := pg_temp.sub1(d, '(CASE WHEN s.id IS NULL THEN ''ramassage_direct'' ELSE s.status END)::text AS b_status',
    '(CASE WHEN s.id IS NULL THEN ''ramassage_direct''' || E'\n' ||
    '            WHEN cv.schedule_id IS NOT NULL AND s.status IS DISTINCT FROM ''annule'' THEN ''convoi'' ELSE s.status END)::text AS b_status');
  d := pg_temp.sub1(d, E'(CASE WHEN s.status = ''convoi'' THEN coalesce(cv.amount, 0)\n            ELSE coalesce(res.amount, 0) + coalesce(mob.amount, 0) END)',
    '(coalesce(cv.amount, 0) + coalesce(res.amount, 0) + coalesce(mob.amount, 0))');
  d := pg_temp.sub1(d, 'LEFT JOIN convoys cv ', 'LEFT JOIN public.convoy_counted cv ');
  EXECUTE d;

  -- 6. Compte de résultat : le trajet retour et les convois annulés ne sont plus comptés
  SELECT replace(pg_get_functiondef(p.oid), E'\r', '') INTO STRICT d FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'compute_income_statement';
  d := pg_temp.sub1(d, 'AND c.created_at::date BETWEEN v_start_date AND v_end_date;',
    E'AND c.created_at::date BETWEEN v_start_date AND v_end_date\n' ||
    E'AND coalesce(s.status, '''') <> ''annule''\n' ||
    'AND NOT EXISTS (SELECT 1 FROM convoys o WHERE o.return_convoy_id = c.id);');
  EXECUTE d;

  -- 7. Récapitulatif des départs (chef de gare : rapport du jour, suivi des ventes, tableau de bord).
  --    Sièges vendus = billets ; sièges restants = places du car, moins les passagers du convoi, moins les billets
  d := pg_get_viewdef('public.schedule_receipt_summary'::regclass, true);
  d := regexp_replace(d, ';\s*$', '');
  d := pg_temp.sub1(d, E'        CASE\n            WHEN sch.status = ''convoi''::text THEN COALESCE(bus.capacity, bus.total_seats, 0)::bigint\n            ELSE COALESCE(res_agg.seats_sold, 0::bigint) + COALESCE(mob_agg.seats_sold, 0::bigint)\n        END AS seats_sold,',
    '    COALESCE(res_agg.seats_sold, 0::bigint) + COALESCE(mob_agg.seats_sold, 0::bigint) AS seats_sold,');
  d := pg_temp.sub1(d, E'WHEN sch.status = ''convoi''::text THEN 0::bigint\n', E'WHEN cv.schedule_id IS NOT NULL THEN
                CASE WHEN COALESCE(cv.passengers_count, 0) <= 0 THEN 0::bigint
                ELSE GREATEST(0::bigint, COALESCE(bus.capacity, bus.total_seats, 0) - cv.passengers_count - COALESCE(res_agg.seats_sold, 0::bigint) - COALESCE(mob_agg.seats_sold, 0::bigint)) END\n');
  d := pg_temp.sub1(d, E'WHEN sch.status = ''convoi''::text THEN COALESCE(cv.amount, 0::numeric)\n',
    E'WHEN cv.schedule_id IS NOT NULL THEN COALESCE(cv.amount, 0::numeric) + COALESCE(res_agg.total_ticket_amount, 0::numeric) + COALESCE(mob_agg.total_ticket_amount, 0::numeric)\n');
  d := pg_temp.sub1(d, 'WHEN sch.status = ''convoi''::text THEN COALESCE(cv.amount, 0::numeric) + COALESCE(ram_agg.ramassage_amount, 0::numeric) - (',
    'WHEN cv.schedule_id IS NOT NULL THEN COALESCE(cv.amount, 0::numeric) + COALESCE(res_agg.total_ticket_amount, 0::numeric) + COALESCE(mob_agg.total_ticket_amount, 0::numeric) + COALESCE(ram_agg.ramassage_amount, 0::numeric) - (');
  d := replace(d, 'WHEN sch.status = ''convoi''::text THEN', 'WHEN cv.schedule_id IS NOT NULL THEN');
  d := pg_temp.sub1(d, 'COALESCE(cv.amount, 0::numeric) AS convoy_amount', 'COALESCE(cv.amount_typed, 0::numeric) AS convoy_amount');
  d := pg_temp.sub1(d, 'LEFT JOIN convoys cv ON', 'LEFT JOIN public.convoy_counted cv ON');
  EXECUTE 'CREATE OR REPLACE VIEW public.schedule_receipt_summary AS ' || d;
END $mig$;
