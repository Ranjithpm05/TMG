import { mapWithConcurrency, normKey, type SkuFulfillment } from './report-calc.service';
import type { PickListService } from '../../services/pick-list.service';
import type { PickList } from '../../models/pick-list.model';

/** Keys an item by style/color/size, then sleeve — sleeve is matched separately because either side may have left it blank. */
export const baseKey = (styleNo: unknown, color: unknown, size: unknown) => `${normKey(styleNo)}||${normKey(color)}||${normKey(size)}`;

/**
 * Exact (base, sleeve) match first; otherwise a blank sleeve on one side
 * joins the single sleeve variant on the other — the same rule
 * ReportCalcService.skuFulfillments() uses for order-vs-DC lines.
 */
export class SleeveIndex {
  private readonly sleevesByBase = new Map<string, Set<string>>();

  add(base: string, sleeve: string): void {
    const set = this.sleevesByBase.get(base);
    if (set) set.add(sleeve); else this.sleevesByBase.set(base, new Set([sleeve]));
  }

  resolve(base: string, sleeve: string): string | null {
    const sleeves = this.sleevesByBase.get(base);
    if (!sleeves) return null;
    if (sleeves.has(sleeve)) return sleeve;
    if (sleeves.size !== 1) return null;
    const [only] = sleeves;
    return !sleeve || !only ? only : null;
  }
}

/**
 * Picked qty per (order, SKU) across every Pick List of the given orders,
 * keyed `soId||STYLE||COLOR||SIZE||SLEEVE`.
 * Uses each Pick List's pickedByLineKey aggregate when it agrees with the
 * live totals; scans update totalPickedQty/totalAdditionalPickedQty but
 * not pickedByLineKey (only recalculated on edits / Packing List
 * generation), so a mismatch means the aggregate is stale and that one
 * list's lines are read instead (per-device cached by updatedAt).
 */
export async function loadPickedQty(pickListService: PickListService, orderIds: string[]): Promise<Map<string, number>> {
  const t0 = performance.now();
  const inScope = new Set(orderIds);
  const pickLists = await pickListService.getPickListsByOrderIdsOnce(orderIds);
  const picked = new Map<string, number>();
  const add = (salesOrderId: string, styleNo: unknown, color: unknown, size: unknown, sleeveType: unknown, qty: number) => {
    if (qty <= 0 || !inScope.has(salesOrderId)) return;
    const key = `${salesOrderId}||${baseKey(styleNo, color, size)}||${normKey(sleeveType)}`;
    picked.set(key, (picked.get(key) ?? 0) + qty);
  };

  const stale: PickList[] = [];
  for (const pl of pickLists) {
    const liveTotal = (Number(pl.totalPickedQty) || 0) + (Number(pl.totalAdditionalPickedQty) || 0);
    const entries = Object.entries(pl.pickedByLineKey ?? {});
    const aggregateTotal = entries.reduce((sum, [, qty]) => sum + (Number(qty) || 0), 0);
    if (liveTotal <= 0 && aggregateTotal <= 0) continue;
    if (aggregateTotal !== liveTotal) {
      stale.push(pl);
      continue;
    }
    for (const [key, qty] of entries) {
      const [salesOrderId, styleNo, color, size, sleeveType = ''] = key.split('||');
      add(salesOrderId, styleNo, color, size, sleeveType, Number(qty) || 0);
    }
  }

  const staleLines = await mapWithConcurrency(stale, 10, (pl) => pickListService.getPickListLinesForReport(pl));
  for (const lines of staleLines) {
    for (const line of lines) add(line.salesOrderId, line.styleNo, line.color, line.size, line.sleeveType, Number(line.pickedQty) || 0);
  }
  console.debug(`[Reports] picked qty: ${pickLists.length} pick lists (${stale.length} read line-level) for ${orderIds.length} orders in ${Math.round(performance.now() - t0)}ms`);
  return picked;
}

/** Re-keys loadPickedQty() onto SkuFulfillment.joinKey. Qty picked for something not (or no longer) on the order is dropped. */
export function matchPickedToFulfillments(fulfillments: SkuFulfillment[], picked: Map<string, number>): Map<string, number> {
  const sleeves = new SleeveIndex();
  for (const f of fulfillments) {
    const sep = f.joinKey.lastIndexOf('||');
    sleeves.add(f.joinKey.slice(0, sep), f.joinKey.slice(sep + 2));
  }
  const pickedByJoinKey = new Map<string, number>();
  for (const [key, qty] of picked) {
    const sep = key.lastIndexOf('||');
    const base = key.slice(0, sep);
    const sleeve = sleeves.resolve(base, key.slice(sep + 2));
    if (sleeve === null) continue;
    const joinKey = `${base}||${sleeve}`;
    pickedByJoinKey.set(joinKey, (pickedByJoinKey.get(joinKey) ?? 0) + qty);
  }
  return pickedByJoinKey;
}
