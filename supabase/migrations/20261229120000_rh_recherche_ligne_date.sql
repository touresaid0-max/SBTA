/*
# RH : retrouver qui travaillait et quel chauffeur a conduit, par ligne et par date

Demande des RH du 29/12/2026 : en cas d'incident, partir d'une date et d'une ligne, sans connaître
le nom de la personne.

`get_rh_presence(p_date, p_route_id)` : une ligne par agent ayant travaillé ce jour-là.
- Connexions du jour (user_sessions), plus les agents sans connexion enregistrée ce jour-là mais
  qui ont vendu un billet ou enregistré un courrier (session ouverte la veille, poste hors ligne).
- `line_tickets` : billets vendus ce jour-là sur la ligne demandée ; `on_line_station` : agent de la
  gare de départ de cette ligne. Un agent se connecte à une gare, pas à une ligne.
- La gare d'une ligne est celle de ses départs du jour ; sinon la gare d'origine de la ligne ;
  sinon celle de son dernier départ (beaucoup de lignes n'ont pas de gare d'origine).

`get_rh_driver_departures(...)` : les départs non annulés d'une période, avec chauffeur et car.
- `cars_that_day` : nombre de cars différents où le même chauffeur est saisi ce jour-là.
- Rendu par pages (1 000 lignes au plus par appel), période limitée à 3 mois.

Lecture seule, réservé aux RH et à l'administrateur. Aucun montant n'est renvoyé.
Aucune table, règle RLS ou donnée modifiée.
*/

