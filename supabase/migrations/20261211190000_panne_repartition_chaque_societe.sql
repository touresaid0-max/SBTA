/*
# Panne répartie : chaque société retrouve sa part, dans tous les rapports (11/12/2026)

## Constat (SBTA test, départ Adjame - Bouake du 11/12/2026)
Car 829KC02 (ETL) en panne, remplacé par AA-546-KV-01 (SBTA). Solde net 393 499 réparti :
193 499 pour ETL, 200 000 pour SBTA.
1. schedule_company_revenue (tableau de bord, recettes par ligne / bus / chauffeur, série du
   jour du gestionnaire ; rapports du DAF) : la migration du 15/10/2026 (ramassages directs) a
   réécrit la fonction en perdant la ligne de la société bénéficiaire. ETL recevait sa part,
   SBTA ne recevait jamais ses 200 000.
2. voyage_report_rows (« Rapports détaillés voyage » du DAF, du gestionnaire, de Gestion
   Agboville) : ignorait la répartition. Le départ entier allait à la société du car actuel (le
   car de remplacement, SBTA) ; ETL n'y apparaissait pas.

## Correction
1. schedule_company_revenue : la ligne de la société bénéficiaire est remise, telle qu'elle était
   avant le 15/10/2026 ; la correction des ramassages directs du 15/10 est gardée à l'identique.
2. voyage_report_rows : un départ dont la panne est répartie entre deux sociétés donne deux lignes :
   - le car en panne et sa société, avec les tickets diminués de la part transférée (rôle
     'panne_origine') ;
   - le car de remplacement et la société bénéficiaire, avec la part transférée (rôle
     'panne_beneficiaire', sans sièges ni dépenses).
   Le filtre par société d'un gestionnaire porte sur chaque ligne : chacun voit sa part.
   Les totaux du départ ne changent pas (la somme des deux lignes = le départ).

## Sécurité
Aucune table, colonne ni règle d'accès modifiée ; aucune donnée modifiée. Mêmes droits sur les
fonctions (CREATE OR REPLACE, même signature).
*/

CREATE OR REPLACE FUNCTION public.schedule_company_revenue(p_from date, p_to date)
RETURNS TABLE(
  schedule_id uuid,
  schedule_date date,
  bus_id uuid,
  driver_id uuid,
  route_id uuid,
  station_id uuid,
  company_id uuid,
  revenue numeric,
  gross_revenue numeric,
  transferred_amount numeric,
  is_beneficiary boolean,
  breakdown_id uuid,
  breakdown_status text,
  split_reason text,
  replacement_at timestamp with time zone
)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
WITH gross AS (
  SELECT
    s.id                          AS sid,
    s.departure_datetime::date     AS sdate,
    s.bus_id                      AS g_bus_id,
    s.driver_id                   AS g_driver_id,
    s.route_id                    AS g_route_id,
    s.departure_station_id        AS g_station_id,
    CASE WHEN s.status = 'convoi'
      THEN COALESCE(cv.amount, 0)
      ELSE COALESCE(SUM(r.total_price), 0)
    END
    + COALESCE(ram.ramassage_total, 0)
    + COALESCE(mob.mob_total, 0)         AS gross_rev
  FROM schedules s
  LEFT JOIN reservations r
    ON r.schedule_id = s.id
    AND r.status IN ('confirmee','utilisee')
  LEFT JOIN convoys cv
    ON cv.schedule_id = s.id
  LEFT JOIN (
    SELECT schedule_id, SUM(amount) AS ramassage_total
    FROM ramassage_collections
    WHERE schedule_id IS NOT NULL
    GROUP BY schedule_id
  ) ram ON ram.schedule_id = s.id
  LEFT JOIN (
    SELECT schedule_id, SUM(unit_price * seats_count) AS mob_total
    FROM mobile_bookings
    WHERE status = 'confirmed'
    GROUP BY schedule_id
  ) mob ON mob.schedule_id = s.id
  WHERE s.departure_datetime::date BETWEEN p_from AND p_to
  GROUP BY s.id, s.departure_datetime, s.bus_id, s.driver_id,
    s.route_id, s.departure_station_id, s.status, cv.amount, ram.ramassage_total, mob.mob_total
),
br AS (
  SELECT DISTINCT ON (sb.schedule_id)
    sb.schedule_id,
    sb.id                                  AS bid,
    sb.status                              AS b_status,
    sb.original_company_id,
    sb.beneficiary_company_id,
    sb.original_bus_id,
    sb.replacement_bus_id,
    sb.original_driver_id,
    sb.replacement_driver_id,
    sb.station_id                          AS b_station_id,
    sb.route_id                            AS b_route_id,
    COALESCE(sb.amount_replacement_company, 0) AS amt_benef,
    COALESCE(sb.amount_original_company, 0)    AS amt_orig,
    sb.split_reason,
    sb.replacement_at
  FROM schedule_breakdowns sb
  ORDER BY sb.schedule_id, sb.breakdown_at DESC
)
SELECT
  g.sid,
  g.sdate,
  COALESCE(br.original_bus_id,    g.g_bus_id)     AS bus_id,
  COALESCE(br.original_driver_id, g.g_driver_id)  AS driver_id,
  COALESCE(br.b_route_id,         g.g_route_id)   AS route_id,
  COALESCE(br.b_station_id,       g.g_station_id) AS station_id,
  COALESCE(br.original_company_id, b.company_id)  AS company_id,
  CASE
    WHEN br.b_status = 'cloture'
      AND br.beneficiary_company_id IS NOT NULL
      AND br.beneficiary_company_id <> br.original_company_id
      AND br.amt_benef > 0
    THEN g.gross_rev - br.amt_benef
    ELSE g.gross_rev
  END                                             AS revenue,
  g.gross_rev                                     AS gross_revenue,
  CASE
    WHEN br.b_status = 'cloture'
      AND br.beneficiary_company_id IS NOT NULL
      AND br.beneficiary_company_id <> br.original_company_id
      AND br.amt_benef > 0
    THEN br.amt_benef
    ELSE 0
  END                                             AS transferred_amount,
  false                                           AS is_beneficiary,
  br.bid                                          AS breakdown_id,
  br.b_status                                     AS breakdown_status,
  br.split_reason                                 AS split_reason,
  br.replacement_at                               AS replacement_at
