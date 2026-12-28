-- Journal d'activité (activity_logs) : ne plus y recopier chaque billet vendu.
-- Constat du 28/12/2026 en production : 1 567 Mo, 65 % de la base ; environ 30 000 des 35 000
-- lignes par jour sont la copie d'un billet qui est déjà dans reservations, avec son vendeur.
--   1. Un billet enregistré par son propre vendeur n'est plus copié. Toujours au journal : un
--      billet enregistré par un autre compte, toutes les modifications et toutes les suppressions.
--   2. L'historique d'un départ lit les billets vendus dans reservations. Il retrouve aussi les
--      modifications de billets, bagages et dépenses : depuis le 30/10/2026 elles ne gardent que
--      les colonnes changées, donc sans le départ, et n'y apparaissaient plus.
--   3. clean_activity_logs() enlève les anciennes copies par petits lots. Elle n'est pas lancée
--      ni programmée ici.

-- 1. Déclencheur (version du 30/10/2026, avec la règle des billets)
CREATE OR REPLACE FUNCTION public.audit_critical_table()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _action text;
  _target_id uuid;
  _old jsonb;
  _new jsonb;
  _desc text;
  _changed text[];
BEGIN
  _action := lower(TG_OP);

  IF TG_OP = 'DELETE' THEN
    _target_id := OLD.id;
    _old := to_jsonb(OLD);
    _new := NULL;
    _desc := 'Suppression dans ' || TG_TABLE_NAME;
  ELSIF TG_OP = 'INSERT' THEN
    _target_id := NEW.id;
    _old := NULL;
    _new := to_jsonb(NEW);
    _desc := 'Création dans ' || TG_TABLE_NAME;

    -- A ticket recorded by its own seller: the ticket itself says all of it
    IF TG_TABLE_NAME = 'reservations' AND (_new->>'booked_by') = auth.uid()::text THEN
      RETURN NEW;
    END IF;
  ELSE -- UPDATE
    _target_id := NEW.id;
    _desc := 'Modification dans ' || TG_TABLE_NAME;

    -- Keep only the columns whose value changed
    SELECT coalesce(jsonb_object_agg(n.key, n.value), '{}'::jsonb),
           coalesce(jsonb_object_agg(n.key, to_jsonb(OLD) -> n.key), '{}'::jsonb),
           coalesce(array_agg(n.key), ARRAY[]::text[])
      INTO _new, _old, _changed
    FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM (to_jsonb(OLD) -> n.key);

    -- Nothing changed apart from the update timestamp: nothing to audit
    IF _changed <@ ARRAY['updated_at'] THEN
      RETURN NEW;
    END IF;

    -- Counters recalculated from sales (the sales themselves are kept)
    IF TG_TABLE_NAME = 'schedules'
       AND _changed <@ ARRAY['seats_reserved', 'seats_available', 'fill_rate', 'updated_at'] THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME = 'buses'
       AND _changed <@ ARRAY['fill_rate_current', 'updated_at'] THEN
      RETURN NEW;
    END IF;
  END IF;

  INSERT INTO activity_logs (user_id, target_id, target_type, action, description, old_values, new_values)
  VALUES (
    auth.uid(),
    _target_id,
    TG_TABLE_NAME,
    _action,
    _desc,
    _old,
    _new
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$function$;

-- 2. Historique d'un départ
CREATE OR REPLACE FUNCTION public.admin_schedule_history(p_schedule_id uuid, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS TABLE(id uuid, created_at timestamp with time zone, target_type text, target_id uuid, action text, user_name text, old_values jsonb, new_values jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
DECLARE
  -- Nothing about a departure is older than it (one day of margin): the date index is used
  v_since timestamptz := coalesce(p_since,
    (SELECT s.created_at - interval '1 day' FROM schedules s WHERE s.id = p_schedule_id), '-infinity');
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM users u
    WHERE u.id = auth.uid() AND u.role IN ('admin', 'daf', 'gestionnaire')
  ) AND (auth.jwt()->'app_metadata'->>'role') IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Historique réservé à l''administration.';
  END IF;

  RETURN QUERY
  WITH found AS (
    -- Creations and deletions hold the departure
    SELECT l.id FROM activity_logs l
    WHERE l.created_at >= v_since
      AND ((l.target_type = 'schedules' AND l.target_id = p_schedule_id)
        OR (l.target_type IN ('reservations', 'counter_charges', 'baggage_tickets')
            AND (l.new_values->>'schedule_id' = p_schedule_id::text
              OR l.old_values->>'schedule_id' = p_schedule_id::text)))
    UNION
    -- Updates hold the changed columns only: found from the ticket, the expense or the baggage
    SELECT l.id
    FROM (
      SELECT r.id, 'reservations' AS kind FROM reservations r WHERE r.schedule_id = p_schedule_id
      UNION ALL
      SELECT c.id, 'counter_charges' FROM counter_charges c WHERE c.schedule_id = p_schedule_id
      UNION ALL
      SELECT b.id, 'baggage_tickets' FROM baggage_tickets b WHERE b.schedule_id = p_schedule_id
    ) x
    JOIN activity_logs l ON l.target_id = x.id AND l.target_type = x.kind
    WHERE l.created_at >= v_since
  ), entries AS (
    SELECT l.id, l.created_at, l.target_type::text AS target_type, l.target_id, l.action::text AS action,
           l.user_id, l.old_values, l.new_values
    FROM found f JOIN activity_logs l ON l.id = f.id
    UNION ALL
    -- Tickets sold: no longer copied in the log. Shown as sold: the first value of each
    -- column changed since then is put back.
    SELECT r.id, r.created_at, 'reservations', r.id, 'insert', r.booked_by, NULL::jsonb,
           to_jsonb(r.*) || coalesce((
             SELECT jsonb_object_agg(k.key, k.value ORDER BY u.created_at DESC)
             FROM activity_logs u, jsonb_each(u.old_values) k
             WHERE u.target_id = r.id AND u.target_type = 'reservations' AND u.action = 'update'
               AND jsonb_typeof(u.old_values) = 'object'), '{}'::jsonb)
    FROM reservations r
    WHERE r.schedule_id = p_schedule_id AND r.created_at >= v_since
      AND NOT EXISTS (SELECT 1 FROM activity_logs l
                      WHERE l.target_id = r.id AND l.target_type = 'reservations' AND l.action = 'insert')
  )
  SELECT e.id, e.created_at, e.target_type, e.target_id, e.action,
         COALESCE(u.full_name, u.email, 'Système')::text, e.old_values, e.new_values
  FROM entries e
  LEFT JOIN users u ON u.id = e.user_id
  ORDER BY e.created_at DESC
  LIMIT 500;
END;
$function$;

-- 3. Nettoyage des anciennes lignes, par lots, du plus ancien au plus récent
CREATE TABLE IF NOT EXISTS public.activity_log_cleanup (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cursor_at timestamptz NOT NULL DEFAULT '-infinity',
  until_at timestamptz NOT NULL DEFAULT now(),
  rows_seen bigint NOT NULL DEFAULT 0,
  rows_deleted bigint NOT NULL DEFAULT 0,
  bytes_deleted bigint NOT NULL DEFAULT 0,
  updated_at timestamptz,
  finished_at timestamptz
);
ALTER TABLE public.activity_log_cleanup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.activity_log_cleanup FROM anon, authenticated;
INSERT INTO public.activity_log_cleanup (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.clean_activity_logs(p_rows integer DEFAULT 20000)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  c public.activity_log_cleanup%ROWTYPE;
  v_to timestamptz;
  v_seen bigint;
  v_deleted bigint;
  v_bytes bigint;
BEGIN
  -- One batch at a time
  SELECT * INTO c FROM activity_log_cleanup WHERE id = 1 AND finished_at IS NULL FOR UPDATE SKIP LOCKED;
  IF c.id IS NULL THEN
    RETURN jsonb_build_object('fini', true);
  END IF;

  SELECT max(x.created_at), count(*) INTO v_to, v_seen
  FROM (SELECT l.created_at FROM activity_logs l
        WHERE l.created_at > c.cursor_at AND l.created_at < c.until_at
        ORDER BY l.created_at LIMIT greatest(p_rows, 1)) x;
  IF v_to IS NULL THEN
    UPDATE activity_log_cleanup SET finished_at = now(), updated_at = now() WHERE id = 1;
    RETURN jsonb_build_object('fini', true, 'lignes_supprimees', c.rows_deleted, 'octets', c.bytes_deleted);
  END IF;

  WITH d AS (
    DELETE FROM activity_logs l
    WHERE l.created_at > c.cursor_at AND l.created_at <= v_to
      AND (
        -- Copy of a ticket sold: the ticket is still there with the same seller, and it is the
        -- same or its changes are in the log
        (l.target_type = 'reservations' AND l.action = 'insert' AND EXISTS (
          SELECT 1 FROM reservations r
          WHERE r.id = l.target_id AND r.booked_by = l.user_id
            AND (to_jsonb(r.*) @> (l.new_values - 'updated_at')
              OR EXISTS (SELECT 1 FROM activity_logs u
                         WHERE u.target_id = r.id AND u.target_type = 'reservations' AND u.action = 'update'))))
        -- Update that changed nothing (what the trigger has left out since 30/10/2026)
        OR (l.action = 'update' AND l.old_values IS NOT NULL AND l.new_values IS NOT NULL
            AND jsonb_typeof(l.old_values) = 'object' AND jsonb_typeof(l.new_values) = 'object'
            AND (l.old_values - CASE l.target_type
                  WHEN 'schedules' THEN ARRAY['updated_at', 'seats_reserved', 'seats_available', 'fill_rate']
                  WHEN 'buses' THEN ARRAY['updated_at', 'fill_rate_current']
                  ELSE ARRAY['updated_at'] END)
              = (l.new_values - CASE l.target_type
                  WHEN 'schedules' THEN ARRAY['updated_at', 'seats_reserved', 'seats_available', 'fill_rate']
                  WHEN 'buses' THEN ARRAY['updated_at', 'fill_rate_current']
                  ELSE ARRAY['updated_at'] END))
      )
    RETURNING pg_column_size(l.*) AS size
  )
  SELECT count(*), coalesce(sum(size), 0) INTO v_deleted, v_bytes FROM d;

  UPDATE activity_log_cleanup
  SET cursor_at = v_to, updated_at = now(), rows_seen = rows_seen + v_seen,
      rows_deleted = rows_deleted + v_deleted, bytes_deleted = bytes_deleted + v_bytes
  WHERE id = 1;
  RETURN jsonb_build_object('fini', false, 'jusqu_a', v_to, 'lues', v_seen, 'supprimees', v_deleted, 'octets', v_bytes);
END;
$function$;
REVOKE ALL ON FUNCTION public.clean_activity_logs(integer) FROM PUBLIC, anon, authenticated;
