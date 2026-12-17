// Pure rules for the Sales Order Item-wise Status report — no Angular imports,
// so `npm run test:order-item-status` can run this file directly.
import type { SkuFulfillment } from '../report-calc.service';

export const ITEM_STATUSES = [
  'Pending', 'Partially Picked', 'Picked', 'Partially Dispatched', 'Dispatched', 'Extra Item',
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** 'item' = one row per order + style + colour + sleeve; 'size' = one row per size. */
export type RowLevel = 'item' | 'size';

/** The order-level fields a row shows next to its quantities. */
export interface OrderInfo {
  poNumber: string;
  orderDate: Date | null;
  deliveryDate: string;
}

export interface ItemStatusRow extends OrderInfo {
  key: string;
  salesOrderId: string;
  salesNo: string;
  clientName: string;
  agentName: string;
  styleNo: string;
  group: string;
  color: string;
  sleeveType: string;
  /** The size itself, or "M-10, L-20" (ordered qty per size) at item level. */
  sizeText: string;
  orderQty: number;
  /** Picked so far, less anything returned to stock by closing a DC balance. */
  pickedQty: number;
  /** Picked and still waiting to go out on a DC — decides Picked vs Pending. */
  readyQty: number;
  dispatchedQty: number;
  extraQty: number;
  pendingQty: number;
  lastDcNo: string;
  lastDcDate: Date | null;
  status: ItemStatus;
}

export type ItemStatusTotals = Pick<ItemStatusRow, 'orderQty' | 'pickedQty' | 'dispatchedQty' | 'extraQty' | 'pendingQty'>;

const SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', 'XXXL', '3XL', '4XL', '5XL', '6XL', 'FREE SIZE'];

export function compareSizes(a: string, b: string): number {
  const ai = SIZE_ORDER.indexOf(String(a).trim().toUpperCase());
  const bi = SIZE_ORDER.indexOf(String(b).trim().toUpperCase());
  if (ai !== -1 && bi !== -1) return ai - bi;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

export function deriveItemStatus(q: Pick<ItemStatusRow, 'orderQty' | 'readyQty' | 'dispatchedQty' | 'pendingQty'>): ItemStatus {
  if (q.orderQty <= 0) return 'Extra Item';
  if (q.pendingQty <= 0) return 'Dispatched';
  if (q.dispatchedQty > 0) return 'Partially Dispatched';
  if (q.readyQty >= q.pendingQty) return 'Picked';
  return q.readyQty > 0 ? 'Partially Picked' : 'Pending';
}

export function buildItemStatusRows(
  fulfillments: SkuFulfillment[],
  pickedByJoinKey: Map<string, number>,
  orderInfo: (salesOrderId: string) => OrderInfo | undefined,
  level: RowLevel
): ItemStatusRow[] {
  const groups = new Map<string, SkuFulfillment[]>();
  for (const f of fulfillments) {
    // joinKey = order||style||colour||size||sleeve, already normalised.
    const [order, style, color, , sleeve] = f.joinKey.split('||');
    const key = level === 'size' ? f.joinKey : `${order}||${style}||${color}||${sleeve}`;
    const list = groups.get(key);
    if (list) list.push(f); else groups.set(key, [f]);
  }

  const rows: ItemStatusRow[] = [];
  for (const [key, skus] of groups) {
    skus.sort((a, b) => compareSizes(a.size, b.size));
    const first = skus.find((f) => f.orderQty > 0) ?? skus[0];
    const info = orderInfo(first.salesOrderId);
    const row: ItemStatusRow = {
      key, salesOrderId: first.salesOrderId, salesNo: first.salesNo ?? '',
      poNumber: info?.poNumber ?? '', orderDate: info?.orderDate ?? null, deliveryDate: info?.deliveryDate ?? '',
      clientName: first.clientName, agentName: first.agentName,
      styleNo: first.styleNo, group: first.group, color: first.color, sleeveType: first.sleeveType,
      sizeText: level === 'size' ? String(first.size) : skus.map((f) => `${f.size}-${f.orderQty}`).join(', '),
      orderQty: 0, pickedQty: 0, readyQty: 0, dispatchedQty: 0, extraQty: 0, pendingQty: 0,
      lastDcNo: '', lastDcDate: null, status: 'Pending',
    };
    for (const f of skus) {
      const picked = Math.max(0, (pickedByJoinKey.get(f.joinKey) ?? 0) - f.closedQty);
      row.orderQty += f.orderQty;
      row.pickedQty += picked;
      // Capped per size: surplus of one size can't fill another's shortage.
      row.readyQty += Math.min(f.pendingQty, Math.max(0, picked - f.dispatchedQty));
      row.dispatchedQty += f.dispatchedQty;
      row.extraQty += f.extraQty;
      row.pendingQty += f.pendingQty;
      if (f.lastDcNo && (!row.lastDcNo || (f.lastDcDate && (!row.lastDcDate || f.lastDcDate > row.lastDcDate)))) {
        row.lastDcNo = f.lastDcNo;
        row.lastDcDate = f.lastDcDate;
      }
    }
    row.status = deriveItemStatus(row);
    rows.push(row);
  }

  return rows.sort((a, b) =>
    a.salesNo.localeCompare(b.salesNo, undefined, { numeric: true }) ||
    a.salesOrderId.localeCompare(b.salesOrderId) ||
    a.styleNo.localeCompare(b.styleNo, undefined, { numeric: true }) ||
    a.color.localeCompare(b.color) ||
    a.sleeveType.localeCompare(b.sleeveType) ||
    compareSizes(a.sizeText, b.sizeText)
  );
}

/** Sales Order No or PO No contains the text. */
export function matchesOrderSearch(row: Pick<ItemStatusRow, 'salesNo' | 'poNumber'>, search: string): boolean {
  const text = search.trim().toLowerCase();
  return !text || row.salesNo.toLowerCase().includes(text) || row.poNumber.toLowerCase().includes(text);
}

export function sumItemStatusRows(rows: ItemStatusRow[]): ItemStatusTotals {
  const totals: ItemStatusTotals = { orderQty: 0, pickedQty: 0, dispatchedQty: 0, extraQty: 0, pendingQty: 0 };
  for (const row of rows) {
    totals.orderQty += row.orderQty;
    totals.pickedQty += row.pickedQty;
    totals.dispatchedQty += row.dispatchedQty;
    totals.extraQty += row.extraQty;
    totals.pendingQty += row.pendingQty;
  }
  return totals;
}