FROM gross g
LEFT JOIN buses b ON b.id = g.g_bus_id
LEFT JOIN br    ON br.schedule_id = g.sid

UNION ALL

-- Beneficiary row (only for inter-company splits)
SELECT
  g.sid,
  g.sdate,
  COALESCE(br.replacement_bus_id, g.g_bus_id)      AS bus_id,
  COALESCE(br.replacement_driver_id, g.g_driver_id) AS driver_id,
  COALESCE(br.b_route_id, g.g_route_id)            AS route_id,
  COALESCE(br.b_station_id, g.g_station_id)        AS station_id,
  br.beneficiary_company_id                         AS company_id,
  br.amt_benef                                      AS revenue,
  g.gross_rev                                       AS gross_revenue,
  br.amt_benef                                      AS transferred_amount,
  true                                              AS is_beneficiary,
  br.bid                                            AS breakdown_id,
  br.b_status                                       AS breakdown_status,
  br.split_reason                                   AS split_reason,
  br.replacement_at                                 AS replacement_at
FROM gross g
JOIN br ON br.schedule_id = g.sid
WHERE br.b_status = 'cloture'
  AND br.beneficiary_company_id IS NOT NULL
  AND br.beneficiary_company_id <> br.original_company_id
  AND br.amt_benef > 0

UNION ALL

SELECT
  rc.id                                           AS schedule_id,
  COALESCE(rn.departure_datetime::date, rn.collected_at::date, rn.created_at::date, rc.created_at::date) AS schedule_date,
  COALESCE(rn.bus_id, direct_bus.id)              AS bus_id,
  NULL::uuid                                       AS driver_id,
  rn.route_id                                      AS route_id,
  COALESCE(rc.station_id, rn.origin_station_id)   AS station_id,
  COALESCE(rn.company_id, direct_bus.company_id)   AS company_id,
  rc.amount                                        AS revenue,
  rc.amount                                        AS gross_revenue,
  0::numeric                                       AS transferred_amount,
  false                                            AS is_beneficiary,
  NULL::uuid                                       AS breakdown_id,
  NULL::text                                       AS breakdown_status,
  NULL::text                                       AS split_reason,
  NULL::timestamptz                                AS replacement_at
