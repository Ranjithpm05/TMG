import { Component, ChangeDetectionStrategy, signal, inject, OnInit, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { InventoryItem } from '../../models/inventory.model';
import { SizePrice } from '../../models/design.model';
import { InventoryService } from '../../services/inventory.service';
import { DesignService } from '../../services/design.service';
import { LoadingService } from '../../services/loading.service';
import { exportRowsToExcel, exportRowsToPdf, printReportRows, type ExportMeta, type ExportRowOpts } from '../reports/report-export.util';
import Swal from 'sweetalert2';

const EXPORT_TITLE = 'Inventory';
const EXPORT_HEADERS = [
  'Style No', 'Color', 'Sleeve', 'Size', 'Barcode', 'Received', 'Stock', 'Damage',
  'Cost Price', 'MRP', 'WSP', 'Stock Value (Cost)', 'Stock Value (MRP)', 'Stock Value (WSP)', 'Last GRN',
];
const EXPORT_ROW_OPTS: ExportRowOpts = { isGrandTotalRow: (row) => row[0] === 'Grand Total' };

const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', '2XL', '3XL', '4XL', '5XL', '6XL', 'Free Size'];
const cmpText = (a: unknown, b: unknown) =>
  String(a ?? '').localeCompare(String(b ?? ''), undefined, { numeric: true, sensitivity: 'base' });
const sizeRank = (size: unknown) => {
  const i = SIZE_ORDER.indexOf(String(size ?? '').trim());
  return i === -1 ? SIZE_ORDER.length : i;
};

/** Inventory row with the prices the report shows (see InventoryComponent.rows). */
export type InventoryRow = InventoryItem & {
  /** Latest cost: the inventory record's own (set by GRN approval / Design Master cost edits), else Design Master. 0 = unknown. */
  cost: number;
  /** MRP from the latest GRN for this barcode, else Design Master. */
  mrp: number;
  damage: number;
  costValue: number;
  mrpValue: number;
  wspValue: number;
};

@Component({
  selector: 'app-inventory',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './inventory.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InventoryComponent implements OnInit {
  private inventoryService = inject(InventoryService);
  private designService = inject(DesignService);
  private loadingService = inject(LoadingService);

  inventory   = signal<InventoryItem[]>([]);
  sizeByBarcode = signal<Map<string, SizePrice>>(new Map());
  damageByInventoryId = signal<Map<string, number>>(new Map());
  isLoading = signal(true);
  searchTerm  = signal('');
  missingCostOnly = signal(false);
  currentPage = signal(1);
  itemsPerPage = signal(20);

  /** Every inventory record with cost / MRP resolved, ascending Style No → Colour → Sleeve → Size. */
  rows = computed<InventoryRow[]>(() => {
    const sizes = this.sizeByBarcode();
    const damage = this.damageByInventoryId();
    return this.inventory().map((i) => {
      const master = sizes.get(String(i.barcode ?? '').trim());
      const cost = (Number(i.costPrice) || 0) || (Number(master?.costPrice) || 0);
      const mrp = (Number(i.price) || 0) || (Number(master?.price) || 0);
      const stock = Number(i.currentStock) || 0;
      return {
        ...i, cost, mrp,
        damage: i.id ? damage.get(i.id) ?? 0 : 0,
        costValue: stock * cost,
        mrpValue: stock * mrp,
        wspValue: stock * (Number(i.WSP) || 0),
      };
    }).sort((a, b) => cmpText(a.styleNo, b.styleNo) || cmpText(a.color, b.color)
      || cmpText(a.sleeveType, b.sleeveType) || sizeRank(a.size) - sizeRank(b.size) || cmpText(a.size, b.size));
  });

  filteredInventory = computed(() => {
    const term = this.searchTerm().toLowerCase();
    let items = this.rows();
    if (this.missingCostOnly()) items = items.filter(i => !i.cost);
    if (!term) return items;
    return items.filter(i =>
      String(i.styleNo ?? '').toLowerCase().includes(term) ||
      String(i.color ?? '').toLowerCase().includes(term) ||
      String(i.barcode ?? '').toLowerCase().includes(term) ||
      String(i.size ?? '').toLowerCase().includes(term)
    );
  });

  totalPages = computed(() =>
    Math.max(1, Math.ceil(this.filteredInventory().length / this.itemsPerPage()))
  );

  paginatedInventory = computed(() => {
    const start = (this.currentPage() - 1) * this.itemsPerPage();
    return this.filteredInventory().slice(start, start + this.itemsPerPage());
  });

  totalStock = computed(() =>
    this.filteredInventory().reduce((s, i) => s + (Number(i.currentStock) || 0), 0)
  );
  totalDamage    = computed(() => this.filteredInventory().reduce((s, i) => s + i.damage, 0));
  /** Stock value at WSP (kept for the existing header/export figure). */
  totalValue     = computed(() => this.filteredInventory().reduce((s, i) => s + i.wspValue, 0));
  totalCostValue = computed(() => this.filteredInventory().reduce((s, i) => s + i.costValue, 0));
  totalMrpValue  = computed(() => this.filteredInventory().reduce((s, i) => s + i.mrpValue, 0));
  /** Records with stock but no cost price anywhere — their cost value counts as 0. */
  missingCostCount = computed(() => this.rows().filter(i => !i.cost && (Number(i.currentStock) || 0) !== 0).length);

  ngOnInit() {
    this.isLoading.set(true);
    // Always delta-sync on open (only changed docs are read): cost / MRP / stock
    // edited on another device since this session loaded must show here.
    this.inventoryService.invalidateCache();
    this.designService.markStale();

    this.inventoryService.getInventory().subscribe({
      next:  items => { this.inventory.set(items); this.isLoading.set(false); },
      error: ()    => { this.isLoading.set(false); }
    });
    this.designService.getDesigns().subscribe({
      next: designs => {
        const map = new Map<string, SizePrice>();
        for (const d of designs) for (const s of d.sizes ?? []) {
          const bc = String(s.BARCODE ?? '').trim();
          if (bc) map.set(bc, s);
        }
        this.sizeByBarcode.set(map);
      },
      error: () => { /* prices fall back to the inventory record's own */ }
    });
    this.inventoryService.getDamageQtyByInventoryId()
      .then(map => this.damageByInventoryId.set(map))
      .catch(err => console.warn('Inventory: damage stock could not be loaded', err));
  }

  onSearch(term: string) { this.searchTerm.set(term); this.currentPage.set(1); }
  toggleMissingCostOnly(value: boolean) { this.missingCostOnly.set(value); this.currentPage.set(1); }
  changePage(p: number)  { if (p >= 1 && p <= this.totalPages()) this.currentPage.set(p); }

  // Exports cover every row matching the current search, not just the visible page.
  async exportExcel(): Promise<void> {
    await this.runExport((rows) => exportRowsToExcel(rows, EXPORT_TITLE, this.filterSummary(), this.exportMeta()));
  }

  async exportPdf(): Promise<void> {
    await this.runExport((rows) => exportRowsToPdf(rows, EXPORT_TITLE, this.filterSummary(), EXPORT_ROW_OPTS, this.exportMeta()));
  }

  async printInventory(): Promise<void> {
    await this.runExport((rows) => printReportRows(rows, EXPORT_TITLE, this.filterSummary(), EXPORT_ROW_OPTS, this.exportMeta()));
  }

  private async runExport(fn: (rows: any[][]) => void | Promise<void>): Promise<void> {
    if (this.filteredInventory().length === 0) {
      Swal.fire({ icon: 'info', title: 'No Data', text: 'There are no inventory items to export.' });
      return;
    }
    const rows = this.buildExportRows();
    await this.loadingService.run(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await fn(rows);
    });
  }

  private buildExportRows(): any[][] {
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const body = this.filteredInventory().map(i => [
      i.styleNo ?? '', i.color ?? '', i.sleeveType ?? '', i.size ?? '', i.barcode ?? '',
      Number(i.totalReceived) || 0, Number(i.currentStock) || 0, i.damage,
      i.cost ? round2(i.cost) : '', round2(i.mrp), round2(Number(i.WSP) || 0),
      round2(i.costValue), round2(i.mrpValue), round2(i.wspValue), i.lastGrnNo || '',
    ]);
    const totalReceived = this.filteredInventory().reduce((s, i) => s + (Number(i.totalReceived) || 0), 0);
    const totalRow = ['Grand Total', '', '', '', '', totalReceived, this.totalStock(), this.totalDamage(), '', '', '',
      round2(this.totalCostValue()), round2(this.totalMrpValue()), round2(this.totalValue()), ''];
    return [EXPORT_HEADERS, ...body, totalRow];
  }

  private filterSummary(): string {
    const term = this.searchTerm().trim();
    const parts = [term ? `Search: "${term}"` : 'All items'];
    if (this.missingCostOnly()) parts.push('Missing cost price only');
    return parts.join(' · ');
  }

  private exportMeta(): ExportMeta {
    return {
      generatedAt: new Date(),
      summary: {
        'Items': this.filteredInventory().length,
        'Total Stock': this.totalStock(),
        'Damage Pcs': this.totalDamage(),
        'Stock Value (Cost)': this.totalCostValue().toFixed(2),
        'Stock Value (MRP)': this.totalMrpValue().toFixed(2),
        'Stock Value (WSP)': this.totalValue().toFixed(2),
      },
    };
  }
}
