// Unit tests for src/services/sales-return.engine.ts.
// Run: npm run test:sales-return   (Node ≥ 22.18 runs the .ts engine directly via type stripping)
//
// FakeStore mimics the Firestore transaction semantics the engine relies on —
// buffered all-or-nothing commits, optimistic-concurrency retries, update() on a
// missing doc fails, increment() — same as stock-adjustment.engine.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SalesReturnError, billLineKey, billedLines, buildBillRows, cancelReturn, isPriceEdited, makeCustomerLine, makeLine, paths, postReturn,
  resolvePricing, returnNetAmount, rowRef, saveDraft, scanLineKey, summarizeLines, validateDraft,
} from '../../src/services/sales-return.engine.ts';

const INC = Symbol('inc');

class FakeStore {
  constructor() {
    this.docs = new Map(); // path -> { data, v }
    this.clock = 1_000_000;
    this.beforeCommit = null;
  }
  put(path, data) { this.docs.set(path, { data: structuredClone(data), v: (this.docs.get(path)?.v ?? 0) + 1 }); }
  read(path) { return this.docs.get(path)?.data ?? null; }
  serverTime() { return { ts: this.clock }; }
  increment(n) { return { [INC]: n }; }

  async runTransaction(fn) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const readVersions = new Map();
      const writes = [];
      const tx = {
        get: async (p) => {
          await Promise.resolve(); // yield, so concurrent transactions really interleave
          const d = this.docs.get(p);
          readVersions.set(p, d?.v ?? 0);
          return d ? structuredClone(d.data) : null;
        },
        set: (p, data) => writes.push(['set', p, data]),
        update: (p, data) => writes.push(['update', p, data]),
      };
      const result = await fn(tx);
      this.beforeCommit?.(writes);
      const conflict = [...readVersions].some(([p, v]) => (this.docs.get(p)?.v ?? 0) !== v);
      if (conflict) continue;
      this.commit(writes);
      return result;
    }
    throw new Error('Transaction failed: too much contention');
  }

  commit(writes) {
    const next = new Map(this.docs);
    for (const [op, p, data] of writes) {
      const prev = next.get(p);
      if (op === 'update' && !prev) throw new Error(`NOT_FOUND: no document to update: ${p}`);
      const base = op === 'set' ? {} : structuredClone(prev.data);
      for (const [key, value] of Object.entries(data)) {
        base[key] = value && typeof value === 'object' && INC in value ? (Number(base[key]) || 0) + value[INC] : structuredClone(value);
      }
      next.set(p, { data: base, v: (prev?.v ?? 0) + 1 });
    }
    this.docs = next;
  }
}

// ── fixtures ─────────────────────────────────────────────────────────────────
// DC-1: shirt (2 sizes, MRP 800 / 850), trouser. Invoice INV-A bills DC-1 in full.
// DC-2 delivered in parts: INV-B bills a partial delivery of it.
const dc1 = {
  items: [
    { partName: 'Shirt', styleNo: 'S1', color: 'Blue', sizeQty: { M: 10, L: 5 }, total: 15, mrp: 800, mrpBySize: { M: 800, L: 850 }, price: 640 },
    { partName: 'Trouser', styleNo: 'T1', color: 'Black', sleeveType: '', sizeQty: { '32': 4 }, total: 4, mrp: 1000, price: 800 },
  ],
};
const dc2 = { items: [{ partName: 'Shirt', styleNo: 'S1', color: 'Blue', sizeQty: { M: 20 }, total: 20, mrp: 800, price: 640 }] };
const invA = {
  id: 'A', invoiceNo: 'INV-A', clientId: 'C1', clientName: 'Acme', dcId: 'DC1', dcIds: ['DC1'],
  discountPct: 10, cgstRate: 2.5, sgstRate: 2.5, igstRate: 0,
  items: [{ styleNo: 'S1', mrp: 800, price: 600 }, { styleNo: 'S1', mrp: 850, price: 640 }, { styleNo: 'T1', mrp: 1000, price: 800 }],
};
const invB = {
  id: 'B', invoiceNo: 'INV-B', clientId: 'C1', clientName: 'Acme', dcId: 'DC2', dcIds: ['DC2'],
  discountPct: 0, cgstRate: 0, sgstRate: 0, igstRate: 5,
  deliveryItems: [{ ...dc2.items[0], itemIndex: 0, sizeQty: { M: 6 }, total: 6 }],
  items: [{ styleNo: 'S1', mrp: 800, price: 640 }],
};
const invOther = { ...invB, id: 'X', invoiceNo: 'INV-X', clientId: 'C2', clientName: 'Other' };

