import { useEffect, useState } from 'react';
import { supabase } from '../../services/supabase';
import VoyageReport from '../daf/VoyageReport';

/**
 * « Rapports détaillés voyage » of the gestionnaire (27/11/2026): the DAF's report, limited by the
 * server to his company and its subsidiaries (get_gestionnaire_voyage_report).
 *
 * The admin can let him see every company, in this report only (30/12/2026). The server applies the
 * permission itself; it is read here only to offer the same lists and title as the DAF.
 */
export default function GestionnaireVoyageReport() {
  const [everyCompany, setEveryCompany] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    supabase.rpc('can_see_all_voyages').then(({ data, error }) => {
      if (!cancelled) setEveryCompany(!error && data === true);
    });
    return () => { cancelled = true; };
  }, []);

  if (everyCompany === null) {
    return (
      <div className="flex justify-center py-16">
        <div className="w-8 h-8 border-4 rounded-full animate-spin" style={{ borderColor: '#0B7439', borderTopColor: 'transparent' }} />
      </div>
    );
  }
  return <VoyageReport scope="gestionnaire" everyCompany={everyCompany} />;
}
