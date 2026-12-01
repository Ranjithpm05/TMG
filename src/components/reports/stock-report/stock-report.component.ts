import { Component, ChangeDetectionStrategy, inject, computed, signal, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { toSignal } from '@angular/core/rxjs-interop';
import { catchError, of, tap } from 'rxjs';
import Swal from 'sweetalert2';

import { ReportStatusComponent } from '../report-status/report-status.component';
import { ReportPaginationComponent } from '../report-pagination/report-pagination.component';
import { LoadingService } from '../../../services/loading.service';
import { DesignService } from '../../../services/design.service';
import { InventoryService } from '../../../services/inventory.service';
import { InventoryItem } from '../../../models/inventory.model';
import { Design } from '../../../models/design.model';
import { exportRowsToExcel, exportRowsToPdf, printReportRows, type ExportMeta } from '../report-export.util';

type StockFormat = 'design' | 'value';

/** Format 2 — one row per item (barcode / size). */
export interface StockValueRow {
  key: string;
  barcode: string;
  group: string;
  description: string;
  styleNo: string;
  color: string;
  sleeveType: string;
  size: string;
  stockQty: number;
  mrp: number;
  costPrice: number;
  costAmount: number;
}

/** Format 1 — one row per Group + Description + Design + Shade + Sleeve, sizes as columns. */
export interface StockDesignRow {
  key: string;
  group: string;
  description: string;
  styleNo: string;
  color: string;
  sleeveType: string;
  qtyBySize: Record<string, number>;
  total: number;
}

const LETTER_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', '2XL', '3XL', '4XL', '5XL', '6XL', 'FREE SIZE'];

/** Numeric sizes ascending (28, 30 … 48), then letter sizes in garment order, then anything else A→Z. */
function compareSizes(a: string, b: string): number {
  const na = Number(a), nb = Number(b);
  const aNum = a.trim() !== '' && Number.isFinite(na), bNum = b.trim() !== '' && Number.isFinite(nb);
  if (aNum && bNum) return na - nb;
  if (aNum !== bNum) return aNum ? -1 : 1;
  const ia = LETTER_SIZES.indexOf(a.trim().toUpperCase()), ib = LETTER_SIZES.indexOf(b.trim().toUpperCase());
  if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  return a.localeCompare(b, undefined, { numeric: true });
}

const text = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
const norm = (v: unknown): string => text(v).toLowerCase();
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Short sleeve code used on the value report: Full → FS, Half → HS. */
function sleeveCode(sleeve: string): string {
  const s = sleeve.trim().toLowerCase();
  if (s === 'full' || s === 'fs' || s === 'f/s') return 'FS';
  if (s === 'half' || s === 'hs' || s === 'h/s') return 'HS';
  return sleeve.trim();
}

/** Full sleeve name used on the design-wise report: FS → Full, HS → Half. */
function sleeveName(sleeve: string): string {
  const code = sleeveCode(sleeve);
  if (code === 'FS') return 'Full';
  if (code === 'HS') return 'Half';
  return sleeve.trim();
}

/**
 * Current stock in two layouts:
 *  - Design wise: Group / Description / Design / Shade / Sleeve with one column per size and a Total.
 *  - Value: one row per item (EAN) with Stock Qty, MRP, Cost Price and Cost Amount (= Stock Qty × Cost Price).
 *
 * Stock is inventory.currentStock (the same figure as the Inventory screen).
 * MRP and cost price come from the inventory record (set by the latest GRN /
 * Design Master cost edit), falling back to the Design Master size entry with
 * the same barcode. Fabric Description is the Design Master size entry's
 * fabricType, falling back to the inventory record's.
 */
@Component({
  selector: 'app-stock-report',
  standalone: true,
  imports: [CommonModule, FormsModule, ReportStatusComponent, ReportPaginationComponent],
  templateUrl: './stock-report.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StockReportComponent {
  private readonly designService = inject(DesignService);
  private readonly inventoryService = inject(InventoryService);
  private readonly loadingService = inject(LoadingService);

  // Opening the report delta-syncs stock and costs edited on other devices
  // (only changed docs are read) instead of showing this session's old copy.
  private readonly refreshed = (this.designService.markStale(), this.inventoryService.invalidateCache(), true);

  // ── Data ──────────────────────────────────────────────────────────────
  protected readonly isLoadingInventory = signal(true);
  protected readonly isLoadingDesigns = signal(true);
  protected readonly error = signal<string | null>(null);

  private readonly inventory = toSignal(
    this.inventoryService.getInventory().pipe(
      tap(() => this.isLoadingInventory.set(false)),
      catchError((err) => {
        console.error('Stock report: failed to load inventory', err);
        this.error.set('Unable to load inventory. Please try again.');
        this.isLoadingInventory.set(false);
        return of([] as InventoryItem[]);
      })
    ),
    { initialValue: [] as InventoryItem[] }
  );

  private readonly designs = toSignal(
    this.designService.getDesigns().pipe(
      tap(() => this.isLoadingDesigns.set(false)),
      catchError((err) => {
        console.error('Stock report: failed to load Design Master', err);
        // Not fatal — the report still works from inventory data alone.
        this.isLoadingDesigns.set(false);
        return of([] as Design[]);
      })
    ),
    { initialValue: [] as Design[] }
  );

  protected readonly isLoading = computed(() => this.isLoadingInventory() || this.isLoadingDesigns());

  /** The inventory stream errored and completed — reloading the screen is the simplest clean re-subscribe. */
  protected retry(): void {
    location.reload();
  }

  // ── Filters (instant, no re-query) ────────────────────────────────────
  protected readonly format = signal<StockFormat>('design');
  protected readonly groupFilter = signal('');
  protected readonly search = signal('');
  protected readonly includeZero = signal(false);

  /** Design Master size entry by barcode — for MRP / cost / fabric fallback. */
  private readonly designByBarcode = computed(() => {
    const map = new Map<string, { mrp: number; costPrice: number; fabric: string; group: string }>();
    for (const d of this.designs()) {
      for (const s of d.sizes ?? []) {
        const barcode = norm(s.BARCODE);
        if (!barcode || map.has(barcode)) continue;
        map.set(barcode, {
          mrp: Number(s.price) || 0,
          costPrice: Number(s.costPrice) || 0,
          fabric: text(s.fabricType),
          group: text(d.group),
        });
      }
    }
    return map;
  });

  /** All items, one per barcode (inventory records of the same barcode are summed). */
  private readonly allValueRows = computed<StockValueRow[]>(() => {
    const byBarcode = this.designByBarcode();
    const rows = new Map<string, StockValueRow>();
    for (const inv of this.inventory()) {
      const styleNo = text(inv.styleNo);
      if (!styleNo) continue;
      const barcode = text(inv.barcode);
      const key = barcode ? norm(barcode) : [styleNo, inv.color, inv.sleeveType, inv.size].map(norm).join('|');
      const dm = barcode ? byBarcode.get(norm(barcode)) : undefined;
      let row = rows.get(key);
      if (!row) {
        row = {
          key, barcode, styleNo,
          group: text(inv.group) || dm?.group || '',
          description: dm?.fabric || text(inv.fabricType),
          color: text(inv.color),
          sleeveType: text(inv.sleeveType),
          size: text(inv.size),
          stockQty: 0,
          mrp: Number(inv.price) || dm?.mrp || 0,
          costPrice: Number(inv.costPrice) || dm?.costPrice || 0,
          costAmount: 0,
        };
        rows.set(key, row);
      }
      row.stockQty += Number(inv.currentStock) || 0;
    }
    for (const row of rows.values()) row.costAmount = round2(row.stockQty * row.costPrice);
    return [...rows.values()];
  });

  protected readonly groupOptions = computed(() =>
    [...new Set(this.allValueRows().map((r) => r.group).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  );

  private readonly filteredValueRows = computed<StockValueRow[]>(() => {
    const group = norm(this.groupFilter());
    const q = norm(this.search());
    const includeZero = this.includeZero();
    return this.allValueRows()
      .filter((r) => (includeZero || r.stockQty !== 0)
        && (!group || norm(r.group) === group)
        && (!q || [r.barcode, r.styleNo, r.color, r.description, r.group].some((v) => norm(v).includes(q))))
      .sort((a, b) =>
        a.group.localeCompare(b.group)
        || a.description.localeCompare(b.description)
        || a.styleNo.localeCompare(b.styleNo, undefined, { numeric: true })
        || a.color.localeCompare(b.color, undefined, { numeric: true })
        || sleeveCode(a.sleeveType).localeCompare(sleeveCode(b.sleeveType))
        || compareSizes(a.size, b.size));
  });

  protected readonly valueRows = this.filteredValueRows;

  protected readonly valueTotals = computed(() => {
    let qty = 0, amount = 0;
    for (const r of this.valueRows()) { qty += r.stockQty; amount += r.costAmount; }
    return { items: this.valueRows().length, qty, amount: round2(amount) };
  });

  protected readonly designRows = computed<StockDesignRow[]>(() => {
    const rows = new Map<string, StockDesignRow>();
    for (const r of this.filteredValueRows()) {
      const key = [r.group, r.description, r.styleNo, r.color, sleeveCode(r.sleeveType)].map(norm).join('|');
      let row = rows.get(key);
      if (!row) {
        row = { key, group: r.group, description: r.description, styleNo: r.styleNo, color: r.color, sleeveType: r.sleeveType, qtyBySize: {}, total: 0 };
        rows.set(key, row);
      }
      const size = r.size || '-';
      row.qtyBySize[size] = (row.qtyBySize[size] ?? 0) + r.stockQty;
      row.total += r.stockQty;
    }
    // Same order as the value rows they were built from (Map keeps insertion order).
    return [...rows.values()].filter((r) => this.includeZero() || Object.values(r.qtyBySize).some((q) => q !== 0));
  });

  /** Size columns of the design-wise layout — only sizes present in the listed rows. */
  protected readonly sizeColumns = computed(() => {
    const sizes = new Set<string>();
    for (const r of this.designRows()) for (const s of Object.keys(r.qtyBySize)) sizes.add(s);
    return [...sizes].sort(compareSizes);
  });

  protected readonly designTotals = computed(() => {
    const bySize: Record<string, number> = {};
    let total = 0;
    for (const r of this.designRows()) {
      for (const [size, qty] of Object.entries(r.qtyBySize)) bySize[size] = (bySize[size] ?? 0) + qty;
      total += r.total;
    }
    return { bySize, total, designs: this.designRows().length };
  });

  // ── Pagination ────────────────────────────────────────────────────────
  protected readonly pageSize = signal(50);
  protected readonly currentPage = signal(1);

  private readonly resetPageOnChange = effect(() => {
    this.format();
    this.filteredValueRows();
    this.currentPage.set(1);
  });

  protected readonly pagedDesignRows = computed(() => this.slicePage(this.designRows()));
  protected readonly pagedValueRows = computed(() => this.slicePage(this.valueRows()));

  private slicePage<T>(rows: T[]): T[] {
    const size = this.pageSize();
    const totalPages = Math.max(1, Math.ceil(rows.length / size));
    const page = Math.min(this.currentPage(), totalPages);
    return rows.slice((page - 1) * size, page * size);
  }

  protected setPageSize(size: number): void {
    this.pageSize.set(size);
    this.currentPage.set(1);
  }

  // ── Display helpers ───────────────────────────────────────────────────
  protected sleeveName = sleeveName;
  protected sleeveCode = sleeveCode;
  protected shade(color: string): string {
    return color || '-';
  }

  protected reportTitle(): string {
    return this.format() === 'design' ? 'Stock Report - Design wise' : 'Stock Report - Value';
  }

  protected filterSummary(): string {
    const parts = [`As on ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' })}`];
    if (this.groupFilter()) parts.push(`Group: ${this.groupFilter()}`);
    if (this.search().trim()) parts.push(`Search: ${this.search().trim()}`);
    parts.push(this.includeZero() ? 'Including zero stock' : 'Items with stock only');
    return parts.join('  ·  ');
  }

  // ── Export / print ────────────────────────────────────────────────────
  async exportExcel(): Promise<void> {
    await this.runExport((rows, meta) => exportRowsToExcel(rows, this.reportTitle(), this.filterSummary(), meta));
  }

  async exportPdf(): Promise<void> {
    await this.runExport((rows, meta) => exportRowsToPdf(rows, this.reportTitle(), this.filterSummary(), undefined, meta));
  }

  async printReport(): Promise<void> {
    await this.runExport(async (rows, meta) => printReportRows(rows, this.reportTitle(), this.filterSummary(), undefined, meta));
  }

  private async runExport(write: (rows: any[][], meta: ExportMeta) => Promise<void>): Promise<void> {
    const rows = this.format() === 'design' ? this.buildDesignExportRows() : this.buildValueExportRows();
    if (rows.length <= 2) {
      Swal.fire({ icon: 'info', title: 'No Data', text: 'There is no stock to export for the current filters.' });
      return;
    }
    const meta: ExportMeta = this.format() === 'design'
      ? { generatedAt: new Date(), summary: { 'Designs': this.designTotals().designs, 'Total Qty': this.designTotals().total } }
      : { generatedAt: new Date(), summary: { 'Items': this.valueTotals().items, 'Stock Qty': this.valueTotals().qty, 'Cost Amount': this.valueTotals().amount } };
    await this.loadingService.run(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await write(rows, meta);
    });
  }

  private buildDesignExportRows(): any[][] {
    const sizes = this.sizeColumns();
    const header = ['Group', 'Description', 'Design', 'Shade', 'SleeveType', ...sizes, 'Total'];
    const body = this.designRows().map((r) => [
      r.group, r.description, r.styleNo, this.shade(r.color), sleeveName(r.sleeveType),
      ...sizes.map((s) => (r.qtyBySize[s] ? r.qtyBySize[s] : '')),
      r.total,
    ]);
    const t = this.designTotals();
    const total = ['', 'Grand Total', '', '', '', ...sizes.map((s) => t.bySize[s] || ''), t.total];
    return [header, ...body, total];
  }

  private buildValueExportRows(): any[][] {
    const header = ['EAN', 'Group', 'Fabric Description', 'Styleno', 'Color', 'Sleevetype', 'Size', 'Stock Qty', 'MRP', 'Cost Price', 'Cost Amount'];
    const body = this.valueRows().map((r) => [
      r.barcode, r.group, r.description, r.styleNo, this.shade(r.color), sleeveCode(r.sleeveType), r.size,
      r.stockQty, r.mrp, r.costPrice, r.costAmount,
    ]);
    const t = this.valueTotals();
    const total = ['', 'Grand Total', '', '', '', '', '', t.qty, '', '', t.amount];
    return [header, ...body, total];
  }
}
