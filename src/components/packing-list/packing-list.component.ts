import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { firstValueFrom, Subscription } from 'rxjs';
import Swal from 'sweetalert2';
import { PickList, PickListLine } from '../../models/pick-list.model';
import { PackingCarton, PackingList, PackingListLine, PackingPartyProgress } from '../../models/packing-list.model';
import { DCDelivery, DCItem, DeliveryChallan } from '../../models/delivery-challan.model';
import { PickListService } from '../../services/pick-list.service';
import { PackingListService } from '../../services/packing-list.service';
import { ClientService } from '../../services/client.service';
import { Transport } from '../../models/transport.model';
import { TransportService } from '../../services/transport.service';
import { DeleteDCError, DeleteDCResult, DeliveryChallanService } from '../../services/delivery-challan.service';
import { SalesOrderService } from '../../services/sales-order.service';
import { Invoice } from '../../models/invoice.model';
import { FREIGHT_SAC, resolveHsnCode } from '../../models/hsn-code.model';
import { InvoiceService } from '../../services/invoice.service';
import { CompanySettingsService } from '../../services/company-settings.service';
import { resolveGstPlaceOfSupply } from '../../services/gst-state.util';
import { LrEntryService } from '../../services/lr-entry.service';
import { InventoryService } from '../../services/inventory.service';
import { DesignService } from '../../services/design.service';
import { LoadingService } from '../../services/loading.service';
import { priceAfterMargin } from '../../services/pricing.util';
import {
  BulkFlowError,
  DcPricingInput,
  dcDiscountSummary,
  dcHasPricingOverride,
  dcPricingFields,
  dcUnitPrice,
  invoiceUnitPrice,
  parseDcPricingInput,
  resolveInvoiceDiscountPct,
} from '../../services/bulk-flow.engine';
import { compareInvoiceItemsForPrint } from '../../services/einvoice-ewb.engine';
import { QzTrayService } from '../../services/qz-tray.service';
import { getStageBadgeClass, getStageStatusLabel } from '../../services/document-stage.util';
import { fetchLogoDataUri } from '../../services/company-logo.util';
import { IncrementalList } from '../../services/incremental-list.util';
import { BulkPackingComponent } from './bulk-packing.component';
import { ScreenNavigationService } from '../../services/screen-navigation.service';
import {
  DC_DELIVERY_STATUS_LABEL,
  DCDeliverySummary,
  DeliveryExcelBarcodeInfo,
  DeliveryExcelResult,
  buildDeliveryExcelTemplateRows,
  deliveryExcelBarcodes,
  parseDeliveryExcel,
  ItemSizeQty,
  buildDeliveryItems,
  dcWithItems,
  effectiveDeliveries,
  hasPartialDeliveries,
  isUndeliveredDC,
  summarizeDCDelivery,
  validateDeliveryQty,
} from '../../services/dc-delivery.util';
import {
  BoxLabelPrinterSettings,
  buildBoxLabelZplBatch,
  cartonLabelQty,
  loadBoxLabelSettings,
  saveBoxLabelSettings,
} from '../../services/box-label-zpl.util';
import {
  MrpLabelData,
  MrpLabelLookup,
  MrpLabelPreviewImages,
  MrpLabelPrinterSettings,
  buildMrpLabelDataForLines,
  buildMrpLabelZpl,
  buildMrpLabelZplBatch,
  loadMrpLabelSettings,
  mrpForLine,
  mrpLabelDataForLine,
  renderMrpLabelPreview,
  saveMrpLabelSettings,
} from '../../services/mrp-label-zpl.util';

type ViewMode = 'list' | 'view' | 'live-pack' | 'bulk-pack' | 'combine' | 'multi-invoice' | 'box-label-print' | 'mrp-label-print';

const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', '2XL', '3XL', '4XL', '5XL', '6XL', 'Free Size'];

function rankSizeLabel(size: string): number {
  const idx = SIZE_ORDER.indexOf(size);
  if (idx !== -1) return idx;
  const n = parseInt(size, 10);
  return isNaN(n) ? 9999 : 1000 + n;
}

const cmpText = (a: string | undefined, b: string | undefined) =>
  String(a ?? '').localeCompare(String(b ?? ''), undefined, { numeric: true, sensitivity: 'base' });

/** Design-wise ascending: Style No → Colour → Sleeve → Size (garment size order). */
function compareDesignOrder(
  a: { styleNo?: string; color?: string; sleeveType?: string; size?: string },
  b: { styleNo?: string; color?: string; sleeveType?: string; size?: string },
): number {
  return cmpText(a.styleNo, b.styleNo)
    || cmpText(a.color, b.color)
    || cmpText(a.sleeveType, b.sleeveType)
    || (rankSizeLabel(String(a.size ?? '')) - rankSizeLabel(String(b.size ?? '')))
    || cmpText(a.size, b.size);
}

/** Extra Order part of a line's requiredQty — see PackingListLine.extraQty. */
function packingLineExtraQty(line: PackingListLine): number {
  const required = Math.max(0, Number(line.requiredQty) || 0);
  let extra = 0;
  if (line.extraQty != null) {
    extra = Number(line.extraQty) || 0;
  } else if ((line.sources ?? []).length) {
    // Older lines: Party-wise additional Pick List lines have "ADD-" ids
    // (PickListService — barcode scanned that was not on the Sales Order).
    extra = line.sources!.filter((s) => s.pickListLineId.startsWith('ADD-')).reduce((sum, s) => sum + s.qty, 0);
  } else if (!line.pickListLineId || line.pickListLineId.startsWith('ADD-')) {
    // Hand-added line (addPackingListLine) or a single additional source.
    extra = required;
  }
  return Math.min(required, Math.max(0, extra));
}

// Checking screen: ONE row per design/colour/sleeve/size — the Sales Order
// line and any Extra Order line(s) of the same item are merged instead of
// showing as two split rows. Ticking the row packs every underlying line.
export interface PackingCheckRow {
  key: string;
  styleNo: string;
  color: string;
  partName: string;
  size: string;
  sleeveType: string;
  lines: PackingListLine[];
  requiredQty: number;
  packedQty: number;
  orderQty: number;
  extraQty: number;
  isPacked: boolean;
  cartonNos: string[];
}

// Whole-packing-list one-screen summary: rows = design/colour/sleeve,
// columns = sizes, with Order / Extra / Total / Packed totals.
export interface PackingCheckSummaryRow {
  key: string;
  styleNo: string;
  color: string;
  sleeveType: string;
  partName: string;
  bySize: Record<string, { required: number; packed: number }>;
  orderQty: number;
  extraQty: number;
  requiredQty: number;
  packedQty: number;
}

export interface PackingCheckSummary {
  sizes: string[];
  rows: PackingCheckSummaryRow[];
  sizeTotals: Record<string, { required: number; packed: number }>;
  orderQty: number;
  extraQty: number;
  requiredQty: number;
  packedQty: number;
}

type DcListFilter = 'all' | 'pending' | 'open' | 'partial' | 'delivered' | 'closed' | 'not-invoiced';

// One partial/balance delivery being invoiced — collected by
// openDeliveryDialog() and handed to generateInvoice(), which bills just this
// qty via InvoiceService.createDeliveryInvoice().
interface PendingDelivery {
  dc: DeliveryChallan;
  requested: ItemSizeQty;
  deliveryDate: Date;
  boxCount: number;
  remarks: string;
}

