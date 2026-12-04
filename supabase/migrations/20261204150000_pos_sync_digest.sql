-- Guichet : empreinte par départ des billets, bagages et dépenses (04/12/2026).
--
-- Chaque poste guichet relisait toutes les 30 s TOUS les billets, bagages et dépenses de ses départs
-- (76 % du temps de la base). Il demande maintenant d'abord cette empreinte : un résumé de quelques
-- caractères par départ, qui change dès qu'une ligne est ajoutée, modifiée ou supprimée. Le poste
-- ne relit en entier que les départs dont l'empreinte a changé depuis sa dernière lecture.
--
-- SECURITY INVOKER : l'empreinte est calculée sur les lignes que l'utilisateur a le droit de voir,
-- exactement celles que le poste lirait. Billets : les colonnes que le poste lit. Bagages et
-- dépenses : la ligne entière (le poste les lit en entier).
CREATE OR REPLACE FUNCTION public.pos_sync_digest(p_schedule_ids uuid[])
RETURNS TABLE (schedule_id uuid, tickets text, baggage text, charges text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT s.id,
         (SELECT md5(count(*)::text || '#' || coalesce(string_agg(
                   concat_ws('|', r.id, r.schedule_id, r.seat_numbers, r.total_price, r.total_seats, r.passenger_name,
                             r.passenger_phone, r.status, r.booking_reference, r.destination_city_name, r.created_at),
                   '~' ORDER BY r.id), ''))
            FROM reservations r WHERE r.schedule_id = s.id),
         (SELECT md5(count(*)::text || '#' || coalesce(string_agg(b::text, '~' ORDER BY b.id), ''))
            FROM baggage_tickets b WHERE b.schedule_id = s.id),
         (SELECT md5(count(*)::text || '#' || coalesce(string_agg(c::text, '~' ORDER BY c.id), ''))
            FROM counter_charges c WHERE c.schedule_id = s.id)
  FROM unnest(p_schedule_ids) AS s(id);
$$;

REVOKE ALL ON FUNCTION public.pos_sync_digest(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_sync_digest(uuid[]) TO authenticated;
