// import { Injectable } from '@angular/core';
// import { of, Observable } from 'rxjs';
// import { Design } from '../models/design.model';

// @Injectable({ providedIn: 'root' })
// export class DesignService {
//   private designs: Design[] = [
//     {
//       id: 'des1',
//       styleNo: 'TSH001',
//       color: 'Blue',
//       sleeveType: 'Half',
//       sizes: [
//         { size: 'S', price: 15.99 },
//         { size: 'M', price: 15.99 },
//         { size: 'L', price: 17.99 },
//       ],
//       cost: 8.50,
//       group: 'T-Shirts',
//       fabricType: 'Cotton'
//     },
//     {
//       id: 'des2',
//       styleNo: 'POLO002',
//       color: 'Red',
//       sleeveType: 'Half',
//       sizes: [
//         { size: 'M', price: 22.50 },
//         { size: 'L', price: 22.50 },
//         { size: 'XL', price: 24.50 },
//       ],
//       cost: 12.00,
//       group: 'Polos',
//       fabricType: 'Pique'
//     },
//     {
//       id: 'des3',
//       styleNo: 'JNS005',
//       color: 'Indigo',
//       sleeveType: 'Full', // Not applicable but for data consistency
//       sizes: [
//         { size: '30', price: 49.99 },
//         { size: '32', price: 49.99 },
//         { size: '34', price: 49.99 },
//       ],
//       cost: 25.00,
//       group: 'Jeans',
//       fabricType: 'Denim'
//     }
//   ];

//   getDesigns(): Observable<Design[]> {
//     return of(JSON.parse(JSON.stringify(this.designs)));
//   }
  
//   findDesignByStyleNo(styleNo: string): Observable<Design | undefined> {
//     const found = this.designs.find(d => d.styleNo.toLowerCase() === styleNo.toLowerCase());
//     return of(found ? JSON.parse(JSON.stringify(found)) : undefined);
//   }

//   saveDesign(design: Omit<Design, 'id'>): Observable<Design> {
//     const newDesign: Design = {
//       ...design,
//       id: `des${this.designs.length + 1}_${Date.now()}`,
//     };
//     this.designs.push(newDesign);
//     return of(JSON.parse(JSON.stringify(newDesign)));
//   }

//   updateDesign(designToUpdate: Design): Observable<Design> {
//     const index = this.designs.findIndex(d => d.id === designToUpdate.id);
//     if (index !== -1) {
//       this.designs[index] = designToUpdate;
//     }
//     return of(JSON.parse(JSON.stringify(designToUpdate)));
//   }

//   deleteDesign(designId: string): Observable<void> {
//     this.designs = this.designs.filter(d => d.id !== designId);
//     return of(undefined);
//   }
// }
import { Injectable, inject } from '@angular/core';
import {
  Firestore,
  collection,
  doc,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  limit,
  startAfter,
  QueryDocumentSnapshot,
  serverTimestamp,
} from '@angular/fire/firestore';
import { getDoc, getDocs, runTransaction } from './firestore-reads';
import { syncPageSize } from './firestore-pagination.util';
import { Storage, ref, uploadBytes, getDownloadURL, deleteObject } from '@angular/fire/storage';
import { firstValueFrom, Observable } from 'rxjs';
import type { Design, SizePrice } from '../models/design.model';
import { InventoryService } from './inventory.service';
import { SyncedCollectionCache, byCreatedAtDesc } from './synced-collection-cache.util';

@Injectable({ providedIn: 'root' })
export class DesignService {

    private firestore = inject(Firestore);
    private storage = inject(Storage);
    private inventoryService = inject(InventoryService);
    private designRef = collection(this.firestore, 'designs');

    // Master data, invalidated on write.
    // Synced via updatedAt delta queries (SyncedCollectionCache) — the
    // catalog is downloaded once per device, then only edited designs are
    // re-read. No orderBy (see getDesigns) — sorted client-side instead.
    private readonly designsCache = new SyncedCollectionCache<Design>({
        storageKey: 'designs',
        collectionRef: this.designRef,
        constraints: [],
        mapDoc: (d) => ({ ...d.data(), id: d.id } as Design),
        compare: byCreatedAtDesc,
    });

