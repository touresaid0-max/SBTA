import VoyageReport from '../daf/VoyageReport';

/**
 * « Rapports détaillés voyage » de Gestion Agboville (08/12/2026) : le rapport du DAF, limité par le
 * serveur aux 8 trajets d'Agboville (get_agboville_voyage_report).
 */
export default function GestionAgbovilleVoyageReport() {
  return <VoyageReport scope="agboville" />;
}
