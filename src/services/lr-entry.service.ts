import { Injectable, inject } from '@angular/core';
import {
  Firestore,
  collection,
  doc,
  orderBy,
  serverTimestamp,
  setDoc,
} from '@angular/fire/firestore';
import { getDoc, runTransaction } from './firestore-reads';
import { Observable } from 'rxjs';
import { LrEntry } from '../models/lr-entry.model';
import { SyncedCollectionCache, byCreatedAtDesc } from './synced-collection-cache.util';
import { InvoiceService } from './invoice.service';
import { Invoice } from '../models/invoice.model';
import { lrInvoicePatch } from './einvoice-ewb.engine';

@Injectable({ providedIn: 'root' })
export class LrEntryService {
  private firestore = inject(Firestore);
  // Mapping/unmapping writes straight to invoices/{id} without going through
  // InvoiceService — same reasoning as EInvoiceService: must invalidate its
  // cache too or the Invoice screen keeps showing the pre-mapping lrEntryId.
  private invoiceService = inject(InvoiceService);
  private lrRef = collection(this.firestore, 'lrEntries');

  // Synced via updatedAt delta queries (SyncedCollectionCache) — see there.
  private readonly lrEntriesCache = new SyncedCollectionCache<LrEntry>({
    storageKey: 'lrEntries',
    collectionRef: this.lrRef,
    constraints: [orderBy('createdAt', 'desc')],
    requiredField: 'createdAt',
    mapDoc: (d) => this.normalize({ id: d.id, ...d.data() }),
    compare: byCreatedAtDesc,
  });

  invalidateCache(): void {
    this.lrEntriesCache.invalidate();
  }

  getLrEntries(): Observable<LrEntry[]> {
    return this.lrEntriesCache.get$();
  }