FROM ramassage_collections rc
LEFT JOIN ramassage_notifications rn
  ON rn.local_depart_id = rc.local_depart_id
LEFT JOIN buses direct_bus
  ON direct_bus.registration_number = rn.bus_registration
WHERE rc.schedule_id IS NULL
  AND COALESCE(rc.amount, 0) > 0
  AND COALESCE(rn.departure_datetime::date, rn.collected_at::date, rn.created_at::date, rc.created_at::date)
    BETWEEN p_from AND p_to;
$function$;


CREATE OR REPLACE FUNCTION public.voyage_report_rows(p_from date, p_to date, p_company_ids uuid[] DEFAULT NULL)
 RETURNS TABLE(schedule_id uuid, departure_datetime timestamp with time zone, departure_number integer, status text, route_id uuid, route_name text, station_id uuid, station_name text, arrival_station_name text, counter_id uuid, counter_number text, bus_id uuid, bus_registration text, company_id uuid, company_name text, capacity integer, seats_sold integer, tickets_amount numeric, baggage_count integer, baggage_amount numeric, ramassage_amount numeric, exp_ration numeric, exp_carburant numeric, exp_peage numeric, exp_autres numeric, share_role text, seat_from integer, seat_to integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH s AS (
    SELECT sc.*
    FROM schedules sc
    WHERE sc.departure_datetime::date BETWEEN p_from AND p_to
      -- The departures of these companies only (the company of their bus, or a company of its
      -- breakdown split); NULL: all. The rows are filtered by company at the end.
      AND (p_company_ids IS NULL
           OR EXISTS (SELECT 1 FROM buses bx WHERE bx.id = sc.bus_id AND bx.company_id = ANY (p_company_ids))
           OR EXISTS (SELECT 1 FROM schedule_breakdowns bdx WHERE bdx.schedule_id = sc.id
                        AND (bdx.original_company_id = ANY (p_company_ids) OR bdx.beneficiary_company_id = ANY (p_company_ids))))
  ),
  -- Breakdown split between two companies (11/12/2026): the gestionnaire gave a part of the
  -- departure's balance to the company of the replacement bus. The departure row goes back to
  -- the broken-down bus and its company, less that part; the part is a row of its own for the
  -- other company. Same rule as schedule_company_revenue (the other reports).
  bk AS (
    SELECT DISTINCT ON (sb.schedule_id)
           sb.schedule_id AS k_sid, sb.original_bus_id AS k_obus, sb.original_company_id AS k_ocomp,
           sb.replacement_bus_id AS k_rbus, sb.beneficiary_company_id AS k_bcomp,
           coalesce(sb.amount_replacement_company, 0)::numeric AS k_amount
    FROM schedule_breakdowns sb
    WHERE sb.schedule_id IN (SELECT s.id FROM s)
      AND sb.status = 'cloture'
      AND sb.beneficiary_company_id IS NOT NULL
      AND sb.beneficiary_company_id IS DISTINCT FROM sb.original_company_id
      AND coalesce(sb.amount_replacement_company, 0) > 0
    ORDER BY sb.schedule_id, sb.breakdown_at DESC
  ),
  res AS (
    SELECT r.schedule_id AS sid,
           sum(coalesce(nullif(r.total_seats, 0), cardinality(r.seat_numbers), 1))::integer AS seats,
           coalesce(sum(r.total_price), 0)::numeric AS amount
    FROM reservations r
    WHERE r.schedule_id IN (SELECT s.id FROM s)
      AND coalesce(r.status, '') NOT IN ('annulee', 'annule', 'cancelled', 'remboursee')
      AND (r.status IN ('confirmee', 'utilisee', 'confirmed', 'paid')
           OR r.payment_status IN ('payee', 'paid'))
    GROUP BY r.schedule_id
  ),
  mob AS (
    SELECT m.schedule_id AS sid,
           coalesce(sum(m.seats_count), 0)::integer AS seats,
           coalesce(sum(m.unit_price * m.seats_count), 0)::numeric AS amount
    FROM mobile_bookings m
    WHERE m.schedule_id IN (SELECT s.id FROM s) AND m.status = 'confirmed'
    GROUP BY m.schedule_id
  ),
  bag AS (
    SELECT b.schedule_id AS sid, count(*)::integer AS n, coalesce(sum(b.price), 0)::numeric AS amount
    FROM baggage_tickets b
    WHERE b.schedule_id IN (SELECT s.id FROM s)
    GROUP BY b.schedule_id
  ),
  ram AS (
    SELECT rc.schedule_id AS sid, coalesce(sum(rc.amount), 0)::numeric AS amount
    FROM ramassage_collections rc
    WHERE rc.schedule_id IN (SELECT s.id FROM s)
    GROUP BY rc.schedule_id
  ),
  chg AS (
    SELECT cc.schedule_id AS sid,
           coalesce(sum(cc.amount) FILTER (WHERE cc.charge_type = 'ration'), 0)::numeric AS ration,
           coalesce(sum(cc.amount) FILTER (WHERE cc.charge_type IN ('carburant_complement', 'carburant')), 0)::numeric AS carburant,
           coalesce(sum(cc.amount) FILTER (WHERE cc.charge_type = 'peage'), 0)::numeric AS peage,
           coalesce(sum(cc.amount) FILTER (WHERE cc.charge_type NOT IN ('ration', 'carburant_complement', 'carburant', 'peage')), 0)::numeric AS autres
    FROM counter_charges cc
    WHERE cc.schedule_id IN (SELECT s.id FROM s) AND coalesce(cc.status, '') <> 'rejete'
    GROUP BY cc.schedule_id
  ),
  -- One row per departure, as before
  b AS (
    SELECT
      s.id AS b_id,
      s.departure_datetime::timestamptz AS b_dt,
      -- N° du départ tel que le guichet le voit et l'imprime (n° de ligne, sans les annulés ;
      -- n° continu pour les gares réglées ainsi), à défaut le compteur du guichet (11/12/2026)
      coalesce(s.route_number, s.departure_number)::integer AS b_no,
      s.status::text AS b_status,
      s.route_id AS b_route_id,
      coalesce(ro.name, s.route_name)::text AS b_route,
      s.departure_station_id AS b_station_id,
      st.name::text AS b_station,
      sa.name::text AS b_arrival,
      s.counter_id AS b_counter_id,
      co.counter_number::text AS b_counter,
      s.bus_id AS b_bus_id,
      bu.registration_number::text AS b_bus,
      bu.company_id AS b_company_id,
      cp.name::text AS b_company,
      coalesce(nullif(s.seats_total, 0), nullif(bu.total_seats, 0), 0)::integer AS b_capacity,
      (coalesce(res.seats, 0) + coalesce(mob.seats, 0))::integer AS b_seats,
      (CASE WHEN s.status = 'convoi' THEN coalesce(cv.amount, 0)
            ELSE coalesce(res.amount, 0) + coalesce(mob.amount, 0) END)::numeric AS b_tickets,
      coalesce(bag.n, 0)::integer AS b_bag_n,
      coalesce(bag.amount, 0)::numeric AS b_bag,
      coalesce(ram.amount, 0)::numeric AS b_ram,
      (CASE WHEN s.status = 'convoi' THEN coalesce(cv.ratio_amount, 0)     ELSE coalesce(chg.ration, 0) END)::numeric AS b_ration,
      (CASE WHEN s.status = 'convoi' THEN coalesce(cv.carburant_amount, 0) ELSE coalesce(chg.carburant, 0) END)::numeric AS b_carburant,
      (CASE WHEN s.status = 'convoi' THEN coalesce(cv.peage_amount, 0)     ELSE coalesce(chg.peage, 0) END)::numeric AS b_peage,
      (CASE WHEN s.status = 'convoi' THEN coalesce(cv.autres_amount, 0)    ELSE coalesce(chg.autres, 0) END)::numeric AS b_autres
    FROM s
    LEFT JOIN routes ro    ON ro.id = s.route_id
    LEFT JOIN stations st  ON st.id = s.departure_station_id
    LEFT JOIN stations sa  ON sa.id = s.arrival_station_id
    LEFT JOIN counters co  ON co.id = s.counter_id
    LEFT JOIN buses bu     ON bu.id = s.bus_id
    LEFT JOIN companies cp ON cp.id = bu.company_id
    LEFT JOIN res ON res.sid = s.id
    LEFT JOIN mob ON mob.sid = s.id
    LEFT JOIN bag ON bag.sid = s.id
    LEFT JOIN ram ON ram.sid = s.id
    LEFT JOIN chg ON chg.sid = s.id
    LEFT JOIN convoys cv   ON cv.schedule_id = s.id   -- one convoy per departure at most (unique)
  ),
  sh AS (
    SELECT x.* FROM public.schedule_station_shares(
      ARRAY(SELECT s.id FROM s WHERE cardinality(s.shared_station_ids) > 0)) x
  ),
  -- What the partner stations take from each shared departure
  ps AS (
    SELECT sh.schedule_id AS p_id, sum(sh.seats_alloc) AS p_n, sum(sh.seats_sold) AS p_seats,
           sum(sh.tickets_amount) AS p_tickets, sum(sh.baggage_count) AS p_bag_n, sum(sh.baggage_amount) AS p_bag,
           sum(sh.exp_ration) AS p_ration, sum(sh.exp_carburant) AS p_carburant,
           sum(sh.exp_peage) AS p_peage, sum(sh.exp_autres) AS p_autres
    FROM sh WHERE sh.share_role = 'partenaire' GROUP BY sh.schedule_id
  ),
  rows_out AS (
    -- The departure, at its station: the whole departure, or what the partners leave it
    SELECT b.b_id, b.b_dt, b.b_no, b.b_status, b.b_route_id, b.b_route, b.b_station_id, b.b_station,
           b.b_arrival, b.b_counter_id, b.b_counter,
           coalesce(bk.k_obus, b.b_bus_id) AS bus_o,
           (CASE WHEN bk.k_sid IS NOT NULL THEN obu.registration_number ELSE b.b_bus END)::text AS busreg_o,
           coalesce(bk.k_ocomp, b.b_company_id) AS comp_o,
           (CASE WHEN bk.k_sid IS NOT NULL THEN ocp.name ELSE b.b_company END)::text AS compname_o,
           greatest(b.b_capacity - coalesce(ps.p_n, 0), 0)::integer AS capacity_o,
           (b.b_seats - coalesce(ps.p_seats, 0))::integer AS seats_o,
           (b.b_tickets - coalesce(ps.p_tickets, 0) - coalesce(bk.k_amount, 0))::numeric AS tickets_o,
           (b.b_bag_n - coalesce(ps.p_bag_n, 0))::integer AS bag_n_o,
           (b.b_bag - coalesce(ps.p_bag, 0))::numeric AS bag_o,
           b.b_ram AS ram_o,
           (b.b_ration - coalesce(ps.p_ration, 0))::numeric AS ration_o,
           (b.b_carburant - coalesce(ps.p_carburant, 0))::numeric AS carburant_o,
           (b.b_peage - coalesce(ps.p_peage, 0))::numeric AS peage_o,
           (b.b_autres - coalesce(ps.p_autres, 0))::numeric AS autres_o,
           (CASE WHEN ps.p_id IS NOT NULL THEN 'principale' WHEN bk.k_sid IS NOT NULL THEN 'panne_origine' END)::text AS role_o,
           (CASE WHEN ps.p_id IS NOT NULL THEN mn.seat_from END)::integer AS from_o,
           (CASE WHEN ps.p_id IS NOT NULL THEN mn.seat_to END)::integer AS to_o,
           0 AS ord
    FROM b
    LEFT JOIN ps ON ps.p_id = b.b_id
    LEFT JOIN sh mn ON mn.schedule_id = b.b_id AND mn.share_role = 'principale'
    LEFT JOIN bk ON bk.k_sid = b.b_id
    LEFT JOIN buses obu ON obu.id = bk.k_obus
    LEFT JOIN companies ocp ON ocp.id = bk.k_ocomp
    UNION ALL
    -- The part given to the company of the replacement bus (breakdown split): its own row
    SELECT b.b_id, b.b_dt, b.b_no, b.b_status, b.b_route_id, b.b_route, b.b_station_id, b.b_station,
           b.b_arrival, b.b_counter_id, b.b_counter, bk.k_rbus, rbu2.registration_number::text,
           bk.k_bcomp, bcp.name::text,
           0, 0, bk.k_amount, 0, 0::numeric, 0::numeric,
           0::numeric, 0::numeric, 0::numeric, 0::numeric,
           'panne_beneficiaire'::text, NULL::integer, NULL::integer, 3
    FROM bk
    JOIN b ON b.b_id = bk.k_sid
    LEFT JOIN buses rbu2 ON rbu2.id = bk.k_rbus
    LEFT JOIN companies bcp ON bcp.id = bk.k_bcomp
    UNION ALL
    -- The share of each partner station
    SELECT b.b_id, b.b_dt, b.b_no, b.b_status, b.b_route_id, b.b_route, sh.station_id, pst.name::text,
           b.b_arrival, sh.counter_id, pco.counter_number::text, b.b_bus_id, b.b_bus, b.b_company_id, b.b_company,
           sh.seats_alloc, sh.seats_sold, sh.tickets_amount, sh.baggage_count, sh.baggage_amount, 0::numeric,
           sh.exp_ration, sh.exp_carburant, sh.exp_peage, sh.exp_autres,
           'partenaire'::text, sh.seat_from, sh.seat_to, 1
    FROM sh
    JOIN b ON b.b_id = sh.schedule_id
    LEFT JOIN stations pst ON pst.id = sh.station_id
    LEFT JOIN counters pco ON pco.id = sh.counter_id
    WHERE sh.share_role = 'partenaire'
    UNION ALL
    -- A ramassage without departure: its own row (no departure, no trip, no seats)
    SELECT rc.id, coalesce(n.departure_datetime, n.collected_at, rc.created_at)::timestamptz,
           NULL::integer, 'ramassage'::text, NULL::uuid,
           coalesce(nullif(n.route_name, ''), 'Ramassage direct')::text,
           rc.station_id, rst.name::text, NULL::text,
           n.counter_id, coalesce(rco.counter_number, n.counter_number)::text,
           n.bus_id, coalesce(rbu.registration_number, n.bus_registration)::text,
           rbu.company_id, rcp.name::text,
           0, 0, 0::numeric, 0, 0::numeric, coalesce(rc.amount, 0)::numeric,
           0::numeric, 0::numeric, 0::numeric, 0::numeric,
           'ramassage'::text, NULL::integer, NULL::integer, 2
    FROM ramassage_collections rc
    LEFT JOIN ramassage_notifications n ON n.local_depart_id = rc.local_depart_id
    LEFT JOIN stations rst  ON rst.id = rc.station_id
    LEFT JOIN counters rco  ON rco.id = n.counter_id
    LEFT JOIN buses rbu     ON rbu.id = n.bus_id
    LEFT JOIN companies rcp ON rcp.id = rbu.company_id
    WHERE rc.schedule_id IS NULL
      AND coalesce(n.departure_datetime, n.collected_at, rc.created_at)::date BETWEEN p_from AND p_to
      AND (p_company_ids IS NULL OR rbu.company_id = ANY (p_company_ids))
  )
  SELECT o.b_id, o.b_dt, o.b_no, o.b_status, o.b_route_id, o.b_route, o.b_station_id, o.b_station,
         o.b_arrival, o.b_counter_id, o.b_counter, o.bus_o, o.busreg_o, o.comp_o, o.compname_o,
         o.capacity_o, o.seats_o, o.tickets_o, o.bag_n_o, o.bag_o, o.ram_o,
         o.ration_o, o.carburant_o, o.peage_o, o.autres_o, o.role_o, o.from_o, o.to_o
  FROM rows_out o
  -- Each row belongs to one company: a split departure shows at both, each with its part
  WHERE p_company_ids IS NULL OR o.comp_o = ANY (p_company_ids)
  -- A fixed order: the pages of a long period neither repeat nor skip a row
  ORDER BY o.b_dt DESC, o.b_id, o.ord, o.b_station_id, o.comp_o;
END;
$function$;

REVOKE ALL ON FUNCTION public.voyage_report_rows(date, date, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.voyage_report_rows(date, date, uuid[]) TO service_role;

NOTIFY pgrst, 'reload schema';
