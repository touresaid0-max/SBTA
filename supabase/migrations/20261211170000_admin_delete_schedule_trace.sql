-- Admin › Planification : suppression d'un départ vide — trace dans le Journal d'audit (11/12/2026).
-- Même fonction que 20261211160000 (même signature, rien à changer côté logiciel), plus une ligne
-- dans activity_logs AVANT la suppression : qui (user_id), quand (created_at), quel départ
-- (itinéraire, date, car) et la copie complète du départ supprimé (old_values).
CREATE OR REPLACE FUNCTION public.admin_delete_schedule(p_schedule_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  c jsonb;
  v_s schedules%ROWTYPE;
  v_route text;
  v_bus text;
  v_by text;
BEGIN
  IF coalesce(public.get_user_role(), '') <> 'admin' THEN
    RAISE EXCEPTION 'Réservé à l''administrateur';
  END IF;
  SELECT * INTO v_s FROM schedules WHERE id = p_schedule_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DEPART_INTROUVABLE';
  END IF;
  c := public.schedule_delete_check(p_schedule_id);
  IF (c->>'tickets')::int + (c->>'bagages')::int + (c->>'courriers')::int + (c->>'depenses')::int
     + (c->>'ramassages')::int + (c->>'departs_lies')::int + (c->>'autres')::int > 0 THEN
    RAISE EXCEPTION 'DEPART_NON_VIDE';
  END IF;

  SELECT r.name INTO v_route FROM routes r WHERE r.id = v_s.route_id;
  SELECT b.registration_number INTO v_bus FROM buses b WHERE b.id = v_s.bus_id;
  SELECT coalesce(nullif(trim(u.full_name), ''), nullif(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email)
    INTO v_by FROM users u WHERE u.id = auth.uid();

  INSERT INTO public.activity_logs (user_id, target_id, target_type, action, description, old_values)
  VALUES (
    auth.uid(), p_schedule_id, 'schedule', 'schedule_deleted',
    format('Suppression du départ %s du %s%s par %s',
           coalesce(nullif(v_s.route_name, ''), v_route, '?'),
           to_char(v_s.departure_datetime AT TIME ZONE 'Africa/Abidjan', 'DD/MM/YYYY à HH24:MI'),
           CASE WHEN v_bus IS NOT NULL THEN ' (car ' || v_bus || ')' ELSE '' END,
           coalesce(v_by, '?')),
    to_jsonb(v_s)
  );

  -- N° de départ du guichet, puis le départ
  DELETE FROM departure_sequence WHERE schedule_id = p_schedule_id;
  DELETE FROM schedules WHERE id = p_schedule_id;
  RETURN 'supprime';
END;
$$;
REVOKE ALL ON FUNCTION public.admin_delete_schedule(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_schedule(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
