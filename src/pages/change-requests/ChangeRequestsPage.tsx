import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { CheckCircle2, XCircle, Clock, AlertTriangle, Zap, FileText, ChevronDown, ChevronUp, RefreshCw, Filter, Shield, Wrench, Trash2, CreditCard as Edit3, User, Calendar, Database } from 'lucide-react';
import {
  fetchChangeRequests, fetchChangeRequestEvents,
  reviewChangeRequest, executeChangeRequest, cancelChangeRequest,
  type ChangeRequest, type ChangeRequestEvent, type ChangeRequestStatus,
  STATUS_LABELS, STATUS_COLORS, OPERATION_LABELS,
} from '../../services/changeRequest.service';
import { useAuthStore } from '../../store/authStore';
import toast from 'react-hot-toast';
import { supabase } from '../../services/supabase';
import { db } from '../../services/pos/db';
import { editFieldsFor, formChangesForServer, readableValue } from '../../services/changeRequestForms';
import ChangeRequestEditForm from '../../components/shared/ChangeRequestEditForm';

const POS_STORE_MAP: Record<string, 'tickets' | 'bagages' | 'depenses' | 'departs'> = {
  tickets: 'tickets',
  bagage_tickets: 'bagages',
  bagages: 'bagages',
  counter_charges: 'depenses',
  depenses: 'depenses',
  schedules: 'departs',
};

/** The request's copy of the operation (as the guichet device recorded it). */
function snapshotOf(req: ChangeRequest): Record<string, unknown> {
  return (req.operation_snapshot ?? {}) as Record<string, unknown>;
}

async function cleanupLocalPosData(operationTable: string, operationId: string): Promise<void> {
  const store = POS_STORE_MAP[operationTable];
  if (!store) return;
  try {
    await (db as unknown as Record<string, { delete: (id: string) => Promise<void> }>)[store].delete(operationId);
  } catch {
    // Local DB may not exist on admin's browser — that's fine, the Supabase row is already deleted
  }
}

interface ChangeRequestsPageProps {
  mode: 'approval' | 'execution' | 'my_requests' | 'audit';
}

