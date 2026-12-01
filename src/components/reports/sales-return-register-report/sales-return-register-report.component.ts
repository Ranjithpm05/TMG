import { Component, ChangeDetectionStrategy, inject, computed, signal, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { toSignal } from '@angular/core/rxjs-interop';
import { catchError, of, tap } from 'rxjs';
import Swal from 'sweetalert2';

import { ReportStatusComponent } from '../report-status/report-status.component';
import { ReportPaginationComponent } from '../report-pagination/report-pagination.component';
import { LoadingService } from '../../../services/loading.service';
import { SalesReturnService } from '../../../services/sales-return.service';
import { ClientService } from '../../../services/client.service';
import { returnNetAmount, round2 } from '../../../services/sales-return.engine';
import { resolveHsnCode } from '../../../models/hsn-code.model';
import { SalesReturn, SalesReturnStatus } from '../../../models/sales-return.model';
import { Client } from '../../../models/client.model';
import { exportRowsToExcel, exportRowsToPdf, printReportRows, type ExportMeta } from '../report-export.util';

const REPORT_TITLE = 'Sales Return Register';

type StatusFilter = '' | SalesReturnStatus;

export interface ReturnRegisterRow {
  id: string;
  returnNo: string;
  returnDate: string;
  customer: string;
  gstNo: string;
  hsn: string;
  grossAmount: number;
  discountAmount: number;
  taxAmount: number;
  totalAmount: number;
  totalQty: number;
  docNo: string;
  docDate: string;
  referenceNo: string;
  status: SalesReturnStatus;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function toDate(value: any): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value?.toDate === 'function') return value.toDate();
  if (typeof value?.seconds === 'number') return new Date(value.seconds * 1000);
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** dd/MM/yyyy */
function fmtDate(value: any): string {
  // returnDate is stored as yyyy-MM-dd — format it without a timezone shift.
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-');
    return `${d}/${m}/${y}`;
  }
  const d = toDate(value);
  return d ? `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}` : '';
}

