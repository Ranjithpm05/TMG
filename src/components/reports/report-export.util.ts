import Swal from 'sweetalert2';

/** Optional per-report row styling hooks for printReportRows/exportRowsToPdf. */
export interface ExportRowOpts {
  /** Defaults to matching "...Total..." labels in columns 1-3 (works for every report's grand/sub-total rows). */
  isGrandTotalRow?: (row: any[]) => boolean;
  /** Only the Exceed Order report passes this (highlights rows where stock is exceeded). */
  highlightRow?: (row: any[]) => boolean;
  /** exportRowsToPdf only: draws one underlined blank per label, evenly spaced, below the table (e.g. ['Prepared By', 'Checked By', 'Packed By']). */
  signatureLabels?: string[];
  /** exportRowsToPdf only: relative column widths, one per header. When given, long text wraps and the row grows to fit. */
  columnWeights?: number[];
}

/** Report Name/Date Range/Filters (via filterSummaryText) + these extras, shown above the table in every export/print. */
export interface ExportMeta {
  generatedAt?: Date;
  /** e.g. { 'Order Qty': 100, 'Dispatched Qty': 80, 'Extra Qty': 0, 'Pending Qty': 20 } */
  summary?: Record<string, number | string>;
}

function formatTimestamp(): string {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatGeneratedAt(date: Date): string {
  return `Generated: ${date.toLocaleString('en-IN')}`;
}

function formatSummaryLine(summary?: Record<string, number | string>): string {
  if (!summary) return '';
  return Object.entries(summary).map(([label, value]) => `${label}: ${value}`).join('  ·  ');
}

/** Excel sheet names can't contain : \ / ? * [ ] and are capped at 31 chars — xlsx throws otherwise. */
function toSheetName(title: string): string {
  return title.replace(/[:\\/?*[\]]/g, '-').slice(0, 31);
}

/** Safe download filename stem (no path separators or other characters browsers/OSes reject). */
function toFileStem(title: string): string {
  return title.replace(/[\\/:*?"<>|]/g, ' ').trim().replace(/\s+/g, '_');
}

const defaultIsGrandTotalRow = (row: any[]) => [1, 2, 3].some((i) => String(row[i]).toLowerCase().includes('total'));

/** Builds and downloads an .xlsx file from a header+body row matrix via a dynamic `xlsx` import. */
export async function exportRowsToExcel(rows: any[][], title: string, filterSummaryText?: string, meta?: ExportMeta): Promise<void> {
  try {
    const XLSX = await import('xlsx');
    const metaRows: any[][] = [[title]];
    if (filterSummaryText) metaRows.push([filterSummaryText]);
    metaRows.push([formatGeneratedAt(meta?.generatedAt ?? new Date())]);
    const summaryLine = formatSummaryLine(meta?.summary);
    if (summaryLine) metaRows.push([summaryLine]);
    metaRows.push([]);

    const ws = XLSX.utils.aoa_to_sheet([...metaRows, ...rows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, toSheetName(title));
    XLSX.writeFile(wb, `${toFileStem(title)}_${formatTimestamp()}.xlsx`);
  } catch (err) {
    console.error('Excel export failed', err);
    Swal.fire({ icon: 'error', title: 'Export Failed', text: 'Could not generate the Excel file.' });
  }
}

/** Opens a new window with an HTML table built from the row matrix and triggers the browser print dialog. */
export function printReportRows(rows: any[][], title: string, filterSummaryText: string, opts?: ExportRowOpts, meta?: ExportMeta): void {
  const [header, ...body] = rows;
  const isGrandTotalRow = opts?.isGrandTotalRow ?? defaultIsGrandTotalRow;
  const highlightRow = opts?.highlightRow;

  const th = (t: any) =>
    `<th style="padding:6px 10px;border:1px solid #ccc;background:#1e293b;color:#fff;text-align:center">${t}</th>`;
  const td = (t: any, bold = false) =>
    `<td style="padding:5px 10px;border:1px solid #ddd;text-align:center;${bold ? 'font-weight:700;background:#f1f5f9' : ''}">${t}</td>`;

  const theadHtml = `<tr>${header.map((h) => th(h)).join('')}</tr>`;
  const bodyHtml = body
    .map((row) => {
      const bold = isGrandTotalRow(row);
      const highlight = highlightRow?.(row) ?? false;
      return `<tr style="${highlight ? 'background:#fee2e2;color:#991b1b;font-weight:600' : ''}">${row.map((c) => td(c, bold)).join('')}</tr>`;
    })
    .join('');

  const summaryLine = formatSummaryLine(meta?.summary);
  const html = `<!DOCTYPE html><html><head><title>${title}</title>
  <style>
    body{font-family:Arial,sans-serif;font-size:12px;margin:20px;color:#1e293b}
    h2{margin:0 0 4px 0} p{margin:0 0 4px 0;color:#64748b;font-size:11px}
    p.summary{color:#1e293b;font-weight:600;margin-bottom:14px}
    table{border-collapse:collapse;width:100%}
    @media print{body{margin:10px}}
  </style></head><body>
  <h2>${title}</h2>
  <p>${filterSummaryText}</p>
  <p>${formatGeneratedAt(meta?.generatedAt ?? new Date())}</p>
  ${summaryLine ? `<p class="summary">${summaryLine}</p>` : ''}
  <table><thead>${theadHtml}</thead><tbody>${bodyHtml}</tbody></table>
  </body></html>`;

  const win = window.open('', '_blank', 'width=1100,height=750');
  if (win) {
    win.document.write(html);
    win.document.close();
    setTimeout(() => win.print(), 700);
  }
}

/** Builds and downloads a paginated PDF table from the row matrix via a dynamic `jspdf` import. */
export async function exportRowsToPdf(
  rows: any[][],
  title: string,
  filterSummaryText: string,
  opts?: ExportRowOpts,
  meta?: ExportMeta
): Promise<void> {
  const [header, ...body] = rows;
  const isGrandTotalRow = opts?.isGrandTotalRow ?? defaultIsGrandTotalRow;
  const highlightRow = opts?.highlightRow;

  const { default: JsPDF } = await import('jspdf');
  const doc = new JsPDF({ orientation: header.length > 6 ? 'landscape' : 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 10;
  const usableW = pageW - margin * 2;
  const weights = opts?.columnWeights?.length === header.length ? opts.columnWeights : null;
  const weightTotal = weights?.reduce((sum, w) => sum + w, 0) ?? header.length;
  const colWidths = header.map((_, i) => (usableW * (weights?.[i] ?? 1)) / weightTotal);
  const colX = colWidths.map((_, i) => margin + colWidths.slice(0, i).reduce((sum, w) => sum + w, 0));
  const baseRowH = 7;
  const lineH = 3;
  let y = margin;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text(title, margin, y);
  y += 5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.text(filterSummaryText, margin, y);
  y += 4;
  doc.text(formatGeneratedAt(meta?.generatedAt ?? new Date()), margin, y);
  y += 4;
  const summaryLine = formatSummaryLine(meta?.summary);
  if (summaryLine) {
    doc.setFont('helvetica', 'bold');
    doc.text(summaryLine, margin, y);
    doc.setFont('helvetica', 'normal');
    y += 4;
  }
  y += 2;

  const drawRow = (
    values: any[],
    rowOpts: { bold?: boolean; fillColor?: [number, number, number]; textColor?: [number, number, number] } = {}
  ) => {
    doc.setFont('helvetica', rowOpts.bold ? 'bold' : 'normal');
    doc.setFontSize(7.5);
    const cells: string[][] = values.map((v, i) =>
      weights ? doc.splitTextToSize(String(v ?? ''), colWidths[i] - 2) : [String(v ?? '')]
    );
    const rowH = baseRowH + (Math.max(1, ...cells.map((c) => c.length)) - 1) * lineH;
    if (y > pageH - margin - rowH) {
      doc.addPage();
      y = margin;
    }
    if (rowOpts.fillColor) {
      doc.setFillColor(rowOpts.fillColor[0], rowOpts.fillColor[1], rowOpts.fillColor[2]);
      doc.rect(margin, y, usableW, rowH, 'F');
    }
    doc.setDrawColor(200, 200, 200);
    doc.rect(margin, y, usableW, rowH, 'S');
    const textColor = rowOpts.textColor ?? [0, 0, 0];
    doc.setTextColor(textColor[0], textColor[1], textColor[2]);
    cells.forEach((lines, i) => {
      const x = colX[i];
      const centerX = x + colWidths[i] / 2;
      doc.line(x, y, x, y + rowH);
      if (!weights) {
        doc.text(lines[0], centerX, y + rowH / 2 + 1.2, { align: 'center', maxWidth: colWidths[i] - 2 });
        return;
      }
      const top = y + rowH / 2 + 1.2 - ((lines.length - 1) * lineH) / 2;
      lines.forEach((line, n) => doc.text(line, centerX, top + n * lineH, { align: 'center' }));
    });
    doc.line(margin + usableW, y, margin + usableW, y + rowH);
    y += rowH;
  };

  drawRow(header, { bold: true, fillColor: [30, 41, 59], textColor: [255, 255, 255] });
  body.forEach((row) => {
    const isGrandTotal = isGrandTotalRow(row);
    const isHighlighted = highlightRow?.(row) ?? false;
    drawRow(row, {
      bold: isGrandTotal,
      fillColor: isGrandTotal ? [241, 245, 249] : isHighlighted ? [254, 226, 226] : undefined,
      textColor: isHighlighted ? [153, 27, 27] : [0, 0, 0],
    });
  });

  if (opts?.signatureLabels?.length) {
    const labels = opts.signatureLabels;
    if (y > pageH - margin - 20) { doc.addPage(); y = margin; }
    y += 18;
    const segW = usableW / labels.length;
    doc.setDrawColor(51, 65, 85);
    doc.setLineWidth(0.3);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(71, 85, 105);
    labels.forEach((label, i) => {
      const x1 = margin + i * segW + 5;
      const x2 = margin + (i + 1) * segW - 5;
      doc.line(x1, y, x2, y);
      doc.text(label, (x1 + x2) / 2, y + 4, { align: 'center' });
    });
  }

  doc.save(`${toFileStem(title)}_${formatTimestamp()}.pdf`);
}
