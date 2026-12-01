import type { jsPDF } from 'jspdf';

/**
 * PDF of the « Rapport Bagage » (responsable logistique), redrawn on 01/12/2026: the amounts used
 * the narrow spaces of Intl (fr-FR), which the PDF fonts do not have: they showed as « 30/000 »
 * and spread every letter of the line; the date and the amounts overlapped. Fixed columns now,
 * amounts aligned on the right, ordinary spaces.
 */

export interface BaggagePdfRow {
  station: string;
  /** yyyy-MM-dd */
  date: string;
  count: number;
  revenue: number;
  expenses: number;
  balance: number;
  validated: boolean;
}

export interface BaggagePdfCategory {
  label: string;
  amount: number;
  /** « Autre dépense »: what each station wrote */
  details: { station: string; detail: string; amount: number }[];
}

export interface BaggagePdfInput {
  periodLabel: string;
  stationLabel: string;
  rows: BaggagePdfRow[];
  totals: { revenue: number; expenses: number; balance: number; count: number };
  categories: BaggagePdfCategory[];
  generatedAt: string;
}

/** Ordinary spaces between the thousands (the PDF fonts have no narrow space) */
export const pdfAmount = (n: number) => {
  const r = Math.round(Number(n) || 0);
  return (r < 0 ? '-' : '') + Math.abs(r).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
};

const frDay = (iso: string) => iso.slice(0, 10).split('-').reverse().join('/');

const PAGE_W = 210;
const PAGE_H = 297;
const M = 14;
const BOTTOM = PAGE_H - 16;
const ROW_H = 6;
const HEAD_FILL: [number, number, number] = [230, 240, 233];
const ZEBRA_FILL: [number, number, number] = [247, 249, 247];
const TOTAL_FILL: [number, number, number] = [220, 235, 225];

interface Column { title: string; width: number; right?: boolean }
const COLUMNS: Column[] = [
  { title: 'Gare', width: 50 },
  { title: 'Date', width: 23 },
  { title: 'Bagages', width: 16, right: true },
  { title: 'Recettes', width: 27, right: true },
  { title: 'Dépenses', width: 24, right: true },
  { title: 'Solde', width: 24, right: true },
  { title: 'Statut', width: 18 },
];

/** Shortens a text to its column (« ... » at the end) */
function fit(doc: jsPDF, text: string, width: number): string {
  if (doc.getTextWidth(text) <= width) return text;
  let t = text;
  while (t.length > 1 && doc.getTextWidth(`${t}...`) > width) t = t.slice(0, -1);
  return `${t.trimEnd()}...`;
}

function drawRow(doc: jsPDF, y: number, cells: string[], columns: Column[], opts: { bold?: boolean; fill?: [number, number, number] } = {}) {
  const width = columns.reduce((s, c) => s + c.width, 0);
  if (opts.fill) {
    doc.setFillColor(...opts.fill);
    doc.rect(M, y - 4.2, width, ROW_H, 'F');
  }
  doc.setFont('helvetica', opts.bold ? 'bold' : 'normal');
  let x = M;
  columns.forEach((c, i) => {
    const pad = 1.5;
    const text = fit(doc, cells[i] ?? '', c.width - 2 * pad);
    if (c.right) doc.text(text, x + c.width - pad, y, { align: 'right' });
    else doc.text(text, x + pad, y);
    x += c.width;
  });
}