export default function ChangeRequestsPage({ mode }: ChangeRequestsPageProps) {
  const { user } = useAuthStore();
  const [loaded, setLoaded] = useState<ChangeRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ChangeRequestStatus | 'all'>(
    mode === 'approval' ? 'all' :
    mode === 'execution' ? 'all' :
    'all'
  );
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [events, setEvents] = useState<Record<string, ChangeRequestEvent[]>>({});
  const [reviewModal, setReviewModal] = useState<{ request: ChangeRequest; decision: 'autoriser_modification' | 'autoriser_suppression' | 'refuser' } | null>(null);
  const [executeModal, setExecuteModal] = useState<ChangeRequest | null>(null);
  const [cancelModal, setCancelModal] = useState<ChangeRequest | null>(null);
  const [reviewComment, setReviewComment] = useState('');
  const [executionNotes, setExecutionNotes] = useState('');
  const [editedValues, setEditedValues] = useState<Record<string, unknown>>({});
  const [submitting, setSubmitting] = useState(false);
  // Role of who decided / carried out each request (DG or admin), shown on the request
  const [roleOf, setRoleOf] = useState<Record<string, string>>({});
  // DG / admin screen in tabs (30/11/2026): « À traiter » (pending), « Traitées – 7 jours » (who
  // decided and carried out, DG or admin: once the admin had decided, the request left the DG's
  // screen and the DG did not see it had been handled, nor by whom), « Tout l'historique »
  type ApprovalTab = 'pending' | 'recent' | 'all';
  const [tab, setTab] = useState<ApprovalTab>('pending');
  const RECENT_DAYS = 7;

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true); else setRefreshing(true);

    const filters: { status?: ChangeRequestStatus | 'all'; requestedBy?: string } = {};
    if (statusFilter !== 'all') filters.status = statusFilter;
    if (mode === 'my_requests' && user?.id) filters.requestedBy = user.id;

    // The approval screen reads every request once; its tabs sort them on the device
    const data = await fetchChangeRequests(mode === 'approval' ? { status: 'all' } : filters);
    setLoaded(data);
    const ids = [...new Set(data.flatMap(r => [r.reviewed_by, r.executed_by]).filter((x): x is string => !!x))];
    if (ids.length > 0) {
      const { data: people } = await supabase.from('users').select('id, role').in('id', ids);
      setRoleOf(Object.fromEntries(((people ?? []) as { id: string; role: string }[]).map(p => [p.id, p.role])));
    }
    setLoading(false);
    setRefreshing(false);
  }, [mode === 'approval' ? 'all' : statusFilter, mode, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const pendingList = useMemo(() => loaded.filter(r => r.status === 'en_attente'), [loaded]);
  const recentList = useMemo(() => {
    const since = Date.now() - RECENT_DAYS * 86400_000;
    return loaded
      .filter(r => r.status !== 'en_attente' && r.reviewed_at && Date.parse(r.reviewed_at) >= since)
      .sort((a, b) => Date.parse(b.reviewed_at ?? '') - Date.parse(a.reviewed_at ?? ''));
  }, [loaded]);
  const requests = useMemo(() => {
    if (mode !== 'approval') return loaded;
    if (tab === 'pending') return pendingList;
    if (tab === 'recent') return recentList;
    return statusFilter === 'all' ? loaded : loaded.filter(r => r.status === statusFilter);
  }, [mode, tab, loaded, pendingList, recentList, statusFilter]);

  useEffect(() => { load(); }, [load]);

  const loadEvents = async (requestId: string) => {
    const evts = await fetchChangeRequestEvents(requestId);
    setEvents(prev => ({ ...prev, [requestId]: evts }));
  };

  const toggleExpand = (id: string) => {
    if (expandedId === id) {
      setExpandedId(null);
    } else {
      setExpandedId(id);
      if (!events[id]) loadEvents(id);
    }
  };

  const handleReview = async () => {
    if (!reviewModal) return;
    if (!reviewComment.trim()) {
      toast.error('Veuillez ajouter un commentaire de décision');
      return;
    }
    setSubmitting(true);
    const isEmergencyOverride = reviewModal.request.is_emergency && user?.role === 'chef_gare';
    const result = await reviewChangeRequest(
      reviewModal.request.id,
      reviewModal.decision,
      reviewComment.trim(),
      isEmergencyOverride
    );
    setSubmitting(false);
    if ('error' in result) {
      toast.error(result.error);
    } else {
      const actionLabel = reviewModal.decision === 'autoriser_modification' ? 'Modification autorisée'
        : reviewModal.decision === 'autoriser_suppression' ? 'Suppression autorisée'
        : 'Demande refusée';
      toast.success(actionLabel);
      setReviewModal(null);
      setReviewComment('');
      load(true);
    }
  };

  const openExecuteModal = (req: ChangeRequest) => {
    setExecuteModal(req);
    setExecutionNotes('');
    const snapshot = (req.operation_snapshot ?? {}) as Record<string, unknown>;
    setEditedValues(snapshot);
  };

  const handleExecuteConfirm = async () => {
    if (!executeModal) return;
    setSubmitting(true);
    try {
      const oldValues = executeModal.operation_snapshot;
      const isSuppression = executeModal.status === 'autorisee_suppression';
      // Only the changed fields, with the server's column names (see serverChangesOf)
      const newValues = isSuppression ? null : (pendingChanges && Object.keys(pendingChanges.changes).length > 0 ? pendingChanges.changes : null);
      if (!isSuppression && !newValues) {
        toast.error(pendingChanges && pendingChanges.ignored.length > 0
          ? `Aucun changement applicable : ${pendingChanges.ignored.join(', ')} ne peu${pendingChanges.ignored.length > 1 ? 'vent' : 't'} pas être modifié${pendingChanges.ignored.length > 1 ? 's' : ''} ici`
          : 'Modifiez au moins une valeur avant d\'exécuter');
        return;
      }
      const result = await executeChangeRequest(
        executeModal.id,
        executionNotes.trim() || 'Exécuté par l\'équipe technique',
        oldValues,
        newValues,
        isSuppression ? oldValues : null,
      );
      if ('error' in result) {
        toast.error(result.error);
      } else {
        if (isSuppression) {
          await cleanupLocalPosData(executeModal.operation_table, executeModal.operation_id);
        }
        toast.success('Action exécutée et enregistrée dans le journal d\'audit');
        setExecuteModal(null);
        setExecutionNotes('');
        setEditedValues({});
        await load(true);
      }
    } catch {
      toast.error('Impossible d\'exécuter cette demande pour le moment');
    } finally {
      setSubmitting(false);
    }
  };

  // Fields the guichetier entered for this operation: the only ones the admin may correct
  const editFields = useMemo(() => (
    executeModal ? editFieldsFor(executeModal.operation_table, (executeModal.operation_snapshot ?? {}) as Record<string, unknown>) : []
  ), [executeModal]);

  // What the modification will send: the form's changed fields, with the server's column names
  const pendingChanges = useMemo(() => {
    if (!executeModal || executeModal.status !== 'autorisee_modification') return null;
    return formChangesForServer(
      executeModal.operation_table,
      (executeModal.operation_snapshot ?? {}) as Record<string, unknown>,
      editedValues,
    );
  }, [executeModal, editedValues]);

  const snapshotEntries = useMemo(() => {
    if (!executeModal?.operation_snapshot) return [];
    return Object.entries(executeModal.operation_snapshot).filter(
      ([key]) => !['id', 'created_at', 'updated_at'].includes(key)
    );
  }, [executeModal]);

  const formatFieldValue = (val: unknown): string => {
    if (val === null || val === undefined) return '—';
    if (typeof val === 'object') return JSON.stringify(val, null, 2);
    if (typeof val === 'boolean') return val ? 'Oui' : 'Non';
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(val)) return new Date(val).toLocaleString('fr-FR');
    return String(val);
  };

  const handleCancel = async () => {
    if (!cancelModal) return;
    setSubmitting(true);
    const result = await cancelChangeRequest(cancelModal.id, 'Annulée par l\'utilisateur');
    setSubmitting(false);
    if ('error' in result) {
      toast.error(result.error);
    } else {
      toast.success('Demande annulée');
      setCancelModal(null);
      load(true);
    }
  };

  // « DG » or « l'admin »: who authorized the request, as recorded (the admin may decide too)
  const deciderOf = (req: ChangeRequest): 'DG' | 'admin' | null =>
    !req.reviewed_by ? null : roleOf[req.reviewed_by] === 'dg' ? 'DG' : roleOf[req.reviewed_by] ? 'admin' : null;
  const deciderText = (req: ChangeRequest) => {
    const d = deciderOf(req);
    return d === 'DG' ? 'le DG' : d === 'admin' ? "l'admin" : 'le DG ou l\'admin';
  };

  const canReview = (req: ChangeRequest) =>
    req.status === 'en_attente' && (user?.role === 'dg' || user?.role === 'admin' || (req.is_emergency && user?.role === 'chef_gare'));

  const canExecute = (req: ChangeRequest) =>
    (req.status === 'autorisee_modification' || req.status === 'autorisee_suppression') &&
    (user?.role === 'admin' || user?.role === 'dg');

  const canCancel = (req: ChangeRequest) =>
    req.status === 'en_attente' && (req.requested_by === user?.id || user?.role === 'admin' || user?.role === 'dg');

  const pageTitle =
    mode === 'approval' ? 'Autorisation des demandes' :
    mode === 'execution' ? 'Exécution technique des demandes' :
    mode === 'audit' ? 'Journal d\'audit des demandes' :
    'Mes demandes de modification/suppression';

  const pageIcon =
    mode === 'approval' ? <Shield className="w-5 h-5" /> :
    mode === 'execution' ? <Wrench className="w-5 h-5" /> :
    mode === 'audit' ? <FileText className="w-5 h-5" /> :
    <Clock className="w-5 h-5" />;

  const statusOptions: { value: ChangeRequestStatus | 'all'; label: string }[] = [
    { value: 'all', label: 'Toutes' },
    { value: 'en_attente', label: 'En attente' },
    { value: 'autorisee_modification', label: 'Modification autorisée' },
    { value: 'autorisee_suppression', label: 'Suppression autorisée' },
    { value: 'refusee', label: 'Refusées' },
    { value: 'executee', label: 'Exécutées' },
    { value: 'annulee', label: 'Annulées' },
  ];

  const labelClass = 'block text-sm font-medium mb-1.5';
  const inputClass = 'w-full px-3 py-2 rounded-lg border text-sm outline-none';
  const inputStyle = { borderColor: '#D1D5DB', background: '#F9FAFB', color: '#111827' };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <RefreshCw className="w-6 h-6 animate-spin" style={{ color: 'var(--text-muted)' }} />
      </div>
    );
  }

  return (
    <div className="p-6 max-w-6xl mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg flex items-center justify-center" style={{ background: 'var(--bg-tertiary)' }}>
            {pageIcon}
          </div>
          <div>
            <h1 className="text-xl font-bold" style={{ color: 'var(--text-primary)' }}>{pageTitle}</h1>
            <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
              {requests.length} demande{requests.length > 1 ? 's' : ''}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {(mode !== 'approval' || tab === 'all') && (
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as ChangeRequestStatus | 'all')}
              className="px-3 py-1.5 rounded-lg text-sm border outline-none"
              style={inputStyle}
            >
              {statusOptions.map(opt => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          )}
          <button
            onClick={() => load(true)}
            disabled={refreshing}
            className="p-2 rounded-lg border transition-colors hover:bg-black/5"
            style={{ borderColor: 'var(--border)' }}
          >
            <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} style={{ color: 'var(--text-secondary)' }} />
          </button>
        </div>
      </div>

      {/* Tabs of the approval screen */}
      {mode === 'approval' && (
        <div className="flex flex-wrap gap-1 mb-4 border-b" style={{ borderColor: 'var(--border)' }}>
          {([
            ['pending', 'À traiter', pendingList.length],
            ['recent', `Traitées – ${RECENT_DAYS} jours`, recentList.length],
            ['all', "Tout l'historique", null],
          ] as [ApprovalTab, string, number | null][]).map(([id, label, n]) => (
            <button key={id} type="button" onClick={() => setTab(id)}
              className="px-4 py-2 text-sm font-semibold -mb-px border-b-2 transition-colors flex items-center gap-2"
              style={{ borderColor: tab === id ? 'var(--primary)' : 'transparent', color: tab === id ? 'var(--primary)' : 'var(--text-secondary)' }}>
              {label}
              {n != null && (
                <span className="px-2 py-0.5 rounded-full text-xs font-bold"
                  style={{ background: id === 'pending' && n > 0 ? '#F59E0B' : 'var(--bg-tertiary)', color: id === 'pending' && n > 0 ? '#fff' : 'var(--text-secondary)' }}>
                  {n}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {mode === 'approval' && tab === 'recent' && (
        <p className="text-xs mb-3" style={{ color: 'var(--text-muted)' }}>
          Décisions des {RECENT_DAYS} derniers jours, par le DG ou un admin : qui a autorisé ou refusé, qui a exécuté, et quand.
        </p>
      )}

      {/* Empty state */}
      {requests.length === 0 && (
        <div className="text-center py-16">
          <Clock className="w-12 h-12 mx-auto mb-3" style={{ color: 'var(--text-muted)' }} />
          <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
            Aucune demande à afficher
          </p>
        </div>
      )}

      {/* Request cards */}
      <div className="space-y-3">
        {requests.map((req) => {
          const isExpanded = expandedId === req.id;
          const reqEvents = events[req.id] || [];
          const statusColor = STATUS_COLORS[req.status];
          return (
            <React.Fragment key={req.id}>
            <div
              className="rounded-xl border overflow-hidden transition-shadow hover:shadow-md"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-primary)' }}
            >
              {/* Card header */}
              <div className="flex items-start gap-3 px-5 py-4">
                <button
                  onClick={() => toggleExpand(req.id)}
                  className="mt-1 p-1 rounded transition-colors hover:bg-black/5"
                >
                  {isExpanded ? <ChevronUp className="w-4 h-4" style={{ color: 'var(--text-muted)' }} /> : <ChevronDown className="w-4 h-4" style={{ color: 'var(--text-muted)' }} />}
                </button>

                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap mb-1">
                    <span className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
                      {req.request_number}
                    </span>
                    <span
                      className="px-2 py-0.5 rounded-full text-xs font-medium text-white"
                      style={{ background: statusColor }}
                    >
                      {STATUS_LABELS[req.status]}
                    </span>
                    {req.is_emergency && (
                      <span className="px-2 py-0.5 rounded-full text-xs font-medium flex items-center gap-1" style={{ background: '#FEF3C7', color: '#92400E' }}>
                        <Zap className="w-3 h-3" /> Urgence
                      </span>
                    )}
                    <span className="px-2 py-0.5 rounded-full text-xs font-medium" style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>
                      {req.request_type === 'modification' ? 'Modification' : 'Suppression'}
                    </span>
                  </div>
                  <p className="text-sm" style={{ color: 'var(--text-primary)' }}>
                    {OPERATION_LABELS[req.operation_type] || req.operation_type} — {req.operation_reference}
                  </p>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                    Par {req.requester_name} ({req.requester_role})
                    {req.station_name ? ` • ${req.station_name}` : ''}
                    {' • '} {new Date(req.created_at).toLocaleString('fr-FR')}
                  </p>
                  {/* Who decided and who carried it out: the DG or an admin, with the date */}
                  {req.reviewed_at && (
                    <p className="text-xs mt-0.5 font-medium" style={{ color: req.status === 'refusee' ? '#B91C1C' : '#047857' }}>
                      {req.status === 'refusee' ? 'Refusée' : 'Autorisée'} par {req.reviewer_name ?? '—'}
                      {req.reviewed_by && roleOf[req.reviewed_by] ? ` (${roleOf[req.reviewed_by] === 'dg' ? 'DG' : roleOf[req.reviewed_by]})` : ''}
                      {' • '}{new Date(req.reviewed_at).toLocaleString('fr-FR')}
                      {req.executed_at && (
                        <span style={{ color: 'var(--text-secondary)' }}>
                          {' — exécutée par '}{req.executor_name ?? '—'}
                          {req.executed_by && roleOf[req.executed_by] ? ` (${roleOf[req.executed_by] === 'dg' ? 'DG' : roleOf[req.executed_by]})` : ''}
                          {' • '}{new Date(req.executed_at).toLocaleString('fr-FR')}
                        </span>
                      )}
                    </p>
                  )}
                </div>

                {/* Action buttons */}
                <div className="flex items-center gap-2 flex-shrink-0">
                  {canReview(req) && (
                    <>
                      {req.request_type === 'modification' && (
                        <button
                          onClick={() => { setReviewModal({ request: req, decision: 'autoriser_modification' }); setReviewComment(''); }}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white transition-opacity hover:opacity-90"
                          style={{ background: '#3B82F6' }}
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" /> Autoriser modification
                        </button>
                      )}
                      {req.request_type === 'suppression' && (
                        <button
                          onClick={() => { setReviewModal({ request: req, decision: 'autoriser_suppression' }); setReviewComment(''); }}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white transition-opacity hover:opacity-90"
                          style={{ background: '#EF4444' }}
                        >
                          <Trash2 className="w-3.5 h-3.5" /> Autoriser suppression
                        </button>
                      )}
                      <button
                        onClick={() => { setReviewModal({ request: req, decision: 'refuser' }); setReviewComment(''); }}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors hover:bg-black/5"
                        style={{ border: '1px solid var(--border)', color: 'var(--text-secondary)' }}
                      >
                        <XCircle className="w-3.5 h-3.5" /> Refuser
                      </button>
                    </>
                  )}
                  {canExecute(req) && (
                    <button
                      onClick={() => openExecuteModal(req)}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white transition-opacity hover:opacity-90"
                      style={{ background: req.status === 'autorisee_suppression' ? '#EF4444' : '#10B981' }}
                    >
                      <Wrench className="w-3.5 h-3.5" /> {req.status === 'autorisee_suppression' ? 'Exécuter la suppression' : 'Exécuter la modification'}
                    </button>
                  )}
                  {canCancel(req) && (
                    <button
                      onClick={() => setCancelModal(req)}
                      className="px-3 py-1.5 rounded-lg text-xs font-medium transition-colors hover:bg-black/5"
                      style={{ border: '1px solid var(--border)', color: 'var(--text-muted)' }}
                    >
                      Annuler
                    </button>
                  )}
                </div>
              </div>

              {/* Expanded section */}
              {isExpanded && (
                <div className="px-5 pb-5 border-t pt-4 space-y-4" style={{ borderColor: 'var(--border)' }}>
                  {/* Details grid */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Motif</p>
                      <p className="text-sm" style={{ color: 'var(--text-primary)' }}>{req.reason}</p>
                    </div>
                    <div>
                      <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Description de l'erreur</p>
                      <p className="text-sm" style={{ color: 'var(--text-primary)' }}>{req.error_description}</p>
                    </div>
                    {req.modification_details && (
                      <div>
                        <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Informations à modifier</p>
                        <p className="text-sm" style={{ color: 'var(--text-primary)' }}>{req.modification_details}</p>
                      </div>
                    )}
                    {req.additional_comment && (
                      <div>
                        <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Commentaire</p>
                        <p className="text-sm" style={{ color: 'var(--text-primary)' }}>{req.additional_comment}</p>
                      </div>
                    )}
                    {req.emergency_justification && (
                      <div className="md:col-span-2">
                        <p className="text-xs font-semibold mb-1" style={{ color: '#92400E' }}>Justification d'urgence</p>
                        <p className="text-sm" style={{ color: 'var(--text-primary)' }}>{req.emergency_justification}</p>
                      </div>
                    )}
                  </div>

                  {/* Review info */}
                  {req.reviewed_by && (
                    <div className="rounded-lg p-3" style={{ background: 'var(--bg-secondary)' }}>
                      <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Décision</p>
                      <p className="text-sm" style={{ color: 'var(--text-primary)' }}>
                        {req.reviewer_name} — {STATUS_LABELS[req.status]}
                        {' • '} {req.reviewed_at ? new Date(req.reviewed_at).toLocaleString('fr-FR') : ''}
                      </p>
                      {req.review_comment && (
                        <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>{req.review_comment}</p>
                      )}
                    </div>
                  )}

                  {/* Execution info */}
                  {req.executed_by && (
                    <div className="rounded-lg p-3" style={{ background: 'var(--bg-secondary)' }}>
                      <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Exécution technique</p>
                      <p className="text-sm" style={{ color: 'var(--text-primary)' }}>
                        {req.executor_name} — {req.executed_at ? new Date(req.executed_at).toLocaleString('fr-FR') : ''}
                      </p>
                      {req.execution_notes && (
                        <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>{req.execution_notes}</p>
                      )}
                    </div>
                  )}

                  {/* Snapshots */}
                  {req.old_values_snapshot && (
                    <div>
                      <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Anciennes valeurs</p>
                      <pre className="text-xs p-3 rounded-lg overflow-x-auto" style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>
                        {JSON.stringify(req.old_values_snapshot, null, 2)}
                      </pre>
                    </div>
                  )}
                  {req.new_values_applied && (
                    <div>
                      <p className="text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Nouvelles valeurs appliquées</p>
                      <pre className="text-xs p-3 rounded-lg overflow-x-auto" style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>
                        {JSON.stringify(req.new_values_applied, null, 2)}
                      </pre>
                    </div>
                  )}
                  {req.deleted_record_snapshot && (
                    <div>
                      <p className="text-xs font-semibold mb-1" style={{ color: '#EF4444' }}>Valeur supprimée (sauvegarde)</p>
                      <pre className="text-xs p-3 rounded-lg overflow-x-auto" style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>
                        {JSON.stringify(req.deleted_record_snapshot, null, 2)}
                      </pre>
                    </div>
                  )}

                  {/* Timeline */}
                  {reqEvents.length > 0 && (
                    <div>
                      <p className="text-xs font-semibold mb-2" style={{ color: 'var(--text-muted)' }}>Traçabilité complète</p>
                      <div className="space-y-2">
                        {reqEvents.map((evt, i) => (
                          <div key={evt.id} className="flex items-start gap-3">
                            <div className="flex flex-col items-center">
                              <div className="w-2 h-2 rounded-full" style={{
                                background: evt.event_type === 'created' ? '#3B82F6'
                                  : evt.event_type === 'executed' ? '#10B981'
                                  : evt.event_type === 'refused' ? '#6B7280'
                                  : evt.event_type === 'emergency_override' ? '#F59E0B'
                                  : 'var(--text-muted)'
                              }} />
                              {i < reqEvents.length - 1 && <div className="w-0.5 h-6" style={{ background: 'var(--border)' }} />}
                            </div>
                            <div className="flex-1 pb-1">
                              <p className="text-sm" style={{ color: 'var(--text-primary)' }}>
                                {evt.event_type === 'created' ? 'Demande créée'
                                  : evt.event_type === 'reviewed' ? 'Demande examinée'
                                  : evt.event_type === 'executed' ? 'Action exécutée'
                                  : evt.event_type === 'refused' ? 'Demande refusée'
                                  : evt.event_type === 'cancelled' ? 'Demande annulée'
                                  : evt.event_type === 'emergency_override' ? 'Procédure d\'urgence (Chef de Gare)'
                                  : evt.event_type}
                              </p>
                              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                {evt.performer_name} ({evt.performer_role}) • {new Date(evt.created_at).toLocaleString('fr-FR')}
                              </p>
                              {evt.comment && (
                                <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>{evt.comment}</p>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
            </React.Fragment>
          );
        })}
      </div>

      {/* Review modal */}
      {reviewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }}>
          <div className="w-full max-w-md rounded-2xl shadow-2xl" style={{ background: '#FFFFFF', border: '1px solid #E5E7EB' }}>
            <div className="px-6 py-4 border-b" style={{ borderColor: '#E5E7EB' }}>
              <h3 className="text-lg font-bold" style={{ color: '#111827' }}>
                {reviewModal.decision === 'autoriser_modification' ? 'Autoriser la modification'
                  : reviewModal.decision === 'autoriser_suppression' ? 'Autoriser la suppression'
                  : 'Refuser la demande'}
              </h3>
              <p className="text-xs mt-1" style={{ color: '#6B7280' }}>
                {reviewModal.request.request_number} — {reviewModal.request.operation_reference}
              </p>
            </div>
            <div className="px-6 py-4 space-y-4">
              {(reviewModal.decision === 'autoriser_suppression' || reviewModal.decision === 'autoriser_modification') && (
                <div className="rounded-lg px-3 py-2 text-xs" style={{ background: '#FEF3C7', border: '1px solid #FCD34D', color: '#92400E' }}>
                  {reviewModal.decision === 'autoriser_suppression'
                    ? 'La suppression sera exécutée par l\'équipe technique après votre autorisation.'
                    : 'La modification sera exécutée par l\'équipe technique après votre autorisation.'}
                </div>
              )}
              <div>
                <label className={labelClass} style={{ color: '#111827' }}>Commentaire de décision</label>
                <textarea
                  value={reviewComment}
                  onChange={(e) => setReviewComment(e.target.value)}
                  placeholder="Expliquez votre décision..."
                  rows={3}
                  className={inputClass}
                  style={inputStyle}
                />
              </div>
            </div>
            <div className="flex items-center justify-end gap-3 px-6 py-4 border-t" style={{ borderColor: '#E5E7EB' }}>
              <button
                onClick={() => { setReviewModal(null); setReviewComment(''); }}
                className="px-4 py-2 rounded-lg text-sm font-medium transition-colors hover:bg-black/5"
                style={{ color: '#4B5563' }}
              >
                Fermer
              </button>
              <button
                onClick={handleReview}
                disabled={submitting}
                className="px-5 py-2 rounded-lg text-sm font-semibold text-white transition-opacity disabled:opacity-50"
                style={{ background: reviewModal.decision === 'refuser' ? '#6B7280' : reviewModal.decision === 'autoriser_suppression' ? '#EF4444' : '#3B82F6' }}
              >
                {submitting ? 'Traitement...' : 'Confirmer'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Execute modal */}
      {executeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }}>
          <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl shadow-2xl" style={{ background: '#FFFFFF', border: '1px solid #E5E7EB' }}>
            {/* Header */}
            <div className="sticky top-0 px-6 py-4 border-b z-10" style={{ borderColor: '#E5E7EB', background: '#FFFFFF' }}>
              <div className="flex items-center gap-2">
                <Wrench className="w-5 h-5" style={{ color: executeModal.status === 'autorisee_suppression' ? '#EF4444' : '#10B981' }} />
                <h3 className="text-lg font-bold" style={{ color: '#111827' }}>
                  {executeModal.status === 'autorisee_suppression' ? 'Exécuter la suppression' : 'Exécuter la modification'}
                </h3>
              </div>
              <p className="text-xs mt-1" style={{ color: '#6B7280' }}>
                {executeModal.request_number} — {OPERATION_LABELS[executeModal.operation_type] || executeModal.operation_type} — {executeModal.operation_reference}
              </p>
            </div>

            <div className="px-6 py-5 space-y-5">
              {/* Warning */}
              <div className="rounded-lg px-3 py-2 text-xs" style={{ background: '#FEE2E2', border: '1px solid #FECACA', color: '#991B1B' }}>
                {executeModal.status === 'autorisee_suppression'
                  ? 'Vous allez supprimer cette opération. L\'action sera journalisée avec sauvegarde des valeurs supprimées.'
                  : 'Vous allez modifier cette opération. Les anciennes et nouvelles valeurs seront journalisées.'}
                <br />Vous ne pouvez exécuter que l'action autorisée par {deciderText(executeModal)}.
              </div>

              {/* Authorization context */}
              <div className="rounded-lg p-4 space-y-3" style={{ background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
                <p className="text-xs font-bold uppercase tracking-wide" style={{ color: '#166534' }}>
                  {deciderOf(executeModal) === 'admin' ? "Autorisation de l'admin" : deciderOf(executeModal) === 'DG' ? 'Autorisation du DG' : 'Autorisation'}
                </p>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="flex items-center gap-2">
                    <User className="w-4 h-4" style={{ color: '#16A34A' }} />
                    <div>
                      <p className="text-xs" style={{ color: '#6B7280' }}>Autorisé par</p>
                      <p className="text-sm font-semibold" style={{ color: '#111827' }}>
                        {executeModal.reviewer_name || '—'}{deciderOf(executeModal) ? ` (${deciderOf(executeModal)})` : ''}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Calendar className="w-4 h-4" style={{ color: '#16A34A' }} />
                    <div>
                      <p className="text-xs" style={{ color: '#6B7280' }}>Date d'autorisation</p>
                      <p className="text-sm font-semibold" style={{ color: '#111827' }}>
                        {executeModal.reviewed_at ? new Date(executeModal.reviewed_at).toLocaleString('fr-FR') : '—'}
                      </p>
                    </div>
                  </div>
                  {executeModal.review_comment && (
                    <div className="md:col-span-2">
                      <p className="text-xs" style={{ color: '#6B7280' }}>Commentaire de {deciderText(executeModal)}</p>
                      <p className="text-sm" style={{ color: '#111827' }}>{executeModal.review_comment}</p>
                    </div>
                  )}
                  <div className="md:col-span-2">
                    <p className="text-xs" style={{ color: '#6B7280' }}>Demandeur</p>
                    <p className="text-sm" style={{ color: '#111827' }}>
                      {executeModal.requester_name} ({executeModal.requester_role})
                      {executeModal.station_name ? ` • ${executeModal.station_name}` : ''}
                    </p>
                  </div>
                </div>
              </div>

              {/* Modification details from request */}
              {executeModal.modification_details && (
                <div className="rounded-lg p-4" style={{ background: '#EFF6FF', border: '1px solid #BFDBFE' }}>
                  <p className="text-xs font-bold uppercase tracking-wide mb-1" style={{ color: '#1E40AF' }}>Informations à modifier (demandées)</p>
                  <p className="text-sm" style={{ color: '#111827' }}>{executeModal.modification_details}</p>
                </div>
              )}

              {/* Operation data */}
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Database className="w-4 h-4" style={{ color: '#6B7280' }} />
                  <p className="text-sm font-bold" style={{ color: '#111827' }}>
                    {executeModal.status === 'autorisee_suppression' ? 'Données à supprimer' : 'Données de l\'opération'}
                  </p>
                </div>
                {executeModal.status === 'autorisee_modification' ? (
                  editFields.length > 0 ? (
                    <ChangeRequestEditForm
                      fields={editFields}
                      snapshot={(executeModal.operation_snapshot ?? {}) as Record<string, unknown>}
                      edited={editedValues}
                      onChange={values => setEditedValues(prev => ({ ...prev, ...values }))}
                    />
                  ) : (
                    <p className="text-sm" style={{ color: '#6B7280' }}>Ce type d'opération ne se modifie pas depuis cet écran.</p>
                  )
                ) : snapshotEntries.length > 0 ? (
                  <div className="rounded-lg border overflow-hidden" style={{ borderColor: '#E5E7EB' }}>
                    <div className="grid grid-cols-3 divide-x" style={{ borderColor: '#E5E7EB' }}>
                      {/* Header row */}
                      <div className="px-3 py-2 text-xs font-bold uppercase" style={{ background: '#F9FAFB', color: '#6B7280', borderColor: '#E5E7EB' }}>Champ</div>
                      <div className="px-3 py-2 text-xs font-bold uppercase" style={{ background: '#F9FAFB', color: '#6B7280', borderColor: '#E5E7EB' }}>Ancienne valeur</div>
                      <div className="px-3 py-2 text-xs font-bold uppercase" style={{ background: '#F9FAFB', color: '#6B7280', borderColor: '#E5E7EB' }}>
                        {executeModal.status === 'autorisee_suppression' ? 'Confirmé' : 'Nouvelle valeur'}
                      </div>
                    </div>
                    {snapshotEntries.map(([key, value]) => (
                      <div key={key} className="grid grid-cols-3 divide-x border-t" style={{ borderColor: '#E5E7EB' }}>
                        <div className="px-3 py-2 text-xs font-medium" style={{ color: '#374151', background: '#F9FAFB', borderColor: '#E5E7EB' }}>
                          {key}
                        </div>
                        <div className="px-3 py-2 text-xs" style={{ color: '#6B7280', borderColor: '#E5E7EB', wordBreak: 'break-word' }}>
                          {formatFieldValue(value)}
                        </div>
                        <div className="px-3 py-2" style={{ borderColor: '#E5E7EB' }}>
                          <span className="text-xs" style={{ color: '#991B1B' }}>À supprimer</span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm" style={{ color: '#6B7280' }}>Aucune donnée d'opération disponible.</p>
                )}
              </div>

              {/* What the modification will apply */}
              {pendingChanges && (
                <div className="rounded-lg p-4 space-y-1" style={{ background: '#F0FDF4', border: '1px solid #BBF7D0' }}>
                  <p className="text-xs font-bold uppercase tracking-wide" style={{ color: '#166534' }}>Sera modifié</p>
                  {Object.keys(pendingChanges.changes).length === 0 ? (
                    <p className="text-xs" style={{ color: '#6B7280' }}>Aucun changement : modifiez les valeurs dans la colonne « Nouvelle valeur ».</p>
                  ) : (
                    editFields
                      .filter(field => readableValue(field, snapshotOf(executeModal)) !== readableValue(field, editedValues))
                      .map(field => (
                        <p key={field.key} className="text-xs" style={{ color: '#111827' }}>
                          <span style={{ fontWeight: 600 }}>{field.label}</span> : {readableValue(field, snapshotOf(executeModal))} → {readableValue(field, editedValues)}
                        </p>
                      ))
                  )}
                  {pendingChanges.ignored.length > 0 && (
                    <p className="text-xs pt-1" style={{ color: '#B45309' }}>
                      Non modifiable ici : {editFields.filter(f => pendingChanges.ignored.includes(f.key)).map(f => f.label).join(', ') || pendingChanges.ignored.join(', ')}
                    </p>
                  )}
                </div>
              )}

              {/* Execution notes */}
              <div>
                <label className={labelClass} style={{ color: '#111827' }}>Notes d'exécution</label>
                <textarea
                  value={executionNotes}
                  onChange={(e) => setExecutionNotes(e.target.value)}
                  placeholder="Décrivez l'action effectuée..."
                  rows={3}
                  className={inputClass}
                  style={inputStyle}
                />
              </div>

              {/* Audit preview */}
              <div className="rounded-lg p-4 space-y-2" style={{ background: '#F3F4F6', border: '1px solid #D1D5DB' }}>
                <p className="text-xs font-bold uppercase tracking-wide" style={{ color: '#374151' }}>Journal d'audit — sera enregistré</p>
                <div className="text-xs space-y-1" style={{ color: '#6B7280' }}>
                  <p><span style={{ fontWeight: 600 }}>Opération :</span> {OPERATION_LABELS[executeModal.operation_type] || executeModal.operation_type} — {executeModal.operation_reference}</p>
                  <p><span style={{ fontWeight: 600 }}>Type d'action :</span> {executeModal.status === 'autorisee_suppression' ? 'Suppression' : 'Modification'}</p>
                  <p><span style={{ fontWeight: 600 }}>Demandeur :</span> {executeModal.requester_name} ({executeModal.requester_role})</p>
                  <p><span style={{ fontWeight: 600 }}>Autorisé par :</span> {executeModal.reviewer_name || '—'}{deciderOf(executeModal) ? ` (${deciderOf(executeModal)})` : ''}</p>
                  <p><span style={{ fontWeight: 600 }}>Admin exécutant :</span> {user?.full_name || user?.email || '—'}</p>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="sticky bottom-0 flex items-center justify-end gap-3 px-6 py-4 border-t" style={{ borderColor: '#E5E7EB', background: '#FFFFFF' }}>
              <button
                onClick={() => { setExecuteModal(null); setExecutionNotes(''); setEditedValues({}); }}
                className="px-4 py-2 rounded-lg text-sm font-medium transition-colors hover:bg-black/5"
                style={{ color: '#4B5563' }}
              >
                Fermer
              </button>
              <button
                onClick={handleExecuteConfirm}
                disabled={submitting}
                className="px-5 py-2 rounded-lg text-sm font-semibold text-white transition-opacity disabled:opacity-50"
                style={{ background: executeModal.status === 'autorisee_suppression' ? '#EF4444' : '#10B981' }}
              >
                {submitting ? 'Exécution...' : executeModal.status === 'autorisee_suppression' ? 'Confirmer la suppression' : 'Confirmer la modification'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cancel modal */}
      {cancelModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }}>
          <div className="w-full max-w-sm rounded-2xl shadow-2xl" style={{ background: '#FFFFFF', border: '1px solid #E5E7EB' }}>
            <div className="px-6 py-4">
              <h3 className="text-lg font-bold mb-2" style={{ color: '#111827' }}>Annuler la demande ?</h3>
              <p className="text-sm mb-4" style={{ color: '#4B5563' }}>
                {cancelModal.request_number} — Cette action est irréversible.
              </p>
              <div className="flex items-center justify-end gap-3">
                <button
                  onClick={() => setCancelModal(null)}
                  className="px-4 py-2 rounded-lg text-sm font-medium transition-colors hover:bg-black/5"
                  style={{ color: '#4B5563' }}
                >
                  Non
                </button>
                <button
                  onClick={handleCancel}
                  disabled={submitting}
                  className="px-4 py-2 rounded-lg text-sm font-semibold text-white transition-opacity disabled:opacity-50"
                  style={{ background: '#6B7280' }}
                >
                  {submitting ? '...' : 'Oui, annuler'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
