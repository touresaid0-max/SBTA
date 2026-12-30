import { useState, useEffect, useCallback } from 'react';
import {
  Plus, Pencil, Ban, Key, User as UserIcon,
  Search, AlertCircle, CheckCircle, X, Clock, Users as UsersIcon,
  Trash2, AlertTriangle, RotateCcw, Truck, MapPin,
} from 'lucide-react';
import { supabase } from '../../services/supabase';
import { callEdgeFunction, edgeErrorMessage, SESSION_EXPIRED_MESSAGE } from '../../services/edgeFunction';
import DataTable from '../../components/shared/DataTable';
import StatusBadge from '../../components/shared/StatusBadge';
import CreateAccountModal from '../../components/admin/CreateAccountModal';
import CourierDestinationsEditor, { loadCourierDestinations, saveCourierDestinations, type CourierDestinationOverrides } from '../../components/admin/CourierDestinationsEditor';
import { fetchPendingEmployees, createAccountByAdmin, type PendingEmployee } from '../../services/employeeAccount.service';
import { deleteEmployeePermanently, reactivateEmployee } from '../../services/hr.service';
import { generateSecurePassword } from '../../utils/generatePassword';
import { fetchTypesTechniciens } from '../../services/garageSbta.service';
import type { GarageTypeTechnicien } from '../../types/garage.types';
import toast from 'react-hot-toast';
import Pagination from '../../components/pos/Pagination';
import { usePagination } from '../../hooks/usePagination';
import { formatDistanceToNow } from 'date-fns';
import { fr } from 'date-fns/locale';
import type { UserRole } from '../../types';
import { fetchAllPages } from '../../utils/fetchAllPages';
import { confirmDialog } from '@/components/ui/ConfirmDialog';

interface UserRow {
  id: string;
  email: string;
  full_name?: string;
  first_name?: string;
  last_name?: string;
  phone?: string;
  role: UserRole;
  avatar_url?: string;
  company_id?: string;
  assigned_company_ids?: string[];
  station_id?: string;
  organization_id?: string;
  status: string;
  is_active: boolean;
  employee_id?: string;
  license_number?: string;
  license_expiry?: string;
  license_category?: string;
  technician_type_id?: string;
  technician_type_nom?: string;
  tpe_counter_id?: string;
  colis_direction?: string[] | null;
  driver_avg_rating?: number;
  driver_total_hours?: number;
  created_at?: string;
  companies?: { name: string };
  organizations?: { name: string };
}

const ROLES: { value: UserRole; label: string; color: string; group: string }[] = [
  { value: 'admin',                   label: 'Admin',                        color: '#AF3029', group: 'Direction' },
  { value: 'dg',                      label: 'Directeur Général',            color: '#AF3029', group: 'Direction' },
  { value: 'daf',                     label: 'DAF',                          color: '#1D6FA4', group: 'Direction' },
  { value: 'comptable',               label: 'Comptable',                    color: '#D97706', group: 'Direction' },
  { value: 'rh',                      label: 'Responsable RH',               color: '#0B7439', group: 'Direction' },
  { value: 'gestionnaire',            label: 'Gestionnaire',                 color: '#0B7439', group: 'Direction' },
  { value: 'planificateur',           label: 'Planificateur',                color: '#0B7439', group: 'Direction' },
  { value: 'charge_achat',            label: "Chargé d'Achat",              color: '#0B7439', group: 'Direction' },
  { value: 'gerant_principal',        label: 'Gérant Principal',             color: '#0B7439', group: 'Direction' },
  { value: 'responsable_assurance',   label: 'Responsable Service Assurance',color: '#0B7439', group: 'Direction' },
  { value: 'responsable_logistique',  label: 'Responsable Logistique',       color: '#0B7439', group: 'Direction' },
  { value: 'logistique',              label: 'Logistique',                   color: '#0B7439', group: 'Direction' },
  { value: 'agent_qhse',              label: 'Agent QHSE',                   color: '#0B7439', group: 'Direction' },
  { value: 'gestion_agboville',       label: 'Gestion Agboville',            color: '#0B7439', group: 'Direction' },
  { value: 'chauffeur',               label: 'Chauffeur',                    color: '#1D6FA4', group: 'Opérationnel' },
  { value: 'convoyeur',               label: 'Convoyeur',                    color: '#1D6FA4', group: 'Opérationnel' },
  { value: 'guichetier',              label: 'Guichetier',                   color: '#0B7439', group: 'Opérationnel' },
  { value: 'agent_reservation',       label: 'Agent Réservation',            color: '#0B7439', group: 'Opérationnel' },
  { value: 'chef_garage',             label: 'Chef Garage',                  color: '#D97706', group: 'Opérationnel' },
  { value: 'chef_gare',               label: 'Chef Gare',                    color: '#D97706', group: 'Opérationnel' },
  { value: 'mecanicien',              label: 'Technicien',                   color: '#1D6FA4', group: 'Opérationnel' },
  { value: 'pompiste',                label: 'Pompiste',                     color: '#6B7280', group: 'Opérationnel' },
  { value: 'superviseur_pompiste',    label: 'Superviseur pompiste',         color: '#1D6FA4', group: 'Opérationnel' },
  { value: 'carburant',               label: 'Carburant',                    color: '#1D6FA4', group: 'Opérationnel' },
  { value: 'bagagiste',               label: 'Bagagiste',                    color: '#1D6FA4', group: 'Opérationnel' },
  { value: 'agent_colis',             label: 'Agent Courrier',               color: '#0B7439', group: 'Courrier' },
  { value: 'superviseur_colis',       label: 'Superviseur Courrier',         color: '#1D6FA4', group: 'Courrier' },
  { value: 'client',                  label: 'Client',                       color: '#6B7280', group: 'Autre' },
];

const OPERATIONAL_ROLES: UserRole[] = [
  'chauffeur', 'guichetier', 'chef_garage', 'mecanicien', 'pompiste', 'chef_gare', 'gestionnaire',
  'agent_colis', 'bagagiste', 'agent_reservation', 'carburant',
];

// Rôles nécessitant une gare d'affectation (obligatoire)
const REQUIRES_STATION: UserRole[] = ['agent_colis', 'chef_gare'];
// Rôles pouvant être affectés à une gare (facultatif)
const CAN_HAVE_STATION: UserRole[] = [...OPERATIONAL_ROLES, 'guichetier', 'bagagiste', 'agent_reservation', 'carburant'];

const LICENSE_CATEGORIES = ['A', 'B', 'C', 'D', 'E', 'F'];

interface Company { id: string; name: string }
interface Station { id: string; name: string; city_name?: string }
interface Counter { id: string; station_id: string; counter_number: string; is_active: boolean }
interface Route { id: string; name: string; base_price: number }

const emptyForm = () => ({
  email: '',
  first_name: '',
  last_name: '',
  phone: '',
  role: 'guichetier' as UserRole,
  organization_id: '',
  company_id: '',
  assigned_company_ids: [] as string[],
  station_id: '',
  employee_id: '',
  license_number: '',
  license_expiry: '',
  license_category: 'D',
  technician_type_id: '',
  password: '',
  send_invitation: false,
  status: 'active',
  colis_direction: [] as string[],
  assigned_route_ids: [] as string[],
  assistance_gp: false,
  tpe_pos_enabled: false,
  tpe_mode: 'sans_guichet' as 'sans_guichet' | 'avec_guichet',
  tpe_counter_id: '',
});

type TabType = 'pending' | 'active' | 'inactive' | 'pending_deletion';

/**
 * Activation groupée des chauffeurs : une fenêtre de travail. L'admin corrige ou génère l'email
 * des chauffeurs qui posent problème, puis active les prêts, autant de fois que nécessaire.
 */
type BatchResult = { status: 'activated' } | { status: 'failed'; message: string; email: string };

interface BatchState {
  chauffeurs: PendingEmployee[];
  /** employee id → its own sign-in profile (chauffeur created without connexion) */
  ownProfile: Record<string, string>;
  /** employee id → email typed or generated by the admin in the window */
  edits: Record<string, string>;
  results: Record<string, BatchResult>;
  stopReason: string | null;
}

type BatchRowState = 'todo' | 'ready' | 'done';

const BATCH_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;
const BATCH_EMAIL_DOMAIN = 'sbta.ci';

const originalEmailOf = (e: PendingEmployee) => (e.professional_email ?? e.personal_email ?? '').trim();

const slugForEmail = (v: string | null | undefined) =>
  (v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '');

const USER_COLUMNS = 'id, email, full_name, first_name, last_name, phone, role, avatar_url, company_id, '
  + 'station_id, organization_id, status, is_active, employee_id, license_number, license_expiry, '
  + 'license_category, technician_type_id, tpe_counter_id, tpe_mode, tpe_pos_enabled, assistance_gp, '
  + 'colis_direction, driver_avg_rating, driver_total_hours, created_at';

const EMPLOYEE_COLUMNS = 'id, auth_user_id, professional_email, personal_email, first_name, last_name, '
  + 'phone, role, avatar_url, company_id, station_id, account_status, employee_id, license_number, '
  + 'license_expiry, license_category, technician_type_id, created_at';

