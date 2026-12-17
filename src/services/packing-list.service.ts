import { Injectable, inject } from '@angular/core';
import {
  DocumentSnapshot,
  Firestore,
  collection,
  doc,
  documentId,
  increment,
  limit,
  orderBy,
  query,
  serverTimestamp,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  WriteBatch,
} from '@angular/fire/firestore';
import { collectionData, docData, getDoc, getDocs, runTransaction } from './firestore-reads';
import { map, Observable } from 'rxjs';
import { PickListLine } from '../models/pick-list.model';
import {
  PackingCarton,
  PackingCartonEntry,
  PackingList,
  PackingListLine,
  PackingListLineSource,
  PackingMode,
  PackingPartSummary,
  PackingType,
  PackingPartyProgress,
  PackingScanResult,
} from '../models/packing-list.model';
import { InventoryService } from './inventory.service';
import { PickListService } from './pick-list.service';
import { SyncedCollectionCache, byCreatedAtDesc } from './synced-collection-cache.util';
import { VersionedLinesCache } from './versioned-lines-cache.util';
import { invalidateRangeCaches, removeFromRangeCaches, syncedRangeQuery } from './range-cache.util';
import { BulkFlowError, assertBulkCartonsAvailable, distributeOverCartons, validateBulkPackEntries } from './bulk-flow.engine';

@Injectable({ providedIn: 'root' })
export class PackingListService {
  private firestore = inject(Firestore);
  private inventoryService = inject(InventoryService);
  private pickListService = inject(PickListService);
  private packingRef = collection(this.firestore, 'packingLists');

  // Full list for the list screen. The active packing session for a single
  // packing list uses getPackingListById()/getPackingListLines() below,
  // which stay live. Hot per-unit scan paths patch this list in place
  // (patchPackingListInCache); bulk writes — dispatch info, QC, carton seal,
  // and DeliveryChallanService.createDC/InvoiceService via the public
  // invalidateCache() — invalidate it, which now triggers an updatedAt delta
  // sync rather than a full re-download (see SyncedCollectionCache).
  private readonly packingListsCache = new SyncedCollectionCache<PackingList>({
    storageKey: 'packingLists',
    collectionRef: this.packingRef,
    constraints: [orderBy('createdAt', 'desc')],
    requiredField: 'createdAt',
    mapDoc: (d) => this.normalizePackingList({ id: d.id, ...d.data() }),
    compare: byCreatedAtDesc,
  });

  invalidateCache(): void {
    this.packingListsCache.invalidate();
    invalidateRangeCaches(this.packingListsRangeCache);
  }

  // getPackingListsInRange() is keyed by exact (start, end) pair — same
  // reasoning as SalesOrderService.salesOrdersRangeCache. Dashboard previously
  // called getPackingLists() (the full, ever-growing history) just to filter
  // it down to one date range client-side.
  private packingListsRangeCache = new Map<string, SyncedCollectionCache<PackingList>>();
  private static readonly MAX_RANGE_CACHE_ENTRIES = 30;

  // Date-bounded one-time query — see packingListsCache above for why the
  // full list is expensive to re-fetch; this lets Dashboard avoid it entirely.
  // Cached per exact (start, end) pair; see packingListsRangeCache above.
  getPackingListsInRange(start: Date, end: Date, options?: { cachedFirst?: boolean }): Observable<PackingList[]> {
    return syncedRangeQuery({
      cache: this.packingListsRangeCache,
      collectionName: 'packingLists',
      collectionRef: this.packingRef,
      start,
      end,
      mapDoc: (d) => this.normalizePackingList({ id: d.id, ...d.data() }),
      maxEntries: PackingListService.MAX_RANGE_CACHE_ENTRIES,
      cachedFirst: options?.cachedFirst,
    });
  }

  /** Updates one packing list's cached top-level fields (aggregates, status) already known from a just-committed transaction, without a Firestore round-trip. No-op if the cache hasn't loaded yet. */
  private patchPackingListInCache(packingList: PackingList): void {
    this.packingListsCache.patchOne(packingList);
  }

  /** Drops one packing list deleted elsewhere in this app (DeliveryChallanService.deleteDC) — a delta sync can't see deletions. */
  removeFromCache(id: string): void {
    this.packingListsCache.removeOne(id);
    removeFromRangeCaches(this.packingListsRangeCache, id);
  }

  getPackingLists(): Observable<PackingList[]> {
    return this.packingListsCache.get$();
  }

  getPackingListById(id: string): Observable<PackingList | null> {
    return (docData(doc(this.firestore, `packingLists/${id}`), { idField: 'id' }) as Observable<any>).pipe(
      map((packingList) => (packingList ? this.normalizePackingList(packingList) : null))
    );
  }

  async getPackingListByIdOnce(id: string): Promise<PackingList | null> {
    const snap = await getDoc(doc(this.firestore, `packingLists/${id}`));
    return snap.exists() ? this.normalizePackingList({ id: snap.id, ...snap.data() }) : null;
  }

  getPackingListLines(id: string): Observable<PackingListLine[]> {
    const q = query(this.linesCollection(id), orderBy('sortOrder', 'asc'));
    return (collectionData(q, { idField: 'lineId' }) as Observable<any[]>).pipe(
      map((lines) => lines.map((line) => this.normalizeLine(line)))
    );
  }

  async getPackingListLinesOnce(id: string): Promise<PackingListLine[]> {
    const snap = await getDocs(query(this.linesCollection(id), orderBy('sortOrder', 'asc')));
    return snap.docs.map((docSnap) => this.normalizeLine({ lineId: docSnap.id, ...docSnap.data() }));
  }

  private readonly reportLinesCache = new VersionedLinesCache<PackingListLine>('packingLists');

  /** Reports only: lines served from a per-device cache while the (freshly read) parent's updatedAt is unchanged — see VersionedLinesCache. */
  getPackingListLinesForReport(packingList: PackingList): Promise<PackingListLine[]> {
    if (!packingList.id) return Promise.resolve([]);
    return this.reportLinesCache.get(packingList.id, packingList.updatedAt, () => this.getPackingListLinesOnce(packingList.id!));
  }

  async getPackingListByPickListIdOnce(pickListId: string): Promise<PackingList | null> {
    const snap = await getDocs(query(this.packingRef, where('pickListId', '==', pickListId), limit(1)));
    const first = snap.docs[0];
    return first ? this.normalizePackingList({ id: first.id, ...first.data() }) : null;
  }

  async getPackingListsByPickListIdOnce(pickListId: string): Promise<PackingList[]> {
    const snap = await getDocs(query(this.packingRef, where('pickListId', '==', pickListId)));
    return snap.docs.map((docSnap) => this.normalizePackingList({ id: docSnap.id, ...docSnap.data() }));
  }

  // Matches on both the singular `pickListId` (single-flow / legacy) and the
  // `pickListIds` array (combine flow, where a source Pick List may not be
  // pickListIds[0]) — a fresh Firestore read, always current, unlike the
  // component's cached `packingLists` signal.
  async getPackingListsReferencingPickListOnce(pickListId: string): Promise<PackingList[]> {
    const [bySingular, byArray] = await Promise.all([
      getDocs(query(this.packingRef, where('pickListId', '==', pickListId))),
      getDocs(query(this.packingRef, where('pickListIds', 'array-contains', pickListId))),
    ]);
    const byId = new Map<string, PackingList>();
    for (const docSnap of [...bySingular.docs, ...byArray.docs]) {
      byId.set(docSnap.id, this.normalizePackingList({ id: docSnap.id, ...docSnap.data() }));
    }
    return [...byId.values()];
  }

