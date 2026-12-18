// Re-prices DCs/Invoices that point to deleted client 7Uc6m6LlKgLh58NWVDfw
// (old 'NAACHIYARS COLLECTION-MADURAI') at full MRP because Margin% was not
// found. Re-links them to the live Client Master record and applies its
// Margin% (MRP - Margin%). Dry run by default; pass --apply to write.
// Usage: node scripts/fix-naachiyars-dc-margin.mjs [--apply]
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APPLY = process.argv.includes("--apply");

const PROJECT_ID = "tmg-clothings";
const API_KEY = "AIzaSyB8g1fUiGZv_lBPm7FGWBTQtCpo0R35Xgg";
const BASE_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

async function fetchWithRetry(url, options, retries = 5) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fetch(url, options);
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}

async function listAllDocs(collectionName) {
  const docs = [];
  let pageToken;
  do {
    const url = new URL(`${BASE_URL}/${collectionName}`);
    url.searchParams.set("pageSize", "300");
    url.searchParams.set("key", API_KEY);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error(`List failed for ${collectionName}: ${res.status} ${await res.text()}`);
    const data = await res.json();
    if (Array.isArray(data.documents)) docs.push(...data.documents);
    pageToken = data.nextPageToken;
  } while (pageToken);
  return docs;
}

function decodeValue(v) {
  if (v == null) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("timestampValue" in v) return v.timestampValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(decodeValue);
  if ("mapValue" in v) return decodeFields(v.mapValue.fields ?? {});
  return v;
}
function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields ?? {})) out[k] = decodeValue(v);
  return out;
}
function encodeValue(v) {
  if (v == null) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === "object") return { mapValue: { fields: encodeFields(v) } };
  throw new Error(`Cannot encode value: ${JSON.stringify(v)}`);
}
function encodeFields(obj) {
  const fields = {};
  for (const [k, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    fields[k] = encodeValue(val);
  }
  return fields;
}

async function patchDoc(collection, docId, fieldValues) {
  const url = new URL(`${BASE_URL}/${collection}/${docId}`);
  for (const key of Object.keys(fieldValues)) url.searchParams.append("updateMask.fieldPaths", key);
  url.searchParams.set("key", API_KEY);
  const res = await fetchWithRetry(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields: encodeFields(fieldValues) }),
  });
  if (!res.ok) throw new Error(`Patch failed for ${collection}/${docId}: ${res.status} ${await res.text()}`);
}

// --- ported from packing-list.component.ts's amountToWords/numberToWords ---
function numberToWords(n) {
  if (n === 0) return "ZERO";
  const ones = ["", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE",
    "TEN", "ELEVEN", "TWELVE", "THIRTEEN", "FOURTEEN", "FIFTEEN", "SIXTEEN", "SEVENTEEN", "EIGHTEEN", "NINETEEN"];
  const tens = ["", "", "TWENTY", "THIRTY", "FORTY", "FIFTY", "SIXTY", "SEVENTY", "EIGHTY", "NINETY"];
  const twoD = (num) => (num < 20 ? ones[num] : (tens[Math.floor(num / 10)] + (num % 10 ? " " + ones[num % 10] : "")).trim());
  const threeD = (num) => (num >= 100 ? ones[Math.floor(num / 100)] + " HUNDRED" + (num % 100 ? " " + twoD(num % 100) : "") : twoD(num));
  const parts = [];
  if (n >= 10000000) { parts.push(threeD(Math.floor(n / 10000000)) + " CRORE"); n %= 10000000; }
  if (n >= 100000) { parts.push(twoD(Math.floor(n / 100000)) + " LAKH"); n %= 100000; }
  if (n >= 1000) { parts.push(twoD(Math.floor(n / 1000)) + " THOUSAND"); n %= 1000; }
  if (n > 0) parts.push(threeD(n));
  return parts.join(" ");
}
function amountToWords(amount) {
  const parts = amount.toFixed(2).split(".");
  const rupees = parseInt(parts[0], 10);
  const paisa = parseInt(parts[1], 10);
  const rupeeWords = numberToWords(rupees);
  if (paisa > 0) return rupeeWords + " AND " + numberToWords(paisa) + " PAISE ONLY";
  return rupeeWords + " RUPEES ONLY";
}
// ---------------------------------------------------------------------------

const round2 = (n) => Math.round(n * 100) / 100;
const priceAfterMargin = (mrp, marginPct) => round2(mrp * (1 - (Number(marginPct) || 0) / 100));
const OLD_CLIENT_ID = "7Uc6m6LlKgLh58NWVDfw";
const NEW_CLIENT_ID = "JqqiVrEKHfcVwsnBSzWa";