const INVENTORY = { 'S1|BLUE||M': 'invS1M', 'S1|BLUE||L': 'invS1L', 'T1|BLACK||32': 'invT1' };
const resolve = (styleNo, color, sleeve, size) => {
  const id = INVENTORY[`${styleNo}|${color}|${sleeve ?? ''}|${size}`.toUpperCase()];
  return id ? { id, barcode: `BC-${id}` } : null;
};

function seed() {
  const s = new FakeStore();
  s.put(paths.invoice('A'), invA);
  s.put(paths.invoice('B'), invB);
  s.put(paths.invoice('X'), invOther);
  s.put(paths.dc('DC1'), dc1);
  s.put(paths.dc('DC2'), dc2);
  for (const id of Object.values(INVENTORY)) s.put(paths.inventory(id), { currentStock: 2 });
  return s;
}

const dcs = new Map([['DC1', dc1], ['DC2', dc2]]);
const rowsOf = (invoice, returned) => buildBillRows(invoice, dcs, returned, resolve).rows;
const row = (rows, styleNo, size) => rows.find((r) => r.styleNo === styleNo && r.size === size);

function input(lines, mode = 'multiple') {
  return { mode, returnDate: '2026-10-24', clientId: 'C1', clientName: 'Acme', lines, ...(mode === 'customer' ? { taxRate: 5, isInterState: false } : {}) };
}
const stock = (s, id) => s.read(paths.inventory(id)).currentStock;
const damage = (s, id) => s.read(paths.damage(id))?.qty ?? 0;
const returned = (s, invId) => s.read(paths.ledger(invId))?.returned ?? {};

async function draft(s, id, lines, mode) {
  return saveDraft(s, { id, input: input(lines, mode), user: 'ravi', fyCode: '2627' });
}

// ═════════════════════════════════════════════════════════════════════════════
test('billedLines: full invoice reads its DC per size; partial invoice uses only deliveryItems', () => {
  const full = billedLines(invA, dcs);
  assert.deepEqual(full.lines.map((l) => [l.lineKey, l.qty]), [
    [billLineKey('DC1', 0, 'M'), 10], [billLineKey('DC1', 0, 'L'), 5], [billLineKey('DC1', 1, '32'), 4],
  ]);
  const partial = billedLines(invB, new Map()); // needs no DC doc at all
  assert.deepEqual(partial.lines.map((l) => [l.lineKey, l.qty]), [[billLineKey('DC2', 0, 'M'), 6]]);
  assert.deepEqual(billedLines(invA, new Map()).missingDcIds, ['DC1']);
});

test('buildBillRows: billed price per MRP, previously returned and eligible qty, inventory match', () => {
  const rows = rowsOf(invA, { [billLineKey('DC1', 0, 'M')]: 3 });
  const m = row(rows, 'S1', 'M');
  assert.equal(m.price, 600);
  assert.equal(row(rows, 'S1', 'L').price, 640);
  assert.equal(row(rows, 'S1', 'L').mrp, 850);
  assert.deepEqual([m.soldQty, m.returnedQty, m.eligibleQty], [10, 3, 7]);
  assert.equal(m.inventoryId, 'invS1M');
  assert.equal(m.barcode, 'BC-invS1M');
});

test('makeLine values the return at the invoice discount and GST rates', () => {
  const line = makeLine(row(rowsOf(invA), 'S1', 'M'), invA, 'Fresh', 2, ' Rack A ');
  assert.equal(line.taxableValue, 1080);  // 2 × 600 − 10%
  assert.equal(line.taxAmount, 54);       // 5% GST
  assert.equal(line.totalAmount, 1134);
  assert.equal(line.location, 'Rack A');
  const t = summarizeLines([line, makeLine(row(rowsOf(invA), 'T1', '32'), invA, 'Damage', 1, '')]);
  assert.deepEqual([t.qty, t.freshQty, t.damageQty], [3, 2, 1]);
});

