import { Injectable, inject } from '@angular/core';
import {
  Firestore, collection, doc,
  updateDoc, query, orderBy, where, serverTimestamp, writeBatch, WriteBatch, increment, limit, sum
} from '@angular/fire/firestore';
import { getAggregateFromServer, getCountFromServer, getDocs } from './firestore-reads';
import { Observable } from 'rxjs';
import type { InventoryItem } from '../models/inventory.model';
import { GRN_DAMAGE_LOCATION, grnDamageQty, grnFreshQty, grnTotalQty, type GoodsInwardItem } from '../models/goods-inward.model';
import { fetchAllDocs } from './firestore-pagination.util';
import { SyncedCollectionCache } from './synced-collection-cache.util';
import { withTimeout } from './sync.engine';

export type InventoryBatchOp = (batch: WriteBatch) => void;

/** Dashboard stock figures computed server-side — no inventory download needed. */
export interface InventorySummary {
  totalUnits: number;
  lowStockCount: number;
  outOfStockCount: number;
  /** Up to 6 lowest-stock items with 1–10 units, lowest first. */
  lowStockItems: InventoryItem[];
  computedAt: number;
}

const INVENTORY_SUMMARY_STORAGE_KEY = 'tmg:inventorySummary:v1';
const LOW_STOCK_MAX = 10;

export interface CommitChunksOptions {
  /** Adds extra writes (e.g. a GRN progress bump) into the SAME batch as a chunk's inventory writes. */
  augmentBatch?: (batch: WriteBatch, chunkIndex: number) => void;
  /** Fires right after a chunk's batch.commit() succeeds, so callers know how far a partial failure got. */
  onChunkCommitted?: (chunkIndex: number) => void;
}

@Injectable({ providedIn: 'root' })
export class InventoryService {
  private firestore = inject(Firestore);
  private invRef = collection(this.firestore, 'inventory');

  // Inventory is read as a bulk list from several screens (Dashboard, Reports,
  // Pick List, Packing List, Inventory) — ~11k docs in production. Downloaded
  // in full once per device, then kept current with updatedAt delta queries
  // (see SyncedCollectionCache for why the previous full-collection
  // re-downloads were the main source of the 1.7M reads/day). Hot per-unit
  // scan paths still patch the live list in place via patchInventoryItem();
  // scan correctness never depends on this cache — processScan() reads live
  // inventory inside its own Firestore transaction.
  private readonly inventoryCache = new SyncedCollectionCache<InventoryItem>({
    storageKey: 'inventory',
    collectionRef: this.invRef,
    constraints: [orderBy('styleNo', 'asc')],
    requiredField: 'styleNo',
    mapDoc: (d) => ({ id: d.id, ...d.data() } as InventoryItem),
    compare: (a, b) => compareStrings(a.styleNo, b.styleNo),
  });

  getInventory(): Observable<InventoryItem[]> {
    return this.inventoryCache.get$();
  }

  /** Read-only displays (Dashboard): this device's last-known inventory at once, then the synced list — see SyncedCollectionCache.getCachedFirst$(). */
  getInventoryCachedFirst(): Observable<InventoryItem[]> {
    return this.inventoryCache.getCachedFirst$();
  }

  /** True when this device already holds the full inventory list (so reading it costs only a delta sync). */
  hasLocalInventory(): Promise<boolean> {
    return this.inventoryCache.hasLocalCopy();
  }

  /**
   * Dashboard figures without downloading ~11k inventory docs on a new
   * device: sum()/count() aggregations (≈1 read per 1000 docs each) plus the
   * 6 lowest-stock docs — ~40 reads in total. Emits the last summary saved on
   * this device first (instant / offline), then the fresh one.
   *
   * Server-side semantics: docs whose currentStock is missing or not a number
   * are left out of the counts (the in-app list treated them as 0, i.e. out
   * of stock). Every write path stores currentStock as a number.
   */
  getInventorySummary$(): Observable<InventorySummary> {
    return new Observable<InventorySummary>((subscriber) => {
      const saved = readStoredSummary();
      if (saved) subscriber.next(saved);
      const lowStock = [where('currentStock', '>', 0), where('currentStock', '<=', LOW_STOCK_MAX)];
      withTimeout(Promise.all([
        getAggregateFromServer(this.invRef, { units: sum('currentStock') }),
        getCountFromServer(query(this.invRef, ...lowStock)),
        getCountFromServer(query(this.invRef, where('currentStock', '<=', 0))),
        getDocs(query(this.invRef, ...lowStock, orderBy('currentStock', 'asc'), limit(6))),
      ]), 60_000).then(([totals, low, out, lowRows]) => {
        const summary: InventorySummary = {
          totalUnits: Number(totals.data().units) || 0,
          lowStockCount: low.data().count,
          outOfStockCount: out.data().count,
          lowStockItems: lowRows.docs.map((d) => ({ id: d.id, ...d.data() } as InventoryItem)),
          computedAt: Date.now(),
        };
        writeStoredSummary(summary);
        subscriber.next(summary);
        subscriber.complete();
      }).catch((err) => {
        // Keep showing the saved figures; the dashboard falls back to "—".
        console.warn(`[sync] inventory summary: ${(err as { code?: string })?.code ?? 'error'} — ${saved ? 'showing the figures saved on this device' : 'no saved figures'}`);
        subscriber.complete();
      });
    });
  }

