export interface InventoryItem {
  id?: string;
  barcode: string;
  designId: string;
  styleNo: string;
  color: string;
  group: string;
  size: string;
  sleeveType?: string;
  fabricType: string;
  currentStock: number;
  totalReceived: number;
  WSP: number;
  /** MRP as entered on the latest approved GRN line for this barcode. */
  price: number;
  /** Cost price as entered on the latest approved GRN line for this barcode (missing on records never received with a cost). */
  costPrice?: number;
  lastGrnNo?: string;
  createdAt?: any;
  updatedAt?: any;
}