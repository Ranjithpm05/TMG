// Unit tests for the Sales Order Item-wise Status report rules.
// Run: npm run test:order-item-status
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildItemStatusRows, compareSizes, matchesOrderSearch, sumItemStatusRows,
} from '../../src/components/reports/sales-order-item-status-report/order-item-status.engine.ts';

const sku = (size, orderQty, dispatchedQty = 0, extra = {}) => ({
  joinKey: `so1||ST1||NAVY||${size}||FULL`, salesOrderId: 'so1', salesNo: 'SO-1', clientId: 'c1', clientName: 'Acme', agentName: 'A',
  designId: 'd1', styleNo: 'ST1', color: 'Navy', group: 'Shirt', size, sleeveType: 'Full',
  orderQty, dispatchedQty, extraQty: Math.max(0, dispatchedQty - orderQty), pendingQty: Math.max(0, orderQty - dispatchedQty),
  closedQty: 0, lastDcNo: '', lastDcDate: null, ...extra,
});
const info = () => ({ poNumber: 'PO-77', orderDate: null, deliveryDate: '' });
const build = (skus, picked = {}, level = 'item') =>
  buildItemStatusRows(skus, new Map(Object.entries(picked).map(([s, q]) => [`so1||ST1||NAVY||${s}||FULL`, q])), info, level);
const statusOf = (...args) => build(...args)[0].status;

test('status follows the item from pending to dispatched', () => {
  assert.equal(statusOf([sku('M', 10)]), 'Pending');
  assert.equal(statusOf([sku('M', 10)], { M: 4 }), 'Partially Picked');
  assert.equal(statusOf([sku('M', 10)], { M: 10 }), 'Picked');
  assert.equal(statusOf([sku('M', 10, 4)], { M: 10 }), 'Partially Dispatched');
  assert.equal(statusOf([sku('M', 10, 10)], { M: 10 }), 'Dispatched');
  assert.equal(statusOf([sku('M', 0, 5)]), 'Extra Item');
});

test('a DC balance closed back to stock is pending again, not picked', () => {
  const [row] = build([sku('M', 10, 0, { closedQty: 10 })], { M: 10 });
  assert.equal(row.status, 'Pending');
  assert.equal(row.pickedQty, 0);
});

test('surplus in one size does not complete another size', () => {
  assert.equal(statusOf([sku('M', 10, 15), sku('L', 5)]), 'Partially Dispatched');
  assert.equal(statusOf([sku('M', 10), sku('L', 5)], { M: 15 }), 'Partially Picked');
});

test('item level merges sizes, size level does not, and totals agree', () => {
  const skus = [sku('XL', 5, 2), sku('M', 10, 10)];
  const items = build(skus, { XL: 2, M: 10 });
  const sizes = build(skus, { XL: 2, M: 10 }, 'size');
  assert.equal(items.length, 1);
  assert.equal(items[0].sizeText, 'M-10, XL-5');
  assert.deepEqual(sizes.map((r) => r.sizeText), ['M', 'XL']);
  assert.deepEqual(sumItemStatusRows(items), sumItemStatusRows(sizes));
});

test('latest DC is shown', () => {
  const [row] = build([
    sku('M', 5, 5, { lastDcNo: 'DC-2', lastDcDate: new Date(2026, 5, 2) }),
    sku('L', 5, 5, { lastDcNo: 'DC-1', lastDcDate: new Date(2026, 5, 1) }),
  ]);
  assert.equal(row.lastDcNo, 'DC-2');
});

test('search matches order no or PO no; numeric sizes sort by value', () => {
  const [row] = build([sku('M', 1)]);
  assert.ok(matchesOrderSearch(row, 'so-1') && matchesOrderSearch(row, 'po-77') && matchesOrderSearch(row, ' '));
  assert.ok(!matchesOrderSearch(row, 'xyz'));
  assert.ok(compareSizes('8', '10') < 0);
});