export function drawBaggageReportPdf(doc: jsPDF, input: BaggagePdfInput): void {
  let y = 18;
  doc.setTextColor(26, 26, 26);

  // Title
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('SBTA — Rapport Bagage', PAGE_W / 2, y, { align: 'center' });
  y += 6;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.setTextColor(70, 70, 70);
  doc.text(`Période : ${input.periodLabel} · ${input.stationLabel}`, PAGE_W / 2, y, { align: 'center' });
  doc.setTextColor(26, 26, 26);
  y += 9;

  // Summary: three boxes
  const gap = 4;
  const boxW = (PAGE_W - 2 * M - 2 * gap) / 3;
  const boxes: [string, string][] = [
    ['Total recettes', `${pdfAmount(input.totals.revenue)} FCFA`],
    ['Total dépenses', `${pdfAmount(input.totals.expenses)} FCFA`],
    ['Solde', `${pdfAmount(input.totals.balance)} FCFA`],
  ];
  boxes.forEach(([label, value], i) => {
    const x = M + i * (boxW + gap);
    doc.setDrawColor(207, 207, 207);
    doc.rect(x, y, boxW, 14);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(85, 85, 85);
    doc.text(label, x + 3, y + 5);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(26, 26, 26);
    doc.text(fit(doc, value, boxW - 6), x + 3, y + 11);
  });
  y += 19;
  const validatedCount = input.rows.filter(r => r.validated).length;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(70, 70, 70);
  doc.text(
    `${pdfAmount(input.totals.count)} bagage${input.totals.count > 1 ? 's' : ''} · ${input.rows.length} gare${input.rows.length > 1 ? 's' : ''}-jour${input.rows.length > 1 ? 's' : ''} · ${validatedCount} journée${validatedCount > 1 ? 's' : ''} validée${validatedCount > 1 ? 's' : ''} sur ${input.rows.length}`,
    M, y,
  );
  doc.setTextColor(26, 26, 26);
  y += 8;

  // Table, its header again on each new page
  doc.setFontSize(8.5);
  const header = () => { drawRow(doc, y, COLUMNS.map(c => c.title), COLUMNS, { bold: true, fill: HEAD_FILL }); y += ROW_H; };
  header();
  if (input.rows.length === 0) {
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(120, 120, 120);
    doc.text('Aucun bagage vendu pour cette période', M + 1.5, y);
    doc.setTextColor(26, 26, 26);
    y += ROW_H;
  }
  input.rows.forEach((r, i) => {
    if (y + ROW_H > BOTTOM) { doc.addPage(); y = 18; doc.setFontSize(8.5); header(); }
    drawRow(doc, y, [
      r.station, frDay(r.date), pdfAmount(r.count), pdfAmount(r.revenue), pdfAmount(r.expenses), pdfAmount(r.balance),
      r.validated ? 'Validé' : 'En attente',
    ], COLUMNS, { fill: i % 2 ? ZEBRA_FILL : undefined });
    y += ROW_H;
  });
  if (input.rows.length > 0) {
    if (y + ROW_H > BOTTOM) { doc.addPage(); y = 18; doc.setFontSize(8.5); header(); }
    drawRow(doc, y, [
      'TOTAL', '', pdfAmount(input.totals.count), pdfAmount(input.totals.revenue), pdfAmount(input.totals.expenses),
      pdfAmount(input.totals.balance), '',
    ], COLUMNS, { bold: true, fill: TOTAL_FILL });
    y += ROW_H;
  }
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(100, 100, 100);
  doc.text('Montants en FCFA', M, y);
  doc.setTextColor(26, 26, 26);
  y += 10;

  // Expenses by category
  if (input.categories.length > 0) {
    const catColumns: Column[] = [{ title: 'Catégorie', width: 75 }, { title: 'Montant', width: 30, right: true }];
    const need = ROW_H * (input.categories.length + 3) + 8;
    if (y + Math.min(need, 40) > BOTTOM) { doc.addPage(); y = 18; }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.text('Dépenses par catégorie', M, y);
    y += 7;
    doc.setFontSize(8.5);
    const catHeader = () => { drawRow(doc, y, catColumns.map(c => c.title), catColumns, { bold: true, fill: HEAD_FILL }); y += ROW_H; };
    catHeader();
    let total = 0;
    input.categories.forEach(c => {
      if (y + ROW_H > BOTTOM) { doc.addPage(); y = 18; doc.setFontSize(8.5); catHeader(); }
      drawRow(doc, y, [c.label, pdfAmount(c.amount)], catColumns);
      y += ROW_H;
      total += c.amount;
      c.details.forEach(d => {
        if (y + ROW_H > BOTTOM) { doc.addPage(); y = 18; doc.setFontSize(8.5); catHeader(); }
        doc.setTextColor(100, 100, 100);
        drawRow(doc, y, [`   ${d.station} — ${d.detail}`, pdfAmount(d.amount)], catColumns);
        doc.setTextColor(26, 26, 26);
        y += ROW_H;
      });
    });
    if (y + ROW_H > BOTTOM) { doc.addPage(); y = 18; doc.setFontSize(8.5); catHeader(); }
    drawRow(doc, y, ['Total', pdfAmount(total)], catColumns, { bold: true, fill: TOTAL_FILL });
  }

  // Footer on every page
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(120, 120, 120);
    doc.text(`SBTA — Rapport Bagage — généré le ${input.generatedAt} — page ${p}/${pages}`, PAGE_W - M, PAGE_H - 8, { align: 'right' });
  }
  doc.setTextColor(26, 26, 26);
}