CREATE OR REPLACE FUNCTION public.get_rh_presence(p_date date, p_route_id uuid DEFAULT NULL)
RETURNS TABLE (
  user_id          uuid,
  full_name        text,
  role             text,
  phone            text,
  station_id       uuid,
  station_name     text,
  counter_number   text,
  first_login      timestamptz,
  last_logout      timestamptz,
  end_kind         text,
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
  v_from     timestamptz := p_date::timestamptz;
  v_to       timestamptz := (p_date + 1)::timestamptz;
  v_stations uuid[];
BEGIN
  IF NOT (coalesce(public.get_user_role(), '') IN ('rh', 'admin')
          OR EXISTS (SELECT 1 FROM employees e WHERE e.auth_user_id = auth.uid() AND e.role::text IN ('rh', 'admin'))
          OR session_user = 'postgres') THEN
    RAISE EXCEPTION 'Réservé aux RH et à l''administrateur' USING ERRCODE = '42501';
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
  WITH ses AS (
    SELECT us.user_id AS uid,
           min(us.logged_in_at) AS first_in,
           (array_agg(us.logged_out_at ORDER BY us.logged_in_at DESC))[1] AS last_out,
           (array_agg(us.station_id ORDER BY us.logged_in_at DESC) FILTER (WHERE us.station_id IS NOT NULL))[1] AS st,
           count(*)::integer AS n,
           -- Une session fermée un autre jour n'a pas d'heure de fin connue : non comptée
           coalesce(sum(extract(epoch FROM us.logged_out_at - us.logged_in_at) / 60)
             FILTER (WHERE us.logged_out_at >= us.logged_in_at AND us.logged_out_at < v_to), 0)::integer AS mins
    FROM user_sessions us
    WHERE us.logged_in_at >= v_from AND us.logged_in_at < v_to
    GROUP BY us.user_id
  ),
  ven AS (
    SELECT r.booked_by AS uid,
           count(*)::integer AS n,
           (count(*) FILTER (WHERE s.route_id = p_route_id))::integer AS n_line,
           (array_agg(s.departure_station_id ORDER BY r.created_at DESC))[1] AS st
    FROM reservations r
    JOIN schedules s ON s.id = r.schedule_id
    WHERE r.created_at >= v_from AND r.created_at < v_to
      AND r.booked_by IS NOT NULL AND r.status::text <> 'annulee'
    GROUP BY r.booked_by
  ),
  col AS (
    SELECT p.registered_by AS uid, count(*)::integer AS n,
           (array_agg(p.origin_station_id ORDER BY p.registered_at DESC))[1] AS st
    FROM parcels p
    WHERE p.registered_at >= v_from AND p.registered_at < v_to AND p.registered_by IS NOT NULL
    GROUP BY p.registered_by
  ),
  gui AS (
    SELECT cs.user_id AS uid, (array_agg(c.counter_number::text ORDER BY cs.started_at DESC))[1] AS num
    FROM counter_shifts cs JOIN counters c ON c.id = cs.counter_id
    WHERE cs.shift_date = p_date
    GROUP BY cs.user_id
  ),
  qui AS (
    SELECT uid FROM ses UNION SELECT uid FROM ven UNION SELECT uid FROM col
  )
  SELECT u.id,
         coalesce(nullif(btrim(u.full_name), ''), nullif(btrim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email)::text,
         u.role::text,
         u.phone::text,
         st.id,
         st.name::text,
         gui.num,
         ses.first_in,
         CASE WHEN ses.last_out < v_to THEN ses.last_out END,
         CASE
           WHEN ses.uid IS NULL THEN 'sans_connexion'
           WHEN ses.last_out IS NULL AND p_date = current_date AND u.last_seen_at > now() - interval '5 minutes' THEN 'en_cours'
           WHEN ses.last_out IS NULL OR ses.last_out >= v_to THEN 'inconnue'
           ELSE 'fermee'
         END,
         coalesce(ses.mins, 0),
         coalesce(ses.n, 0),
         coalesce(ven.n, 0),
         coalesce(ven.n_line, 0),
         coalesce(col.n, 0),
         coalesce(st.id = ANY (v_stations), false)
  FROM qui
  JOIN users u ON u.id = qui.uid
  LEFT JOIN ses ON ses.uid = qui.uid
  LEFT JOIN ven ON ven.uid = qui.uid
  LEFT JOIN col ON col.uid = qui.uid
  LEFT JOIN gui ON gui.uid = qui.uid
  LEFT JOIN stations st ON st.id = coalesce(ses.st, u.station_id, ven.st, col.st)
  WHERE u.role::text <> 'client'
    AND (p_route_id IS NULL OR coalesce(ven.n_line, 0) > 0 OR st.id = ANY (v_stations))
  ORDER BY 2;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_rh_driver_departures(
  p_from     date,
  p_to       date,
  p_route_id uuid    DEFAULT NULL,
  p_search   text    DEFAULT NULL,
  p_limit    integer DEFAULT 200,
  p_offset   integer DEFAULT 0
)
RETURNS TABLE (
  schedule_id       uuid,
  departure_date    date,
  departure_number  integer,
  route_name        text,
  station_name      text,
  driver_id         uuid,
  driver_name       text,
  driver_phone      text,
  bus_registration  text,
  tickets           integer,
  created_by_name   text,
  cars_that_day     integer,
  total_count       integer,
  driver_count      integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_from   timestamptz := p_from::timestamptz;
  v_to     timestamptz := (p_to + 1)::timestamptz;
  v_accent constant text := 'àâäáãéèêëîïíôöóõùûüúçñ';
  v_plain  constant text := 'aaaaaeeeeiiioooouuuucn';
  v_words  text[];
BEGIN
  IF NOT (coalesce(public.get_user_role(), '') IN ('rh', 'admin')
          OR EXISTS (SELECT 1 FROM employees e WHERE e.auth_user_id = auth.uid() AND e.role::text IN ('rh', 'admin'))
          OR session_user = 'postgres') THEN
    RAISE EXCEPTION 'Réservé aux RH et à l''administrateur' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN
    RAISE EXCEPTION 'Période invalide' USING ERRCODE = '22023';
  END IF;
  IF p_to - p_from > 92 THEN
    RAISE EXCEPTION 'Période limitée à 3 mois' USING ERRCODE = '22023';
  END IF;

  -- « cissé adama », « 271 » ou « AA-271-PT-01 » : chaque mot doit se trouver dans le nom ou le matricule
  SELECT array_agg(w) INTO v_words
  FROM (
    SELECT regexp_replace(x, '[^a-z0-9]', '', 'g') AS w
    FROM regexp_split_to_table(translate(lower(coalesce(p_search, '')), v_accent, v_plain), '\s+') x
  ) z WHERE w <> '';

  RETURN QUERY
  WITH dep AS (
    SELECT s.id, s.departure_datetime::date AS jour, s.departure_number AS num, s.route_id, s.route_name AS rn,
           s.departure_station_id AS st, s.driver_id AS drv, s.bus_id AS bus, s.created_by AS auteur
    FROM schedules s
    WHERE s.departure_datetime >= v_from AND s.departure_datetime < v_to AND s.status::text <> 'annule'
  ),
  cars AS (
    SELECT dep.drv, dep.jour, count(DISTINCT dep.bus)::integer AS n
    FROM dep WHERE dep.drv IS NOT NULL GROUP BY dep.drv, dep.jour
  ),
  sel AS (
    SELECT dep.*,
           coalesce(nullif(btrim(d.full_name), ''), nullif(btrim(concat_ws(' ', d.first_name, d.last_name)), ''))::text AS dname,
           d.phone::text AS dphone,
           btrim(b.registration_number)::text AS plate
    FROM dep
    LEFT JOIN users d ON d.id = dep.drv
    LEFT JOIN buses b ON b.id = dep.bus
    WHERE p_route_id IS NULL OR dep.route_id = p_route_id
  ),
  fil AS (
    SELECT sel.* FROM sel
    WHERE v_words IS NULL OR NOT EXISTS (
      SELECT 1 FROM unnest(v_words) w
      WHERE position(w IN regexp_replace(translate(lower(coalesce(sel.dname, '') || '|' || coalesce(sel.plate, '')), v_accent, v_plain), '[^a-z0-9|]', '', 'g')) = 0
    )
  ),
  tot AS (
    SELECT count(*)::integer AS n, count(DISTINCT fil.drv)::integer AS nd FROM fil
  ),
  pag AS (
    SELECT fil.*, coalesce(ro.name, fil.rn)::text AS ligne, sta.name::text AS gare
    FROM fil
    LEFT JOIN routes ro ON ro.id = fil.route_id
    LEFT JOIN stations sta ON sta.id = fil.st
    ORDER BY fil.jour DESC, sta.name, fil.num, fil.id
    LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT pag.id, pag.jour, pag.num::integer, pag.ligne, pag.gare, pag.drv, pag.dname, pag.dphone, pag.plate,
         (SELECT count(*)::integer FROM reservations r WHERE r.schedule_id = pag.id AND r.status::text <> 'annulee'),
         coalesce(nullif(btrim(a.full_name), ''), nullif(btrim(concat_ws(' ', a.first_name, a.last_name)), ''))::text,
         coalesce(cars.n, 0),
         tot.n, tot.nd
  FROM pag
  CROSS JOIN tot
  LEFT JOIN cars ON cars.drv = pag.drv AND cars.jour = pag.jour
  LEFT JOIN users a ON a.id = pag.auteur
  ORDER BY pag.jour DESC, pag.gare, pag.num, pag.id;
END;
$$;

REVOKE ALL ON FUNCTION public.get_rh_presence(date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_rh_presence(date, uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.get_rh_driver_departures(date, date, uuid, text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_rh_driver_departures(date, date, uuid, text, integer, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
