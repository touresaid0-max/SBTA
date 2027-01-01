import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, CheckCircle, Loader2 } from 'lucide-react';
import POSLayout from '@/components/pos/POSLayout';
import AutocompleteSelect from '@/components/pos/AutocompleteSelect';
import { usePOSSession } from '@/services/pos/POSSessionContext';
import { getAllDeparts, getChauffeurs, getConvoyeurs, getGares, getVehicules, type ChauffeurRef, type DepartRecord, type GareRef, type VehiculeRef } from '@/services/pos/departService';
import { enqueueInsert } from '@/services/pos/syncEngine';
import { trustedNowIso } from '@/services/offline/deviceClock';
import { uuidV4 } from '@/utils/uuid';
import { checkAmounts, AMOUNT_RULES } from '@/utils/amountLimits';

export default function POSRamassageDirect() {
  const navigate = useNavigate();
  const { session } = usePOSSession();
  const [vehicules, setVehicules] = useState<VehiculeRef[]>([]);
  const [chauffeurs, setChauffeurs] = useState<ChauffeurRef[]>([]);
  // Convoyeur of the ramassage (01/01/2027): optional, printed under the driver on the slip
  const [convoyeurs, setConvoyeurs] = useState<ChauffeurRef[]>([]);
  const [convoyeurId, setConvoyeurId] = useState('');
  const [gares, setGares] = useState<GareRef[]>([]);
  const [date, setDate] = useState(trustedNowIso().slice(0, 10));
  const [time, setTime] = useState('');
  const [busId, setBusId] = useState('');
  const [driverId, setDriverId] = useState('');
  // Town the bus comes from: the direct ramassage is entered by the station it arrives at (this
  // guichet's), which cashes the money and is the destination, filled automatically (02/12/2026)
  const [originCity, setOriginCity] = useState('');
  const [amount, setAmount] = useState('');
  // Places sold by the ramassage (optional: left empty, 0)
  const [places, setPlaces] = useState('');
  // Departure the ramassage belongs to (optional): its amount then goes in that departure's
  // « Ramassage » column and balance, in the reports; without one, a « Ramassage direct » row
  const [departs, setDeparts] = useState<DepartRecord[]>([]);
  const [departId, setDepartId] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState(false);
  const [savedOffline, setSavedOffline] = useState(false);
  const [error, setError] = useState('');

  const loadReferences = useCallback(async () => {
    try {
      const [busList, driverList, stationList, departList, convoyeurList] = await Promise.all([
        getVehicules(), getChauffeurs(), getGares(), getAllDeparts(session?.station_id), getConvoyeurs().catch(() => []),
      ]);
      setConvoyeurs(convoyeurList);
      setDeparts(departList.filter(d => !d.cancelled));
      setVehicules(busList);
      setChauffeurs(driverList);
      setGares(stationList);
    } catch {
      setError('Impossible de charger les véhicules, chauffeurs et villes disponibles.');
    } finally {
      setLoading(false);
    }
  }, [session?.station_id]);

  useEffect(() => { loadReferences(); }, [loadReferences]);

  // The departures of this bus on that day (a bus can have several): the only one is chosen for the
  // guichetier, who can still choose « none »
  const busDeparts = useMemo(
    () => departs
      .filter(d => d.bus_id === busId && d.departure_date === date)
      .sort((a, b) => (a.route_number ?? 0) - (b.route_number ?? 0)),
    [departs, busId, date],
  );
  useEffect(() => {
    setDepartId(busDeparts.length === 1 ? busDeparts[0].id : '');
  }, [busDeparts]);
  const selectedDepart = busDeparts.find(d => d.id === departId) ?? null;

  // One station per town, without this guichet's own station
  const originGares = useMemo(() => new Map(
    gares.filter(gare => gare.city && gare.id !== session?.station_id).map(gare => [gare.city_id || gare.city, gare]),
  ), [gares, session?.station_id]);
  const cityOptions = useMemo(() => Array.from(originGares.values()).map(gare => ({
    id: gare.city_id || gare.city,
    label: gare.city,
    sublabel: gare.name,
    keywords: `${gare.city} ${gare.name} ${gare.agency_code}`,
  })), [originGares]);

  const selectedBus = vehicules.find(bus => bus.id === busId);
  const selectedDriver = chauffeurs.find(driver => driver.id === driverId);
  const selectedConvoyeur = convoyeurs.find(c => c.id === convoyeurId);
  const selectedOrigin = originGares.get(originCity);
  const numericAmount = Number(amount);
  const numericPlaces = places.trim() === '' ? 0 : Number(places);
  const missing = [
    !date && 'Date',
    !time && 'Heure',
    !busId && 'Matricule du bus',
    !driverId && 'Chauffeur',
    !originCity && 'Ville de départ',
    !(numericAmount > 0) && 'Montant du ramassage',
  ].filter(Boolean) as string[];

  const handleSave = async () => {
    setError('');
    if (date < trustedNowIso().slice(0, 10)) {
      setError('La date ne peut pas être antérieure à la date du jour.');
      return;
    }
    if (missing.length > 0) {
      setError(`Veuillez renseigner : ${missing.join(', ')}.`);
      return;
    }
    if (!Number.isInteger(numericPlaces) || numericPlaces < 0) {
      setError('Le nombre de places doit être un nombre entier positif.');
      return;
    }
    if (selectedBus?.capacity && numericPlaces > selectedBus.capacity) {
      setError(`Le nombre de places dépasse la capacité du bus (${selectedBus.capacity} places).`);
      return;
    }
    // Typing slip on the amount (audit m5): refused above the maximum, confirmed when unusual
    const amountCheck = checkAmounts([{ value: numericAmount, rule: AMOUNT_RULES.ramassageAmount }]);
    if (!amountCheck.ok) {
      if (amountCheck.error) setError(amountCheck.error);
      return;
    }
    if (!session?.station_id) {
      setError('Gare de départ introuvable pour cette session.');
      return;
    }

    setSaving(true);
    try {
      const departureDatetime = `${date}T${time}:00`;
      const ramassageId = uuidV4();
      const collectionId = uuidV4();

      // Through the sending queue, like the ticket sales: sent at once when online, otherwise kept
      // on the device. The author (collected_by / created_by) is filled with the guichetier's account.
      const collection = {
        id: collectionId,
        schedule_id: selectedDepart?.id ?? null,
        amount: numericAmount,
        station_id: session.station_id,
        observation: 'Ramassage direct',
        local_depart_id: ramassageId,
      };
      const notification = {
        id: ramassageId,
        local_depart_id: ramassageId,
        schedule_id: selectedDepart?.id ?? null,
        route_id: selectedDepart?.route_id ?? null,
        route_name: `Ramassage direct — ${selectedOrigin?.city ?? originCity}`,
        departure_number: selectedDepart ? (selectedDepart.route_number ?? selectedDepart.departure_number ?? null) : null,
        bus_id: busId,
        bus_registration: selectedBus?.plate_number ?? '',
        driver_name: selectedDriver?.full_name ?? '',
        // Only when one was chosen: the column exists once the convoyeur script has run
        ...(selectedConvoyeur ? { convoyeur_id: selectedConvoyeur.id, convoyeur_name: selectedConvoyeur.full_name } : {}),
        departure_datetime: departureDatetime,
        seats_total: 0,
        seats_sold: 0,
        company_id: selectedBus?.company_id ?? null,
        origin_station_id: selectedOrigin?.id ?? null,
        origin_station_name: selectedOrigin?.name ?? selectedOrigin?.city ?? null,
        destination_station_id: session.station_id,
        destination_station_name: session.station_name ?? null,
        status: 'done',
        collected_places: numericPlaces,
        collected_amount: numericAmount,
        collected_by_name: session.full_name ?? null,
        collected_at: trustedNowIso(),
        created_at: trustedNowIso(),
        is_direct: true,
        counter_id: session.counter_id ?? null,
        counter_number: session.counter_number ?? null,
      };
      const results = [
        await enqueueInsert('ramassage_collectes', { id: collectionId, rows: [collection] }),
        await enqueueInsert('ramassages', { id: ramassageId, rows: [notification] }),
      ];
      setSavedOffline(results.some(r => r.queued));

      setSuccess(true);
      window.setTimeout(() => navigate('/guichet/ramassage'), 900);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur lors de l’enregistrement du ramassage direct.');
    } finally {
      setSaving(false);
    }
  };

  const inputClass = 'w-full rounded-xl border-2 px-3 py-3 text-base outline-none';
  const inputStyle = { borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text-primary)' };

  return (
    <POSLayout showBack stationName={session?.station_name} activeRoute="Ramassage direct">
      <div className="mx-auto max-w-2xl">
        <div className="mb-5 flex items-center justify-between rounded-xl p-3" style={{ backgroundColor: 'var(--primary-light)', color: 'var(--primary)' }}>
          <div>
            <p className="text-sm font-bold">Ramassage Direct</p>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>Recette saisie immédiatement pour votre gare</p>
          </div>
          <span className="rounded-lg border px-3 py-1.5 text-xs font-bold" style={{ borderColor: 'var(--primary)', backgroundColor: 'var(--surface)' }}>Direct</span>
        </div>

        {error && <div className="mb-4 flex items-start gap-2 rounded-xl px-3 py-2.5 text-sm" style={{ backgroundColor: 'var(--danger-light)', color: 'var(--danger)' }}><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><span>{error}</span></div>}
        {success && <div className="mb-4 flex items-center gap-2 rounded-xl px-3 py-2.5 text-sm font-medium" style={{ backgroundColor: 'var(--success-light)', color: 'var(--success)' }}><CheckCircle className="h-4 w-4" /> {savedOffline ? 'Ramassage direct enregistré sur le poste : envoi dès le retour de la connexion.' : 'Ramassage direct enregistré avec succès.'}</div>}

        {loading ? <div className="flex justify-center py-20"><Loader2 className="h-8 w-8 animate-spin" style={{ color: 'var(--primary)' }} /></div> : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Date *<input type="date" value={date} min={trustedNowIso().slice(0, 10)} onChange={e => setDate(e.target.value)} className={`mt-1.5 ${inputClass}`} style={inputStyle} /></label>
            <label className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Heure *<input type="time" value={time} onChange={e => setTime(e.target.value)} className={`mt-1.5 ${inputClass}`} style={inputStyle} /></label>
            <label className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Matricule du bus *<div className="mt-1.5"><AutocompleteSelect options={vehicules.map(bus => ({ id: bus.id, label: bus.plate_number, sublabel: [bus.brand, bus.model, `${bus.capacity} places`].filter(Boolean).join(' · '), keywords: `${bus.plate_number} ${bus.brand ?? ''} ${bus.model ?? ''}` }))} value={busId} onChange={setBusId} placeholder="Rechercher par immatriculation..." required emptyText="Aucun véhicule trouvé" /></div></label>
            <label className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Chauffeur du bus *<div className="mt-1.5"><AutocompleteSelect options={chauffeurs.map(driver => ({ id: driver.id, label: driver.full_name, sublabel: [driver.employee_id, driver.phone].filter(Boolean).join(' · '), keywords: `${driver.full_name} ${driver.employee_id ?? ''} ${driver.phone ?? ''}` }))} value={driverId} onChange={setDriverId} placeholder="Rechercher un chauffeur..." required emptyText="Aucun chauffeur trouvé" /></div></label>
            <label className="text-xs font-bold sm:col-span-2" style={{ color: 'var(--text-secondary)' }}>Convoyeur (facultatif)<div className="mt-1.5"><AutocompleteSelect options={convoyeurs.map(c => ({ id: c.id, label: c.full_name, sublabel: [c.employee_id, c.phone].filter(Boolean).join(' · '), keywords: `${c.full_name} ${c.employee_id ?? ''} ${c.phone ?? ''}` }))} value={convoyeurId} onChange={setConvoyeurId} placeholder="Rechercher un convoyeur..." emptyText="Aucun convoyeur : l'administrateur les crée dans Utilisateurs" /></div></label>
            <label className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Ville de départ *<div className="mt-1.5"><AutocompleteSelect options={cityOptions} value={originCity} onChange={setOriginCity} placeholder="D'où vient le car ?" required emptyText="Aucune ville trouvée" /></div></label>
            <div className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Gare de destination
              <div className={`mt-1.5 ${inputClass}`} style={{ ...inputStyle, backgroundColor: 'var(--bg-subtle)' }}>{session?.station_name ?? '—'}</div>
              <span className="mt-1 block font-normal" style={{ color: 'var(--text-muted)' }}>Votre gare, remplie automatiquement</span>
            </div>
            <label className="text-xs font-bold sm:col-span-2" style={{ color: 'var(--text-secondary)' }}>Départ concerné (facultatif)
              <select value={departId} onChange={e => setDepartId(e.target.value)} disabled={!busId} className={`mt-1.5 ${inputClass}`} style={inputStyle}>
                <option value="">{busId ? (busDeparts.length > 0 ? 'Aucun : ramassage seul' : 'Aucun départ de ce car ce jour-là') : 'Choisissez d’abord le bus'}</option>
                {busDeparts.map(d => (
                  <option key={d.id} value={d.id}>Départ #{d.route_number ?? d.departure_number} · {d.departure_time} · {d.route_name ?? ''}</option>
                ))}
              </select>
              <span className="mt-1 block font-normal" style={{ color: 'var(--text-muted)' }}>
                {selectedDepart ? 'Le montant ira dans la colonne Ramassage de ce départ (solde du départ).' : 'Sans départ : une ligne « Ramassage direct » à part dans les rapports.'}
              </span>
            </label>
            <label className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Nombre de places (facultatif)<input type="number" min="0" step="1" inputMode="numeric" value={places} onChange={e => setPlaces(e.target.value)} placeholder="Ex : 12" className={`mt-1.5 ${inputClass}`} style={inputStyle} /></label>
            <label className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>Montant du ramassage (FCFA) *<input type="number" min="1" step="500" inputMode="numeric" value={amount} onChange={e => setAmount(e.target.value)} placeholder="Ex : 25 000" className={`mt-1.5 ${inputClass}`} style={inputStyle} /></label>
            <div className="mt-2 flex gap-3 sm:col-span-2"><button type="button" onClick={() => navigate('/guichet/ramassage')} disabled={saving} className="flex-1 rounded-xl border-2 py-3.5 font-bold" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>Annuler</button><button type="button" onClick={handleSave} disabled={saving} className="flex-1 rounded-xl py-3.5 font-bold text-white disabled:opacity-60" style={{ backgroundColor: 'var(--primary)' }}>{saving ? <Loader2 className="mx-auto h-5 w-5 animate-spin" /> : 'Enregistrer le ramassage'}</button></div>
          </div>
        )}
      </div>
    </POSLayout>
  );
}