  // Batched form of getPackingListsReferencingPickListOnce() — same match
  // semantics (singular pickListId OR pickListIds array), but scoped to a
  // whole set of Pick List ids in one chunked round trip instead of one
  // query pair per Pick List. Firestore bills even a zero-match query as a
  // read, so calling the per-id version once per Pick List (as Reports used
  // to, in a loop over every in-range Pick List) burned ~2 reads for every
  // still-unpacked Pick List with nothing to show for it. Same chunking
  // pattern as PickListService.getPickListsByOrderIdsOnce /
  // InvoiceService.getInvoicesByDCIdsOnce.
  async getPackingListsForPickListIdsOnce(pickListIds: string[]): Promise<PackingList[]> {
    const uniqueIds = [...new Set(pickListIds.filter(Boolean))];
    if (!uniqueIds.length) return [];
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueIds.length; i += 30) chunks.push(uniqueIds.slice(i, i + 30));
    const results = await Promise.all(
      chunks.flatMap((chunk) => [
        getDocs(query(this.packingRef, where('pickListId', 'in', chunk))),
        getDocs(query(this.packingRef, where('pickListIds', 'array-contains-any', chunk))),
      ])
    );
    const byId = new Map<string, PackingList>();
    for (const snap of results) {
      for (const docSnap of snap.docs) {
        byId.set(docSnap.id, this.normalizePackingList({ id: docSnap.id, ...docSnap.data() }));
      }
    }
    return [...byId.values()];
  }

  // Batched lookup by document id (chunks of 30, Firestore's `in` cap).
  async getPackingListsByIdsOnce(ids: string[]): Promise<PackingList[]> {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (!uniqueIds.length) return [];
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueIds.length; i += 30) chunks.push(uniqueIds.slice(i, i + 30));
    const results = await Promise.all(
      chunks.map((chunk) => getDocs(query(this.packingRef, where(documentId(), 'in', chunk))))
    );
    return results.flatMap((snap) => snap.docs.map((docSnap) => this.normalizePackingList({ id: docSnap.id, ...docSnap.data() })));
  }

  // A Pick List may be packed in several batches over time (many Packing
  // Lists from one Pick List is expected, not a bug — see
  // PickListService.computeEffectiveStatus). So there is no "claim the whole
  // Pick List" guard here. What must still never happen is packing the SAME
  // physical units twice: each source line carries `sourcePickListId` (which
  // Pick List it came from) so buildPackableLines() can compute how much of
  // that line's picked quantity is still un-packed (pickedQty minus
  // packedIntoPackingListsQty), and this method bumps that counter on the
  // source line right alongside creating the Packing List content, so a
  // later "Generate Packing List" call against the same still-open Pick List
  // only ever offers the newly-picked remainder.
  async createGeneratedPackingList(input: {
    packingListNo: string;
    pickListIds: string[];
    pickListNos: string[];
    salesOrderIds: string[];
    salesNos: string[];
    clientId: string;
    clientName: string;
    packingMode: PackingMode;
    packingType?: PackingType;
    // Pre-claimed doc id (createBulkPackingList); auto-generated otherwise.
    packingListId?: string;
    remarks?: string;
    lines: Array<PickListLine & { sourcePickListId: string }>;
  }): Promise<string> {
    const normalizedLines = this.buildPackableLines(input.lines);
    if (!normalizedLines.length) {
      throw new Error('no_packable_lines');
    }

    const pickListIds = [...new Set(input.pickListIds.filter(Boolean))];
    const pickListNos = [...new Set(input.pickListNos.filter(Boolean))];

    const summary = this.buildSummary(normalizedLines, [], input.clientName);
    const packingListDoc = input.packingListId ? doc(this.packingRef, input.packingListId) : doc(this.packingRef);

    // How much of each source Pick List line's picked quantity is being
    // claimed into this Packing List, keyed by (pickListId, lineId).
    const claimedBySourceLine = new Map<string, { pickListId: string; lineId: string; qty: number }>();
    for (const source of input.lines) {
      const cappedPickedQty = Math.max(0, Math.min(Number(source.pickedQty) || 0, Number(source.requiredQty) || Number(source.pickedQty) || 0));
      const remaining = Math.max(0, cappedPickedQty - (Number(source.packedIntoPackingListsQty) || 0));
      const barcode = String(source.barcode ?? '').trim();
      if (!barcode || remaining <= 0 || !source.sourcePickListId || !source.lineId) continue;
      claimedBySourceLine.set(`${source.sourcePickListId}||${source.lineId}`, {
        pickListId: source.sourcePickListId,
        lineId: source.lineId,
        qty: remaining,
      });
    }

    const operations: Array<(batch: WriteBatch) => void> = [
      (batch) => batch.set(packingListDoc, this.stripUndefined({
        packingListNo: input.packingListNo,
        pickListId: pickListIds[0] ?? '',
        pickListNo: pickListNos[0] ?? '',
        pickListIds,
        pickListNos,
        salesOrderIds: [...new Set(input.salesOrderIds)],
        salesNos: [...new Set(input.salesNos)],
        clientId: input.clientId,
        clientName: input.clientName,
        packingMode: input.packingMode,
        packingType: input.packingType === 'bulk' ? 'bulk' : undefined,
        remarks: input.remarks,
        status: summary.status,
        totalRequiredQty: summary.totalRequiredQty,
        totalPackedQty: summary.totalPackedQty,
        lineCount: summary.lineCount,
        completedLineCount: summary.completedLineCount,
        cartonCount: summary.cartonCount,
        partSummaries: summary.partSummaries,
        partyProgress: summary.partyProgress,
        cartons: [],
        items: normalizedLines,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      })),
      ...normalizedLines.map((line) => (batch: WriteBatch) => batch.set(this.lineDoc(packingListDoc.id, line.lineId), this.stripUndefined({
        ...line,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }))),
      ...[...claimedBySourceLine.values()].map(({ pickListId, lineId, qty }) => (batch: WriteBatch) =>
        batch.update(doc(this.firestore, `pickLists/${pickListId}/lines/${lineId}`), {
          packedIntoPackingListsQty: increment(qty),
          updatedAt: serverTimestamp(),
        })),
    ];

    await this.commitInChunks(operations);
    this.invalidateCache();

    // Recompute each affected Pick List's own totals/status now that its
    // lines' packedIntoPackingListsQty changed — see computeEffectiveStatus:
    // a 'party' Pick List only reaches 'Completed' once fully packed, so this
    // is often the actual trigger for that transition, not a scan.
    const affectedPickListIds = [...new Set([...claimedBySourceLine.values()].map((c) => c.pickListId))];
    await Promise.all(affectedPickListIds.map((id) => this.pickListService.recalculatePickListStatus(id)));

    return packingListDoc.id;
  }

  private async commitInChunks(operations: Array<(batch: WriteBatch) => void>, chunkSize = 450): Promise<void> {
    for (let i = 0; i < operations.length; i += chunkSize) {
      const batch = writeBatch(this.firestore);
      operations.slice(i, i + chunkSize).forEach((op) => op(batch));
      await batch.commit();
    }
  }

  async processScan(
    packingListId: string,
    cartonNo: string,
    barcode: string,
    qty: number,
    salesOrderId?: string,
  ): Promise<PackingScanResult> {
    const trimmedCartonNo = cartonNo.trim();
    const trimmedBarcode = barcode.trim();
    const normalizedQty = Math.max(0, Math.floor(Number(qty) || 0));

    if (!trimmedCartonNo) throw new Error('carton_required');
    if (!trimmedBarcode) throw new Error('barcode_not_found');
    if (normalizedQty <= 0) throw new Error('qty_invalid');

    const line = await this.resolveScannableLine(packingListId, trimmedBarcode, salesOrderId);
    if (!line) throw new Error('barcode_not_found');

    // Populated inside the transaction with the exact values just committed,
    // so the packing-lists cache can be patched in place afterward instead of
    // forcing a full re-download of the entire collection on every scan.
    let patchedPackingList: PackingList | null = null;

    const txResult = await runTransaction(this.firestore, async (transaction) => {
      const lineRef = this.lineDoc(packingListId, line.lineId);
      const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
      const [lineSnap, packingListSnap] = await Promise.all([
        transaction.get(lineRef),
        transaction.get(packingListRef),
      ]);

      if (!lineSnap.exists()) throw new Error('barcode_not_found');
      if (!packingListSnap.exists()) throw new Error('packinglist_not_found');

      const liveLine = this.normalizeLine({ lineId: lineSnap.id, ...lineSnap.data() });
      const packingList = this.normalizePackingList({ id: packingListSnap.id, ...packingListSnap.data() });

      if (trimmedBarcode !== String(liveLine.barcode ?? '').trim()) throw new Error('barcode_not_found');
      if (liveLine.remainingQty <= 0 || liveLine.status === 'completed') throw new Error('line_completed');
      if (normalizedQty > liveLine.remainingQty) throw new Error('qty_exceeds_remaining');

      const now = Date.now();
      const nextPackedQty = liveLine.packedQty + normalizedQty;
      const nextRemainingQty = Math.max(0, liveLine.requiredQty - nextPackedQty);
      const lineCompleted = nextRemainingQty === 0;
      const updatedLine = this.normalizeLine({
        ...liveLine,
        packedQty: nextPackedQty,
        remainingQty: nextRemainingQty,
        status: lineCompleted ? 'completed' : 'in_progress',
        lastCartonNo: trimmedCartonNo,
        updatedAt: now,
      });

      const { cartons, carton } = this.upsertCartons(packingList.cartons ?? [], updatedLine, trimmedCartonNo, normalizedQty, now);

      const nextTotalPackedQty = Math.min((packingList.totalPackedQty || 0) + normalizedQty, packingList.totalRequiredQty || 0);
      const nextCompletedLineCount = (packingList.completedLineCount || 0) + (lineCompleted ? 1 : 0);
      const nextPartSummaries = this.applyPartSummaryDelta(packingList.partSummaries ?? [], updatedLine.partName, normalizedQty);
      const nextPartyProgress = this.applyPartyProgressDelta(packingList.partyProgress ?? [], updatedLine, normalizedQty, packingList.clientName);
      const nextStatus = this.computePackingListStatus(
        packingList.totalRequiredQty || 0,
        nextTotalPackedQty,
        packingList.lineCount || 0,
        nextCompletedLineCount
      );

      transaction.update(lineRef, this.stripUndefined({
        packedQty: updatedLine.packedQty,
        remainingQty: updatedLine.remainingQty,
        status: updatedLine.status,
        lastCartonNo: updatedLine.lastCartonNo,
        updatedAt: serverTimestamp(),
      }));

      // Only the small aggregate fields + cartons are rewritten here — the
      // full `items` array used to be recomputed and rewritten on every single
      // scan, which meant every scanner on a large packing list contended on a
      // multi-hundred-line payload. No UI consumer reads `packingList.items`
      // (they all read the `lines` subcollection via getPackingListLinesOnce),
      // so it's left untouched after creation — see deductInventoryOnCompletion.
      transaction.update(packingListRef, this.stripUndefined({
        totalPackedQty: nextTotalPackedQty,
        completedLineCount: nextCompletedLineCount,
        cartonCount: cartons.length,
        status: nextStatus,
        partSummaries: nextPartSummaries,
        partyProgress: nextPartyProgress,
        cartons,
        updatedAt: serverTimestamp(),
      }));

      patchedPackingList = this.normalizePackingList({
        ...packingList,
        totalPackedQty: nextTotalPackedQty,
        completedLineCount: nextCompletedLineCount,
        cartonCount: cartons.length,
        status: nextStatus,
        partSummaries: nextPartSummaries,
        partyProgress: nextPartyProgress,
        cartons,
      });

      return {
        line: updatedLine,
        carton,
        lineCompleted,
        packingListCompleted: nextStatus === 'Completed',
        totalPackedQty: nextTotalPackedQty,
        completedLineCount: nextCompletedLineCount,
        cartonCount: cartons.length,
        status: nextStatus,
        partSummaries: nextPartSummaries,
        partyProgress: nextPartyProgress,
      };
    });

    let stockDeducted = false;
    if (txResult.packingListCompleted) {
      // Deducts inventory across every line's inventory doc and stamps
      // stockDeducted on the packing list — invalidates both caches itself
      // when it actually runs (a bounded, once-per-completion cost), which
      // supersedes the patch below.
      stockDeducted = await this.deductInventoryOnCompletion(packingListId);
    }
    if (patchedPackingList) this.patchPackingListInCache(patchedPackingList);

    return { ...txResult, stockDeducted } satisfies PackingScanResult;
  }

  async markLinePacked(
    packingListId: string,
    lineId: string,
    packed: boolean,
    cartonNo?: string,
  ): Promise<{
    line: PackingListLine;
    cartons: PackingCarton[];
    packingListCompleted: boolean;
    stockDeducted: boolean;
    totalPackedQty: number;
    completedLineCount: number;
    cartonCount: number;
    status: PackingList['status'];
    partyProgress: PackingPartyProgress[];
  }> {
    // Populated inside the transaction with the exact values just committed,
    // so the packing-lists cache can be patched in place afterward instead of
    // forcing a full re-download of the entire collection on every toggle.
    let patchedPackingList: PackingList | null = null;

    const txResult = await runTransaction(this.firestore, async (transaction) => {
      const lineRef = this.lineDoc(packingListId, lineId);
      const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
      const [lineSnap, plSnap] = await Promise.all([transaction.get(lineRef), transaction.get(packingListRef)]);
      if (!lineSnap.exists() || !plSnap.exists()) throw new Error('not_found');

      const liveLine = this.normalizeLine({ lineId: lineSnap.id, ...lineSnap.data() });
      const packingList = this.normalizePackingList({ id: plSnap.id, ...plSnap.data() });
      const now = Date.now();

      const nextPackedQty = packed ? liveLine.requiredQty : 0;
      const nextRemainingQty = packed ? 0 : liveLine.requiredQty;
      const updatedLine = this.normalizeLine({
        ...liveLine,
        packedQty: nextPackedQty,
        remainingQty: nextRemainingQty,
        status: packed ? 'completed' : 'ready',
        lastCartonNo: packed && cartonNo ? cartonNo : undefined,
        updatedAt: now,
      });

      // Handle carton assignment
      let cartons = packingList.cartons ?? [];
      if (packed && cartonNo) {
        cartons = this.upsertCartons(cartons, updatedLine, cartonNo, updatedLine.requiredQty, now).cartons;
      } else if (!packed && liveLine.lastCartonNo) {
        cartons = this.removeLineFromCarton(cartons, lineId, liveLine.lastCartonNo);
      }

      const packedQtyDelta = nextPackedQty - liveLine.packedQty;
      const wasCompleted = liveLine.remainingQty <= 0;
      const nowCompleted = nextRemainingQty <= 0;
      const completedDelta = (nowCompleted ? 1 : 0) - (wasCompleted ? 1 : 0);

      const nextTotalPackedQty = Math.max(0, Math.min((packingList.totalPackedQty || 0) + packedQtyDelta, packingList.totalRequiredQty || 0));
      const nextCompletedLineCount = Math.max(0, (packingList.completedLineCount || 0) + completedDelta);
      const nextPartSummaries = this.applyPartSummaryDelta(packingList.partSummaries ?? [], updatedLine.partName, packedQtyDelta);
      const nextPartyProgress = this.applyPartyProgressDelta(packingList.partyProgress ?? [], updatedLine, packedQtyDelta, packingList.clientName);
      const nextStatus = this.computePackingListStatus(
        packingList.totalRequiredQty || 0,
        nextTotalPackedQty,
        packingList.lineCount || 0,
        nextCompletedLineCount
      );

      transaction.update(lineRef, this.stripUndefined({
        packedQty: updatedLine.packedQty,
        remainingQty: updatedLine.remainingQty,
        status: updatedLine.status,
        lastCartonNo: updatedLine.lastCartonNo ?? null,
        updatedAt: serverTimestamp(),
      }));
      transaction.update(packingListRef, this.stripUndefined({
        totalPackedQty: nextTotalPackedQty,
        completedLineCount: nextCompletedLineCount,
        cartonCount: cartons.length,
        status: nextStatus,
        partSummaries: nextPartSummaries,
        partyProgress: nextPartyProgress,
        cartons,
        updatedAt: serverTimestamp(),
      }));

      patchedPackingList = this.normalizePackingList({
        ...packingList,
        totalPackedQty: nextTotalPackedQty,
        completedLineCount: nextCompletedLineCount,
        cartonCount: cartons.length,
        status: nextStatus,
        partSummaries: nextPartSummaries,
        partyProgress: nextPartyProgress,
        cartons,
      });

      return {
        line: updatedLine,
        cartons,
        packingListCompleted: nextStatus === 'Completed',
        totalPackedQty: nextTotalPackedQty,
        completedLineCount: nextCompletedLineCount,
        cartonCount: cartons.length,
        status: nextStatus,
        partyProgress: nextPartyProgress,
      };
    });

    let stockDeducted = false;
    if (txResult.packingListCompleted) {
      // Deducts inventory across every line's inventory doc and stamps
      // stockDeducted on the packing list — invalidates both caches itself
      // when it actually runs (a bounded, once-per-completion cost), which
      // supersedes the patch below.
      stockDeducted = await this.deductInventoryOnCompletion(packingListId);
    }
    if (patchedPackingList) this.patchPackingListInCache(patchedPackingList);
    return { ...txResult, stockDeducted };
  }

  // Manual correction of a Packing List line's Style/Size/Packed Qty, used
  // when a pre-DC review finds a mis-scan (wrong barcode/size) or an
  // over-count. Locked out entirely once a DC exists for this Packing List —
  // dcGeneratedKeys/invoiceId are the SAME fields DeliveryChallanService's
  // atomic transaction stamps on generation, so this can never race a
  // concurrent "Generate DC" click. Qty may only be lowered (never raised),
  // mirroring PickListService.updatePickList's rule — raising would require
  // picking a carton and re-validating stock, which this correction flow
  // isn't meant to replace.
  //
  // Caller must resolve the target Style/Size's barcode/inventoryId/designId
  // up front (via Inventory) when changing identity — this method just
  // re-validates and applies it. Reconciles:
  //  - packingList.cartons: PackingCartonEntry snapshots styleNo/size/barcode
  //    at scan time rather than referencing the line, so both the removed
  //    qty (trimmed LIFO across cartons) and any identity change must be
  //    replayed onto whatever entries this line left behind.
  //  - inventory: only touched if stockDeducted is already true for this
  //    Packing List (i.e. deductInventoryOnCompletion already ran) — restores
  //    the old item's stock and, if identity changed, deducts the corrected
  //    qty from the new item (rejecting if it doesn't have enough stock).
  // Edits a line's overall Qty (its Pick-List claim, `requiredQty`) — NOT
  // just how much has been scanned so far. Reducing it also clamps
  // `packedQty` down to match (so the excess is immediately un-packed, not
  // left as a phantom "still to pack" gap). The reduced amount's claim on
  // its source Pick List line(s) is deliberately NOT released back — same
  // "permanently gone" rule as deletePackingListLine(), so the reduced
  // quantity is never re-offered by a future "Generate Packing List" pass.
  // `sources` is still trimmed (via trimSources below) purely to keep the
  // line's own provenance record proportional to its new requiredQty.
  // Increasing requiredQty leaves packedQty untouched (nextPackedQty is
  // capped at the current packedQty either way) — it just grows how much is
  // still left to pack on this line, same as any other still-to-pack unit;
  // no Pick List/inventory availability check, consistent with this screen
  // not gating adds on stock (see addPackingListLine).
  async updatePackingListLine(
    packingListId: string,
    lineId: string,
    changes: { styleNo?: string; size?: string; requiredQty: number; barcode?: string; inventoryId?: string; designId?: string },
  ): Promise<PackingListLine> {
    const result = await runTransaction(this.firestore, async (transaction) => {
      const lineRef = this.lineDoc(packingListId, lineId);
      const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
      const [lineSnap, packingListSnap] = await Promise.all([
        transaction.get(lineRef),
        transaction.get(packingListRef),
      ]);
      if (!lineSnap.exists()) throw new Error('line_not_found');
      if (!packingListSnap.exists()) throw new Error('packinglist_not_found');

      const liveLine = this.normalizeLine({ lineId: lineSnap.id, ...lineSnap.data() });
      const packingList = this.normalizePackingList({ id: packingListSnap.id, ...packingListSnap.data() });

      if ((packingList.dcGeneratedKeys ?? []).length > 0 || packingList.invoiceId) {
        throw new Error('dc_already_generated');
      }
      // Bulk lines mirror exactly what Bulk Picking took out of stock;
      // adding/editing them here would pack units no picking ever deducted.
      if (packingList.packingType === 'bulk') throw new Error('bulk_lines_locked');

      const nextStyleNo = (changes.styleNo ?? liveLine.styleNo).trim();
      const nextSize = (changes.size ?? liveLine.size).trim();
      const nextRequiredQty = Math.floor(Number(changes.requiredQty));
      if (!Number.isFinite(nextRequiredQty) || nextRequiredQty <= 0) throw new Error('qty_invalid');

      const identityChanged = nextStyleNo !== liveLine.styleNo || nextSize !== liveLine.size;
      if (identityChanged && (!changes.barcode || !changes.inventoryId)) {
        throw new Error('inventory_not_resolved');
      }

      const requiredDelta = liveLine.requiredQty - nextRequiredQty; // released back to the Pick List
      const nextPackedQty = Math.min(liveLine.packedQty, nextRequiredQty);
      const packedDelta = liveLine.packedQty - nextPackedQty; // un-packed: restore inventory / strip cartons
      const nextBarcode = identityChanged ? changes.barcode! : liveLine.barcode;
      const nextInventoryId = identityChanged ? changes.inventoryId : liveLine.inventoryId;
      const nextDesignId = identityChanged ? (changes.designId || liveLine.designId) : liveLine.designId;

      // Inventory reconciliation — reads must happen before any writes in a
      // Firestore transaction, so resolve both snapshots now if needed.
      let oldInvSnap: DocumentSnapshot | null = null;
      let newInvSnap: DocumentSnapshot | null = null;
      if (packingList.stockDeducted) {
        if (identityChanged) {
          if (liveLine.packedQty > 0 && liveLine.inventoryId) {
            oldInvSnap = await transaction.get(doc(this.firestore, `inventory/${liveLine.inventoryId}`));
          }
          if (nextPackedQty > 0) {
            newInvSnap = await transaction.get(doc(this.firestore, `inventory/${nextInventoryId}`));
            if (!newInvSnap.exists()) throw new Error('inventory_not_found');
            if ((Number(newInvSnap.data()?.['currentStock']) || 0) < nextPackedQty) throw new Error('insufficient_stock');
          }
        } else if (packedDelta > 0 && liveLine.inventoryId) {
          oldInvSnap = await transaction.get(doc(this.firestore, `inventory/${liveLine.inventoryId}`));
        }
      }

      // Carton reconciliation — trim the un-packed amount off this line's entries.
      let toTrim = packedDelta;
      const cartons = (packingList.cartons ?? []).map((c) => ({ ...c, entries: c.entries.map((e) => ({ ...e })) }));
      for (let ci = cartons.length - 1; ci >= 0 && toTrim > 0; ci--) {
        const entries = cartons[ci].entries;
        for (let ei = entries.length - 1; ei >= 0 && toTrim > 0; ei--) {
          const entry = entries[ei];
          if (entry.lineId !== lineId) continue;
          const take = Math.min(entry.qty, toTrim);
          entry.qty -= take;
          toTrim -= take;
          if (entry.qty <= 0) entries.splice(ei, 1);
        }
      }
      if (identityChanged) {
        for (const carton of cartons) {
          for (const entry of carton.entries) {
            if (entry.lineId === lineId) {
              entry.styleNo = nextStyleNo;
              entry.size = nextSize;
              entry.barcode = nextBarcode;
            }
          }
        }
      }
      const nextCartons = cartons.map((c) => this.normalizeCarton({ ...c, totalQty: c.entries.reduce((s, e) => s + e.qty, 0) }));

      // Trim requiredDelta off the tail of `sources` — same idea as the
      // carton trim above — WITHOUT releasing it back to the source Pick
      // List line(s); see the "permanently gone" note above the method.
      const { remaining: nextSources } = this.trimSources(liveLine.sources ?? [], requiredDelta);

      const nextRemainingQty = Math.max(0, nextRequiredQty - nextPackedQty);
      const nextLineStatus: PackingListLine['status'] = nextRemainingQty <= 0 ? 'completed' : nextPackedQty > 0 ? 'in_progress' : 'ready';
      const updatedLine = this.normalizeLine({
        ...liveLine,
        styleNo: nextStyleNo,
        size: nextSize,
        barcode: nextBarcode,
        inventoryId: nextInventoryId,
        designId: nextDesignId,
        requiredQty: nextRequiredQty,
        packedQty: nextPackedQty,
        remainingQty: nextRemainingQty,
        status: nextLineStatus,
        sources: nextSources,
        updatedAt: Date.now(),
      });

      transaction.update(lineRef, this.stripUndefined({
        styleNo: updatedLine.styleNo,
        size: updatedLine.size,
        barcode: updatedLine.barcode,
        inventoryId: updatedLine.inventoryId,
        designId: updatedLine.designId,
        requiredQty: updatedLine.requiredQty,
        packedQty: updatedLine.packedQty,
        remainingQty: updatedLine.remainingQty,
        status: updatedLine.status,
        sources: updatedLine.sources,
        updatedAt: serverTimestamp(),
      }));

      // Aggregates (totals/partSummaries/partyProgress/status) are resynced
      // from the line docs by recalculatePackingListStatus() right after this
      // transaction commits, rather than hand-rolled here — requiredQty
      // moving as well as packedQty makes the delta math error-prone to
      // duplicate; cartons are the one packing-list-level field this
      // transaction still owns directly since recalculatePackingListStatus
      // doesn't touch them.
      transaction.update(packingListRef, this.stripUndefined({
        cartons: nextCartons,
        cartonCount: nextCartons.length,
        updatedAt: serverTimestamp(),
      }));

      if (identityChanged) {
        if (oldInvSnap) transaction.update(oldInvSnap.ref, { currentStock: increment(liveLine.packedQty), updatedAt: serverTimestamp() });
        if (newInvSnap) transaction.update(newInvSnap.ref, { currentStock: increment(-nextPackedQty), updatedAt: serverTimestamp() });
      } else if (oldInvSnap) {
        transaction.update(oldInvSnap.ref, { currentStock: increment(packedDelta), updatedAt: serverTimestamp() });
      }

      return { line: updatedLine, inventoryTouched: !!(oldInvSnap || newInvSnap) };
    });

    if (result.inventoryTouched) this.inventoryService.invalidateCache();

    await this.recalculatePackingListStatus(packingListId);

    this.invalidateCache();
    return result.line;
  }

  // Trims `amount` total qty off the tail of `sources`, returning the
  // shrunk-but-still-accurate remainder plus exactly what was released (one
  // entry per affected Pick List line) — shared shape with the carton-trim
  // loops above. A manually added line (addPackingListLine) has no sources
  // to begin with, so this is a no-op for it (nothing to release).
  private trimSources(
    sources: PackingListLineSource[],
    amount: number,
  ): { remaining: PackingListLineSource[]; released: PackingListLineSource[] } {
    let toTrim = amount;
    const remaining: PackingListLineSource[] = [];
    const released: PackingListLineSource[] = [];
    for (let i = sources.length - 1; i >= 0; i--) {
      const source = sources[i];
      if (toTrim <= 0) { remaining.unshift(source); continue; }
      const take = Math.min(source.qty, toTrim);
      toTrim -= take;
      if (take > 0) released.unshift({ pickListId: source.pickListId, pickListLineId: source.pickListLineId, qty: take });
      const keepQty = source.qty - take;
      if (keepQty > 0) remaining.unshift({ ...source, qty: keepQty });
    }
    return { remaining, released };
  }

  // Adds a brand-new line to a Packing List before DC generation — for an
  // item that wasn't part of the original Pick List (e.g. a forgotten extra)
  // but still needs to ship with it. Unlike createGeneratedPackingList's
  // lines (seeded from a Pick List, packed via scanning), a manually added
  // line has no source Pick List line, so packedQty is set equal to the
  // entered qty right away — the caller is asserting the item is in hand and
  // ready, not queuing it for a future scan. Locked out by the same
  // dcGeneratedKeys/invoiceId gate as updatePackingListLine/
  // deletePackingListLine. If stock was already deducted for this Packing
  // List (deductInventoryOnCompletion already ran because every originally
  // required line was packed), the new qty is deducted here directly since
  // that completion hook only fires on a Draft/Partial → Completed
  // transition and this add usually doesn't cause one.
  async addPackingListLine(
    packingListId: string,
    input: {
      styleNo: string;
      color: string;
      partName: string;
      size: string;
      sleeveType?: string;
      barcode: string;
      inventoryId: string;
      designId: string;
      qty: number;
      salesOrderId?: string;
      salesNo?: string;
      // Box the added item goes into. Without it the qty is packed but sits
      // in no carton, so carton totals (and the Box/Address label "Total
      // Qty" built from them) come out short of the DC qty by exactly this
      // extra amount. Optional only for backward compatibility.
      cartonNo?: string;
    },
  ): Promise<PackingListLine> {
    const styleNo = input.styleNo.trim();
    const color = input.color.trim();
    const partName = input.partName.trim() || 'General';
    const size = input.size.trim();
    const sleeveType = input.sleeveType?.trim() || undefined;
    const barcode = input.barcode.trim();
    const inventoryId = input.inventoryId.trim();
    const designId = input.designId.trim();
    const qty = Math.floor(Number(input.qty));
    const salesOrderId = input.salesOrderId?.trim() || undefined;
    const salesNo = input.salesNo?.trim() || undefined;
    const cartonNo = input.cartonNo?.trim().toUpperCase() || undefined;

    if (!styleNo || !color || !size || !barcode || !inventoryId) throw new Error('item_not_resolved');
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('qty_invalid');

    const lineRef = doc(this.linesCollection(packingListId));
    const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);

    const result = await runTransaction(this.firestore, async (transaction) => {
      const packingListSnap = await transaction.get(packingListRef);
      if (!packingListSnap.exists()) throw new Error('packinglist_not_found');
      const packingList = this.normalizePackingList({ id: packingListSnap.id, ...packingListSnap.data() });

      if ((packingList.dcGeneratedKeys ?? []).length > 0 || packingList.invoiceId) {
        throw new Error('dc_already_generated');
      }
      // Bulk lines mirror exactly what Bulk Picking took out of stock;
      // adding/editing them here would pack units no picking ever deducted.
      if (packingList.packingType === 'bulk') throw new Error('bulk_lines_locked');

      // Stock is checked (and, below, decremented — possibly negative) but
      // does not gate the add: the item must be allowed in regardless of
      // available inventory (see Pick List's scan-time stock handling for
      // the same rule).
      let invSnap: DocumentSnapshot | null = null;
      if (packingList.stockDeducted) {
        const snap = await transaction.get(doc(this.firestore, `inventory/${inventoryId}`));
        if (snap.exists()) invSnap = snap;
      }

      const now = Date.now();
      const newLine = this.normalizeLine({
        lineId: lineRef.id,
        pickListLineId: '',
        salesOrderIds: salesOrderId ? [salesOrderId] : [],
        salesNos: salesNo ? [salesNo] : [],
        clientId: packingList.clientId,
        clientName: packingList.clientName,
        designId,
        styleNo,
        color,
        partName,
        size,
        sleeveType,
        barcode,
        inventoryId,
        pickedQty: 0,
        requiredQty: qty,
        packedQty: qty,
        remainingQty: 0,
        status: 'completed',
        sortOrder: 1_000_000 + (packingList.lineCount || 0),
        sources: [],
        // A hand-added line is always Extra Order (not on the Sales Order).
        extraQty: qty,
        lastCartonNo: cartonNo,
        createdAt: now,
        updatedAt: now,
      });
      const nextCartons = cartonNo
        ? this.upsertCartons(packingList.cartons ?? [], newLine, cartonNo, qty, now).cartons
        : null;

      const nextTotalRequiredQty = (packingList.totalRequiredQty || 0) + qty;
      const nextTotalPackedQty = (packingList.totalPackedQty || 0) + qty;
      const nextLineCount = (packingList.lineCount || 0) + 1;
      const nextCompletedLineCount = (packingList.completedLineCount || 0) + 1;
      const nextPartSummaries = this.addLineToPartSummaries(packingList.partSummaries ?? [], partName, qty, qty);
      const nextPartyProgress = this.addLineToPartyProgress(packingList.partyProgress ?? [], newLine, qty, qty, packingList.clientName);
      const nextStatus = this.computePackingListStatus(nextTotalRequiredQty, nextTotalPackedQty, nextLineCount, nextCompletedLineCount);

      transaction.set(lineRef, this.stripUndefined({
        ...newLine,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }));

      transaction.update(packingListRef, this.stripUndefined({
        totalRequiredQty: nextTotalRequiredQty,
        totalPackedQty: nextTotalPackedQty,
        lineCount: nextLineCount,
        completedLineCount: nextCompletedLineCount,
        status: nextStatus,
        partSummaries: nextPartSummaries,
        partyProgress: nextPartyProgress,
        ...(nextCartons ? { cartons: nextCartons, cartonCount: nextCartons.length } : {}),
        updatedAt: serverTimestamp(),
      }));

      if (invSnap) {
        transaction.update(invSnap.ref, { currentStock: increment(-qty), updatedAt: serverTimestamp() });
      }

      return { line: newLine, nextStatus, alreadyStockDeducted: !!packingList.stockDeducted, inventoryTouched: !!invSnap };
    });

    if (!result.alreadyStockDeducted && result.nextStatus === 'Completed') {
      await this.deductInventoryOnCompletion(packingListId);
    }
    if (result.inventoryTouched) this.inventoryService.invalidateCache();
    this.invalidateCache();
    return result.line;
  }

  // Row-wise delete, pre-DC only — locked out by the same dcGeneratedKeys/
  // invoiceId fields as updatePackingListLine (see there for why that's a
  // safe atomic gate). A deleted line's claim on its source Pick List
  // line(s) (via `sources`) is deliberately NOT released back — the
  // deleted quantity must never be re-offered by a future "Generate Packing
  // List" pass. It stays picked (and, if stock had already been deducted,
  // is restored to inventory below) but is permanently excluded from
  // packing for this Pick List; re-including it requires a manual re-add.
  async deletePackingListLine(packingListId: string, lineId: string): Promise<void> {
    const result = await runTransaction(this.firestore, async (transaction) => {
      const lineRef = this.lineDoc(packingListId, lineId);
      const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
      const [lineSnap, packingListSnap] = await Promise.all([
        transaction.get(lineRef),
        transaction.get(packingListRef),
      ]);
      if (!lineSnap.exists()) throw new Error('line_not_found');
      if (!packingListSnap.exists()) throw new Error('packinglist_not_found');

      const liveLine = this.normalizeLine({ lineId: lineSnap.id, ...lineSnap.data() });
      const packingList = this.normalizePackingList({ id: packingListSnap.id, ...packingListSnap.data() });

      if ((packingList.dcGeneratedKeys ?? []).length > 0 || packingList.invoiceId) {
        throw new Error('dc_already_generated');
      }
      // Bulk lines mirror exactly what Bulk Picking took out of stock;
      // adding/editing them here would pack units no picking ever deducted.
      if (packingList.packingType === 'bulk') throw new Error('bulk_lines_locked');

      let invSnap: DocumentSnapshot | null = null;
      if (packingList.stockDeducted && liveLine.packedQty > 0 && liveLine.inventoryId) {
        invSnap = await transaction.get(doc(this.firestore, `inventory/${liveLine.inventoryId}`));
      }

      // Carton reconciliation — strip every entry this line left behind.
      const cartons = (packingList.cartons ?? []).map((c) => ({
        ...c,
        entries: c.entries.filter((e) => e.lineId !== lineId),
      }));
      const nextCartons = cartons.map((c) => this.normalizeCarton({ ...c, totalQty: c.entries.reduce((s, e) => s + e.qty, 0) }));

      const wasCompleted = liveLine.remainingQty <= 0;
      const nextTotalRequiredQty = Math.max(0, (packingList.totalRequiredQty || 0) - liveLine.requiredQty);
      const nextTotalPackedQty = Math.max(0, (packingList.totalPackedQty || 0) - liveLine.packedQty);
      const nextLineCount = Math.max(0, (packingList.lineCount || 0) - 1);
      const nextCompletedLineCount = Math.max(0, (packingList.completedLineCount || 0) - (wasCompleted ? 1 : 0));
      const nextPartSummaries = this.removeLineFromPartSummaries(packingList.partSummaries ?? [], liveLine.partName, liveLine.requiredQty, liveLine.packedQty);
      const nextPartyProgress = this.removeLineFromPartyProgress(packingList.partyProgress ?? [], liveLine, liveLine.requiredQty, liveLine.packedQty);
      const nextStatus = this.computePackingListStatus(nextTotalRequiredQty, nextTotalPackedQty, nextLineCount, nextCompletedLineCount);

      transaction.delete(lineRef);

      transaction.update(packingListRef, this.stripUndefined({
        totalRequiredQty: nextTotalRequiredQty,
        totalPackedQty: nextTotalPackedQty,
        lineCount: nextLineCount,
        completedLineCount: nextCompletedLineCount,
        cartonCount: nextCartons.length,
        status: nextStatus,
        partSummaries: nextPartSummaries,
        partyProgress: nextPartyProgress,
        cartons: nextCartons,
        updatedAt: serverTimestamp(),
      }));

      if (invSnap?.exists()) {
        transaction.update(invSnap.ref, { currentStock: increment(liveLine.packedQty), updatedAt: serverTimestamp() });
      }

      return { line: liveLine, inventoryTouched: !!invSnap };
    });

    if (result.inventoryTouched) this.inventoryService.invalidateCache();
    this.invalidateCache();
  }

  private removeLineFromPartSummaries(
    partSummaries: PackingPartSummary[],
    partName: string,
    requiredQty: number,
    packedQty: number,
  ): PackingPartSummary[] {
    const key = partName || 'General';
    return partSummaries.map((entry) => entry.partName !== key ? entry : {
      ...entry,
      requiredQty: Math.max(0, entry.requiredQty - requiredQty),
      packedQty: Math.max(0, entry.packedQty - packedQty),
    });
  }

  private removeLineFromPartyProgress(
    partyProgress: PackingPartyProgress[],
    line: PackingListLine,
    requiredQty: number,
    packedQty: number,
  ): PackingPartyProgress[] {
    if (!line.salesOrderIds.length) return partyProgress;
    const next = [...partyProgress];
    for (const salesOrderId of line.salesOrderIds) {
      if (!salesOrderId) continue;
      const idx = next.findIndex((entry) => entry.salesOrderId === salesOrderId);
      if (idx === -1) continue;
      const existing = next[idx];
      const nextRequiredQty = Math.max(0, existing.requiredQty - requiredQty);
      const nextPackedQty = Math.max(0, existing.packedQty - packedQty);
      next[idx] = { ...existing, requiredQty: nextRequiredQty, packedQty: nextPackedQty, pendingQty: nextRequiredQty - nextPackedQty };
    }
    return next;
  }

  private addLineToPartSummaries(
    partSummaries: PackingPartSummary[],
    partName: string,
    requiredQty: number,
    packedQty: number,
  ): PackingPartSummary[] {
    const key = partName || 'General';
    const idx = partSummaries.findIndex((entry) => entry.partName === key);
    if (idx === -1) {
      return [...partSummaries, { partName: key, requiredQty, packedQty }]
        .sort((a, b) => a.partName.localeCompare(b.partName, undefined, { numeric: true }));
    }
    const next = [...partSummaries];
    next[idx] = { ...next[idx], requiredQty: next[idx].requiredQty + requiredQty, packedQty: next[idx].packedQty + packedQty };
    return next;
  }

  private addLineToPartyProgress(
    partyProgress: PackingPartyProgress[],
    line: PackingListLine,
    requiredQty: number,
    packedQty: number,
    defaultClientName: string,
  ): PackingPartyProgress[] {
    if (!line.salesOrderIds.length) return partyProgress;
    const next = [...partyProgress];
    for (let i = 0; i < line.salesOrderIds.length; i++) {
      const salesOrderId = line.salesOrderIds[i] ?? '';
      if (!salesOrderId) continue;
      const salesNo = line.salesNos[i] ?? '';
      const idx = next.findIndex((entry) => entry.salesOrderId === salesOrderId);
      if (idx === -1) {
        next.push({
          salesOrderId,
          salesNo,
          clientId: line.clientId || undefined,
          clientName: line.clientName || defaultClientName,
          requiredQty,
          packedQty,
          pendingQty: requiredQty - packedQty,
        });
        continue;
      }
      const existing = next[idx];
      const nextRequiredQty = existing.requiredQty + requiredQty;
      const nextPackedQty = existing.packedQty + packedQty;
      next[idx] = { ...existing, requiredQty: nextRequiredQty, packedQty: nextPackedQty, pendingQty: nextRequiredQty - nextPackedQty };
    }
    return next;
  }

  private applyPartSummaryDelta(
    partSummaries: PackingPartSummary[],
    partName: string,
    packedQtyDelta: number,
  ): PackingPartSummary[] {
    if (packedQtyDelta === 0) return partSummaries;
    const key = partName || 'General';
    let found = false;
    const next = partSummaries.map((entry) => {
      if (entry.partName !== key) return entry;
      found = true;
      return { ...entry, packedQty: Math.max(0, Math.min(entry.requiredQty, entry.packedQty + packedQtyDelta)) };
    });
    if (!found && packedQtyDelta > 0) {
      next.push({ partName: key, requiredQty: 0, packedQty: packedQtyDelta });
    }
    return next;
  }

  private applyPartyProgressDelta(
    partyProgress: PackingPartyProgress[],
    line: PackingListLine,
    packedQtyDelta: number,
    defaultClientName: string,
  ): PackingPartyProgress[] {
    if (packedQtyDelta === 0 || !line.salesOrderIds.length) return partyProgress;
    const next = [...partyProgress];
    for (let i = 0; i < line.salesOrderIds.length; i++) {
      const salesOrderId = line.salesOrderIds[i] ?? '';
      if (!salesOrderId) continue;
      const salesNo = line.salesNos[i] ?? '';
      const idx = next.findIndex((entry) => entry.salesOrderId === salesOrderId);
      if (idx === -1) {
        const packedQty = Math.max(0, packedQtyDelta);
        next.push({
          salesOrderId,
          salesNo,
          clientId: line.clientId || undefined,
          clientName: line.clientName || defaultClientName,
          requiredQty: 0,
          packedQty,
          pendingQty: -packedQty,
        });
        continue;
      }
      const existing = next[idx];
      const packedQty = Math.max(0, Math.min(existing.requiredQty, existing.packedQty + packedQtyDelta));
      next[idx] = { ...existing, packedQty, pendingQty: existing.requiredQty - packedQty };
    }
    return next;
  }

  private removeLineFromCarton(cartons: PackingCarton[], lineId: string, cartonNo: string): PackingCarton[] {
    return cartons.map((c) => {
      if (c.cartonNo.toLowerCase() !== cartonNo.toLowerCase()) return c;
      const entries = c.entries.filter((e) => e.lineId !== lineId);
      return this.normalizeCarton({ ...c, entries, totalQty: entries.reduce((s, e) => s + e.qty, 0) });
    });
  }

  /**
   * Generates the one Bulk Packing List for a completed Bulk Pick List —
   * idempotent: the Pick List claims the new packing list's id in a
   * transaction first, so a double click or a second tab returns the same
   * Packing List instead of packing the same picked units twice. Bulk
   * Picking is locked once completed, so there is never a "next batch".
   */
  async createBulkPackingList(pickListId: string): Promise<string> {
    const pickListRef = doc(this.firestore, `pickLists/${pickListId}`);
    const claimed = await runTransaction(this.firestore, async (transaction) => {
      const snap = await transaction.get(pickListRef);
      if (!snap.exists()) throw new BulkFlowError('picklist_not_found', 'This Bulk Pick List no longer exists.');
      const data = snap.data() as any;
      if (data?.type !== 'bulk') throw new BulkFlowError('not_bulk', 'This is not a Bulk Pick List.');
      if (!data?.finalizedAt) throw new BulkFlowError('bulk_not_completed', 'Complete Bulk Picking before starting Bulk Packing.');
      const base = { pickListNo: String(data?.pickListNo ?? ''), clientId: String(data?.clientId ?? ''), clientName: String(data?.clientName ?? '') };
      const existingId = data?.bulkPackingListId ? String(data.bulkPackingListId) : '';
      if (existingId) return { ...base, id: existingId, isNew: false, claimedAt: Number(data?.bulkPackingClaimedAt) || 0 };
      const id = doc(this.packingRef).id;
      const claimedAt = Date.now();
      transaction.update(pickListRef, { bulkPackingListId: id, bulkPackingClaimedAt: claimedAt, updatedAt: serverTimestamp() });
      return { ...base, id, isNew: true, claimedAt };
    });

    // Only the caller that made the claim creates the list. Anyone else
    // reuses it once it exists; a claim older than a minute whose list never
    // appeared (creator closed the tab mid-way) is safe to complete here.
    if (!claimed.isNew) {
      if ((await getDoc(doc(this.packingRef, claimed.id))).exists()) return claimed.id;
      if (Date.now() - claimed.claimedAt < 60_000) {
        throw new BulkFlowError('bulk_packing_in_progress', 'The Bulk Packing List is being generated right now — try again in a moment.');
      }
    }

    const lines = (await this.pickListService.getPickListLinesOnce(pickListId))
      .filter((line) => !!line.barcode && (line.pickedQty || 0) - (line.packedIntoPackingListsQty || 0) > 0)
      .map((line) => ({ ...line, sourcePickListId: pickListId }));
    if (!lines.length) throw new BulkFlowError('no_packable_lines', 'Every picked item on this list has already been packed.');

    return this.createGeneratedPackingList({
      packingListId: claimed.id,
      packingListNo: `BPK-${Date.now()}`,
      pickListIds: [pickListId],
      pickListNos: [claimed.pickListNo],
      salesOrderIds: [],
      salesNos: [],
      clientId: claimed.clientId,
      clientName: claimed.clientName,
      packingMode: 'customer',
      packingType: 'bulk',
      lines,
    });
  }

  /**
   * Bulk Packing: packs item-wise quantities into one carton — or spread
   * evenly over several new ones (see distributeOverCartons) — in a single
   * transaction — every line re-read and re-validated (no over-packing past
   * its picked qty) before anything is written, so a concurrent scan or a
   * double-submit can't push a line past its picked quantity. Large
   * submissions are split into transactions of BULK_PACK_CHUNK lines
   * (Firestore's per-transaction write cap); each chunk is all-or-nothing.
   * No inventory is touched: Bulk Picking already deducted it (see
   * deductInventoryOnCompletion).
   */
  async bulkPackLines(
    packingListId: string,
    cartonNos: string[],
    entries: Array<{ lineId: string; qty: number }>,
  ): Promise<PackingList> {
    const trimmedCartonNos = cartonNos.map((no) => no.trim()).filter(Boolean);
    if (!trimmedCartonNos.length) throw new BulkFlowError('carton_required', 'Enter a carton / box number first.');
    const merged = validateBulkPackEntries(
      entries.map((e) => ({ lineId: e.lineId, requiredQty: Number.MAX_SAFE_INTEGER, packedQty: 0 })),
      entries,
    );
    const distribution = distributeOverCartons(merged, trimmedCartonNos);

    const BULK_PACK_CHUNK = 200;
    let latest: PackingList | null = null;
    for (let i = 0; i < merged.length; i += BULK_PACK_CHUNK) {
      const chunk = merged.slice(i, i + BULK_PACK_CHUNK);
      latest = await runTransaction(this.firestore, async (transaction) => {
        const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
        const [packingListSnap, ...lineSnaps] = await Promise.all([
          transaction.get(packingListRef),
          ...chunk.map((entry) => transaction.get(this.lineDoc(packingListId, entry.lineId))),
        ]);
        if (!packingListSnap.exists()) throw new BulkFlowError('packinglist_not_found', 'This Packing List no longer exists.');
        const packingList = this.normalizePackingList({ id: packingListSnap.id, ...packingListSnap.data() });
        if (packingList.packingType !== 'bulk') throw new BulkFlowError('not_bulk', 'Bulk Packing is only for Packing Lists generated from a Bulk Pick List.');
        if ((packingList.dcGeneratedKeys ?? []).length > 0 || packingList.invoiceId) {
          throw new BulkFlowError('dc_already_generated', 'A DC has already been generated for this Packing List.');
        }

        const liveLines = lineSnaps.map((snap, idx) => {
          if (!snap.exists()) throw new BulkFlowError('line_not_found', 'An item in this submission is no longer on the Packing List.');
          return this.normalizeLine({ lineId: chunk[idx].lineId, ...snap.data() });
        });
        validateBulkPackEntries(liveLines, chunk);
        // First chunk only — later chunks continue the boxes it created.
        if (i === 0) assertBulkCartonsAvailable(trimmedCartonNos, (packingList.cartons ?? []).map((c) => c.cartonNo));

        const now = Date.now();
        let cartons = packingList.cartons ?? [];
        let partSummaries = packingList.partSummaries ?? [];
        let partyProgress = packingList.partyProgress ?? [];
        let totalPackedQty = packingList.totalPackedQty || 0;
        let completedLineCount = packingList.completedLineCount || 0;

        chunk.forEach((entry, idx) => {
          const liveLine = liveLines[idx];
          const parts = distribution.get(entry.lineId)!;
          const lastCartonNo = parts[parts.length - 1].cartonNo;
          const packedQty = liveLine.packedQty + entry.qty;
          const remainingQty = Math.max(0, liveLine.requiredQty - packedQty);
          const updatedLine = this.normalizeLine({
            ...liveLine,
            packedQty,
            remainingQty,
            status: remainingQty === 0 ? 'completed' : 'in_progress',
            lastCartonNo,
            updatedAt: now,
          });
          for (const part of parts) {
            cartons = this.upsertCartons(cartons, updatedLine, part.cartonNo, part.qty, now).cartons;
          }
          partSummaries = this.applyPartSummaryDelta(partSummaries, updatedLine.partName, entry.qty);
          partyProgress = this.applyPartyProgressDelta(partyProgress, updatedLine, entry.qty, packingList.clientName);
          totalPackedQty += entry.qty;
          if (liveLine.remainingQty > 0 && remainingQty === 0) completedLineCount += 1;
          transaction.update(this.lineDoc(packingListId, entry.lineId), this.stripUndefined({
            packedQty,
            remainingQty,
            status: updatedLine.status,
            lastCartonNo,
            updatedAt: serverTimestamp(),
          }));
        });

        totalPackedQty = Math.min(totalPackedQty, packingList.totalRequiredQty || 0);
        const status = this.computePackingListStatus(packingList.totalRequiredQty || 0, totalPackedQty, packingList.lineCount || 0, completedLineCount);
        const aggregates = { totalPackedQty, completedLineCount, cartonCount: cartons.length, status, partSummaries, partyProgress, cartons };
        transaction.update(packingListRef, this.stripUndefined({ ...aggregates, updatedAt: serverTimestamp() }));
        return this.normalizePackingList({ ...packingList, ...aggregates });
      });
    }

    this.patchPackingListInCache(latest!);
    return latest!;
  }

  async recalculatePackingListStatus(packingListId: string): Promise<void> {
    const [packingList, lines] = await Promise.all([
      this.getPackingListByIdOnce(packingListId),
      this.getPackingListLinesOnce(packingListId),
    ]);
    if (!packingList) return;

    const summary = this.buildSummary(lines, packingList.cartons ?? [], packingList.clientName);

    await runTransaction(this.firestore, async (transaction) => {
      const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
      transaction.update(packingListRef, this.stripUndefined({
        totalRequiredQty: summary.totalRequiredQty,
        totalPackedQty: summary.totalPackedQty,
        lineCount: summary.lineCount,
        completedLineCount: summary.completedLineCount,
        cartonCount: summary.cartonCount,
        status: summary.status,
        partSummaries: summary.partSummaries,
        partyProgress: summary.partyProgress,
        updatedAt: serverTimestamp(),
      }));
    });
    this.invalidateCache();
  }

  async updateDispatchInfo(
    packingListId: string,
    agentName: string,
    transport: string,
    transportId?: string,
    transportAddress?: string,
    transportGstNo?: string,
    noTransport = false,
  ): Promise<void> {
    const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
    await updateDoc(packingListRef, this.stripUndefined({
      agentName: agentName.trim() || null,
      transport: transport.trim() || null,
      transportId: transportId || null,
      transportAddress: transportAddress || null,
      transportGstNo: transportGstNo || null,
      noTransport,
      updatedAt: serverTimestamp(),
    }));
    this.invalidateCache();
  }

  async markQcVerified(packingListId: string): Promise<void> {
    const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
    await updateDoc(packingListRef, { qcVerifiedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    this.invalidateCache();
  }

  // Public for DeliveryChallanService.createDC(): a "Delete DC only" returns
  // the packed stock and resets stockDeducted, so regenerating a DC from the
  // same Packing List must take it out of inventory again. Idempotent — a
  // no-op once stockDeducted is true.
  async deductInventoryOnCompletion(packingListId: string): Promise<boolean> {
    const items = await this.getPackingListLinesOnce(packingListId);
    type Deduction = { ref: ReturnType<typeof doc>; qty: number };
    const deductions = new Map<string, Deduction>();
    const addDeduction = (inventoryId: string, qty: number) => {
      const existing = deductions.get(inventoryId);
      if (existing) {
        existing.qty += qty;
      } else {
        deductions.set(inventoryId, { ref: doc(this.firestore, `inventory/${inventoryId}`), qty });
      }
    };

    // Lines without an inventoryId are resolved by barcode in one batched
    // lookup (30 barcodes per query) rather than one sequential query per
    // line — first match wins, same as the old per-line limit(1) query.
    const unresolvedBarcodes = [...new Set(
      items.filter((item) => item.packedQty > 0 && !item.inventoryId && item.barcode).map((item) => item.barcode!)
    )];
    const inventoryIdByBarcode = new Map<string, string>();
    for (const inv of await this.inventoryService.getInventoryByBarcodes(unresolvedBarcodes)) {
      if (inv.id && !inventoryIdByBarcode.has(inv.barcode)) inventoryIdByBarcode.set(inv.barcode, inv.id);
    }

    for (const item of items) {
      const qty = item.packedQty;
      if (qty <= 0) continue;
      const inventoryId = item.inventoryId || (item.barcode ? inventoryIdByBarcode.get(item.barcode) : undefined);
      if (inventoryId) addDeduction(inventoryId, qty);
    }

    if (deductions.size === 0) return false;

    const resolvedList = [...deductions.values()];
    const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);

    const deducted = await runTransaction(this.firestore, async (transaction) => {
      const [plSnap, ...invSnaps] = await Promise.all([
        transaction.get(packingListRef),
        ...resolvedList.map(({ ref }) => transaction.get(ref)),
      ]);

      if (!plSnap.exists() || plSnap.data()?.['stockDeducted'] === true) return false;
      // Bulk: stock already left inventory unit-by-unit at Bulk Picking
      // (PickListService.processBulkScan) — deducting again here would
      // count every packed piece twice. stockDeducted stays false, so a
      // "Delete DC only" correctly returns nothing and a regenerated DC
      // deducts nothing either.
      if (plSnap.data()?.['packingType'] === 'bulk') return false;

      for (let i = 0; i < resolvedList.length; i++) {
        const invSnap = invSnaps[i];
        if (!invSnap.exists()) continue;
        const current = Math.max(0, Number(invSnap.data()?.['currentStock'] ?? 0) - resolvedList[i].qty);
        transaction.update(resolvedList[i].ref, { currentStock: current, updatedAt: serverTimestamp() });
      }

      transaction.update(packingListRef, { stockDeducted: true, updatedAt: serverTimestamp() });
      return true;
    });

    if (deducted) {
      // Stock quantities changed — drop the cached inventory list so the next read is fresh.
      this.inventoryService.invalidateCache();
      this.invalidateCache();
    }
    return deducted;
  }

  async sealCarton(packingListId: string, cartonNo: string): Promise<void> {
    const packingListRef = doc(this.firestore, `packingLists/${packingListId}`);
    const snap = await getDoc(packingListRef);
    if (!snap.exists()) throw new Error('packinglist_not_found');
    const packingList = this.normalizePackingList({ id: snap.id, ...snap.data() });
    const cartons = (packingList.cartons ?? []).map((c) =>
      c.cartonNo.toLowerCase() === cartonNo.toLowerCase()
        ? { ...c, cartonStatus: 'sealed' as const, updatedAt: Date.now() }
        : c
    );
    await updateDoc(packingListRef, this.stripUndefined({ cartons, updatedAt: serverTimestamp() }));
    this.invalidateCache();
  }

  private async resolveScannableLine(
    packingListId: string,
    barcode: string,
    salesOrderId?: string,
  ): Promise<PackingListLine | null> {
    const snap = await getDocs(
      query(this.linesCollection(packingListId), where('barcode', '==', barcode), limit(20))
    );
    if (snap.empty) return null;

    const available = snap.docs
      .map((docSnap) => this.normalizeLine({ lineId: docSnap.id, ...docSnap.data() }))
      .filter((line) => line.remainingQty > 0)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));

    if (!salesOrderId) return available[0] ?? null;

    const partyLines = available.filter((line) => line.salesOrderIds.includes(salesOrderId));
    return (partyLines[0] ?? available[0]) ?? null;
  }

  private buildSummary(lines: PackingListLine[], cartons: PackingCarton[], clientName = '') {
    const normalizedLines = lines.map((line) => this.normalizeLine(line)).filter((line) => line.requiredQty > 0);
    const normalizedCartons = cartons.map((carton) => this.normalizeCarton(carton));
    const totalRequiredQty = normalizedLines.reduce((sum, line) => sum + line.requiredQty, 0);
    const totalPackedQty = normalizedLines.reduce((sum, line) => sum + Math.min(line.packedQty, line.requiredQty), 0);
    const lineCount = normalizedLines.length;
    const completedLineCount = normalizedLines.filter((line) => line.remainingQty <= 0).length;
    const cartonCount = normalizedCartons.length;
    const partSummaries = this.buildPartSummaries(normalizedLines);
    const partyProgress = this.buildPartyProgress(normalizedLines, clientName);

    return {
      totalRequiredQty,
      totalPackedQty,
      lineCount,
      completedLineCount,
      cartonCount,
      partSummaries,
      partyProgress,
      status: this.computePackingListStatus(totalRequiredQty, totalPackedQty, lineCount, completedLineCount),
    };
  }

  private buildPartSummaries(lines: PackingListLine[]): PackingPartSummary[] {
    const map = new Map<string, PackingPartSummary>();
    for (const line of lines) {
      const key = line.partName || 'General';
      const existing = map.get(key) ?? { partName: key, requiredQty: 0, packedQty: 0 };
      existing.requiredQty += line.requiredQty;
      existing.packedQty += Math.min(line.packedQty, line.requiredQty);
      map.set(key, existing);
    }
    return [...map.values()].sort((left, right) => left.partName.localeCompare(right.partName, undefined, { numeric: true }));
  }

  private buildPartyProgress(lines: PackingListLine[], defaultClientName = ''): PackingPartyProgress[] {
    const map = new Map<string, PackingPartyProgress>();
    for (const line of lines) {
      for (let i = 0; i < line.salesOrderIds.length; i++) {
        const salesOrderId = line.salesOrderIds[i] ?? '';
        const salesNo = line.salesNos[i] ?? '';
        const clientId = line.clientId || undefined;
        const clientName = line.clientName || defaultClientName;
        if (!salesOrderId) continue;
        const existing = map.get(salesOrderId) ?? {
          salesOrderId, salesNo, clientId, clientName, requiredQty: 0, packedQty: 0, pendingQty: 0,
        };
        existing.requiredQty += line.requiredQty;
        existing.packedQty += Math.min(line.packedQty, line.requiredQty);
        existing.pendingQty = existing.requiredQty - existing.packedQty;
        map.set(salesOrderId, existing);
      }
    }
    return [...map.values()].sort((a, b) => a.salesNo.localeCompare(b.salesNo, undefined, { numeric: true }));
  }

  private buildPackableLines(lines: Array<PickListLine & { sourcePickListId: string }>): PackingListLine[] {
    const aggregated = new Map<string, PackingListLine>();

    for (const source of lines) {
      const cappedPickedQty = Math.max(0, Math.min(Number(source.pickedQty) || 0, Number(source.requiredQty) || Number(source.pickedQty) || 0));
      // A Pick List can be packed in several batches over time — only the
      // portion picked since the last Packing List was generated from this
      // line goes into the new one, so the same physical units are never
      // packed twice. See PickListLine.packedIntoPackingListsQty.
      const pickedQty = Math.max(0, cappedPickedQty - (Number(source.packedIntoPackingListsQty) || 0));
      const barcode = String(source.barcode ?? '').trim();
      if (!barcode || pickedQty <= 0) continue;

      const styleNo = String(source.styleNo ?? '').trim();
      const color = String(source.color ?? '').trim();
      const partName = String(source.group ?? '').trim() || 'General';
      const size = String(source.size ?? '').trim();
      const sleeveType = source.sleeveType ? String(source.sleeveType).trim() : '';
      const inventoryId = source.inventoryId ? String(source.inventoryId).trim() : '';
      const designId = String(source.designId ?? '').trim();
      const salesOrderId = String(source.salesOrderId ?? '').trim();
      const salesNo = String(source.salesNo ?? '').trim();
      const clientId = String(source.clientId ?? '').trim();
      const clientName = String(source.clientName ?? '').trim();
      const key = `${salesOrderId}||${styleNo}||${color}||${partName}||${size}||${sleeveType}||${barcode}||${inventoryId}`;
      const sourcePickListId = String(source.sourcePickListId ?? '').trim();
      const sourceLineId = String(source.lineId ?? '').trim();
      const sourceEntry = sourcePickListId && sourceLineId ? [{ pickListId: sourcePickListId, pickListLineId: sourceLineId, qty: pickedQty }] : [];
      // Extra Order qty (Party-wise additional scan) — display-only, see PackingListLine.extraQty.
      const extraQty = source.isAdditional ? pickedQty : 0;

      if (!aggregated.has(key)) {
        aggregated.set(key, this.normalizeLine({
          lineId: this.buildPackingLineId(styleNo, color, partName, size, sleeveType, aggregated.size),
          pickListLineId: sourceLineId || this.buildPackingLineId(styleNo, color, partName, size, sleeveType, aggregated.size),
          salesOrderIds: salesOrderId ? [salesOrderId] : [],
          salesNos: salesNo ? [salesNo] : [],
          clientId: clientId || undefined,
          clientName: clientName || undefined,
          designId,
          styleNo,
          color,
          partName,
          size,
          sleeveType: sleeveType || undefined,
          barcode,
          inventoryId: inventoryId || undefined,
          pickedQty,
          requiredQty: pickedQty,
          packedQty: 0,
          remainingQty: pickedQty,
          status: 'ready',
          sortOrder: Number(source.sortOrder) || aggregated.size,
          sources: sourceEntry,
          extraQty: extraQty || undefined,
        }));
        continue;
      }

      const existing = aggregated.get(key)!;
      existing.requiredQty += pickedQty;
      existing.remainingQty += pickedQty;
      if (salesOrderId && !existing.salesOrderIds.includes(salesOrderId)) {
        existing.salesOrderIds.push(salesOrderId);
      }
      if (salesNo && !existing.salesNos.includes(salesNo)) {
        existing.salesNos.push(salesNo);
      }
      existing.sources = [...(existing.sources ?? []), ...sourceEntry];
      if (extraQty > 0) existing.extraQty = (existing.extraQty ?? 0) + extraQty;
      aggregated.set(key, existing);
    }

    return [...aggregated.values()];
  }

  private upsertCartons(
    cartons: PackingCarton[],
    line: PackingListLine,
    cartonNo: string,
    qty: number,
    now: number,
  ): { cartons: PackingCarton[]; carton: PackingCarton } {
    const normalizedCartons = cartons.map((carton) => this.normalizeCarton(carton));
    const cartonIndex = normalizedCartons.findIndex((carton) => carton.cartonNo.toLowerCase() === cartonNo.toLowerCase());
    const entry: PackingCartonEntry = {
      lineId: line.lineId,
      pickListLineId: line.pickListLineId,
      salesOrderIds: [...line.salesOrderIds],
      salesNos: [...line.salesNos],
      styleNo: line.styleNo,
      color: line.color,
      partName: line.partName,
      size: line.size,
      sleeveType: line.sleeveType,
      barcode: line.barcode,
      qty,
    };

    if (cartonIndex === -1) {
      const nextCarton = this.normalizeCarton({
        cartonNo,
        totalQty: qty,
        entries: [entry],
        createdAt: now,
        updatedAt: now,
      });
      return { cartons: [...normalizedCartons, nextCarton], carton: nextCarton };
    }

    const current = normalizedCartons[cartonIndex];
    const entries = [...current.entries];
    const entryIndex = entries.findIndex((existing) => existing.lineId === line.lineId);
    if (entryIndex === -1) {
      entries.push(entry);
    } else {
      entries[entryIndex] = { ...entries[entryIndex], qty: entries[entryIndex].qty + qty };
    }

    const updatedCarton = this.normalizeCarton({
      ...current,
      totalQty: current.totalQty + qty,
      entries,
      updatedAt: now,
    });
    const updatedCartons = [...normalizedCartons];
    updatedCartons[cartonIndex] = updatedCarton;
    return { cartons: updatedCartons, carton: updatedCarton };
  }

  private linesCollection(packingListId: string) {
    return collection(this.firestore, `packingLists/${packingListId}/lines`);
  }

  private lineDoc(packingListId: string, lineId: string) {
    return doc(this.firestore, `packingLists/${packingListId}/lines/${lineId}`);
  }

  private normalizePackingList(raw: any): PackingList {
    const items = Array.isArray(raw?.items) ? raw.items.map((item: any) => this.normalizeLine(item)) : [];
    const cartons = Array.isArray(raw?.cartons) ? raw.cartons.map((carton: any) => this.normalizeCarton(carton)) : [];
    const summary = this.buildSummary(items, cartons, String(raw?.clientName ?? ''));

    const rawMode = raw?.packingMode;
    const packingMode: PackingMode = rawMode === 'order' ? 'order' : 'customer';

    return {
      id: raw?.id,
      packingListNo: String(raw?.packingListNo ?? ''),
      pickListId: String(raw?.pickListId ?? ''),
      pickListNo: String(raw?.pickListNo ?? ''),
      // Fall back to the singular fields for packing lists written before
      // pickListIds/pickListNos existed.
      pickListIds: Array.isArray(raw?.pickListIds) && raw.pickListIds.length
        ? raw.pickListIds.map((id: any) => String(id))
        : (raw?.pickListId ? [String(raw.pickListId)] : []),
      pickListNos: Array.isArray(raw?.pickListNos) && raw.pickListNos.length
        ? raw.pickListNos.map((no: any) => String(no))
        : (raw?.pickListNo ? [String(raw.pickListNo)] : []),
      salesOrderIds: Array.isArray(raw?.salesOrderIds) ? raw.salesOrderIds.map((id: any) => String(id)) : [],
      salesNos: Array.isArray(raw?.salesNos) ? raw.salesNos.map((salesNo: any) => String(salesNo)) : [],
      clientId: String(raw?.clientId ?? ''),
      clientName: String(raw?.clientName ?? ''),
      packingMode,
      packingType: raw?.packingType === 'bulk' ? 'bulk' : 'normal',
      status: raw?.status ?? summary.status,
      totalRequiredQty: Number(raw?.totalRequiredQty) || summary.totalRequiredQty,
      totalPackedQty: Number(raw?.totalPackedQty) || summary.totalPackedQty,
      lineCount: Number(raw?.lineCount) || summary.lineCount,
      completedLineCount: Number(raw?.completedLineCount) || summary.completedLineCount,
      cartonCount: Number(raw?.cartonCount) || summary.cartonCount,
      partSummaries: Array.isArray(raw?.partSummaries) && raw.partSummaries.length
        ? raw.partSummaries.map((entry: any) => ({
            partName: String(entry?.partName ?? 'General'),
            requiredQty: Math.max(0, Number(entry?.requiredQty) || 0),
            packedQty: Math.max(0, Number(entry?.packedQty) || 0),
          }))
        : summary.partSummaries,
      partyProgress: summary.partyProgress,
      cartons,
      items,
      agentName: raw?.agentName ? String(raw.agentName) : undefined,
      transport: raw?.transport ? String(raw.transport) : undefined,
      transportId: raw?.transportId ? String(raw.transportId) : undefined,
      transportAddress: raw?.transportAddress ? String(raw.transportAddress) : undefined,
      transportGstNo: raw?.transportGstNo ? String(raw.transportGstNo) : undefined,
      noTransport: raw?.noTransport === true,
      qcVerifiedAt: raw?.qcVerifiedAt,
      stockDeducted: raw?.stockDeducted === true,
      remarks: raw?.remarks,
      dcGeneratedKeys: Array.isArray(raw?.dcGeneratedKeys) ? raw.dcGeneratedKeys.map((k: any) => String(k)) : [],
      invoiceId: raw?.invoiceId ? String(raw.invoiceId) : undefined,
      createdAt: raw?.createdAt,
      updatedAt: raw?.updatedAt,
    };
  }

  private normalizeLine(raw: any): PackingListLine {
    const requiredQty = Math.max(0, Number(raw?.requiredQty) || Number(raw?.pickedQty) || 0);
    const packedQty = Math.max(0, Number(raw?.packedQty) || 0);
    const remainingQty = raw?.remainingQty != null
      ? Math.max(0, Number(raw?.remainingQty) || 0)
      : Math.max(0, requiredQty - packedQty);

    return {
      lineId: String(raw?.lineId ?? ''),
      pickListLineId: String(raw?.pickListLineId ?? raw?.lineId ?? ''),
      salesOrderIds: Array.isArray(raw?.salesOrderIds) ? raw.salesOrderIds.map((id: any) => String(id)) : [],
      salesNos: Array.isArray(raw?.salesNos) ? raw.salesNos.map((salesNo: any) => String(salesNo)) : [],
      clientId: raw?.clientId ? String(raw.clientId) : undefined,
      clientName: raw?.clientName ? String(raw.clientName) : undefined,
      designId: String(raw?.designId ?? ''),
      styleNo: String(raw?.styleNo ?? ''),
      color: String(raw?.color ?? ''),
      partName: String(raw?.partName ?? raw?.group ?? '') || 'General',
      size: String(raw?.size ?? ''),
      sleeveType: raw?.sleeveType ? String(raw.sleeveType) : undefined,
      barcode: raw?.barcode ? String(raw.barcode) : undefined,
      inventoryId: raw?.inventoryId ? String(raw.inventoryId) : undefined,
      pickedQty: Math.max(0, Number(raw?.pickedQty) || 0),
      requiredQty,
      packedQty,
      remainingQty,
      status: this.normalizeLineStatus(raw?.status, packedQty, remainingQty),
      lastCartonNo: raw?.lastCartonNo ? String(raw.lastCartonNo) : undefined,
      sortOrder: Number(raw?.sortOrder) || 0,
      sources: Array.isArray(raw?.sources)
        ? raw.sources.map((s: any) => ({
            pickListId: String(s?.pickListId ?? ''),
            pickListLineId: String(s?.pickListLineId ?? ''),
            qty: Math.max(0, Number(s?.qty) || 0),
          }))
        : undefined,
      extraQty: Number(raw?.extraQty) > 0 ? Math.floor(Number(raw.extraQty)) : undefined,
      createdAt: raw?.createdAt,
      updatedAt: raw?.updatedAt,
    };
  }

  private normalizeCarton(raw: any): PackingCarton {
    return {
      cartonNo: String(raw?.cartonNo ?? ''),
      totalQty: Math.max(0, Number(raw?.totalQty) || 0),
      cartonStatus: raw?.cartonStatus === 'sealed' ? 'sealed' : 'open',
      entries: Array.isArray(raw?.entries) ? raw.entries.map((entry: any) => this.normalizeCartonEntry(entry)) : [],
      createdAt: raw?.createdAt,
      updatedAt: raw?.updatedAt,
    };
  }

  private normalizeCartonEntry(raw: any): PackingCartonEntry {
    return {
      lineId: String(raw?.lineId ?? ''),
      pickListLineId: String(raw?.pickListLineId ?? raw?.lineId ?? ''),
      salesOrderIds: Array.isArray(raw?.salesOrderIds) ? raw.salesOrderIds.map((id: any) => String(id)) : [],
      salesNos: Array.isArray(raw?.salesNos) ? raw.salesNos.map((salesNo: any) => String(salesNo)) : [],
      styleNo: String(raw?.styleNo ?? ''),
      color: String(raw?.color ?? ''),
      partName: String(raw?.partName ?? raw?.group ?? '') || 'General',
      size: String(raw?.size ?? ''),
      sleeveType: raw?.sleeveType ? String(raw.sleeveType) : undefined,
      barcode: raw?.barcode ? String(raw.barcode) : undefined,
      qty: Math.max(0, Number(raw?.qty) || 0),
    };
  }

  private normalizeLineStatus(rawStatus: any, packedQty: number, remainingQty: number): PackingListLine['status'] {
    if (remainingQty <= 0) return 'completed';
    if (packedQty > 0) return 'in_progress';
    return rawStatus === 'in_progress' || rawStatus === 'completed' ? rawStatus : 'ready';
  }

  private computePackingListStatus(
    totalRequiredQty: number,
    totalPackedQty: number,
    lineCount: number,
    completedLineCount: number,
  ): PackingList['status'] {
    if (lineCount <= 0 || totalRequiredQty <= 0 || totalPackedQty <= 0) return 'Draft';
    if (completedLineCount >= lineCount || totalPackedQty >= totalRequiredQty) return 'Completed';
    return 'Partial';
  }

  private buildPackingLineId(styleNo: string, color: string, partName: string, size: string, sleeveType: string, index: number): string {
    const safe = [styleNo, color, partName, size, sleeveType].map((value) =>
      value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    );
    return `pk-${safe.filter(Boolean).join('-') || 'line'}-${index + 1}`;
  }

  private stripUndefined<T>(value: T): T {
    if (Array.isArray(value)) {
      return value.filter((entry) => entry !== undefined).map((entry) => this.stripUndefined(entry)) as T;
    }
    if (value && typeof value === 'object') {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return value;
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, entry]) => entry !== undefined)
          .map(([key, entry]) => [key, this.stripUndefined(entry)])
      ) as T;
    }
    return value;
  }
}