test('validateDraft: excess qty (fresh+damage combined), bad qty, duplicates, single-bill mode, unmatched inventory', () => {
  const rows = rowsOf(invA, { [billLineKey('DC1', 0, 'M')]: 8 });
  const byRef = new Map(rows.map((r) => [rowRef(r.invoiceId, r.lineKey), r]));
  const m = row(rows, 'S1', 'M');
  const ok = validateDraft(input([makeLine(m, invA, 'Fresh', 1, ''), makeLine(m, invA, 'Damage', 1, '')]), byRef);
  assert.deepEqual(ok, []);
  const over = validateDraft(input([makeLine(m, invA, 'Fresh', 2, ''), makeLine(m, invA, 'Damage', 1, '')]), byRef);
  assert.match(over.join(), /returning 3, but only 2 of 10 sold can still be returned \(8 already returned\)/);
  assert.match(validateDraft(input([{ ...makeLine(m, invA, 'Fresh', 1, ''), qty: 1.5 }])).join(), /whole number/);
  assert.match(validateDraft(input([makeLine(m, invA, 'Fresh', 1, ''), makeLine(m, invA, 'Fresh', 1, '')])).join(), /entered twice/);
  const b = rowsOf(invB)[0];
  assert.match(validateDraft(input([makeLine(m, invA, 'Fresh', 1, ''), makeLine(b, invB, 'Fresh', 1, '')], 'single')).join(), /Single Bill Return/);
  assert.match(validateDraft(input([{ ...makeLine(m, invA, 'Fresh', 1, ''), inventoryId: '' }])).join(), /no inventory record/);
  assert.match(validateDraft(input([])).join(), /at least one item/);
});

test('saveDraft numbers once, is idempotent per id, updates only while Draft, never moves stock', async () => {
  const s = seed();
  const m = row(rowsOf(invA), 'S1', 'M');
  const first = await draft(s, 'R1', [makeLine(m, invA, 'Fresh', 1, '')]);
  assert.deepEqual(first, { id: 'R1', returnNo: 'SR2627-0001', created: true });
  const again = await draft(s, 'R1', [makeLine(m, invA, 'Fresh', 2, '')]); // double click / edit
  assert.deepEqual(again, { id: 'R1', returnNo: 'SR2627-0001', created: false });
  assert.equal(s.read(paths.salesReturn('R1')).totals.qty, 2);
  assert.equal((await draft(s, 'R2', [makeLine(m, invA, 'Fresh', 1, '')])).returnNo, 'SR2627-0002');
  assert.equal(stock(s, 'invS1M'), 2);
  assert.equal(s.read(paths.ledger('A')), null);

  await postReturn(s, 'R1', 'ravi');
  await assert.rejects(draft(s, 'R1', [makeLine(m, invA, 'Fresh', 1, '')]), (e) => e.code === 'not-draft');
});

test('post (multiple bills): Fresh to inventory, Damage to damage stock, ledger per invoice — exactly once', async () => {
  const s = seed();
  const a = rowsOf(invA);
  const b = rowsOf(invB)[0];
  await draft(s, 'R1', [
    makeLine(row(a, 'S1', 'M'), invA, 'Fresh', 3, 'Rack A'),
    makeLine(row(a, 'S1', 'M'), invA, 'Damage', 2, 'Rack A'),
    makeLine(row(a, 'T1', '32'), invA, 'Damage', 1, ''),
    makeLine(b, invB, 'Fresh', 4, 'Rack B'),
  ]);
  assert.equal(await postReturn(s, 'R1', 'ravi'), 'posted');
  assert.equal(stock(s, 'invS1M'), 2 + 3 + 4);
  assert.equal(stock(s, 'invT1'), 2);                  // damage never enters sellable stock
  assert.equal(damage(s, 'invS1M'), 2);
  assert.equal(damage(s, 'invT1'), 1);
  assert.deepEqual(s.read(paths.damage('invT1')).byLocation, { UNSPECIFIED: 1 });
  assert.deepEqual(returned(s, 'A'), { [billLineKey('DC1', 0, 'M')]: 5, [billLineKey('DC1', 1, '32')]: 1 });
  assert.deepEqual(returned(s, 'B'), { [billLineKey('DC2', 0, 'M')]: 4 });
  assert.deepEqual(s.read(paths.ledger('A')).returnIds, ['R1']);
  const ret = s.read(paths.salesReturn('R1'));
  assert.equal(ret.status, 'Posted');
  assert.equal(ret.stockApplied, true);

  assert.equal(await postReturn(s, 'R1', 'ravi'), 'already-posted'); // retry / double click
  assert.equal(stock(s, 'invS1M'), 9);
  assert.equal(damage(s, 'invS1M'), 2);
});