async function main() {
  const [dcRaw, invRaw, clientRes] = await Promise.all([
    listAllDocs("deliveryChallans"),
    listAllDocs("invoices"),
    fetchWithRetry(`${BASE_URL}/clients/${NEW_CLIENT_ID}?key=${API_KEY}`),
  ]);
  if (!clientRes.ok) throw new Error(`Client ${NEW_CLIENT_ID} not found`);
  const cj = await clientRes.json();
  const client = { id: NEW_CLIENT_ID, ...decodeFields(cj.fields) };
  const marginPct = Number(client.marginPct) || 0;
  if (!(marginPct > 0)) throw new Error("Client has no Margin% — refusing to run.");
  console.log(`Client: ${client.clientName}  margin ${marginPct}%  discount ${client.discountPct ?? 0}%\n`);

  const N = (d) => ({ id: d.name.split("/").pop(), ...decodeFields(d.fields) });
  const dcs = dcRaw.map(N).filter((d) => d.clientId === OLD_CLIENT_ID);
  const invoices = invRaw.map(N).filter((i) => i.clientId === OLD_CLIENT_ID);

  const dcPlans = [];
  for (const dc of dcs) {
    if (dc.flatRate > 0 || dc.discountPct > 0) { console.log(`  SKIP DC ${dc.dcNo}: has Flat Rate/Discount`); continue; }
    const items = (dc.items ?? []).map((it) => {
      const sizes = Object.entries(it.sizeQty ?? {}).filter(([, q]) => q > 0);
      // Same as dcAmount for multi-MRP rows: each size at its own MRP.
      const amount = sizes.length
        ? round2(sizes.reduce((s, [size, q]) => s + q * priceAfterMargin(it.mrpBySize?.[size] ?? it.mrp, marginPct), 0))
        : round2(it.total * priceAfterMargin(it.mrp, marginPct));
      return { ...it, price: priceAfterMargin(it.mrp, marginPct), amount };
    });
    const totalAmount = round2(items.reduce((s, i) => s + i.amount, 0));
    dcPlans.push({ dc, patch: { items, totalAmount, clientId: NEW_CLIENT_ID, clientName: client.clientName, updatedAt: new Date() } });
  }

  const invoicePlans = [];
  for (const inv of invoices) {
    if (inv.irn) { console.log(`  SKIP Invoice ${inv.invoiceNo}: has IRN`); continue; }
    const discountPct = Number(inv.discountPct) || 0;
    const igstRate = Number(inv.igstRate) || 0;
    const isInter = igstRate > 0;
    const items = (inv.items ?? []).map((i) => {
      const price = priceAfterMargin(i.mrp, marginPct);
      return { ...i, price, amount: round2(i.quantity * price) };
    });
    const grossAmount = round2(items.reduce((s, i) => s + i.amount, 0));
    const discountAmount = round2(grossAmount * discountPct / 100);
    const taxableValue = round2(grossAmount - discountAmount);
    const taxSummary = (inv.taxSummary ?? []).map((t) => {
      const g = round2(items.filter((i) => i.hsnSac === t.hsnSac).reduce((s, i) => s + i.amount, 0));
      const tv = round2(g - g * discountPct / 100);
      return { ...t, taxableValue: tv,
        cgstAmount: round2(tv * (Number(t.cgstRate) || 0) / 100),
        sgstAmount: round2(tv * (Number(t.sgstRate) || 0) / 100),
        igstAmount: round2(tv * (Number(t.igstRate) || 0) / 100) };
    });
    const cgstAmount = round2(taxSummary.reduce((s, t) => s + t.cgstAmount, 0));
    const sgstAmount = round2(taxSummary.reduce((s, t) => s + t.sgstAmount, 0));
    const igstAmount = round2(taxSummary.reduce((s, t) => s + t.igstAmount, 0));
    const totalTaxAmount = round2(cgstAmount + sgstAmount + igstAmount);
    const raw = taxableValue + totalTaxAmount + (Number(inv.freightAmount) || 0);
    const totalAmount = Math.round(raw);
    const roundOff = round2(totalAmount - raw);
    if (Math.abs(taxSummary.reduce((s, t) => s + t.taxableValue, 0) - taxableValue) > 0.05) throw new Error(`Invoice ${inv.invoiceNo}: HSN summary mismatch`);
    invoicePlans.push({ inv, patch: { items, grossAmount, discountAmount, taxableValue, taxSummary, cgstAmount, sgstAmount, igstAmount,
      totalTaxAmount, roundOff, totalAmount, amountInWords: amountToWords(totalAmount), clientId: NEW_CLIENT_ID, clientName: client.clientName, updatedAt: new Date() } });
    console.log(`  Invoice ${inv.invoiceNo}: gross ${inv.grossAmount} -> ${grossAmount}  taxable ${inv.taxableValue} -> ${taxableValue}  CGST ${cgstAmount} SGST ${sgstAmount} IGST ${igstAmount}  freight ${inv.freightAmount ?? 0}  roundOff ${roundOff}  TOTAL ${inv.totalAmount} -> ${totalAmount}`);
    console.log(`     ${amountToWords(totalAmount)}  | GSTIN on invoice: ${inv.clientGstin}  (master ${client.gstNo})`);
  }
  for (const { dc, patch } of dcPlans) console.log(`  DC ${dc.dcNo}: qty ${dc.totalQty}  ${dc.totalAmount} -> ${patch.totalAmount}  invoice ${dc.invoiceNo ?? "-"}`);

  if (!APPLY) { console.log("\nDry run only — pass --apply to write."); return; }
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = join(__dirname, `naachiyars-dc-margin-fix-backup-${ts}.json`);
  await writeFile(backupPath, JSON.stringify({ dcs: dcPlans.map((p) => p.dc), invoices: invoicePlans.map((p) => p.inv) }, null, 2));
  console.log(`\nBackup written to ${backupPath}`);
  for (const { dc, patch } of dcPlans) { await patchDoc("deliveryChallans", dc.id, patch); console.log(`  patched DC ${dc.dcNo}`); }
  for (const { inv, patch } of invoicePlans) { await patchDoc("invoices", inv.id, patch); console.log(`  patched Invoice ${inv.invoiceNo}`); }
  console.log(`\nDone. ${dcPlans.length} DC(s), ${invoicePlans.length} Invoice(s) fixed.`);
}
main().catch((err) => { console.error("Fix failed:", err); process.exit(1); });