  // Called once per dispatch, from PackingListComponent.generateAndPrintDC —
  // only when the user actually entered an LR No. (self/door delivery has no
  // LR, so this is never forced). invoiceIds/invoiceNos always start empty;
  // they're populated later via mapInvoiceToLrEntry from the Invoice screen.
  async createLrEntry(
    input: Omit<LrEntry, 'id' | 'invoiceIds' | 'invoiceNos' | 'createdAt' | 'updatedAt'>
  ): Promise<LrEntry> {
    const docRef = doc(this.lrRef);
    const data = this.stripUndefined({
      ...input,
      invoiceIds: [],
      invoiceNos: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(docRef, data);
    this.invalidateCache();
    return this.normalize({ id: docRef.id, ...data });
  }

  // Maps (or re-maps) one invoice to an LR Entry — strictly one LR <-> one
  // invoice, so this rejects mapping onto an LR that's already mapped to a
  // different invoice. Runs as a transaction so switching from LR A to LR B
  // atomically drops it from A's invoiceIds and adds it to B's, and two
  // rapid clicks can't add the same invoice twice or double-book an LR.
  //
  // Validates the LR Entry's transporter actually matches the invoice's
  // Transport before mapping — the Invoice screen's picker already only
  // *offers* matching LR Entries, but this re-checks server-side-equivalent
  // (a Firestore transaction, this app's "backend") so a stale/cached list
  // can't slip an incorrect mapping through.
  async mapInvoiceToLrEntry(
    invoice: { id: string; invoiceNo: string; transport?: string; lrEntryId?: string },
    lrEntry: LrEntry
  ): Promise<void> {
    if (!lrEntry.id) throw new Error('Invalid LR Entry.');
    if (invoice.lrEntryId === lrEntry.id) return; // already mapped — no-op, not an error

    const invoiceTransport = (invoice.transport || '').trim().toLowerCase();
    const lrTransport = (lrEntry.transport || '').trim().toLowerCase();
    if (!invoiceTransport || invoiceTransport !== lrTransport) {
      throw new Error('This LR Entry\'s Transport does not match the invoice\'s Transport.');
    }

    const invoiceRef = doc(this.firestore, 'invoices', invoice.id);
    const newLrRef = doc(this.lrRef, lrEntry.id);
    const oldLrRef = invoice.lrEntryId ? doc(this.lrRef, invoice.lrEntryId) : null;

    await runTransaction(this.firestore, async (tx) => {
      const newLrSnap = await tx.get(newLrRef);
      if (!newLrSnap.exists()) throw new Error('lr_not_found');
      const oldLrSnap = oldLrRef ? await tx.get(oldLrRef) : null;

      const newLrData: any = newLrSnap.data();
      const newInvoiceIds: string[] = Array.isArray(newLrData?.invoiceIds) ? newLrData.invoiceIds : [];
      const newInvoiceNos: string[] = Array.isArray(newLrData?.invoiceNos) ? newLrData.invoiceNos : [];
      if (newInvoiceIds.length > 0 && !newInvoiceIds.includes(invoice.id)) {
        throw new Error('This LR Entry is already mapped to another invoice.');
      }
      if (!newInvoiceIds.includes(invoice.id)) {
        tx.update(newLrRef, {
          invoiceIds: [...newInvoiceIds, invoice.id],
          invoiceNos: [...new Set([...newInvoiceNos, invoice.invoiceNo])],
          updatedAt: serverTimestamp(),
        });
      }

      if (oldLrSnap?.exists()) {
        const oldData: any = oldLrSnap.data();
        const oldInvoiceIds: string[] = Array.isArray(oldData?.invoiceIds) ? oldData.invoiceIds : [];
        const oldInvoiceNos: string[] = Array.isArray(oldData?.invoiceNos) ? oldData.invoiceNos : [];
        tx.update(oldLrRef!, {
          invoiceIds: oldInvoiceIds.filter((id) => id !== invoice.id),
          invoiceNos: oldInvoiceNos.filter((no) => no !== invoice.invoiceNo),
          updatedAt: serverTimestamp(),
        });
      }

      // LR No./Date plus Vehicle No. and Shipment Date (= LR Date) — the
      // Invoice view and print read these straight off the invoice, so
      // copying only lrNo/lrDate left the printed Vehicle No./Shipment Date
      // at whatever Transport Details had (usually blank).
      const lrPatch = lrInvoicePatch(
        { lrNo: newLrData?.lrNo ?? lrEntry.lrNo, lrDate: newLrData?.lrDate ?? lrEntry.lrDate, vehicleNo: newLrData?.vehicleNo ?? lrEntry.vehicleNo },
        {},
      );
      tx.update(invoiceRef, {
        ...lrPatch,
        lrEntryId: lrEntry.id,
        lrNo: newLrData?.lrNo ?? lrEntry.lrNo,
        lrDate: newLrData?.lrDate ?? lrEntry.lrDate ?? null,
        updatedAt: serverTimestamp(),
      });
    });

    this.invalidateCache();
    this.invoiceService.invalidateCache();
  }

  async unmapInvoiceFromLrEntry(invoice: { id: string; invoiceNo: string; lrEntryId?: string }): Promise<void> {
    if (!invoice.lrEntryId) return;
    const invoiceRef = doc(this.firestore, 'invoices', invoice.id);
    const lrRef = doc(this.lrRef, invoice.lrEntryId);

    await runTransaction(this.firestore, async (tx) => {
      const lrSnap = await tx.get(lrRef);
      if (lrSnap.exists()) {
        const data: any = lrSnap.data();
        const invoiceIds: string[] = Array.isArray(data?.invoiceIds) ? data.invoiceIds : [];
        const invoiceNos: string[] = Array.isArray(data?.invoiceNos) ? data.invoiceNos : [];
        tx.update(lrRef, {
          invoiceIds: invoiceIds.filter((id) => id !== invoice.id),
          invoiceNos: invoiceNos.filter((no) => no !== invoice.invoiceNo),
          updatedAt: serverTimestamp(),
        });
      }
      tx.update(invoiceRef, {
        lrEntryId: null,
        lrNo: null,
        lrDate: null,
        updatedAt: serverTimestamp(),
      });
    });

    this.invalidateCache();
    this.invoiceService.invalidateCache();
  }

  async getLrEntryByIdOnce(id: string): Promise<LrEntry | null> {
    const snap = await getDoc(doc(this.lrRef, id));
    if (!snap.exists()) return null;
    return this.normalize({ id: snap.id, ...snap.data() });
  }

  // Edits an LR Entry's own details (LR No./Date/Vehicle No.) and, in the
  // same transaction, re-copies them onto every invoice mapped to it — the
  // invoice carries a denormalized copy (lrNo/lrDate/vehicleNo/shipmentDate)
  // for the list/view/print, so an LR edit that stopped at the lrEntries doc
  // never reached the Invoice view or print. Returns the saved entry and the
  // per-invoice patches so the caller can update its in-memory lists.
  async updateLrEntry(
    id: string,
    changes: { lrNo: string; lrDate: Date | null; vehicleNo?: string }
  ): Promise<{ lrEntry: LrEntry; invoicePatches: Map<string, Partial<Invoice>> }> {
    const lrNo = changes.lrNo.trim();
    if (!lrNo) throw new Error('LR No. is required.');
    const vehicleNo = (changes.vehicleNo || '').trim().toUpperCase();
    const lrRef = doc(this.lrRef, id);
    const invoicePatches = new Map<string, Partial<Invoice>>();

    const saved = await runTransaction(this.firestore, async (tx) => {
      const lrSnap = await tx.get(lrRef);
      if (!lrSnap.exists()) throw new Error('LR Entry not found — it may have been deleted.');
      const data: any = lrSnap.data();
      const invoiceIds: string[] = Array.isArray(data?.invoiceIds) ? data.invoiceIds : [];
      // Reads first (Firestore transactions require all reads before writes).
      const invoiceSnaps = await Promise.all(invoiceIds.map((invId) => tx.get(doc(this.firestore, 'invoices', invId))));

      const lrDate = changes.lrDate ?? data?.lrDate ?? null;
      tx.update(lrRef, {
        lrNo,
        lrDate,
        // Firestore rejects undefined — null clears a removed vehicle.
        vehicleNo: vehicleNo || null,
        updatedAt: serverTimestamp(),
      });

      for (const snap of invoiceSnaps) {
        if (!snap.exists()) continue;
        const inv: any = snap.data();
        if (inv?.lrEntryId !== id) continue; // reverse index drifted — don't touch an invoice now on another LR
        const patch: Partial<Invoice> = { ...lrInvoicePatch({ lrNo, lrDate, vehicleNo }, {}), lrNo, lrDate };
        tx.update(snap.ref, { ...patch, updatedAt: serverTimestamp() });
        invoicePatches.set(snap.id, patch);
      }
      return { ...data, id, lrNo, lrDate, vehicleNo: vehicleNo || undefined };
    });

    this.invalidateCache();
    this.invoiceService.invalidateCache();
    return { lrEntry: this.normalize(saved), invoicePatches };
  }

  // Re-reads the invoice's mapped LR Entry and, when the invoice's copy of
  // its details is stale (LR edited after mapping, or mapped before Vehicle
  // No./Shipment Date were copied across), persists and returns the fresh
  // values. Called before view/print so they always show the live LR.
  // Best-effort: on a read/write failure the stored invoice is returned.
  async syncInvoiceFromLrEntry(invoice: Invoice): Promise<Invoice> {
    if (!invoice.id || !invoice.lrEntryId) return invoice;
    try {
      const lr = await this.getLrEntryByIdOnce(invoice.lrEntryId);
      if (!lr) return invoice;
      const patch = lrInvoicePatch(lr, invoice) as Partial<Invoice>;
      if (!Object.keys(patch).length) return invoice;
      const refreshed: Invoice = { ...invoice, ...patch };
      try {
        await this.invoiceService.updateInvoice(invoice.id, patch);
      } catch (err) {
        console.warn(`LR sync for ${invoice.invoiceNo} not saved — showing the live LR details anyway`, err);
      }
      return refreshed;
    } catch (err) {
      console.warn(`LR sync skipped for ${invoice.invoiceNo}`, err);
      return invoice;
    }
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

  private normalize(raw: any): LrEntry {
    return {
      id: raw?.id,
      lrNo: String(raw?.lrNo ?? ''),
      lrDate: raw?.lrDate,
      transport: String(raw?.transport ?? ''),
      transportId: raw?.transportId ? String(raw.transportId) : undefined,
      vehicleNo: raw?.vehicleNo ? String(raw.vehicleNo) : undefined,
      packingListId: String(raw?.packingListId ?? ''),
      packingListNo: String(raw?.packingListNo ?? ''),
      dcId: String(raw?.dcId ?? ''),
      dcNo: String(raw?.dcNo ?? ''),
      clientId: String(raw?.clientId ?? ''),
      clientName: String(raw?.clientName ?? ''),
      invoiceIds: Array.isArray(raw?.invoiceIds) ? raw.invoiceIds.map((s: any) => String(s)) : [],
      invoiceNos: Array.isArray(raw?.invoiceNos) ? raw.invoiceNos.map((s: any) => String(s)) : [],
      createdAt: raw?.createdAt,
      updatedAt: raw?.updatedAt,
    };
  }
}
