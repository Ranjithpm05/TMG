// Sales Return — goods coming back against one or more Invoices of a customer.
//
// Firestore layout:
//   salesReturns/{returnId}            — one return entry (header + lines), SR2627-0001 numbering
//   salesReturnLedger/{invoiceId}      — qty already returned per billed line of that invoice (Posted returns only)
//   damageStock/{inventoryId}          — damaged pieces held aside; never part of inventory.currentStock
//   counters/salesReturnCounter        — same pattern as counters/invoiceCounter
//
// Stock: billed pieces left inventory.currentStock at Packing List completion
// (PackingListService.deductInventoryOnCompletion). A Fresh return puts them
// back there, exactly like DeliveryChallanService.closeBalance; a Damage return
// goes to damageStock instead so it can never be picked/sold again. Both are
// applied only when the return is Posted, and reversed only by cancelling it —
// see sales-return.engine.ts.
//
// Modes 'single' / 'multiple' return billed lines of the selected invoice(s).
// Mode 'customer' (Customer-Based Scanned Return) returns scanned items of a
// customer with no invoice: its lines carry invoiceId/invoiceNo/dcId = '' and
// their own taxRate/hsnSac, priced from Design Master MRP + Client Master
// margin/discount the same way Invoice generation prices them. In every mode
// the WSP and discount % of each line default to the bill / Client Master
// values and can be changed per line at entry (price, discountPct; the
// defaults are kept in basePrice / baseDiscountPct). They never
// touch salesReturnLedger, so no sold-qty cap applies to them.

export type SalesReturnStatus = 'Draft' | 'Posted' | 'Cancelled';
export type SalesReturnMode = 'single' | 'multiple' | 'customer';
export type ReturnCondition = 'Fresh' | 'Damage';

export interface SalesReturnLine {
  invoiceId: string;
  invoiceNo: string;
  invoiceDate?: any;
  /** Billed line within its invoice — `${dcId}#${itemIndex}#${size}`, see billLineKey(). */
  lineKey: string;
  dcId: string;
  itemIndex: number;
  size: string;
  condition: ReturnCondition;
  qty: number;
  inventoryId: string;
  barcode: string;
  styleNo: string;
  color: string;
  sleeveType?: string;
  description: string;
  mrp: number;
  /**
   * Unit WSP (rate) the return is valued at, before discount. Defaults to the
   * billed price (invoice modes) or the Client Master price (mode 'customer'),
   * but the user may change it per line — see basePrice for the default.
   */
  price: number;
  /**
   * Discount % applied to this line's qty × price. Defaults to the invoice's
   * discountPct (mode 'customer': Client Master discountPct) and may be changed
   * per line. Absent on lines saved before per-line editing existed — those
   * were valued at their invoice / client discount.
   */
  discountPct?: number;
  /** The default WSP before any manual change (billed / Client Master price) — for display and audit. */
  basePrice?: number;
  /** The default discount % before any manual change (invoice / Client Master) — for display and audit. */
  baseDiscountPct?: number;
  /** Billed qty of this line on its invoice (snapshot for display; re-checked server-side on post). */
  soldQty: number;
  location: string;
  remarks?: string;
  taxableValue: number;
  taxAmount: number;
  totalAmount: number;
  /** Mode 'customer' only — total GST % of the line (invoice lines take it from their invoice). */
  taxRate?: number;
  /** Mode 'customer' only — HSN resolved from the item's product group at entry. */
  hsnSac?: string;
  /**
   * Mode 'customer' only — set when the scanned Design Master item had no
   * inventory record; inventoryId is then newItemInventoryId(barcode) (DM_…, same
   * id Stock Adjustment uses) and posting a Fresh piece creates the inventory doc.
   */
  newItem?: { designId: string; group: string; fabricType: string; WSP: number; price: number };
}

export interface SalesReturnTotals {
  qty: number;
  freshQty: number;
  damageQty: number;
  taxableValue: number;
  taxAmount: number;
  /** taxableValue + taxAmount, before rounding to the rupee. */
  totalAmount: number;
  /** netAmount − totalAmount. Absent on returns saved before round-off existed — see returnNetAmount(). */
  roundOff?: number;
  /** totalAmount rounded to the rupee — the credit value of the return. */
  netAmount?: number;
}

export type SalesReturnEInvoiceStatus = 'generated' | 'failed' | 'cancelled';

export interface SalesReturn {
  id?: string;
  returnNo: string;
  returnSeq: number;
  /** yyyy-MM-dd, entered by the user (goods-received date). */
  returnDate: string;
  mode: SalesReturnMode;
  clientId: string;
  clientName: string;
  clientGstin?: string;
  invoiceIds: string[];
  invoiceNos: string[];
  lines: SalesReturnLine[];
  totals: SalesReturnTotals;
  status: SalesReturnStatus;
  remarks?: string;
  /** Customer's own reference for the return (e.g. their debit note no.) — printed as "Reference". */
  referenceNo?: string;
  /** Mode 'customer' only — IGST (true) vs CGST+SGST, resolved from Client Master at entry. */
  isInterState?: boolean;
  /** Mode 'customer' only — total GST % entered for the return (also stored per line). */
  taxRate?: number;
  createdBy: string;
  updatedBy?: string;
  postedBy?: string;
  postedAt?: any;
  cancelledBy?: string;
  cancelledAt?: any;
  cancelReason?: string;
  /** True once Post applied stock; set back to false when a cancel reversed it. */
  stockApplied?: boolean;
  // Credit Note e-Invoice (Doc type CRN) for a Posted return — written only by
  // SalesReturnEInvoiceService, never by the stock engine. Same fields as the
  // Invoice's own e-Invoice block.
  eInvoiceStatus?: SalesReturnEInvoiceStatus;
  irn?: string;
  ackNo?: string;
  ackDt?: string;
  signedQrCode?: string;
  signedInvoice?: string;
  eInvoicePayload?: any;
  irnGeneratedAt?: any;
  eInvoiceErrorMessage?: string;
  eInvoiceCancelReason?: string;
  eInvoiceCancelledAt?: any;
  createdAt?: any;
  updatedAt?: any;
}

export interface SalesReturnLedger {
  invoiceId: string;
  invoiceNo: string;
  /** lineKey → qty returned by Posted (not cancelled) returns, Fresh + Damage combined. */
  returned: Record<string, number>;
  returnIds: string[];
  updatedAt?: any;
}

export interface DamageStockItem {
  id?: string;
  inventoryId: string;
  barcode: string;
  styleNo: string;
  color: string;
  size: string;
  sleeveType?: string;
  qty: number;
  byLocation: Record<string, number>;
  updatedAt?: any;
}
