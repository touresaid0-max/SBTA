/*
# Rapport Bagage du responsable logistique : sans attendre la validation du chef de gare (01/12/2026)

Demande : « Désormais le logisticien ne doit pas avoir besoin que le chef de gare valide la journée
pour voir les données. »

La page ne lisait que les journées validées (station_daily_reports.validated) : aucune journée
n'avait jamais été validée, la page restait vide alors que 3 551 bagages avaient été payés en
novembre. Le responsable logistique n'avait pas non plus le droit de lire les tickets bagages
(baggage_tickets), donc pas le détail d'une journée.

1. get_logistique_baggage_report(p_from, p_to, p_station_id) : une ligne par gare et par jour où
   des bagages ont été payés (ou dont le chef de gare a ouvert la journée) :
   - nombre et montant des bagages payés, lus directement dans baggage_tickets (comme le chef de
     gare : payment_status 'paye', jour de created_at à l'heure d'Abidjan) ;
   - la journée du chef de gare si elle existe : son identifiant, validée ou non, et ses dépenses.
2. get_logistique_baggage_tickets(p_station_id, p_date) : les bagages payés d'une gare un jour
   donné (détail d'une ligne).

Réservées au responsable logistique, à l'admin, au DG et au DAF (le contrôle est dans les
fonctions). Aucune règle d'accès (RLS) modifiée, aucune donnée modifiée.
*/

CREATE OR REPLACE FUNCTION public.get_logistique_baggage_report(p_from date, p_to date, p_station_id uuid DEFAULT NULL)
 RETURNS TABLE(station_id uuid, station_name text, report_date date, baggage_count integer, baggage_revenue numeric,
               report_id uuid, validated boolean, validated_at timestamptz, total_expenses numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
BEGIN
  IF NOT (coalesce((auth.jwt() -> 'app_metadata') ->> 'role', '') IN ('responsable_logistique', 'admin', 'dg', 'daf')
          OR session_user = 'postgres') THEN
    RAISE EXCEPTION 'Rapport réservé au responsable logistique' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH bag AS (
    SELECT b.station_id AS sid, (b.created_at AT TIME ZONE 'Africa/Abidjan')::date AS d,
           count(*)::integer AS n, coalesce(sum(b.price), 0)::numeric AS amount
    FROM baggage_tickets b
    WHERE b.payment_status = 'paye'
      AND b.station_id IS NOT NULL
      AND (b.created_at AT TIME ZONE 'Africa/Abidjan')::date BETWEEN p_from AND p_to
      AND (p_station_id IS NULL OR b.station_id = p_station_id)
    GROUP BY 1, 2
  ),
  rep AS (
    SELECT r.id, r.station_id AS sid, r.report_date AS d, coalesce(r.validated, false) AS validated, r.validated_at,
           (SELECT coalesce(sum(e.amount), 0) FROM station_daily_expenses e WHERE e.report_id = r.id)::numeric AS expenses
    FROM station_daily_reports r
    WHERE r.report_date BETWEEN p_from AND p_to
      AND (p_station_id IS NULL OR r.station_id = p_station_id)
  )
  SELECT coalesce(bag.sid, rep.sid), st.name::text, coalesce(bag.d, rep.d),
         coalesce(bag.n, 0), coalesce(bag.amount, 0),
         rep.id, coalesce(rep.validated, false), rep.validated_at, coalesce(rep.expenses, 0)
  FROM bag
  FULL JOIN rep ON rep.sid = bag.sid AND rep.d = bag.d
  LEFT JOIN stations st ON st.id = coalesce(bag.sid, rep.sid)
  ORDER BY coalesce(bag.d, rep.d) DESC, st.name;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_logistique_baggage_tickets(p_station_id uuid, p_date date)
 RETURNS TABLE(id uuid, baggage_number text, destination text, price integer, owner_name text, has_ticket boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
BEGIN
  IF NOT (coalesce((auth.jwt() -> 'app_metadata') ->> 'role', '') IN ('responsable_logistique', 'admin', 'dg', 'daf')
          OR session_user = 'postgres') THEN
    RAISE EXCEPTION 'Rapport réservé au responsable logistique' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT b.id, b.baggage_number, b.destination, b.price, b.owner_name, b.has_ticket
  FROM baggage_tickets b
  WHERE b.station_id = p_station_id
    AND b.payment_status = 'paye'
    AND (b.created_at AT TIME ZONE 'Africa/Abidjan')::date = p_date
  ORDER BY b.created_at DESC;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_logistique_baggage_report(date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_logistique_baggage_report(date, date, uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.get_logistique_baggage_tickets(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_logistique_baggage_tickets(uuid, date) TO authenticated;
