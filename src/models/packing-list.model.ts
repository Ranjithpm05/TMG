export type PackingListLineStatus = 'ready' | 'in_progress' | 'completed';
export type PackingMode = 'customer' | 'order';
// 'bulk' — generated from a Bulk Pick List. Its stock already left inventory
// unit-by-unit at bulk picking, so packing completion must NOT deduct it again
// (see PackingListService.deductInventoryOnCompletion). Absent = 'normal'.
export type PackingType = 'normal' | 'bulk';

export interface PackingListLineSource {
  pickListId: string;
  pickListLineId: string;
  qty: number;
}

export interface PackingListLine {
  lineId: string;
  pickListLineId: string;
  salesOrderIds: string[];
  salesNos: string[];
  clientId?: string;
  clientName?: string;
  designId: string;
  styleNo: string;
  color: string;
  partName: string;
  size: string;
  sleeveType?: string;
  barcode?: string;
  inventoryId?: string;
  pickedQty: number;
  requiredQty: number;
  packedQty: number;
  remainingQty: number;
  status: PackingListLineStatus;
  lastCartonNo?: string;
  sortOrder?: number;
  createdAt?: any;
  updatedAt?: any;
  // Exactly which Pick List line(s) — possibly from more than one Pick List
  // (the "combine" flow) and across multiple packing batches over time —
  // contributed how much quantity to this line. Lets reports trace Packed
  // Qty back to a specific Sales Order/additional Pick List line without
  // re-deriving a guess from style/color/size alone.
  sources?: PackingListLineSource[];
  // Portion of requiredQty that is Extra Order (not on the Sales Order):
  // Party-wise "Additional/Extra" Pick List lines (PickListLine.isAdditional)
  // or an item added to the Packing List by hand (addPackingListLine).
  // Display-only — lets the checking screen show "Order + Extra" on ONE row
  // per design/size instead of two split rows. Absent on older lines; see
  // PackingListComponent.lineExtraQty for the fallback derivation.
  extraQty?: number;
}

export interface PackingCartonEntry {
  lineId: string;
  pickListLineId: string;
  salesOrderIds: string[];
  salesNos: string[];
  styleNo: string;
  color: string;
  partName: string;
  size: string;
  sleeveType?: string;
  barcode?: string;
  qty: number;
}

export interface PackingCarton {
  cartonNo: string;
  totalQty: number;
  cartonStatus: 'open' | 'sealed';
  entries: PackingCartonEntry[];
  createdAt?: any;
  updatedAt?: any;
}

export interface PackingPartyProgress {
  salesOrderId: string;
  salesNo: string;
  clientId?: string;
  clientName: string;
  requiredQty: number;
  packedQty: number;
  pendingQty: number;
}

export interface PackingPartSummary {
  partName: string;
  requiredQty: number;
  packedQty: number;
}

export interface PackingList {
  id?: string;
  packingListNo: string;
  // Singular fields kept for backward compatibility — always derived as
  // pickListIds[0]/pickListNos[0]. Prefer the arrays below for new code since
  // a packing list can now be combined from multiple source pick lists.
  pickListId: string;
  pickListNo: string;
  pickListIds: string[];
  pickListNos: string[];
  salesOrderIds: string[];
  salesNos: string[];
  clientId: string;
  clientName: string;
  packingMode: PackingMode;
  packingType?: PackingType;
  status: 'Draft' | 'Partial' | 'Completed';
  totalRequiredQty: number;
  totalPackedQty: number;
  lineCount: number;
  completedLineCount: number;
  cartonCount: number;
  partSummaries: PackingPartSummary[];
  partyProgress?: PackingPartyProgress[];
  cartons: PackingCarton[];
  items: PackingListLine[];
  agentName?: string;
  // Transport Master fields — transport is the transporter name, kept for
  // backward compatibility with documents created before Transport Master
  // existed; transportId/transportAddress/transportGstNo are looked up from
  // Transport Master and carried through to the DC/Invoice created from this
  // Packing List.
  transport?: string;
  transportId?: string;
  transportAddress?: string;
  transportGstNo?: string;
  // The user removed the client's default transport for this dispatch
  // (self/door delivery) — don't fill it in again on reopening.
  noTransport?: boolean;
  qcVerifiedAt?: any;
  stockDeducted?: boolean;
  remarks?: string;
  // Keys ("salesOrderId" or "__all__" for the no-party single-DC case) that
  // already have a DC generated — checked-and-appended atomically inside
  // DeliveryChallanService.createDC()'s transaction to prevent duplicate DCs
  // for the same (Packing List, Sales Order) combination.
  dcGeneratedKeys?: string[];
  // Set atomically inside InvoiceService.createInvoice()'s transaction to
  // prevent generating more than one Invoice per Packing List.
  invoiceId?: string;
  createdAt?: any;
  updatedAt?: any;
}

export interface PackingScanResult {
  line: PackingListLine;
  carton: PackingCarton;
  lineCompleted: boolean;
  packingListCompleted: boolean;
  stockDeducted: boolean;
  totalPackedQty: number;
  completedLineCount: number;
  cartonCount: number;
  status: PackingList['status'];
  partSummaries: PackingPartSummary[];
  partyProgress: PackingPartyProgress[];
}