  invalidateCache(): void {
    this.inventoryCache.invalidate();
  }

  /** Updates one inventory row already known from a just-committed write (e.g. a scan transaction's new currentStock) without a Firestore round-trip. No-op if the cache hasn't loaded yet. */
  patchInventoryItem(item: InventoryItem): void {
    this.inventoryCache.patchOne(item);
  }

  /**
   * Builds the per-item inventory write operations for a GRN, using atomic Firestore
   * increment() so concurrent writers touching the same barcode can't lose an update
   * to a stale read. Pass direction: -1 to build the exact reverse (compensation) of a
   * previously-applied +1 call for the same items/grnNo.
   *
   * Fresh pieces (item.receivedQty) go into inventory.currentStock / totalReceived.
   * Damage pieces (item.damageQty) never touch sellable stock: they go into
   * damageStock/{inventoryId} (the same collection Sales Return damage uses),
   * under byLocation[GRN_DAMAGE_LOCATION]. Each returned op may therefore write
   * up to TWO documents — callers sizing batches must allow 2 writes per op.
   */
  async buildInventoryOps(items: GoodsInwardItem[], grnNo: string, direction: 1 | -1 = 1): Promise<InventoryBatchOp[]> {
    const validItems = items.filter(item => grnTotalQty(item) > 0);
    if (!validItems.length) return [];

    // Aggregate by barcode so duplicate entries in one GRN are combined before writing.
    const byBarcode = new Map<string, { item: GoodsInwardItem; freshQty: number; damageQty: number }>();
    for (const item of validItems) {
      const entry = byBarcode.get(item.barcode);
      if (entry) {
        entry.freshQty += grnFreshQty(item);
        entry.damageQty += grnDamageQty(item);
      } else {
        byBarcode.set(item.barcode, { item, freshQty: grnFreshQty(item), damageQty: grnDamageQty(item) });
      }
    }
    const dedupedItems = [...byBarcode.values()];

    // Batched lookup (chunks of 30 via a single `where(barcode, 'in', ...)` query each)
    // instead of one query per distinct barcode — a GRN with hundreds of distinct SKUs
    // previously cost one billed read-query per SKU here.
    const existingByBarcode = new Map(
      (await this.getInventoryByBarcodes(dedupedItems.map(({ item }) => item.barcode)))
        .map((inv) => [inv.barcode, inv] as const)
    );

    return dedupedItems.map(({ item, freshQty, damageQty }) => {
      const existing = existingByBarcode.get(item.barcode);
      const costPrice = Number(item.costPrice) || 0;
      if (!existing) {
        if (direction === -1) {
          // Compensating a chunk whose target doc no longer exists — nothing to revert.
          console.warn(`Inventory compensation skipped: no inventory doc for barcode ${item.barcode}`);
          return (_batch: WriteBatch) => {};
        }
        const invDocRef = doc(this.invRef);
        return (batch: WriteBatch) => {
          batch.set(invDocRef, {
            barcode: item.barcode, designId: item.designId,
            styleNo: item.styleNo, color: item.color, group: item.group,
            size: item.size, ...(item.sleeveType ? { sleeveType: item.sleeveType } : {}),
            fabricType: item.fabricType, currentStock: freshQty,
            totalReceived: freshQty,
            WSP: item.WSP, price: item.price, ...(costPrice > 0 ? { costPrice } : {}), lastGrnNo: grnNo,
            createdAt: serverTimestamp(), updatedAt: serverTimestamp()
          });
          if (damageQty > 0) this.writeDamage(batch, invDocRef.id, item, damageQty);
        };
      }
      return (batch: WriteBatch) => {
        if (freshQty > 0 || direction === 1) {
          batch.update(doc(this.firestore, `inventory/${existing.id}`), {
            ...(freshQty > 0 ? { currentStock: increment(direction * freshQty), totalReceived: increment(direction * freshQty) } : {}),
            ...(direction === 1
              ? { WSP: item.WSP, price: item.price, ...(costPrice > 0 ? { costPrice } : {}), lastGrnNo: grnNo }
              : {}),
            updatedAt: serverTimestamp()
          });
        }
        if (damageQty > 0) this.writeDamage(batch, existing.id!, item, direction * damageQty);
      };
    });
  }

  /** Adds (or, with a negative qty, removes) GRN damage pieces in damageStock/{inventoryId}. */
  private writeDamage(batch: WriteBatch, inventoryId: string, item: GoodsInwardItem, signedQty: number): void {
    batch.set(doc(this.firestore, `damageStock/${inventoryId}`), {
      inventoryId, barcode: item.barcode, styleNo: item.styleNo, color: item.color, size: item.size,
      ...(item.sleeveType ? { sleeveType: item.sleeveType } : {}),
      qty: increment(signedQty),
      byLocation: { [GRN_DAMAGE_LOCATION]: increment(signedQty) },
      updatedAt: serverTimestamp(),
    }, { merge: true });
  }