    // Page size for each individual Firestore request, NOT a cap on total
    // records returned — getDesigns() pages through with startAfter() until a
    // page comes back short, so the full collection is always returned no
    // matter how large it grows (a prior fixed limit() here silently
    // truncated the list once the collection passed that count). Each page is
    // an awaited round trip before the next starts. Shared with
    // fetchAllDocs() — large pages get the Listen stream dropped (see
    // firestore-pagination.util.ts DEFAULT_PAGE_SIZE).
    private static readonly PAGE_SIZE = syncPageSize();

    // 🔹 GET ALL DESIGNS (cached one-time read)
    // No `orderBy('createdAt')` on the query itself: Firestore silently drops any
    // document missing that field from an orderBy'd result, which was hiding
    // designs created without a createdAt (e.g. from before that field existed)
    // from every screen, including this export. Sort client-side instead — the
    // full list is already loaded into memory for client-side search/filter.
    getDesigns(): Observable<Design[]> {
        return this.designsCache.get$();
    }

    private async fetchAllDesigns(): Promise<Design[]> {
        const results: Design[] = [];
        let cursor: QueryDocumentSnapshot | undefined;

        while (true) {
            const constraints = cursor
                ? [limit(DesignService.PAGE_SIZE), startAfter(cursor)]
                : [limit(DesignService.PAGE_SIZE)];
            const snap = await getDocs(query(this.designRef, ...constraints));

            // Spread order matters: the real document ID must win over any stray
            // `id` field that ended up inside the document's own data (see the
            // id-stripping note on createDesign/updateDesign below).
            results.push(...snap.docs.map((d) => ({ ...d.data(), id: d.id } as Design)));

            if (snap.docs.length < DesignService.PAGE_SIZE) break;
            cursor = snap.docs[snap.docs.length - 1];
        }

        return results.sort((a, b) => this.toMillis(b.createdAt) - this.toMillis(a.createdAt));
    }

    private toMillis(value: any): number {
        if (value?.toMillis) return value.toMillis();
        if (value?.seconds != null) return value.seconds * 1000;
        if (value) {
            const parsed = new Date(value);
            if (!isNaN(parsed.getTime())) return parsed.getTime();
        }
        return 0;
    }

    private invalidateCache(): void {
        this.designsCache.invalidate();
    }

    /**
     * Makes the next getDesigns() run a delta sync (only designs changed since
     * this device's last sync, plus a count() check) instead of reusing the
     * list already loaded in this session. For screens whose figures depend on
     * prices edited on another device (e.g. stock value from costPrice).
     */
    markStale(): void {
        this.designsCache.invalidate();
    }

