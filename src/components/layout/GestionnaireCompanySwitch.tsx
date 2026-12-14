import { useEffect, useState } from 'react';
import { Building2, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '@/services/supabase';
import { useAuthStore } from '@/store/authStore';

/**
 * Gestionnaire with several companies (14/12/2026): the company he works on. Every screen of the
 * gestionnaire reads his active company (users.company_id); changing it reloads the application.
 * Not shown with one company only.
 */
export default function GestionnaireCompanySwitch() {
  const { user } = useAuthStore();
  const ids = user?.role === 'gestionnaire' ? (user.gestionnaire_company_ids ?? []) : [];
  const idsKey = ids.join(',');
  const [companies, setCompanies] = useState<{ id: string; name: string }[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const list = idsKey ? idsKey.split(',') : [];
    if (list.length < 2) { setCompanies([]); return; }
    supabase.from('companies').select('id, name').in('id', list).order('name').then(({ data }) => {
      setCompanies((data ?? []) as { id: string; name: string }[]);
    });
  }, [idsKey]);

  if (!user || companies.length < 2) return null;

  const change = async (companyId: string) => {
    if (!companyId || companyId === user.company_id) return;
    setSaving(true);
    const { error } = await supabase.rpc('set_gestionnaire_active_company', { p_company_id: companyId });
    if (error) {
      setSaving(false);
      toast.error(`Changement de société impossible : ${error.message}`);
      return;
    }
    useAuthStore.setState({ user: { ...user, company_id: companyId } });
    // Every screen reloads its figures for the new company
    window.location.reload();
  };

  return (
    <label className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: 'var(--primary)', backgroundColor: 'var(--primary-light, #f0faf4)' }} title="Société sur laquelle vous travaillez">
      {saving ? <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--primary)' }} /> : <Building2 className="w-4 h-4" style={{ color: 'var(--primary)' }} />}
      <span className="hidden sm:inline text-xs font-semibold" style={{ color: 'var(--primary)' }}>Société</span>
      <select
        value={user.company_id ?? ''}
        onChange={e => change(e.target.value)}
        disabled={saving}
        className="bg-transparent text-sm font-bold outline-none"
        style={{ color: 'var(--text-primary)' }}
      >
        {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </label>
  );
}
