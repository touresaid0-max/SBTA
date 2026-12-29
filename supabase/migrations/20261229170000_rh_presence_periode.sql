/*
  # RH : « Qui travaillait ? » sur une période (29/12/2026)

  L'onglet cherchait un seul jour. `get_rh_presence_period` lit une période de 31 jours au plus :
  une ligne par agent, avec les jours où il a travaillé. Pour un seul jour, le résultat est celui de
  `get_rh_presence`, gardée pour les postes qui n'ont pas encore rechargé l'application.

  Lecture seule : aucune table, donnée ou policy modifiée. Réservée aux RH et à l'administrateur.
*/

CREATE OR REPLACE FUNCTION public.get_rh_presence_period(p_from date, p_to date, p_route_id uuid DEFAULT NULL)
RETURNS TABLE (
  user_id          uuid,
  full_name        text,
  role             text,
  phone            text,
  station_ids      uuid[],
  station_name     text,
  counter_number   text,
  first_login      timestamptz,
  last_logout      timestamptz,
  end_kind         text,
  days             date[],
  minutes          integer,
  logins           integer,
  tickets          integer,
  line_tickets     integer,
  parcels          integer,
  on_line_station  boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_from     timestamptz := p_from::timestamptz;
  v_to       timestamptz := (p_to + 1)::timestamptz;
  v_stations uuid[];
BEGIN
  IF NOT (coalesce(public.get_user_role(), '') IN ('rh', 'admin')
          OR EXISTS (SELECT 1 FROM employees e WHERE e.auth_user_id = auth.uid() AND e.role::text IN ('rh', 'admin'))
          OR session_user = 'postgres') THEN
    RAISE EXCEPTION 'Réservé aux RH et à l''administrateur' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
    RAISE EXCEPTION 'Période invalide' USING ERRCODE = '22023';
  END IF;
  IF p_to - p_from > 30 THEN
    RAISE EXCEPTION 'Période limitée à 31 jours' USING ERRCODE = '22023';
  END IF;

  IF p_route_id IS NOT NULL THEN
    SELECT array_agg(DISTINCT s.departure_station_id) INTO v_stations
    FROM schedules s
    WHERE s.route_id = p_route_id AND s.departure_datetime >= v_from AND s.departure_datetime < v_to
      AND s.departure_station_id IS NOT NULL;

    IF v_stations IS NULL THEN
      SELECT ARRAY[ro.origin_station_id] INTO v_stations
      FROM routes ro WHERE ro.id = p_route_id AND ro.origin_station_id IS NOT NULL;
    END IF;

    IF v_stations IS NULL THEN
      SELECT ARRAY[s.departure_station_id] INTO v_stations
      FROM schedules s
      WHERE s.route_id = p_route_id AND s.departure_station_id IS NOT NULL
      ORDER BY s.departure_datetime DESC LIMIT 1;
    END IF;
  END IF;

  RETURN QUERY
  WITH ses_jour AS (
    SELECT us.user_id AS uid, us.logged_in_at::date AS jour,
           min(us.logged_in_at) AS first_in,
           (array_agg(us.logged_out_at ORDER BY us.logged_in_at DESC))[1] AS last_out,
           count(*) AS n,
           -- Une session fermée un autre jour n'a pas d'heure de fin connue : non comptée
           coalesce(sum(extract(epoch FROM us.logged_out_at - us.logged_in_at) / 60)
             FILTER (WHERE us.logged_out_at >= us.logged_in_at AND us.logged_out_at::date = us.logged_in_at::date), 0) AS mins
    FROM user_sessions us
    WHERE us.logged_in_at >= v_from AND us.logged_in_at < v_to
    GROUP BY 1, 2
  ),
  ses AS (
    SELECT sj.uid, min(sj.first_in) AS first_in, max(sj.jour) AS last_day,
           (array_agg(sj.last_out ORDER BY sj.jour DESC))[1] AS last_out,
           sum(sj.n)::integer AS n, sum(sj.mins)::integer AS mins
    FROM ses_jour sj GROUP BY sj.uid
  ),
  ses_gare AS (
    SELECT g.uid, array_agg(g.st ORDER BY g.vu DESC) AS ids
    FROM (
      SELECT us.user_id AS uid, us.station_id AS st, max(us.logged_in_at) AS vu
      FROM user_sessions us
      WHERE us.logged_in_at >= v_from AND us.logged_in_at < v_to AND us.station_id IS NOT NULL
      GROUP BY 1, 2
    ) g GROUP BY g.uid
  ),
  ven_jour AS (
    SELECT r.booked_by AS uid, r.created_at::date AS jour, s.departure_station_id AS st,
           count(*) AS n, count(*) FILTER (WHERE s.route_id = p_route_id) AS n_line, max(r.created_at) AS vu
    FROM reservations r
    JOIN schedules s ON s.id = r.schedule_id
    WHERE r.created_at >= v_from AND r.created_at < v_to
      AND r.booked_by IS NOT NULL AND r.status::text <> 'annulee'
    GROUP BY 1, 2, 3
  ),
  ven AS (
    SELECT vj.uid, sum(vj.n)::integer AS n, sum(vj.n_line)::integer AS n_line, (array_agg(vj.st ORDER BY vj.vu DESC))[1] AS st
    FROM ven_jour vj GROUP BY vj.uid
  ),
  col_jour AS (
    SELECT p.registered_by AS uid, p.registered_at::date AS jour, p.origin_station_id AS st,
           count(*) AS n, max(p.registered_at) AS vu
    FROM parcels p
    WHERE p.registered_at >= v_from AND p.registered_at < v_to AND p.registered_by IS NOT NULL
    GROUP BY 1, 2, 3
  ),
  col AS (
    SELECT cj.uid, sum(cj.n)::integer AS n, (array_agg(cj.st ORDER BY cj.vu DESC))[1] AS st
    FROM col_jour cj GROUP BY cj.uid
  ),
  gui AS (
    SELECT cs.user_id AS uid, (array_agg(c.counter_number::text ORDER BY cs.started_at DESC))[1] AS num
    FROM counter_shifts cs JOIN counters c ON c.id = cs.counter_id
    WHERE cs.shift_date BETWEEN p_from AND p_to
    GROUP BY cs.user_id
  ),
  qui AS (
    SELECT x.uid, array_agg(x.jour ORDER BY x.jour) AS jours
    FROM (
      SELECT uid, jour FROM ses_jour UNION SELECT uid, jour FROM ven_jour UNION SELECT uid, jour FROM col_jour
    ) x GROUP BY x.uid
  )
  SELECT u.id,
         coalesce(nullif(btrim(u.full_name), ''), nullif(btrim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email)::text,
         u.role::text,
         u.phone::text,
         ga.ids,
         (SELECT string_agg(st.name::text, ', ' ORDER BY i.rang)
          FROM unnest(ga.ids) WITH ORDINALITY AS i(id, rang) JOIN stations st ON st.id = i.id),
         gui.num,
         ses.first_in,
         CASE WHEN ses.last_out::date = ses.last_day THEN ses.last_out END,
         CASE
           WHEN ses.uid IS NULL THEN 'sans_connexion'
           WHEN ses.last_out IS NULL AND ses.last_day = current_date AND u.last_seen_at > now() - interval '5 minutes' THEN 'en_cours'
           WHEN ses.last_out IS NULL OR ses.last_out::date > ses.last_day THEN 'inconnue'
           ELSE 'fermee'
         END,
         qui.jours,
         coalesce(ses.mins, 0),
         coalesce(ses.n, 0),
         coalesce(ven.n, 0),
         coalesce(ven.n_line, 0),
         coalesce(col.n, 0),
         coalesce(ga.ids && v_stations, false)
  FROM qui
  JOIN users u ON u.id = qui.uid
  LEFT JOIN ses ON ses.uid = qui.uid
  LEFT JOIN ses_gare ON ses_gare.uid = qui.uid
  LEFT JOIN ven ON ven.uid = qui.uid
  LEFT JOIN col ON col.uid = qui.uid
  LEFT JOIN gui ON gui.uid = qui.uid
  CROSS JOIN LATERAL (
    SELECT coalesce(ses_gare.ids, array_remove(ARRAY[coalesce(u.station_id, ven.st, col.st)], NULL)) AS ids
  ) ga
  WHERE u.role::text <> 'client'
    AND (p_route_id IS NULL OR coalesce(ven.n_line, 0) > 0 OR ga.ids && v_stations)
  ORDER BY 2;
END;
$$;

REVOKE ALL ON FUNCTION public.get_rh_presence_period(date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_rh_presence_period(date, date, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