    /**
     * Updates per-size prices by BARCODE — the bulk "update existing" path for
     * Design Master price columns (CostPrice / MRP / WSP Excel update). Only the
     * fields present in each entry are changed; everything else on the design
     * is left as stored. Each design is read-modify-written inside its own
     * transaction so a concurrent edit of another size isn't lost.
     * Returns the number of sizes changed and barcodes not found.
     */
    async updateSizePricesByBarcode(
        updates: Array<{ barcode: string; costPrice?: number; price?: number; WSP?: number }>
    ): Promise<{ sizesUpdated: number; designsUpdated: number; notFound: string[]; failed: { styleNo: string; reason: string }[] }> {
        // Delta-sync first so designs created on another device are matched too.
        this.invalidateCache();
        const designs = await firstValueFrom(this.getDesigns());
        const byBarcode = new Map<string, Design>();
        for (const d of designs) {
            for (const s of d.sizes ?? []) {
                const bc = String(s.BARCODE ?? '').trim();
                if (bc && d.id) byBarcode.set(bc, d);
            }
        }

        const perDesign = new Map<string, { design: Design; changes: Map<string, { costPrice?: number; price?: number; WSP?: number }> }>();
        const notFound: string[] = [];
        for (const u of updates) {
            const bc = String(u.barcode ?? '').trim();
            const design = byBarcode.get(bc);
            if (!design) { notFound.push(bc); continue; }
            let entry = perDesign.get(design.id!);
            if (!entry) { entry = { design, changes: new Map() }; perDesign.set(design.id!, entry); }
            entry.changes.set(bc, { ...(entry.changes.get(bc) ?? {}), ...pickDefined(u) });
        }

        let sizesUpdated = 0;
        let designsUpdated = 0;
        const failed: { styleNo: string; reason: string }[] = [];
        const changedCosts = new Map<string, number>();
        for (const [designId, { design, changes }] of perDesign) {
            const localCosts = new Map<string, number>();
            try {
                const changed = await this.patchSizesInTransaction(designId, (size) => {
                    const c = changes.get(String(size.BARCODE ?? '').trim());
                    if (!c) return null;
                    const next: SizePrice = { ...size, ...c };
                    if (c.costPrice !== undefined && Number(c.costPrice) !== Number(size.costPrice ?? 0)) {
                        localCosts.set(String(size.BARCODE ?? '').trim(), Number(c.costPrice));
                    }
                    const same = Number(next.costPrice ?? 0) === Number(size.costPrice ?? 0)
                        && Number(next.price) === Number(size.price) && Number(next.WSP) === Number(size.WSP);
                    return same ? null : next;
                });
                if (changed > 0) { sizesUpdated += changed; designsUpdated++; }
                localCosts.forEach((cost, bc) => changedCosts.set(bc, cost));
            } catch (err: any) {
                failed.push({ styleNo: design.styleNo, reason: err?.message ?? 'Unknown error' });
            }
        }
        if (designsUpdated > 0) this.invalidateCache();
        await this.pushCostPricesToInventory([...changedCosts].map(([barcode, costPrice]) => ({ barcode, costPrice })));
        return { sizesUpdated, designsUpdated, notFound, failed };
    }

    /**
     * Sets costPrice on design sizes that have none yet (missing or 0) — used
     * after a GRN approval so a cost entered on Goods Inward reaches Design
     * Master when the master had no cost. Never overwrites an existing cost.
     */
    async fillMissingCostPrices(entries: Array<{ designId: string; barcode: string; costPrice: number }>): Promise<number> {
        const byDesign = new Map<string, Map<string, number>>();
        for (const e of entries) {
            if (!e.designId || !(e.costPrice > 0)) continue;
            const m = byDesign.get(e.designId) ?? new Map<string, number>();
            m.set(String(e.barcode ?? '').trim(), e.costPrice);
            byDesign.set(e.designId, m);
        }
        let filled = 0;
        for (const [designId, costs] of byDesign) {
            filled += await this.patchSizesInTransaction(designId, (size) => {
                const cost = costs.get(String(size.BARCODE ?? '').trim());
                if (cost == null || (Number(size.costPrice) || 0) > 0) return null;
                return { ...size, costPrice: cost };
            });
        }
        if (filled > 0) this.invalidateCache();
        return filled;
    }

    /** Re-reads one design live and rewrites its sizes[] where `patch` returns a replacement. Returns the count of sizes changed. */
    private async patchSizesInTransaction(designId: string, patch: (size: SizePrice) => SizePrice | null): Promise<number> {
        const designDoc = doc(this.firestore, `designs/${designId}`);
        return runTransaction(this.firestore, async (tx) => {
            const snap = await tx.get(designDoc);
            if (!snap.exists()) return 0;
            const sizes = ((snap.data() as Design).sizes ?? []) as SizePrice[];
            let changed = 0;
            const nextSizes = sizes.map((s) => {
                const next = patch(s);
                if (!next) return s;
                changed++;
                return next;
            });
            if (changed > 0) tx.update(designDoc, { sizes: nextSizes, updatedAt: serverTimestamp() });
            return changed;
        });
    }