@Component({
  selector: 'app-packing-list',
  standalone: true,
  imports: [CommonModule, FormsModule, BulkPackingComponent],
  templateUrl: './packing-list.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PackingListComponent implements OnInit, OnDestroy {
  private pickListService = inject(PickListService);
  private packingListService = inject(PackingListService);
  private clientService = inject(ClientService);
  private transportService = inject(TransportService);
  private dcService = inject(DeliveryChallanService);
  private salesOrderService = inject(SalesOrderService);
  private invoiceService = inject(InvoiceService);
  private companySettingsService = inject(CompanySettingsService);
  private lrEntryService = inject(LrEntryService);
  private inventoryService = inject(InventoryService);
  private designService = inject(DesignService);
  private loadingService = inject(LoadingService);
  private qzTrayService = inject(QzTrayService);
  private sanitizer = inject(DomSanitizer);
  private screenNavigation = inject(ScreenNavigationService);
  private subscriptions: Subscription[] = [];

  // ─── Navigation ────────────────────────────────────────────────────────────
  mode = signal<ViewMode>('list');
  // Mode to restore to when leaving box-label-print/mrp-label-print — those
  // screens can be opened from 'list', 'live-pack', or 'view', so closing
  // them can't hardcode a single destination.
  labelPrintReturnMode = signal<ViewMode>('list');
  listTab = signal<'ready' | 'packing' | 'dc-history' | 'invoices'>('ready');
  searchTerm = signal('');

  // ─── Invoices tab filters (date range + client) ────────────────────────────
  invoiceFilterFromDate = signal<string>('');
  invoiceFilterToDate = signal<string>('');
  invoiceFilterClientId = signal<string>('');

  // ─── Data ──────────────────────────────────────────────────────────────────
  pickLists = signal<PickList[]>([]);
  packingLists = signal<PackingList[]>([]);
  deliveryChallans = signal<DeliveryChallan[]>([]);

  // ─── View state ────────────────────────────────────────────────────────────
  viewPackingList = signal<PackingList | null>(null);
  viewLines = signal<PackingListLine[]>([]);

  // ─── Live-pack state ───────────────────────────────────────────────────────
  livePackingList = signal<PackingList | null>(null);
  liveLines = signal<PackingListLine[]>([]);
  liveMrpByBarcode = signal<Map<string, number>>(new Map());

  isLoading = signal(true);
  isSubmitting = signal(false);
  isSealingCarton = signal(false);
  isGenerating = signal(false);
  isGeneratingDC = signal(false);
  packFeedback = signal<'idle' | 'success' | 'error'>('idle');
  scannerMessage = signal('Scan carton box no to begin packing.');

  cartonInput = signal('');
  activeCartonNo = signal('');
  barcodeInput = signal('');
  scanQty = signal(1);

  showCartons = signal(true);
  showPackingLines = signal(true);
  activePartyId = signal('');
  currentCustomerIndex = signal(0);

  agentName = signal('');
  // Transport Master selection for Dispatch Info — transport holds the
  // transporter's name (kept for backward compatibility with older
  // free-text values), transportId/transportAddress/transportGstNo are
  // looked up from Transport Master when a transport is selected and carry
  // through to the DC and Invoice generated from this Packing List.
  transports = signal<Transport[]>([]);
  transport = signal('');
  transportId = signal('');
  transportAddress = signal('');
  transportGstNo = signal('');
  // True once the user picks "-- Select --" over a transport (self/door delivery).
  transportCleared = signal(false);
  isSavingDispatchInfo = signal(false);

  packingInProgress = signal<string[]>([]);
  activeBoxNo = signal('');
  boxInput = signal('');
  invoices = signal<Invoice[]>([]);
  isGeneratingInvoice = signal(false);

  // ─── Combine (multiple Pick Lists → one Packing List) ─────────────────────
  combineClientId = signal<string | null>(null);
  selectedPickListIdsForCombine = signal<Set<string>>(new Set());

  // ─── Multi-invoice (multiple DCs → one Invoice) ────────────────────────────
  multiInvoiceClientId = signal<string | null>(null);
  selectedDcIdsForInvoice = signal<Set<string>>(new Set());

  // ─── Box Label print (QZ Tray + ZPL thermal printing) ──────────────────────
  boxLabelPackingList = signal<PackingList | null>(null);
  boxLabelDc = signal<DeliveryChallan | null>(null);
  boxLabelSettings = signal<BoxLabelPrinterSettings>(loadBoxLabelSettings());
  boxLabelPrinters = signal<string[]>([]);
  boxLabelSelected = signal<Set<number>>(new Set());
  boxLabelPreviewIndex = signal(0);
  isDetectingBoxLabelPrinters = signal(false);
  isPrintingBoxLabels = signal(false);
  boxLabelQzStatus = signal<'unknown' | 'connected' | 'error'>('unknown');
  boxLabelQzError = signal('');

  // ─── MRP Label print (QZ Tray + ZPL thermal printing, one label per piece) ─
  // Sourced from the Packing List's own lines/requiredQty, NOT cartons — a
  // garment's MRP tag doesn't depend on which box it lands in, so this must
  // work as soon as a Packing List is generated, whether or not packing
  // (carton creation) has started yet. See closeMrpLabelPrintModal/
  // printMrpLabels below for why cartons play no part in this feature.
  mrpLabelPackingList = signal<PackingList | null>(null);
  mrpLabelLines = signal<PackingListLine[]>([]);
  mrpLabelSettings = signal<MrpLabelPrinterSettings>(loadMrpLabelSettings());
  mrpLabelPrinters = signal<string[]>([]);
  mrpLabelSelected = signal<Set<number>>(new Set());
  mrpLabelPreviewLineIndex = signal(0);
  mrpLabelPreviewView = signal<'readable' | 'printer'>('readable');
  mrpLabelMrpLookup = signal<MrpLabelLookup>({ byBarcode: new Map(), byStyleColorSize: new Map() });
  isDetectingMrpLabelPrinters = signal(false);
  isPrintingMrpLabels = signal(false);
  mrpLabelQzStatus = signal<'unknown' | 'connected' | 'error'>('unknown');
  mrpLabelQzError = signal('');

  mrpLabelPreviewLine = computed<PackingListLine | null>(() => {
    const lines = this.mrpLabelLines();
    if (!lines.length) return null;
    const idx = Math.min(this.mrpLabelPreviewLineIndex(), lines.length - 1);
    return lines[idx] ?? null;
  });

  // The 80×70mm sheet is a 2-up layout (see mrp-label-zpl.util.ts) — preview
  // the selected line paired with the next line in the list (wrapping back
  // to itself if it's the last one) so the preview shows a representative
  // sample of what one physical sheet actually contains.
  mrpLabelPreviewPair = computed<[MrpLabelData, MrpLabelData] | null>(() => {
    const lines = this.mrpLabelLines();
    const line = this.mrpLabelPreviewLine();
    if (!line) return null;
    const idx = Math.min(this.mrpLabelPreviewLineIndex(), lines.length - 1);
    const rightLine = lines[idx + 1] ?? line;
    const lookup = this.mrpLabelMrpLookup();
    return [mrpLabelDataForLine(line, lookup), mrpLabelDataForLine(rightLine, lookup)];
  });

  // Rendered from the same 1-bit sheet bitmap the ZPL sends (see
  // renderMrpLabelPreview), so what's shown is what the head prints.
  mrpLabelPreview = computed<MrpLabelPreviewImages | null>(() => {
    const pair = this.mrpLabelPreviewPair();
    if (!pair) return null;
    try {
      return renderMrpLabelPreview(pair[0], pair[1], this.mrpLabelSettings());
    } catch (err) {
      console.error('MRP label preview failed', err);
      return null;
    }
  });

  // Total physical labels (one per piece) the selected lines would print — shown next to Print Selected/All.
  mrpLabelSelectedPieceCount = computed(() => {
    const lines = this.mrpLabelLines();
    let total = 0;
    for (const idx of this.mrpLabelSelected()) total += lines[idx]?.requiredQty ?? 0;
    return total;
  });

  mrpLabelTotalPieceCount = computed(() => {
    return this.mrpLabelLines().reduce((sum, l) => sum + l.requiredQty, 0);
  });

  // Physical 80x70mm sheets a piece count would consume — 2 garment tags per sheet (see mrp-label-zpl.util.ts).
  mrpLabelSheetCount(pieceCount: number): number {
    return Math.ceil(pieceCount / 2);
  }

  // ─── Computed ──────────────────────────────────────────────────────────────

  // How much of a Pick List's picked quantity hasn't been carried into any
  // Packing List yet. A Pick List may be packed in several batches over
  // time (many Packing Lists from one Pick List is normal — see
  // PickListService.computeEffectiveStatus), so having existing Packing
  // Lists does NOT make a Pick List ineligible; only running out of
  // un-packed quantity does.
  getRemainingToPackQty(pl: PickList): number {
    return Math.max(0, this.getEffectivePickedQty(pl) - (pl.totalPackedIntoPackingListsQty ?? 0));
  }

  // A Pick List is ready to pack once it's actually 'Completed', or once a
  // Party-wise "Complete Pick List" click marked it 'Partial' + finalizedAt —
  // the user has explicitly said "pack what's picked so far", so it must flow
  // to Packing/DC/Invoice even though not every requested unit was picked —
  // AND it still has some picked-but-not-yet-packed quantity to offer.
  completedPickLists = computed(() =>
    this.pickLists().filter((pl) =>
      (pl.status === 'Completed' || (pl.status === 'Partial' && !!pl.finalizedAt))
      && this.getRemainingToPackQty(pl) > 0
    )
  );

  // Same eligibility as "Ready to Pack" — a Pick List with existing Packing
  // Lists can still be combined again for its remaining un-packed quantity.
  // Bulk Pick Lists are excluded: their Packing List must stay all-bulk so
  // packing completion never deducts stock that Bulk Picking already took.
  combineEligiblePickLists = computed(() => this.completedPickLists().filter((pl) => pl.type !== 'bulk'));

  combineEligibleCustomers = computed((): { clientId: string; clientName: string }[] => {
    const map = new Map<string, string>();
    for (const pl of this.combineEligiblePickLists()) {
      if (!pl.clientId) continue;
      if (!map.has(pl.clientId)) map.set(pl.clientId, pl.clientName);
    }
    return [...map.entries()]
      .map(([clientId, clientName]) => ({ clientId, clientName }))
      .sort((a, b) => a.clientName.localeCompare(b.clientName, undefined, { numeric: true }));
  });

  combinePickListsForSelectedCustomer = computed(() => {
    const clientId = this.combineClientId();
    if (!clientId) return [];
    return this.combineEligiblePickLists().filter((pl) => pl.clientId === clientId);
  });

  selectedPickListsForCombine = computed(() =>
    this.combinePickListsForSelectedCustomer().filter((pl) => this.selectedPickListIdsForCombine().has(pl.id ?? ''))
  );

  combineSelectionTotals = computed(() => {
    const selected = this.selectedPickListsForCombine();
    return {
      count: selected.length,
      totalQty: selected.reduce((sum, pl) => sum + this.getEffectivePickedQty(pl), 0),
    };
  });

  // Actual packable quantity for a Pick List: SO-requested units picked plus
  // any additional/non-requested barcodes scanned — both flow into Packing.
  getEffectivePickedQty(pl: PickList): number {
    return (pl.totalPickedQty ?? 0) + (pl.totalAdditionalPickedQty ?? 0);
  }

  filteredReadyPickLists = computed(() => {
    const term = this.searchTerm().trim().toLowerCase();
    return this.completedPickLists().filter((pl) => {
      if (!term) return true;
      return pl.pickListNo.toLowerCase().includes(term)
        || (pl.salesNos ?? []).some((s) => s.toLowerCase().includes(term))
        || pl.clientName.toLowerCase().includes(term);
    });
  });
  readonly readyPickListRows = new IncrementalList(this.filteredReadyPickLists);

  filteredPackingLists = computed(() => {
    const term = this.searchTerm().trim().toLowerCase();
    return this.packingLists().filter((pl) => {
      if (!term) return true;
      return pl.packingListNo.toLowerCase().includes(term)
        || pl.pickListNo.toLowerCase().includes(term)
        || (pl.salesNos ?? []).some((s) => s.toLowerCase().includes(term))
        || pl.clientName.toLowerCase().includes(term);
    });
  });
  readonly packingListRows = new IncrementalList(this.filteredPackingLists);

  // O(1) per-row lookup for the Packing Lists tab's DC/Invoice status column
  // — built once per deliveryChallans()/invoices() change instead of
  // filtering the full list on every row on every change-detection cycle.
  private dcsByPackingListId = computed(() => {
    const map = new Map<string, DeliveryChallan[]>();
    for (const dc of this.deliveryChallans()) {
      const arr = map.get(dc.packingListId);
      if (arr) arr.push(dc); else map.set(dc.packingListId, [dc]);
    }
    return map;
  });

  // Indexed by every Packing List the invoice covers (not just the primary
  // packingListId) so a consolidated multi-DC invoice shows "Invoiced" for
  // all of its Packing Lists here, not just the first one.
  private invoiceByPackingListId = computed(() => {
    const map = new Map<string, Invoice>();
    for (const inv of this.invoices()) {
      for (const id of inv.packingListIds.length ? inv.packingListIds : [inv.packingListId]) map.set(id, inv);
    }
    return map;
  });

  getDCsForPackingList(packingListId?: string): DeliveryChallan[] {
    return packingListId ? this.dcsByPackingListId().get(packingListId) ?? [] : [];
  }

  getInvoiceForPackingList(packingListId?: string): Invoice | undefined {
    return packingListId ? this.invoiceByPackingListId().get(packingListId) : undefined;
  }

  // DC History: delivery-status filter ("Pending" = open + partially
  // delivered, i.e. balance qty still to go) plus free-text search over
  // DC No / Customer / Order (PO) No / Sales Order / Packing List / Place /
  // Agent / Transport — every term must match (space-separated).
  dcListFilter = signal<DcListFilter>('all');

  private dcMatchesFilter(dc: DeliveryChallan, filter: DcListFilter, summary?: DCDeliverySummary): boolean {
    if (filter === 'all') return true;
    if (filter === 'not-invoiced') return !dc.invoiceNo && !(dc.deliveries ?? []).some((d) => d.invoiceId);
    const status = summary?.status ?? summarizeDCDelivery(dc).status;
    if (filter === 'pending') return status === 'open' || status === 'partial';
    return status === filter;
  }

  dcFilterCounts = computed(() => {
    const summaries = this.dcSummaryById();
    const counts: Record<DcListFilter, number> = { all: 0, pending: 0, open: 0, partial: 0, delivered: 0, closed: 0, 'not-invoiced': 0 };
    for (const dc of this.deliveryChallans()) {
      const summary = dc.id ? summaries.get(dc.id) : undefined;
      for (const key of Object.keys(counts) as DcListFilter[]) {
        if (this.dcMatchesFilter(dc, key, summary)) counts[key]++;
      }
    }
    return counts;
  });

  filteredDCList = computed(() => {
    const terms = this.searchTerm().trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filter = this.dcListFilter();
    const summaries = this.dcSummaryById();
    return this.deliveryChallans().filter((dc) => {
      if (!this.dcMatchesFilter(dc, filter, dc.id ? summaries.get(dc.id) : undefined)) return false;
      if (!terms.length) return true;
      const haystack = [
        dc.dcNo, dc.clientName, dc.orderNo, ...(dc.salesNos ?? []), dc.packingListNo,
        dc.place, dc.agentName, dc.transport, dc.invoiceNo,
        ...(dc.deliveries ?? []).map((d) => d.invoiceNo),
      ].filter(Boolean).join(' ').toLowerCase();
      return terms.every((t) => haystack.includes(t));
    });
  });
  readonly dcRows = new IncrementalList(this.filteredDCList);

  // ─── Multi-invoice (multiple DCs → one Invoice) picker ─────────────────────

  // A DC has no `status` field in this system — !invoiceNo is the only real
  // eligibility signal (there is also no "cancelled DC" concept to exclude).
  // A DC already delivered in parts is never eligible here: it bills each
  // delivery on its own (see openDeliveryDialog).
  invoiceEligibleDCs = computed(() => this.deliveryChallans().filter((dc) => !dc.invoiceNo && isUndeliveredDC(dc)));

  // ─── Partial delivery (DC History) ─────────────────────────────────────────

  readonly dcDeliveryStatusLabel = DC_DELIVERY_STATUS_LABEL;
  dcSummaryById = computed(() => new Map<string, DCDeliverySummary>(
    this.deliveryChallans().filter((dc) => dc.id).map((dc) => [dc.id!, summarizeDCDelivery(dc)] as const)
  ));
  expandedDcIds = signal<Set<string>>(new Set());

  toggleDcHistory(dc: DeliveryChallan): void {
    if (!dc.id) return;
    const next = new Set(this.expandedDcIds());
    if (next.has(dc.id)) next.delete(dc.id); else next.add(dc.id);
    this.expandedDcIds.set(next);
  }

  dcDeliveryBadgeClass(status: string | undefined): string {
    switch (status) {
      case 'delivered': return 'bg-green-100 text-green-700 border-green-200';
      case 'partial': return 'bg-blue-100 text-blue-700 border-blue-200';
      case 'closed': return 'bg-gray-100 text-gray-700 border-gray-300';
      default: return 'bg-amber-100 text-amber-700 border-amber-200';
    }
  }

  dcHasPartialDeliveries(dc: DeliveryChallan): boolean {
    return hasPartialDeliveries(dc);
  }

  invoiceEligibleCustomers = computed((): { clientId: string; clientName: string }[] => {
    const map = new Map<string, string>();
    for (const dc of this.invoiceEligibleDCs()) {
      if (!dc.clientId) continue;
      if (!map.has(dc.clientId)) map.set(dc.clientId, dc.clientName);
    }
    return [...map.entries()]
      .map(([clientId, clientName]) => ({ clientId, clientName }))
      .sort((a, b) => a.clientName.localeCompare(b.clientName, undefined, { numeric: true }));
  });

  dcsForSelectedInvoiceCustomer = computed(() => {
    const clientId = this.multiInvoiceClientId();
    if (!clientId) return [];
    return this.invoiceEligibleDCs().filter((dc) => dc.clientId === clientId);
  });

  selectedDCsForInvoice = computed(() =>
    this.dcsForSelectedInvoiceCustomer().filter((dc) => this.selectedDcIdsForInvoice().has(dc.id ?? ''))
  );

  multiInvoiceSelectionTotals = computed(() => {
    const selected = this.selectedDCsForInvoice();
    return {
      count: selected.length,
      totalQty: selected.reduce((sum, dc) => sum + (dc.totalQty || 0), 0),
      totalBoxes: selected.reduce((sum, dc) => sum + (dc.boxCount || 0), 0),
    };
  });

  // Price-free preview (no client/margin fetch needed to render the picker
  // screen) — groups items across every selected DC by product/style/color
  // and sums quantity, satisfying "show item details before creating the
  // invoice" without waiting on an async call.
  multiInvoiceItemPreview = computed((): { partName: string; styleNo: string; color: string; qty: number }[] => {
    const map = new Map<string, { partName: string; styleNo: string; color: string; qty: number }>();
    for (const dc of this.selectedDCsForInvoice()) {
      for (const item of dc.items) {
        const key = [item.partName, item.styleNo, item.color].join('|');
        const existing = map.get(key);
        if (existing) existing.qty += item.total;
        else map.set(key, { partName: item.partName, styleNo: item.styleNo, color: item.color, qty: item.total });
      }
    }
    return [...map.values()].sort((a, b) => cmpText(a.partName, b.partName) || compareDesignOrder(a, b));
  });

  activeCarton = computed(() => {
    const cartonNo = this.activeCartonNo().trim().toLowerCase();
    if (!cartonNo) return null;
    return this.livePackingList()?.cartons.find((c) => c.cartonNo.toLowerCase() === cartonNo) ?? null;
  });

  liveTotals = computed(() => {
    const pl = this.livePackingList();
    return {
      totalRequiredQty: pl?.totalRequiredQty ?? 0,
      totalPackedQty: pl?.totalPackedQty ?? 0,
      lineCount: pl?.lineCount ?? 0,
      completedLineCount: pl?.completedLineCount ?? 0,
      cartonCount: pl?.cartonCount ?? 0,
    };
  });

  overallPackingProgress = computed(() => {
    const t = this.liveTotals();
    return t.totalRequiredQty > 0 ? Math.round((t.totalPackedQty / t.totalRequiredQty) * 100) : 0;
  });

  partyPackingProgress = computed((): PackingPartyProgress[] => {
    return this.livePackingList()?.partyProgress ?? [];
  });

  // Distinct clients from the currently loaded invoices, for the client
  // filter dropdown — no separate ClientService call needed since every
  // invoice already carries its own clientId/clientName.
  invoiceFilterClientOptions = computed((): { clientId: string; clientName: string }[] => {
    const map = new Map<string, string>();
    for (const inv of this.invoices()) {
      if (!inv.clientId) continue;
      if (!map.has(inv.clientId)) map.set(inv.clientId, inv.clientName);
    }
    return [...map.entries()]
      .map(([clientId, clientName]) => ({ clientId, clientName }))
      .sort((a, b) => a.clientName.localeCompare(b.clientName, undefined, { numeric: true }));
  });

  filteredInvoiceList = computed(() => {
    const term = this.searchTerm().trim().toLowerCase();
    const clientId = this.invoiceFilterClientId();
    const fromMs = this.invoiceFilterFromDate() ? new Date(this.invoiceFilterFromDate()).setHours(0, 0, 0, 0) : -Infinity;
    const toMs = this.invoiceFilterToDate() ? new Date(this.invoiceFilterToDate()).setHours(23, 59, 59, 999) : Infinity;

    return this.invoices().filter((inv) => {
      if (term
        && !inv.invoiceNo.toLowerCase().includes(term)
        && !inv.clientName.toLowerCase().includes(term)
        && !inv.salesNos.some((s) => s.toLowerCase().includes(term))
      ) return false;

      if (clientId && inv.clientId !== clientId) return false;

      if (fromMs !== -Infinity || toMs !== Infinity) {
        const raw = inv.invoiceDate;
        const ms = raw ? (raw?.toDate ? raw.toDate() : new Date(raw)).getTime() : NaN;
        if (!Number.isFinite(ms) || ms < fromMs || ms > toMs) return false;
      }

      return true;
    });
  });

  clearInvoiceFilters(): void {
    this.invoiceFilterFromDate.set('');
    this.invoiceFilterToDate.set('');
    this.invoiceFilterClientId.set('');
  }

  openCartonsCount = computed(() =>
    (this.livePackingList()?.cartons ?? []).filter((c) => c.cartonStatus !== 'sealed').length
  );

  sealedCartonsCount = computed(() =>
    (this.livePackingList()?.cartons ?? []).filter((c) => c.cartonStatus === 'sealed').length
  );

  filteredLiveLines = computed(() => {
    const partyId = this.activePartyId();
    const lines = this.liveLines();
    if (!partyId) return lines;
    return lines.filter((l) => l.salesOrderIds.includes(partyId));
  });

  activePartyLabel = computed(() => {
    const partyId = this.activePartyId();
    if (!partyId) return '';
    const p = this.partyPackingProgress().find((p) => p.salesOrderId === partyId);
    return p ? (p.clientName || p.salesNo) : '';
  });

  liveLinesByCustomer = computed((): { salesOrderId: string; customerName: string; salesNo: string; lines: PackingListLine[] }[] => {
    const lines = this.liveLines();
    const pl = this.livePackingList();
    const partyProgress = pl?.partyProgress ?? [];
    if (partyProgress.length === 0) {
      return [{ salesOrderId: 'all', customerName: pl?.clientName ?? '-', salesNo: '-', lines }];
    }
    const groups = new Map<string, { salesOrderId: string; customerName: string; salesNo: string; lines: PackingListLine[] }>();
    for (const party of partyProgress) {
      groups.set(party.salesOrderId, {
        salesOrderId: party.salesOrderId,
        customerName: party.clientName || party.salesNo,
        salesNo: party.salesNo,
        lines: [],
      });
    }
    for (const line of lines) {
      let placed = false;
      for (const soId of line.salesOrderIds) {
        if (groups.has(soId)) { groups.get(soId)!.lines.push(line); placed = true; break; }
      }
      if (!placed) { const first = [...groups.values()][0]; if (first) first.lines.push(line); }
    }
    return [...groups.values()].filter((g) => g.lines.length > 0);
  });

  allLinesPacked = computed(() => {
    const lines = this.liveLines();
    return lines.length > 0 && lines.every((l) => l.status === 'completed');
  });

  currentCustomerGroup = computed((): { salesOrderId: string; customerName: string; salesNo: string; lines: PackingListLine[] } | null => {
    const groups = this.liveLinesByCustomer();
    const idx = this.currentCustomerIndex();
    return groups[idx] ?? null;
  });

  currentCustomerAllPacked = computed(() => {
    const group = this.currentCustomerGroup();
    if (!group) return false;
    return group.lines.length > 0 && group.lines.every((l) => l.status === 'completed');
  });

  isLastCustomer = computed(() => {
    return this.currentCustomerIndex() >= this.liveLinesByCustomer().length - 1;
  });

  customersCount = computed(() => this.liveLinesByCustomer().length);

  // ─── Checking screen: merged Order + Extra rows, design-wise ascending ─────

  // 'checklist' = tick rows for the current customer; 'summary' = the whole
  // Packing List's quantity on one screen (design × size matrix).
  liveCheckView = signal<'checklist' | 'summary'>('checklist');

  currentCustomerRows = computed(() => this.mergeCheckRows(this.currentCustomerGroup()?.lines ?? []));
  liveCheckSummary = computed(() => this.buildCheckSummary(this.liveLines()));
  viewCheckSummary = computed(() => this.buildCheckSummary(this.viewLines()));
  sortedViewLines = computed(() => [...this.viewLines()].sort(compareDesignOrder));

  lineExtraQty(line: PackingListLine): number {
    return packingLineExtraQty(line);
  }

  private mergeCheckRows(lines: PackingListLine[]): PackingCheckRow[] {
    const rows = new Map<string, PackingCheckRow>();
    for (const line of lines) {
      // partName deliberately not part of the key — an Extra line can carry
      // a different/blank group than the Sales Order line of the same item.
      const key = [line.styleNo, line.color, line.sleeveType ?? '', line.size].map((v) => String(v ?? '').trim().toLowerCase()).join('||');
      let row = rows.get(key);
      if (!row) {
        row = {
          key, styleNo: line.styleNo, color: line.color, partName: line.partName, size: line.size,
          sleeveType: line.sleeveType ?? '', lines: [], requiredQty: 0, packedQty: 0, orderQty: 0, extraQty: 0,
          isPacked: false, cartonNos: [],
        };
        rows.set(key, row);
      }
      const extra = packingLineExtraQty(line);
      row.lines.push(line);
      row.requiredQty += line.requiredQty;
      row.packedQty += line.packedQty;
      row.extraQty += extra;
      row.orderQty += Math.max(0, line.requiredQty - extra);
      if (line.lastCartonNo && !row.cartonNos.includes(line.lastCartonNo)) row.cartonNos.push(line.lastCartonNo);
      if ((!row.partName || row.partName === 'General') && line.partName) row.partName = line.partName;
    }
    for (const row of rows.values()) row.isPacked = row.lines.every((l) => l.status === 'completed');
    return [...rows.values()].sort(compareDesignOrder);
  }

  private buildCheckSummary(lines: PackingListLine[]): PackingCheckSummary {
    const rows = new Map<string, PackingCheckSummaryRow>();
    const sizeSet = new Set<string>();
    const sizeTotals: Record<string, { required: number; packed: number }> = {};
    const summary: PackingCheckSummary = { sizes: [], rows: [], sizeTotals, orderQty: 0, extraQty: 0, requiredQty: 0, packedQty: 0 };
    for (const line of lines) {
      const key = [line.styleNo, line.color, line.sleeveType ?? ''].map((v) => String(v ?? '').trim().toLowerCase()).join('||');
      let row = rows.get(key);
      if (!row) {
        row = {
          key, styleNo: line.styleNo, color: line.color, sleeveType: line.sleeveType ?? '', partName: line.partName,
          bySize: {}, orderQty: 0, extraQty: 0, requiredQty: 0, packedQty: 0,
        };
        rows.set(key, row);
      }
      const extra = packingLineExtraQty(line);
      sizeSet.add(line.size);
      const cell = (row.bySize[line.size] ??= { required: 0, packed: 0 });
      cell.required += line.requiredQty;
      cell.packed += line.packedQty;
      const total = (sizeTotals[line.size] ??= { required: 0, packed: 0 });
      total.required += line.requiredQty;
      total.packed += line.packedQty;
      row.requiredQty += line.requiredQty;
      row.packedQty += line.packedQty;
      row.extraQty += extra;
      row.orderQty += Math.max(0, line.requiredQty - extra);
    }
    summary.sizes = [...sizeSet].sort((a, b) => rankSizeLabel(a) - rankSizeLabel(b));
    summary.rows = [...rows.values()].sort(compareDesignOrder);
    for (const row of summary.rows) {
      summary.orderQty += row.orderQty;
      summary.extraQty += row.extraQty;
      summary.requiredQty += row.requiredQty;
      summary.packedQty += row.packedQty;
    }
    return summary;
  }

  hasCompletedLine(row: PackingCheckRow): boolean {
    return row.lines.some((l) => l.status === 'completed');
  }

  isCheckRowBusy(row: PackingCheckRow): boolean {
    const busy = this.packingInProgress();
    return row.lines.some((l) => busy.includes(l.lineId));
  }

  // Ticks (or un-ticks) every underlying line of a merged row — the Sales
  // Order line and its Extra Order line(s) — through the same per-line
  // markLinePacked() path (no change to packing/stock behaviour).
  async markRowPacked(row: PackingCheckRow, packed: boolean) {
    if (packed && !this.activeBoxNo()) {
      await Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: 'Enter a box number first', timer: 2000, showConfirmButton: false });
      return;
    }
    const targets = row.lines.filter((l) => (packed ? l.status !== 'completed' : l.status === 'completed'));
    for (const line of targets) {
      await this.markLinePacked(line, packed);
    }
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  ngOnInit() {
    // Page chrome renders immediately; the list area shows skeleton rows
    // (isLoading) until the initial fetch lands — no full-screen overlay,
    // which blocked the whole app and never cleared if Firestore stalled.
    this.isLoading.set(true);
    let doneCount = 0;
    const done = () => {
      if (++doneCount >= 4) this.isLoading.set(false);
    };

    this.subscriptions.push(
      this.pickListService.getPickLists().subscribe({ next: (v) => { this.pickLists.set(v); done(); }, error: done })
    );
    this.subscriptions.push(
      this.packingListService.getPackingLists().subscribe({
        next: (v) => {
          this.packingLists.set(v);

          const currentView = this.viewPackingList();
          if (currentView?.id) {
            const fresh = v.find((pl) => pl.id === currentView.id);
            if (fresh) this.viewPackingList.set(fresh);
          }
          const currentLive = this.livePackingList();
          if (currentLive?.id) {
            const fresh = v.find((pl) => pl.id === currentLive.id);
            if (fresh) this.livePackingList.set(fresh);
          }
          done();
        },
        error: done,
      })
    );
    this.subscriptions.push(
      this.dcService.getDeliveryChallans().subscribe({ next: (v) => { this.deliveryChallans.set(v); done(); }, error: done })
    );
    this.subscriptions.push(
      this.invoiceService.getInvoices().subscribe({ next: (v) => { this.invoices.set(v); done(); }, error: done })
    );
    this.subscriptions.push(
      this.transportService.getTransports().subscribe({ next: (v) => this.transports.set(v) })
    );

    // Hand-off from Bulk Picking's "Start Bulk Packing".
    const nav = this.screenNavigation.consume('packingList');
    if (nav?.intent === 'bulk-pack' && nav.packingListId) {
      this.listTab.set('packing');
      this.bulkPackingListId.set(nav.packingListId);
      this.mode.set('bulk-pack');
    }
  }

  // Applies the selected Transport Master record's Name/Address/GST No to
  // the Dispatch Info signals — the only place Transport is chosen; DC and
  // Invoice both inherit it from here (see saveDispatchInfo/generateAndPrintDC/
  // generateInvoice) rather than re-selecting it themselves.
  onTransportSelected(transportId: string): void {
    const selected = this.transports().find((t) => t.id === transportId);
    this.transportId.set(selected?.id ?? '');
    this.transport.set(selected?.transportName ?? '');
    this.transportAddress.set(selected?.transportAddress ?? '');
    this.transportGstNo.set(selected?.gstNo ?? '');
    this.transportCleared.set(!selected);
  }

  ngOnDestroy() {
    this.subscriptions.forEach((s) => s.unsubscribe());
  }

  // getPickLists()/getPackingLists()/getDeliveryChallans()/getInvoices() are
  // one-time reads (see their service-level comments) subscribed once in
  // ngOnInit — they never update on their own after a mutation elsewhere in
  // this component. Call the relevant refresh after any write that should be
  // reflected immediately (e.g. Packing List generation, DC generation)
  // instead of relying on a browser refresh to pick up the new state.
  private async refreshPickListsAndPackingLists(): Promise<void> {
    const [pickLists, packingLists] = await Promise.all([
      firstValueFrom(this.pickListService.getPickLists()),
      firstValueFrom(this.packingListService.getPackingLists()),
    ]);
    this.pickLists.set(pickLists);
    this.packingLists.set(packingLists);
  }

  private async refreshDeliveryChallans(): Promise<void> {
    this.deliveryChallans.set(await firstValueFrom(this.dcService.getDeliveryChallans()));
  }

  private async refreshInvoices(): Promise<void> {
    this.invoices.set(await firstValueFrom(this.invoiceService.getInvoices()));
  }

  // ─── Navigation helpers ────────────────────────────────────────────────────

  cancel() {
    // Leaving a view/live-pack session is exactly when packing progress may
    // have changed (cartons sealed, packing completed) without the list-level
    // `packingLists`/`pickLists` signals (one-time reads) knowing about it.
    // Fire-and-forget so the mode switch below isn't delayed by the read.
    void this.refreshPickListsAndPackingLists();
    this.mode.set('list');
    this.viewPackingList.set(null);
    this.viewLines.set([]);
    this.livePackingList.set(null);
    this.liveLines.set([]);
    this.barcodeInput.set('');
    this.scanQty.set(1);
    this.cartonInput.set('');
    this.activeCartonNo.set('');
    this.activePartyId.set('');
    this.currentCustomerIndex.set(0);
    this.packFeedback.set('idle');
    this.scannerMessage.set('Scan carton box no to begin packing.');
    this.agentName.set('');
    this.transport.set('');
    this.transportId.set('');
    this.transportAddress.set('');
    this.transportGstNo.set('');
    this.transportCleared.set(false);
    this.packingInProgress.set([]);
    this.activeBoxNo.set('');
    this.boxInput.set('');
    this.combineClientId.set(null);
    this.selectedPickListIdsForCombine.set(new Set());
  }

  // ─── Combine multiple Pick Lists into one Packing List ─────────────────────

  openCombineFlow() {
    this.combineClientId.set(null);
    this.selectedPickListIdsForCombine.set(new Set());
    this.mode.set('combine');
  }

  cancelCombine() {
    this.combineClientId.set(null);
    this.selectedPickListIdsForCombine.set(new Set());
    this.mode.set('list');
  }

  selectCombineCustomer(clientId: string) {
    this.combineClientId.set(clientId);
    this.selectedPickListIdsForCombine.set(new Set());
  }

  togglePickListForCombine(pickListId: string) {
    this.selectedPickListIdsForCombine.update((selected) => {
      const next = new Set(selected);
      if (next.has(pickListId)) next.delete(pickListId);
      else next.add(pickListId);
      return next;
    });
  }

  isPickListSelectedForCombine(pickListId: string): boolean {
    return this.selectedPickListIdsForCombine().has(pickListId);
  }

  async confirmCombinePackingList() {
    const pickLists = this.selectedPickListsForCombine();
    const clientId = this.combineClientId();
    if (!clientId || pickLists.length === 0) return;

    if (pickLists.some((pl) => pl.clientId !== clientId)) {
      await Swal.fire({ icon: 'error', title: 'Error', text: 'All selected Pick Lists must belong to the same customer.' });
      return;
    }

    this.isGenerating.set(true);
    try {
      const linesPerPickList = await Promise.all(pickLists.map(async (pl) => {
        const lines = await this.pickListService.ensureLegacyPickListLines(pl);
        return lines
          .filter((l) => !!l.barcode && ((l.pickedQty || 0) - (l.packedIntoPackingListsQty || 0)) > 0)
          .map((l) => ({ ...l, sourcePickListId: pl.id! }));
      }));
      const allLines = linesPerPickList.flat();

      if (!allLines.length) {
        await Swal.fire({
          icon: 'info',
          title: 'Nothing New to Pack',
          text: 'Every picked unit on the selected Pick Lists has already been carried into a Packing List.',
        });
        return;
      }

      const remainingQty = (l: PickListLine) => Math.max(0, (l.pickedQty || 0) - (l.packedIntoPackingListsQty || 0));
      const totalQty = allLines.reduce((s, l) => s + remainingQty(l), 0);
      const pickListRows = pickLists.map((pl) => {
        const qty = this.getEffectivePickedQty(pl);
        return `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 10px;border-radius:8px;background:#f8fafc;margin-top:6px">
          <span style="font-size:12px;font-weight:600">${pl.pickListNo}</span>
          <span style="font-size:11px;color:#0f766e;font-weight:700">${qty} pcs</span>
        </div>`;
      }).join('');

      const clientName = pickLists[0].clientName;
      const result = await Swal.fire({
        icon: 'question',
        title: 'Combine into One Packing List?',
        html: `
          <div style="text-align:left;font-size:13px">
            <p><strong>Customer:</strong> ${clientName}</p>
            <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin:12px 0">
              <div style="background:#eef2ff;border-radius:10px;padding:10px;text-align:center">
                <div style="font-size:11px;color:#4338ca;font-weight:700;text-transform:uppercase">Pick Lists</div>
                <div style="font-size:24px;font-weight:700;color:#4338ca">${pickLists.length}</div>
              </div>
              <div style="background:#ecfeff;border-radius:10px;padding:10px;text-align:center">
                <div style="font-size:11px;color:#0f766e;font-weight:700;text-transform:uppercase">Qty to Pack</div>
                <div style="font-size:24px;font-weight:700;color:#0f766e">${totalQty}</div>
              </div>
            </div>
            <p style="font-size:11px;color:#64748b;margin-bottom:2px">Duplicate items (same design/barcode/size) will be merged and quantities summed:</p>
            ${pickListRows}
          </div>`,
        showCancelButton: true,
        confirmButtonText: `Combine ${pickLists.length} Picking List${pickLists.length > 1 ? 's' : ''}`,
        confirmButtonColor: '#0f766e',
      });

      if (!result.isConfirmed) return;

      const salesOrderIds = [...new Set(allLines.map((l) => l.salesOrderId).filter(Boolean))];
      const salesNos = [...new Set(allLines.map((l) => l.salesNo).filter(Boolean))];

      const packingListId = await this.packingListService.createGeneratedPackingList({
        packingListNo: `PK-${Date.now()}`,
        pickListIds: pickLists.map((pl) => pl.id!),
        pickListNos: pickLists.map((pl) => pl.pickListNo),
        salesOrderIds,
        salesNos,
        clientId,
        clientName,
        packingMode: 'customer',
        lines: allLines,
      });

      const created = await this.packingListService.getPackingListByIdOnce(packingListId);
      await this.refreshPickListsAndPackingLists();
      this.combineClientId.set(null);
      this.selectedPickListIdsForCombine.set(new Set());
      this.listTab.set('packing');
      if (!created) { this.mode.set('list'); return; }

      const nextStep = await Swal.fire({
        icon: 'success',
        title: 'Packing List Generated',
        text: `${created.packingListNo} created from ${pickLists.length} Pick List${pickLists.length > 1 ? 's' : ''}. Start carton packing now or review the list first.`,
        showCancelButton: true,
        confirmButtonText: 'Start Packing Now',
        cancelButtonText: 'Review List',
        confirmButtonColor: '#16a34a',
        cancelButtonColor: '#64748b',
      });

      if (nextStep.isConfirmed) await this.startPacking(created);
      else await this.openView(created);
    } catch (error: any) {
      const msg = error?.message === 'no_packable_lines'
        ? 'No packable lines found.'
        : error?.message ?? 'Unable to generate the Packing List.';
      await Swal.fire({ icon: 'error', title: 'Generation Failed', text: msg });
    } finally {
      this.isGenerating.set(false);
    }
  }

  // ─── Multi-invoice (multiple DCs → one Invoice) ────────────────────────────

  openMultiInvoiceFlow() {
    this.multiInvoiceClientId.set(null);
    this.selectedDcIdsForInvoice.set(new Set());
    this.mode.set('multi-invoice');
  }

  cancelMultiInvoice() {
    this.multiInvoiceClientId.set(null);
    this.selectedDcIdsForInvoice.set(new Set());
    this.mode.set('list');
  }

  selectMultiInvoiceCustomer(clientId: string) {
    this.multiInvoiceClientId.set(clientId);
    this.selectedDcIdsForInvoice.set(new Set());
  }

  toggleDCForInvoice(dcId: string) {
    this.selectedDcIdsForInvoice.update((selected) => {
      const next = new Set(selected);
      if (next.has(dcId)) next.delete(dcId); else next.add(dcId);
      return next;
    });
  }

  isDCSelectedForInvoice(dcId: string): boolean {
    return this.selectedDcIdsForInvoice().has(dcId);
  }

  async confirmMultiDCInvoice(): Promise<void> {
    const clientId = this.multiInvoiceClientId();
    const selected = this.selectedDCsForInvoice();
    if (!clientId || selected.length === 0 || this.isGeneratingInvoice()) return;

    // Defense-in-depth — the picker already only shows one customer's
    // not-yet-invoiced DCs, but signals can be stale (another tab/user
    // invoiced one in the meantime).
    if (selected.some((dc) => dc.clientId !== clientId)) {
      await Swal.fire({ icon: 'error', title: 'Error', text: 'All selected Delivery Challans must belong to the same customer.' });
      return;
    }
    if (selected.some((dc) => !!dc.invoiceNo)) {
      await Swal.fire({ icon: 'error', title: 'Already Invoiced', text: 'One or more selected Delivery Challans have already been invoiced. Refresh and try again.' });
      await this.refreshDeliveryChallans();
      return;
    }

    const primaryDc = selected[0];
    const invoiceClient = await this.clientService.getClientForDC(clientId, primaryDc.clientName);
    if (!invoiceClient) {
      await Swal.fire({ icon: 'error', title: 'Client Not Found', text: `Client "${primaryDc.clientName}" was not found in Client Master, so its Margin%/Discount% cannot be applied. Fix the client before generating the Invoice.` });
      return;
    }
    const marginPct = invoiceClient?.marginPct ?? 0;
    const clientDiscountPct = invoiceClient?.discountPct ?? 0;
    // See generateInvoice — an Invoice has one Discount %, so DCs whose
    // effective discounts differ must be invoiced separately.
    let invoiceDiscountPct: number;
    try {
      invoiceDiscountPct = resolveInvoiceDiscountPct(selected, clientDiscountPct);
    } catch (err: any) {
      await Swal.fire({ icon: 'error', title: 'Cannot Invoice Together', text: err?.message ?? 'The selected Delivery Challans carry different discounts.' });
      return;
    }
    const discountSource = selected.some(dcHasPricingOverride) ? 'from DC' : 'from Client Master';

    const { value: formValues } = await Swal.fire({
      title: 'Invoice Settings',
      html: '<div style="text-align:left;font-size:13px">'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Default HSN/SAC Code (used only if a product isn\'t in the standard list)</label>'
        + '<input id="minv-hsn" class="swal2-input" style="margin:0;width:100%" value="62059090"></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Discount % (' + discountSource + ')</label>'
        + '<input class="swal2-input" style="margin:0;width:100%;background:#f3f4f6" value="' + invoiceDiscountPct + '" disabled></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Tax Rate % (total GST)</label>'
        + '<input id="minv-tax" type="number" class="swal2-input" style="margin:0;width:100%" value="5"></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Freight (&#x20B9;, added after discount &amp; taxed with the goods)</label>'
        + '<input id="minv-freight" type="number" min="0" step="0.01" class="swal2-input" style="margin:0;width:100%" value="0"></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Vehicle No.</label>'
        + '<input id="minv-vehicle" class="swal2-input" style="margin:0;width:100%" value=""></div>'
        + '<div><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Destination</label>'
        + '<input id="minv-dest" class="swal2-input" style="margin:0;width:100%" value="' + (primaryDc?.place || primaryDc.clientName || '') + '"></div>'
        + '</div>',
      showCancelButton: true,
      confirmButtonText: 'Generate Invoice',
      confirmButtonColor: '#4f46e5',
      preConfirm: () => {
        const freight = Number((document.getElementById('minv-freight') as HTMLInputElement).value || 0);
        if (!Number.isFinite(freight) || freight < 0) {
          Swal.showValidationMessage('Freight must be 0 or a positive amount.');
          return false;
        }
        return {
          hsnSac: (document.getElementById('minv-hsn') as HTMLInputElement).value.trim() || '62059090',
          taxRate: Number((document.getElementById('minv-tax') as HTMLInputElement).value) || 5,
          freightAmount: Math.round(freight * 100) / 100,
          vehicleNo: (document.getElementById('minv-vehicle') as HTMLInputElement).value.trim(),
          destination: (document.getElementById('minv-dest') as HTMLInputElement).value.trim(),
        };
      },
    });
    if (!formValues) return;

    this.isGeneratingInvoice.set(true);
    try {
      // Re-fetch fresh copies right before writing — guards against one of
      // the selected DCs having been invoiced elsewhere between selection
      // and this click.
      const dcs = await this.dcService.getDCsByIdsOnce(selected.map((dc) => dc.id!));
      if (dcs.length !== selected.length) throw new Error('dc_not_found');
      if (dcs.some((dc) => !!dc.invoiceNo)) throw new Error('already_has_invoice');

      const { taxRate, hsnSac: defaultHsnSac } = formValues;
      // Re-resolved from the fresh copies — a DC can't change pricing after
      // generation, but this keeps the billed discount tied to what's stored.
      const discountPct = resolveInvoiceDiscountPct(dcs, clientDiscountPct);
      if (discountPct !== invoiceDiscountPct) throw new Error('A selected Delivery Challan changed while this dialog was open — refresh and try again.');
      const halfTax = taxRate / 2;

      // Same per-DC-item, per-size-MRP split as the single-DC flow
      // (generateInvoice) — see the comment there for why.
      const rawItems = dcs.flatMap((dc) => dc.items.flatMap((dcItem) => {
        const qtyByMrp = new Map<number, number>();
        for (const [size, qty] of Object.entries(dcItem.sizeQty)) {
          const mrp = dcItem.mrpBySize?.[size] ?? dcItem.mrp;
          qtyByMrp.set(mrp, (qtyByMrp.get(mrp) ?? 0) + qty);
        }
        if (qtyByMrp.size === 0) qtyByMrp.set(dcItem.mrp, dcItem.total);
        const hsnSac = resolveHsnCode(dcItem.partName, defaultHsnSac);
        return [...qtyByMrp.entries()].map(([mrp, quantity]) => {
          const price = invoiceUnitPrice(dc, dcItem, priceAfterMargin(mrp, marginPct));
          const amount = Math.round(quantity * price * 100) / 100;
          return {
            description: dcItem.partName,
            styleNo: dcItem.styleNo || undefined,
            sleeveType: dcItem.sleeveType || undefined,
            hsnSac, discountPct, taxRate, mrp, uom: 'NOS', quantity, price, amount,
          };
        });
      }));

      // Merge identical lines across DCs (same product/style/HSN/MRP/price/
      // tax) into one summed row instead of duplicating them — the same item
      // can legitimately appear on several DCs being consolidated here. Price
      // is part of the key because a Flat Rate DC bills the same MRP at a
      // different price (for other DCs price follows MRP, so nothing changes).
      const mergedByKey = new Map<string, typeof rawItems[number]>();
      for (const item of rawItems) {
        const key = [item.description, item.styleNo ?? '', item.sleeveType ?? '', item.hsnSac, item.mrp, item.price, item.taxRate, item.discountPct].join('|');
        const existing = mergedByKey.get(key);
        if (existing) {
          existing.quantity += item.quantity;
          existing.amount = Math.round((existing.amount + item.amount) * 100) / 100;
        } else {
          mergedByKey.set(key, { ...item });
        }
      }
      const invoiceItems = [...mergedByKey.values()];

      // A ₹0 line means its DC was built without MRP (e.g. Design Master
      // failed to load at DC time) — never bill that; the DC must be fixed first.
      const zeroPriced = invoiceItems.filter((i) => !(i.mrp > 0) || !(i.price > 0));
      if (zeroPriced.length > 0) {
        const names = [...new Set(zeroPriced.map((i) => [i.styleNo, i.sleeveType].filter(Boolean).join(' ') || i.description))];
        throw new Error(`${zeroPriced.length} line(s) on the Delivery Challan have MRP/Price ₹0 (${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''}). Correct the MRP in Design Master and regenerate the Delivery Challan before creating the Invoice.`);
      }

      const grossAmount = Math.round(invoiceItems.reduce((s, i) => s + i.amount, 0) * 100) / 100;
      const discountAmount = Math.round(grossAmount * discountPct / 100 * 100) / 100;
      // Freight is added after the discount and taxed with the goods.
      const freightAmount = formValues.freightAmount;
      const taxableValue = Math.round((grossAmount - discountAmount + freightAmount) * 100) / 100;

      const company = await this.companySettingsService.getCompanySettingsOnce();
      const shipToDiffers = !!invoiceClient?.shipToAddress && !invoiceClient.shipToSameAsBilling &&
        invoiceClient.shipToAddress.trim() !== (invoiceClient?.billingAddress ?? '').trim();
      const { isInterState, buyerStateUnresolved, shipToStateUnresolved } = resolveGstPlaceOfSupply(
        company?.stateCode ?? '',
        invoiceClient?.gstNo,
        invoiceClient?.state,
        shipToDiffers,
        invoiceClient?.shipToState
      );

      // Never guess CGST+SGST vs IGST when the buyer's state can't be
      // resolved — a blank/unrecognized State on the client silently fell
      // back to "same as seller" here in the past, wrongly charging
      // CGST+SGST on an inter-state sale. Block and make the operator fix
      // Client Master instead.
      if (buyerStateUnresolved || shipToStateUnresolved) {
        throw new Error(
          buyerStateUnresolved
            ? `Client's State ("${invoiceClient?.state}") doesn't match a recognized Indian state name, so IGST vs CGST+SGST can't be determined reliably — fix the State field in Client Master (or set a valid client GSTIN) before generating this invoice.`
            : `Client's Ship To State ("${invoiceClient?.shipToState}") doesn't match a recognized Indian state name, so the Place of Supply can't be determined reliably — fix the Ship To State field in Client Master before generating this invoice.`
        );
      }

      const cgstAmount = isInterState ? 0 : Math.round(taxableValue * halfTax / 100 * 100) / 100;
      const sgstAmount = cgstAmount;
      const igstAmount = isInterState ? Math.round(taxableValue * taxRate / 100 * 100) / 100 : 0;
      const totalTaxAmount = Math.round((cgstAmount + sgstAmount + igstAmount) * 100) / 100;
      const rawTotal = taxableValue + totalTaxAmount;
      const totalAmount = Math.round(rawTotal);
      const roundOff = Math.round((totalAmount - rawTotal) * 100) / 100;

      const grossByHsn = new Map<string, number>();
      for (const item of invoiceItems) grossByHsn.set(item.hsnSac, (grossByHsn.get(item.hsnSac) ?? 0) + item.amount);
      const taxSummary = [...grossByHsn.entries()].map(([hsn, groupGross]) => {
        const groupTaxable = Math.round((groupGross - groupGross * discountPct / 100) * 100) / 100;
        const groupCgst = isInterState ? 0 : Math.round(groupTaxable * halfTax / 100 * 100) / 100;
        const groupIgst = isInterState ? Math.round(groupTaxable * taxRate / 100 * 100) / 100 : 0;
        return {
          hsnSac: hsn,
          taxableValue: groupTaxable,
          cgstRate: isInterState ? 0 : halfTax, cgstAmount: groupCgst,
          sgstRate: isInterState ? 0 : halfTax, sgstAmount: groupCgst,
          igstRate: isInterState ? taxRate : 0, igstAmount: groupIgst,
        };
      });
      // Freight gets its own SAC row so the summary still totals to Taxable Value.
      if (freightAmount > 0) {
        const freightCgst = isInterState ? 0 : Math.round(freightAmount * halfTax / 100 * 100) / 100;
        const freightIgst = isInterState ? Math.round(freightAmount * taxRate / 100 * 100) / 100 : 0;
        taxSummary.push({
          hsnSac: FREIGHT_SAC,
          taxableValue: freightAmount,
          cgstRate: isInterState ? 0 : halfTax, cgstAmount: freightCgst,
          sgstRate: isInterState ? 0 : halfTax, sgstAmount: freightCgst,
          igstRate: isInterState ? taxRate : 0, igstAmount: freightIgst,
        });
      }

      const mergedSalesOrderIds = [...new Set(dcs.flatMap((dc) => dc.salesOrderIds))];
      const mergedSalesNos = [...new Set(dcs.flatMap((dc) => dc.salesNos))];
      const mergedOrderNos = [...new Set(
        dcs.flatMap((dc) => (dc.orderNo || '').split(',').map((s) => s.trim()).filter(Boolean))
      )];
      const packingListIds = [...new Set(dcs.map((dc) => dc.packingListId).filter(Boolean))];
      const packingListNo = [...new Set(dcs.map((dc) => dc.packingListNo).filter(Boolean))].join(', ');

      const invoice = await this.invoiceService.createInvoiceFromDCs({
        dcIds: dcs.map((dc) => dc.id!),
        dcId: dcs[0].id!,
        dcNo: dcs.map((dc) => dc.dcNo).join(', '),
        packingListNo,
        salesOrderIds: mergedSalesOrderIds,
        salesNos: mergedSalesNos,
        orderNo: mergedOrderNos.join(', '),
        clientId,
        clientName: invoiceClient?.clientName || primaryDc.clientName,
        clientAddress: invoiceClient?.billingAddress ?? '',
        clientPlace: invoiceClient?.place ?? '',
        clientState: invoiceClient?.state ?? '',
        clientZipCode: invoiceClient?.zipCode ?? '',
        clientPhone: invoiceClient?.mobile ?? '',
        clientGstin: invoiceClient?.gstNo ?? '',
        clientShipToAddress: invoiceClient?.shipToAddress || invoiceClient?.billingAddress || '',
        clientShipToPlace: invoiceClient?.shipToPlace || invoiceClient?.place || '',
        clientShipToState: invoiceClient?.shipToState || invoiceClient?.state || '',
        clientShipToZipCode: invoiceClient?.shipToZipCode || invoiceClient?.zipCode || '',
        destination: formValues.destination,
        transport: primaryDc.transport ?? '',
        transportId: primaryDc.transportId ?? undefined,
        transportAddress: primaryDc.transportAddress ?? undefined,
        transportGstNo: primaryDc.transportGstNo ?? undefined,
        vehicleNo: formValues.vehicleNo,
        docNo: '',
        shipmentDate: primaryDc.createdAt ?? null,
        totalPkgs: dcs.reduce((s, dc) => s + dc.boxCount, 0),
        agentName: primaryDc.agentName ?? '',
        items: invoiceItems,
        grossAmount, discountPct, discountAmount, freightAmount, taxableValue,
        cgstRate: isInterState ? 0 : halfTax, cgstAmount,
        sgstRate: isInterState ? 0 : halfTax, sgstAmount,
        igstRate: isInterState ? taxRate : 0, igstAmount, totalTaxAmount, roundOff, totalAmount,
        amountInWords: this.amountToWords(totalAmount),
        taxSummary,
        packingListIds,
      });

      await Promise.all([this.refreshDeliveryChallans(), this.refreshInvoices(), this.refreshPickListsAndPackingLists()]);
      this.multiInvoiceClientId.set(null);
      this.selectedDcIdsForInvoice.set(new Set());
      this.listTab.set('invoices');
      this.mode.set('list');

      await Swal.fire({
        icon: 'success',
        title: 'Invoice ' + invoice.invoiceNo + ' Generated!',
        html: '<p style="font-size:13px">' + invoice.invoiceNo + ': <strong>&#x20B9;' + invoice.totalAmount.toLocaleString('en-IN') + '</strong> from ' + dcs.length + ' Delivery Challans</p>',
        showConfirmButton: true,
        showDenyButton: true,
        showCancelButton: true,
        confirmButtonText: 'Print Invoice',
        denyButtonText: 'Download Excel',
        cancelButtonText: 'Close',
        confirmButtonColor: '#4f46e5',
        denyButtonColor: '#059669',
      }).then(async (res) => {
        if (res.isConfirmed) await this.reprintInvoice(invoice);
        if (res.isDenied) await this.downloadInvoiceExcel(invoice);
      });
    } catch (err: any) {
      const text = err?.message === 'already_has_invoice'
        ? 'One or more selected Delivery Challans have already been invoiced.'
        : err?.message === 'dc_partially_delivered'
          ? 'One or more selected Delivery Challans are being delivered in parts — bill those with "Deliver" on the DC History tab.'
        : err?.message === 'dc_not_found'
          ? 'One or more selected Delivery Challans could not be found. Refresh and try again.'
          : err?.message ?? 'Unable to generate invoice.';
      await Swal.fire({ icon: 'error', title: 'Invoice Generation Failed', text });
      await this.refreshDeliveryChallans();
    } finally {
      this.isGeneratingInvoice.set(false);
    }
  }

  // ─── Generate flow ─────────────────────────────────────────────────────────

  async initiateGenerate(pickList: PickList) {
    if (!pickList.id) return;
    if (pickList.type === 'bulk') {
      await this.generateBulkPackingList(pickList);
      return;
    }

    // A Pick List can be packed in several batches, so existing Packing
    // Lists (shown separately via getPackingListsForPickList in the
    // template) do NOT block generating another one — only how much picked
    // quantity is still un-packed determines what's offered here.
    const lines = await this.pickListService.ensureLegacyPickListLines(pickList);
    const packableLines = lines
      .filter((l) => !!l.barcode && ((l.pickedQty || 0) - (l.packedIntoPackingListsQty || 0)) > 0)
      .map((l) => ({ ...l, sourcePickListId: pickList.id! }));

    if (!packableLines.length) {
      await Swal.fire({
        icon: 'info',
        title: 'Nothing New to Pack',
        text: 'Every picked unit on this Pick List has already been carried into a Packing List. Pick more items to generate another batch.',
      });
      return;
    }

    // Group packable lines by customer (clientId) — one packing list per customer,
    // even when that customer spans multiple Sales Orders within this Pick List.
    const customerGroupMap = new Map<string, { salesOrderIds: Set<string>; salesNos: Set<string>; clientId: string; clientName: string; lines: Array<PickListLine & { sourcePickListId: string }> }>();
    for (const line of packableLines) {
      const clientId = line.clientId ?? pickList.clientId;
      const key = clientId;
      if (!customerGroupMap.has(key)) {
        customerGroupMap.set(key, {
          salesOrderIds: new Set(),
          salesNos: new Set(),
          clientId,
          clientName: line.clientName ?? pickList.clientName,
          lines: [],
        });
      }
      const group = customerGroupMap.get(key)!;
      if (line.salesOrderId) group.salesOrderIds.add(line.salesOrderId);
      if (line.salesNo) group.salesNos.add(line.salesNo);
      group.lines.push(line);
    }
    const customerGroups = [...customerGroupMap.values()].map((g) => ({
      ...g,
      salesOrderIds: [...g.salesOrderIds],
      salesNos: [...g.salesNos],
    }));
    const remainingQty = (l: PickListLine) => Math.max(0, (l.pickedQty || 0) - (l.packedIntoPackingListsQty || 0));

    const totalQty = packableLines.reduce((s, l) => s + remainingQty(l), 0);
    const partCount = new Set(packableLines.map((l) => String(l.group ?? '').trim() || 'General')).size;
    const customerRows = customerGroups.map((g) => {
      const qty = g.lines.reduce((s, l) => s + remainingQty(l), 0);
      return `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 10px;border-radius:8px;background:#f8fafc;margin-top:6px">
        <span style="font-size:12px;font-weight:600">${g.clientName} — ${g.salesNos.join(', ')}</span>
        <span style="font-size:11px;color:#0f766e;font-weight:700">${g.lines.length} lines · ${qty} pcs</span>
      </div>`;
    }).join('');

    const result = await Swal.fire({
      icon: 'question',
      title: 'Generate Packing Lists?',
      html: `
        <div style="text-align:left;font-size:13px">
          <p><strong>Pick List:</strong> ${pickList.pickListNo}</p>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:12px 0">
            <div style="background:#ecfeff;border-radius:10px;padding:10px;text-align:center">
              <div style="font-size:11px;color:#0f766e;font-weight:700;text-transform:uppercase">Customers</div>
              <div style="font-size:24px;font-weight:700;color:#0f766e">${customerGroups.length}</div>
            </div>
            <div style="background:#eef2ff;border-radius:10px;padding:10px;text-align:center">
              <div style="font-size:11px;color:#4338ca;font-weight:700;text-transform:uppercase">Qty to Pack</div>
              <div style="font-size:24px;font-weight:700;color:#4338ca">${totalQty}</div>
            </div>
            <div style="background:#f0fdf4;border-radius:10px;padding:10px;text-align:center">
              <div style="font-size:11px;color:#15803d;font-weight:700;text-transform:uppercase">Parts</div>
              <div style="font-size:24px;font-weight:700;color:#15803d">${partCount}</div>
            </div>
          </div>
          <p style="font-size:11px;color:#64748b;margin-bottom:2px">A separate packing list will be created per customer:</p>
          ${customerRows}
        </div>`,
      showCancelButton: true,
      confirmButtonText: `Generate ${customerGroups.length} Packing List${customerGroups.length > 1 ? 's' : ''}`,
      confirmButtonColor: '#0f766e',
    });

    if (!result.isConfirmed) return;

    this.isGenerating.set(true);
    try {
      const createdIds: string[] = [];
      for (const group of customerGroups) {
        const packingListId = await this.packingListService.createGeneratedPackingList({
          packingListNo: `PK-${Date.now()}`,
          pickListIds: [pickList.id],
          pickListNos: [pickList.pickListNo],
          salesOrderIds: group.salesOrderIds,
          salesNos: group.salesNos,
          clientId: group.clientId,
          clientName: group.clientName,
          packingMode: 'customer',
          lines: group.lines,
        });
        createdIds.push(packingListId);
      }

      this.listTab.set('packing');
      const firstCreated = await this.packingListService.getPackingListByIdOnce(createdIds[0]);
      await this.refreshPickListsAndPackingLists();
      if (!firstCreated) { this.mode.set('list'); return; }

      const nextStep = await Swal.fire({
        icon: 'success',
        title: `${createdIds.length} Packing List${createdIds.length > 1 ? 's' : ''} Generated`,
        text: customerGroups.length > 1
          ? `One packing list per customer. Starting with ${customerGroups[0].clientName} — ${customerGroups[0].salesNos.join(', ')}.`
          : 'Start carton packing now or review the list first.',
        showCancelButton: true,
        confirmButtonText: 'Start Packing Now',
        cancelButtonText: 'Review List',
        confirmButtonColor: '#16a34a',
        cancelButtonColor: '#64748b',
      });

      if (nextStep.isConfirmed) await this.startPacking(firstCreated);
      else await this.openView(firstCreated);
    } catch (error: any) {
      const msg = error?.message === 'no_packable_lines'
        ? 'No packable lines found.'
        : error?.message ?? 'Unable to generate the Packing List.';
      await Swal.fire({ icon: 'error', title: 'Generation Failed', text: msg });
    } finally {
      this.isGenerating.set(false);
    }
  }

  // ─── Open / Start packing ──────────────────────────────────────────────────

  // Dispatch Info for a Packing List being opened: what was saved on it, else
  // the client's Agent / mapped transport from Client Master. No transport
  // default once a DC exists — that dispatch already went out without one.
  private async loadDispatchInfo(packingList: PackingList): Promise<void> {
    const needsTransport = !packingList.transport && !packingList.transportId
      && !packingList.noTransport && !(packingList.dcGeneratedKeys ?? []).length;
    const client = packingList.clientId && (!packingList.agentName || needsTransport)
      ? await this.clientService.getClientByIdOnce(packingList.clientId).catch(() => null)
      : null;
    const fallback = needsTransport ? await this.transportService.getDefaultTransportOnce(client) : null;
    this.agentName.set(packingList.agentName || client?.agentName || '');
    this.transport.set(packingList.transport || fallback?.transportName || '');
    this.transportId.set(packingList.transportId || fallback?.id || '');
    this.transportAddress.set(packingList.transportAddress || fallback?.transportAddress || '');
    this.transportGstNo.set(packingList.transportGstNo || fallback?.gstNo || '');
    this.transportCleared.set(packingList.noTransport === true);
  }

  async openView(packingList: PackingList) {
    if (!packingList.id) return;
    const [fresh, lines] = await Promise.all([
      this.packingListService.getPackingListByIdOnce(packingList.id),
      this.packingListService.getPackingListLinesOnce(packingList.id),
    ]);
    const loaded = fresh ?? packingList;
    // Re-opened after a line edit: keep the Dispatch Info on screen, which may
    // hold a transport the user picked but hasn't saved yet.
    const alreadyOpen = this.viewPackingList()?.id === loaded.id;
    this.viewPackingList.set(loaded);
    this.viewLines.set(lines);
    if (!alreadyOpen) await this.loadDispatchInfo(loaded);
    this.mode.set('view');
  }

  async startPacking(packingList: PackingList) {
    if (!packingList.id) return;
    const [fresh, lines] = await Promise.all([
      this.packingListService.getPackingListByIdOnce(packingList.id),
      this.packingListService.getPackingListLinesOnce(packingList.id),
    ]);
    const loaded = fresh ?? packingList;
    this.livePackingList.set(loaded);
    this.liveLines.set(lines);

    this.liveMrpByBarcode.set(await this.designService.getMrpByBarcodeMap());

    await this.loadDispatchInfo(loaded);
    this.mode.set('live-pack');
    this.packFeedback.set('idle');
    this.barcodeInput.set('');
    this.scanQty.set(1);
    this.cartonInput.set('');
    this.activeCartonNo.set('');
    this.activePartyId.set('');
    const groups = this.liveLinesByCustomer();
    const firstPending = groups.findIndex((g) => g.lines.some((l) => l.status !== 'completed'));
    this.currentCustomerIndex.set(firstPending >= 0 ? firstPending : 0);
    this.scannerMessage.set('Scan carton box no to begin packing.');
  }

  // ─── Bulk Packing ──────────────────────────────────────────────────────────

  bulkPackingListId = signal<string | null>(null);

  // A Bulk Pick List has exactly one Bulk Packing List (one customer, and
  // picking is locked once completed) — created idempotently by the service.
  private async generateBulkPackingList(pickList: PickList) {
    if (this.isGenerating()) return;
    const result = await Swal.fire({
      icon: 'question',
      title: 'Generate Bulk Packing List?',
      html: `<p style="font-size:13px"><strong>${pickList.pickListNo}</strong> · ${pickList.clientName}<br>${this.getRemainingToPackQty(pickList)} picked piece(s) to pack.</p>`,
      showCancelButton: true,
      confirmButtonText: 'Generate & Start Bulk Packing',
      confirmButtonColor: '#ea580c',
    });
    if (!result.isConfirmed) return;

    this.isGenerating.set(true);
    try {
      const packingListId = await this.packingListService.createBulkPackingList(pickList.id!);
      await this.refreshPickListsAndPackingLists();
      this.listTab.set('packing');
      this.bulkPackingListId.set(packingListId);
      this.mode.set('bulk-pack');
    } catch (err: any) {
      await Swal.fire({ icon: 'error', title: 'Generation Failed', text: err instanceof BulkFlowError ? err.message : err?.message ?? 'Unable to generate the Bulk Packing List.' });
    } finally {
      this.isGenerating.set(false);
    }
  }

  openBulkPacking(packingList: PackingList) {
    if (!packingList.id) return;
    this.bulkPackingListId.set(packingList.id);
    this.mode.set('bulk-pack');
  }

  closeBulkPacking() {
    this.bulkPackingListId.set(null);
    this.cancel();
  }

  // Bulk Packing hands off to the regular Packing List view for DC
  // generation, so the one existing DC flow (dispatch info, duplicate guard,
  // Flat Rate/Discount, LR, print) is reused unchanged — and its Generate
  // button stays a direct click, which the print popup needs.
  async proceedToDCFromBulkPacking(packingListId: string) {
    const packingList = await this.packingListService.getPackingListByIdOnce(packingListId);
    this.bulkPackingListId.set(null);
    if (!packingList) { this.cancel(); return; }
    await this.refreshPickListsAndPackingLists();
    await this.openView(packingList);
  }

  getLineMrp(line: PackingListLine): number {
    return this.liveMrpByBarcode().get(line.barcode ?? '') ?? 0;
  }

  // ─── Carton & scan actions ─────────────────────────────────────────────────

  activateCarton() {
    const cartonNo = this.cartonInput().trim();
    if (!cartonNo) {
      this.flashPackFeedback('error', 'Scan or enter a carton box number first.');
      return;
    }
    const existing = this.livePackingList()?.cartons.find(
      (c) => c.cartonNo.toLowerCase() === cartonNo.toLowerCase()
    );
    if (existing?.cartonStatus === 'sealed') {
      this.flashPackFeedback('error', `Carton ${existing.cartonNo} is sealed. Create a new carton.`);
      return;
    }
    this.activeCartonNo.set(existing?.cartonNo ?? cartonNo);
    this.cartonInput.set(existing?.cartonNo ?? cartonNo);
    this.flashPackFeedback(
      'success',
      existing
        ? `Continuing carton ${existing.cartonNo}. Scan an item barcode next.`
        : `Carton ${cartonNo} is ready. Scan an item barcode next.`
    );
  }

  setActiveCarton(cartonNo: string) {
    const carton = this.livePackingList()?.cartons.find((c) => c.cartonNo === cartonNo);
    if (carton?.cartonStatus === 'sealed') {
      this.flashPackFeedback('error', `Carton ${cartonNo} is sealed. Create a new carton to continue packing.`);
      return;
    }
    this.activeCartonNo.set(cartonNo);
    this.cartonInput.set(cartonNo);
    this.flashPackFeedback('success', `Carton ${cartonNo} is active. Scan an item barcode next.`);
  }

  setActiveParty(salesOrderId: string) {
    if (this.activePartyId() === salesOrderId) {
      this.activePartyId.set('');
    } else {
      this.activePartyId.set(salesOrderId);
    }
  }

  advanceToNextCustomer() {
    const nextGroups = this.liveLinesByCustomer();
    const next = this.currentCustomerIndex() + 1;
    if (next < nextGroups.length) {
      this.currentCustomerIndex.set(next);
      this.activeBoxNo.set('');
      this.boxInput.set('');
    }
  }

  onScanQtyChange(value: any) {
    this.scanQty.set(Math.max(1, Math.floor(Number(value) || 1)));
  }

  async submitPackingScan() {
    const packingList = this.livePackingList();
    if (!packingList?.id) return;

    const cartonNo = this.activeCartonNo().trim() || this.cartonInput().trim();
    const barcode = this.barcodeInput().trim();
    const qty = Math.max(1, Math.floor(Number(this.scanQty()) || 1));

    if (!cartonNo) { this.flashPackFeedback('error', 'Scan carton box no before scanning items.'); return; }
    if (!barcode) { this.flashPackFeedback('error', 'Scan or enter an item barcode.'); return; }

    const activeCarton = this.livePackingList()?.cartons.find((c) => c.cartonNo === cartonNo);
    if (activeCarton?.cartonStatus === 'sealed') {
      this.flashPackFeedback('error', `Carton ${cartonNo} is sealed. Activate a different carton.`);
      return;
    }

    this.isSubmitting.set(true);
    try {
      const activeSalesOrderId = this.activePartyId() || undefined;
      const result = await this.packingListService.processScan(packingList.id, cartonNo, barcode, qty, activeSalesOrderId);

      this.activeCartonNo.set(result.carton.cartonNo);
      this.cartonInput.set(result.carton.cartonNo);
      this.barcodeInput.set('');
      this.scanQty.set(1);

      this.liveLines.update((lines) =>
        lines
          .map((l) => (l.lineId === result.line.lineId ? result.line : l))
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      );

      this.livePackingList.update((current) => {
        if (!current) return current;
        return {
          ...current,
          totalPackedQty: result.totalPackedQty,
          completedLineCount: result.completedLineCount,
          cartonCount: result.cartonCount,
          status: result.status,
          partSummaries: result.partSummaries,
          partyProgress: result.partyProgress,
          cartons: this.mergeCarton(current.cartons ?? [], result.carton),
          items: this.liveLines().map((l) => (l.lineId === result.line.lineId ? result.line : l)),
        };
      });

      this.flashPackFeedback('success', `${qty} pc packed into carton ${result.carton.cartonNo}.`);

      if (result.packingListCompleted) {
        await Swal.fire({
          icon: 'success',
          title: 'Packing Completed!',
          html: `<p style="font-size:13px">All items have been fully packed.</p>
            ${result.stockDeducted
              ? '<p style="font-size:12px;color:#047857;margin-top:6px">&#10003; Inventory stock has been automatically reduced.</p>'
              : '<p style="font-size:12px;color:#b45309;margin-top:6px">&#9888; Stock deduction could not be applied &mdash; please verify inventory manually.</p>'
            }`,
          timer: 3500,
          showConfirmButton: false,
        });
      }
    } catch (error: any) {
      const msg = this.mapPackError(error?.message ?? '');
      this.flashPackFeedback('error', msg);
    } finally {
      this.isSubmitting.set(false);
    }
  }

  async sealActiveCarton() {
    const packingList = this.livePackingList();
    const cartonNo = this.activeCartonNo().trim();
    if (!packingList?.id || !cartonNo) return;

    const carton = packingList.cartons.find((c) => c.cartonNo === cartonNo);
    if (!carton) return;
    if (carton.cartonStatus === 'sealed') {
      await Swal.fire({ toast: true, position: 'top-end', icon: 'info', title: 'Already sealed', timer: 1500, showConfirmButton: false });
      return;
    }

    const result = await Swal.fire({
      icon: 'question',
      title: `Seal Carton ${cartonNo}?`,
      html: `<p style="font-size:13px">This carton has <strong>${carton.entries.length}</strong> line${carton.entries.length !== 1 ? 's' : ''} and <strong>${carton.totalQty}</strong> pcs. Once sealed, no more items can be added.</p>`,
      showCancelButton: true,
      confirmButtonText: 'Seal Carton',
      confirmButtonColor: '#0f766e',
    });
    if (!result.isConfirmed) return;

    this.isSealingCarton.set(true);
    try {
      await this.packingListService.sealCarton(packingList.id, cartonNo);
      this.livePackingList.update((current) => {
        if (!current) return current;
        return {
          ...current,
          cartons: current.cartons.map((c) =>
            c.cartonNo === cartonNo ? { ...c, cartonStatus: 'sealed' as const } : c
          ),
        };
      });
      this.activeCartonNo.set('');
      this.cartonInput.set('');
      this.flashPackFeedback('success', `Carton ${cartonNo} sealed. Scan a new carton to continue.`);
    } catch {
      this.flashPackFeedback('error', 'Failed to seal carton. Please try again.');
    } finally {
      this.isSealingCarton.set(false);
    }
  }

  // ─── Invoice Generation ────────────────────────────────────────────────────

  // Business rule: ONE Packing List / DC = ONE Invoice. Going forward a
  // Packing List produces exactly one DC (see generateAndPrintDC), but a
  // Packing List created before that fix can still carry several legacy
  // per-Sales-Order DC docs — so this always consolidates every DC on the
  // Packing List into a single Invoice covering all their items, rather than
  // looping one Invoice per DC. InvoiceService.createInvoice() gates on the
  // Packing List's own `invoiceId`, so at most one Invoice is ever created
  // per Packing List no matter how many DC docs it has or how many times
  // this is clicked/retried.
  // Entry point from the DC History tab — Invoice generation happens off the
  // Delivery Challan now (DC must exist first), not off the Packing List
  // screen. Resolves the owning Packing List and delegates to the existing
  // generateInvoice() flow, which is unchanged.
  async generateInvoiceForDC(dc: DeliveryChallan): Promise<void> {
    if (!dc.packingListId || this.isGeneratingInvoice()) return;
    const packingList = await this.packingListService.getPackingListByIdOnce(dc.packingListId);
    if (!packingList) {
      await Swal.fire({ icon: 'error', title: 'Packing List Not Found', text: 'The Packing List for this Delivery Challan could not be found.' });
      return;
    }
    await this.generateInvoice(packingList);
  }

  // `delivery` set = bill just that partial/balance delivery of one DC (from
  // openDeliveryDialog); unset = the original full-quantity flow.
  async generateInvoice(packingList: PackingList, delivery?: PendingDelivery): Promise<void> {
    if (!packingList.id || this.isGeneratingInvoice()) return;

    const dcs = delivery ? [delivery.dc] : await this.dcService.getDCsByPackingListIdOnce(packingList.id);
    if (!dcs.length) {
      await Swal.fire({ icon: 'warning', title: 'No Delivery Challan Yet', text: 'Generate the Delivery Challan before creating an Invoice.' });
      return;
    }

    // Once a DC has gone out in parts, a full-DC invoice would bill the
    // already-delivered qty a second time — the balance can only be billed
    // as its own delivery.
    const partialDc = delivery ? undefined : dcs.find(hasPartialDeliveries);
    if (partialDc) {
      const summary = summarizeDCDelivery(partialDc);
      const invoiceNos = summary.deliveries.map((d) => d.invoiceNo).filter(Boolean);
      const result = await Swal.fire({
        icon: 'info',
        title: 'Delivered in Parts',
        html: '<p style="font-size:13px">' + partialDc.dcNo + ' is being delivered in parts — Delivered <strong>' + summary.deliveredQty
          + '</strong> of ' + summary.originalQty + ', Balance <strong>' + summary.balanceQty + '</strong>.'
          + (invoiceNos.length ? '<br>Invoices: <strong>' + invoiceNos.join(', ') + '</strong>' : '') + '</p>',
        showConfirmButton: true,
        showDenyButton: summary.balanceQty > 0,
        showCancelButton: true,
        confirmButtonText: 'Reprint Invoices',
        denyButtonText: 'Deliver Balance',
        cancelButtonText: 'Close',
        confirmButtonColor: '#4f46e5',
        denyButtonColor: '#2563eb',
      });
      if (result.isConfirmed) {
        const existing = await this.invoiceService.getInvoicesByDCIdsOnce([partialDc.id!]);
        for (const inv of existing) await this.reprintInvoice(inv);
      } else if (result.isDenied) {
        await this.openDeliveryDialog(partialDc);
      }
      return;
    }

    // Set only on an explicit "Generate New Invoice" override below —
    // createInvoice() otherwise atomically rejects a second invoice for the
    // same Packing List, closing the double-click/two-tab race a plain
    // pre-check can't.
    let allowDuplicateInvoice = false;

    const existingInvoices = delivery ? [] : await this.invoiceService.getInvoicesByPackingListIdOnce(packingList.id);
    // A delivery bills a view of its DC cut down to just this delivery's qty,
    // so every item/tax/total computation below works unchanged.
    const deliveryItems = delivery ? buildDeliveryItems(delivery.dc, delivery.requested) : [];
    let dcsToInvoice = delivery ? [dcWithItems(delivery.dc, deliveryItems)] : dcs;

    if (existingInvoices.length) {
      const result = await Swal.fire({
        icon: 'info',
        title: 'Invoice Already Generated',
        html: '<p style="font-size:13px">Invoice(s) already exist: <strong>' + existingInvoices.map((i) => i.invoiceNo).join(', ') + '</strong></p>',
        showConfirmButton: true,
        showDenyButton: true,
        showCancelButton: true,
        confirmButtonText: 'Reprint Existing',
        denyButtonText: 'Generate New Invoice',
        cancelButtonText: 'Close',
        confirmButtonColor: '#4f46e5',
        denyButtonColor: '#d97706',
      });
      if (result.isConfirmed) { for (const inv of existingInvoices) await this.reprintInvoice(inv); return; }
      if (!result.isDenied) return;
      allowDuplicateInvoice = true;
    }

    const primaryDc = dcsToInvoice[0];

    // Every DC on this Packing List belongs to the same client — margin and
    // discount are read once here, from Client Master, and applied
    // automatically (no manual entry / override).
    const invoiceClient = await this.clientService.getClientForDC(packingList.clientId, packingList.clientName);
    if (!invoiceClient) {
      await Swal.fire({ icon: 'error', title: 'Client Not Found', text: `Client "${packingList.clientName}" was not found in Client Master, so its Margin%/Discount% cannot be applied. Fix the client before generating the Invoice.` });
      return;
    }
    const marginPct = invoiceClient?.marginPct ?? 0;
    const clientDiscountPct = invoiceClient?.discountPct ?? 0;
    // DCs generated with a Flat Rate/Discount bill their own discount; all
    // others keep the Client Master Discount% (resolveInvoiceDiscountPct).
    let invoiceDiscountPct: number;
    try {
      invoiceDiscountPct = resolveInvoiceDiscountPct(dcsToInvoice, clientDiscountPct);
    } catch (err: any) {
      await Swal.fire({ icon: 'error', title: 'Cannot Invoice Together', text: err?.message ?? 'The Delivery Challans carry different discounts.' });
      return;
    }
    const discountSource = dcsToInvoice.some(dcHasPricingOverride) ? 'from DC' : 'from Client Master';

    const { value: formValues } = await Swal.fire({
      title: 'Invoice Settings',
      html: '<div style="text-align:left;font-size:13px">'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Default HSN/SAC Code (used only if a product isn\'t in the standard list)</label>'
        + '<input id="inv-hsn" class="swal2-input" style="margin:0;width:100%" value="62059090"></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Discount % (' + discountSource + ')</label>'
        + '<input class="swal2-input" style="margin:0;width:100%;background:#f3f4f6" value="' + invoiceDiscountPct + '" disabled></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Tax Rate % (total GST)</label>'
        + '<input id="inv-tax" type="number" class="swal2-input" style="margin:0;width:100%" value="5"></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Freight (&#x20B9;, added after discount &amp; taxed with the goods)</label>'
        + '<input id="inv-freight" type="number" min="0" step="0.01" class="swal2-input" style="margin:0;width:100%" value="0"></div>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Vehicle No.</label>'
        + '<input id="inv-vehicle" class="swal2-input" style="margin:0;width:100%" value=""></div>'
        + '<div><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Destination</label>'
        + '<input id="inv-dest" class="swal2-input" style="margin:0;width:100%" value="' + (primaryDc?.place || packingList.clientName || '') + '"></div>'
        + '</div>',
      showCancelButton: true,
      confirmButtonText: 'Generate Invoice',
      confirmButtonColor: '#4f46e5',
      preConfirm: () => {
        const freight = Number((document.getElementById('inv-freight') as HTMLInputElement).value || 0);
        if (!Number.isFinite(freight) || freight < 0) {
          Swal.showValidationMessage('Freight must be 0 or a positive amount.');
          return false;
        }
        return {
          hsnSac: (document.getElementById('inv-hsn') as HTMLInputElement).value.trim() || '62059090',
          taxRate: Number((document.getElementById('inv-tax') as HTMLInputElement).value) || 5,
          freightAmount: Math.round(freight * 100) / 100,
          vehicleNo: (document.getElementById('inv-vehicle') as HTMLInputElement).value.trim(),
          destination: (document.getElementById('inv-dest') as HTMLInputElement).value.trim(),
        };
      },
    });
    if (!formValues) return;

    this.isGeneratingInvoice.set(true);
    try {
      const loaded = (await this.packingListService.getPackingListByIdOnce(packingList.id)) ?? packingList;
      const { taxRate, hsnSac: defaultHsnSac } = formValues;
      const discountPct = invoiceDiscountPct;
      const halfTax = taxRate / 2;

      // Consolidate every DC on this Packing List into ONE Invoice: items,
      // Sales Orders and package count are merged across all of dcsToInvoice
      // (normally just one DC; several only for pre-fix legacy Packing Lists —
      // see the doc comment above) so the Invoice's items/quantities exactly
      // mirror everything packed under this Packing List, including any
      // additional/extra scanned items each DC already carries.
      const clientName = invoiceClient?.clientName || primaryDc.clientName || loaded.clientName;
      const clientId = loaded.clientId;

      // Price = MRP after Margin (Client Master), same basis as the DC —
      // Discount is layered on top only here, at the invoice-total level below.
      // A DC item can carry more than one MRP across its sizes (mrpBySize),
      // but an Invoice line has no size columns to show that in — so split
      // each DC item into one Invoice line per distinct MRP, quantity being
      // the sum of just the sizes billed at that MRP.
      const invoiceItems = dcsToInvoice.flatMap((dc) => dc.items.flatMap((dcItem) => {
        const qtyByMrp = new Map<number, number>();
        for (const [size, qty] of Object.entries(dcItem.sizeQty)) {
          const mrp = dcItem.mrpBySize?.[size] ?? dcItem.mrp;
          qtyByMrp.set(mrp, (qtyByMrp.get(mrp) ?? 0) + qty);
        }
        if (qtyByMrp.size === 0) qtyByMrp.set(dcItem.mrp, dcItem.total);
        // HSN/SAC is looked up per product (Design.group, carried through as
        // partName) from the standard list, not typed in by hand — the
        // dialog's HSN field is only a fallback for a product not in it.
        const hsnSac = resolveHsnCode(dcItem.partName, defaultHsnSac);
        return [...qtyByMrp.entries()].map(([mrp, quantity]) => {
          const price = invoiceUnitPrice(dc, dcItem, priceAfterMargin(mrp, marginPct));
          const amount = Math.round(quantity * price * 100) / 100;
          return {
            description: dcItem.partName,
            styleNo: dcItem.styleNo || undefined,
            sleeveType: dcItem.sleeveType || undefined,
            hsnSac, discountPct, taxRate, mrp, uom: 'NOS', quantity, price, amount,
          };
        });
      }));

      // A ₹0 line means its DC was built without MRP (e.g. Design Master
      // failed to load at DC time) — never bill that; the DC must be fixed first.
      const zeroPriced = invoiceItems.filter((i) => !(i.mrp > 0) || !(i.price > 0));
      if (zeroPriced.length > 0) {
        const names = [...new Set(zeroPriced.map((i) => [i.styleNo, i.sleeveType].filter(Boolean).join(' ') || i.description))];
        throw new Error(`${zeroPriced.length} line(s) on the Delivery Challan have MRP/Price ₹0 (${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''}). Correct the MRP in Design Master and regenerate the Delivery Challan before creating the Invoice.`);
      }

      const grossAmount = Math.round(invoiceItems.reduce((s, i) => s + i.amount, 0) * 100) / 100;
      const discountAmount = Math.round(grossAmount * discountPct / 100 * 100) / 100;
      // Freight is added after the discount and taxed with the goods (same
      // GST rate — composite supply), so it's part of the Taxable Value.
      const freightAmount = formValues.freightAmount;
      const taxableValue = Math.round((grossAmount - discountAmount + freightAmount) * 100) / 100;

      // GST type (CGST+SGST for an intra-state sale vs IGST for inter-state)
      // depends on the seller's own state (Company Settings) vs the client's
      // Place of Supply — the client's Ship To state when it genuinely
      // differs from the Bill To Address, otherwise their Bill To state.
      // Shared with the E-Invoice/IRN payload builder (einvoice.service.ts)
      // via resolveGstPlaceOfSupply so the printed Invoice and its e-Invoice
      // always agree on which tax type was charged.
      const company = await this.companySettingsService.getCompanySettingsOnce();
      const shipToDiffers = !!invoiceClient?.shipToAddress && !invoiceClient.shipToSameAsBilling &&
        invoiceClient.shipToAddress.trim() !== (invoiceClient?.billingAddress ?? '').trim();
      const { isInterState, buyerStateUnresolved, shipToStateUnresolved } = resolveGstPlaceOfSupply(
        company?.stateCode ?? '',
        invoiceClient?.gstNo,
        invoiceClient?.state,
        shipToDiffers,
        invoiceClient?.shipToState
      );

      // Never guess CGST+SGST vs IGST when the buyer's state can't be
      // resolved — a blank/unrecognized State on the client silently fell
      // back to "same as seller" here in the past, wrongly charging
      // CGST+SGST on an inter-state sale. Block and make the operator fix
      // Client Master instead.
      if (buyerStateUnresolved || shipToStateUnresolved) {
        throw new Error(
          buyerStateUnresolved
            ? `Client's State ("${invoiceClient?.state}") doesn't match a recognized Indian state name, so IGST vs CGST+SGST can't be determined reliably — fix the State field in Client Master (or set a valid client GSTIN) before generating this invoice.`
            : `Client's Ship To State ("${invoiceClient?.shipToState}") doesn't match a recognized Indian state name, so the Place of Supply can't be determined reliably — fix the Ship To State field in Client Master before generating this invoice.`
        );
      }

      const cgstAmount = isInterState ? 0 : Math.round(taxableValue * halfTax / 100 * 100) / 100;
      const sgstAmount = cgstAmount;
      const igstAmount = isInterState ? Math.round(taxableValue * taxRate / 100 * 100) / 100 : 0;
      const totalTaxAmount = Math.round((cgstAmount + sgstAmount + igstAmount) * 100) / 100;
      const rawTotal = taxableValue + totalTaxAmount;
      const totalAmount = Math.round(rawTotal);
      const roundOff = Math.round((totalAmount - rawTotal) * 100) / 100;

      // GST invoices break the tax summary down per HSN/SAC code, not one
      // blended row — items can now carry different codes (see
      // resolveHsnCode above). Each group's own gross gets the same
      // Discount%/Tax% applied as the invoice-level totals above; the
      // invoice's own taxableValue/cgstAmount/sgstAmount (used for the
      // printed "Total" row) stay computed from the overall gross, not a sum
      // of these per-group roundings.
      const grossByHsn = new Map<string, number>();
      for (const item of invoiceItems) grossByHsn.set(item.hsnSac, (grossByHsn.get(item.hsnSac) ?? 0) + item.amount);
      const taxSummary = [...grossByHsn.entries()].map(([hsn, groupGross]) => {
        const groupTaxable = Math.round((groupGross - groupGross * discountPct / 100) * 100) / 100;
        const groupCgst = isInterState ? 0 : Math.round(groupTaxable * halfTax / 100 * 100) / 100;
        const groupIgst = isInterState ? Math.round(groupTaxable * taxRate / 100 * 100) / 100 : 0;
        return {
          hsnSac: hsn,
          taxableValue: groupTaxable,
          cgstRate: isInterState ? 0 : halfTax, cgstAmount: groupCgst,
          sgstRate: isInterState ? 0 : halfTax, sgstAmount: groupCgst,
          igstRate: isInterState ? taxRate : 0, igstAmount: groupIgst,
        };
      });
      // Freight gets its own SAC row so the summary still totals to Taxable Value.
      if (freightAmount > 0) {
        const freightCgst = isInterState ? 0 : Math.round(freightAmount * halfTax / 100 * 100) / 100;
        const freightIgst = isInterState ? Math.round(freightAmount * taxRate / 100 * 100) / 100 : 0;
        taxSummary.push({
          hsnSac: FREIGHT_SAC,
          taxableValue: freightAmount,
          cgstRate: isInterState ? 0 : halfTax, cgstAmount: freightCgst,
          sgstRate: isInterState ? 0 : halfTax, sgstAmount: freightCgst,
          igstRate: isInterState ? taxRate : 0, igstAmount: freightIgst,
        });
      }

      const mergedSalesOrderIds = [...new Set(dcsToInvoice.flatMap((dc) => dc.salesOrderIds.length ? dc.salesOrderIds : loaded.salesOrderIds))];
      const mergedSalesNos = [...new Set(dcsToInvoice.flatMap((dc) => dc.salesNos.length ? dc.salesNos : loaded.salesNos))];
      // PO Number(s) — sourced from the DC(s)' own orderNo (already merged from
      // their Sales Orders' poNumber), re-merged across all DCs going into
      // this invoice the same way salesNos/salesOrderIds are above.
      const mergedOrderNos = [...new Set(
        dcsToInvoice.flatMap((dc) => (dc.orderNo || '').split(',').map((s) => s.trim()).filter(Boolean))
      )];

      const invoiceInput = {
        dcIds: dcsToInvoice.map((dc) => dc.id!),
        dcId: primaryDc.id!,
        dcNo: dcsToInvoice.map((dc) => dc.dcNo).join(', '),
        packingListId: loaded.id!,
        packingListNo: loaded.packingListNo,
        salesOrderIds: mergedSalesOrderIds,
        salesNos: mergedSalesNos,
        orderNo: mergedOrderNos.join(', '),
        clientId,
        clientName,
        // Invoice is a billing document — the client's Bill To Address.
        clientAddress: invoiceClient?.billingAddress ?? '',
        clientPlace: invoiceClient?.place ?? '',
        clientState: invoiceClient?.state ?? '',
        clientZipCode: invoiceClient?.zipCode ?? '',
        clientPhone: invoiceClient?.mobile ?? '',
        clientGstin: invoiceClient?.gstNo ?? '',
        // Ship To Address — from Client Master, falling back to the billing
        // address when the client has no distinct shipping address.
        clientShipToAddress: invoiceClient?.shipToAddress || invoiceClient?.billingAddress || '',
        clientShipToPlace: invoiceClient?.shipToPlace || invoiceClient?.place || '',
        clientShipToState: invoiceClient?.shipToState || invoiceClient?.state || '',
        clientShipToZipCode: invoiceClient?.shipToZipCode || invoiceClient?.zipCode || '',
        destination: formValues.destination,
        transport: primaryDc.transport ?? loaded.transport ?? '',
        transportId: primaryDc.transportId ?? loaded.transportId ?? undefined,
        transportAddress: primaryDc.transportAddress ?? loaded.transportAddress ?? undefined,
        transportGstNo: primaryDc.transportGstNo ?? loaded.transportGstNo ?? undefined,
        vehicleNo: formValues.vehicleNo,
        docNo: '',
        shipmentDate: delivery ? delivery.deliveryDate : (primaryDc.createdAt ?? null),
        totalPkgs: delivery ? delivery.boxCount : dcsToInvoice.reduce((s, dc) => s + dc.boxCount, 0),
        agentName: primaryDc.agentName ?? loaded.agentName ?? '',
        items: invoiceItems,
        grossAmount, discountPct, discountAmount, freightAmount, taxableValue,
        cgstRate: isInterState ? 0 : halfTax, cgstAmount,
        sgstRate: isInterState ? 0 : halfTax, sgstAmount,
        igstRate: isInterState ? taxRate : 0, igstAmount, totalTaxAmount, roundOff, totalAmount,
        amountInWords: this.amountToWords(totalAmount),
        taxSummary,
      };

      let deliveryNote = '';
      let invoice: Invoice;
      if (delivery) {
        const created = await this.invoiceService.createDeliveryInvoice(invoiceInput, {
          dcId: delivery.dc.id!,
          requested: delivery.requested,
          deliveryDate: delivery.deliveryDate,
          boxCount: delivery.boxCount,
          remarks: delivery.remarks,
        });
        invoice = created.invoice;
        const summary = summarizeDCDelivery(created.dc);
        deliveryNote = '<br>Delivery #' + (invoice.deliveryNo ?? '') + ' of ' + created.dc.dcNo + ': <strong>' + deliveryItems.reduce((s, i) => s + i.total, 0)
          + '</strong> pcs · Delivered ' + summary.deliveredQty + '/' + summary.originalQty + ' · Balance <strong>' + summary.balanceQty + '</strong>';
      } else {
        invoice = await this.invoiceService.createInvoice(invoiceInput, { allowDuplicate: allowDuplicateInvoice });
      }

      await Promise.all([this.refreshInvoices(), this.refreshDeliveryChallans()]);

      await Swal.fire({
        icon: 'success',
        title: 'Invoice ' + invoice.invoiceNo + ' Generated!',
        html: '<p style="font-size:13px">' + invoice.invoiceNo + ': <strong>&#x20B9;' + invoice.totalAmount.toLocaleString('en-IN') + '</strong>' + deliveryNote + '</p>',
        showConfirmButton: true,
        showDenyButton: true,
        showCancelButton: true,
        confirmButtonText: 'Print Invoice',
        denyButtonText: 'Download Excel',
        cancelButtonText: 'Close',
        confirmButtonColor: '#4f46e5',
        denyButtonColor: '#059669',
      }).then(async (res) => {
        if (res.isConfirmed) await this.reprintInvoice(invoice);
        if (res.isDenied) await this.downloadInvoiceExcel(invoice);
      });
    } catch (err: any) {
      const text = err?.message === 'already_has_invoice'
        ? 'An invoice has already been generated for this Packing List.'
        : err?.message === 'dc_partially_delivered'
          ? 'This Delivery Challan is being delivered in parts — bill the remaining quantity with "Deliver" on the DC History tab.'
          : err?.message ?? 'Unable to generate invoice.';
      await Swal.fire({ icon: 'error', title: 'Invoice Generation Failed', text });
      await Promise.all([this.refreshInvoices(), this.refreshDeliveryChallans()]);
    } finally {
      this.isGeneratingInvoice.set(false);
    }
  }

  // ─── Partial delivery ──────────────────────────────────────────────────────

  // Customer wants only part of a DC now (e.g. 80 of 100): pick the qty per
  // design/size, capped at each one's pending balance, then bill just that
  // through the normal Invoice Settings dialog (generateInvoice with a
  // delivery). Defaults to the full pending balance, so the full-quantity
  // case is one click. The rest stays open on the same DC for later
  // deliveries until delivered in full or explicitly closed.
  async openDeliveryDialog(dcIn: DeliveryChallan): Promise<void> {
    if (!dcIn.id || this.isGeneratingInvoice()) return;
    // Fresh copy — the list signal may be behind a delivery made elsewhere.
    const dc = (await this.dcService.getDCsByIdsOnce([dcIn.id]))[0] ?? dcIn;
    const summary = summarizeDCDelivery(dc);
    if (summary.balanceQty <= 0) {
      await Swal.fire({ icon: 'info', title: 'Nothing Pending', text: `${dc.dcNo} has no balance quantity left to deliver (${this.dcDeliveryStatusLabel[summary.status]}).` });
      await this.refreshDeliveryChallans();
      return;
    }

    const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    const sizes = dc.sizes.length ? dc.sizes : [...new Set(summary.rows.flatMap((r) => Object.keys(r.original)))];
    const pendingRows = summary.rows.filter((r) => r.balanceQty > 0);
    const cell = 'padding:4px 5px;border:1px solid #e5e7eb;font-size:11px;text-align:center';
    const head = '<tr style="background:#eef2ff">'
      + '<th style="' + cell + ';text-align:left">Design / Shade / Sleeve</th><th style="' + cell + '">MRP</th>'
      + sizes.map((sz) => '<th style="' + cell + '">' + esc(sz) + '</th>').join('')
      + '<th style="' + cell + '">Balance</th></tr>';
    const body = pendingRows.map((r) => '<tr>'
      + '<td style="' + cell + ';text-align:left"><strong>' + esc(r.item.styleNo) + '</strong> ' + esc(r.item.color) + (r.item.sleeveType ? ' · ' + esc(r.item.sleeveType) : '')
      + '<div style="font-size:10px;color:#6b7280">' + esc(r.item.partName) + ' · DC ' + r.originalQty + ' · Delivered ' + r.deliveredQty + '</div></td>'
      + '<td style="' + cell + '">' + (r.item.mrp || '-') + '</td>'
      + sizes.map((sz, si) => {
        const pending = r.balance[sz] ?? 0;
        if (pending <= 0) return '<td style="' + cell + ';color:#d1d5db">-</td>';
        return '<td style="' + cell + '"><input id="dl-q-' + r.itemIndex + '-' + si + '" data-bal="' + pending + '" type="number" min="0" max="' + pending + '" step="1" value="' + pending + '"'
          + ' style="width:52px;padding:2px 4px;border:1px solid #c7d2fe;border-radius:4px;text-align:center;font-size:12px">'
          + '<div style="font-size:9px;color:#6b7280">of ' + pending + '</div></td>';
      }).join('')
      + '<td style="' + cell + ';font-weight:700">' + r.balanceQty + '</td></tr>').join('');
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const label = 'display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px';

    const { value: picked } = await Swal.fire({
      title: 'Deliver — ' + esc(dc.dcNo),
      width: Math.min(1100, 420 + sizes.length * 70),
      html: '<div style="text-align:left;font-size:12px">'
        + '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:8px;font-size:12px">'
        + '<span>DC Qty: <strong>' + summary.originalQty + '</strong></span>'
        + '<span>Delivered: <strong style="color:#15803d">' + summary.deliveredQty + '</strong></span>'
        + '<span>Balance: <strong style="color:#b45309">' + summary.balanceQty + '</strong></span>'
        + '<span>Deliveries so far: <strong>' + summary.deliveries.length + '</strong></span></div>'
        + '<div style="display:flex;gap:6px;margin-bottom:6px">'
        + '<button type="button" id="dl-fill" style="padding:3px 8px;font-size:11px;border:1px solid #c7d2fe;border-radius:4px;background:#eef2ff;color:#4338ca">Fill full balance</button>'
        + '<button type="button" id="dl-clear" style="padding:3px 8px;font-size:11px;border:1px solid #e5e7eb;border-radius:4px;background:#fff;color:#374151">Clear all</button>'
        + '<button type="button" id="dl-xl-template" title="Excel of the pending balance (Deliver Qty pre-filled) - edit and upload back" style="padding:3px 8px;font-size:11px;border:1px solid #bbf7d0;border-radius:4px;background:#f0fdf4;color:#15803d">Download Excel</button>'
        + '<button type="button" id="dl-xl-upload" title="Fill this delivery&#39;s quantities from an Excel (Design, Shade, Sleeve, MRP, Size, Deliver Qty - or Barcode + Deliver Qty)" style="padding:3px 8px;font-size:11px;border:1px solid #16a34a;border-radius:4px;background:#16a34a;color:#fff">Upload Excel</button>'
        + '<input type="file" id="dl-xl-file" accept=".xlsx,.xls,.csv" style="display:none">'
        + '<span id="dl-total" style="margin-left:auto;font-weight:700;color:#1d4ed8"></span></div>'
        + '<div id="dl-xl-msg" style="display:none;margin-bottom:6px;padding:6px 8px;border-radius:4px;font-size:11px;max-height:120px;overflow:auto"></div>'
        + '<div style="overflow:auto;max-height:45vh"><table style="border-collapse:collapse;width:100%">' + head + body + '</table></div>'
        + '<div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap">'
        + '<div style="flex:1;min-width:140px"><label style="' + label + '">Delivery Date</label><input id="dl-date" type="date" class="swal2-input" style="margin:0;width:100%" value="' + todayStr + '"></div>'
        + '<div style="flex:1;min-width:120px"><label style="' + label + '">No. of Boxes</label><input id="dl-boxes" type="number" min="0" step="1" class="swal2-input" style="margin:0;width:100%" value="' + (summary.deliveries.length ? '' : dc.boxCount) + '"></div>'
        + '<div style="flex:2;min-width:200px"><label style="' + label + '">Remarks</label><input id="dl-remarks" class="swal2-input" style="margin:0;width:100%" placeholder="e.g. Customer requested 80 now"></div>'
        + '</div></div>',
      showCancelButton: true,
      confirmButtonText: 'Next: Invoice Settings',
      confirmButtonColor: '#2563eb',
      didOpen: (popup) => {
        const inputs = Array.from(popup.querySelectorAll<HTMLInputElement>('input[id^="dl-q-"]'));
        const totalEl = popup.querySelector<HTMLElement>('#dl-total')!;
        const recalc = () => {
          const total = inputs.reduce((s, i) => s + (Number(i.value) || 0), 0);
          totalEl.textContent = 'This delivery: ' + total + ' pcs · Balance after: ' + (summary.balanceQty - total);
        };
        inputs.forEach((i) => i.addEventListener('input', recalc));
        popup.querySelector('#dl-fill')!.addEventListener('click', () => { inputs.forEach((i) => (i.value = i.dataset['bal'] ?? '0')); recalc(); });
        popup.querySelector('#dl-clear')!.addEventListener('click', () => { inputs.forEach((i) => (i.value = '0')); recalc(); });
        popup.querySelector('#dl-xl-template')!.addEventListener('click', () => { void this.downloadDeliveryExcelTemplate(dc); });
        const fileInput = popup.querySelector<HTMLInputElement>('#dl-xl-file')!;
        const msgEl = popup.querySelector<HTMLElement>('#dl-xl-msg')!;
        popup.querySelector('#dl-xl-upload')!.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async () => {
          const file = fileInput.files?.[0];
          fileInput.value = '';
          if (!file) return;
          const showMsg = (ok: boolean, html: string) => {
            msgEl.style.display = 'block';
            msgEl.style.background = ok ? '#f0fdf4' : '#fef2f2';
            msgEl.style.border = '1px solid ' + (ok ? '#bbf7d0' : '#fecaca');
            msgEl.style.color = ok ? '#166534' : '#991b1b';
            msgEl.innerHTML = html;
          };
          try {
            const parsed = await this.readDeliveryExcel(dc, file);
            if (parsed.totalQty <= 0) {
              showMsg(false, '<strong>Nothing filled from ' + esc(file.name) + '.</strong><ul style="margin:4px 0 0 16px;list-style:disc">'
                + parsed.errors.slice(0, 50).map((e) => '<li>' + esc(e) + '</li>').join('') + '</ul>');
              return;
            }
            // The sheet IS this delivery: listed item/sizes get their qty, everything else 0.
            for (const r of pendingRows) {
              sizes.forEach((sz, si) => {
                const el = popup.querySelector<HTMLInputElement>('#dl-q-' + r.itemIndex + '-' + si);
                if (el) el.value = String(parsed.requested[r.itemIndex]?.[sz] ?? 0);
              });
            }
            recalc();
            showMsg(parsed.errors.length === 0,
              '<strong>Filled ' + parsed.totalQty + ' pcs from ' + parsed.matchedRows + ' row(s) of ' + esc(file.name) + '.</strong>'
              + (parsed.errors.length
                ? ' ' + parsed.errors.length + ' row(s) skipped:<ul style="margin:4px 0 0 16px;list-style:disc">'
                  + parsed.errors.slice(0, 50).map((e) => '<li>' + esc(e) + '</li>').join('')
                  + (parsed.errors.length > 50 ? '<li>…and ' + (parsed.errors.length - 50) + ' more</li>' : '') + '</ul>'
                : ' Review the quantities, then continue.'));
          } catch (err: any) {
            showMsg(false, 'Could not read the Excel file. ' + esc(err?.message ?? ''));
          }
        });
        recalc();
      },
      preConfirm: () => {
        const requested: ItemSizeQty = {};
        for (const r of pendingRows) {
          sizes.forEach((sz, si) => {
            const el = document.getElementById('dl-q-' + r.itemIndex + '-' + si) as HTMLInputElement | null;
            if (!el || el.value.trim() === '') return;
            const qty = Number(el.value);
            (requested[r.itemIndex] ??= {})[sz] = qty;
          });
        }
        const invalid = validateDeliveryQty(dc, requested);
        if (invalid) {
          Swal.showValidationMessage(invalid);
          return false;
        }
        const dateValue = (document.getElementById('dl-date') as HTMLInputElement).value;
        const deliveryDate = dateValue ? new Date(dateValue + 'T00:00:00') : new Date();
        if (Number.isNaN(deliveryDate.getTime())) {
          Swal.showValidationMessage('Enter a valid delivery date.');
          return false;
        }
        const boxCount = Number((document.getElementById('dl-boxes') as HTMLInputElement).value || 0);
        if (!Number.isInteger(boxCount) || boxCount < 0) {
          Swal.showValidationMessage('No. of Boxes must be a whole number.');
          return false;
        }
        return { requested, deliveryDate, boxCount, remarks: (document.getElementById('dl-remarks') as HTMLInputElement).value.trim() };
      },
    });
    if (!picked) return;

    const packingList = await this.packingListService.getPackingListByIdOnce(dc.packingListId);
    if (!packingList) {
      await Swal.fire({ icon: 'error', title: 'Packing List Not Found', text: 'The Packing List for this Delivery Challan could not be found.' });
      return;
    }
    await this.generateInvoice(packingList, { dc, ...picked });
  }

  // Pending DC → Excel: one row per pending item/size with Deliver Qty
  // pre-filled to the full balance (design-wise ascending).
  private async downloadDeliveryExcelTemplate(dc: DeliveryChallan): Promise<void> {
    try {
      const XLSX = await import('xlsx');
      const ws = XLSX.utils.aoa_to_sheet(buildDeliveryExcelTemplateRows(dc));
      ws['!cols'] = [{ wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 9 }, { wch: 8 }, { wch: 16 }, { wch: 9 }, { wch: 11 }];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Pending');
      XLSX.writeFile(wb, `${dc.dcNo}_Pending_Delivery.xlsx`);
    } catch {
      await Swal.fire({ icon: 'error', title: 'Download Failed', text: 'Could not generate the Excel file.' });
    }
  }

  // Reads an uploaded delivery Excel and matches it to this DC's pending
  // balance (parseDeliveryExcel). Barcodes, when used instead of Design/
  // Size, are resolved against Design Master first.
  private async readDeliveryExcel(dc: DeliveryChallan, file: File): Promise<DeliveryExcelResult> {
    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) throw new Error('Please upload an Excel file (.xlsx / .xls / .csv).');
    const XLSX = await import('xlsx');
    const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rawRows: unknown[][] = ws ? XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false }) : [];
    const lookup = new Map<string, DeliveryExcelBarcodeInfo>();
    for (const barcode of deliveryExcelBarcodes(rawRows)) {
      const match = await this.designService.findDesignSizeByBarcode(barcode);
      if (match) {
        lookup.set(barcode, {
          styleNo: match.design.styleNo,
          color: match.design.color ?? '',
          size: match.sizeEntry.size,
          sleeveType: match.sizeEntry.sleeveType ?? undefined,
        });
      }
    }
    return parseDeliveryExcel(dc, rawRows, lookup);
  }

  // Explicit cancel/close of the remaining balance — the only way a DC with
  // pending qty stops being open. Pending pieces go back to inventory (see
  // DeliveryChallanService.closeBalance). Offered only once part of the DC
  // has been delivered; an untouched DC keeps the original full flow.
  async closeDCBalance(dcIn: DeliveryChallan): Promise<void> {
    if (!dcIn.id) return;
    const dc = (await this.dcService.getDCsByIdsOnce([dcIn.id]))[0] ?? dcIn;
    const summary = summarizeDCDelivery(dc);
    if (summary.balanceQty <= 0) {
      await Swal.fire({ icon: 'info', title: 'Nothing Pending', text: `${dc.dcNo} has no balance quantity to close.` });
      await this.refreshDeliveryChallans();
      return;
    }
    const { value: reason } = await Swal.fire({
      icon: 'warning',
      title: 'Close Balance — ' + dc.dcNo,
      html: '<p style="font-size:13px;text-align:left">Delivered <strong>' + summary.deliveredQty + '</strong> of ' + summary.originalQty
        + '. The remaining <strong>' + summary.balanceQty + '</strong> pcs will be closed (not delivered) and <strong>returned to inventory</strong>. This cannot be undone.</p>',
      input: 'textarea',
      inputLabel: 'Reason (required)',
      inputPlaceholder: 'e.g. Customer cancelled the remaining quantity',
      showCancelButton: true,
      confirmButtonText: 'Close Balance',
      confirmButtonColor: '#dc2626',
      inputValidator: (value) => (!value || !value.trim() ? 'Enter a reason for closing the balance.' : undefined),
    });
    if (!reason) return;

    let outcome: { returnedQty: number; unreturned: string[] } | null = null;
    let error = '';
    try {
      outcome = await this.loadingService.run(() => this.dcService.closeBalance(dc.id!, reason));
    } catch (err: any) {
      error = err?.message === 'no_balance' ? 'There is no balance quantity left to close.'
        : err?.message === 'balance_already_closed' ? 'This balance has already been closed.'
        : err?.message ?? 'Unable to close the balance.';
    }
    await this.refreshDeliveryChallans();
    if (!outcome) {
      await Swal.fire({ icon: 'error', title: 'Close Balance Failed', text: error });
      return;
    }
    await Swal.fire({
      icon: outcome.unreturned.length ? 'warning' : 'success',
      title: 'Balance Closed',
      html: '<p style="font-size:13px">' + outcome.returnedQty + ' pcs returned to inventory.</p>'
        + (outcome.unreturned.length
          ? '<p style="font-size:12px;color:#b45309;text-align:left;margin-top:6px">Could not find an inventory record for (adjust stock manually):<br>' + outcome.unreturned.join('<br>') + '</p>'
          : ''),
    });
  }

  // Two delete options (DeliveryChallanService.deleteDC): DC only — stock
  // back, Packing List kept and unlocked for a new DC — or DC + Packing List +
  // Pick List, all deleted with both packed and picked stock returned.
  async deleteDC(dc: DeliveryChallan): Promise<void> {
    if (!dc.id) return;
    const choice = await Swal.fire({
      icon: 'warning',
      title: 'Delete DC — ' + dc.dcNo,
      html: '<p style="font-size:13px;text-align:left">' + dc.clientName + ' · ' + dc.totalQty + ' pcs · Packing List ' + (dc.packingListNo || '-') + '</p>'
        + '<p style="font-size:13px;text-align:left;margin-top:8px"><strong>DC Only</strong> — deletes only this DC and returns its qty to inventory. '
        + 'The Packing List stays and a new DC can be generated from it.</p>'
        + '<p style="font-size:13px;text-align:left;margin-top:6px"><strong>DC + Packing + Pick List</strong> — deletes this DC, its Packing List and Pick List, '
        + 'and returns all packed/picked qty to inventory.</p>'
        + '<p style="font-size:12px;color:#b91c1c;margin-top:8px">This cannot be undone.</p>',
      showConfirmButton: true,
      showDenyButton: true,
      showCancelButton: true,
      confirmButtonText: 'DC Only',
      denyButtonText: 'DC + Packing + Pick List',
      cancelButtonText: 'Cancel',
      confirmButtonColor: '#d97706',
      denyButtonColor: '#dc2626',
    });
    if (!choice.isConfirmed && !choice.isDenied) return;
    const mode = choice.isDenied ? 'full' : 'dc_only';

    let outcome: DeleteDCResult | null = null;
    let error = '';
    try {
      outcome = await this.loadingService.run(() => this.dcService.deleteDC(dc.id!, mode));
    } catch (err: any) {
      error = err instanceof DeleteDCError ? `${dc.dcNo} cannot be deleted: ${err.message}.`
        : err?.message === 'dc_not_found' ? 'This DC no longer exists.'
        : err?.message ?? 'Unable to delete the DC.';
    }
    await Promise.all([this.refreshDeliveryChallans(), this.refreshPickListsAndPackingLists()]);
    if (!outcome) {
      await Swal.fire({ icon: 'error', title: 'Delete DC Failed', text: error });
      return;
    }
    const deleted = [outcome.dcNo, outcome.packingListNo, ...outcome.pickListNos].filter(Boolean).join(', ');
    await Swal.fire({
      icon: outcome.unreturned.length ? 'warning' : 'success',
      title: 'DC Deleted',
      html: '<p style="font-size:13px">Deleted: <strong>' + deleted + '</strong></p>'
        + '<p style="font-size:13px;margin-top:4px">' + outcome.returnedQty + ' pcs returned to inventory'
        + (mode === 'full' ? ' (packed ' + outcome.packedQty + ' + picked ' + outcome.pickedQty + ')' : '') + '.</p>'
        + (outcome.reducedPickListNos.length
          ? '<p style="font-size:12px;color:#4b5563;margin-top:4px">Pick List <strong>' + outcome.reducedPickListNos.join(', ')
            + '</strong> is shared with other Packing Lists, so it was kept — only this DC\'s qty was removed from it.</p>'
          : '')
        + (outcome.unreturned.length
          ? '<p style="font-size:12px;color:#b45309;text-align:left;margin-top:6px">Could not find an inventory record for (adjust stock manually):<br>' + outcome.unreturned.join('<br>') + '</p>'
          : ''),
    });
  }

  // Delivery note for one delivery: the DC layout with only that delivery's
  // qty in the items table, plus the DC's Original/Delivered/Balance as of
  // that delivery and the delivery history up to it.
  async printDeliveryNote(dc: DeliveryChallan, delivery: DCDelivery): Promise<void> {
    const win = window.open('', '_blank', 'width=960,height=820');
    if (!win) {
      await Swal.fire({ icon: 'warning', title: 'Popup Blocked', text: 'Please allow popups for this site, then try printing again.' });
      return;
    }
    dc = await this.loadingService.run(() => this.dcService.syncClientFromMaster(dc));
    const html = `<!DOCTYPE html><html>
<head><meta charset="utf-8"><title>DC - ${dc.dcNo} - Delivery ${delivery.deliveryNo}</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;font-size:11px;color:#000}table{width:100%;border-collapse:collapse}</style></head>
<body>${this.buildCustomerDCHtml(dc, 1, 1, delivery)}</body></html>`;
    win.document.write(html); win.document.close(); setTimeout(() => win.print(), 600);
  }

  dcDeliveriesFor(dc: DeliveryChallan): DCDelivery[] {
    return effectiveDeliveries(dc);
  }

  // Original/Delivered/Balance block + delivery history printed under the
  // DC's items table. `asOf` limits it to deliveries up to that one (a
  // reprinted delivery note shows the state when it went out).
  private buildDeliverySummaryHtml(fullDc: DeliveryChallan, asOf?: DCDelivery): string {
    const view = asOf
      ? { ...fullDc, deliveries: (fullDc.deliveries ?? []).filter((d) => d.deliveryNo <= asOf.deliveryNo), balanceClosure: undefined }
      : fullDc;
    const summary = summarizeDCDelivery(view);
    const B = 'border:1px solid #bbb;';
    const th = (t: string, extra = '') => `<th style="padding:4px 6px;${B}background:#e8e8e8;font-size:9.5px;font-weight:700;text-align:center;${extra}">${t}</th>`;
    const td = (t: string | number, extra = '') => `<td style="padding:4px 6px;${B}font-size:9.5px;text-align:center;${extra}">${t}</td>`;
    const currentByIndex = new Map((asOf?.items ?? []).map((i) => [i.itemIndex, i.total] as const));
    const showClosed = summary.closedQty > 0;

    const rows = summary.rows.filter((r) => r.originalQty > 0)
      .sort((a, b) => compareDesignOrder(a.item, b.item) || (a.item.mrp - b.item.mrp))
      .map((r) => `<tr>
      ${td(`${r.item.styleNo} ${r.item.color}${r.item.sleeveType ? ' · ' + r.item.sleeveType : ''}`, 'text-align:left;font-weight:600')}
      ${td(r.item.mrp ? r.item.mrp.toFixed(2).replace(/\.00$/, '') : '-')}
      ${td(r.originalQty)}
      ${asOf ? td(currentByIndex.get(r.itemIndex) ?? 0, 'font-weight:700') : ''}
      ${td(r.deliveredQty)}
      ${showClosed ? td(r.closedQty) : ''}
      ${td(r.balanceQty, 'font-weight:700')}
    </tr>`).join('');
    const currentTotal = asOf?.totalQty ?? 0;
    const totalRow = `<tr style="background:#f0f0f0;font-weight:700">
      ${td('Total', 'text-align:right;font-weight:700')}${td('')}
      ${td(summary.originalQty, 'font-weight:700')}
      ${asOf ? td(currentTotal, 'font-weight:900') : ''}
      ${td(summary.deliveredQty, 'font-weight:700')}
      ${showClosed ? td(summary.closedQty, 'font-weight:700') : ''}
      ${td(summary.balanceQty, 'font-weight:900')}
    </tr>`;

    const fmt = (raw: any) => {
      if (!raw) return '-';
      try {
        const d = raw?.toDate ? raw.toDate() : new Date(raw);
        return d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
      } catch { return '-'; }
    };
    const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    const historyRows = summary.deliveries.map((d) => `<tr${asOf && d.deliveryNo === asOf.deliveryNo ? ' style="background:#eef2ff;font-weight:700"' : ''}>
      ${td(d.deliveryNo)}${td(fmt(d.deliveryDate))}${td(d.totalQty, 'font-weight:700')}${td(d.boxCount ?? '-')}${td(d.invoiceNo || '-')}${td(esc(d.remarks) || '-', 'text-align:left')}
    </tr>`).join('');
    const closure = view.balanceClosure;
    const closureRow = closure
      ? `<tr style="background:#f9f9f9">${td('Closed')}${td(fmt(closure.closedDate))}${td(closure.totalQty, 'font-weight:700')}${td('-')}${td(closure.returnedToStock ? 'Returned to stock' : 'Partly returned')}${td(esc(closure.reason) || '-', 'text-align:left')}</tr>`
      : '';

    return `
<div style="margin-top:12px;display:flex;gap:12px;align-items:flex-start">
  <div style="flex:3">
    <div style="font-size:10.5px;font-weight:700;margin-bottom:4px">Delivery Summary${asOf ? ` (as of Delivery #${asOf.deliveryNo})` : ''}</div>
    <table style="width:100%;border-collapse:collapse">
      <thead><tr>${th('Design', 'text-align:left')}${th('MRP')}${th('Original Qty')}${asOf ? th('Current Delivery') : ''}${th('Delivered Qty')}${showClosed ? th('Closed Qty') : ''}${th('Balance Qty')}</tr></thead>
      <tbody>${rows}${totalRow}</tbody>
    </table>
  </div>
  <div style="flex:2">
    <div style="font-size:10.5px;font-weight:700;margin-bottom:4px">Partial Delivery History</div>
    <table style="width:100%;border-collapse:collapse">
      <thead><tr>${th('#')}${th('Date')}${th('Qty')}${th('Boxes')}${th('Invoice')}${th('Remarks', 'text-align:left')}</tr></thead>
      <tbody>${historyRows || `<tr>${td('No deliveries yet', 'color:#888')}</tr>`}${closureRow}</tbody>
    </table>
  </div>
</div>`;
  }

  async reprintInvoice(invoice: Invoice): Promise<void> {
    // Opened synchronously, before any await — see printEnhancedBoxLabels.
    const win = window.open('', '_blank', 'width=1100,height=820');
    await this.loadingService.run(async () => {
      if (!win) {
        await Swal.fire({ icon: 'warning', title: 'Popup Blocked', text: 'Please allow popups for this site, then try printing again.' });
        return;
      }
      try {
        const [logoDataUri, invoiceWithDesign] = await Promise.all([
          fetchLogoDataUri(),
          this.invoiceService.backfillItemDesignInfoIfNeeded(invoice),
        ]);
        const synced = await this.invoiceService.syncClientFromMaster(invoiceWithDesign);
        // LR No./LR Date/Vehicle No./Shipment Date printed from the live LR Entry.
        const printInvoice = await this.lrEntryService.syncInvoiceFromLrEntry(synced);
        const html = this.buildInvoiceHtml(printInvoice, logoDataUri);
        win.document.write(html);
        win.document.close();
        setTimeout(() => win.print(), 600);
      } catch (err: any) {
        // A blank popup with no explanation is worse than a visible error —
        // this is the same window already opened above, not a new one.
        win.document.write(`<pre style="padding:20px;color:#b91c1c;font-family:monospace;white-space:pre-wrap">Failed to render the invoice print.\n\n${err?.message || err}</pre>`);
        win.document.close();
      }
    });
  }

  async downloadInvoiceExcel(invoice: Invoice): Promise<void> {
    try {
      await this.loadingService.run(async () => {
        const XLSX = await import('xlsx');
        invoice = await this.invoiceService.syncClientFromMaster(invoice);
        const taxRows: any[][] = [
          ...(invoice.cgstAmount > 0 ? [['', '', '', '', '', '', '', '', 'CGST (' + invoice.cgstRate + '%):', invoice.cgstAmount]] : []),
          ...(invoice.sgstAmount > 0 ? [['', '', '', '', '', '', '', '', 'SGST (' + invoice.sgstRate + '%):', invoice.sgstAmount]] : []),
          ...(invoice.igstAmount > 0 ? [['', '', '', '', '', '', '', '', 'IGST (' + invoice.igstRate + '%):', invoice.igstAmount]] : []),
        ];
        const rows: any[][] = [
          ['TMG Clothings', '', '', '', 'GSTIN: 33AAYFT2559B1ZY'],
          ['Door No.334/2, Serayampalaym, Vellanaipatti Post, Coimbatore - 641048'],
          ['Phone: 9842211787 | Email: order@tmggarments.in'],
          [],
          ['TAX INVOICE'],
          [],
          ['Invoice No:', invoice.invoiceNo, '', 'Invoice Date:', this.formatDate(invoice.invoiceDate)],
          ['DC No:', invoice.dcNo, '', 'Order No:', invoice.orderNo || invoice.salesNos.join(', ')],
          ['Vehicle No:', invoice.vehicleNo, '', 'Total Pkgs:', invoice.totalPkgs],
          ['Transport:', invoice.transport, '', 'Destination:', invoice.destination],
          ['Agent:', invoice.agentName],
          [],
          ['Customer:', invoice.clientName],
          ['Address:', [invoice.clientAddress, invoice.clientPlace, invoice.clientState, invoice.clientZipCode].filter(Boolean).join(', ')],
          ['Ship To:', [invoice.clientShipToAddress || invoice.clientAddress, invoice.clientShipToPlace || invoice.clientPlace, invoice.clientShipToState || invoice.clientState, invoice.clientShipToZipCode || invoice.clientZipCode].filter(Boolean).join(', ')],
          ['GSTIN:', invoice.clientGstin, '', 'Phone:', invoice.clientPhone],
          [],
          ['S.No', 'Description', 'HSN/SAC', 'Disc%', 'Tax%', 'MRP', 'UOM', 'Qty', 'Price', 'Amount'],
          ...invoice.items.map((item, i) => [i + 1, item.description, item.hsnSac, item.discountPct, item.taxRate, item.mrp, item.uom, item.quantity, item.price, item.amount]),
          [],
          ['', '', '', '', '', '', '', '', 'Gross Amount:', invoice.grossAmount],
          ['', '', '', '', '', '', '', '', 'Discount (' + invoice.discountPct + '%):', invoice.discountAmount],
          ...((invoice.freightAmount || 0) > 0 ? [['', '', '', '', '', '', '', '', 'Freight:', invoice.freightAmount]] : []),
          ['', '', '', '', '', '', '', '', 'Taxable Value:', invoice.taxableValue],
          ...taxRows,
          ['', '', '', '', '', '', '', '', 'Total Tax:', invoice.totalTaxAmount],
          ['', '', '', '', '', '', '', '', 'Round Off:', invoice.roundOff],
          ['', '', '', '', '', '', '', '', 'TOTAL:', invoice.totalAmount],
          [],
          ['Amount in Words:', invoice.amountInWords],
          [],
          ['Bank Details:'],
          ['Account Name: TMG Clothings', '', 'A/C No: 44358238258'],
          ['IFSC: SBIN0061170', '', 'Bank: STATE BANK OF INDIA, Siruthozhil Branch, Kovilpatti'],
        ];
        const ws = XLSX.utils.aoa_to_sheet(rows);
        ws['!cols'] = [{ wch: 16 }, { wch: 28 }, { wch: 12 }, { wch: 8 }, { wch: 8 }, { wch: 10 }, { wch: 6 }, { wch: 8 }, { wch: 14 }, { wch: 14 }];
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Invoice');
        XLSX.writeFile(wb, invoice.invoiceNo + '.xlsx');
      });
    } catch {
      await Swal.fire({ icon: 'error', title: 'Excel Export Failed', text: 'Unable to generate Excel. Please try printing the PDF instead.' });
    }
  }

  // Opens the Box Label print screen (QZ Tray + raw ZPL to a thermal
  // printer) instead of the browser's print dialog used by every other
  // print action in this app — thermal label printers need exact
  // width/height/gap/density/speed control that only a direct print-agent
  // connection (QZ Tray) can give, and the browser's own print dialog can't.
  async printBoxLabelsForDC(dc: DeliveryChallan): Promise<void> {
    if (!dc.packingListId) return;
    const packingList = await this.packingListService.getPackingListByIdOnce(dc.packingListId);
    if (!packingList) return;
    await this.printEnhancedBoxLabels(packingList);
  }

  async printEnhancedBoxLabels(packingList: PackingList): Promise<void> {
    if (!packingList.id) return;
    await this.loadingService.run(async () => {
      const existingDCs = await this.dcService.getDCsByPackingListIdOnce(packingList.id!);
      const cartons = packingList.cartons ?? [];
      if (!cartons.length) {
        await Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: 'No cartons to print', timer: 2000, showConfirmButton: false });
        return;
      }
      this.boxLabelPackingList.set(packingList);
      this.boxLabelDc.set(existingDCs[0] ? await this.dcService.syncClientFromMaster(existingDCs[0]) : null);
      this.boxLabelSelected.set(new Set(cartons.map((_, idx) => idx)));
      this.boxLabelPreviewIndex.set(0);
      this.boxLabelQzStatus.set('unknown');
      this.boxLabelQzError.set('');
      this.labelPrintReturnMode.set(this.mode());
      this.mode.set('box-label-print');
    });
    // Detect printers right away so the dropdown isn't empty on open — errors
    // here (QZ Tray not running) surface in the panel, not as a blocking Swal.
    this.detectBoxLabelPrinters();
  }

  closeBoxLabelPrintModal(): void {
    this.boxLabelPackingList.set(null);
    this.mode.set(this.labelPrintReturnMode());
  }

  // Returns a full standalone HTML document (not a fragment) so it can be
  // dropped straight into an <iframe [srcdoc]> — an emulated-encapsulation
  // Angular <style> block would never reach this markup, since [innerHTML]/
  // srcdoc content is inserted outside Angular's template compiler and never
  // receives its scoping attribute.
  //
  // The label media is loaded portrait (labelWidthMm < labelHeightMm, e.g.
  // 105×235mm) but buildEnhancedBoxLabelHtml lays its content out as a
  // landscape design — matching the actual ZPL print (see the rotation
  // comment on buildBoxLabelZpl). So `.label-page` (the div that function
  // returns) is sized to the landscape content canvas and rotated 90°
  // clockwise inside a `.label-frame` sized to the true physical label, the
  // same transform the printer applies natively.
  boxLabelPreviewHtml(): SafeHtml {
    const packingList = this.boxLabelPackingList();
    if (!packingList) return this.sanitizer.bypassSecurityTrustHtml('');
    const cartons = packingList.cartons ?? [];
    const idx = Math.min(this.boxLabelPreviewIndex(), Math.max(0, cartons.length - 1));
    const labelHtml = this.buildEnhancedBoxLabelHtml(packingList, idx, cartons.length, this.boxLabelDc());
    const settings = this.boxLabelSettings();
    const contentW = Math.max(settings.labelWidthMm, settings.labelHeightMm);
    const contentH = Math.min(settings.labelWidthMm, settings.labelHeightMm);
    const doc = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>'
      + '*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;font-size:10px;background:#fff}'
      + `.label-frame{position:relative;width:${settings.labelWidthMm}mm;height:${settings.labelHeightMm}mm;overflow:hidden;border:1px solid #000}`
      + `.label-page{position:absolute;top:0;left:0;width:${contentW}mm;height:${contentH}mm;overflow:hidden;display:flex;flex-direction:column;`
      + `transform-origin:top left;transform:translate(${contentH}mm,0) rotate(90deg)}`
      + '</style></head><body>' + `<div class="label-frame">${labelHtml}</div>` + '</body></html>';
    return this.sanitizer.bypassSecurityTrustHtml(doc);
  }

  setBoxLabelPreviewIndex(idx: number): void {
    this.boxLabelPreviewIndex.set(idx);
  }

  async detectBoxLabelPrinters(): Promise<void> {
    this.isDetectingBoxLabelPrinters.set(true);
    this.boxLabelQzError.set('');
    try {
      const printers = await this.qzTrayService.listPrinters();
      this.boxLabelPrinters.set(printers);
      this.boxLabelQzStatus.set('connected');
      const current = this.boxLabelSettings();
      if (!current.printerName && printers.length) {
        this.updateBoxLabelSetting('printerName', printers[0]);
      }
    } catch (err: any) {
      this.boxLabelQzStatus.set('error');
      this.boxLabelQzError.set(err?.message ?? 'Could not connect to QZ Tray. Make sure it is installed and running.');
    } finally {
      this.isDetectingBoxLabelPrinters.set(false);
    }
  }

  updateBoxLabelSetting<K extends keyof BoxLabelPrinterSettings>(key: K, value: BoxLabelPrinterSettings[K]): void {
    const next = { ...this.boxLabelSettings(), [key]: value };
    this.boxLabelSettings.set(next);
    saveBoxLabelSettings(next);
  }

  isBoxLabelCartonSelected(index: number): boolean {
    return this.boxLabelSelected().has(index);
  }

  toggleBoxLabelCarton(index: number): void {
    const next = new Set(this.boxLabelSelected());
    if (next.has(index)) next.delete(index); else next.add(index);
    this.boxLabelSelected.set(next);
  }

  selectAllBoxLabelCartons(): void {
    const total = this.boxLabelPackingList()?.cartons.length ?? 0;
    this.boxLabelSelected.set(new Set(Array.from({ length: total }, (_, i) => i)));
  }

  clearBoxLabelCartonSelection(): void {
    this.boxLabelSelected.set(new Set());
  }

  async printSelectedBoxLabels(): Promise<void> {
    await this.runBoxLabelPrint([...this.boxLabelSelected()].sort((a, b) => a - b));
  }

  async printAllBoxLabels(): Promise<void> {
    const total = this.boxLabelPackingList()?.cartons.length ?? 0;
    await this.runBoxLabelPrint(Array.from({ length: total }, (_, i) => i));
  }

  private async runBoxLabelPrint(cartonIndexes: number[]): Promise<void> {
    const packingList = this.boxLabelPackingList();
    const settings = this.boxLabelSettings();
    if (!packingList || !cartonIndexes.length) return;
    if (!settings.printerName) {
      await Swal.fire({ icon: 'warning', title: 'No Printer Selected', text: 'Detect and select a thermal printer first.' });
      return;
    }

    this.isPrintingBoxLabels.set(true);
    try {
      const commands = buildBoxLabelZplBatch(
        packingList,
        cartonIndexes,
        packingList.cartons.length,
        this.boxLabelDc(),
        settings,
      );
      await this.qzTrayService.printRaw(settings.printerName, commands);
      this.boxLabelQzStatus.set('connected');
      await Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: `Sent ${cartonIndexes.length} label(s) to ${settings.printerName}`, timer: 2200, showConfirmButton: false });
    } catch (err: any) {
      this.boxLabelQzStatus.set('error');
      const message = err?.message ?? 'Unable to reach QZ Tray or the selected printer.';
      this.boxLabelQzError.set(message);
      await Swal.fire({ icon: 'error', title: 'Print Failed', text: message });
    } finally {
      this.isPrintingBoxLabels.set(false);
    }
  }

  // Opens the MRP Label print screen — same QZ Tray/raw-ZPL approach as Box
  // Label Print, but one label per physical garment piece (80×70mm) instead
  // of one address label per carton. The carton table doubles as the
  // selection UI for *which cartons'* pieces to print; printing itself
  // expands each selected carton's entries into one label per unit of qty.
  async printMrpLabels(packingList: PackingList): Promise<void> {
    if (!packingList.id) return;
    await this.loadingService.run(async () => {
      const [lines, byBarcode, sizeEntryByStyleColorSize] = await Promise.all([
        this.packingListService.getPackingListLinesOnce(packingList.id!),
        this.designService.getMrpByBarcodeMap(),
        this.designService.getSizeEntryByStyleColorSizeMap(),
      ]);
      if (!lines.length) {
        await Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: 'No lines to print', timer: 2000, showConfirmButton: false });
        return;
      }
      const byStyleColorSize = new Map<string, number>();
      for (const [key, entry] of sizeEntryByStyleColorSize) byStyleColorSize.set(key, Number(entry.price) || 0);
      this.mrpLabelMrpLookup.set({ byBarcode, byStyleColorSize });
      this.mrpLabelPackingList.set(packingList);
      this.mrpLabelLines.set(lines);
      this.mrpLabelSelected.set(new Set(lines.map((_, idx) => idx)));
      this.mrpLabelPreviewLineIndex.set(0);
      this.mrpLabelQzStatus.set('unknown');
      this.mrpLabelQzError.set('');
      this.labelPrintReturnMode.set(this.mode());
      this.mode.set('mrp-label-print');
    });
    this.detectMrpLabelPrinters();
  }

  closeMrpLabelPrintModal(): void {
    this.mrpLabelPackingList.set(null);
    this.mrpLabelLines.set([]);
    this.mode.set(this.labelPrintReturnMode());
  }

  // Per-size MRP each line's tags will carry — shown in the lines table so a
  // missing/₹0 MRP is visible before anything is printed.
  getMrpLabelLineMrp(line: PackingListLine): number {
    return mrpForLine(line, this.mrpLabelMrpLookup());
  }

  setMrpLabelPreviewLine(idx: number): void {
    this.mrpLabelPreviewLineIndex.set(idx);
  }

  async detectMrpLabelPrinters(): Promise<void> {
    this.isDetectingMrpLabelPrinters.set(true);
    this.mrpLabelQzError.set('');
    try {
      const printers = await this.qzTrayService.listPrinters();
      this.mrpLabelPrinters.set(printers);
      this.mrpLabelQzStatus.set('connected');
      const current = this.mrpLabelSettings();
      if (!current.printerName && printers.length) {
        this.updateMrpLabelSetting('printerName', printers[0]);
      }
    } catch (err: any) {
      this.mrpLabelQzStatus.set('error');
      this.mrpLabelQzError.set(err?.message ?? 'Could not connect to QZ Tray. Make sure it is installed and running.');
    } finally {
      this.isDetectingMrpLabelPrinters.set(false);
    }
  }

  updateMrpLabelSetting<K extends keyof MrpLabelPrinterSettings>(key: K, value: MrpLabelPrinterSettings[K]): void {
    const next = { ...this.mrpLabelSettings(), [key]: value };
    this.mrpLabelSettings.set(next);
    saveMrpLabelSettings(next);
  }

  isMrpLabelLineSelected(index: number): boolean {
    return this.mrpLabelSelected().has(index);
  }

  toggleMrpLabelLine(index: number): void {
    const next = new Set(this.mrpLabelSelected());
    if (next.has(index)) next.delete(index); else next.add(index);
    this.mrpLabelSelected.set(next);
  }

  selectAllMrpLabelLines(): void {
    const total = this.mrpLabelLines().length;
    this.mrpLabelSelected.set(new Set(Array.from({ length: total }, (_, i) => i)));
  }

  clearMrpLabelLineSelection(): void {
    this.mrpLabelSelected.set(new Set());
  }

  async printSelectedMrpLabels(): Promise<void> {
    await this.runMrpLabelPrint([...this.mrpLabelSelected()].sort((a, b) => a - b));
  }

  async printAllMrpLabels(): Promise<void> {
    const total = this.mrpLabelLines().length;
    await this.runMrpLabelPrint(Array.from({ length: total }, (_, i) => i));
  }

  // Prints just the previewed sheet once — for checking alignment against
  // the pre-printed band and dialling in Offset X/Y before a full run.
  async printMrpLabelTestSheet(): Promise<void> {
    const settings = this.mrpLabelSettings();
    const pair = this.mrpLabelPreviewPair();
    if (!pair) return;
    if (!settings.printerName) {
      await Swal.fire({ icon: 'warning', title: 'No Printer Selected', text: 'Detect and select a thermal printer first.' });
      return;
    }
    this.isPrintingMrpLabels.set(true);
    try {
      await this.qzTrayService.printRaw(settings.printerName, [buildMrpLabelZpl(pair[0], pair[1], settings)]);
      this.mrpLabelQzStatus.set('connected');
      await Swal.fire({
        icon: 'info',
        title: 'Test Sheet Sent',
        html: 'Check the printed sheet against the pre-printed TMG CLOTHINGS band. If the text sits too close to or over the band, adjust <b>Offset X</b> (across the roll) / <b>Offset Y</b> (along the feed) in 0.5mm steps; if it reads the wrong way round with the band on the wrong side, switch <b>Text Direction</b>.',
      });
    } catch (err: any) {
      this.mrpLabelQzStatus.set('error');
      const message = err?.message ?? 'Unable to reach QZ Tray or the selected printer.';
      this.mrpLabelQzError.set(message);
      await Swal.fire({ icon: 'error', title: 'Print Failed', text: message });
    } finally {
      this.isPrintingMrpLabels.set(false);
    }
  }

  private async runMrpLabelPrint(lineIndexes: number[]): Promise<void> {
    const lines = this.mrpLabelLines();
    const settings = this.mrpLabelSettings();
    if (!lines.length || !lineIndexes.length) return;
    if (!settings.printerName) {
      await Swal.fire({ icon: 'warning', title: 'No Printer Selected', text: 'Detect and select a thermal printer first.' });
      return;
    }

    const lookup = this.mrpLabelMrpLookup();
    const selectedLines = lineIndexes.map((idx) => lines[idx]).filter((l): l is PackingListLine => !!l);
    // An MRP tag reading ₹0.00 can't go on a garment — stop and name the
    // sizes, the same way DC generation refuses lines missing an MRP.
    const missingMrp = selectedLines.filter((l) => !(mrpForLine(l, lookup) > 0));
    if (missingMrp.length) {
      const names = [...new Set(missingMrp.map((l) => `${l.styleNo} ${l.sleeveType ?? ''} size ${l.size} (${l.barcode || 'no barcode'})`.replace(/\s+/g, ' ')))];
      await Swal.fire({
        icon: 'error',
        title: 'MRP Missing',
        text: `MRP not found in Design Master for ${names.length} item(s): ${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''}. Set the MRP in Design Master, then reopen MRP Label Print.`,
      });
      return;
    }

    this.isPrintingMrpLabels.set(true);
    try {
      const dataList = buildMrpLabelDataForLines(selectedLines, lookup);
      if (!dataList.length) {
        await Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: 'No pieces to print in the selected line(s)', timer: 2000, showConfirmButton: false });
        return;
      }
      const commands = buildMrpLabelZplBatch(dataList, settings);
      await this.qzTrayService.printRaw(settings.printerName, commands);
      this.mrpLabelQzStatus.set('connected');
      await Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: `Sent ${dataList.length} label(s) to ${settings.printerName}`, timer: 2200, showConfirmButton: false });
    } catch (err: any) {
      this.mrpLabelQzStatus.set('error');
      const message = err?.message ?? 'Unable to reach QZ Tray or the selected printer.';
      this.mrpLabelQzError.set(message);
      await Swal.fire({ icon: 'error', title: 'Print Failed', text: message });
    } finally {
      this.isPrintingMrpLabels.set(false);
    }
  }

  // ─── Print ─────────────────────────────────────────────────────────────────

  // Downloads a PDF directly (via jsPDF, same as Reports' export) instead of
  // opening a print-preview window — window.open()+document.write() into a
  // popup that's pre-opened before the Firestore reads below turned out to
  // still render blank in some browser/profile combinations, with no error
  // surfaced. A direct file download has no such popup-timing dependency.
  async printReadyPickList(pickList: PickList) {
    await this.loadingService.run(async () => {
      const lines = pickList.id ? await this.pickListService.getPickListLinesOnce(pickList.id) : pickList.items;
      const mrpByBarcode = await this.designService.getMrpByBarcodeMap();

      const toPackLines = lines
        .map((line) => {
          const pickedQty = Math.max(0, Number(line.pickedQty ?? 0) || 0);
          const packedQty = Math.max(0, Number(line.packedIntoPackingListsQty ?? 0) || 0);
          const toPackQty = Math.max(0, pickedQty - packedQty);
          return {
            styleNo: line.styleNo,
            color: line.color || '',
            part: String(line.group ?? '').trim() || 'General',
            size: String(line.size),
            sleeveType: line.sleeveType ?? '',
            mrp: mrpByBarcode.get(line.barcode ?? '') ?? 0,
            pickedQty,
            packedQty,
            toPackQty,
          };
        })
        .filter((line) => line.toPackQty > 0);

      if (!toPackLines.length) {
        await Swal.fire({ icon: 'info', title: 'Nothing to Pack', text: 'There is no picked-but-unpacked quantity on this Pick List.' });
        return;
      }

      const totals = toPackLines.reduce((sum, line) => ({
        picked: sum.picked + line.pickedQty,
        packed: sum.packed + line.packedQty,
        toPack: sum.toPack + line.toPackQty,
      }), { picked: 0, packed: 0, toPack: 0 });

      // Pivot into one row per product (style/part/color/sleeve) with one
      // column per size, instead of one row per item+size — matches the
      // packer's physical picking sheet layout (product rows × size columns).
      interface ProductRow {
        styleNo: string;
        part: string;
        color: string;
        sleeveType: string;
        qtyBySize: Map<string, number>;
        mrpBySize: Map<string, number>;
        total: number;
      }
      const productMap = new Map<string, ProductRow>();
      const sizeSet = new Set<string>();

      for (const line of toPackLines) {
        sizeSet.add(line.size);
        const key = `${line.styleNo}||${line.part}||${line.color}||${line.sleeveType}`;
        const existing = productMap.get(key);
        if (existing) {
          existing.qtyBySize.set(line.size, (existing.qtyBySize.get(line.size) ?? 0) + line.toPackQty);
          if (line.mrp > 0) existing.mrpBySize.set(line.size, line.mrp);
          existing.total += line.toPackQty;
        } else {
          productMap.set(key, {
            styleNo: line.styleNo,
            part: line.part,
            color: line.color,
            sleeveType: line.sleeveType,
            qtyBySize: new Map([[line.size, line.toPackQty]]),
            mrpBySize: line.mrp > 0 ? new Map([[line.size, line.mrp]]) : new Map(),
            total: line.toPackQty,
          });
        }
      }

      const sizes = [...sizeSet].sort((a, b) => this.rankSize(a) - this.rankSize(b));
      const productRows = [...productMap.values()].sort((a, b) => compareDesignOrder(a, b) || cmpText(a.part, b.part));
      const sizeTotals = sizes.map((size) => productRows.reduce((sum, row) => sum + (row.qtyBySize.get(size) ?? 0), 0));
      const grandTotal = productRows.reduce((sum, row) => sum + row.total, 0);

      const filterSummary = `${(pickList.salesNos ?? []).join(', ')} · ${pickList.clientName} · `
        + `Picked ${totals.picked} · Already Packed ${totals.packed} · To Pack Now ${totals.toPack}`;

      await this.printReadyToPackPdf(pickList, productRows, sizes, sizeTotals, grandTotal, filterSummary);
    });
  }

  // Custom jsPDF layout (not the shared exportRowsToPdf/report-export util) —
  // that util draws every row at a fixed height and overlaps text once a
  // "Product" label wraps past one line, and it auto-switches to landscape
  // past 6 columns which this print must never do (always portrait for
  // packers on the floor). Row height here is computed per-row from the
  // actual wrapped line count, and each size column stacks Qty over MRP so
  // MRP can differ by size without adding a separate column per size.
  private async printReadyToPackPdf(
    pickList: PickList,
    productRows: {
      styleNo: string;
      part: string;
      color: string;
      sleeveType: string;
      qtyBySize: Map<string, number>;
      mrpBySize: Map<string, number>;
      total: number;
    }[],
    sizes: string[],
    sizeTotals: number[],
    grandTotal: number,
    filterSummaryText: string
  ): Promise<void> {
    const { default: JsPDF } = await import('jspdf');
    const doc = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 10;
    const usableW = pageW - margin * 2;

    const colW = { no: 8, style: 34, color: 22, sleeve: 16, total: 14 };
    const fixedW = colW.no + colW.style + colW.color + colW.sleeve + colW.total;
    const sizeColW = Math.max(11, (usableW - fixedW) / sizes.length);

    const lineH = 3.4;
    const padY = 1.6;

    let y = margin;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.text(`Ready to Pack - ${pickList.pickListNo}`, margin, y);
    y += 5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.text(filterSummaryText, margin, y, { maxWidth: usableW });
    y += 6;

    const headerCols: { label: string; w: number }[] = [
      { label: '#', w: colW.no },
      { label: 'Product No.', w: colW.style },
      { label: 'Color', w: colW.color },
      { label: 'Sleeve', w: colW.sleeve },
      ...sizes.map((s) => ({ label: s, w: sizeColW })),
      { label: 'Qty', w: colW.total },
    ];

    const drawHeaderRow = () => {
      const h = lineH + padY * 2;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setDrawColor(200, 200, 200);
      let x = margin;
      for (const col of headerCols) {
        doc.setFillColor(30, 41, 59);
        doc.rect(x, y, col.w, h, 'F');
        doc.rect(x, y, col.w, h, 'S');
        doc.setTextColor(255, 255, 255);
        doc.text(col.label, x + col.w / 2, y + h / 2 + 1.1, { align: 'center', maxWidth: col.w - 2 });
        x += col.w;
      }
      y += h;
    };

    const ensureSpace = (h: number) => {
      if (y + h > pageH - margin - 6) {
        doc.addPage();
        y = margin;
        drawHeaderRow();
      }
    };

    drawHeaderRow();

    productRows.forEach((row, i) => {
      doc.setFontSize(7);
      const partSuffix = row.part && row.part !== 'General' ? ` (${row.part})` : '';
      const styleLines = doc.splitTextToSize(`${row.styleNo}${partSuffix}`, colW.style - 3);
      const colorLines = doc.splitTextToSize(row.color || '-', colW.color - 3);
      const sleeveLines = doc.splitTextToSize(row.sleeveType || '-', colW.sleeve - 3);
      const textLineCount = Math.max(styleLines.length, colorLines.length, sleeveLines.length, 1);
      const rowH = Math.max(textLineCount, 2) * lineH + padY * 2;

      ensureSpace(rowH);

      if (i % 2 === 0) { doc.setFillColor(248, 250, 252); doc.rect(margin, y, usableW, rowH, 'F'); }
      doc.setDrawColor(215, 222, 234);

      let x = margin;

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.setTextColor(100, 116, 139);
      doc.rect(x, y, colW.no, rowH, 'S');
      doc.text(String(i + 1), x + colW.no / 2, y + rowH / 2 + 1, { align: 'center' });
      x += colW.no;

      doc.setFont('helvetica', 'bold');
      doc.setTextColor(15, 23, 42);
      doc.rect(x, y, colW.style, rowH, 'S');
      styleLines.forEach((ln: string, li: number) => doc.text(ln, x + 1.5, y + padY + lineH * (li + 1) - 1, { maxWidth: colW.style - 3 }));
      x += colW.style;

      doc.setFont('helvetica', 'normal');
      doc.rect(x, y, colW.color, rowH, 'S');
      colorLines.forEach((ln: string, li: number) => doc.text(ln, x + 1.5, y + padY + lineH * (li + 1) - 1, { maxWidth: colW.color - 3 }));
      x += colW.color;

      doc.rect(x, y, colW.sleeve, rowH, 'S');
      sleeveLines.forEach((ln: string, li: number) => doc.text(ln, x + colW.sleeve / 2, y + padY + lineH * (li + 1) - 1, { align: 'center', maxWidth: colW.sleeve - 3 }));
      x += colW.sleeve;

      for (const size of sizes) {
        const qty = row.qtyBySize.get(size) ?? 0;
        const mrp = row.mrpBySize.get(size) ?? 0;
        doc.rect(x, y, sizeColW, rowH, 'S');
        if (qty > 0) {
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(8);
          doc.setTextColor(15, 23, 42);
          doc.text(String(qty), x + sizeColW / 2, y + padY + lineH - 0.6, { align: 'center' });
          if (mrp > 0) {
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(6);
            doc.setTextColor(100, 116, 139);
            const mrpText = mrp.toFixed(2).replace(/\.00$/, '');
            doc.text(mrpText, x + sizeColW / 2, y + padY + lineH * 2 - 0.6, { align: 'center', maxWidth: sizeColW - 2 });
          }
        } else {
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(8);
          doc.setTextColor(203, 213, 225);
          doc.text('-', x + sizeColW / 2, y + rowH / 2 + 1, { align: 'center' });
        }
        x += sizeColW;
      }

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8.5);
      doc.setTextColor(21, 128, 61);
      doc.rect(x, y, colW.total, rowH, 'S');
      doc.text(String(row.total), x + colW.total / 2, y + rowH / 2 + 1, { align: 'center' });

      y += rowH;
    });

    const totalRowH = 8;
    ensureSpace(totalRowH);
    doc.setFillColor(241, 245, 249);
    doc.rect(margin, y, usableW, totalRowH, 'F');
    doc.setDrawColor(200, 200, 200);
    let tx = margin;
    const labelW = colW.no + colW.style + colW.color + colW.sleeve;
    doc.rect(tx, y, labelW, totalRowH, 'S');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(15, 23, 42);
    doc.text('Totals', tx + 3, y + totalRowH / 2 + 1);
    tx += labelW;
    for (let idx = 0; idx < sizes.length; idx++) {
      doc.rect(tx, y, sizeColW, totalRowH, 'S');
      doc.text(String(sizeTotals[idx]), tx + sizeColW / 2, y + totalRowH / 2 + 1, { align: 'center' });
      tx += sizeColW;
    }
    doc.rect(tx, y, colW.total, totalRowH, 'S');
    doc.setTextColor(21, 128, 61);
    doc.text(String(grandTotal), tx + colW.total / 2, y + totalRowH / 2 + 1, { align: 'center' });
    y += totalRowH;

    y += 16;
    if (y > pageH - margin - 10) { doc.addPage(); y = margin + 10; }
    const sigLabels = ['Prepared By', 'Checked By', 'Packed By'];
    const segW = usableW / sigLabels.length;
    doc.setDrawColor(51, 65, 85);
    doc.setLineWidth(0.3);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(71, 85, 105);
    sigLabels.forEach((label, i) => {
      const x1 = margin + i * segW + 5;
      const x2 = margin + (i + 1) * segW - 5;
      doc.line(x1, y, x2, y);
      doc.text(label, (x1 + x2) / 2, y + 4, { align: 'center' });
    });

    doc.save(`Ready_to_Pack_${pickList.pickListNo}.pdf`);
  }

  // Opens a print PREVIEW (not an instant window.print()) — the popup itself
  // carries on-screen Print/Close actions (hidden from the physical printout
  // via @media print) so the user reviews the exact layout before picking a
  // printer through the browser's own print dialog. Layout mirrors
  // printReadyToPackPdf's product/size pivot (same Qty-over-MRP per size
  // cell, Totals row, signatures) — just rendered as HTML instead of a
  // downloaded PDF, and scoped to this Packing List's own lines.
  async printPackingList(packingList: PackingList) {
    if (!packingList.id) return;
    // Opened synchronously, before any await — see printEnhancedBoxLabels.
    const win = window.open('', '_blank', 'width=1150,height=820');
    await this.loadingService.run(async () => {
      const [fresh, lines, client, mrpByBarcode] = await Promise.all([
        this.packingListService.getPackingListByIdOnce(packingList.id!),
        this.packingListService.getPackingListLinesOnce(packingList.id!),
        this.clientService.getClientByIdOnce(packingList.clientId),
        this.designService.getMrpByBarcodeMap(),
      ]);
      const html = this.buildPackingListPrintHtml(fresh ?? packingList, lines, mrpByBarcode, client?.place ?? '');
      if (win) { win.document.write(html); win.document.close(); }
      else await Swal.fire({ icon: 'warning', title: 'Popup Blocked', text: 'Please allow popups for this site, then try printing again.' });
    });
  }

  async exportPackingListToExcel(packingList: PackingList): Promise<void> {
    if (!packingList.id) return;
    try {
      await this.loadingService.run(async () => {
        const [fresh, lines, mrpByBarcode] = await Promise.all([
          this.packingListService.getPackingListByIdOnce(packingList.id!),
          this.packingListService.getPackingListLinesOnce(packingList.id!),
          this.designService.getMrpByBarcodeMap(),
        ]);
        const loaded = fresh ?? packingList;
        const XLSX = await import('xlsx');
        const rows: any[][] = [
          ['Packing List No:', loaded.packingListNo, '', 'Date:', this.formatDate(loaded.createdAt)],
          ['Source Pick List(s):', (loaded.pickListNos ?? []).join(', ')],
          ['Customer:', loaded.clientName, '', 'Orders:', (loaded.salesNos ?? []).join(', ')],
          [],
          ['S.No', 'Style No', 'Color', 'Part', 'Size', 'Sleeve', 'Barcode', 'MRP', 'Required Qty', 'Packed Qty'],
          ...[...lines].sort(compareDesignOrder).map((line, i) => [
            i + 1, line.styleNo, line.color, line.partName, line.size, line.sleeveType ?? '',
            line.barcode ?? '', mrpByBarcode.get(String(line.barcode ?? '').trim()) ?? 0, line.requiredQty, line.packedQty,
          ]),
          [],
          ['', '', '', '', '', '', '', 'TOTAL:', loaded.totalRequiredQty, loaded.totalPackedQty],
        ];
        const ws = XLSX.utils.aoa_to_sheet(rows);
        ws['!cols'] = [{ wch: 6 }, { wch: 14 }, { wch: 12 }, { wch: 14 }, { wch: 8 }, { wch: 8 }, { wch: 16 }, { wch: 10 }, { wch: 12 }, { wch: 12 }];
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Packing List');
        XLSX.writeFile(wb, `${loaded.packingListNo}.xlsx`);
      });
    } catch {
      await Swal.fire({ icon: 'error', title: 'Excel Export Failed', text: 'Unable to generate Excel. Please try printing the PDF instead.' });
    }
  }

  async saveDispatchInfo(packingList: PackingList) {
    if (!packingList.id) return;
    const agentName = this.agentName().trim();
    const transport = this.transport().trim();
    const transportId = this.transportId().trim();
    const transportAddress = this.transportAddress().trim();
    const transportGstNo = this.transportGstNo().trim();
    const noTransport = !transport && this.transportCleared();
    this.isSavingDispatchInfo.set(true);
    try {
      await this.packingListService.updateDispatchInfo(packingList.id, agentName, transport, transportId, transportAddress, transportGstNo, noTransport);
      const currentList = this.viewPackingList();
      const currentLive = this.livePackingList();
      if (currentList?.id === packingList.id) this.viewPackingList.update((p) => p ? { ...p, agentName, transport, transportId, transportAddress, transportGstNo, noTransport } : p);
      if (currentLive?.id === packingList.id) this.livePackingList.update((p) => p ? { ...p, agentName, transport, transportId, transportAddress, transportGstNo, noTransport } : p);
      await Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'Dispatch info saved', timer: 1400, showConfirmButton: false });
    } catch {
      await Swal.fire({ icon: 'error', title: 'Save Failed', text: 'Unable to save dispatch information.' });
    } finally {
      this.isSavingDispatchInfo.set(false);
    }
  }

  // ─── DC Generation ─────────────────────────────────────────────────────────

  async generateAndPrintDC(packingList: PackingList) {
    if (!packingList.id || this.isGeneratingDC()) return;

    // Opened synchronously, before any await, so the browser still ties this
    // popup to the click that triggered it — see printEnhancedBoxLabels. Closed
    // below on any path that ends up not printing.
    const win = window.open('', '_blank', 'width=960,height=820');

    // Bulk: a DC is only issued once Bulk Packing has packed every picked
    // unit (checked against a fresh read, not the possibly-stale row).
    if (packingList.packingType === 'bulk') {
      const fresh = await this.packingListService.getPackingListByIdOnce(packingList.id);
      if (!fresh || fresh.status !== 'Completed') {
        win?.close();
        await Swal.fire({
          icon: 'warning',
          title: 'Bulk Packing Not Complete',
          text: `Packed ${fresh?.totalPackedQty ?? 0} of ${fresh?.totalRequiredQty ?? 0} picked pieces. Finish Bulk Packing before generating the DC.`,
        });
        return;
      }
    }

    const existingDCs = await this.dcService.getDCsByPackingListIdOnce(packingList.id);

    // Set only when the user explicitly overrides an existing DC via
    // "Generate New DC" below — createDC() otherwise atomically rejects a
    // second DC for the same (Packing List, Sales Order), which is what
    // stops an accidental duplicate (e.g. a double-click firing two
    // near-simultaneous first-time generate calls before either completes).
    let allowDuplicate = false;

    if (existingDCs.length > 0) {
      const result = await Swal.fire({
        icon: 'info',
        title: 'DC Already Generated',
        html: `<p style="font-size:13px">DC(s) already exist: <strong>${existingDCs.map((d) => d.dcNo).join(', ')}</strong></p>`,
        showConfirmButton: true,
        showDenyButton: true,
        showCancelButton: true,
        confirmButtonText: 'Reprint Existing',
        denyButtonText: 'Generate New DC',
        cancelButtonText: 'Close',
        confirmButtonColor: '#4f46e5',
        denyButtonColor: '#d97706',
      });
      if (result.isConfirmed) {
        await this.loadingService.run(async () => {
          const refreshedDCs = await this.backfillDCSleeveTypes(existingDCs, packingList.id!);
          await this.printDCsWithLabels(refreshedDCs.sort((a, b) => a.dcSeq - b.dcSeq), packingList, win);
        });
        return;
      }
      if (!result.isDenied) { win?.close(); return; }
      allowDuplicate = true;
    }

    const pricing = await this.promptDcPricing(packingList);
    if (!pricing) { win?.close(); return; }

    // LR (Lorry Receipt) capture — only asked when a transporter is actually
    // set (self/door delivery has no LR to record), and always skippable:
    // Cancel/dismiss just means "no LR for this dispatch", it never aborts DC
    // generation itself. Asked before the loading overlay so the interactive
    // form isn't hidden behind it.
    const transportForLr = this.transport().trim();
    let lrNo = '';
    let lrDate = '';
    let lrVehicleNo = '';
    if (transportForLr) {
      const today = new Date().toISOString().slice(0, 10);
      const { value } = await Swal.fire({
        title: 'LR Details (optional)',
        html: '<div style="text-align:left;font-size:13px">'
          + '<p style="font-size:11px;color:#64748b;margin-bottom:10px">If the transporter issued an LR / Consignment Note for this dispatch, enter it here — it can then be mapped to the invoice from the Invoice screen. Leave blank for self/door delivery.</p>'
          + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">LR No.</label>'
          + '<input id="lr-no" class="swal2-input" style="margin:0;width:100%" placeholder="e.g. LR-4521"></div>'
          + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">LR Date</label>'
          + `<input id="lr-date" type="date" class="swal2-input" style="margin:0;width:100%" value="${today}"></div>`
          + '<div><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Vehicle No. (optional)</label>'
          + '<input id="lr-vehicle" class="swal2-input" style="margin:0;width:100%" placeholder="e.g. TN37AB1234"></div>'
          + '</div>',
        showCancelButton: true,
        confirmButtonText: 'Continue',
        cancelButtonText: 'Skip (No LR)',
        confirmButtonColor: '#4f46e5',
        preConfirm: () => ({
          lrNo: (document.getElementById('lr-no') as HTMLInputElement).value.trim(),
          lrDate: (document.getElementById('lr-date') as HTMLInputElement).value,
          vehicleNo: (document.getElementById('lr-vehicle') as HTMLInputElement).value.trim().toUpperCase(),
        }),
      });
      if (value?.lrNo) { lrNo = value.lrNo; lrDate = value.lrDate; }
      lrVehicleNo = value?.vehicleNo || '';
    }

    let lrSaveError = '';
    this.isGeneratingDC.set(true);
    try {
      await this.loadingService.run(async () => {
        const [fresh, lines] = await Promise.all([
          this.packingListService.getPackingListByIdOnce(packingList.id!),
          this.packingListService.getPackingListLinesOnce(packingList.id!),
        ]);
        const loaded = fresh ?? packingList;
        const agentName = this.agentName().trim();
        const transport = this.transport().trim();
        const transportId = this.transportId().trim();
        const transportAddress = this.transportAddress().trim();
        const transportGstNo = this.transportGstNo().trim();

        const noTransport = !transport && this.transportCleared();
        if (agentName || transport || noTransport) {
          await this.packingListService.updateDispatchInfo(packingList.id!, agentName, transport, transportId, transportAddress, transportGstNo, noTransport);
        }

        // A Packing List always belongs to exactly one customer (generation
        // groups by clientId, and combining Pick Lists blocks mixing
        // clients) — partyProgress only ever varies by salesOrderId/salesNo
        // under that one client. So every packed line goes into a single DC
        // covering the whole Packing List, with all its Sales Orders listed.
        const partyProgress = loaded.partyProgress ?? [];
        const salesOrderIds = partyProgress.length
          ? [...new Set(partyProgress.map((p) => p.salesOrderId).filter(Boolean))]
          : (loaded.salesOrderIds ?? []);
        const salesNos = partyProgress.length
          ? [...new Set(partyProgress.map((p) => p.salesNo).filter(Boolean))]
          : (loaded.salesNos ?? []);
        const client = await this.clientService.getClientForDC(loaded.clientId, loaded.clientName);
        // No Client Master record means no Margin% — the DC would silently bill
        // at full MRP. Block instead so the client link gets fixed first.
        if (!client) throw new Error(`Client "${loaded.clientName}" was not found in Client Master, so its Margin% cannot be applied. Check the client in Client Master / the Sales Order before generating the Delivery Challan.`);
        const orderNo = await this.buildOrderNoFromSalesOrderIds(salesOrderIds);
        const dc = await this.createDCForPackingList(loaded, lines, client, salesOrderIds, salesNos, orderNo, loaded.clientName, agentName, transport, transportId, transportAddress, transportGstNo, allowDuplicate, pricing);
        const generatedDCs: DeliveryChallan[] = [dc];

        // The DC is already saved here — an LR save failure must not be
        // reported as "DC Generation Failed" (the user would regenerate a
        // duplicate DC). Report it separately; the LR can then be entered
        // from the Invoice screen's "Create New LR Entry".
        if (lrNo) {
          try {
            await this.lrEntryService.createLrEntry({
              lrNo,
              lrDate: lrDate ? new Date(lrDate) : new Date(),
              transport,
              transportId: transportId || undefined,
              vehicleNo: lrVehicleNo || undefined,
              packingListId: loaded.id!,
              packingListNo: loaded.packingListNo,
              dcId: dc.id!,
              dcNo: dc.dcNo,
              clientId: loaded.clientId,
              clientName: loaded.clientName,
            });
          } catch (lrErr: any) {
            lrSaveError = `DC ${dc.dcNo} was generated, but LR No. ${lrNo} could not be saved (${lrErr?.message ?? 'unknown error'}). ` +
              'Enter it from the Invoice screen using "Map LR" → "Create New LR Entry".';
          }
        }

        await this.refreshDeliveryChallans();
        await this.printDCsWithLabels(generatedDCs, loaded, win);
        this.cancel();
      });
      if (lrSaveError) await Swal.fire({ icon: 'warning', title: 'LR Not Saved', text: lrSaveError });
    } catch (err: any) {
      win?.close();
      const text = err?.message === 'already_has_dc'
        ? 'A DC has already been generated for this Packing List.'
        : err?.message ?? 'Unable to generate Delivery Challan.';
      await Swal.fire({ icon: 'error', title: 'DC Generation Failed', text });
      await this.refreshDeliveryChallans();
    } finally {
      this.isGeneratingDC.set(false);
    }
  }

  // Optional Flat Rate / Discount % for the DC about to be generated. Both
  // blank (the default) = the existing MRP − Margin% pricing with no DC
  // discount. Returns null only when the user cancels DC generation.
  private async promptDcPricing(packingList: PackingList): Promise<DcPricingInput | null> {
    const label = (text: string) => `<label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">${text}</label>`;
    const { value, isConfirmed } = await Swal.fire({
      title: 'DC Pricing (optional)',
      html: '<div style="text-align:left;font-size:13px">'
        + `<p style="font-size:11px;color:#64748b;margin-bottom:10px">${packingList.packingType === 'bulk' ? '<strong>Bulk DC.</strong> ' : ''}Leave both fields empty to use each item's normal selling rate (MRP − Client Margin%) with no discount.</p>`
        + '<div style="margin-bottom:10px">' + label('Flat Rate (&#x20B9; per piece, applied to every item)')
        + '<input id="dc-flat-rate" type="number" min="0" step="0.01" class="swal2-input" style="margin:0;width:100%" placeholder="Empty = item-wise rate"></div>'
        + '<div>' + label('Discount %')
        + '<input id="dc-discount" type="number" min="0" max="99.99" step="0.01" class="swal2-input" style="margin:0;width:100%" placeholder="Empty = 0%"></div>'
        + '<p style="font-size:11px;color:#64748b;margin-top:8px">When either is set, the Invoice for this DC bills this rate and discount instead of the Client Master discount.</p>'
        + '</div>',
      showCancelButton: true,
      confirmButtonText: 'Continue',
      confirmButtonColor: '#4f46e5',
      preConfirm: () => {
        try {
          return parseDcPricingInput(
            (document.getElementById('dc-flat-rate') as HTMLInputElement).value,
            (document.getElementById('dc-discount') as HTMLInputElement).value,
          );
        } catch (err: any) {
          Swal.showValidationMessage(err instanceof BulkFlowError ? err.message : 'Invalid Flat Rate / Discount.');
          return false;
        }
      },
    });
    return isConfirmed ? (value as DcPricingInput) : null;
  }

  async reprintDC(dc: DeliveryChallan) {
    // Opened synchronously, before the master sync below, so the popup isn't blocked.
    const win = window.open('', '_blank', 'width=960,height=820');
    if (!win) {
      await Swal.fire({ icon: 'warning', title: 'Popup Blocked', text: 'Please allow popups for this site, then try printing again.' });
      return;
    }
    dc = await this.loadingService.run(() => this.dcService.syncClientFromMaster(dc));
    const html = `<!DOCTYPE html><html>
<head><meta charset="utf-8"><title>DC - ${dc.dcNo}</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;font-size:11px;color:#000}table{width:100%;border-collapse:collapse}</style></head>
<body>${this.buildCustomerDCHtml(dc, 1, 1)}</body></html>`;
    win.document.write(html); win.document.close(); setTimeout(() => win.print(), 600);
  }

  // ─── Click-based packing ───────────────────────────────────────────────────

  setActiveBox() {
    const box = this.boxInput().trim().toUpperCase();
    if (!box) return;
    this.activeBoxNo.set(box);
    this.boxInput.set(box);
  }

  async markLinePacked(line: PackingListLine, packed: boolean) {
    const packingList = this.livePackingList();
    if (!packingList?.id || this.packingInProgress().includes(line.lineId)) return;

    if (packed && !this.activeBoxNo()) {
      await Swal.fire({ toast: true, position: 'top-end', icon: 'warning', title: 'Enter a box number first', timer: 2000, showConfirmButton: false });
      return;
    }

    this.packingInProgress.update((ids) => [...ids, line.lineId]);
    try {
      const cartonNo = packed ? this.activeBoxNo() : undefined;
      const result = await this.packingListService.markLinePacked(packingList.id, line.lineId, packed, cartonNo);
      this.liveLines.update((lines) => lines.map((l) => (l.lineId === result.line.lineId ? result.line : l)));
      this.livePackingList.update((current) => current ? {
        ...current,
        totalPackedQty: result.totalPackedQty,
        completedLineCount: result.completedLineCount,
        cartonCount: result.cartonCount,
        status: result.status,
        partyProgress: result.partyProgress,
        cartons: result.cartons,
      } : current);

      if (result.packingListCompleted) {
        await Swal.fire({
          icon: 'success',
          title: 'All Items Packed!',
          html: `<p style="font-size:13px">All items confirmed as packed.</p>
            ${result.stockDeducted ? '<p style="font-size:12px;color:#047857;margin-top:6px">&#10003; Inventory stock reduced automatically.</p>' : ''}`,
          timer: 3000,
          showConfirmButton: false,
        });
      } else if (packed) {
        const currentGroup = this.currentCustomerGroup();
        if (currentGroup && currentGroup.lines.every((l) => l.status === 'completed')) {
          const allGroups = this.liveLinesByCustomer();
          const nextIdx = this.currentCustomerIndex() + 1;
          if (nextIdx < allGroups.length) {
            await Swal.fire({
              icon: 'success',
              title: `${currentGroup.customerName} — Done!`,
              html: `<p style="font-size:13px">All items packed for <strong>${currentGroup.customerName}</strong>.</p>
                <p style="font-size:12px;color:#0f766e;margin-top:6px">Next: <strong>${allGroups[nextIdx].customerName}</strong></p>`,
              confirmButtonText: 'Pack Next Customer →',
              confirmButtonColor: '#0f766e',
              allowOutsideClick: false,
            });
            this.currentCustomerIndex.set(nextIdx);
            this.activeBoxNo.set('');
            this.boxInput.set('');
          }
        }
      }
    } catch {
      await Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: 'Update failed', timer: 2000, showConfirmButton: false });
    } finally {
      this.packingInProgress.update((ids) => ids.filter((id) => id !== line.lineId));
    }
  }

  // ─── Line Edit (pre-DC correction) ─────────────────────────────────────────

  // Editing is locked out the moment any DC exists for this Packing List —
  // dcGeneratedKeys/invoiceId are the same fields the backend transaction in
  // PackingListService.updatePackingListLine() checks, so this is just the UI
  // mirror of that authoritative gate (not a substitute for it).
  canEditPackingListLines(packingList: PackingList | null): boolean {
    if (!packingList) return false;
    // Bulk lines are locked (PackingListService guards this too) — they must
    // match exactly what Bulk Picking took out of stock.
    if (packingList.packingType === 'bulk') return false;
    return (packingList.dcGeneratedKeys ?? []).length === 0 && !packingList.invoiceId;
  }

  // Adds an item that wasn't part of the original Pick List (e.g. a
  // forgotten extra) directly to this Packing List — resolved by barcode
  // against Inventory, then added as already packed via
  // PackingListService.addPackingListLine. Same DC-lock gate as edit/delete.
  async addItemToPackingList(packingList: PackingList) {
    if (!packingList.id) return;

    const fresh = await this.packingListService.getPackingListByIdOnce(packingList.id);
    if (!fresh || !this.canEditPackingListLines(fresh)) {
      await Swal.fire({ icon: 'error', title: 'Adding Locked', text: 'A DC has already been generated for this Packing List — items can no longer be added.' });
      if (fresh) await this.openView(fresh);
      return;
    }

    const salesOrderIds = fresh.salesOrderIds ?? [];
    const salesNos = fresh.salesNos ?? [];
    const soOptionsHtml = salesOrderIds.length > 1
      ? salesOrderIds.map((id, i) => `<option value="${i}">${salesNos[i] ?? id}</option>`).join('')
      : '';
    // The added (Extra) item must go into a box — otherwise box totals and the
    // Address/Box label "Total Qty" fall short of the DC qty by this amount.
    const existingCartons = fresh.cartons ?? [];
    const defaultBox = (this.activeBoxNo() || existingCartons[existingCartons.length - 1]?.cartonNo || '').replace(/"/g, '');
    const boxRequired = existingCartons.length > 0;

    const { value: formValues } = await Swal.fire({
      title: 'Add Item to Packing List',
      html: '<div style="text-align:left;font-size:13px">'
        + '<p style="font-size:11px;color:#64748b;margin-bottom:10px">Scan or enter the barcode of the item to add. It will be added as already packed and ready for dispatch.</p>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Barcode</label>'
        + '<input id="add-barcode" class="swal2-input" style="margin:0;width:100%" placeholder="Scan or type barcode" autofocus></div>'
        + '<div><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Qty</label>'
        + '<input id="add-qty" type="number" min="1" class="swal2-input" style="margin:0;width:100%" value="1"></div>'
        + '<div style="margin-top:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Box No.' + (boxRequired ? '' : ' (optional)') + '</label>'
        + `<input id="add-box" class="swal2-input" style="margin:0;width:100%;text-transform:uppercase" value="${defaultBox}" placeholder="e.g. BOX-001"></div>`
        + (soOptionsHtml
          ? '<div style="margin-top:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Sales Order</label>'
            + `<select id="add-so" class="swal2-select" style="margin:0;width:100%">${soOptionsHtml}</select></div>`
          : '')
        + '</div>',
      showCancelButton: true,
      confirmButtonText: 'Add',
      confirmButtonColor: '#4f46e5',
      preConfirm: () => {
        const barcode = (document.getElementById('add-barcode') as HTMLInputElement).value.trim();
        const qty = Number((document.getElementById('add-qty') as HTMLInputElement).value);
        const soSelect = document.getElementById('add-so') as HTMLSelectElement | null;
        const soIndex = soSelect ? Number(soSelect.value) : (salesOrderIds.length === 1 ? 0 : -1);
        if (!barcode) { Swal.showValidationMessage('Enter or scan a barcode.'); return; }
        if (!Number.isFinite(qty) || qty <= 0) { Swal.showValidationMessage('Enter a valid quantity.'); return; }
        const cartonNo = (document.getElementById('add-box') as HTMLInputElement).value.trim().toUpperCase();
        if (boxRequired && !cartonNo) { Swal.showValidationMessage('Enter the Box No. this item is packed in.'); return; }
        return { barcode, qty: Math.floor(qty), soIndex, cartonNo };
      },
    });
    if (!formValues) return;

    const inventoryList = await firstValueFrom(this.inventoryService.getInventory());
    const match = inventoryList.find((inv) => inv.barcode === formValues.barcode);
    if (!match) {
      await Swal.fire({ icon: 'error', title: 'Item Not Found', text: `No inventory item found for barcode "${formValues.barcode}".` });
      return;
    }

    const salesOrderId = formValues.soIndex >= 0 ? salesOrderIds[formValues.soIndex] : undefined;
    const salesNo = formValues.soIndex >= 0 ? salesNos[formValues.soIndex] : undefined;

    await this.loadingService.run(async () => {
      try {
        await this.packingListService.addPackingListLine(packingList.id!, {
          styleNo: match.styleNo,
          color: match.color,
          partName: match.group,
          size: match.size,
          sleeveType: match.sleeveType,
          barcode: match.barcode,
          inventoryId: match.id!,
          designId: match.designId,
          qty: formValues.qty,
          salesOrderId,
          salesNo,
          cartonNo: formValues.cartonNo || undefined,
        });
        await this.refreshPickListsAndPackingLists();
        const refreshed = await this.packingListService.getPackingListByIdOnce(packingList.id!);
        if (refreshed) await this.openView(refreshed);
        await Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'Item added to Packing List', timer: 2000, showConfirmButton: false });
      } catch (err: any) {
        const messages: Record<string, string> = {
          dc_already_generated: 'A DC has already been generated for this Packing List — items can no longer be added.',
          insufficient_stock: 'This item does not have enough stock available.',
          inventory_not_found: 'The item could not be found in Inventory.',
          item_not_resolved: 'Could not resolve this barcode to an inventory item.',
        };
        await Swal.fire({ icon: 'error', title: 'Add Failed', text: messages[err?.message] ?? err?.message ?? 'Unable to add the item.' });
        const refreshed = await this.packingListService.getPackingListByIdOnce(packingList.id!);
        if (refreshed) await this.openView(refreshed);
      }
    });
  }

  async editPackingListLine(packingList: PackingList, line: PackingListLine) {
    if (!packingList.id) return;

    // Re-check against a fresh read — the viewed packingList signal can be
    // stale if a DC was generated (e.g. from another tab/user) since it was loaded.
    const fresh = await this.packingListService.getPackingListByIdOnce(packingList.id);
    if (!fresh || !this.canEditPackingListLines(fresh)) {
      await Swal.fire({ icon: 'error', title: 'Editing Locked', text: 'A DC has already been generated for this Packing List — Style/Size/Qty can no longer be edited.' });
      if (fresh) await this.openView(fresh);
      return;
    }

    const { value: formValues } = await Swal.fire({
      title: 'Edit Packing Line',
      html: '<div style="text-align:left;font-size:13px">'
        + '<p style="font-size:11px;color:#64748b;margin-bottom:10px">Changing Style/Size re-identifies these physical units against Design Master/Inventory.</p>'
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Style No</label>'
        + `<input id="edit-style" class="swal2-input" style="margin:0;width:100%" value="${line.styleNo}"></div>`
        + '<div style="margin-bottom:10px"><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Size</label>'
        + `<input id="edit-size" class="swal2-input" style="margin:0;width:100%" value="${line.size}"></div>`
        + '<div><label style="display:block;font-size:11px;font-weight:700;color:#555;margin-bottom:3px">Qty</label>'
        + '<div style="display:flex;align-items:center;gap:8px">'
        + '<button type="button" id="edit-qty-minus" style="width:36px;height:36px;border-radius:8px;border:1px solid #d1d5db;background:#f9fafb;font-size:18px;font-weight:700;color:#374151;cursor:pointer">&minus;</button>'
        + `<input id="edit-qty" type="number" min="1" class="swal2-input" style="margin:0;width:100%;text-align:center" value="${line.requiredQty}">`
        + '<button type="button" id="edit-qty-plus" style="width:36px;height:36px;border-radius:8px;border:1px solid #d1d5db;background:#f9fafb;font-size:18px;font-weight:700;color:#374151;cursor:pointer">+</button>'
        + '</div></div>'
        + '</div>',
      showCancelButton: true,
      confirmButtonText: 'Save',
      confirmButtonColor: '#4f46e5',
      didOpen: () => {
        const qtyInput = document.getElementById('edit-qty') as HTMLInputElement;
        document.getElementById('edit-qty-minus')?.addEventListener('click', () => {
          qtyInput.value = String(Math.max(1, (Math.floor(Number(qtyInput.value)) || 1) - 1));
        });
        document.getElementById('edit-qty-plus')?.addEventListener('click', () => {
          qtyInput.value = String((Math.floor(Number(qtyInput.value)) || 0) + 1);
        });
      },
      preConfirm: () => {
        const styleNo = (document.getElementById('edit-style') as HTMLInputElement).value.trim();
        const size = (document.getElementById('edit-size') as HTMLInputElement).value.trim();
        const requiredQty = Number((document.getElementById('edit-qty') as HTMLInputElement).value);
        if (!styleNo || !size) { Swal.showValidationMessage('Style No and Size are required.'); return; }
        if (!Number.isFinite(requiredQty) || requiredQty <= 0) { Swal.showValidationMessage('Enter a quantity of at least 1 (use Delete to remove the line entirely).'); return; }
        return { styleNo, size, requiredQty };
      },
    });
    if (!formValues) return;

    const identityChanged = formValues.styleNo !== line.styleNo || formValues.size !== line.size;
    let barcode = line.barcode;
    let inventoryId = line.inventoryId;
    let designId = line.designId;

    if (identityChanged) {
      const inventoryList = await firstValueFrom(this.inventoryService.getInventory());
      const match = inventoryList.find((inv) =>
        inv.styleNo === formValues.styleNo
        && inv.color === line.color
        && inv.size === formValues.size
        && (inv.sleeveType ?? '') === (line.sleeveType ?? '')
      );
      if (!match) {
        await Swal.fire({
          icon: 'error',
          title: 'No Matching Inventory Item',
          text: `No inventory item found for Style "${formValues.styleNo}", Size "${formValues.size}", Color "${line.color}". Add it in Design Master first.`,
        });
        return;
      }
      barcode = match.barcode;
      inventoryId = match.id;
      designId = match.designId;
    }

    await this.loadingService.run(async () => {
      try {
        await this.packingListService.updatePackingListLine(packingList.id!, line.lineId, {
          styleNo: formValues.styleNo,
          size: formValues.size,
          requiredQty: formValues.requiredQty,
          barcode,
          inventoryId,
          designId,
        });
        await this.refreshPickListsAndPackingLists();
        const refreshed = await this.packingListService.getPackingListByIdOnce(packingList.id!);
        if (refreshed) await this.openView(refreshed);
        await Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'Packing line updated', timer: 2000, showConfirmButton: false });
      } catch (err: any) {
        const messages: Record<string, string> = {
          dc_already_generated: 'A DC has already been generated for this Packing List — editing is locked.',
          qty_invalid: 'Enter a quantity of at least 1 (use Delete to remove the line entirely).',
          insufficient_stock: 'The corrected item does not have enough stock available.',
          inventory_not_found: 'The corrected item could not be found in Inventory.',
          inventory_not_resolved: 'Could not resolve the new Style/Size against Inventory.',
        };
        await Swal.fire({ icon: 'error', title: 'Update Failed', text: messages[err?.message] ?? err?.message ?? 'Unable to update the packing line.' });
        const refreshed = await this.packingListService.getPackingListByIdOnce(packingList.id!);
        if (refreshed) await this.openView(refreshed);
      }
    });
  }

  async deletePackingListLine(packingList: PackingList, line: PackingListLine) {
    if (!packingList.id) return;

    // Re-check against a fresh read — see editPackingListLine for why.
    const fresh = await this.packingListService.getPackingListByIdOnce(packingList.id);
    if (!fresh || !this.canEditPackingListLines(fresh)) {
      await Swal.fire({ icon: 'error', title: 'Editing Locked', text: 'A DC has already been generated for this Packing List — rows can no longer be deleted.' });
      if (fresh) await this.openView(fresh);
      return;
    }

    const result = await Swal.fire({
      icon: 'warning',
      title: 'Delete this item?',
      text: 'This permanently removes the quantity from this Packing List and its source Pick List — it will not be offered again in any future Packing List for this order.',
      showCancelButton: true,
      confirmButtonText: 'Delete',
      confirmButtonColor: '#dc2626',
      cancelButtonText: 'Cancel',
    });
    if (!result.isConfirmed) return;

    await this.loadingService.run(async () => {
      try {
        await this.packingListService.deletePackingListLine(packingList.id!, line.lineId);
        await this.refreshPickListsAndPackingLists();
        const refreshed = await this.packingListService.getPackingListByIdOnce(packingList.id!);
        if (refreshed) await this.openView(refreshed);
        await Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'Item deleted from Packing List', timer: 2000, showConfirmButton: false });
      } catch (err: any) {
        const messages: Record<string, string> = {
          dc_already_generated: 'A DC has already been generated for this Packing List — rows can no longer be deleted.',
        };
        await Swal.fire({ icon: 'error', title: 'Delete Failed', text: messages[err?.message] ?? err?.message ?? 'Unable to delete this packing line.' });
        const refreshed = await this.packingListService.getPackingListByIdOnce(packingList.id!);
        if (refreshed) await this.openView(refreshed);
      }
    });
  }

  printCartonLabel(packingList: PackingList, carton: PackingCarton) {
    const html = this.buildCartonLabelHtml(packingList, carton);
    const win = window.open('', '_blank', 'width=600,height=500');
    if (win) { win.document.write(html); win.document.close(); setTimeout(() => win.print(), 400); }
  }

  // ─── Display helpers ───────────────────────────────────────────────────────

  formatDate(raw: any): string {
    if (!raw) return '-';
    try {
      const date = raw?.toDate ? raw.toDate() : new Date(raw);
      return date.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    } catch { return '-'; }
  }

  formatDateTime(raw: any): string {
    if (!raw) return '-';
    try {
      const date = raw?.toDate ? raw.toDate() : new Date(raw);
      return date.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch { return '-'; }
  }

  // Compact E-Invoice / E-Way Bill status badges on the Invoices tab — reads
  // the same status fields the E-Invoice/E-Way Bill screens use, via the
  // shared document-stage util, so this list stays in sync with them without
  // duplicating the status logic.
  invoiceQty(invoice: Invoice): number {
    return invoice.items.reduce((sum, item) => sum + item.quantity, 0);
  }

  eInvoiceBadgeClass(invoice: Invoice): string {
    return getStageBadgeClass(invoice.eInvoiceStatus || 'pending');
  }

  eInvoiceBadgeLabel(invoice: Invoice): string {
    return getStageStatusLabel(invoice.eInvoiceStatus || 'pending');
  }

  ewbBadgeClass(invoice: Invoice): string {
    if (invoice.eInvoiceStatus !== 'generated') return getStageBadgeClass('not-started');
    return getStageBadgeClass(invoice.ewbStatus || 'pending');
  }

  ewbBadgeLabel(invoice: Invoice): string {
    if (invoice.eInvoiceStatus !== 'generated') return getStageStatusLabel('not-started');
    return getStageStatusLabel(invoice.ewbStatus || 'pending');
  }

  countPackedLines(lines: PackingListLine[]): number {
    return lines.filter((l) => l.status === 'completed').length;
  }

  sumRequiredQty(lines: PackingListLine[]): number {
    return lines.reduce((s, l) => s + l.requiredQty, 0);
  }

  getPackingForPickList(pickListId: string): PackingList | null {
    return this.packingLists().find((pl) => pl.pickListId === pickListId) ?? null;
  }

  // Indexed by pickListId via a memoized computed() map instead of a raw
  // `.filter()` over the entire packingLists() array — this is called once
  // per row of the "Ready to Pack" table (via @let) on every change-detection
  // cycle, an O(readyPickLists × totalPackingLists) scan that only grows as
  // packing history accumulates. Same fix pattern as pick-list.component.ts's
  // inventoryIndex/alreadyPickedIndex.
  private packingListsByPickListId = computed(() => {
    const map = new Map<string, PackingList[]>();
    for (const pl of this.packingLists()) {
      const keys = new Set<string>();
      if (pl.pickListId) keys.add(pl.pickListId);
      for (const id of pl.pickListIds ?? []) {
        if (id) keys.add(id);
      }
      for (const key of keys) {
        const list = map.get(key);
        if (list) list.push(pl);
        else map.set(key, [pl]);
      }
    }
    return map;
  });

  getPackingListsForPickList(pickListId: string): PackingList[] {
    if (!pickListId) return [];
    return this.packingListsByPickListId().get(pickListId) ?? [];
  }

  getFirstIncompletePacking(packingLists: PackingList[]): PackingList | null {
    return packingLists.find((pl) => pl.status !== 'Completed') ?? null;
  }

  // Reads the partGroups aggregate (distinct group names, maintained
  // server-side by PickListService) rather than scanning the legacy per-line
  // `items` array — see PickList.items doc comment for why that array is no
  // longer populated on new/updated docs.
  getPartCountFromPickList(pickList: PickList): number {
    return pickList.partGroups?.length ?? 0;
  }

  getCartonEntryCount(carton: PackingCarton): number {
    return carton.entries.length;
  }

  getViewCartonsGrouped(packingList: PackingList): { customerName: string; salesNo: string; cartons: PackingCarton[] }[] {
    const partyProgress = packingList.partyProgress ?? [];
    if (partyProgress.length <= 1) {
      return [{ customerName: packingList.clientName, salesNo: (packingList.salesNos ?? []).join(', '), cartons: packingList.cartons ?? [] }];
    }
    return partyProgress
      .map((party) => ({
        customerName: party.clientName || party.salesNo,
        salesNo: party.salesNo,
        cartons: (packingList.cartons ?? []).filter((c) =>
          c.entries.some((e) => e.salesOrderIds.includes(party.salesOrderId))
        ),
      }))
      .filter((g) => g.cartons.length > 0);
  }

  partyPackingPct(party: PackingPartyProgress): number {
    return party.requiredQty > 0 ? Math.round((party.packedQty / party.requiredQty) * 100) : 0;
  }

  packingStatusBadge(status: PackingList['status'] | PickList['status']): string {
    if (status === 'Completed') return 'bg-green-100 text-green-800';
    if (status === 'Partial') return 'bg-yellow-100 text-yellow-800';
    if (status === 'Pending') return 'bg-orange-100 text-orange-700';
    return 'bg-gray-100 text-gray-600';
  }

  lineStatusBadge(line: PackingListLine): string {
    return ({
      ready: 'bg-indigo-100 text-indigo-800',
      in_progress: 'bg-blue-100 text-blue-800',
      completed: 'bg-green-100 text-green-800',
    } as Record<PackingListLine['status'], string>)[line.status];
  }

  lineStatusLabel(line: PackingListLine): string {
    return ({
      ready: 'Ready',
      in_progress: 'In Progress',
      completed: 'Completed',
    } as Record<PackingListLine['status'], string>)[line.status];
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  // DCs generated before the Sleeve column existed have items with no
  // sleeveType in their stored data (the pick list/packing list lines they
  // were built from do carry it). Rather than silently recomputing an
  // already-issued DC's quantities, this only fills the missing sleeveType
  // per (partName, styleNo, color) from the current packing list lines and
  // persists that one field back onto the same DC document/number.
  private async backfillDCSleeveTypes(dcs: DeliveryChallan[], packingListId: string): Promise<DeliveryChallan[]> {
    const needsBackfill = dcs.some((dc) => dc.items.some((item) => !item.sleeveType));
    if (!needsBackfill) return dcs;

    const lines = await this.packingListService.getPackingListLinesOnce(packingListId);
    const sleeveByKey = new Map<string, string>();
    for (const line of lines) {
      if (!line.sleeveType) continue;
      sleeveByKey.set(`${line.partName}||${line.styleNo}||${line.color}`, line.sleeveType);
    }
    if (!sleeveByKey.size) return dcs;

    return Promise.all(dcs.map(async (dc) => {
      let changed = false;
      const items: DCItem[] = dc.items.map((item) => {
        if (item.sleeveType) return item;
        const sleeveType = sleeveByKey.get(`${item.partName}||${item.styleNo}||${item.color}`);
        if (!sleeveType) return item;
        changed = true;
        return { ...item, sleeveType };
      });
      if (changed && dc.id) await this.dcService.updateDCItems(dc.id, items);
      return changed ? { ...dc, items } : dc;
    }));
  }

  // Resolves each Sales Order's poNumber (SalesOrder.poNumber) and merges them
  // into one comma-joined string — mirrors how salesNos is merged when a DC
  // covers more than one Sales Order. Blank/missing PO numbers are dropped
  // rather than shown as empty entries.
  private async buildOrderNoFromSalesOrderIds(salesOrderIds: string[]): Promise<string> {
    if (!salesOrderIds.length) return '';
    const salesOrders = await firstValueFrom(this.salesOrderService.getSalesOrders());
    const poNumberById = new Map(salesOrders.map((o) => [o.id, o.poNumber?.trim() ?? '']));
    const poNumbers = [...new Set(salesOrderIds.map((id) => poNumberById.get(id)).filter(Boolean))];
    return poNumbers.join(', ');
  }

  private async createDCForPackingList(
    packingList: PackingList,
    lines: PackingListLine[],
    client: any,
    salesOrderIds: string[],
    salesNos: string[],
    orderNo: string,
    clientName: string,
    agentName: string,
    transport: string,
    transportId: string,
    transportAddress: string,
    transportGstNo: string,
    allowDuplicate = false,
    pricing: DcPricingInput = {},
  ): Promise<DeliveryChallan> {
    // DC quantity must reflect what was actually packed, not what the Pick
    // List/Packing List line was carrying as its to-pack (requiredQty) amount
    // — a line with zero packedQty contributes nothing to the DC, full stop.
    // (Previously this fell back to requiredQty for unpacked lines, which
    // billed pending/unpacked quantity into the DC.)
    const packedLines = lines.filter((l) => l.packedQty > 0);

    const mrpByBarcode = await this.designService.getMrpByBarcodeMap();

    // A DC line with no MRP bills at ₹0 and carries that ₹0 into the Invoice
    // generated from it — block instead, naming the lines to fix in Design Master.
    const missingMrp = packedLines.filter((l) => !((mrpByBarcode.get(l.barcode ?? '') ?? 0) > 0));
    if (missingMrp.length > 0) {
      const names = [...new Set(missingMrp.map((l) => `${l.styleNo} ${l.sleeveType ?? ''} size ${l.size} (${l.barcode || 'no barcode'})`.replace(/\s+/g, ' ')))];
      throw new Error(`MRP not found in Design Master for ${names.length} item(s): ${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''}. Set the MRP in Design Master before generating the Delivery Challan.`);
    }

    const rowMap = new Map<string, { partName: string; styleNo: string; color: string; sleeveType?: string; sizeQty: Record<string, number>; mrpBySize: Record<string, number>; total: number; mrp: number }>();
    const sizeSet = new Set<string>();

    for (const line of packedLines) {
      const qty = line.packedQty;
      if (qty <= 0) continue;
      sizeSet.add(line.size);
      const mrp = mrpByBarcode.get(line.barcode ?? '') ?? 0;
      // MRP is part of the row key (not just an annotation on the size
      // cell) — the same design/sleeve/shade prints as separate rows when
      // its MRP changes across sizes, instead of one row with a per-size
      // MRP subscript.
      const key = `${line.partName}||${line.styleNo}||${line.color}||${line.sleeveType ?? ''}||${mrp}`;
      if (!rowMap.has(key)) {
        rowMap.set(key, {
          partName: line.partName,
          styleNo: line.styleNo,
          color: line.color,
          sleeveType: line.sleeveType,
          sizeQty: {},
          mrpBySize: {},
          total: 0,
          mrp,
        });
      }
      const row = rowMap.get(key)!;
      row.sizeQty[line.size] = (row.sizeQty[line.size] ?? 0) + qty;
      // Row is keyed by MRP too, so every size folded into it already shares
      // row.mrp — mrpBySize is kept only for older call sites/documents that
      // still read it (e.g. invoice generation), populated uniformly here.
      if (mrp > 0) row.mrpBySize[line.size] = mrp;
      row.total += qty;
    }

    const sizes = [...sizeSet].sort((a, b) => this.rankSize(a) - this.rankSize(b));
    // Without a Flat Rate/Discount entered at generation, a DC applies Margin
    // only — Discount stays Invoice-only, exactly as before. A Flat Rate
    // replaces every row's unit price; a DC Discount is applied on the total
    // (see dcPricingFields) and carried into its Invoice.
    const marginPct = client?.marginPct ?? 0;
    // Stored design-wise ascending (Style No → Shade → Sleeve → MRP) so the DC,
    // its prints and the Invoice built from it all list items in that order.
    const items: DCItem[] = [...rowMap.values()].sort((a, b) => compareDesignOrder(a, b) || (a.mrp - b.mrp)).map((row) => {
      const price = dcUnitPrice(priceAfterMargin(row.mrp, marginPct), pricing);
      const amount = row.total * price;
      return { ...row, price, amount: Math.round(amount * 100) / 100 };
    });
    const totalQty = items.reduce((s, r) => s + r.total, 0);
    const totalAmount = Math.round(items.reduce((s, r) => s + (r.amount ?? 0), 0) * 100) / 100;
    const boxCount = (packingList.cartons ?? []).length;

    return this.dcService.createDC({
      ...dcPricingFields(totalAmount, pricing),
      dcType: packingList.packingType === 'bulk' ? 'bulk' : undefined,
      packingListId: packingList.id!,
      packingListNo: packingList.packingListNo,
      salesOrderIds,
      salesNos,
      orderNo,
      clientId: packingList.clientId,
      // Client Master name wins — the packing list's clientName is a copy
      // taken at pick-list time and goes stale when the master is renamed.
      clientName: client?.clientName || clientName || packingList.clientName,
      // DC is a shipping document — always use the client's Ship To Address,
      // falling back to Bill To when the master has no Ship To filled in.
      billingAddress: client?.shipToAddress || client?.billingAddress || '',
      place: client?.shipToPlace || client?.place || '',
      state: client?.shipToState || client?.state || '',
      zipCode: client?.shipToZipCode || client?.zipCode || '',
      clientPhone: client?.mobile ?? '',
      clientGstin: client?.gstNo ?? '',
      totalQty,
      totalAmount,
      boxCount,
      agentName,
      transport,
      transportId: transportId || undefined,
      transportAddress: transportAddress || undefined,
      transportGstNo: transportGstNo || undefined,
      items,
      sizes,
    }, { allowDuplicate });
  }

  private async printDCsWithLabels(dcs: DeliveryChallan[], packingList: PackingList, preOpenedWin: Window | null = null): Promise<void> {
    // Name/address always from the Client Master, not the DC's creation-time snapshot.
    dcs = await Promise.all(dcs.map((dc) => this.dcService.syncClientFromMaster(dc)));
    const total = dcs.length;
    const dcHtmlParts = dcs.map((dc, idx) => this.buildCustomerDCHtml(dc, idx + 1, total));
    const allDCHtml = dcHtmlParts.join('<div style="page-break-before:always"></div>');
    const labelsHtml = this.buildAllLabelsHtml(packingList, dcs[0]?.clientName);

    const combinedHtml = `<!DOCTYPE html><html>
<head><meta charset="utf-8"><title>DC - ${packingList.packingListNo}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:Arial,sans-serif;font-size:11px;color:#000}
table{width:100%;border-collapse:collapse}
@media print{.pg-break{page-break-before:always}}
</style></head>
<body>
${allDCHtml}
<div class="pg-break" style="page-break-before:always;padding:16px">
  <div style="text-align:center;font-size:15px;font-weight:900;letter-spacing:2px;text-decoration:underline;margin-bottom:14px">
    BOX LABELS &mdash; ${packingList.packingListNo}
  </div>
  ${labelsHtml}
</div>
</body></html>`;

    const win = preOpenedWin ?? window.open('', '_blank', 'width=960,height=820');
    if (win) { win.document.write(combinedHtml); win.document.close(); setTimeout(() => win.print(), 600); }
    else await Swal.fire({ icon: 'warning', title: 'Popup Blocked', text: 'Please allow popups for this site, then try printing again.' });
  }

  // `delivery` set = a delivery note: the items table holds only that
  // delivery's qty. Either way, a DC that has gone out in parts (or is being
  // printed for one delivery) also gets the Delivery Summary/History block;
  // an untouched or single-full-delivery DC prints exactly as before.
  private buildCustomerDCHtml(dc: DeliveryChallan, pageNum: number, totalPages: number, delivery?: DCDelivery): string {
    const fullDc = dc;
    if (delivery) dc = dcWithItems(fullDc, delivery.items);
    const deliverySummaryHtml = delivery || hasPartialDeliveries(fullDc) ? this.buildDeliverySummaryHtml(fullDc, delivery) : '';
    const B = 'border:1px solid #bbb;';
    const th2 = (txt: string, extra = '') =>
      `<th style="padding:5px 7px;${B}background:#e8e8e8;font-size:10px;font-weight:700;text-align:center;${extra}">${txt}</th>`;
    const td2 = (txt: string | number, extra = '') =>
      `<td style="padding:5px 7px;${B}font-size:10px;text-align:center;${extra}">${txt}</td>`;

    // Older DCs (created before the DC row was keyed by MRP) can still carry
    // one item whose sizes span more than one MRP via mrpBySize — split those
    // into one display row per distinct MRP so a stray size at a different
    // MRP never gets silently shown under the item's single flat `mrp`.
    // Margin factor (price/mrp) is assumed uniform across an item's sizes,
    // which holds since it's the same client's Margin% for the whole DC.
    const items: DCItem[] = dc.items.flatMap((item) => {
      const byMrp = new Map<number, Record<string, number>>();
      for (const [size, qty] of Object.entries(item.sizeQty)) {
        if (qty <= 0) continue;
        const mrp = item.mrpBySize?.[size] ?? item.mrp;
        const bucket = byMrp.get(mrp) ?? {};
        bucket[size] = (bucket[size] ?? 0) + qty;
        byMrp.set(mrp, bucket);
      }
      if (byMrp.size <= 1) return [item];
      const factor = item.mrp > 0 && item.price != null ? item.price / item.mrp : 1;
      return [...byMrp.entries()].map(([mrp, sizeQty]) => {
        const total = Object.values(sizeQty).reduce((s, q) => s + q, 0);
        const price = Math.round(mrp * factor * 100) / 100;
        const amount = Math.round(total * price * 100) / 100;
        return { ...item, mrp, sizeQty, total, price, amount };
      });
    });

    // Group items by partName for rowspan — parts and the rows inside each
    // part print design-wise ascending (Style No → Shade → Sleeve → MRP),
    // whatever order older DCs were stored in.
    const partGroups = new Map<string, typeof items>();
    const sortedItems = [...items].sort((a, b) => cmpText(a.partName, b.partName) || compareDesignOrder(a, b) || (a.mrp - b.mrp));
    for (const item of sortedItems) {
      const existing = partGroups.get(item.partName) ?? [];
      existing.push(item);
      partGroups.set(item.partName, existing);
    }

    // Size totals
    const sizeTotals: Record<string, number> = {};
    let grandTotal = 0;
    for (const item of dc.items) {
      for (const [sz, qty] of Object.entries(item.sizeQty)) {
        sizeTotals[sz] = (sizeTotals[sz] ?? 0) + qty;
        grandTotal += qty;
      }
    }

    // Two-row header: Description | Design | Sleeve | Shade | MRP | Amount | Size(colspan, Qty only) | Total
    // MRP is its own column (one flat value per row) instead of a per-size
    // subscript — a design/sleeve/shade that carries more than one MRP
    // across its sizes now prints as separate rows (see the row key in
    // createDCForPackingList), each with a single MRP.
    const sizeHeaderCells = dc.sizes.map((s) => th2(s)).join('');
    const rs2 = (label: string, extra = '') =>
      `<th rowspan="2" style="padding:5px 7px;${B}background:#e8e8e8;font-size:10px;font-weight:700;text-align:center;vertical-align:middle;${extra}">${label}</th>`;
    // Only DCs generated with a Flat Rate/Discount print the applied unit
    // Rate and the discount rows — every other DC prints exactly as before.
    const showRate = dcHasPricingOverride(dc);
    const thead = `<thead>
    <tr>
      ${rs2('Description', 'text-align:left')}
      ${rs2('Design', 'text-align:left')}
      ${rs2('Sleeve')}
      ${rs2('Shade')}
      ${rs2('MRP')}
      ${showRate ? rs2('Rate') : ''}
      ${rs2('Amount')}
      ${dc.sizes.length > 0 ? `<th colspan="${dc.sizes.length}" style="padding:5px 7px;${B}background:#e8e8e8;font-size:10px;font-weight:700;text-align:center">Size (Qty)</th>` : ''}
      ${rs2('Total')}
    </tr>
    <tr>${sizeHeaderCells}</tr>
  </thead>`;

    // Body rows with partName rowspan
    const bodyRows: string[] = [];
    for (const [partName, items] of partGroups) {
      items.forEach((item, idx) => {
        const isFirst = idx === 0;
        const sizeCells = dc.sizes.map((s) => {
          const qty = item.sizeQty[s] ?? 0;
          if (qty <= 0) return td2('-');
          return `<td style="padding:5px 7px;${B}font-size:10px;text-align:center;font-weight:700">${qty}</td>`;
        }).join('');
        const rowBg = bodyRows.length % 2 === 0 ? '#fff' : '#f9f9f9';
        bodyRows.push(`<tr style="background:${rowBg}">
          ${isFirst
            ? `<td rowspan="${items.length}" style="padding:5px 7px;${B}font-size:10px;text-align:left;vertical-align:middle;font-weight:600">${partName}</td>`
            : ''}
          ${td2(item.styleNo, 'font-weight:700;text-align:left')}
          ${td2(item.sleeveType || '-')}
          ${td2(item.color || '-')}
          ${td2(item.mrp ? item.mrp.toFixed(2).replace(/\.00$/, '') : '-')}
          ${showRate ? td2(item.price ? item.price.toFixed(2) : '-', 'font-weight:700') : ''}
          ${td2(item.amount ? item.amount.toFixed(2) : '-')}
          ${sizeCells}
          ${td2(item.total, 'font-weight:700')}
        </tr>`);
      });
    }

    const totalAmount = dc.totalAmount || dc.items.reduce((s, i) => s + (i.amount ?? 0), 0);
    const totalCells = dc.sizes.map((s) => td2(sizeTotals[s] ?? '', 'font-weight:700;background:#f0f0f0')).join('');
    const labelSpan = showRate ? 6 : 5;
    const totalRow = `<tr>
      <td colspan="${labelSpan}" style="padding:5px 7px;${B}font-weight:700;font-size:10px;text-align:right;background:#f0f0f0">Total</td>
      <td style="padding:5px 7px;${B}font-weight:900;font-size:10px;text-align:center;background:#f0f0f0">${totalAmount > 0 ? totalAmount.toFixed(2) : '-'}</td>
      ${totalCells}
      <td style="padding:5px 7px;${B}font-weight:900;font-size:11px;text-align:center;background:#f0f0f0">${grandTotal}</td>
    </tr>`;
    // Recomputed from discountPct (not the stored discountAmount) so a
    // partial-delivery print discounts just that delivery's amount.
    const discount = dcDiscountSummary(dc, totalAmount);
    const trailingCols = dc.sizes.length + 1;
    const summaryRow = (label: string, value: string) => `<tr>
      <td colspan="${labelSpan}" style="padding:5px 7px;${B}font-weight:700;font-size:10px;text-align:right">${label}</td>
      <td style="padding:5px 7px;${B}font-weight:900;font-size:10px;text-align:center">${value}</td>
      <td colspan="${trailingCols}" style="${B}"></td>
    </tr>`;
    const discountRows = discount.discountPct > 0
      ? summaryRow(`Discount (${discount.discountPct}%)`, '- ' + discount.discountAmount.toFixed(2))
        + summaryRow('Net Amount', discount.netAmount.toFixed(2))
      : '';

    const addrLines: string[] = [];
    if (dc.billingAddress) addrLines.push(dc.billingAddress);
    const cityParts = [dc.place, dc.state].filter(Boolean);
    if (cityParts.length) addrLines.push(`${cityParts.join(', ')}${dc.zipCode ? ' - ' + dc.zipCode : ''}`);
    if (dc.clientPhone) addrLines.push(`PH: ${dc.clientPhone}`);
    const clientAddrHtml = addrLines.map((l) => `<div style="font-size:10px;margin-top:2px">${l}</div>`).join('');

    const toDateStr = (raw: any) => {
      if (!raw) return new Date().toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
      try {
        const d = raw?.toDate ? raw.toDate() : new Date(raw);
        return d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
      } catch { return new Date().toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' }); }
    };
    const dateStr = toDateStr(dc.createdAt);

    return `<div style="padding:14px 18px;font-family:Arial,sans-serif;font-size:11px;color:#000">

<div style="display:flex;align-items:center;border-bottom:2px solid #000;padding-bottom:8px;margin-bottom:6px">
  <div style="flex:1"><!-- logo space --></div>
  <div style="flex:2;text-align:center">
    <div style="font-size:22px;font-weight:900;letter-spacing:0.5px">TMG Clothings</div>
    <div style="font-size:10px;color:#333;margin-top:2px">Door No.334/2, Serayampalaym, Vellanaipatti Post,</div>
    <div style="font-size:10px;color:#333">Coimbatore - 641048, Phone: 9842211787</div>
    <div style="font-size:10px;color:#333">Email : order@tmggarments.in &nbsp;|&nbsp; GSTIN: 33AAYFT2559B1ZY</div>
  </div>
  <div style="flex:1;text-align:right;font-size:9px;color:#666">Page ${pageNum}/${totalPages}</div>
</div>

<div style="font-size:14px;font-weight:700;text-align:center;letter-spacing:2px;text-decoration:underline;margin-bottom:${delivery ? '2px' : '8px'}">DELIVERY CHALLAN</div>
${delivery ? `<div style="font-size:11px;font-weight:700;text-align:center;margin-bottom:8px">Delivery #${delivery.deliveryNo} &nbsp;|&nbsp; Delivery Date: ${toDateStr(delivery.deliveryDate)}</div>` : ''}

<div style="display:flex;border:1px solid #aaa;margin-bottom:10px">
  <div style="flex:1;padding:8px 10px;border-right:1px solid #aaa;min-height:90px">
    <div style="font-size:11px;font-weight:700;margin-bottom:4px">M/S : ${dc.clientName}</div>
    ${clientAddrHtml || '<div style="font-size:10px;color:#aaa;margin-top:2px">—</div>'}
    ${dc.clientGstin ? `<div style="font-size:10px;margin-top:4px;font-weight:600">GSTIN: ${dc.clientGstin}</div>` : ''}
  </div>
  <div style="padding:6px 10px;min-width:270px">
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:3px 6px;font-size:10px;color:#555;white-space:nowrap">DC No.</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: ${dc.dcNo}</td></tr>
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">Packed On</td><td style="padding:3px 6px;font-size:10px;font-weight:600">: ${dateStr}</td></tr>
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">Order No.</td><td style="padding:3px 6px;font-size:10px;font-weight:600">: ${dc.orderNo || (dc.salesNos.length ? dc.salesNos.join(', ') : dc.packingListNo)}</td></tr>
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">Order Date</td><td style="padding:3px 6px;font-size:10px;font-weight:600">: ${dateStr}</td></tr>
      ${delivery
        ? `<tr><td style="padding:3px 6px;font-size:10px;color:#555">DC Qty</td><td style="padding:3px 6px;font-size:10px;font-weight:600">: ${fullDc.totalQty}</td></tr>
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">This Delivery Qty</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: ${grandTotal}</td></tr>
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">No.of Box</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: ${delivery.boxCount ?? '-'}</td></tr>
      ${delivery.invoiceNo ? `<tr><td style="padding:3px 6px;font-size:10px;color:#555">Invoice No.</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: ${delivery.invoiceNo}</td></tr>` : ''}`
        : `<tr><td style="padding:3px 6px;font-size:10px;color:#555">Total Qty</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: ${grandTotal}</td></tr>
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">No.of Box</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: ${dc.boxCount}</td></tr>`}
      ${dc.dcType === 'bulk' ? '<tr><td style="padding:3px 6px;font-size:10px;color:#555">DC Type</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: Bulk</td></tr>' : ''}
      ${dc.flatRate ? `<tr><td style="padding:3px 6px;font-size:10px;color:#555">Flat Rate</td><td style="padding:3px 6px;font-size:10px;font-weight:700">: ${dc.flatRate.toFixed(2)}</td></tr>` : ''}
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">Agent Name</td><td style="padding:3px 6px;font-size:10px;font-weight:600">: ${dc.agentName || '-'}</td></tr>
      <tr><td style="padding:3px 6px;font-size:10px;color:#555">Transport</td><td style="padding:3px 6px;font-size:10px;font-weight:600">: ${dc.transport || '-'}</td></tr>
      ${dc.transportGstNo ? `<tr><td style="padding:3px 6px;font-size:10px;color:#555">Transport GSTIN</td><td style="padding:3px 6px;font-size:10px;font-weight:600">: ${dc.transportGstNo}</td></tr>` : ''}
    </table>
  </div>
</div>

<table style="width:100%;border-collapse:collapse">
  ${thead}
  <tbody>
    ${bodyRows.join('') || `<tr><td colspan="${labelSpan + 1 + dc.sizes.length + 1}" style="padding:10px;text-align:center;color:#888">No items packed.</td></tr>`}
    ${totalRow}
    ${discountRows}
  </tbody>
</table>
${deliverySummaryHtml}

<div style="margin-top:14px;font-size:10px">Remarks :${delivery?.remarks ? ' ' + delivery.remarks.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!)) : ''}</div>
<div style="display:flex;justify-content:space-between;margin-top:40px;gap:30px">
  <div style="flex:1;text-align:center">
    <div style="border-top:1px solid #555;padding-top:5px;font-size:10px;color:#444">Checked By</div>
  </div>
  <div style="flex:1;text-align:center">
    <div style="border-top:1px solid #555;padding-top:5px;font-size:10px;color:#444">Authorized By</div>
  </div>
</div>

</div>`;
  }

  private rankSize(size: string): number {
    const idx = SIZE_ORDER.indexOf(size);
    if (idx !== -1) return idx;
    const n = parseInt(size, 10);
    return isNaN(n) ? 9999 : 1000 + n;
  }

  private mergeCarton(cartons: PackingCarton[], updated: PackingCarton): PackingCarton[] {
    const idx = cartons.findIndex((c) => c.cartonNo.toLowerCase() === updated.cartonNo.toLowerCase());
    if (idx === -1) return [...cartons, updated];
    const next = [...cartons];
    next[idx] = updated;
    return next;
  }

  private flashPackFeedback(type: 'success' | 'error', message: string) {
    this.packFeedback.set(type);
    this.scannerMessage.set(message);
    setTimeout(() => {
      this.packFeedback.set('idle');
      this.scannerMessage.set(
        this.activeCartonNo()
          ? `Carton ${this.activeCartonNo()} is active. Scan an item barcode next.`
          : 'Scan carton box no to begin packing.'
      );
    }, 1400);
  }

  private mapPackError(code: string): string {
    switch (code) {
      case 'carton_required': return 'Scan carton box no first.';
      case 'qty_invalid': return 'Enter a valid quantity.';
      case 'barcode_not_found': return 'Barcode not found in this Packing List.';
      case 'qty_exceeds_remaining': return 'Quantity exceeds remaining packing quantity.';
      case 'line_completed': return 'This item is already fully packed.';
      default: return 'Unable to complete packing scan. Please try again.';
    }
  }

  // Pivots this Packing List's own lines into the same product/size-matrix
  // layout as printReadyToPackPdf (one row per style/color/sleeve, one
  // column per size, Qty stacked over MRP per cell, Totals row, signatures)
  // — but as an HTML print PREVIEW page instead of a downloaded PDF, per the
  // Packing List tab's print requirement. requiredQty is the pivoted Qty
  // (what this specific Packing List is assigned to pack per size, frozen at
  // generation time — the direct analogue of "To Pack Now" on the Ready to
  // Pack view); Packed/Remaining appear alongside it in the header stats so
  // in-progress packing status isn't lost.
  private buildPackingListPrintHtml(
    packingList: PackingList,
    lines: PackingListLine[],
    mrpByBarcode: Map<string, number>,
    location: string
  ): string {
    interface ProductRow {
      styleNo: string;
      part: string;
      color: string;
      sleeveType: string;
      mrp: number;
      qtyBySize: Map<string, number>;
      mrpBySize: Map<string, number>;
      total: number;
    }
    const productMap = new Map<string, ProductRow>();
    const sizeSet = new Set<string>();

    for (const line of lines) {
      const qty = Math.max(0, Number(line.requiredQty) || 0);
      if (qty <= 0) continue;
      sizeSet.add(line.size);
      const mrp = mrpByBarcode.get(line.barcode ?? '') ?? 0;
      // MRP is part of the row key and printed in its own MRP column — same
      // as the DC print (createDCForPackingList/buildCustomerDCHtml): a design
      // whose MRP changes across sizes prints as separate rows. Sales Order
      // and Extra Order qty of the same item land in the same row.
      const key = `${line.styleNo}||${line.partName}||${line.color}||${line.sleeveType ?? ''}||${mrp}`;
      const existing = productMap.get(key);
      if (existing) {
        existing.qtyBySize.set(line.size, (existing.qtyBySize.get(line.size) ?? 0) + qty);
        if (mrp > 0) existing.mrpBySize.set(line.size, mrp);
        existing.total += qty;
      } else {
        productMap.set(key, {
          styleNo: line.styleNo,
          part: line.partName,
          color: line.color,
          sleeveType: line.sleeveType ?? '',
          mrp,
          qtyBySize: new Map([[line.size, qty]]),
          mrpBySize: mrp > 0 ? new Map([[line.size, mrp]]) : new Map(),
          total: qty,
        });
      }
    }

    const sizes = [...sizeSet].sort((a, b) => this.rankSize(a) - this.rankSize(b));
    // Design-wise ascending: Style No → Colour → Sleeve → MRP.
    const productRows = [...productMap.values()].sort((a, b) =>
      compareDesignOrder(a, b) || cmpText(a.part, b.part) || (a.mrp - b.mrp));
    const sizeTotals = sizes.map((size) => productRows.reduce((sum, row) => sum + (row.qtyBySize.get(size) ?? 0), 0));
    const grandTotal = productRows.reduce((sum, row) => sum + row.total, 0);

    const totalRequiredQty = lines.reduce((s, l) => s + (Number(l.requiredQty) || 0), 0);
    const totalPackedQty = lines.reduce((s, l) => s + (Number(l.packedQty) || 0), 0);
    const totalRemainingQty = lines.reduce((s, l) => s + (Number(l.remainingQty) || 0), 0);

    const summaryLine = [
      (packingList.salesNos ?? []).join(', '),
      location ? `${packingList.clientName} - ${location}` : packingList.clientName,
      `Required ${totalRequiredQty}`,
      `Packed ${totalPackedQty}`,
      `Remaining ${totalRemainingQty}`,
    ].filter(Boolean).join(' · ');

    const esc = (value: string) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const fixedColsPct = { no: 5, style: 22, color: 11, sleeve: 8, mrp: 8, total: 8 };
    const fixedTotalPct = fixedColsPct.no + fixedColsPct.style + fixedColsPct.color + fixedColsPct.sleeve + fixedColsPct.mrp + fixedColsPct.total;
    const sizeColPct = sizes.length ? (100 - fixedTotalPct) / sizes.length : 0;

    const colGroup = `
      <col style="width:${fixedColsPct.no}%">
      <col style="width:${fixedColsPct.style}%">
      <col style="width:${fixedColsPct.color}%">
      <col style="width:${fixedColsPct.sleeve}%">
      <col style="width:${fixedColsPct.mrp}%">
      ${sizes.map(() => `<col style="width:${sizeColPct}%">`).join('')}
      <col style="width:${fixedColsPct.total}%">`;

    const headerRow = `
      <tr>
        <th>#</th>
        <th style="text-align:left">Product No.</th>
        <th style="text-align:left">Color</th>
        <th>Sleeve</th>
        <th>MRP</th>
        ${sizes.map((s) => `<th>${esc(s)}</th>`).join('')}
        <th>Qty</th>
      </tr>`;

    const dataRows = productRows.map((row, i) => {
      const partSuffix = row.part && row.part !== 'General' ? ` (${esc(row.part)})` : '';
      const sizeCells = sizes.map((size) => {
        const qty = row.qtyBySize.get(size) ?? 0;
        if (qty <= 0) return `<td class="qty-cell"><span class="dash">-</span></td>`;
        return `<td class="qty-cell"><span class="qty">${qty}</span></td>`;
      }).join('');
      return `
        <tr style="background:${i % 2 === 0 ? '#f8fafc' : '#ffffff'}">
          <td style="text-align:center;color:#64748b">${i + 1}</td>
          <td style="font-weight:700">${esc(row.styleNo)}${partSuffix}</td>
          <td>${esc(row.color) || '-'}</td>
          <td style="text-align:center">${esc(row.sleeveType) || '-'}</td>
          <td style="text-align:center;font-weight:700">${row.mrp > 0 ? row.mrp.toFixed(2).replace(/\.00$/, '') : '-'}</td>
          ${sizeCells}
          <td class="row-total">${row.total}</td>
        </tr>`;
    }).join('');

    const totalsRow = `
      <tr class="totals-row">
        <td colspan="5" style="text-align:right;padding-right:10px">Totals</td>
        ${sizeTotals.map((t) => `<td style="text-align:center">${t}</td>`).join('')}
        <td class="row-total">${grandTotal}</td>
      </tr>`;

    return `
      <!DOCTYPE html><html>
      <head><meta charset="utf-8"><title>Packing List - ${esc(packingList.packingListNo)}</title>
      <style>
        @page { size: A4; margin: 12mm; }
        * { box-sizing: border-box; }
        body { font-family: Arial, Helvetica, sans-serif; color:#0f172a; margin:0; padding:20px; }
        h1 { font-size:16px; margin:0 0 4px; }
        .summary-line { font-size:11px; color:#475569; margin-bottom:14px; }
        .toolbar { display:flex; justify-content:flex-end; gap:8px; margin-bottom:14px; }
        .toolbar button { padding:8px 18px; border-radius:8px; font-size:13px; font-weight:700; cursor:pointer; border:1px solid transparent; }
        .toolbar .btn-print { background:#4f46e5; color:#fff; }
        .toolbar .btn-close { background:#fff; color:#334155; border-color:#cbd5e1; }
        table { width:100%; border-collapse:collapse; font-size:10.5px; table-layout:fixed; }
        thead { display: table-header-group; }
        tr { page-break-inside: avoid; }
        th { background:#0f172a; color:#fff; padding:7px 4px; font-size:9.5px; text-transform:uppercase; letter-spacing:.02em; border:1px solid #0f172a; }
        td { border:1px solid #d7deea; padding:5px 4px; vertical-align:middle; word-break:break-word; }
        .qty-cell { text-align:center; }
        .qty-cell .qty { font-weight:700; font-size:12px; display:block; }
        .qty-cell .mrp { font-size:8.5px; color:#64748b; display:block; margin-top:1px; }
        .qty-cell .dash { color:#cbd5e1; }
        .row-total { text-align:center; font-weight:700; color:#15803d; }
        .totals-row td { background:#f1f5f9; font-weight:700; }
        .signatures { display:flex; justify-content:space-between; gap:24px; margin-top:40px; }
        .signatures div { flex:1; border-top:1px solid #334155; padding-top:6px; text-align:center; color:#475569; font-size:11px; }
        @media print {
          .toolbar { display:none !important; }
          body { padding:0; }
        }
      </style></head>
      <body>
        <div class="toolbar">
          <button class="btn-close" onclick="window.close()">Close</button>
          <button class="btn-print" onclick="window.print()">Print</button>
        </div>
        <h1>Packing List - ${esc(packingList.packingListNo)}</h1>
        <div class="summary-line">${esc(summaryLine)}</div>
        <table>
          <colgroup>${colGroup}</colgroup>
          <thead>${headerRow}</thead>
          <tbody>${dataRows}${totalsRow}</tbody>
        </table>
        <div class="signatures">
          <div>Prepared By</div><div>Checked By</div><div>Packed By</div>
        </div>
      </body></html>`;
  }

  private buildAllLabelsHtml(packingList: PackingList, masterClientName = ''): string {
    const cartons = packingList.cartons ?? [];
    if (!cartons.length) {
      return '<p style="text-align:center;color:#94a3b8;padding:20px;font-size:12px">No boxes to print.</p>';
    }

    const partyProgress = packingList.partyProgress ?? [];
    const dateStr = new Date().toLocaleDateString('en-IN');

    const labelCards = cartons.map((carton, cartonIndex) => {
      const soIds = [...new Set(carton.entries.flatMap((e) => e.salesOrderIds))];
      const soNos = [...new Set(carton.entries.flatMap((e) => e.salesNos))];
      const party = partyProgress.find((p) => soIds.includes(p.salesOrderId));
      const customerName = masterClientName || party?.clientName || packingList.clientName;
      const salesNosStr = soNos.length ? soNos.join(', ') : (packingList.salesNos ?? []).join(', ');

      const itemRows = [...carton.entries].sort(compareDesignOrder).map((e) =>
        `<div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;border-bottom:1px solid #e2e8f0;font-size:10px">
          <span>${e.styleNo} / ${e.color} / ${e.size}${e.sleeveType ? ' / ' + e.sleeveType : ''}</span>
          <strong style="margin-left:8px;white-space:nowrap">&times; ${e.qty}</strong>
        </div>`
      ).join('');

      return `<div style="border:2px solid #0f172a;border-radius:8px;padding:12px;page-break-inside:avoid;background:#fff;break-inside:avoid">
        <div style="text-align:center;border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:10px">
          <div style="font-size:9px;color:#64748b;text-transform:uppercase;font-weight:700;letter-spacing:0.08em">Box Label</div>
          <div style="font-size:28px;font-weight:900;letter-spacing:2px;margin:2px 0;color:#0f172a">${carton.cartonNo}</div>
          <div style="font-size:10px;color:#64748b">${packingList.packingListNo}</div>
        </div>
        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;padding:8px;margin-bottom:8px">
          <div style="font-size:9px;color:#1d4ed8;font-weight:700;text-transform:uppercase;letter-spacing:0.05em">Customer</div>
          <div style="font-size:14px;font-weight:900;color:#1e3a8a;margin-top:1px">${customerName}</div>
          <div style="font-size:10px;color:#3b82f6;font-weight:600;margin-top:1px">${salesNosStr}</div>
        </div>
        <div style="background:#f8fafc;border-radius:6px;padding:8px;margin-bottom:10px">
          ${itemRows || '<div style="font-size:10px;color:#94a3b8;text-align:center;padding:4px">No items</div>'}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:flex-end">
          <div>
            <div style="font-size:9px;color:#64748b;text-transform:uppercase;font-weight:700">Total Pieces</div>
            <div style="font-size:28px;font-weight:900;color:#0f766e;line-height:1">${cartonLabelQty(packingList, cartonIndex)}</div>
          </div>
          <div style="text-align:right">
            <div style="font-size:9px;color:#64748b">Date</div>
            <div style="font-size:11px;font-weight:700">${dateStr}</div>
          </div>
        </div>
      </div>`;
    }).join('');

    return `<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:14px">${labelCards}</div>`;
  }

  private buildCartonLabelHtml(packingList: PackingList, carton: PackingCarton): string {
    const partyProgress = packingList.partyProgress ?? [];
    const soIds = [...new Set(carton.entries.flatMap((e) => e.salesOrderIds))];
    const soNos = [...new Set(carton.entries.flatMap((e) => e.salesNos))];
    const party = partyProgress.find((p) => soIds.includes(p.salesOrderId));
    const customerName = party?.clientName || packingList.clientName;
    const salesNosStr = soNos.length ? soNos.join(', ') : (packingList.salesNos ?? []).join(', ');

    const itemRows = [...carton.entries].sort(compareDesignOrder).map((e) =>
      `<div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid #e2e8f0;font-size:12px">
        <span>${e.styleNo} / ${e.color} / ${e.size}${e.sleeveType ? ' / ' + e.sleeveType : ''}</span>
        <strong>&times; ${e.qty}</strong>
      </div>`
    ).join('');

    return `<!DOCTYPE html><html>
      <head><meta charset="utf-8"><title>Box Label - ${carton.cartonNo}</title>
      <style>body{font-family:Arial,sans-serif;font-size:12px;margin:16px;color:#0f172a}</style></head>
      <body>
        <div style="border:2px solid #0f172a;border-radius:10px;padding:16px;max-width:400px;margin:auto">
          <div style="text-align:center;border-bottom:2px solid #0f172a;padding-bottom:10px;margin-bottom:12px">
            <div style="font-size:10px;color:#64748b;text-transform:uppercase;font-weight:700;letter-spacing:0.08em">Box Label</div>
            <div style="font-size:32px;font-weight:900;letter-spacing:2px;margin:4px 0">${carton.cartonNo}</div>
            <div style="font-size:11px;color:#64748b">${packingList.packingListNo}</div>
          </div>
          <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:10px;margin-bottom:10px">
            <div style="font-size:10px;color:#1d4ed8;font-weight:700;text-transform:uppercase;letter-spacing:0.05em">Customer</div>
            <div style="font-size:15px;font-weight:900;color:#1e3a8a;margin-top:2px">${customerName}</div>
            <div style="font-size:11px;color:#3b82f6;font-weight:600;margin-top:2px">${salesNosStr}</div>
          </div>
          <div style="background:#f8fafc;border-radius:8px;padding:10px;margin-bottom:12px">
            ${itemRows || '<div style="font-size:11px;color:#94a3b8;text-align:center">No items</div>'}
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center">
            <div>
              <div style="font-size:11px;color:#64748b">Total Pieces</div>
              <div style="font-size:30px;font-weight:900;color:#0f766e">${carton.totalQty}</div>
            </div>
            <div style="text-align:right">
              <div style="font-size:11px;color:#64748b">Date</div>
              <div style="font-size:12px;font-weight:700">${new Date().toLocaleDateString('en-IN')}</div>
            </div>
          </div>
        </div>
      </body></html>`;
  }

  // Mirrors buildBoxLabelZpl's layout: no company/header block, no Invoice
  // No. (the QR encodes the DC number instead), and every value (name, sales
  // order no., DC no., box no., destination, transport, qty) uses the same
  // "value" style — matching that function's single '3' font tier applied
  // uniformly instead of a per-field size hierarchy.
  private buildEnhancedBoxLabelHtml(packingList: PackingList, cartonIndex: number, totalBoxes: number, dc: DeliveryChallan | null): string {
    const carton = packingList.cartons[cartonIndex];
    if (!carton) return '';
    const partyProgress = packingList.partyProgress ?? [];
    const soIds = [...new Set(carton.entries.flatMap((e) => e.salesOrderIds))];
    const party = partyProgress.find((p) => soIds.includes(p.salesOrderId));
    // DC name is synced from the Client Master — see DeliveryChallanService.syncClientFromMaster.
    const customerName = dc?.clientName || party?.clientName || packingList.clientName;
    const addrParts: string[] = [];
    if (dc?.billingAddress) addrParts.push(dc.billingAddress);
    if (dc?.place || dc?.state) addrParts.push([dc.place, dc.state].filter(Boolean).join(', ') + (dc?.zipCode ? ' - ' + dc.zipCode : ''));
    if (dc?.clientPhone) addrParts.push('Ph: ' + dc.clientPhone);
    const addrHtml = addrParts.map((p) => '<div style="font-size:14px;line-height:1.3;color:#333;margin-top:2px">' + p + '</div>').join('');
    const qrData = 'DC:' + (dc?.dcNo || 'N/A') + '|BOX:' + (cartonIndex + 1) + 'of' + totalBoxes + '|CODE:' + (dc?.clientId || packingList.clientId).substring(0, 8).toUpperCase();
    const value = 'font-size:16px;font-weight:900;color:#0f172a;line-height:1.15;margin-top:1px';
    const nameValue = 'font-size:24px;font-weight:900;color:#0f172a;line-height:1.15;margin-top:2px';
    const caption = 'font-size:7px;color:#666;font-weight:700;text-transform:uppercase';
    // Ship To gets ~57% of the label's height (flex-basis), matching
    // buildBoxLabelZpl's 0–60mm-of-105mm row budget — the other two rows
    // split the remaining ~43% between them (22%/22%), down from a roughly
    // even 3-way split, at the user's request to make Ship To dominant.
    return '<div class="label-page">'
      + '<div style="flex:0 0 57%;padding:8px;border-bottom:1px solid #ccc;overflow:hidden">'
      + '<div style="' + caption + ';color:#4f46e5">Ship To</div>'
      + '<div style="' + nameValue + '">' + customerName + '</div>'
      + (addrHtml || '<div style="font-size:14px;color:#888">—</div>') + '</div>'
      + '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;border-bottom:1px solid #ccc;flex:0 0 21%">'
      + '<div style="padding:5px 6px;border-right:1px solid #ccc"><div style="' + caption + '">Sales Order No.</div><div style="' + value + '">' + ((packingList.salesNos ?? []).join(', ') || '—') + '</div></div>'
      + '<div style="padding:5px 6px;border-right:1px solid #ccc"><div style="' + caption + '">DC No.</div><div style="' + value + '">' + (dc?.dcNo || '—') + '</div></div>'
      + '<div style="padding:5px 6px"><div style="' + caption + '">Box No.</div><div style="' + value + '">' + carton.cartonNo + '</div>'
      + '<div style="font-size:7px;color:#666;margin-top:2px">Box ' + (cartonIndex + 1) + ' of ' + totalBoxes + '</div></div></div>'
      + '<div style="display:grid;grid-template-columns:1fr 1fr 1fr;flex:1;min-height:0">'
      + '<div style="padding:5px 6px;border-right:1px solid #ccc"><div style="' + caption + '">Destination</div><div style="' + value + '">' + (dc?.place || '—') + '</div></div>'
      + '<div style="padding:5px 6px;border-right:1px solid #ccc"><div style="' + caption + '">Transport</div><div style="' + value + '">' + (dc?.transport || packingList.transport || '—') + '</div></div>'
      + '<div style="padding:5px 6px;background:#f0fdf4"><div style="' + caption + ';color:#047857">Total Qty</div><div style="' + value + ';color:#047857">' + cartonLabelQty(packingList, cartonIndex) + ' PCS</div></div></div>'
      + '<div style="display:flex;align-items:center;gap:8px;padding:5px 8px;border-top:1px solid #ccc">'
      + '<div style="border:1.5px solid #0f172a;padding:4px;font-size:6px;font-family:monospace;word-break:break-all;text-align:center;width:76px;line-height:1.4">' + qrData + '</div>'
      + '<div style="font-size:7px;color:#666">Scan for details</div></div></div>';
  }

  private buildInvoiceHtml(invoice: Invoice, logoDataUri = ''): string {
    const B = 'border:1px solid #ccc;';
    const th = (txt: string, extra = '') => '<th style="padding:5px 7px;' + B + 'background:#e8e8e8;font-size:13px;font-weight:700;text-align:center;' + extra + '">' + txt + '</th>';
    const td = (txt: string | number, extra = '') => '<td style="padding:5px 7px;' + B + 'font-size:13px;text-align:center;' + extra + '">' + txt + '</td>';
    // Invoice print shows only the running number of each DC (DCC2627-1314 → 1314).
    const shortDcNos = (raw: string | undefined): string =>
      (raw || '').split(',').map(s => s.trim()).filter(Boolean)
        .map(s => s.slice(s.lastIndexOf('-') + 1)).join(', ');
    const fmtDate = (raw: any): string => {
      if (!raw) return '-';
      try { const d = raw?.toDate ? raw.toDate() : new (Function.prototype.bind.call(Date, null, raw))(); return d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' }); } catch { return '-'; }
    };
    const logoHtml = logoDataUri
      ? '<img src="' + logoDataUri + '" style="width:90px;height:auto;border-radius:6px;flex-shrink:0;margin-right:14px;object-fit:contain" alt="TMG Logo">'
      : '<div style="width:80px;height:60px;border:1px solid #ccc;border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:900;color:#1e3a8a;text-align:center;flex-shrink:0;margin-right:14px">TMG<br>CLOTHINGS</div>';
    const addrLines = [invoice.clientAddress, [invoice.clientPlace, invoice.clientState].filter(Boolean).join(', ') + (invoice.clientZipCode ? ' - ' + invoice.clientZipCode : ''), invoice.clientPhone ? 'Mobile: ' + invoice.clientPhone : ''].filter(Boolean);
    const clientAddrHtml = addrLines.map((l) => '<div style="font-size:15px;margin-top:2px">' + l + '</div>').join('');
    const shipToAddrLines = [invoice.clientShipToAddress || invoice.clientAddress, [invoice.clientShipToPlace || invoice.clientPlace, invoice.clientShipToState || invoice.clientState].filter(Boolean).join(', ') + ((invoice.clientShipToZipCode || invoice.clientZipCode) ? ' - ' + (invoice.clientShipToZipCode || invoice.clientZipCode) : '')].filter(Boolean);
    const shipToAddrHtml = shipToAddrLines.map((l) => '<div style="font-size:15px;margin-top:2px">' + l + '</div>').join('');
    // IRN / Ack No / Eway Bill No — only once the e-Invoice is actually generated (same rule as the main invoice print).
    const irnBlock = invoice.eInvoiceStatus === 'generated' && invoice.irn
      ? '<div style="border:1px solid #ccc;padding:6px 10px;margin-bottom:10px;font-size:13px">'
        + '<div>IRN : <span style="font-family:monospace;font-size:11px;word-break:break-all">' + invoice.irn + '</span></div>'
        + '<div style="display:flex;gap:20px;margin-top:2px;flex-wrap:wrap">'
        + '<div style="font-size:15px">Ack No. : ' + (invoice.ackNo || '-') + '</div>'
        + (invoice.ewbNo ? '<div style="font-size:15px">Eway Bill No. : ' + invoice.ewbNo + '</div>' : '')
        + '</div></div>'
      : '';
    const shipmentDateRaw = invoice.shipmentDate || invoice.lrDate;
    const itemRows = [...invoice.items].sort(compareInvoiceItemsForPrint).map((item, i) => '<tr style="background:' + (i % 2 === 0 ? '#fff' : '#f9f9f9') + '">'
      + td(i + 1) + td(item.description, 'text-align:left;font-weight:600')
      + td(item.styleNo || '-') + td(item.sleeveType || '-') + td(item.hsnSac)
      + td(item.mrp.toFixed(2)) + td(item.uom)
      + td(item.quantity) + td(item.price.toFixed(2), 'font-weight:700;text-align:right') + td(item.amount.toFixed(2), 'font-weight:700;text-align:right') + '</tr>').join('');
    const totalQty = invoice.items.reduce((sum, item) => sum + item.quantity, 0);
    const taxSummaryRows = invoice.taxSummary.map((t) => '<tr>'
      + td(t.hsnSac) + td(t.taxableValue.toFixed(2), 'font-weight:700') + td(t.cgstRate) + td(t.cgstAmount.toFixed(2), 'font-weight:700')
      + td(t.sgstRate) + td(t.sgstAmount.toFixed(2), 'font-weight:700') + td(t.igstRate || '-') + td(t.igstAmount ? t.igstAmount.toFixed(2) : '-') + '</tr>').join('');
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Invoice - ' + invoice.invoiceNo + '</title>'
      + '<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:Arial,sans-serif;font-size:14px;color:#000}table{width:100%;border-collapse:collapse}@media print{@page{size:A4;margin:10mm}}</style>'
      + '</head><body><div style="padding:10px 14px">'
      + '<div style="display:flex;align-items:center;border-bottom:2px solid #000;padding-bottom:10px;margin-bottom:8px">'
      + logoHtml
      + '<div style="flex:1;text-align:center"><div style="font-size:24px;font-weight:900">TMG Clothings</div>'
      + '<div style="font-size:13px;color:#333;margin-top:2px">Door No.334/2, Serayampalaym, Vellanaipatti Post, Coimbatore - 641048</div>'
      + '<div style="font-size:13px;color:#333">Phone: 9842211787 | Email: order@tmggarments.in | GSTIN: 33AAYFT2559B1ZY</div></div>'
      + '<div style="text-align:right;font-size:12px;color:#666;min-width:110px">Triplicate-For Assessee</div></div>'
      + '<div style="font-size:17px;font-weight:700;text-align:center;letter-spacing:2px;text-decoration:underline;margin-bottom:10px">TAX INVOICE</div>'
      + '<div style="display:flex;border:1px solid #aaa;margin-bottom:10px">'
      + '<div style="flex:1;padding:7px 10px;border-right:1px solid #aaa">'
      + '<div style="font-size:14px;font-weight:700;margin-bottom:4px">M/S : ' + invoice.clientName + '</div>'
      + clientAddrHtml + (invoice.clientGstin ? '<div style="font-size:13px;margin-top:4px;font-weight:600">GSTIN: ' + invoice.clientGstin + '</div>' : '') + '</div>'
      + '<div style="flex:1;padding:7px 10px;border-right:1px solid #aaa">'
      + '<div style="font-size:13px;font-weight:700;margin-bottom:3px">Ship To : ' + invoice.clientName + '</div>'
      + shipToAddrHtml + '</div>'
      + '<div style="min-width:210px;padding:5px 10px"><table style="border-collapse:collapse;width:100%">'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Invoice No.</td><td style="padding:3px 4px;font-size:13px;font-weight:700">: ' + invoice.invoiceNo + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Invoice Date</td><td style="padding:3px 4px;font-size:13px">: ' + fmtDate(invoice.invoiceDate) + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">DC No.</td><td style="padding:3px 4px;font-size:13px;font-weight:700">: ' + (shortDcNos(invoice.dcNo) || '—') + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Order No.</td><td style="padding:3px 4px;font-size:13px;font-weight:600">: ' + (invoice.orderNo || invoice.salesNos.join(', ') || '—') + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Destination</td><td style="padding:3px 4px;font-size:13px">: ' + (invoice.destination || '—') + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Transport</td><td style="padding:3px 4px;font-size:13px">: ' + (invoice.transport || '—') + '</td></tr>'
      + (invoice.transportGstNo ? '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Transport GSTIN</td><td style="padding:3px 4px;font-size:13px">: ' + invoice.transportGstNo + '</td></tr>' : '')
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Vehicle No.</td><td style="padding:3px 4px;font-size:13px">: ' + (invoice.vehicleNo || '—') + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">LR No.</td><td style="padding:3px 4px;font-size:13px;font-weight:700">: ' + (invoice.lrNo || '—') + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Shipment Date</td><td style="padding:3px 4px;font-size:13px">: ' + (shipmentDateRaw ? fmtDate(shipmentDateRaw) : '—') + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Total Pkgs</td><td style="padding:3px 4px;font-size:13px;font-weight:700">: ' + invoice.totalPkgs + '</td></tr>'
      + '<tr><td style="padding:3px 4px;font-size:13px;color:#555">Agent</td><td style="padding:3px 4px;font-size:13px">: ' + (invoice.agentName || '—') + '</td></tr>'
      + '</table></div></div>'
      + '<table style="margin-bottom:10px"><thead><tr>'
      + th('S.No') + th('Description', 'text-align:left') + th('Design No') + th('Sleeve Type') + th('HSN/SAC') + th('MRP') + th('UOM') + th('Quantity') + th('Price') + th('Amount')
      + '</tr></thead><tbody>' + itemRows
      + '<tr><td colspan="7" style="padding:5px 7px;' + B + 'font-weight:700;font-size:13px;text-align:right;background:#f0f0f0">Gross</td>'
      + '<td style="padding:5px 7px;' + B + 'font-weight:900;font-size:14px;text-align:center;background:#f0f0f0">' + totalQty + '</td>'
      + '<td style="padding:5px 7px;' + B + 'background:#f0f0f0"></td>'
      + '<td style="padding:5px 7px;' + B + 'font-weight:900;font-size:14px;text-align:center;background:#f0f0f0">' + invoice.grossAmount.toFixed(2) + '</td></tr>'
      + '</tbody></table>'
      + '<div style="display:flex;justify-content:flex-end;margin-bottom:10px">'
      + '<table style="width:300px;border-collapse:collapse">'
      + '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd">Discount (' + invoice.discountPct + '%)</td><td style="padding:4px 10px;font-size:13px;font-weight:700;text-align:right;border:1px solid #ddd">' + invoice.discountAmount.toFixed(2) + '</td></tr>'
      + ((invoice.freightAmount || 0) > 0 ? '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd">Freight</td><td style="padding:4px 10px;font-size:13px;font-weight:700;text-align:right;border:1px solid #ddd">' + (invoice.freightAmount || 0).toFixed(2) + '</td></tr>' : '')
      + '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd">Taxable Value</td><td style="padding:4px 10px;font-size:13px;font-weight:700;text-align:right;border:1px solid #ddd">' + invoice.taxableValue.toFixed(2) + '</td></tr>'
      + (invoice.cgstAmount > 0 ? '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd">CGST (' + invoice.cgstRate + '%)</td><td style="padding:4px 10px;font-size:13px;text-align:right;border:1px solid #ddd">' + invoice.cgstAmount.toFixed(2) + '</td></tr>' : '')
      + (invoice.sgstAmount > 0 ? '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd">SGST (' + invoice.sgstRate + '%)</td><td style="padding:4px 10px;font-size:13px;text-align:right;border:1px solid #ddd">' + invoice.sgstAmount.toFixed(2) + '</td></tr>' : '')
      + (invoice.igstAmount > 0 ? '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd">IGST (' + invoice.igstRate + '%)</td><td style="padding:4px 10px;font-size:13px;text-align:right;border:1px solid #ddd">' + invoice.igstAmount.toFixed(2) + '</td></tr>' : '')
      + '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd;font-weight:700">Total Tax Amount</td><td style="padding:4px 10px;font-size:13px;font-weight:700;text-align:right;border:1px solid #ddd">' + invoice.totalTaxAmount.toFixed(2) + '</td></tr>'
      + '<tr><td style="padding:4px 10px;font-size:13px;border:1px solid #ddd">Round Off</td><td style="padding:4px 10px;font-size:13px;text-align:right;border:1px solid #ddd">' + invoice.roundOff.toFixed(2) + '</td></tr>'
      + '<tr style="background:#0f172a;color:#fff"><td style="padding:6px 10px;font-size:15px;font-weight:900;border:1px solid #0f172a">TOTAL</td>'
      + '<td style="padding:6px 10px;font-size:16px;font-weight:900;text-align:right;border:1px solid #0f172a">&#x20B9; ' + invoice.totalAmount.toLocaleString('en-IN') + '</td></tr>'
      + '</table></div>'
      + irnBlock
      + '<div style="border:1px solid #ccc;padding:6px 10px;margin-bottom:10px;font-size:13px"><strong>Rupees :</strong> ' + invoice.amountInWords + '</div>'
      + '<table style="margin-bottom:10px"><thead><tr>'
      + th('HSN/SAC') + th('Taxable Value') + th('CGST %') + th('CGST Amt') + th('SGST %') + th('SGST Amt') + th('IGST %') + th('IGST Amt')
      + '</tr></thead><tbody>' + taxSummaryRows
      + '<tr style="background:#f0f0f0">' + td('Total', 'font-weight:700') + td(invoice.taxableValue.toFixed(2), 'font-weight:700') + td('') + td(invoice.cgstAmount.toFixed(2), 'font-weight:700') + td('') + td(invoice.sgstAmount.toFixed(2), 'font-weight:700') + td('') + td(invoice.igstAmount ? invoice.igstAmount.toFixed(2) : '-') + '</tr>'
      + '</tbody></table>'
      + '<div style="font-size:12px;border:1px solid #ccc;padding:5px 10px;margin-bottom:10px">Amount of Tax (in words) : ' + this.amountToWords(invoice.totalTaxAmount) + '</div>'
      + '<div style="border:1px solid #ccc;padding:6px 10px;margin-bottom:10px;font-size:13px"><div style="font-weight:700;margin-bottom:4px">Company\'s Bank Details :</div>'
      + '<div>Name of the Account : TMG Clothings</div><div>A/C No : 44358238258</div>'
      + '<div>IFSC Code : SBIN0061170</div><div>Bank Name : STATE BANK OF INDIA / Branch : Siruthozhil Branch, Kovilpatti</div></div>'
      + '<div style="font-size:13px;margin-bottom:14px">Remarks :</div>'
      + '<div style="display:flex;justify-content:space-between;margin-top:34px">'
      + '<div style="text-align:center"><div style="border-top:1px solid #555;padding-top:5px;font-size:13px;color:#444;width:130px">Checked By</div></div>'
      + '<div style="text-align:center"><div style="font-size:14px;font-weight:700;color:#0f172a;margin-bottom:2px">For TMG Clothings</div>'
      + '<div style="border-top:1px solid #555;padding-top:5px;font-size:13px;color:#444;width:160px;margin-top:34px">Authorised Signatory</div></div>'
      + '</div></div></body></html>';
  }

  private amountToWords(amount: number): string {
    const parts = amount.toFixed(2).split('.');
    const rupees = parseInt(parts[0], 10);
    const paisa = parseInt(parts[1], 10);
    const rupeeWords = this.numberToWords(rupees);
    if (paisa > 0) return rupeeWords + ' AND ' + this.numberToWords(paisa) + ' PAISE ONLY';
    return rupeeWords + ' RUPEES ONLY';
  }

  private numberToWords(n: number): string {
    if (n === 0) return 'ZERO';
    const ones = ['', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE',
      'TEN', 'ELEVEN', 'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN', 'SEVENTEEN', 'EIGHTEEN', 'NINETEEN'];
    const tens = ['', '', 'TWENTY', 'THIRTY', 'FORTY', 'FIFTY', 'SIXTY', 'SEVENTY', 'EIGHTY', 'NINETY'];
    const twoD = (num: number): string => num < 20 ? ones[num] : (tens[Math.floor(num / 10)] + (num % 10 ? ' ' + ones[num % 10] : '')).trim();
    const threeD = (num: number): string => num >= 100 ? ones[Math.floor(num / 100)] + ' HUNDRED' + (num % 100 ? ' ' + twoD(num % 100) : '') : twoD(num);
    const parts: string[] = [];
    if (n >= 10000000) { parts.push(threeD(Math.floor(n / 10000000)) + ' CRORE'); n %= 10000000; }
    if (n >= 100000) { parts.push(twoD(Math.floor(n / 100000)) + ' LAKH'); n %= 100000; }
    if (n >= 1000) { parts.push(twoD(Math.floor(n / 1000)) + ' THOUSAND'); n %= 1000; }
    if (n > 0) parts.push(threeD(n));
    return parts.join(' ');
  }
}
