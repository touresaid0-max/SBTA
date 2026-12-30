/**
 * Export of a report as an Excel workbook or a PDF table (pompiste reports, 30/12/2026).
 * A report is a title, a period and one or more sections (a small table each).
 */
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';

export type Cell = string | number;
export interface ReportSection { title?: string; headers: string[]; rows: Cell[][] }
export interface ReportDoc { title: string; period: string; author?: string; sections: ReportSection[] }

const stamp = () => new Date().toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
const slug = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').toLowerCase();

export function exportReportExcel(doc: ReportDoc, fileBase: string): void {
  const aoa: Cell[][] = [[doc.title], [doc.period], [`Édité le ${stamp()}${doc.author ? ` par ${doc.author}` : ''}`], []];
  for (const s of doc.sections) {
    if (s.title) aoa.push([s.title]);
    aoa.push(s.headers, ...s.rows, []);
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const width = Math.max(...doc.sections.map(s => s.headers.length), 1);
  ws['!cols'] = Array.from({ length: width }, (_, i) => ({ wch: i === 0 ? 28 : 18 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Rapport');
  XLSX.writeFile(wb, `${slug(fileBase)}.xlsx`);
}

// jsPDF's standard fonts cannot draw some signs: replaced by their plain equivalent
const pdfText = (v: Cell) => String(v).replace(/\u2212/g, '-').replace(/[\u202f\u00a0]/g, ' ').replace(/[\u2192]/g, '->');

export function exportReportPdf(doc: ReportDoc, fileBase: string): void {
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const W = pdf.internal.pageSize.getWidth(), H = pdf.internal.pageSize.getHeight(), M = 12;
  let y = M;
  const footer = () => {
    pdf.setFontSize(8); pdf.setTextColor(120);
    pdf.text(pdfText(`SBTA — ${doc.title} — édité le ${stamp()}${doc.author ? ` par ${doc.author}` : ''}`), M, H - 6);
    pdf.text(`Page ${pdf.getNumberOfPages()}`, W - M, H - 6, { align: 'right' });
    pdf.setTextColor(0);
  };
  pdf.setFont('helvetica', 'bold'); pdf.setFontSize(15); pdf.text(pdfText(doc.title), M, y + 4);
  pdf.setFont('helvetica', 'normal'); pdf.setFontSize(10); pdf.text(pdfText(doc.period), M, y + 10);
  y += 18;
  for (const s of doc.sections) {
    const cols = s.headers.length;
    const colW = (W - 2 * M) / cols;
    const rowH = 7;
    // Figures to the right (with their header), words to the left
    const numeric = s.headers.map((_, i) => s.rows.length > 0 && s.rows.every(r => typeof r[i] === 'number'));
    pdf.setFontSize(8);
    const headLines = s.headers.map(h => pdf.splitTextToSize(pdfText(h), colW - 4) as string[]);
    const headH = Math.max(1, ...headLines.map(l => l.length)) * 3.6 + 3.4;
    const header = () => {
      pdf.setFillColor(11, 116, 57); pdf.rect(M, y, W - 2 * M, headH, 'F');
      pdf.setTextColor(255); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(8);
      headLines.forEach((lines, i) => {
        if (numeric[i]) pdf.text(lines, M + (i + 1) * colW - 2, y + 4.4, { align: 'right' });
        else pdf.text(lines, M + i * colW + 2, y + 4.4);
      });
      pdf.setTextColor(0); pdf.setFont('helvetica', 'normal'); y += headH;
    };
    if (y + 24 > H - 14) { footer(); pdf.addPage(); y = M; }
    if (s.title) { pdf.setFont('helvetica', 'bold'); pdf.setFontSize(11); pdf.text(pdfText(s.title), M, y + 4); pdf.setFont('helvetica', 'normal'); y += 7; }
    header();
    s.rows.forEach((r, ri) => {
      pdf.setFontSize(9);
      const cells = r.map(c => pdf.splitTextToSize(pdfText(typeof c === 'number' ? c.toLocaleString('fr-FR') : c), colW - 4) as string[]);
      const h = Math.max(1, ...cells.map(l => l.length)) * 4 + 3;
      if (y + h > H - 14) { footer(); pdf.addPage(); y = M; header(); pdf.setFontSize(9); }
      if (ri % 2 === 1) { pdf.setFillColor(245, 247, 245); pdf.rect(M, y, W - 2 * M, h, 'F'); }
      cells.forEach((lines, i) => {
        if (numeric[i]) pdf.text(lines, M + (i + 1) * colW - 2, y + 4.8, { align: 'right' });
        else pdf.text(lines, M + i * colW + 2, y + 4.8);
      });
      y += h;
    });
    if (s.rows.length === 0) { pdf.setFontSize(9); pdf.text('Aucune donnée', M + 2, y + 4.8); y += rowH; }
    y += 6;
  }
  footer();
  pdf.save(`${slug(fileBase)}.pdf`);
}
