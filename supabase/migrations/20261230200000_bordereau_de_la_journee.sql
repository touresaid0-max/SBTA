-- Bordereau de la journée (30/12/2026) : toute la gare sur un seul papier, sous-total par agent.
--
-- Deux agents se relaient dans la même gare, chacun avec son guichet et son compte : le bordereau
-- des recettes n'imprime que les départs de son agent, le matin manque sur celui du soir. Un
-- guichetier ne peut pas lire les billets, bagages et dépenses de ses collègues (RLS inchangée) :
-- cette fonction lui rend les totaux par départ de SA gare, pour un jour, et rien d'autre.
--
-- Mêmes règles que le bordereau des recettes : départs annulés et convois complets exclus, billets
-- annulés exclus, bagages non payés exclus, dépenses rejetées exclues ; sur un car partagé, les
-- billets vendus par la gare et les dépenses saisies par elle. Lecture seule.
CREATE OR REPLACE FUNCTION public.get_station_day_bordereau(p_day date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_station uuid;
  v_name text;
  v_rows jsonb;
BEGIN
  -- La gare vient du guichet affecté à l'appelant, jamais d'un paramètre
  SELECT c.station_id, st.name INTO v_station, v_name
  FROM users u
  JOIN counters c ON c.assigned_user_id = u.id AND c.is_active
  JOIN stations st ON st.id = c.station_id
  WHERE u.id = auth.uid() AND u.role = 'guichetier'
  LIMIT 1;
  IF v_station IS NULL THEN
    RAISE EXCEPTION 'Réservé aux guichetiers affectés à un guichet' USING ERRCODE = '42501';
  END IF;

  WITH s AS (
    SELECT sc.id, sc.departure_station_id AS main_id, sc.departure_datetime, sc.created_at, sc.created_by,
           sc.counter_id, sc.bus_id, sc.route_name, sc.status,
           CASE WHEN jsonb_typeof(sc.seat_allocations) = 'array' THEN sc.seat_allocations ELSE '[]'::jsonb END AS al,
           coalesce(sc.route_number, sc.departure_number) AS num,
           (jsonb_typeof(sc.seat_allocations) = 'array' AND sc.seat_allocations <> '[]'::jsonb) IS TRUE AS shared,
           cv.id AS cv_id, cv.amount, cv.passengers_count, cv.ratio_amount, cv.carburant_amount, cv.peage_amount, cv.autres_amount,
           EXISTS (SELECT 1 FROM convoys o WHERE o.return_convoy_id = cv.id) AS cv_return
    FROM schedules sc
    LEFT JOIN convoys cv ON cv.schedule_id = sc.id
    WHERE sc.departure_datetime >= p_day::timestamp AT TIME ZONE 'UTC'
      AND sc.departure_datetime < (p_day + 1)::timestamp AT TIME ZONE 'UTC'
      AND (sc.departure_station_id = v_station OR v_station = ANY (sc.shared_station_ids))
      AND coalesce(sc.status, '') <> 'annule'
      -- Un convoi : seulement s'il lui reste des places à vendre (les autres : écran Convoi)
      AND CASE WHEN cv.id IS NULL THEN coalesce(sc.status, '') <> 'convoi'
               ELSE coalesce(sc.route_number, 0) > 0
                AND coalesce(sc.seats_total, coalesce(sc.seats_available, 0) + coalesce(sc.seats_reserved, 0)) > 0 END
  ),
  tk AS (
    SELECT r.id AS rid, r.schedule_id AS sid, r.booked_by, r.created_at, coalesce(r.total_price, 0) AS price, r.seat_numbers[1] AS seat
    FROM reservations r
    JOIN s ON s.id = r.schedule_id
    LEFT JOIN reservation_sellers rs ON s.shared AND rs.reservation_id = r.id
    LEFT JOIN users u ON s.shared AND u.id = r.booked_by
    WHERE coalesce(r.status, '') <> 'annulee'
      -- Car partagé : la gare qui a vendu ; vendeur inconnu, la gare du siège, sinon la principale
      AND (NOT s.shared OR v_station = CASE
        WHEN coalesce(rs.station_id, u.station_id) = s.main_id
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(s.al) a WHERE a->>'station_id' = coalesce(rs.station_id, u.station_id)::text)
          THEN coalesce(rs.station_id, u.station_id)
        ELSE coalesce((SELECT (a->>'station_id')::uuid FROM jsonb_array_elements(s.al) a
                        WHERE trim(r.seat_numbers[1]) ~ '^[0-9]{1,4}$'
                          AND trim(r.seat_numbers[1])::int BETWEEN (a->>'seat_from')::int AND (a->>'seat_to')::int LIMIT 1), s.main_id) END)
  ),
  tkt AS (
    SELECT sid, count(*) AS seats, sum(price) AS amount, min(created_at) AS first_sale, max(created_at) AS last_sale,
           mode() WITHIN GROUP (ORDER BY booked_by) AS seller, jsonb_agg(seat ORDER BY length(seat), seat) AS seat_list
    FROM tk GROUP BY sid
  ),
  bg AS (
    SELECT b.schedule_id AS sid, sum(coalesce(b.price, 0)) AS amount
    FROM baggage_tickets b
    JOIN s ON s.id = b.schedule_id
    WHERE coalesce(b.payment_status, '') <> 'en_attente' AND coalesce(b.description, '') <> '__deleted__'
      -- Car partagé : la gare du billet lié, sinon la principale
      AND (NOT s.shared OR CASE WHEN b.reservation_id IS NULL THEN s.main_id = v_station
                                ELSE EXISTS (SELECT 1 FROM tk WHERE tk.rid = b.reservation_id) END)
    GROUP BY b.schedule_id
  ),
  ch AS (
    SELECT c.schedule_id AS sid,
           coalesce(sum(c.amount) FILTER (WHERE c.charge_type = 'ration'), 0) AS ration,
           coalesce(sum(c.amount) FILTER (WHERE c.charge_type = 'carburant_complement'), 0) AS carburant,
           coalesce(sum(c.amount) FILTER (WHERE c.charge_type = 'peage'), 0) AS peage,
           coalesce(sum(c.amount) FILTER (WHERE c.charge_type NOT IN ('ration', 'carburant_complement', 'peage')), 0) AS autres
    FROM counter_charges c
    JOIN s ON s.id = c.schedule_id
    WHERE coalesce(c.status, '') <> 'rejete' AND coalesce(c.description, '') <> '__deleted__'
      AND (NOT s.shared OR c.station_id = v_station)
    GROUP BY c.schedule_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', s.id, 'agent_id', ag.id, 'agent_name', ag.full_name,
           'departure_datetime', s.departure_datetime, 'created_at', s.created_at,
           'route_name', s.route_name, 'plate', b.registration_number, 'number', s.num,
           'open', coalesce(s.status, '') <> 'termine',
           'seats', coalesce(tkt.seats, 0), 'tickets', coalesce(tkt.amount, 0),
           'first_sale', tkt.first_sale, 'last_sale', tkt.last_sale,
           'ration', coalesce(ch.ration, 0), 'carburant', coalesce(ch.carburant, 0),
           'peage', coalesce(ch.peage, 0), 'autres', coalesce(ch.autres, 0),
           'baggage', coalesce(bg.amount, 0),
           'convoy', CASE WHEN s.cv_id IS NOT NULL AND s.main_id = v_station THEN jsonb_build_object(
             'passengers', coalesce(s.passengers_count, 0), 'amount', coalesce(s.amount, 0),
             'ratio', coalesce(s.ratio_amount, 0), 'carburant', coalesce(s.carburant_amount, 0),
             'peage', coalesce(s.peage_amount, 0), 'autres', coalesce(s.autres_amount, 0),
             'is_return', s.cv_return, 'seat_numbers', coalesce(tkt.seat_list, '[]'::jsonb)) END
         ) ORDER BY s.created_at, s.id), '[]'::jsonb)
  INTO v_rows
  FROM s
  LEFT JOIN tkt ON tkt.sid = s.id
  LEFT JOIN bg ON bg.sid = s.id
  LEFT JOIN ch ON ch.sid = s.id
  LEFT JOIN buses b ON b.id = s.bus_id
  -- L'agent du départ : le guichetier qui l'a créé ; créé par un autre profil, celui du guichet,
  -- sinon celui qui y a vendu. Départ d'une autre gare (car partagé) : l'agent d'ici qui y a vendu.
  LEFT JOIN LATERAL (
    SELECT u.id, u.full_name
    FROM users u
    WHERE u.id = CASE WHEN s.main_id <> v_station THEN tkt.seller ELSE coalesce(
      (SELECT x.id FROM users x WHERE x.id = s.created_by AND x.role = 'guichetier'),
      (SELECT c.assigned_user_id FROM counters c WHERE c.id = s.counter_id),
      tkt.seller, s.created_by) END
  ) ag ON true
  -- Car partagé d'une autre gare où celle-ci n'a rien fait : rien à montrer
  WHERE s.main_id = v_station OR tkt.sid IS NOT NULL OR bg.sid IS NOT NULL OR ch.sid IS NOT NULL;

  RETURN jsonb_build_object('station_id', v_station, 'station_name', v_name, 'day', p_day, 'rows', v_rows);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_station_day_bordereau(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_station_day_bordereau(date) TO authenticated;