    // 🔹 CREATE DESIGN (no id) — returns the new document's id
    async createDesign(
        design: Omit<Design, 'id'>
    ): Promise<string> {
        // Never persist `id` as a data field — it's redundant with the doc path and,
        // if it ever drifts from the real doc id, silently redirects future reads/
        // writes to the wrong document (see fetchAllDesigns).
        const { id, ...data } = design as Design;
        const docRef = await addDoc(this.designRef, {
        ...data,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
        });
        this.invalidateCache();
        await this.pushCostPricesToInventory(costEntries(data.sizes));
        return docRef.id;
    }

    // 🔹 UPDATE DESIGN (id required)
    async updateDesign(design: Design): Promise<void> {
        if (!design.id) return;

        const { id, ...data } = design;
        const designDoc = doc(this.firestore, `designs/${id}`);
        // Stored cost per barcode BEFORE this save — only sizes whose cost
        // actually changed are pushed to inventory, so re-saving a design for an
        // unrelated edit doesn't overwrite a cost entered on a later GRN.
        let before = new Map<string, number>();
        try {
            const snap = await getDoc(designDoc);
            before = new Map(costEntries((snap.data() as Design | undefined)?.sizes).map((e) => [e.barcode, e.costPrice] as const));
        } catch {
            // Unknown previous state — push every cost (same result as a changed cost).
        }
        await updateDoc(designDoc, {
        ...data,
        updatedAt: serverTimestamp()
        });
        this.invalidateCache();
        await this.pushCostPricesToInventory(costEntries(data.sizes).filter((e) => before.get(e.barcode) !== e.costPrice));
    }

    // Best-effort: the design itself is already saved. Keeps inventory.costPrice
    // (what stock-value reports read first) equal to the latest cost set in
    // Design Master — see InventoryService.applyCostPrices.
    private async pushCostPricesToInventory(entries: Array<{ barcode: string; costPrice: number }>): Promise<void> {
        if (!entries.length) return;
        try {
            await this.inventoryService.applyCostPrices(entries);
        } catch (err) {
            console.warn('Design saved, but cost prices could not be copied to inventory:', err);
        }
    }

    // 🔹 UPDATE JUST THE IMAGE URL — used after an image upload completes so a slow
    // or failing Storage upload never blocks/loses the rest of the design's details.
    async updateDesignImageUrl(designId: string, imageUrl: string): Promise<void> {
        const designDoc = doc(this.firestore, `designs/${designId}`);
        await updateDoc(designDoc, { imageUrl, updatedAt: serverTimestamp() });
        this.invalidateCache();
    }

    // 🔹 DELETE DESIGN
    async deleteDesign(designId: string): Promise<void> {
        const designDoc = doc(this.firestore, `designs/${designId}`);
        await deleteDoc(designDoc);
        this.designsCache.removeOne(designId);
        this.invalidateCache();
    }

    // 🔹 UPLOAD DESIGN IMAGE — returns the public download URL to store on the Design doc
    async uploadDesignImage(file: File): Promise<string> {
        const path = `design-images/${Date.now()}_${file.name}`;
        const storageRef = ref(this.storage, path);
        await uploadBytes(storageRef, file);
        return getDownloadURL(storageRef);
    }

    async deleteDesignImage(imageUrl: string): Promise<void> {
        try {
            await deleteObject(ref(this.storage, imageUrl));
        } catch {
            // Ignore failures (e.g. already deleted or URL isn't a Storage ref) — non-critical cleanup.
        }
    }

    // Barcode → Design/Size lookup — the single source of truth for barcode
    // identity during Pick List scanning (see PickListService.processScan /
    // processPartyScan and PickListComponent.computeOrderLines). BARCODE lives
    // nested per-size inside each Design's `sizes[]`, so Firestore can't query
    // it directly (no querying a sub-field inside an array of maps) — this is
    // a client-side scan over the same cached list every other Design Master
    // read already uses. Inventory must NOT be used for this lookup: a
    // barcode is valid the moment it's defined here, regardless of whether an
    // `inventory` document (i.e. stock) exists for it yet.
    async findDesignSizeByBarcode(barcode: string): Promise<{ design: Design; sizeEntry: SizePrice } | null> {
        const trimmed = String(barcode ?? '').trim();
        if (!trimmed) return null;
        const designs = await firstValueFrom(this.getDesigns());
        for (const design of designs) {
            const sizeEntry = (design.sizes ?? []).find((s) => String(s.BARCODE ?? '').trim() === trimmed);
            if (sizeEntry) return { design, sizeEntry };
        }
        return null;
    }

