-- Guichet : empreinte par départ allégée (04/12/2026).
-- La 1re version convertissait en texte chaque colonne de chaque ligne puis triait le tout : 26,5 ms
-- pour 25 départs. Celle-ci ne prend que les colonnes que le guichet utilise et additionne une
-- empreinte numérique par ligne (pas de tri) : 7 ms pour les mêmes 25 départs. Elle change toujours
-- dès qu'une ligne est ajoutée, modifiée ou supprimée (le nombre de lignes fait partie de l'empreinte).
-- En plpgsql : son plan est gardé d'un appel à l'autre au lieu d'être refait à chaque fois.
-- Même nom et mêmes colonnes rendues : le guichet n'a rien à changer.
CREATE OR REPLACE FUNCTION public.pos_sync_digest(p_schedule_ids uuid[])
RETURNS TABLE (schedule_id uuid, tickets text, baggage text, charges text)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  SELECT s.id,
         (SELECT count(*)::text || '#' || coalesce(sum(hashtextextended(concat_ws('|', r.id, r.seat_numbers, r.total_price, r.total_seats,
                   r.passenger_name, r.passenger_phone, r.status, r.booking_reference, r.destination_city_name, r.created_at), 0)), 0)::text
            FROM reservations r WHERE r.schedule_id = s.id),
         (SELECT count(*)::text || '#' || coalesce(sum(hashtextextended(concat_ws('|', b.id, b.baggage_number, b.bus_registration, b.counter_id,
                   b.declared_value, b.description, b.destination, b.has_ticket, b.owner_name, b.owner_phone, b.paid_at, b.paid_by,
                   b.payment_status, b.price, b.reservation_id, b.seat_number, b.sold_by, b.station_id), 0)), 0)::text
            FROM baggage_tickets b WHERE b.schedule_id = s.id),
         (SELECT count(*)::text || '#' || coalesce(sum(hashtextextended(concat_ws('|', c.id, c.amount, c.bus_id, c.charge_date, c.charge_type,
                   c.counter_id, c.description, c.station_id, c.status), 0)), 0)::text
            FROM counter_charges c WHERE c.schedule_id = s.id)
  FROM unnest(p_schedule_ids) AS s(id);
END;
$$;

REVOKE ALL ON FUNCTION public.pos_sync_digest(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_sync_digest(uuid[]) TO authenticated;