  async upsertFromGrn(items: GoodsInwardItem[], grnNo: string): Promise<void> {
    const operations = await this.buildInventoryOps(items, grnNo, 1);
    // ≤2 writes per op (inventory + damageStock) — stay under the 500-write batch limit.
    await this.commitInChunks(operations, 225);
    this.invalidateCache();
  }

  /**
   * Commits operations in chunks to stay under Firestore's 500-operation-per-batch
   * limit for large GRNs. Each chunk's batch.commit() is atomic on its own; this
   * function does NOT guarantee the whole call is atomic — a caller that needs
   * whole-operation safety must track onChunkCommitted progress and compensate
   * on failure itself (see GoodsInwardService.approveGrn).
   */
  async commitInChunks(operations: InventoryBatchOp[], chunkSize = 450, opts?: CommitChunksOptions): Promise<void> {
    for (let i = 0; i < operations.length; i += chunkSize) {
      const chunkIndex = i / chunkSize;
      const batch = writeBatch(this.firestore);
      operations.slice(i, i + chunkSize).forEach((op) => op(batch));
      opts?.augmentBatch?.(batch, chunkIndex);
      await batch.commit();
      opts?.onChunkCommitted?.(chunkIndex);
    }
  }

  /**
   * Damage pieces held per inventory record (damageStock/{inventoryId}.qty) —
   * GRN damage pcs plus Sales Return damage pcs. Never part of currentStock.
   * One read of the (small) damageStock collection.
   */
  async getDamageQtyByInventoryId(): Promise<Map<string, number>> {
    const snap = await getDocs(query(collection(this.firestore, 'damageStock')));
    const map = new Map<string, number>();
    for (const d of snap.docs) {
      const qty = Number(d.data()['qty']) || 0;
      if (qty > 0) map.set(String(d.data()['inventoryId'] ?? d.id), qty);
    }
    return map;
  }

  /**
   * Copies Design Master cost prices onto the matching inventory records
   * (by barcode), so a cost edited in Design Master (form or bulk Excel
   * update) reaches stock-value reports the same way a cost entered on a GRN
   * does — inventory.costPrice is always the most recently set cost. Only
   * records whose cost actually differs are written. Returns docs updated.
   */
  async applyCostPrices(entries: Array<{ barcode: string; costPrice: number }>): Promise<number> {
    const costByBarcode = new Map<string, number>();
    for (const e of entries) {
      const bc = String(e.barcode ?? '').trim();
      const cost = Number(e.costPrice) || 0;
      if (bc && cost > 0) costByBarcode.set(bc, cost);
    }
    if (!costByBarcode.size) return 0;
    const docs = await this.getInventoryByBarcodes([...costByBarcode.keys()]);
    const ops: InventoryBatchOp[] = [];
    for (const inv of docs) {
      const cost = costByBarcode.get(inv.barcode);
      if (cost === undefined || !inv.id || Number(inv.costPrice) === cost) continue;
      ops.push((batch) => batch.update(doc(this.firestore, `inventory/${inv.id}`), { costPrice: cost, updatedAt: serverTimestamp() }));
    }
    if (!ops.length) return 0;
    await this.commitInChunks(ops, 450);
    this.invalidateCache();
    return ops.length;
  }

  async getInventoryByBarcodes(barcodes: string[]): Promise<InventoryItem[]> {
    if (!barcodes.length) return [];
    const results: InventoryItem[] = [];
    for (let i = 0; i < barcodes.length; i += 30) {
      const batch = barcodes.slice(i, i + 30);
      const snap = await getDocs(query(this.invRef, where('barcode', 'in', batch)));
      snap.docs.forEach(d => results.push({ id: d.id, ...d.data() } as InventoryItem));
    }
    return results;
  }
}

function readStoredSummary(): InventorySummary | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(INVENTORY_SUMMARY_STORAGE_KEY) ?? 'null');
    return parsed && typeof parsed.computedAt === 'number' && Array.isArray(parsed.lowStockItems) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredSummary(summary: InventorySummary): void {
  try {
    // Only the fields the dashboard shows — keeps the entry tiny.
    const lowStockItems = summary.lowStockItems.map(({ id, styleNo, color, size, currentStock }) => ({ id, styleNo, color, size, currentStock }));
    localStorage.setItem(INVENTORY_SUMMARY_STORAGE_KEY, JSON.stringify({ ...summary, lowStockItems }));
  } catch {
    // Storage unavailable — the dashboard just waits for the fresh figures.
  }
}

// Code-unit order, matching Firestore's own string ordering for orderBy('styleNo').
function compareStrings(a: unknown, b: unknown): number {
  const left = String(a ?? '');
  const right = String(b ?? '');
  return left < right ? -1 : left > right ? 1 : 0;
}