    // Barcode → MRP (SizePrice.price) for every barcode in the catalog, in one
    // shot — Design Master is the single source of truth for MRP (see
    // findDesignSizeByBarcode above); Inventory's own `price` field is only a
    // snapshot copied in at GRN time and goes stale the moment Design
    // Master's MRP is edited afterward without a new GRN, so callers that
    // need "the current MRP" (Packing List print/DC, not GRN receiving)
    // must resolve it from here instead of from an inventory doc.
    //
    // Billing-critical: the shared cache degrades to an empty/stale list when
    // a Firestore load fails (see PersistentCollectionCache), which here
    // silently produced an all-₹0 DC/Invoice. An empty catalog is never
    // valid for pricing, so re-fetch directly (throws on failure) instead of
    // returning an empty map.
    async getMrpByBarcodeMap(): Promise<Map<string, number>> {
        let designs = await firstValueFrom(this.getDesigns());
        if (designs.length === 0) {
            this.invalidateCache();
            designs = await this.fetchAllDesigns();
            if (designs.length === 0) {
                throw new Error('Design Master could not be loaded (0 designs returned), so MRP cannot be resolved. Please check your connection and try again.');
            }
        }
        const map = new Map<string, number>();
        for (const design of designs) {
            for (const sizeEntry of design.sizes ?? []) {
                const barcode = String(sizeEntry.BARCODE ?? '').trim();
                if (barcode) map.set(barcode, Number(sizeEntry.price) || 0);
            }
        }
        return map;
    }

    // Barcode -> full SizePrice entry (MRP, WSP, fabric, sleeve type, etc.),
    // for exports that need more than just MRP (see getMrpByBarcodeMap
    // above) — e.g. the PT File export, which needs WSP and
    // FabricDescription per barcode alongside MRP.
    async getSizeEntryByBarcodeMap(): Promise<Map<string, SizePrice>> {
        const designs = await firstValueFrom(this.getDesigns());
        const map = new Map<string, SizePrice>();
        for (const design of designs) {
            for (const sizeEntry of design.sizes ?? []) {
                const barcode = String(sizeEntry.BARCODE ?? '').trim();
                if (barcode) map.set(barcode, sizeEntry);
            }
        }
        return map;
    }

    // Fallback join key for Packing List lines missing a barcode — matches
    // the same Design/size a barcode lookup would, by styleNo+color+size.
    async getSizeEntryByStyleColorSizeMap(): Promise<Map<string, SizePrice>> {
        const designs = await firstValueFrom(this.getDesigns());
        const map = new Map<string, SizePrice>();
        for (const design of designs) {
            for (const sizeEntry of design.sizes ?? []) {
                const key = `${design.styleNo ?? ''}|${design.color ?? ''}|${sizeEntry.size ?? ''}`;
                map.set(key, sizeEntry);
            }
        }
        return map;
    }

    async findDesignByStyleNo(styleNo: string): Promise<Design | null> {
        const q = query(
            collection(this.firestore, 'designs'),
            where('BARCODE', '==', styleNo),
            limit(1)
        );

        const snap = await getDocs(q);
        return snap.empty ? null : ({ ...snap.docs[0].data(), id: snap.docs[0].id } as Design);
    }
}

function pickDefined<T extends object>(obj: T): Partial<T> {
    const out: Partial<T> = {};
    for (const [k, v] of Object.entries(obj)) {
        if (k !== 'barcode' && v !== undefined && v !== null && !Number.isNaN(v)) (out as any)[k] = v;
    }
    return out;
}

function costEntries(sizes: SizePrice[] | undefined): Array<{ barcode: string; costPrice: number }> {
    return (sizes ?? [])
        .map((s) => ({ barcode: String(s.BARCODE ?? '').trim(), costPrice: Number(s.costPrice) || 0 }))
        .filter((e) => e.barcode && e.costPrice > 0);
}