test('partial and repeated returns against one bill stop at the billed qty (server-side check)', async () => {
  const s = seed();
  const b = rowsOf(invB)[0]; // 6 sold
  await draft(s, 'R1', [makeLine(b, invB, 'Fresh', 4, '')]);
  await draft(s, 'R2', [makeLine(b, invB, 'Fresh', 2, '')]);
  await draft(s, 'R3', [makeLine(b, invB, 'Damage', 1, '')]);
  await postReturn(s, 'R1', 'u');
  await postReturn(s, 'R2', 'u');
  await assert.rejects(postReturn(s, 'R3', 'u'), (e) => e instanceof SalesReturnError && e.code === 'validation-failed' &&
    /only 0 of 6 sold can still be returned \(6 already returned\)/.test(e.message));
  assert.equal(stock(s, 'invS1M'), 8);
  assert.equal(damage(s, 'invS1M'), 0);
  assert.equal(s.read(paths.salesReturn('R3')).status, 'Draft');
});

test('two returns posted concurrently against the same bill cannot exceed it', async () => {
  const s = seed();
  const b = rowsOf(invB)[0]; // 6 sold
  await draft(s, 'R1', [makeLine(b, invB, 'Fresh', 4, '')]);
  await draft(s, 'R2', [makeLine(b, invB, 'Fresh', 4, '')]);
  const results = await Promise.allSettled([postReturn(s, 'R1', 'u'), postReturn(s, 'R2', 'u')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(returned(s, 'B')[billLineKey('DC2', 0, 'M')], 4);
  assert.equal(stock(s, 'invS1M'), 6);
});

test('post is refused for a cancelled invoice, another customer\'s invoice, or a missing inventory record — nothing written', async () => {
  const s = seed();
  const b = rowsOf(invB)[0];
  s.put(paths.invoice('B'), { ...invB, eInvoiceStatus: 'cancelled' });
  await draft(s, 'R1', [makeLine(b, invB, 'Fresh', 1, '')]);
  await assert.rejects(postReturn(s, 'R1', 'u'), /is cancelled/);

  const x = rowsOf(invOther)[0];
  await draft(s, 'R2', [makeLine(x, invOther, 'Fresh', 1, '')]);
  await assert.rejects(postReturn(s, 'R2', 'u'), /belongs to Other, not Acme/);

  const a = row(rowsOf(invA), 'S1', 'L');
  s.docs.delete(paths.inventory('invS1L'));
  await draft(s, 'R3', [makeLine(a, invA, 'Fresh', 1, '')]);
  await assert.rejects(postReturn(s, 'R3', 'u'), /no longer exists/);
  assert.equal(s.read(paths.ledger('A')), null);
  assert.equal(stock(s, 'invS1M'), 2);
});

test('a failed commit leaves no partial stock or ledger update', async () => {
  const s = seed();
  const a = rowsOf(invA);
  await draft(s, 'R1', [makeLine(row(a, 'S1', 'M'), invA, 'Fresh', 1, ''), makeLine(row(a, 'S1', 'L'), invA, 'Damage', 1, '')]);
  s.beforeCommit = () => { throw new Error('network down'); };
  await assert.rejects(postReturn(s, 'R1', 'u'), /network down/);
  s.beforeCommit = null;
  assert.equal(stock(s, 'invS1M'), 2);
  assert.equal(damage(s, 'invS1L'), 0);
  assert.equal(s.read(paths.ledger('A')), null);
  assert.equal(s.read(paths.salesReturn('R1')).status, 'Draft');
  assert.equal(await postReturn(s, 'R1', 'u'), 'posted'); // and can simply be posted again
  assert.equal(stock(s, 'invS1M'), 3);
});

test('cancel: Draft closes without stock; Posted reverses stock + ledger exactly once and frees the qty', async () => {
  const s = seed();
  const a = rowsOf(invA);
  const m = row(a, 'S1', 'M');
  await draft(s, 'D', [makeLine(m, invA, 'Fresh', 1, '')]);
  assert.equal(await cancelReturn(s, 'D', 'u', ''), 'cancelled');
  assert.equal(stock(s, 'invS1M'), 2);

  await draft(s, 'R1', [makeLine(m, invA, 'Fresh', 3, 'A'), makeLine(m, invA, 'Damage', 2, 'A')]);
  await postReturn(s, 'R1', 'u');
  await assert.rejects(cancelReturn(s, 'R1', 'u', ' '), (e) => e.code === 'reason-required');
  assert.equal(await cancelReturn(s, 'R1', 'u', 'Entered wrongly'), 'cancelled');
  assert.equal(stock(s, 'invS1M'), 2);
  assert.equal(damage(s, 'invS1M'), 0);
  assert.deepEqual(s.read(paths.damage('invS1M')).byLocation, {});
  assert.deepEqual(returned(s, 'A'), {});
  assert.deepEqual(s.read(paths.ledger('A')).returnIds, []);
  const ret = s.read(paths.salesReturn('R1'));
  assert.equal(ret.status, 'Cancelled');
  assert.equal(ret.stockApplied, false);
  assert.equal(ret.cancelReason, 'Entered wrongly');

  assert.equal(await cancelReturn(s, 'R1', 'u', 'again'), 'already-cancelled');
  assert.equal(stock(s, 'invS1M'), 2);
  await assert.rejects(postReturn(s, 'R1', 'u'), (e) => e.code === 'not-draft');

  // The full 10 can be returned again after the cancel.
  await draft(s, 'R2', [makeLine(m, invA, 'Fresh', 10, '')]);
  assert.equal(await postReturn(s, 'R2', 'u'), 'posted');
});

test('cancel of a Posted return is refused once its Fresh pieces left stock again', async () => {
  const s = seed();
  const m = row(rowsOf(invA), 'S1', 'M');
  await draft(s, 'R1', [makeLine(m, invA, 'Fresh', 3, '')]);
  await postReturn(s, 'R1', 'u');
  s.put(paths.inventory('invS1M'), { currentStock: 1 }); // re-picked and packed meanwhile
  await assert.rejects(cancelReturn(s, 'R1', 'u', 'oops'), (e) => e.code === 'stock-consumed' && /only 1 left in stock/.test(e.message));
  assert.equal(s.read(paths.salesReturn('R1')).status, 'Posted');
  assert.equal(returned(s, 'A')[billLineKey('DC1', 0, 'M')], 3);
});

test('summarizeLines rounds the return value to the rupee', () => {
  const t = summarizeLines([
    { qty: 1, condition: 'Fresh', taxableValue: 18474.24, taxAmount: 923.78, totalAmount: 19398.02 },
    { qty: 1, condition: 'Fresh', taxableValue: 0.4, taxAmount: 0.02, totalAmount: 0.42 },
  ]);
  assert.equal(t.totalAmount, 19398.44);
  assert.equal(t.netAmount, 19398);
  assert.equal(t.roundOff, -0.44);
  assert.equal(returnNetAmount({ totalAmount: 56775.5 }), 56776); // returns saved before netAmount existed
});

test('cancel is refused while the return has an active Credit Note e-Invoice', async () => {
  const s = seed();
  const m = row(rowsOf(invA), 'S1', 'M');
  await draft(s, 'R1', [makeLine(m, invA, 'Fresh', 1, '')]);
  await postReturn(s, 'R1', 'u');
  s.put(paths.salesReturn('R1'), { ...s.read(paths.salesReturn('R1')), eInvoiceStatus: 'generated', irn: 'IRN1' });
  await assert.rejects(cancelReturn(s, 'R1', 'u', 'wrong'), (e) => e.code === 'einvoice-active');
  assert.equal(stock(s, 'invS1M'), 3);
  s.put(paths.salesReturn('R1'), { ...s.read(paths.salesReturn('R1')), eInvoiceStatus: 'cancelled' });
  assert.equal(await cancelReturn(s, 'R1', 'u', 'wrong'), 'cancelled');
  assert.equal(stock(s, 'invS1M'), 2);
});

// ═════════════════════════════════════════════════════════════════════════════
// Customer-Based Scanned Return (mode 'customer')
// ═════════════════════════════════════════════════════════════════════════════
const scanS1M = { barcode: 'BC-invS1M', inventoryId: 'invS1M', styleNo: 'S1', color: 'Blue', size: 'M', description: 'Shirt', mrp: 800, hsnSac: '62052000' };
const scanT1 = { barcode: 'BC-invT1', inventoryId: 'invT1', styleNo: 'T1', color: 'Black', size: '32', description: 'Trouser', mrp: 1000, hsnSac: '62034200' };
const custPricing = { price: 640, discountPct: 10, taxRate: 5 };

test('makeCustomerLine: no invoice, keyed by barcode, valued at client price/discount and the entered GST', () => {
  const l = makeCustomerLine(scanS1M, custPricing, 'Fresh', 3, ' Rack 1 ');
  assert.equal(l.invoiceId, '');
  assert.equal(l.lineKey, scanLineKey('bc-invs1m'));
  assert.equal(l.location, 'Rack 1');
  assert.deepEqual([l.price, l.taxRate, l.hsnSac, l.soldQty], [640, 5, '62052000', 0]);
  // 3 × 640 = 1920, −10% = 1728, +5% GST = 86.40
  assert.deepEqual([l.taxableValue, l.taxAmount, l.totalAmount], [1728, 86.4, 1814.4]);
});

test('validateDraft (customer): no invoice lines, GST rate range, ₹0 price, duplicate barcode+condition', () => {
  const ok = [makeCustomerLine(scanS1M, custPricing, 'Fresh', 2, ''), makeCustomerLine(scanS1M, custPricing, 'Damage', 1, '')];
  assert.deepEqual(validateDraft(input(ok, 'customer')), []);

  const invLine = makeLine(row(rowsOf(invA), 'S1', 'M'), invA, 'Fresh', 1, '');
  assert.match(validateDraft(input([invLine], 'customer')).join(' | '), /cannot hold invoice lines/);
  assert.match(validateDraft(input([ok[0]], 'multiple')).join(' | '), /no invoice/);
  assert.match(validateDraft({ ...input(ok, 'customer'), taxRate: 40 }).join(' | '), /GST rate/);
  assert.match(validateDraft(input([makeCustomerLine({ ...scanS1M, mrp: 0 }, { ...custPricing, price: 0 }, 'Fresh', 1, '')], 'customer')).join(' | '), /MRP is ₹0/);
  assert.match(validateDraft(input([makeCustomerLine(scanS1M, custPricing, 'Fresh', 1, '', undefined, { price: 0 })], 'customer')).join(' | '), /WSP above ₹0/);
  assert.match(validateDraft(input([ok[0], ok[0]], 'customer')).join(' | '), /entered twice as Fresh/);
});

test('post/cancel (customer): stock moves exactly once, no ledger written, header keeps GST basis', async () => {
  const s = seed();
  const lines = [makeCustomerLine(scanS1M, custPricing, 'Fresh', 4, 'R1'), makeCustomerLine(scanT1, custPricing, 'Damage', 1, 'R1')];
  const { returnNo } = await draft(s, 'c1', lines, 'customer');
  assert.equal(returnNo, 'SR2627-0001');
  const saved = s.read(paths.salesReturn('c1'));
  assert.deepEqual([saved.mode, saved.taxRate, saved.isInterState, saved.invoiceIds], ['customer', 5, false, []]);

  assert.equal(await postReturn(s, 'c1', 'ravi'), 'posted');
  assert.equal(await postReturn(s, 'c1', 'ravi'), 'already-posted');
  assert.equal(stock(s, 'invS1M'), 6);
  assert.equal(damage(s, 'invT1'), 1);
  assert.equal([...s.docs.keys()].some((p) => p.startsWith('salesReturnLedger/')), false);

  assert.equal(await cancelReturn(s, 'c1', 'ravi', 'wrong customer'), 'cancelled');
  assert.equal(stock(s, 'invS1M'), 2);
  assert.equal(damage(s, 'invT1'), 0);
});

test('post (customer) is refused when the scanned item has no inventory record left', async () => {
  const s = seed();
  await draft(s, 'c2', [makeCustomerLine({ ...scanS1M, inventoryId: 'gone' }, custPricing, 'Fresh', 1, '')], 'customer');
  await assert.rejects(postReturn(s, 'c2', 'ravi'), (e) => e instanceof SalesReturnError && /no longer exists/.test(e.message));
  assert.equal(s.read(paths.salesReturn('c2')).status, 'Draft');
});

test('post (customer): a Design Master item with no inventory record gets one created; a second return increments it', async () => {
  const s = seed();
  const newItem = { designId: 'D9', group: 'SHIRTS', fabricType: 'Cotton', WSP: 500, price: 1299 };
  const scanNew = { barcode: 'RCK1121FS40', inventoryId: 'DM_RCK1121FS40', styleNo: 'RCK1121', color: 'Blue', size: '40', sleeveType: 'Full', description: 'SHIRTS', mrp: 1299, hsnSac: '62052000', newItem };
  await draft(s, 'n1', [makeCustomerLine(scanNew, custPricing, 'Fresh', 2, 'R1'), makeCustomerLine(scanNew, custPricing, 'Damage', 1, 'R1')], 'customer');
  assert.equal(await postReturn(s, 'n1', 'ravi'), 'posted');
  const inv = s.read(paths.inventory('DM_RCK1121FS40'));
  assert.deepEqual([inv.barcode, inv.styleNo, inv.size, inv.sleeveType, inv.group, inv.designId, inv.currentStock, inv.totalReceived, inv.price],
    ['RCK1121FS40', 'RCK1121', '40', 'Full', 'SHIRTS', 'D9', 2, 0, 1299]);
  assert.equal(damage(s, 'DM_RCK1121FS40'), 1);

  await draft(s, 'n2', [makeCustomerLine(scanNew, custPricing, 'Fresh', 3, '')], 'customer');
  assert.equal(await postReturn(s, 'n2', 'ravi'), 'posted');
  assert.equal(stock(s, 'DM_RCK1121FS40'), 5);

  assert.equal(await cancelReturn(s, 'n2', 'ravi', 'test'), 'cancelled');
  assert.equal(stock(s, 'DM_RCK1121FS40'), 2);
});

// ═════════════════════════════════════════════════════════════════════════════
// Editable WSP / discount per line (customer request: modify WSP & discount against a return)
// ═════════════════════════════════════════════════════════════════════════════
test('resolvePricing: absent / null / NaN keeps the default, a typed value replaces it (0 included)', () => {
  assert.deepEqual(resolvePricing({ price: 600, discountPct: 10 }), { price: 600, discountPct: 10, basePrice: 600, baseDiscountPct: 10 });
  assert.deepEqual(resolvePricing({ price: 600, discountPct: 10 }, { price: null, discountPct: Number.NaN }),
    { price: 600, discountPct: 10, basePrice: 600, baseDiscountPct: 10 });
  assert.deepEqual(resolvePricing({ price: 600, discountPct: 10 }, { price: 555.556, discountPct: 0 }),
    { price: 555.56, discountPct: 0, basePrice: 600, baseDiscountPct: 10 });
});

test('makeLine: default WSP/discount come from the bill and are stored with their defaults', () => {
  const l = makeLine(row(rowsOf(invA), 'S1', 'M'), invA, 'Fresh', 2, '');
  assert.deepEqual([l.price, l.discountPct, l.basePrice, l.baseDiscountPct], [600, 10, 600, 10]);
  assert.equal(isPriceEdited(l), false);
});

test('makeLine: edited WSP and discount drive taxable value, GST and totals; GST rate stays the invoice\'s', () => {
  const m = row(rowsOf(invA), 'S1', 'M');
  const l = makeLine(m, invA, 'Fresh', 2, '', undefined, { price: 500, discountPct: 20 });
  // 2 × 500 = 1000, −20% = 800, +5% GST = 40
  assert.deepEqual([l.price, l.discountPct, l.basePrice, l.baseDiscountPct], [500, 20, 600, 10]);
  assert.deepEqual([l.taxableValue, l.taxAmount, l.totalAmount], [800, 40, 840]);
  assert.equal(isPriceEdited(l), true);
  assert.equal(isPriceEdited(makeLine(m, invA, 'Fresh', 2, '', undefined, { discountPct: 0 })), true);
  // Only the price changed: invoice discount (10%) still applies.
  const p = makeLine(m, invA, 'Fresh', 1, '', undefined, { price: 700 });
  assert.deepEqual([p.discountPct, p.taxableValue], [10, 630]);
  const t = summarizeLines([l, p]);
  assert.deepEqual([t.taxableValue, t.taxAmount, t.totalAmount, t.netAmount], [1430, 71.5, 1501.5, 1502]);
});

test('makeCustomerLine: edited WSP / discount replace the Client Master pricing, GST stays as entered', () => {
  const l = makeCustomerLine(scanS1M, custPricing, 'Fresh', 3, '', undefined, { price: 600, discountPct: 5 });
  // 3 × 600 = 1800, −5% = 1710, +5% = 85.50
  assert.deepEqual([l.price, l.discountPct, l.basePrice, l.baseDiscountPct, l.taxRate], [600, 5, 640, 10, 5]);
  assert.deepEqual([l.taxableValue, l.taxAmount, l.totalAmount], [1710, 85.5, 1795.5]);
});

test('validateDraft: WSP must be ≥ 0 (above 0 when the default was), discount 0–100%, value must match WSP/discount', () => {
  const m = row(rowsOf(invA), 'S1', 'M');
  const bad = (override) => validateDraft(input([makeLine(m, invA, 'Fresh', 1, '', undefined, override)])).join(' | ');
  assert.equal(bad({ price: 450, discountPct: 0 }), '');
  assert.equal(bad({ discountPct: 100 }), '');
  assert.match(bad({ price: -1 }), /WSP must be ₹0 or more/);
  assert.match(bad({ price: 0 }), /WSP above ₹0/);
  assert.match(bad({ discountPct: -5 }), /discount must be between 0 and 100%/);
  assert.match(bad({ discountPct: 120 }), /discount must be between 0 and 100%/);
  // Tampered / stale amounts are refused instead of being saved as the credit value.
  const tampered = { ...makeLine(m, invA, 'Fresh', 1, '', undefined, { price: 500 }), taxableValue: 540 };
  assert.match(validateDraft(input([tampered])).join(), /does not match its WSP and discount/);
  // A line saved before per-line discounts existed (no discountPct) is still valid.
  const legacy = makeLine(m, invA, 'Fresh', 1, '');
  delete legacy.discountPct; delete legacy.basePrice; delete legacy.baseDiscountPct;
  assert.deepEqual(validateDraft(input([legacy])), []);
});

test('saveDraft persists the edited WSP/discount and their defaults; post keeps them and the totals', async () => {
  const s = seed();
  const m = row(rowsOf(invA), 'S1', 'M');
  const lines = [makeLine(m, invA, 'Fresh', 2, '', undefined, { price: 500, discountPct: 20 }), makeLine(m, invA, 'Damage', 1, '')];
  await draft(s, 'E1', lines);
  const saved = s.read(paths.salesReturn('E1'));
  assert.deepEqual(saved.lines.map((l) => [l.price, l.discountPct, l.basePrice, l.baseDiscountPct, l.taxableValue]),
    [[500, 20, 600, 10, 800], [600, 10, 600, 10, 540]]);
  assert.deepEqual([saved.totals.taxableValue, saved.totals.taxAmount, saved.totals.netAmount], [1340, 67, 1407]);
  await assert.rejects(draft(s, 'E2', [{ ...lines[0], discountPct: 150 }]), (e) => e.code === 'invalid' && /discount/.test(e.message));
  assert.equal(await postReturn(s, 'E1', 'ravi'), 'posted');
  assert.equal(s.read(paths.salesReturn('E1')).lines[0].price, 500);
});
