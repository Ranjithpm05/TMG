import { Component, ChangeDetectionStrategy, inject, computed, signal, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, distinctUntilChanged, from, map, of, switchMap } from 'rxjs';
import Swal from 'sweetalert2';

import { ReportsDataService } from '../reports-data.service';
import { ReportCalcService } from '../report-calc.service';
import { loadPickedQty, matchPickedToFulfillments } from '../picked-qty.util';
import { ReportFilterBarComponent } from '../report-filter-bar/report-filter-bar.component';
import { ReportSummaryCardsComponent } from '../report-summary-cards/report-summary-cards.component';
import { ReportStatusComponent } from '../report-status/report-status.component';
import { ReportPaginationComponent } from '../report-pagination/report-pagination.component';
import { exportRowsToExcel, exportRowsToPdf, printReportRows, type ExportMeta } from '../report-export.util';
import { LoadingService } from '../../../services/loading.service';
import { PickListService } from '../../../services/pick-list.service';
import {
  ITEM_STATUSES, buildItemStatusRows, matchesOrderSearch, sumItemStatusRows,
  type ItemStatus, type ItemStatusRow, type OrderInfo, type RowLevel,
} from './order-item-status.engine';

const REPORT_TITLE = 'Sales Order Item-wise Status Report';

@Component({
  selector: 'app-sales-order-item-status-report',
  standalone: true,
  imports: [CommonModule, FormsModule, ReportFilterBarComponent, ReportSummaryCardsComponent, ReportStatusComponent, ReportPaginationComponent],
  providers: [ReportsDataService, ReportCalcService],
  templateUrl: './sales-order-item-status-report.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SalesOrderItemStatusReportComponent {
  protected readonly reportTitle = REPORT_TITLE;
  protected readonly itemStatuses = ITEM_STATUSES;
  private readonly data = inject(ReportsDataService);
  private readonly calc = inject(ReportCalcService);
  private readonly pickListService = inject(PickListService);
  private readonly loadingService = inject(LoadingService);

  // ── Local (instant, no re-query) filters ───────────────────────────────
  protected readonly orderSearch = signal('');
  protected readonly statusFilter = signal<'' | ItemStatus>('');
  protected readonly rowLevel = signal<RowLevel>('item');

  // ── Picked qty ─────────────────────────────────────────────────────────
  private readonly pickedRetry = signal(0);
  // Null while orders are loading — filteredOrders() is still the previous range then.
  private readonly pickedTriggerKey = computed<string | null>(() => {
    if (this.data.isLoadingOrders()) return null;
    const ids = [...new Set(this.data.filteredOrders().map((o) => o.id).filter(Boolean))].sort();
    return `${this.pickedRetry()}|${ids.join(',')}`;
  });

  private readonly pickedResult = toSignal(
    toObservable(this.pickedTriggerKey).pipe(
      distinctUntilChanged(),
      switchMap((key) => {
        if (key === null) return of(null);
        const ids = key.slice(key.indexOf('|') + 1).split(',').filter(Boolean);
        if (!ids.length) return of({ key, picked: new Map<string, number>(), error: null });
        return from(loadPickedQty(this.pickListService, ids)).pipe(
          map((picked) => ({ key, picked, error: null })),
          catchError((err) => {
            console.error('Sales Order Item-wise Status: failed to load pick lists', err);
            return of({ key, picked: new Map<string, number>(), error: 'Unable to load pick list data. Please try again.' });
          })
        );
      })
    ),
    { initialValue: null }
  );

  // The async result can lag a filter change by a render, so it only counts
  // once it is for exactly the current orders.
  private readonly isPickedReady = computed(() => {
    const key = this.pickedTriggerKey();
    return key !== null && this.pickedResult()?.key === key;
  });

  protected readonly isLoading = computed(() =>
    this.data.isLoadingOrders() || this.calc.isLoadingDispatch() || !this.isPickedReady()
  );
  protected readonly error = computed(() =>
    this.data.ordersError() || this.calc.dispatchError() || (this.isPickedReady() ? this.pickedResult()?.error ?? null : null)
  );

  protected retry(): void {
    this.data.retryOrders();
    this.calc.retryDispatch();
    this.pickedRetry.update((n) => n + 1);
  }

  // ── Rows ───────────────────────────────────────────────────────────────
  private readonly allRows = computed<ItemStatusRow[]>(() => {
    if (this.isLoading()) return [];
    const orders = new Map<string, OrderInfo>(this.data.filteredOrders().map((o) => [o.id, {
      poNumber: this.data.toText(o.poNumber),
      orderDate: this.toDate(o.createdAt),
      deliveryDate: this.data.toText(o.deliveryDate),
    }] as const));
    const fulfillments = this.calc.skuFulfillments();
    const picked = matchPickedToFulfillments(fulfillments, this.pickedResult()?.picked ?? new Map<string, number>());
    return buildItemStatusRows(fulfillments, picked, (id) => orders.get(id), this.rowLevel());
  });

  private readonly searchedRows = computed(() => this.allRows().filter((row) => matchesOrderSearch(row, this.orderSearch())));

  /** Row count per status, shown in the Item Status dropdown. */
  protected readonly statusCounts = computed(() => {
    const counts = Object.fromEntries(ITEM_STATUSES.map((s) => [s, 0])) as Record<ItemStatus, number>;
    for (const row of this.searchedRows()) counts[row.status] += 1;
    return counts;
  });

  protected readonly rows = computed(() => {
    const status = this.statusFilter();
    return status ? this.searchedRows().filter((row) => row.status === status) : this.searchedRows();
  });

  protected readonly grandTotal = computed(() => sumItemStatusRows(this.rows()));

  // ── Paging ─────────────────────────────────────────────────────────────
  protected readonly pageSize = signal(25);
  protected readonly currentPage = signal(1);

  private readonly resetPageOnRowsChange = effect(() => {
    this.rows();
    this.currentPage.set(1);
  });

  protected readonly pagedRows = computed(() => {
    const start = (this.currentPage() - 1) * this.pageSize();
    return this.rows().slice(start, start + this.pageSize());
  });

  protected setPageSize(size: number): void {
    this.pageSize.set(size);
    this.currentPage.set(1);
  }

  protected clearLocalFilters(): void {
    this.orderSearch.set('');
    this.statusFilter.set('');
  }

  // ── Display ────────────────────────────────────────────────────────────
  protected filterSummary(): string {
    const parts = [this.data.filterSummary()];
    if (this.orderSearch().trim()) parts.push(`Order/PO No: ${this.orderSearch().trim()}`);
    parts.push(`Item Status: ${this.statusFilter() || 'All'}`);
    return parts.join('  ·  ');
  }

  protected sizeHeader(): string {
    return this.rowLevel() === 'size' ? 'Size' : 'Sizes (Order Qty)';
  }

  protected formatDate(value: Date | string | null): string {
    const date = this.toDate(value);
    if (!date) return typeof value === 'string' && value ? value : '-';
    return date.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  protected statusBadgeClass(status: ItemStatus): string {
    switch (status) {
      case 'Dispatched': return 'bg-emerald-100 text-emerald-800';
      case 'Partially Dispatched': return 'bg-blue-100 text-blue-800';
      case 'Picked': return 'bg-teal-100 text-teal-800';
      case 'Partially Picked': return 'bg-amber-100 text-amber-800';
      case 'Extra Item': return 'bg-purple-100 text-purple-800';
      default: return 'bg-rose-100 text-rose-800';
    }
  }

  // ── Export ─────────────────────────────────────────────────────────────
  protected exportExcel(): Promise<void> {
    return this.runExport(() => exportRowsToExcel(this.buildExcelRows(), REPORT_TITLE, this.filterSummary(), this.exportMeta()));
  }

  protected exportPdf(): Promise<void> {
    // One weight per buildPageRows() column.
    const columnWeights = [8, 25, 17, 17, 31, 17, 18, 13, 29, 12, 12, 18, 11, 14, 20, 19];
    return this.runExport(() => exportRowsToPdf(this.buildPageRows(), REPORT_TITLE, this.filterSummary(), { columnWeights }, this.exportMeta()));
  }

  protected printReport(): Promise<void> {
    return this.runExport(async () => printReportRows(this.buildPageRows(), REPORT_TITLE, this.filterSummary(), undefined, this.exportMeta()));
  }

  private async runExport(action: () => Promise<void>): Promise<void> {
    if (!this.rows().length) {
      Swal.fire({ icon: 'info', title: 'No Data', text: 'There is no data for the current filters.' });
      return;
    }
    await this.loadingService.run(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await action();
    });
  }

  private exportMeta(): ExportMeta {
    const t = this.grandTotal();
    return {
      generatedAt: new Date(),
      summary: {
        'Order Qty': t.orderQty, 'Picked Qty': t.pickedQty, 'Dispatched Qty': t.dispatchedQty,
        'Extra Qty': t.extraQty, 'Pending Qty': t.pendingQty,
      },
    };
  }

  /** Excel: every column. */
  private buildExcelRows(): any[][] {
    const t = this.grandTotal();
    return [
      ['#', 'Sales Order No', 'SO Date', 'PO No', 'Delivery Date', 'Customer', 'Agent', 'Style No', 'Product', 'Color', 'Sleeve', this.sizeHeader(),
        'Order Qty', 'Picked Qty', 'Dispatched Qty', 'Extra Qty', 'Pending Qty', 'Last DC No', 'Last DC Date', 'Item Status'],
      ...this.rows().map((r, i) => [
        i + 1, r.salesNo, this.formatDate(r.orderDate), r.poNumber || '-', this.formatDate(r.deliveryDate), r.clientName, r.agentName,
        r.styleNo, r.group, r.color || '-', r.sleeveType || '-', r.sizeText,
        r.orderQty, r.pickedQty, r.dispatchedQty, r.extraQty, r.pendingQty, r.lastDcNo || '-', this.formatDate(r.lastDcDate), r.status,
      ]),
      ['', 'Grand Total', '', '', '', '', '', '', '', '', '', '', t.orderQty, t.pickedQty, t.dispatchedQty, t.extraQty, t.pendingQty, '', '', ''],
    ];
  }

  /** PDF / print: PO No, Agent, Product and Last DC Date are left out so the table fits a landscape A4 page. */
  private buildPageRows(): any[][] {
    const t = this.grandTotal();
    return [
      ['#', 'Sales Order No', 'SO Date', 'Delivery Date', 'Customer', 'Style No', 'Color', 'Sleeve', this.sizeHeader(),
        'Order', 'Picked', 'Dispatched', 'Extra', 'Pending', 'Last DC No', 'Item Status'],
      ...this.rows().map((r, i) => [
        i + 1, r.salesNo, this.formatDate(r.orderDate), this.formatDate(r.deliveryDate), r.clientName, r.styleNo, r.color || '-', r.sleeveType || '-', r.sizeText,
        r.orderQty, r.pickedQty, r.dispatchedQty, r.extraQty, r.pendingQty, r.lastDcNo || '-', r.status,
      ]),
      ['', 'Grand Total', '', '', '', '', '', '', '', t.orderQty, t.pickedQty, t.dispatchedQty, t.extraQty, t.pendingQty, '', ''],
    ];
  }

  private toDate(raw: any): Date | null {
    if (!raw) return null;
    try {
      const date = raw?.toDate ? raw.toDate() : new Date(raw?.seconds ? raw.seconds * 1000 : raw);
      return Number.isNaN(date.getTime()) ? null : date;
    } catch {
      return null;
    }
  }
}
