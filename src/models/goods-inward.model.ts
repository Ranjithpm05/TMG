export interface GoodsInwardItem {
  designId: string;
  styleNo: string;
  color: string;
  group: string;
  size: string;
  sleeveType?: string;
  barcode: string;
  fabricType: string;
  /**
   * FRESH (sellable) pieces — the only qty that goes into inventory.currentStock.
   * Field name kept for backward compatibility: GRNs saved before the
   * Fresh/Damage split have only this field and are treated as all-fresh.
   */
  receivedQty: number;
  /** DAMAGE pieces received on this line — recorded in damageStock/{inventoryId}, never sellable stock. Missing = 0. */
  damageQty?: number;
  WSP: number;
  /** MRP (prefilled from Design Master, editable per GRN line). */
  price: number;
  /** Purchase cost per piece (prefilled from Design Master costPrice, editable). Missing on GRNs saved before this field existed. */
  costPrice?: number;
}

/** Location key used for GRN damage pieces inside damageStock/{inventoryId}.byLocation (see sales-return.model.ts). */
export const GRN_DAMAGE_LOCATION = 'GOODS INWARD';

/** Fresh (sellable) qty of a line. */
export function grnFreshQty(item: Pick<GoodsInwardItem, 'receivedQty'>): number {
  return Math.max(0, Number(item.receivedQty) || 0);
}

/** Damage qty of a line — 0 for lines saved before the Fresh/Damage split. */
export function grnDamageQty(item: Pick<GoodsInwardItem, 'damageQty'>): number {
  return Math.max(0, Number(item.damageQty) || 0);
}

/** Fresh + damage pieces physically received on a line. */
export function grnTotalQty(item: Pick<GoodsInwardItem, 'receivedQty' | 'damageQty'>): number {
  return grnFreshQty(item) + grnDamageQty(item);
}

export interface GoodsInward {
  id?: string;
  grnNo: string;
  supplierId?: string;
  supplierName: string;
  invoiceNo: string;
  invoiceDate: string;
  receivedDate: string;
  items: GoodsInwardItem[];
  status: 'Pending' | 'Approving' | 'Approved';
  // Set while an approval is applying inventory in chunks; lets a concurrent/retried
  // approval attempt detect the in-flight lock instead of double-applying inventory.
  approvalLock?: {
    lockId: string;
    chunksDone: number;
    totalChunks: number;
    lastProgressAt: any;
  };
  // Set while deleting an Approved GRN reverses its inventory (see
  // GoodsInwardService.deleteGoodsInward) - blocks a second concurrent delete
  // from reversing the same stock twice.
  deleteLock?: {
    lockId: string;
    startedAt: any;
  };
  approvedBy?: string;
  approvedAt?: any;
  remarks?: string;
  createdAt?: any;
  updatedAt?: any;
}