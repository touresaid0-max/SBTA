import * as XLSX from 'xlsx';

/** Excel and PDF of the two RH searches by line and date (Qui travaillait ?, Départs par chauffeur) */
export interface SearchExportColumn<T> {
  header: string;
  /** Share of the PDF width */
  width: number;
  value: (row: T) => string | number;
}

export interface SearchExport<T> {
  title: string;
  /** Filters applied, e.g. [['Date', '28/12/2026'], ['Ligne', 'Yop - Daloa']] */
  filters: [string, string][];
  columns: SearchExportColumn<T>[];
  rows: T[];
  fileName: string;
  note?: string;
}

const fileSafe = (text: string) =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();

export function exportSearchExcel<T>({ title, filters, columns, rows, fileName, note }: SearchExport<T>): void {
  const headers = columns.map(c => c.header);
  const body = rows.map(r => columns.map(c => c.value(r)));
  const ws = XLSX.utils.aoa_to_sheet([headers, ...body]);
  ws['!cols'] = headers.map((h, i) => ({
    wch: Math.min(40, body.reduce((m, r) => Math.max(m, String(r[i] ?? '').length), h.length) + 2),
  }));
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(body.length, 1), c: headers.length - 1 } }) };

  const info = XLSX.utils.aoa_to_sheet([
    [title],
    ['Exporté le', new Date().toLocaleString('fr-FR')],
    ['Nombre de lignes', rows.length],
    [],
    ...filters,
    ...(note ? [[], [note]] : []),
  ]);
  info['!cols'] = [{ wch: 24 }, { wch: 50 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Résultat');
  XLSX.utils.book_append_sheet(wb, info, 'Filtres');
  XLSX.writeFile(wb, `${fileSafe(fileName)}.xlsx`);
}

export async function exportSearchPdf<T>({ title, filters, columns, rows, fileName, note }: SearchExport<T>): Promise<void> {
  const { default: jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const margin = 10;
  const contentW = pageW - margin * 2;
  const totalWidth = columns.reduce((n, c) => n + c.width, 0);
  let x = margin;
  const cols = columns.map(c => {
    const w = (c.width / totalWidth) * contentW;
    const col = { ...c, x, w };
    x += w;
    return col;
  });

  // The PDF fonts have no narrow no-break space (French numbers and dates)
  const clean = (v: string | number) => String(v).replace(/[\u202f\u00a0]/g, ' ').replace(/[\u2010-\u2012]/g, '-');
  const fit = (text: string, width: number) => {
    if (pdf.getTextWidth(text) <= width) return text;
    let t = text;
    while (t.length > 1 && pdf.getTextWidth(`${t}...`) > width) t = t.slice(0, -1);
    return `${t}...`;
  };

  pdf.setFillColor(11, 116, 57);
  pdf.rect(margin, margin, contentW, 14, 'F');
  pdf.setTextColor(255, 255, 255);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(13);
  pdf.text(clean(title), margin + 4, margin + 9);
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9);
  pdf.text('SBTA', pageW - margin - 4, margin + 9, { align: 'right' });

  pdf.setTextColor(30, 30, 30);
  let y = margin + 21;
  const intro = pdf.splitTextToSize(clean(filters.map(([k, v]) => `${k} : ${v}`).join('   |   ')), contentW) as string[];
  pdf.text(intro, margin, y);
  y += intro.length * 4.5 + 4;

  const head = () => {
    pdf.setFillColor(11, 116, 57);
    pdf.rect(margin, y - 4.5, contentW, 7, 'F');
    pdf.setTextColor(255, 255, 255);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(8.5);
    cols.forEach(c => pdf.text(fit(clean(c.header), c.w - 3), c.x + 1.5, y));
    y += 6.5;
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(8);
    pdf.setTextColor(30, 30, 30);
  };
  head();

  rows.forEach((row, i) => {
    if (y > pageH - 16) {
      pdf.addPage();
      y = margin + 6;
      head();
    }
    if (i % 2 === 0) {
      pdf.setFillColor(247, 250, 248);
      pdf.rect(margin, y - 4, contentW, 6, 'F');
    }
    cols.forEach(c => pdf.text(fit(clean(c.value(row)), c.w - 3), c.x + 1.5, y));
    y += 6;
  });

  if (note) {
    pdf.setFontSize(8);
    const lines = pdf.splitTextToSize(clean(note), contentW) as string[];
    if (y + lines.length * 4 > pageH - 14) { pdf.addPage(); y = margin + 6; }
    pdf.setTextColor(90, 90, 90);
    pdf.text(lines, margin, y + 3);
  }

  const pages = pdf.getNumberOfPages();
  const stamp = clean(new Date().toLocaleString('fr-FR'));
  for (let p = 1; p <= pages; p++) {
    pdf.setPage(p);
    pdf.setFontSize(7.5);
    pdf.setTextColor(110, 110, 110);
    pdf.text(`Généré le ${stamp}`, margin, pageH - 6);
    pdf.text(`Page ${p} / ${pages}`, pageW - margin, pageH - 6, { align: 'right' });
  }
  pdf.save(`${fileSafe(fileName)}.pdf`);
}