export default function Users() {
  const [activeTab, setActiveTab] = useState<TabType>('pending');

  // Comptes actifs
  const [users, setUsers] = useState<UserRow[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [stations, setStations] = useState<Station[]>([]);
  // Courier agent destinations: differences set by the admin (agent_colis_destinations). null: not
  // read (loading failed), then nothing is saved so as not to erase the agent's settings.
  const [courierOverrides, setCourierOverrides] = useState<CourierDestinationOverrides | null>({});
  const [counters, setCounters] = useState<Counter[]>([]);
  const [techTypes, setTechTypes] = useState<GarageTypeTechnicien[]>([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editingUser, setEditingUser] = useState<UserRow | null>(null);
  const [selectedUser, setSelectedUser] = useState<UserRow | null>(null);
  const [roleFilter, setRoleFilter] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [formData, setFormData] = useState(emptyForm());
  const [comptableAssignedCompanies, setComptableAssignedCompanies] = useState<string[]>([]);
  // Gestionnaire allowed to see every company in « Rapports détaillés voyage » only (30/12/2026).
  // null: not read (loading failed), then nothing is saved so as not to remove the permission.
  const [voyageAllCompanies, setVoyageAllCompanies] = useState<boolean | null>(false);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [routeSearch, setRouteSearch] = useState('');
  const [routeOpen, setRouteOpen] = useState(false);

  // Employés en attente
  const [pendingEmployees, setPendingEmployees] = useState<PendingEmployee[]>([]);
  const [pendingLoading, setPendingLoading] = useState(true);
  const [createAccountTarget, setCreateAccountTarget] = useState<PendingEmployee | null>(null);
  const [pendingSearch, setPendingSearch] = useState('');
  const [pendingSearchFocused, setPendingSearchFocused] = useState(false);

  // Suppression définitive (admin uniquement)
  const [deleteTarget, setDeleteTarget] = useState<UserRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [reactivatingDeletion, setReactivatingDeletion] = useState<string | null>(null);

  const loadUsers = useCallback(async () => {
    try {
      // Read in pages of 1 000: users and employees are close to Supabase's 1 000-row limit,
      // beyond which people would silently disappear from the list.
      // Only the columns this page shows or edits are read (all columns weighed 2.8 MB).
      const [usersRes, empRes, companiesRes, stationsRes, countersRes, routesRes, techTypesRes] = await Promise.all([
        fetchAllPages<any>((from, to) => supabase
          .from('users')
          .select(USER_COLUMNS + ', companies(name), organizations!users_organization_id_fkey(name)')
          .neq('role', 'client')
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to)),
        fetchAllPages<any>((from, to) => supabase
          .from('employees')
          .select(EMPLOYEE_COLUMNS + ', companies(name), technician_type:garage_types_techniciens(id, nom)')
          .neq('account_status', 'pending')
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to)),
        supabase.from('companies').select('id, name').order('name'),
        supabase.from('stations').select('id, name, cities(name)').eq('is_active', true).order('name'),
        supabase.from('counters').select('id, station_id, counter_number, is_active').eq('is_active', true).order('counter_number'),
        supabase.from('routes').select('id, name, base_price').eq('is_active', true).order('name'),
        fetchTypesTechniciens(),
      ]);

      if (usersRes.error) throw usersRes.error;
      setCompanies(companiesRes.data ?? []);
      if (stationsRes.data) setStations((stationsRes.data as any[]).map(s => ({ id: s.id, name: s.name, city_name: s.cities?.name ?? '' })));
      if (countersRes.data) setCounters(countersRes.data as Counter[]);
      if (routesRes.data) setRoutes(routesRes.data as Route[]);
      if (techTypesRes) setTechTypes(techTypesRes);

      // Supprimés avec historique conservé (20261120120000) : plus affichés nulle part
      const usersData: UserRow[] = (usersRes.data ?? []).filter(u => u.status !== 'deleted').map(u => ({ ...u }));

      // IDs auth des employees qui ont déjà un compte users (pour dédupliquer)
      const usersIds = new Set(usersData.map(u => u.id));

      // Convertir les employees (sans compte users) vers UserRow
      const empRows: UserRow[] = (empRes.data ?? [])
        .filter(e => (!e.auth_user_id || !usersIds.has(e.auth_user_id)) && e.account_status !== 'deleted')
        .map(e => ({
          id:           e.id,
          email:        e.professional_email ?? e.personal_email ?? '',
          first_name:   e.first_name,
          last_name:    e.last_name,
          full_name:    `${e.first_name} ${e.last_name}`.trim(),
          phone:        e.phone ?? undefined,
          role:         e.role as UserRole,
          avatar_url:   e.avatar_url ?? undefined,
          company_id:   e.company_id ?? undefined,
          station_id:   e.station_id ?? undefined,
          status:       e.account_status === 'active' ? 'active'
                        : e.account_status === 'inactive' ? 'inactive'
                        : e.account_status === 'pending_deletion' ? 'pending_deletion'
                        : 'suspended',
          is_active:    e.account_status === 'active',
          employee_id:  e.employee_id ?? undefined,
          license_number:   e.license_number ?? undefined,
          license_expiry:   e.license_expiry ?? undefined,
          license_category: e.license_category ?? undefined,
          technician_type_id:  e.technician_type_id ?? undefined,
          technician_type_nom: (e as any).technician_type?.nom ?? undefined,
          created_at:   e.created_at ?? undefined,
          companies:    e.companies ? { name: (e.companies as any).name } : undefined,
        }));

      setUsers([...usersData, ...empRows]);
    } catch {
      toast.error('Erreur lors du chargement des utilisateurs');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadPending = useCallback(async () => {
    setPendingLoading(true);
    try {
      const data = await fetchPendingEmployees();
      setPendingEmployees(data);
    } catch {
      toast.error('Erreur lors du chargement des employés en attente');
    } finally {
      setPendingLoading(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
    loadPending();
  }, [loadUsers, loadPending]);

  // Realtime : nouvel employé en attente
  useEffect(() => {
    const channel = supabase
      .channel('pending-employees-users-page')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'employees', filter: 'account_status=eq.pending' },
        (payload) => {
          const emp = payload.new as { first_name: string; last_name: string; role: string };
          toast(`Nouvel employé en attente : ${emp.first_name} ${emp.last_name} (${emp.role})`, {
            duration: 6000,
            icon: '⏳',
          });
          loadPending();
        }
      )
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [loadPending]);

  const saveVoyageAllCompanies = async (userId: string, enabled: boolean) => {
    const { error } = await supabase.rpc('set_gestionnaire_voyage_all_companies', { p_user_id: userId, p_enabled: enabled });
    if (error) toast.error(`Autorisation « Rapports détaillés voyage » non enregistrée : ${error.message}`);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (!editingUser) {
        if (!formData.send_invitation && !formData.password) { toast.error('Le mot de passe est requis'); return; }
        if (!formData.send_invitation && formData.password.length < 8) { toast.error('Minimum 8 caractères'); return; }
        if (OPERATIONAL_ROLES.includes(formData.role) && formData.role !== 'gestionnaire' && !formData.company_id) { toast.error('La société est obligatoire'); return; }
        if (formData.role === 'comptable' && comptableAssignedCompanies.length === 0) { toast.error('Affectez au moins une société au comptable'); return; }
        if (formData.role === 'gestionnaire' && comptableAssignedCompanies.length === 0) { toast.error('Affectez au moins une société au gestionnaire'); return; }
        if (REQUIRES_STATION.includes(formData.role) && !formData.station_id) { toast.error("La gare d'affectation est obligatoire pour ce poste"); return; }
        if (formData.role === 'bagagiste' && formData.tpe_pos_enabled && formData.tpe_mode === 'avec_guichet' && (!formData.station_id || !formData.tpe_counter_id)) {
          toast.error('Sélectionnez la gare et le guichet POS pour le mode TPE avec guichet');
          return;
        }

        const payload: Record<string, unknown> = {
          email: formData.email,
          first_name: formData.first_name,
          last_name: formData.last_name,
          phone: formData.phone || null,
          role: formData.role,
          employee_id: formData.employee_id || null,
          send_invitation: formData.send_invitation,
        };
        if (!formData.send_invitation) payload.password = formData.password;
        if (OPERATIONAL_ROLES.includes(formData.role)) payload.company_id = formData.company_id || null;
        // Gestionnaire (14/12/2026): several companies; the first one is active at the start
        if (formData.role === 'gestionnaire') payload.company_id = comptableAssignedCompanies[0];
        if (formData.role === 'comptable') payload.assigned_company_ids = comptableAssignedCompanies;
        if (CAN_HAVE_STATION.includes(formData.role)) payload.station_id = formData.station_id || null;
        if (formData.role === 'chauffeur') {
          payload.license_number = formData.license_number || null;
          payload.license_expiry = formData.license_expiry || null;
          payload.license_category = formData.license_category || null;
        }
        if (formData.role === 'mecanicien' && formData.technician_type_id) {
          payload.technician_type_id = formData.technician_type_id;
        }
        if (formData.role === 'agent_colis') {
          payload.colis_direction = formData.colis_direction.length > 0 ? formData.colis_direction : null;
        }
        if (formData.role === 'guichetier') {
          payload.assigned_route_ids = formData.assigned_route_ids;
        }
        if (formData.role === 'gerant_principal') {
          payload.assistance_gp = formData.assistance_gp;
        }
        if (formData.role === 'bagagiste') {
          payload.tpe_pos_enabled = formData.tpe_pos_enabled;
          if (formData.tpe_pos_enabled) {
            payload.tpe_mode = formData.tpe_mode;
            payload.tpe_counter_id = formData.tpe_mode === 'avec_guichet' ? (formData.tpe_counter_id || null) : null;
          } else {
            payload.tpe_mode = 'sans_guichet';
            payload.tpe_counter_id = null;
          }
        }

        const created = await callEdgeFunction('create-user', { body: payload });
        if (!created.ok) throw new Error(edgeErrorMessage(created));
        const createdId = (created.data as { user_id?: string } | null)?.user_id;
        if (formData.role === 'agent_colis' && createdId && courierOverrides && Object.keys(courierOverrides).length > 0) {
          await saveCourierDestinations(createdId, courierOverrides)
            .catch((err: { message?: string }) => toast.error(`Destinations du courrier non enregistrées : ${err?.message ?? 'erreur'}`));
        }

        // Comptable company assignments are saved by the edge function (service role)
        // Gestionnaire: his companies, saved once his account exists
        if (formData.role === 'gestionnaire' && createdId) {
          const { error: syncError } = await supabase.rpc('sync_gestionnaire_companies', { p_user_id: createdId, p_company_ids: comptableAssignedCompanies });
          if (syncError) toast.error(`Sociétés du gestionnaire non enregistrées : ${syncError.message}`);
          if (voyageAllCompanies) await saveVoyageAllCompanies(createdId, true);
        }
        toast.success(formData.send_invitation ? 'Invitation envoyée' : 'Utilisateur créé');
        await new Promise(r => setTimeout(r, 500));
      } else {
        // Email change is handled via a service-role edge function so the
        // login identity (auth.users) and the users row stay in sync. Other
        // fields go through the normal client update below.
        const newEmail = formData.email.trim().toLowerCase();
        const currentEmail = (editingUser.email ?? '').trim().toLowerCase();
        if (newEmail && newEmail !== currentEmail) {
          const emailRes = await callEdgeFunction('update-user-email', { body: { user_id: editingUser.id, new_email: newEmail } });
          if (!emailRes.ok) throw new Error(edgeErrorMessage(emailRes));
        }

        const updateData: Record<string, unknown> = {
          first_name: formData.first_name,
          last_name: formData.last_name,
          full_name: `${formData.first_name} ${formData.last_name}`.trim(),
          phone: formData.phone || null,
          role: formData.role,
          employee_id: formData.employee_id || null,
          // Gestionnaire: his active company stays if it is still one of his companies
          company_id: formData.role === 'gestionnaire'
            ? (comptableAssignedCompanies.includes(formData.company_id) ? formData.company_id : (comptableAssignedCompanies[0] ?? null))
            : (formData.company_id || null),
          status: formData.status,
          is_active: formData.status === 'active',
        };
        if (CAN_HAVE_STATION.includes(formData.role)) {
          updateData.station_id = formData.station_id || null;
        } else {
          updateData.station_id = null;
        }
        if (formData.role === 'chauffeur') {
          updateData.license_number = formData.license_number || null;
          updateData.license_expiry = formData.license_expiry || null;
          updateData.license_category = formData.license_category || null;
        }
        updateData.technician_type_id = formData.role === 'mecanicien' && formData.technician_type_id ? formData.technician_type_id : null;
        if (formData.role === 'agent_colis') {
          updateData.colis_direction = formData.colis_direction.length > 0 ? formData.colis_direction : null;
        } else {
          updateData.colis_direction = null;
        }
        if (formData.role === 'gerant_principal') {
          updateData.assistance_gp = formData.assistance_gp;
        } else {
          updateData.assistance_gp = false;
        }
        if (formData.role === 'bagagiste') {
          updateData.tpe_pos_enabled = formData.tpe_pos_enabled;
          updateData.tpe_mode = formData.tpe_pos_enabled ? formData.tpe_mode : 'sans_guichet';
          updateData.tpe_counter_id = formData.tpe_pos_enabled && formData.tpe_mode === 'avec_guichet' ? (formData.tpe_counter_id || null) : null;
        } else {
          updateData.tpe_pos_enabled = false;
          updateData.tpe_mode = 'sans_guichet';
        }
        if (formData.role === 'gestionnaire' && comptableAssignedCompanies.length === 0) { toast.error('Affectez au moins une société au gestionnaire'); return; }
        const { error } = await supabase.from('users').update(updateData).eq('id', editingUser.id);
        if (error) throw error;
        // assigned_route_ids is stored on employees; its database trigger syncs counter_routes.
        if (formData.role === 'guichetier' || (editingUser.role === 'guichetier' && formData.role !== 'guichetier')) {
          const { error: employeeError } = await supabase.from('employees').update({
            assigned_route_ids: formData.role === 'guichetier' ? formData.assigned_route_ids : [],
            updated_at: new Date().toISOString(),
          }).or(`id.eq.${editingUser.id},auth_user_id.eq.${editingUser.id}`);
          if (employeeError) throw employeeError;
        }

        // If comptable, sync multi-company assignments via SECURITY DEFINER function
        if (formData.role === 'comptable') {
          const { error: syncError } = await supabase.rpc('sync_comptable_companies', {
            p_user_id: editingUser.id,
            p_company_ids: comptableAssignedCompanies,
          });
          if (syncError) {
            toast.error(`Erreur lors de l'affectation des sociétés: ${syncError.message}`);
          }
        }
        if (formData.role === 'gestionnaire') {
          const { error: syncError } = await supabase.rpc('sync_gestionnaire_companies', { p_user_id: editingUser.id, p_company_ids: comptableAssignedCompanies });
          if (syncError) toast.error(`Sociétés du gestionnaire non enregistrées : ${syncError.message}`);
        }
        // The permission on the voyage report (removed when the user is no longer a gestionnaire)
        if (formData.role === 'gestionnaire' && voyageAllCompanies !== null) {
          await saveVoyageAllCompanies(editingUser.id, voyageAllCompanies);
        } else if (formData.role !== 'gestionnaire' && editingUser.role === 'gestionnaire') {
          await saveVoyageAllCompanies(editingUser.id, false);
        }

        // Courier agent destinations (none kept when the user is no longer a courier agent)
        if (courierOverrides && (formData.role === 'agent_colis' || editingUser.role === 'agent_colis')) {
          try {
            await saveCourierDestinations(editingUser.id, formData.role === 'agent_colis' ? courierOverrides : null);
          } catch (err) {
            toast.error(`Destinations du courrier non enregistrées : ${(err as { message?: string })?.message ?? 'erreur'}`);
          }
        }

        toast.success('Utilisateur mis à jour');
      }
      setShowModal(false); setEditingUser(null); setFormData(emptyForm());
      await loadUsers();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : (error as { message?: string } | null)?.message;
      toast.error(message || 'Erreur');
    }
  };

  const handleEdit = async (user: UserRow) => {
    setEditingUser(user);
    setFormData({
      email: user.email,
      first_name: user.first_name || user.full_name?.split(' ')[0] || '',
      last_name: user.last_name || user.full_name?.split(' ').slice(1).join(' ') || '',
      phone: user.phone || '',
      role: user.role,
      organization_id: user.organization_id || '',
      company_id: user.company_id || '',
      assigned_company_ids: [],
      station_id: user.station_id || '',
      employee_id: user.employee_id || '',
      license_number: user.license_number || '',
      license_expiry: user.license_expiry || '',
      license_category: user.license_category || 'D',
      technician_type_id: user.technician_type_id || '',
      colis_direction: user.colis_direction ?? [],
      assigned_route_ids: [],
      assistance_gp: (user as any).assistance_gp ?? false,
      tpe_pos_enabled: (user as any).tpe_pos_enabled ?? false,
      tpe_mode: ((user as any).tpe_mode ?? 'sans_guichet') as 'sans_guichet' | 'avec_guichet',
      tpe_counter_id: (user as any).tpe_counter_id || '',
      password: '',
      send_invitation: false,
      status: user.status || 'active',
    });
    // Load assigned routes if guichetier
    if (user.role === 'guichetier') {
      const { data: emp } = await supabase.from('employees')
        .select('assigned_route_ids')
        .or(`id.eq.${user.id},auth_user_id.eq.${user.id}`)
        .maybeSingle();
      const savedIds = (emp?.assigned_route_ids as string[] | null) ?? [];
      if (savedIds.length > 0) {
        // Routes deleted since assignment would make counter_routes reject the save.
        const { data: existing } = await supabase.from('routes').select('id').in('id', savedIds);
        const existingIds = existing ? new Set(existing.map(r => r.id as string)) : null;
        const validIds = existingIds ? savedIds.filter(id => existingIds.has(id)) : savedIds;
        setFormData(prev => ({ ...prev, assigned_route_ids: validIds }));
      }
    }
    // Courier agent destinations set by the admin
    setCourierOverrides({});
    if (user.role === 'agent_colis') {
      try {
        setCourierOverrides(await loadCourierDestinations(user.id));
      } catch {
        setCourierOverrides(null);
        toast.error('Destinations du courrier non lues : elles ne seront pas modifiées.');
      }
    }
    setVoyageAllCompanies(false);
    // Load comptable company assignments if role is comptable
    if (user.role === 'comptable') {
      const { data: ccData } = await supabase
        .from('comptable_companies')
        .select('company_id')
        .eq('user_id', user.id);
      const assigned = (ccData ?? []).map((c: any) => c.company_id);
      setComptableAssignedCompanies(assigned);
      setEditingUser({ ...user, assigned_company_ids: assigned });
    } else if (user.role === 'gestionnaire') {
      // His companies (14/12/2026); before, only his one company
      const { data: gcData } = await supabase
        .from('gestionnaire_companies')
        .select('company_id')
        .eq('user_id', user.id);
      const assigned = (gcData ?? []).map((c: { company_id: string }) => c.company_id);
      setComptableAssignedCompanies(assigned.length > 0 ? assigned : (user.company_id ? [user.company_id] : []));
      const { data: access, error: accessError } = await supabase
        .from('gestionnaire_voyage_report_access')
        .select('user_id')
        .eq('user_id', user.id)
        .maybeSingle();
      setVoyageAllCompanies(accessError ? null : access !== null);
    } else {
      setComptableAssignedCompanies([]);
    }
    setShowModal(true);
  };

  const handleToggleStatus = async (user: UserRow) => {
    const newStatus = user.status === 'active' ? 'suspended' : 'active';
    const displayName = user.first_name ? `${user.first_name} ${user.last_name}` : user.full_name;
    if (!await confirmDialog(`Confirmer ${newStatus === 'suspended' ? 'la suspension' : 'la réactivation'} de "${displayName}" ?`)) return;
    try {
      const { error } = await supabase.from('users').update({ status: newStatus, is_active: newStatus === 'active' }).eq('id', user.id);
      if (error) throw error;
      toast.success(`Utilisateur ${newStatus === 'suspended' ? 'suspendu' : 'réactivé'}`);
      loadUsers();
    } catch {
      toast.error('Erreur lors de la modification');
    }
  };

  const handlePermanentDelete = async () => {
    if (!deleteTarget) return;
    if (deleteConfirmText !== 'SUPPRIMER') return;
    setDeleting(true);
    try {
      // The server finds the HR record and the account from either id
      const name = await deleteEmployeePermanently(deleteTarget.id);
      toast.success(`${name || 'Employé'} supprimé définitivement`);
      setDeleteTarget(null);
      setDeleteConfirmText('');
      loadUsers();
    } catch (err) {
      // The reason given by the server (history kept, deletion not requested…)
      toast.error(err instanceof Error && err.message ? err.message : 'Erreur lors de la suppression définitive', { duration: 9000 });
    } finally {
      setDeleting(false);
    }
  };

  const handleReactivateFromDeletion = async (user: UserRow) => {
    setReactivatingDeletion(user.id);
    try {
      await reactivateEmployee(user.id);
      toast.success(`${getUserDisplayName(user)} réactivé avec succès`);
      loadUsers();
    } catch {
      toast.error('Erreur lors de la réactivation');
    } finally {
      setReactivatingDeletion(null);
    }
  };

  const handleResetPassword = async (user: UserRow) => {
    const displayName = user.first_name ? `${user.first_name} ${user.last_name}` : user.full_name;
    const newPassword = prompt(`Nouveau mot de passe pour "${displayName}" (min. 8 caractères) :`);
    if (!newPassword) return;
    if (newPassword.length < 8) { toast.error('Minimum 8 caractères'); return; }
    try {
      const reset = await callEdgeFunction('reset-user-password', { body: { userId: user.id, newPassword } });
      if (!reset.ok) throw new Error(edgeErrorMessage(reset));
      toast.success('Mot de passe réinitialisé');
    } catch (error: unknown) {
      toast.error(error instanceof Error ? error.message : 'Erreur');
    }
  };

  const getUserDisplayName = (user: UserRow) =>
    user.first_name ? `${user.first_name} ${user.last_name}` : user.full_name || '—';

  const [batchActivating, setBatchActivating] = useState(false);
  const [batch, setBatch] = useState<BatchState | null>(null);
  const [batchFilter, setBatchFilter] = useState<BatchRowState>('todo');
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);

  /**
   * « Activer tous les chauffeurs » (19/11/2026) : the 133 chauffeurs were all sent, then the
   * connection dropped (net::ERR_NAME_NOT_RESOLVED) and every call failed one after another, with
   * only three names in the message. Now a working window: each chauffeur with his email, which
   * the admin can change or generate on the spot when it is missing, shared with another
   * chauffeur, used by another account or refused by the server; only the ready ones are sent,
   * the batch stops as soon as the server cannot be reached, and the admin can go on in the same
   * window (correct, then activate the next ones).
   */
  const effectiveEmailOf = (b: BatchState, e: PendingEmployee) => (b.edits[e.id] ?? originalEmailOf(e)).trim();

  const usedByOtherAccount = (b: BatchState, e: PendingEmployee, em: string) =>
    users.some(u => (u.email ?? '').trim().toLowerCase() === em && u.id !== b.ownProfile[e.id]);

  const classifyBatch = (b: BatchState) => {
    const notDone = b.chauffeurs.filter(e => b.results[e.id]?.status !== 'activated');
    const counts = new Map<string, number>();
    for (const e of notDone) {
      const em = effectiveEmailOf(b, e).toLowerCase();
      if (em) counts.set(em, (counts.get(em) ?? 0) + 1);
    }
    const activatedEmails = new Set(
      b.chauffeurs.filter(e => b.results[e.id]?.status === 'activated').map(e => effectiveEmailOf(b, e).toLowerCase()),
    );
    return b.chauffeurs.map(e => {
      const email = effectiveEmailOf(b, e);
      const em = email.toLowerCase();
      const res = b.results[e.id];
      if (res?.status === 'activated') return { emp: e, email, state: 'done' as BatchRowState, problem: null as string | null };
      let problem: string | null = null;
      if (!em) problem = 'Sans email';
      else if (!BATCH_EMAIL_RE.test(em)) problem = 'Email invalide';
      else if ((counts.get(em) ?? 0) > 1) problem = 'Email partagé avec un autre chauffeur';
      else if (activatedEmails.has(em) || usedByOtherAccount(b, e, em)) problem = 'Email déjà utilisé par un autre compte';
      else if (res?.status === 'failed' && res.email.toLowerCase() === em) problem = `Refusé par le serveur : ${res.message}`;
      return { emp: e, email, state: (problem ? 'todo' : 'ready') as BatchRowState, problem };
    });
  };

  /** prenom.nom@sbta.ci, with a number when it is already taken */
  const suggestBatchEmail = (b: BatchState, e: PendingEmployee) => {
    const taken = new Set<string>([
      ...users.filter(u => u.id !== b.ownProfile[e.id]).map(u => (u.email ?? '').trim().toLowerCase()),
      ...b.chauffeurs.filter(x => x.id !== e.id).map(x => effectiveEmailOf(b, x).toLowerCase()),
    ]);
    const base = [slugForEmail(e.first_name), slugForEmail(e.last_name)].filter(Boolean).join('.')
      || slugForEmail(e.employee_id) || 'chauffeur';
    for (let i = 1; ; i++) {
      const candidate = `${base}${i > 1 ? i : ''}@${BATCH_EMAIL_DOMAIN}`;
      if (!taken.has(candidate)) return candidate;
    }
  };

  const setBatchEmail = (employeeId: string, email: string) =>
    setBatch(prev => (prev ? { ...prev, edits: { ...prev.edits, [employeeId]: email } } : prev));

  const generateEmailsForTodo = () =>
    setBatch(prev => {
      if (!prev) return prev;
      let next = prev;
      for (const row of classifyBatch(prev)) {
        if (row.state !== 'todo') continue;
        next = { ...next, edits: { ...next.edits, [row.emp.id]: suggestBatchEmail(next, row.emp) } };
      }
      return next;
    });

  const handleBatchActivateChauffeurs = async () => {
    const chauffeurs = pendingEmployees.filter(e => e.role === 'chauffeur');
    if (chauffeurs.length === 0) {
      toast('Aucun chauffeur en attente', { icon: 'ℹ️' });
      return;
    }
    setBatchActivating(true);
    try {
      // The chauffeur's own sign-in profile (created without connexion): its email is not « used by
      // another account ». Not in the pending view: read on the employees.
      const { data: links, error } = await supabase
        .from('employees')
        .select('id, auth_user_id')
        .in('id', chauffeurs.map(e => e.id));
      if (error) throw error;
      const ownProfile: Record<string, string> = {};
      for (const l of (links ?? []) as { id: string; auth_user_id: string | null }[]) {
        if (l.auth_user_id) ownProfile[l.id] = l.auth_user_id;
      }
      setBatch({ chauffeurs, ownProfile, edits: {}, results: {}, stopReason: null });
      setBatchFilter('todo');
    } catch {
      toast.error('Impossible de préparer l\u2019activation : vérifiez la connexion internet de ce poste.');
    } finally {
      setBatchActivating(false);
    }
  };

  const runBatchActivation = async () => {
    if (!batch) return;
    const ready = classifyBatch(batch).filter(r => r.state === 'ready');
    if (ready.length === 0) return;
    setBatchActivating(true);
    const results: Record<string, BatchResult> = { ...batch.results };
    let stopReason: string | null = null;
    let activated = 0;

    for (let i = 0; i < ready.length; i++) {
      const { emp, email } = ready[i];
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        stopReason = 'La connexion internet de ce poste est coupée.';
        break;
      }
      setBatchProgress({ done: i, total: ready.length });
      try {
        // The email chosen here is saved on the employee by the server with the account
        await createAccountByAdmin({
          employee_id: emp.id,
          email,
          password: generateSecurePassword(),
          send_welcome_email: false,
        });
        results[emp.id] = { status: 'activated' };
        activated++;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'erreur';
        // The server cannot be reached (connection or DNS down): the next ones would fail the
        // same way — stop here, they stay ready and can be sent again from this window
        if (err instanceof TypeError || /failed to fetch|networkerror|load failed|err_name_not_resolved/i.test(message)) {
          stopReason = 'Le serveur ne répond plus (connexion internet ou DNS coupée sur ce poste).';
          break;
        }
        if (message === SESSION_EXPIRED_MESSAGE) {
          stopReason = SESSION_EXPIRED_MESSAGE;
          break;
        }
        results[emp.id] = { status: 'failed', message, email };
      }
      setBatch(prev => (prev ? { ...prev, results: { ...results } } : prev));
    }

    setBatchProgress(null);
    setBatchActivating(false);
    setBatch(prev => (prev ? { ...prev, results: { ...results }, stopReason } : prev));
    if (activated > 0) toast.success(`${activated} chauffeur${activated > 1 ? 's' : ''} activé${activated > 1 ? 's' : ''}`);
    if (stopReason) toast.error('Activation interrompue : ' + stopReason, { duration: 8000 });
    // What is left to correct is shown at once
    setBatchFilter('todo');
    await Promise.all([loadPending(), loadUsers()]).catch(() => { /* list read again later */ });
  };

  const getRoleInfo = (role: UserRole) => ROLES.find(r => r.value === role) ?? ROLES[ROLES.length - 1];

  const activeUsers = users.filter(u => u.status === 'active' || u.status === 'repos_obligatoire');
  const pendingDeletionUsers = users.filter(u => u.status === 'pending_deletion');

  // Filtrage des employés en attente par autocomplétion
  const filteredPendingEmployees = pendingSearch.trim() === ''
    ? pendingEmployees
    : pendingEmployees.filter((emp) => {
        const q = pendingSearch.trim().toLowerCase();
        return (
          emp.full_name?.toLowerCase().includes(q) ||
          `${emp.first_name} ${emp.last_name}`.toLowerCase().includes(q) ||
          emp.professional_email?.toLowerCase().includes(q) ||
          emp.personal_email?.toLowerCase().includes(q) ||
          emp.phone?.toLowerCase().includes(q) ||
          emp.employee_id?.toLowerCase().includes(q) ||
          emp.role?.toLowerCase().includes(q) ||
          emp.company_name?.toLowerCase().includes(q) ||
          emp.company_code?.toLowerCase().includes(q) ||
          emp.station_name?.toLowerCase().includes(q)
        );
      });

  // Suggestions pour l'autocomplétion (max 6, déduoublonnées par nom)
  const pendingSuggestions = pendingSearch.trim() === ''
    ? []
    : pendingEmployees
        .filter((emp) => {
          const q = pendingSearch.trim().toLowerCase();
          return (
            `${emp.first_name} ${emp.last_name}`.toLowerCase().startsWith(q) ||
            emp.full_name?.toLowerCase().startsWith(q)
          );
        })
        .slice(0, 6);
  const inactiveUsers = users.filter(u => u.status !== 'active' && u.status !== 'repos_obligatoire' && u.status !== 'pending_deletion');

  const filteredUsers = (activeTab === 'active' ? activeUsers : inactiveUsers).filter(u => {
    const matchRole = roleFilter === 'all' || u.role === roleFilter;
    if (!matchRole) return false;
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase();
    const name = getUserDisplayName(u).toLowerCase();
    const email = (u.email ?? '').toLowerCase();
    const empId = (u.employee_id ?? '').toLowerCase();
    const phone = (u.phone ?? '').toLowerCase();
    return name.includes(q) || email.includes(q) || empId.includes(q) || phone.includes(q);
  });

  // Same pagination as the guichet departures list: back to page 1 when a filter changes
  const pendingPagination = usePagination(filteredPendingEmployees, 'sbta_admin_pending_employees_page_size', pendingSearch);

  const columns = [
    {
      key: 'avatar', label: '',
      render: (u: UserRow) => (
        <div className="w-10 h-10 rounded-full flex items-center justify-center overflow-hidden" style={{ backgroundColor: 'var(--surface-raised)' }}>
          {u.avatar_url ? <img src={u.avatar_url} alt="avatar" className="w-full h-full object-cover" /> : <UserIcon className="w-5 h-5" style={{ color: 'var(--text-muted)' }} />}
        </div>
      ),
    },
    {
      key: 'name', label: 'Utilisateur', sortable: true,
      render: (u: UserRow) => (
        <div>
          <div className="font-medium" style={{ color: 'var(--text-primary)' }}>{getUserDisplayName(u)}</div>
          <div className="text-sm" style={{ color: 'var(--text-muted)' }}>{u.email}</div>
        </div>
      ),
    },
    { key: 'phone', label: 'Téléphone', render: (u: UserRow) => u.phone || '—' },
    {
      key: 'role', label: 'Rôle',
      render: (u: UserRow) => {
        const ri = getRoleInfo(u.role);
        return <span className="px-2 py-1 rounded-full text-xs font-medium" style={{ backgroundColor: `${ri.color}18`, color: ri.color }}>{ri.label}</span>;
      },
    },
    {
      key: 'org', label: 'Organisation',
      render: (u: UserRow) => (u as any).organizations?.name || (u as any).companies?.name || 'SBTA Holding',
    },
    {
      key: 'status', label: 'Statut',
      render: (u: UserRow) => <StatusBadge status={u.status || (u.is_active ? 'active' : 'inactive')} />,
    },
    {
      key: 'actions', label: 'Actions',
      render: (u: UserRow) => (
        <div className="flex gap-1">
          <button onClick={() => setSelectedUser(u)} className="p-2 rounded-lg hover:bg-gray-100" style={{ color: 'var(--info)' }} title="Voir profil"><UserIcon className="w-4 h-4" /></button>
          <button onClick={() => handleEdit(u)} className="p-2 rounded-lg hover:bg-gray-100" style={{ color: 'var(--primary)' }} title="Modifier"><Pencil className="w-4 h-4" /></button>
          <button onClick={() => handleToggleStatus(u)} className="p-2 rounded-lg hover:bg-gray-100" style={{ color: u.status === 'suspended' ? 'var(--success)' : 'var(--warning)' }} title={u.status === 'suspended' ? 'Réactiver' : 'Suspendre'}>
            {u.status === 'suspended' ? <CheckCircle className="w-4 h-4" /> : <Ban className="w-4 h-4" />}
          </button>
          <button onClick={() => handleResetPassword(u)} className="p-2 rounded-lg hover:bg-gray-100" style={{ color: 'var(--text-secondary)' }} title="Réinitialiser MDP"><Key className="w-4 h-4" /></button>
        </div>
      ),
    },
  ];

  if (loading && pendingLoading) return <div className="p-6" style={{ color: 'var(--text-secondary)' }}>Chargement...</div>;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold" style={{ color: 'var(--text-primary)' }}>
            Gestion des comptes utilisateurs
          </h1>
          <p className="mt-1" style={{ color: 'var(--text-secondary)' }}>
            L'admin crée et gère uniquement les identifiants de connexion
          </p>
        </div>
        <button
          onClick={() => { setEditingUser(null); setFormData(emptyForm()); setComptableAssignedCompanies([]); setVoyageAllCompanies(false); setCourierOverrides({}); setShowModal(true); }}
          className="px-4 py-2 rounded-lg flex items-center gap-2 font-medium"
          style={{ backgroundColor: 'var(--primary)', color: 'var(--text-on-primary)' }}
        >
          <Plus className="w-5 h-5" />
          Nouvel utilisateur
        </button>
      </div>

      {/* Onglets */}
      <div className="flex gap-1 border-b" style={{ borderColor: 'var(--border)' }}>
        {([
          { key: 'pending', label: 'En attente', count: pendingEmployees.length, icon: Clock, warningColor: '#D97706' },
          { key: 'active',  label: 'Comptes actifs',  count: activeUsers.length,   icon: CheckCircle, warningColor: undefined },
          { key: 'inactive',label: 'Inactifs / Suspendus', count: inactiveUsers.length, icon: Ban, warningColor: undefined },
          { key: 'pending_deletion', label: 'Suppressions demandées', count: pendingDeletionUsers.length, icon: AlertTriangle, warningColor: '#AF3029' },
        ] as const).map(({ key, label, count, icon: Icon, warningColor }) => (
          <button
            key={key}
            onClick={() => setActiveTab(key)}
            className="flex items-center gap-2 px-5 py-3 font-medium text-sm border-b-2 transition-colors"
            style={{
              borderBottomColor: activeTab === key ? 'var(--primary)' : 'transparent',
              color: activeTab === key ? 'var(--primary)' : 'var(--text-secondary)',
            }}
          >
            <Icon className="w-4 h-4" style={{ color: warningColor && key === 'pending' && count > 0 ? warningColor : warningColor && key === 'pending_deletion' && count > 0 ? warningColor : undefined }} />
            {label}
            <span
              className="px-2 py-0.5 rounded-full text-xs font-bold"
              style={{
                backgroundColor: key === 'pending' && count > 0 ? '#FEF3C7' : key === 'pending_deletion' && count > 0 ? '#FEE2E2' : 'var(--surface-raised)',
                color: key === 'pending' && count > 0 ? '#92400E' : key === 'pending_deletion' && count > 0 ? '#AF3029' : 'var(--text-secondary)',
              }}
            >
              {count}
            </span>
          </button>
        ))}
      </div>

      {/* TAB: En attente */}
      {activeTab === 'pending' && (
        <div className="rounded-xl border overflow-hidden" style={{ backgroundColor: 'var(--surface)' }}>
          {pendingLoading ? (
            <div className="p-8 text-center" style={{ color: 'var(--text-secondary)' }}>Chargement...</div>
          ) : pendingEmployees.length === 0 ? (
            <div className="p-12 text-center">
              <CheckCircle className="w-16 h-16 mx-auto mb-3" style={{ color: 'var(--success)' }} />
              <p className="font-semibold text-lg" style={{ color: 'var(--text-primary)' }}>Aucun employé en attente</p>
              <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
                Tous les employés créés par le RH ont un compte de connexion.
              </p>
            </div>
          ) : (
            <>
              <div className="px-6 py-4 border-b flex items-center gap-3" style={{ borderColor: 'var(--border)', backgroundColor: '#FFFBEB' }}>
                <Clock className="w-5 h-5" style={{ color: '#D97706' }} />
                <div className="flex-1">
                  <p className="font-semibold text-sm" style={{ color: '#92400E' }}>
                    {pendingEmployees.length} employé{pendingEmployees.length > 1 ? 's' : ''} en attente de compte
                  </p>
                  <p className="text-xs" style={{ color: '#B45309' }}>
                    Ces fiches ont été créées par le RH. Créez leurs identifiants de connexion.
                  </p>
                </div>
                {pendingEmployees.filter(e => e.role === 'chauffeur').length > 0 && (
                  <button
                    onClick={handleBatchActivateChauffeurs}
                    disabled={batchActivating}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-semibold text-white transition-all hover:opacity-90 disabled:opacity-50 flex-shrink-0"
                    style={{ backgroundColor: '#0B7439' }}
                  >
                    {batchActivating
                      ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      : <Truck className="w-4 h-4" />}
                    Activer tous les chauffeurs
                    <span className="px-1.5 py-0.5 rounded-full text-xs bg-white/20">
                      {pendingEmployees.filter(e => e.role === 'chauffeur').length}
                    </span>
                  </button>
                )}
              </div>

              {/* Barre de recherche avec autocomplétion */}
              <div className="px-6 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="relative max-w-md">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4" style={{ color: 'var(--text-muted)' }} />
                  <input
                    type="text"
                    value={pendingSearch}
                    onChange={(e) => setPendingSearch(e.target.value)}
                    onFocus={() => setPendingSearchFocused(true)}
                    onBlur={() => setTimeout(() => setPendingSearchFocused(false), 150)}
                    placeholder="Rechercher par nom, email, matricule, rôle, société..."
                    className="w-full pl-10 pr-9 py-2 rounded-lg border text-sm focus:outline-none focus:ring-2 focus:ring-amber-400"
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
                  />
                  {pendingSearch && (
                    <button
                      onClick={() => setPendingSearch('')}
                      className="absolute right-3 top-1/2 -translate-y-1/2"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}

                  {/* Liste d'autocomplétion */}
                  {pendingSearchFocused && pendingSuggestions.length > 0 && (
                    <ul
                      className="absolute z-20 mt-1 w-full rounded-lg border shadow-lg max-h-60 overflow-y-auto"
                      style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
                    >
                      {pendingSuggestions.map((emp) => (
                        <li key={emp.id}>
                          <button
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setPendingSearch(`${emp.first_name} ${emp.last_name}`);
                              setPendingSearchFocused(false);
                            }}
                            className="w-full flex items-center gap-3 px-3 py-2 text-left text-sm hover:bg-gray-50 transition-colors"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            <span
                              className="w-7 h-7 rounded-full flex items-center justify-center font-bold text-xs flex-shrink-0"
                              style={{ backgroundColor: '#FEF3C7', color: '#92400E' }}
                            >
                              {emp.first_name?.[0]}{emp.last_name?.[0]}
                            </span>
                            <span className="flex-1 truncate">
                              {emp.first_name} {emp.last_name}
                              {emp.role && (
                                <span className="text-xs ml-2" style={{ color: 'var(--text-muted)' }}>
                                  · {ROLES.find(r => r.value === emp.role)?.label ?? emp.role}
                                </span>
                              )}
                            </span>
                            {emp.employee_id && (
                              <span className="text-xs font-mono" style={{ color: 'var(--text-muted)' }}>{emp.employee_id}</span>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                {pendingSearch && filteredPendingEmployees.length !== pendingEmployees.length && (
                  <p className="text-xs mt-2" style={{ color: 'var(--text-muted)' }}>
                    {filteredPendingEmployees.length} résultat{filteredPendingEmployees.length > 1 ? 's' : ''} sur {pendingEmployees.length}
                  </p>
                )}
              </div>
              <table className="w-full">
                <thead style={{ backgroundColor: 'var(--neutral-100)' }}>
                  <tr>
                    <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Employé</th>
                    <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Société</th>
                    <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Poste</th>
                    <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Email RH</th>
                    <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>En attente depuis</th>
                    <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {pendingPagination.pageItems.map((emp) => {
                    const roleInfo = ROLES.find(r => r.value === emp.role);
                    const waitTime = formatDistanceToNow(new Date(emp.created_by_hr_at), { addSuffix: false, locale: fr });
                    return (
                      <tr key={emp.id} className="border-t hover:bg-gray-50 transition-colors" style={{ borderColor: 'var(--border)' }}>
                        <td className="p-4">
                          <div className="flex items-center gap-3">
                            <div
                              className="w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm flex-shrink-0"
                              style={{ backgroundColor: '#d4edda', color: '#0B7439' }}
                            >
                              {emp.first_name[0]}{emp.last_name[0]}
                            </div>
                            <div>
                              <div className="font-medium text-sm" style={{ color: 'var(--text-primary)' }}>
                                {emp.first_name} {emp.last_name}
                              </div>
                              {emp.employee_id && (
                                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  {emp.employee_id}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="p-4">
                          <span className="text-sm" style={{ color: 'var(--text-primary)' }}>
                            {emp.company_name ?? 'Holding'}
                          </span>
                        </td>
                        <td className="p-4">
                          {roleInfo && (
                            <span className="px-2 py-1 rounded-full text-xs font-medium" style={{ backgroundColor: `${roleInfo.color}18`, color: roleInfo.color }}>
                              {roleInfo.label}
                            </span>
                          )}
                        </td>
                        <td className="p-4">
                          <span className="text-sm" style={{ color: emp.professional_email ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                            {emp.professional_email ?? emp.personal_email ?? '—'}
                          </span>
                        </td>
                        <td className="p-4">
                          <span className="text-sm font-medium" style={{ color: '#D97706' }}>
                            {waitTime}
                          </span>
                        </td>
                        <td className="p-4">
                          <button
                            onClick={() => setCreateAccountTarget(emp)}
                            className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium text-white transition-colors hover:opacity-90"
                            style={{ backgroundColor: '#0B7439' }}
                          >
                            <Plus className="w-4 h-4" />
                            Créer le compte
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="border-t px-4 py-2">
                <Pagination
                  page={pendingPagination.page}
                  pageCount={pendingPagination.pageCount}
                  pageSize={pendingPagination.pageSize}
                  total={pendingPagination.total}
                  onPageChange={pendingPagination.setPage}
                  onPageSizeChange={pendingPagination.setPageSize}
                  itemLabel="employés"
                />
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB: Actifs / Inactifs */}
      {(activeTab === 'active' || activeTab === 'inactive') && (
        <div className="rounded-xl p-6" style={{ backgroundColor: 'var(--surface)' }}>
          <div className="flex gap-3 mb-4 flex-wrap">
            <div className="flex-1 min-w-48 relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4" style={{ color: 'var(--text-muted)' }} />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Rechercher un utilisateur..."
                className="w-full pl-10 pr-4 py-2 rounded-lg border text-sm"
                style={{ borderColor: 'var(--border)' }}
              />
            </div>
            <select
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value)}
              className="px-4 py-2 rounded-lg border text-sm"
              style={{ borderColor: 'var(--border)' }}
            >
              <option value="all">Tous les rôles</option>
              {ROLES.filter(r => r.value !== 'client').map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </div>

          <DataTable
            data={filteredUsers}
            columns={columns}
            searchable={false}
            pageSizeKey="sbta_admin_users_page_size"
            resetKey={`${activeTab}|${roleFilter}|${searchTerm}`}
            itemLabel="utilisateurs"
          />
        </div>
      )}

      {/* TAB: Suppressions demandées */}
      {activeTab === 'pending_deletion' && (
        <div className="rounded-xl border overflow-hidden" style={{ backgroundColor: 'var(--surface)' }}>
          {pendingDeletionUsers.length === 0 ? (
            <div className="p-12 text-center">
              <CheckCircle className="w-16 h-16 mx-auto mb-3" style={{ color: 'var(--success)' }} />
              <p className="font-semibold text-lg" style={{ color: 'var(--text-primary)' }}>Aucune demande de suppression</p>
              <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
                Les demandes de suppression définitive envoyées par le RH apparaîtront ici.
              </p>
            </div>
          ) : (
            <>
              <div className="px-6 py-4 border-b flex items-center gap-3" style={{ borderColor: 'var(--border)', backgroundColor: '#FEF2F2' }}>
                <AlertTriangle className="w-5 h-5" style={{ color: '#AF3029' }} />
                <div>
                  <p className="font-semibold text-sm" style={{ color: '#AF3029' }}>
                    {pendingDeletionUsers.length} demande{pendingDeletionUsers.length > 1 ? 's' : ''} de suppression définitive
                  </p>
                  <p className="text-xs" style={{ color: '#991B1B' }}>
                    Ces employés ont été désactivés par le RH qui a demandé leur suppression. Vous pouvez procéder à la suppression ou réactiver l'employé.
                  </p>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead style={{ backgroundColor: 'var(--neutral-100)' }}>
                    <tr>
                      <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Employé</th>
                      <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Société</th>
                      <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Rôle</th>
                      <th className="text-left p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Statut</th>
                      <th className="text-center p-4 text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pendingDeletionUsers.map((u) => {
                      const roleInfo = ROLES.find(r => r.value === u.role);
                      const displayName = u.full_name || `${u.first_name} ${u.last_name}`;
                      const orgName = u.organizations?.name || u.companies?.name || 'SBTA Holding';
                      return (
                        <tr key={u.id} className="border-t hover:bg-gray-50 transition-colors" style={{ borderColor: 'var(--border)' }}>
                          <td className="p-4">
                            <div className="flex items-center gap-3">
                              <div className="w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm flex-shrink-0" style={{ backgroundColor: '#FEE2E2', color: '#AF3029' }}>
                                {(u.first_name?.[0] ?? '').toUpperCase()}{(u.last_name?.[0] ?? '').toUpperCase()}
                              </div>
                              <div>
                                <div className="font-medium text-sm" style={{ color: 'var(--text-primary)' }}>{displayName}</div>
                                {u.email && <div className="text-xs" style={{ color: 'var(--text-muted)' }}>{u.email}</div>}
                                {u.employee_id && <div className="text-xs font-mono" style={{ color: 'var(--text-muted)' }}>{u.employee_id}</div>}
                              </div>
                            </div>
                          </td>
                          <td className="p-4 text-sm" style={{ color: 'var(--text-primary)' }}>{orgName}</td>
                          <td className="p-4">
                            {roleInfo && (
                              <span className="px-2 py-1 rounded-full text-xs font-medium" style={{ backgroundColor: `${roleInfo.color}18`, color: roleInfo.color }}>{roleInfo.label}</span>
                            )}
                          </td>
                          <td className="p-4"><StatusBadge status="pending_deletion" /></td>
                          <td className="p-4">
                            <div className="flex gap-2 justify-center">
                              <button
                                onClick={() => handleReactivateFromDeletion(u)}
                                disabled={reactivatingDeletion === u.id}
                                className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
                                style={{ color: '#0B7439', border: '1px solid #D4EDDA' }}
                                title="Réactiver l'employé"
                              >
                                {reactivatingDeletion === u.id
                                  ? <div className="w-4 h-4 border-2 border-[#0B7439] border-t-transparent rounded-full animate-spin" />
                                  : <RotateCcw className="w-4 h-4" />}
                                Réactiver
                              </button>
                              <button
                                onClick={() => { setDeleteTarget(u); setDeleteConfirmText('') }}
                                className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-semibold text-white transition-colors"
                                style={{ backgroundColor: '#AF3029' }}
                                title="Supprimer définitivement"
                              >
                                <Trash2 className="w-4 h-4" />
                                Supprimer définitivement
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {/* Modale création de compte via RH pipeline */}
      {createAccountTarget && (
        <CreateAccountModal
          employee={createAccountTarget}
          onClose={() => setCreateAccountTarget(null)}
          onSuccess={() => {
            setCreateAccountTarget(null);
            loadPending();
            loadUsers();
          }}
        />
      )}

      {/* Modale création/édition utilisateur direct */}
      {showModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 overflow-y-auto p-4">
          <div className="rounded-xl p-6 max-w-2xl w-full my-4" style={{ backgroundColor: 'var(--surface)' }}>
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-xl font-bold" style={{ color: 'var(--text-primary)' }}>
                {editingUser ? 'Modifier l\'utilisateur' : 'Nouvel utilisateur'}
              </h2>
              <button onClick={() => { setShowModal(false); setEditingUser(null); setFormData(emptyForm()); setComptableAssignedCompanies([]); }} style={{ color: 'var(--text-muted)' }}>
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Prénom *</label>
                  <input type="text" value={formData.first_name} onChange={(e) => setFormData({ ...formData, first_name: e.target.value })} required className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }} />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Nom *</label>
                  <input type="text" value={formData.last_name} onChange={(e) => setFormData({ ...formData, last_name: e.target.value })} required className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Email *</label>
                  <input type="email" value={formData.email} onChange={(e) => setFormData({ ...formData, email: e.target.value })} required className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }} />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Téléphone</label>
                  <input type="tel" value={formData.phone} onChange={(e) => setFormData({ ...formData, phone: e.target.value })} className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Rôle *</label>
                  <select value={formData.role} onChange={(e) => setFormData({ ...formData, role: e.target.value as UserRole })} required className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }}>
                    {['Direction', 'Opérationnel', 'Courrier'].map(group => (
                      <optgroup key={group} label={group}>
                        {ROLES.filter(r => r.group === group).map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                      </optgroup>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Matricule</label>
                  <input type="text" value={formData.employee_id} onChange={(e) => setFormData({ ...formData, employee_id: e.target.value })} className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }} placeholder="EMP-001" />
                </div>
              </div>
              {formData.role === 'gerant_principal' && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: '#f0faf4', border: '1px solid #0B7439' }}>
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formData.assistance_gp}
                      onChange={(e) => setFormData({ ...formData, assistance_gp: e.target.checked })}
                      className="w-4 h-4 mt-0.5 rounded"
                      style={{ accentColor: '#0B7439' }}
                    />
                    <span className="text-sm" style={{ color: '#0B7439' }}>
                      <span className="font-medium">Assistance Gérant Principal</span>
                      <span className="block text-xs mt-1" style={{ color: '#4A6B55' }}>
                        Accès limité à la Gestion des réparations et à la Gestion du stock. Ce profil ne peut pas effectuer de correction de sortie de stock.
                      </span>
                    </span>
                  </label>
                </div>
              )}
              {formData.role === 'bagagiste' && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: '#f0faf4', border: '1px solid #0B7439' }}>
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formData.tpe_pos_enabled}
                      onChange={(e) => setFormData({ ...formData, tpe_pos_enabled: e.target.checked })}
                      className="w-4 h-4 mt-0.5 rounded"
                      style={{ accentColor: '#0B7439' }}
                    />
                    <span className="text-sm" style={{ color: '#0B7439' }}>
                      <span className="font-medium">Autorisation TPE-POS</span>
                      <span className="block text-xs mt-1" style={{ color: '#4A6B55' }}>
                        Autorise ce bagagiste à accéder au terminal TPE-POS. Si non coché, l'accès au TPE-POS sera refusé à la connexion.
                      </span>
                    </span>
                  </label>
                  {formData.tpe_pos_enabled && (
                    <div className="mt-3">
                      <label className="block text-xs font-bold mb-1" style={{ color: '#0B7439' }}>Mode de fonctionnement <span style={{ color: '#AF3029' }}>*</span></label>
                      <select
                        value={formData.tpe_mode}
                        onChange={(e) => setFormData({ ...formData, tpe_mode: e.target.value as 'sans_guichet' | 'avec_guichet' })}
                        className="w-full px-3 py-2 rounded-lg border bg-white"
                        style={{ borderColor: '#0B7439' }}
                      >
                        <option value="sans_guichet">TPE sans guichet</option>
                        <option value="avec_guichet">TPE avec guichet</option>
                      </select>
                      <p className="text-xs mt-1.5" style={{ color: '#4A6B55' }}>
                        {formData.tpe_mode === 'sans_guichet'
                          ? 'Le bagagiste encaisse le paiement directement et imprime le ticket définitif.'
                          : 'Le bagagiste enregistre le bagage en attente de paiement. Le guichetier confirme le paiement et imprime le ticket définitif.'}
                      </p>
                      {formData.tpe_mode === 'avec_guichet' && (
                        <div className="mt-3">
                          <label className="block text-xs font-bold mb-1" style={{ color: '#0B7439' }}>Guichet POS de rattachement <span style={{ color: '#AF3029' }}>*</span></label>
                          <select
                            value={formData.tpe_counter_id}
                            onChange={(e) => setFormData({ ...formData, tpe_counter_id: e.target.value })}
                            className="w-full px-3 py-2 rounded-lg border bg-white"
                            style={{ borderColor: '#0B7439' }}
                            required={formData.tpe_pos_enabled && formData.tpe_mode === 'avec_guichet'}
                          >
                            <option value="">— Sélectionner le guichet POS —</option>
                            {counters.filter(counter => !formData.station_id || counter.station_id === formData.station_id).map(counter => (
                              <option key={counter.id} value={counter.id}>Guichet {counter.counter_number}</option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {editingUser && (
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Statut</label>
                  <select value={formData.status} onChange={(e) => setFormData({ ...formData, status: e.target.value })} className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }}>
                    <option value="active">Actif</option>
                    <option value="inactive">Inactif</option>
                    <option value="suspended">Suspendu</option>
                    <option value="repos_obligatoire">En repos obligatoire</option>
                  </select>
                </div>
              )}
              {OPERATIONAL_ROLES.includes(formData.role) && formData.role !== 'gestionnaire' && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: 'var(--info-light)' }}>
                  <div className="flex gap-2 mb-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0" style={{ color: 'var(--info)' }} />
                    <label className="text-sm font-medium" style={{ color: 'var(--info)' }}>
                      Société d'appartenance <span style={{ color: 'var(--danger)' }}>*</span>
                    </label>
                  </div>
                  <select value={formData.company_id} onChange={(e) => setFormData({ ...formData, company_id: e.target.value })} required className="w-full px-3 py-2 rounded-lg border bg-white" style={{ borderColor: 'var(--border)' }}>
                    <option value="">— Sélectionner une société —</option>
                    {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
              )}
              {(formData.role === 'comptable' || formData.role === 'gestionnaire') && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: '#FEF3C7', border: '1px solid #FCD34D' }}>
                  <div className="flex gap-2 mb-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0" style={{ color: '#D97706' }} />
                    <label className="text-sm font-medium" style={{ color: '#92400E' }}>
                      Société(s) d'affectation <span style={{ color: 'var(--danger)' }}>*</span>
                    </label>
                  </div>
                  <p className="text-xs mb-3" style={{ color: '#92400E' }}>
                    {formData.role === 'gestionnaire'
                      ? 'Sélectionnez une ou plusieurs sociétés. Le gestionnaire travaille sur une société à la fois et passe de l\'une à l\'autre avec le sélecteur « Société » en haut de ses écrans.'
                      : 'Sélectionnez une ou plusieurs sociétés. Le comptable ne pourra accéder qu\'aux données de ces sociétés.'}
                  </p>
                  <div className="space-y-1.5 max-h-48 overflow-y-auto">
                    {companies.map(c => (
                      <label key={c.id} className="flex items-center gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-white transition-colors">
                        <input
                          type="checkbox"
                          checked={comptableAssignedCompanies.includes(c.id)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setComptableAssignedCompanies([...comptableAssignedCompanies, c.id]);
                            } else {
                              setComptableAssignedCompanies(comptableAssignedCompanies.filter(id => id !== c.id));
                            }
                          }}
                          className="w-4 h-4 rounded"
                          style={{ accentColor: '#D97706' }}
                        />
                        <span className="text-sm" style={{ color: 'var(--text-primary)' }}>{c.name}</span>
                      </label>
                    ))}
                  </div>
                  {comptableAssignedCompanies.length > 0 && (
                    <p className="text-xs mt-2" style={{ color: '#92400E' }}>
                      {comptableAssignedCompanies.length} société(s) sélectionnée(s)
                    </p>
                  )}
                </div>
              )}
              {formData.role === 'gestionnaire' && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: '#f0faf4', border: '1px solid #0B7439' }}>
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={voyageAllCompanies === true}
                      disabled={voyageAllCompanies === null}
                      onChange={(e) => setVoyageAllCompanies(e.target.checked)}
                      className="w-4 h-4 mt-0.5 rounded"
                      style={{ accentColor: '#0B7439' }}
                    />
                    <span className="text-sm" style={{ color: '#0B7439' }}>
                      <span className="font-medium">Toutes les sociétés dans « Rapports détaillés voyage »</span>
                      <span className="block text-xs mt-1" style={{ color: '#4A6B55' }}>
                        {voyageAllCompanies === null
                          ? 'Autorisation non lue : elle ne sera pas modifiée. Fermez puis rouvrez la fiche.'
                          : 'Le gestionnaire voit les montants de toutes les sociétés, comme le DAF, uniquement dans ce rapport. Ses autres écrans restent limités à ses sociétés.'}
                      </span>
                    </span>
                  </label>
                </div>
              )}
              {CAN_HAVE_STATION.includes(formData.role) && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: '#f0faf4', border: '1px solid #0B7439' }}>
                  <div className="flex gap-2 mb-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0" style={{ color: '#0B7439' }} />
                    <label className="text-sm font-medium" style={{ color: '#0B7439' }}>
                      Gare d'affectation{REQUIRES_STATION.includes(formData.role) ? ' *' : ''}
                    </label>
                  </div>
                  <select value={formData.station_id} onChange={(e) => { if (formData.role === 'agent_colis' && e.target.value !== formData.station_id && courierOverrides) setCourierOverrides({}); setFormData({ ...formData, station_id: e.target.value }); }} required={REQUIRES_STATION.includes(formData.role)} className="w-full px-3 py-2 rounded-lg border bg-white" style={{ borderColor: '#0B7439' }}>
                    <option value="">{REQUIRES_STATION.includes(formData.role) ? '— Sélectionner une gare —' : '— Aucune (non affecté) —'}</option>
                    {stations.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
              )}
              {formData.role === 'guichetier' && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: '#f0faf4', border: '1px solid #0B7439' }}>
                  <div className="flex gap-2 mb-1">
                    <MapPin className="w-5 h-5 flex-shrink-0" style={{ color: '#0B7439' }} />
                    <label className="text-sm font-medium" style={{ color: '#0B7439' }}>
                      Itinéraires
                    </label>
                  </div>
                  <p className="text-xs mb-2" style={{ color: '#0B7439' }}>
                    Sera automatiquement affecté au guichet dans Chef de Gare → Guichets → Gérer les lignes assignées.
                  </p>
                  {formData.assigned_route_ids.length > 0 && (
                    <div className="flex flex-wrap gap-2 mb-2">
                      {formData.assigned_route_ids.map(rid => {
                        const r = routes.find(x => x.id === rid);
                        if (!r) return null;
                        return (
                          <span key={rid} className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-sm font-medium" style={{ backgroundColor: '#F0FAF4', border: '1px solid #0B7439', color: '#0B7439' }}>
                            <MapPin className="w-3.5 h-3.5 flex-shrink-0" />
                            {r.name}
                            <button
                              type="button"
                              onClick={() => setFormData(prev => ({ ...prev, assigned_route_ids: prev.assigned_route_ids.filter(x => x !== rid) }))}
                              className="ml-0.5 p-0.5 rounded hover:bg-[#DCEEE3] transition-colors"
                              title="Retirer cet itinéraire"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                  <div className="relative">
                    <Search className="absolute left-3 top-3 w-4 h-4 text-[#9CA3AF] pointer-events-none" />
                    <input
                      value={routeSearch}
                      onChange={e => { setRouteSearch(e.target.value); setRouteOpen(true); }}
                      onFocus={() => setRouteOpen(true)}
                      onBlur={() => setTimeout(() => setRouteOpen(false), 150)}
                      className="w-full border rounded-xl px-3 py-2.5 pl-9 text-sm focus:outline-none focus:ring-2"
                      style={{ borderColor: '#E2EAE5' }}
                      placeholder={formData.assigned_route_ids.length > 0 ? "Ajouter un autre itinéraire…" : "Rechercher un itinéraire…"}
                    />
                    {routeOpen && (
                      <div className="absolute z-20 mt-1 w-full max-h-60 overflow-auto bg-white border rounded-xl shadow-lg" style={{ borderColor: '#E2EAE5' }}>
                        {(() => {
                          const q = routeSearch.trim().toLowerCase();
                          const available = routes.filter(r =>
                            !formData.assigned_route_ids.includes(r.id) &&
                            (q ? r.name.toLowerCase().includes(q) : true)
                          );
                          if (available.length === 0) {
                            return (
                              <div className="px-3 py-2.5 text-sm" style={{ color: '#8AA898' }}>
                                {routes.length === 0 ? 'Aucun itinéraire disponible' : q ? `Aucun itinéraire ne correspond à « ${routeSearch} »` : 'Tous les itinéraires sont déjà sélectionnés'}
                              </div>
                            );
                          }
                          return available.map(r => (
                            <button
                              key={r.id}
                              type="button"
                              onMouseDown={e => e.preventDefault()}
                              onClick={() => { setFormData(prev => ({ ...prev, assigned_route_ids: [...prev.assigned_route_ids, r.id] })); setRouteSearch(''); setRouteOpen(false); }}
                              className="w-full text-left px-3 py-2.5 text-sm hover:bg-[#F0FAF4] transition-colors"
                              style={{ color: '#374151' }}
                            >
                              <span className="font-medium" style={{ color: '#1A2E22' }}>{r.name}</span>
                              <span className="ml-2" style={{ color: '#8AA898' }}>({r.base_price.toLocaleString('fr-CI')} F)</span>
                            </button>
                          ));
                        })()}
                      </div>
                    )}
                  </div>
                </div>
              )}
              {formData.role === 'agent_colis' && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: '#f0faf4', border: '1px solid #0B7439' }}>
                  <div className="flex gap-2 mb-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0" style={{ color: '#0B7439' }} />
                    <label className="text-sm font-medium" style={{ color: '#0B7439' }}>
                      Direction du courrier
                    </label>
                  </div>
                  <p className="text-xs mb-3" style={{ color: '#0B7439' }}>
                    Sélectionnez le(s) type(s) de courrier que cet agent pourra gérer. Aucune sélection = accès aux deux.
                  </p>
                  <div className="flex gap-6">
                    {(['sortant', 'entrant'] as const).map(dir => (
                      <label key={dir} className="flex items-center gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={formData.colis_direction.includes(dir)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setFormData({ ...formData, colis_direction: [...formData.colis_direction, dir] });
                            } else {
                              setFormData({ ...formData, colis_direction: formData.colis_direction.filter(d => d !== dir) });
                            }
                          }}
                          className="w-4 h-4 rounded"
                          style={{ accentColor: '#0B7439' }}
                        />
                        <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                          {dir === 'sortant' ? 'SORTANT' : 'ENTRANT'}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {formData.role === 'agent_colis' && (
                courierOverrides ? (
                  <CourierDestinationsEditor
                    stationId={formData.station_id}
                    stations={stations}
                    overrides={courierOverrides}
                    onChange={setCourierOverrides}
                  />
                ) : (
                  <div className="p-4 rounded-lg text-sm" style={{ backgroundColor: '#FFF8EC', border: '1px solid #F5C77E', color: '#92400E' }}>
                    Les destinations du courrier de cet agent n'ont pas pu être lues : elles ne seront pas modifiées. Rouvrez la fiche pour les régler.
                  </div>
                )
              )}
              {formData.role === 'mecanicien' && (
                <div className="p-4 rounded-lg" style={{ backgroundColor: 'var(--surface-raised)' }}>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Type technicien</label>
                  <select value={formData.technician_type_id} onChange={(e) => setFormData({ ...formData, technician_type_id: e.target.value })} className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }}>
                    <option value="">— Sélectionner —</option>
                    {techTypes.map(t => <option key={t.id} value={t.id}>{t.nom}</option>)}
                  </select>
                </div>
              )}
              {formData.role === 'chauffeur' && (
                <div className="p-4 rounded-lg space-y-3" style={{ backgroundColor: 'var(--surface-raised)' }}>
                  <p className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>Informations permis de conduire</p>
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <label className="block text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Numéro de permis</label>
                      <input type="text" value={formData.license_number} onChange={(e) => setFormData({ ...formData, license_number: e.target.value })} className="w-full px-3 py-2 rounded-lg border text-sm" style={{ borderColor: 'var(--border)' }} />
                    </div>
                    <div>
                      <label className="block text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Catégorie</label>
                      <select value={formData.license_category} onChange={(e) => setFormData({ ...formData, license_category: e.target.value })} className="w-full px-3 py-2 rounded-lg border text-sm" style={{ borderColor: 'var(--border)' }}>
                        {LICENSE_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs mb-1" style={{ color: 'var(--text-muted)' }}>Date d'expiration</label>
                    <input type="date" value={formData.license_expiry} onChange={(e) => setFormData({ ...formData, license_expiry: e.target.value })} className="w-full px-3 py-2 rounded-lg border text-sm" style={{ borderColor: 'var(--border)' }} />
                  </div>
                </div>
              )}
              {!editingUser && (
                <div className="space-y-3">
                  <div className="flex items-center gap-3 p-3 rounded-lg" style={{ backgroundColor: 'var(--surface-raised)' }}>
                    <input type="checkbox" id="send_invitation" checked={formData.send_invitation} onChange={(e) => setFormData({ ...formData, send_invitation: e.target.checked })} className="rounded" style={{ accentColor: 'var(--primary)' }} />
                    <label htmlFor="send_invitation" className="text-sm cursor-pointer" style={{ color: 'var(--text-secondary)' }}>
                      Envoyer une invitation par email
                    </label>
                  </div>
                  {!formData.send_invitation && (
                    <div>
                      <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-secondary)' }}>Mot de passe *</label>
                      <input type="password" value={formData.password} onChange={(e) => setFormData({ ...formData, password: e.target.value })} required={!formData.send_invitation} minLength={8} className="w-full px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }} placeholder="Minimum 8 caractères" />
                    </div>
                  )}
                </div>
              )}
              <div className="flex gap-3 pt-2">
                <button type="button" onClick={() => { setShowModal(false); setEditingUser(null); setFormData(emptyForm()); setComptableAssignedCompanies([]); }} className="flex-1 px-4 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }}>Annuler</button>
                <button type="submit" className="flex-1 px-4 py-2 rounded-lg font-medium" style={{ backgroundColor: 'var(--primary)', color: 'var(--text-on-primary)' }}>
                  {editingUser ? 'Mettre à jour' : (formData.send_invitation ? "Envoyer l'invitation" : 'Créer')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Profil utilisateur */}
      {selectedUser && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="rounded-xl max-w-lg w-full max-h-[90vh] overflow-y-auto" style={{ backgroundColor: 'var(--surface)' }}>
            <div className="sticky top-0 border-b p-5 flex items-center justify-between" style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}>
              <div className="flex items-center gap-4">
                <div className="w-14 h-14 rounded-full flex items-center justify-center overflow-hidden" style={{ backgroundColor: 'var(--surface-raised)' }}>
                  {selectedUser.avatar_url ? <img src={selectedUser.avatar_url} alt="avatar" className="w-full h-full object-cover" /> : <UserIcon className="w-7 h-7" style={{ color: 'var(--text-muted)' }} />}
                </div>
                <div>
                  <h2 className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>{getUserDisplayName(selectedUser)}</h2>
                  <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>{getRoleInfo(selectedUser.role).label}</p>
                </div>
              </div>
              <button onClick={() => setSelectedUser(null)} style={{ color: 'var(--text-muted)' }}><X className="w-5 h-5" /></button>
            </div>
            <div className="p-5 space-y-0">
              {[
                { label: 'Email', value: selectedUser.email },
                { label: 'Téléphone', value: selectedUser.phone || '—' },
                { label: 'Matricule', value: selectedUser.employee_id || '—' },
                { label: 'Organisation', value: (selectedUser as any).organizations?.name || (selectedUser as any).companies?.name || 'SBTA Holding' },
                ...(selectedUser.role === 'mecanicien' && selectedUser.technician_type_nom ? [{ label: 'Type technicien', value: selectedUser.technician_type_nom }] : []),
              ].map(({ label, value }) => (
                <div key={label} className="flex justify-between py-3 border-b" style={{ borderColor: 'var(--border)' }}>
                  <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>{label}</span>
                  <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>{value}</span>
                </div>
              ))}
              <div className="flex justify-between pt-3">
                <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>Statut</span>
                <StatusBadge status={selectedUser.status || (selectedUser.is_active ? 'active' : 'inactive')} />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modale suppression définitive (admin uniquement) */}
      {deleteTarget && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="rounded-xl p-6 max-w-md w-full" style={{ backgroundColor: 'var(--surface)' }}>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-xl flex items-center justify-center flex-shrink-0" style={{ backgroundColor: '#FEE2E2' }}>
                <Trash2 className="w-6 h-6" style={{ color: '#AF3029' }} />
              </div>
              <div>
                <h2 className="text-lg font-bold" style={{ color: 'var(--text-primary)' }}>Suppression définitive</h2>
                <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Action irréversible</p>
              </div>
            </div>
            <div className="rounded-lg p-4 mb-4 text-sm" style={{ backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#AF3029' }}>
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                <div>
                  Vous allez <strong>supprimer définitivement</strong> l'employé{' '}
                  <strong>{getUserDisplayName(deleteTarget)}</strong>. Toutes ses données seront
                  perdues, y compris l'historique de paie et les informations contractuelles.
                  <div className="mt-2 font-semibold">Cette action ne peut pas être annulée.</div>
                </div>
              </div>
            </div>
            <div className="mb-4">
              <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-primary)' }}>
                Pour confirmer, tapez <strong>SUPPRIMER</strong>
              </label>
              <input
                value={deleteConfirmText}
                onChange={(e) => setDeleteConfirmText(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border"
                style={{ borderColor: 'var(--border)' }}
                placeholder="SUPPRIMER"
              />
            </div>
            <div className="flex gap-3">
              <button
                onClick={() => { setDeleteTarget(null); setDeleteConfirmText('') }}
                className="flex-1 px-4 py-2 rounded-lg border"
                style={{ borderColor: 'var(--border)' }}
              >
                Annuler
              </button>
              <button
                onClick={handlePermanentDelete}
                disabled={deleteConfirmText !== 'SUPPRIMER' || deleting}
                className="flex-1 px-4 py-2 rounded-lg font-semibold text-white transition-colors disabled:opacity-50"
                style={{ backgroundColor: '#AF3029' }}
              >
                {deleting ? 'Suppression...' : 'Supprimer définitivement'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Activation groupée des chauffeurs : corriger les emails et activer dans la même fenêtre */}
      {batch && (() => {
        const rows = classifyBatch(batch);
        const todo = rows.filter(r => r.state === 'todo');
        const ready = rows.filter(r => r.state === 'ready');
        const done = rows.filter(r => r.state === 'done');
        const shown = batchFilter === 'todo' ? todo : batchFilter === 'ready' ? ready : done;
        const close = () => { if (!batchActivating) setBatch(null); };
        const tabs: { key: BatchRowState; label: string; count: number; color: string }[] = [
          { key: 'todo', label: 'À corriger', count: todo.length, color: '#B45309' },
          { key: 'ready', label: 'Prêts', count: ready.length, color: '#0B7439' },
          { key: 'done', label: 'Activés', count: done.length, color: '#1D4ED8' },
        ];
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={close}>
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col" onClick={e => e.stopPropagation()}>
              <div className="flex items-center justify-between p-5 border-b">
                <div>
                  <h2 className="text-lg font-bold text-gray-900">Activer les chauffeurs en attente</h2>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Corrigez ou générez l&apos;email des chauffeurs « À corriger » : dès que l&apos;email est valide et libre,
                    ils passent dans « Prêts ». L&apos;email choisi est enregistré sur la fiche employé à l&apos;activation.
                  </p>
                </div>
                <button onClick={close} disabled={batchActivating} className="p-1 rounded-lg hover:bg-gray-100 disabled:opacity-40"><X className="w-5 h-5" /></button>
              </div>

              {batch.stopReason && (
                <div className="mx-5 mt-4 rounded-lg border p-3 text-sm" style={{ borderColor: '#FCA5A5', backgroundColor: '#FEF2F2', color: '#991B1B' }}>
                  <strong>Activation interrompue.</strong> {batch.stopReason} Les chauffeurs non envoyés sont toujours dans « Prêts » :
                  cliquez à nouveau sur « Activer » quand la connexion est rétablie.
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-4">
                <div className="flex gap-1">
                  {tabs.map(t => (
                    <button
                      key={t.key}
                      onClick={() => setBatchFilter(t.key)}
                      className="px-3 py-1.5 rounded-lg text-sm font-semibold border"
                      style={batchFilter === t.key
                        ? { backgroundColor: t.color, borderColor: t.color, color: '#fff' }
                        : { borderColor: '#E5E7EB', color: t.color }}
                    >
                      {t.label} ({t.count})
                    </button>
                  ))}
                </div>
                {batchFilter === 'todo' && todo.length > 0 && (
                  <button
                    onClick={generateEmailsForTodo}
                    disabled={batchActivating}
                    className="px-3 py-1.5 rounded-lg text-sm font-semibold border disabled:opacity-50"
                    style={{ borderColor: '#0B7439', color: '#0B7439' }}
                    title={`Donne à chacun un email prenom.nom@${BATCH_EMAIL_DOMAIN} libre`}
                  >
                    Générer un email pour les {todo.length}
                  </button>
                )}
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-3">
                {shown.length === 0 ? (
                  <p className="py-8 text-center text-sm text-gray-500">
                    {batchFilter === 'todo' ? 'Aucun chauffeur à corriger.' : batchFilter === 'ready' ? 'Aucun chauffeur prêt.' : 'Aucun chauffeur activé pour le moment.'}
                  </p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs text-gray-500 border-b">
                        <th className="py-2 pr-2">Chauffeur</th>
                        <th className="py-2 pr-2">Email de connexion</th>
                        <th className="py-2">État</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map(r => {
                        const original = originalEmailOf(r.emp);
                        const edited = batch.edits[r.emp.id] !== undefined && batch.edits[r.emp.id].trim() !== original;
                        return (
                          <tr key={r.emp.id} className="border-b last:border-0 align-top">
                            <td className="py-2 pr-2">
                              <div className="font-medium text-gray-900">{`${r.emp.first_name ?? ''} ${r.emp.last_name ?? ''}`.trim() || '—'}</div>
                              <div className="text-xs text-gray-500">{r.emp.employee_id ?? ''}{r.emp.company_name ? ` · ${r.emp.company_name}` : ''}</div>
                            </td>
                            <td className="py-2 pr-2">
                              {r.state === 'done' ? (
                                <span className="text-gray-700">{r.email}</span>
                              ) : (
                                <div className="flex gap-1">
                                  <input
                                    type="email"
                                    value={batch.edits[r.emp.id] ?? original}
                                    onChange={ev => setBatchEmail(r.emp.id, ev.target.value)}
                                    disabled={batchActivating}
                                    placeholder="email@exemple.ci"
                                    className="w-full min-w-0 rounded-lg border px-2 py-1 text-sm focus:ring-2 focus:ring-[#0B7439] focus:border-transparent"
                                    style={{ borderColor: r.state === 'todo' ? '#F59E0B' : '#D1D5DB' }}
                                  />
                                  <button
                                    onClick={() => setBatchEmail(r.emp.id, suggestBatchEmail(batch, r.emp))}
                                    disabled={batchActivating}
                                    className="flex-shrink-0 px-2 py-1 rounded-lg border text-xs font-semibold disabled:opacity-50"
                                    style={{ borderColor: '#D1D5DB', color: '#374151' }}
                                    title={`Proposer un email prenom.nom@${BATCH_EMAIL_DOMAIN} libre`}
                                  >
                                    Générer
                                  </button>
                                  {edited && (
                                    <button
                                      onClick={() => setBatch(prev => {
                                        if (!prev) return prev;
                                        const edits = { ...prev.edits };
                                        delete edits[r.emp.id];
                                        return { ...prev, edits };
                                      })}
                                      disabled={batchActivating}
                                      className="flex-shrink-0 px-2 py-1 rounded-lg border text-xs disabled:opacity-50"
                                      style={{ borderColor: '#D1D5DB', color: '#6B7280' }}
                                      title={original ? `Revenir à ${original}` : 'Revenir à « sans email »'}
                                    >
                                      Annuler
                                    </button>
                                  )}
                                </div>
                              )}
                              {edited && r.state !== 'done' && original && (
                                <div className="mt-0.5 text-xs text-gray-400">Fiche RH : {original}</div>
                              )}
                            </td>
                            <td className="py-2 text-xs font-semibold whitespace-nowrap" style={{ color: r.state === 'todo' ? '#B45309' : r.state === 'ready' ? '#0B7439' : '#1D4ED8' }}>
                              {r.state === 'todo' ? <span className="whitespace-normal">{r.problem}</span> : r.state === 'ready' ? 'Prêt' : 'Activé'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 p-4 border-t">
                <div className="flex-1 text-sm text-gray-600">
                  {batchProgress ? (
                    <span className="flex items-center gap-2 font-semibold">
                      <span className="w-4 h-4 border-2 border-[#0B7439] border-t-transparent rounded-full animate-spin" />
                      Activation en cours : {batchProgress.done} / {batchProgress.total}…
                    </span>
                  ) : (
                    <>{done.length} activé{done.length > 1 ? 's' : ''} · {ready.length} prêt{ready.length > 1 ? 's' : ''} · {todo.length} à corriger</>
                  )}
                </div>
                <button onClick={close} disabled={batchActivating} className="px-4 py-2 rounded-lg border border-gray-300 text-sm hover:bg-gray-50 disabled:opacity-50">
                  Fermer
                </button>
                <button
                  onClick={() => void runBatchActivation()}
                  disabled={batchActivating || ready.length === 0}
                  className="px-4 py-2 rounded-lg text-sm font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: '#0B7439' }}
                >
                  {batchActivating ? 'Activation en cours…' : `Activer ${ready.length} chauffeur${ready.length > 1 ? 's' : ''} prêt${ready.length > 1 ? 's' : ''}`}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