function monthStart(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * One row per Sales Return: SR#, Return Date, Customer, GST No, HSN, Gross,
 * Discount, Tax, Total (rounded net credit value), Qty, the original
 * invoice(s) (Doc# / Doc. Date) and the customer's Reference No.
 *
 * Amounts are the figures stored on the return (same as the Sales Return PDF
 * / Credit Note): Gross = Σ qty × WSP, Discount = Gross − Taxable,
 * Tax = stored GST, Total = net amount rounded to the rupee. A return whose
 * lines carry more than one HSN lists them comma-separated.
 */
@Component({
  selector: 'app-sales-return-register-report',
  standalone: true,
  imports: [CommonModule, FormsModule, ReportStatusComponent, ReportPaginationComponent],
  templateUrl: './sales-return-register-report.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SalesReturnRegisterReportComponent {
  protected readonly reportTitle = REPORT_TITLE;
  private readonly salesReturnService = inject(SalesReturnService);
  private readonly clientService = inject(ClientService);
  private readonly loadingService = inject(LoadingService);

  protected readonly isLoading = signal(true);
  protected readonly error = signal<string | null>(null);

  private readonly returns = toSignal(
    this.salesReturnService.getReturns().pipe(
      tap(() => this.isLoading.set(false)),
      catchError((err) => {
        console.error('Sales Return Register: failed to load returns', err);
        this.error.set('Unable to load sales returns. Please try again.');
        this.isLoading.set(false);
        return of([] as SalesReturn[]);
      })
    ),
    { initialValue: [] as SalesReturn[] }
  );

  /** Only for GST No. of returns saved without clientGstin. */
  private readonly clients = toSignal(
    this.clientService.getClients().pipe(catchError(() => of([] as Client[]))),
    { initialValue: [] as Client[] }
  );

  protected retry(): void {
    location.reload();
  }

  // ── Filters (instant) ─────────────────────────────────────────────────
  protected readonly fromDate = signal(monthStart());
  protected readonly toDateFilter = signal(today());
  protected readonly customerFilter = signal('');
  protected readonly statusFilter = signal<StatusFilter>('Posted');
  protected readonly search = signal('');

  protected readonly customerOptions = computed(() =>
    [...new Set(this.returns().map((r) => (r.clientName || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  );

  private readonly gstByClientId = computed(() => {
    const map = new Map<string, string>();
    for (const c of this.clients()) if (c.id && c.gstNo) map.set(c.id, c.gstNo);
    return map;
  });

  protected readonly rows = computed<ReturnRegisterRow[]>(() => {
    const from = this.fromDate(), to = this.toDateFilter();
    const customer = this.customerFilter();
    const status = this.statusFilter();
    const q = this.search().trim().toLowerCase();
    const gst = this.gstByClientId();

    return this.returns()
      .filter((r) => (!from || (r.returnDate || '') >= from)
        && (!to || (r.returnDate || '') <= to)
        && (!customer || (r.clientName || '').trim() === customer)
        && (!status || r.status === status))
      // Oldest first, by SR number within a day — the register reads top to bottom.
      .sort((a, b) => (a.returnDate || '').localeCompare(b.returnDate || '')
        || (a.returnNo || '').localeCompare(b.returnNo || '', undefined, { numeric: true }))
      .map((r): ReturnRegisterRow => {
        const lines = r.lines ?? [];
        const gross = round2(lines.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.price) || 0), 0));
        const taxable = Number(r.totals?.taxableValue) || round2(lines.reduce((s, l) => s + (Number(l.taxableValue) || 0), 0));
        const hsn = [...new Set(lines.map((l) => l.hsnSac || resolveHsnCode(l.description, '')).filter(Boolean))].join(', ');
        const docDates = [...new Set(lines.map((l) => fmtDate(l.invoiceDate)).filter(Boolean))].join(', ');
        return {
          id: r.id || r.returnNo,
          returnNo: r.returnNo,
          returnDate: fmtDate(r.returnDate),
          customer: r.clientName || '',
          gstNo: r.clientGstin || gst.get(r.clientId) || '',
          hsn,
          grossAmount: gross,
          discountAmount: round2(gross - taxable),
          taxAmount: round2(Number(r.totals?.taxAmount) || 0),
          totalAmount: returnNetAmount(r.totals),
          totalQty: Number(r.totals?.qty) || lines.reduce((s, l) => s + (Number(l.qty) || 0), 0),
          docNo: (r.invoiceNos ?? []).join(', '),
          docDate: docDates,
          referenceNo: r.referenceNo || '',
          status: r.status,
        };
      })
      .filter((row) => !q || [row.returnNo, row.customer, row.gstNo, row.docNo, row.referenceNo, row.hsn]
        .some((v) => v.toLowerCase().includes(q)));
  });

  protected readonly totals = computed(() => {
    const t = { count: 0, gross: 0, discount: 0, tax: 0, total: 0, qty: 0 };
    for (const r of this.rows()) {
      t.count++;
      t.gross += r.grossAmount;
      t.discount += r.discountAmount;
      t.tax += r.taxAmount;
      t.total += r.totalAmount;
      t.qty += r.totalQty;
    }
    return { ...t, gross: round2(t.gross), discount: round2(t.discount), tax: round2(t.tax), total: round2(t.total) };
  });

  // ── Pagination ────────────────────────────────────────────────────────
  protected readonly pageSize = signal(50);
  protected readonly currentPage = signal(1);

  private readonly resetPageOnChange = effect(() => {
    this.rows();
    this.currentPage.set(1);
  });

  protected readonly pagedRows = computed(() => {
    const size = this.pageSize();
    const all = this.rows();
    const totalPages = Math.max(1, Math.ceil(all.length / size));
    const page = Math.min(this.currentPage(), totalPages);
    return all.slice((page - 1) * size, page * size);
  });

  protected setPageSize(size: number): void {
    this.pageSize.set(size);
    this.currentPage.set(1);
  }

  protected resetFilters(): void {
    this.fromDate.set(monthStart());
    this.toDateFilter.set(today());
    this.customerFilter.set('');
    this.statusFilter.set('Posted');
    this.search.set('');
  }

  protected statusClass(status: SalesReturnStatus): string {
    switch (status) {
      case 'Posted': return 'bg-emerald-100 text-emerald-800';
      case 'Cancelled': return 'bg-rose-100 text-rose-800';
      default: return 'bg-amber-100 text-amber-800';
    }
  }

  protected filterSummary(): string {
    const parts = [`Return Date: ${fmtDate(this.fromDate()) || '…'} to ${fmtDate(this.toDateFilter()) || '…'}`];
    if (this.customerFilter()) parts.push(`Customer: ${this.customerFilter()}`);
    parts.push(`Status: ${this.statusFilter() || 'All'}`);
    if (this.search().trim()) parts.push(`Search: ${this.search().trim()}`);
    return parts.join('  ·  ');
  }

  // ── Export / print ────────────────────────────────────────────────────
  async exportExcel(): Promise<void> {
    await this.runExport((rows, meta) => exportRowsToExcel(rows, REPORT_TITLE, this.filterSummary(), meta));
  }

  async exportPdf(): Promise<void> {
    await this.runExport((rows, meta) => exportRowsToPdf(rows, REPORT_TITLE, this.filterSummary(), undefined, meta));
  }

  async printReport(): Promise<void> {
    await this.runExport(async (rows, meta) => printReportRows(rows, REPORT_TITLE, this.filterSummary(), undefined, meta));
  }

  private async runExport(write: (rows: any[][], meta: ExportMeta) => Promise<void>): Promise<void> {
    const rows = this.buildExportRows();
    if (rows.length <= 2) {
      Swal.fire({ icon: 'info', title: 'No Data', text: 'There are no sales returns for the current filters.' });
      return;
    }
    const t = this.totals();
    const meta: ExportMeta = {
      generatedAt: new Date(),
      summary: { 'Returns': t.count, 'Total Qty': t.qty, 'Gross': t.gross, 'Discount': t.discount, 'Tax': t.tax, 'Total': t.total },
    };
    await this.loadingService.run(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await write(rows, meta);
    });
  }

  private buildExportRows(): any[][] {
    const showStatus = !this.statusFilter();
    const header = ['SR#', 'Return Date', 'Customer', 'GST No', 'HSN CODE', 'Gross Amount', 'Discount Amount', 'Tax Amount',
      'Total Amount', 'Total Qty', 'Doc#', 'Doc. Date', 'Reference No.', ...(showStatus ? ['Status'] : [])];
    const body = this.rows().map((r) => [
      r.returnNo, r.returnDate, r.customer, r.gstNo, r.hsn,
      r.grossAmount.toFixed(2), r.discountAmount.toFixed(2), r.taxAmount.toFixed(2), r.totalAmount.toFixed(2), r.totalQty,
      r.docNo, r.docDate, r.referenceNo, ...(showStatus ? [r.status] : []),
    ]);
    const t = this.totals();
    const total = ['', 'Grand Total', '', '', '', t.gross.toFixed(2), t.discount.toFixed(2), t.tax.toFixed(2), t.total.toFixed(2), t.qty,
      '', '', '', ...(showStatus ? [''] : [])];
    return [header, ...body, total];
  }
}
