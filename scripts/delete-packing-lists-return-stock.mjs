// Deletes whole Packing Lists together with ALL their Delivery Challans
// (2026-12-02: Saravana Stores lists each held two DCs, which
// delete-dcs-return-stock.mjs and the in-app deleteDC refuse), and returns
// stock exactly like DeliveryChallanService.deleteDC('full'):
//  - each Packing List line's packedQty (packing-completion deduction), and
//  - this Packing List's claim on its source Pick List lines
//    (PackingListLine.sources) — the picked qty a Pick List scan deducted.
// A Pick List fed only by the target Packing Lists is deleted whole (+lines);
// a shared one keeps its other Packing Lists' part: only the claimed qty is
// taken off its lines (requiredQty, pickedQty, packedIntoPackingListsQty;
// a line left with nothing required is deleted), then its summary/status is
// recalculated (PickListService.recalculatePickListStatus) and the affected
// Sales Orders' Shipped status re-synced (syncSalesOrderShipment).
//
// A Packing List is SKIPPED (reported, never partly done) when any of its
// DCs is not in the target list, has an Invoice / delivery / closed balance /
// LR Entry, when the list never deducted stock, has an Invoice, or its packed
// qty doesn't equal its DCs' total. One atomic commit per Packing List (DCs +
// stock + Packing List + Pick List line cuts), lines subcollections after.
// JSON backup of every touched doc is written first.
//
// Usage:
//   node scripts/delete-packing-lists-return-stock.mjs           (dry run)
//   node scripts/delete-packing-lists-return-stock.mjs --apply   (writes to production)
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APPLY = process.argv.includes("--apply");

// From the user's sheet, 2026-12-02: DC No. -> DC Qty.
const TARGETS = {
  "DCC2627-0043": 54, "DCC2627-0042": 59, "DCC2627-0022": 40, "DCC2627-0021": 14,
  "DCC2627-0020": 32, "DCC2627-0019": 29, "DCC2627-0016": 33, "DCC2627-0015": 18,
};

const PROJECT_ID = "tmg-clothings";
const API_KEY = "AIzaSyB8g1fUiGZv_lBPm7FGWBTQtCpo0R35Xgg";
const DB = `projects/${PROJECT_ID}/databases/(default)`;
const BASE_URL = `https://firestore.googleapis.com/v1/${DB}/documents`;

async function fetchWithRetry(url, options, retries = 5) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
    } catch (err) {
      console.log(`  ...request failed (${err.cause?.code ?? err.name}), retry ${attempt}/${retries}`);
      if (attempt === retries) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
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
const docId = (name) => name.split("/").pop();

async function runQuery(collectionId, where) {
  const url = new URL(`${BASE_URL}:runQuery`);
  url.searchParams.set("key", API_KEY);
  const res = await fetchWithRetry(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId }], where } }),
  });
  if (!res.ok) throw new Error(`Query failed for ${collectionId}: ${res.status} ${await res.text()}`);
  return (await res.json()).filter((r) => r.document).map((r) => r.document);
}
const fieldFilter = (field, op, value) => ({ fieldFilter: { field: { fieldPath: field }, op, value } });
const strArray = (values) => ({ arrayValue: { values: values.map((s) => ({ stringValue: s })) } });

async function getDoc(path) {
  const url = new URL(`${BASE_URL}/${path}`);
  url.searchParams.set("key", API_KEY);
  const res = await fetchWithRetry(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Get failed for ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function listDocs(path) {
  const docs = [];
  let pageToken;
  do {
    const url = new URL(`${BASE_URL}/${path}`);
    url.searchParams.set("pageSize", "300");
    url.searchParams.set("key", API_KEY);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error(`List failed for ${path}: ${res.status} ${await res.text()}`);
    const data = await res.json();
    docs.push(...(data.documents ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return docs;
}

async function commit(writes) {
  const url = new URL(`${BASE_URL}:commit`);
  url.searchParams.set("key", API_KEY);
  // 429 = write-bandwidth exhausted; the commit is atomic, so retrying is safe.
  for (let attempt = 1; ; attempt++) {
    const res = await fetchWithRetry(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ writes }),
    });
    if (res.ok) return;
    if (res.status === 429 && attempt < 8) {
      const waitMs = Math.min(60000, 2000 * 2 ** (attempt - 1));
      console.log(`  ...429 write limit, retry ${attempt}/7 in ${waitMs / 1000}s`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }
    throw new Error(`Commit failed: ${res.status} ${await res.text()}`);
  }
}

// --- Pick List summary, ported from PickListService (normalizeLine/buildSummary) ---
function normLine(raw) {
  const orderedQty = Math.max(0, Number(raw?.orderedQty) || 0);
  const pendingQty = Math.max(0, Number(raw?.pendingQty) || 0);
  const requiredQty = Math.max(0, Number(raw?.requiredQty) || Math.max(0, orderedQty - pendingQty));
  const pickedQty = Math.max(0, Number(raw?.pickedQty) || 0);
  const remainingQty = Math.max(0, raw?.remainingQty != null ? Number(raw.remainingQty) || 0 : Math.max(0, requiredQty - pickedQty));
  const line = {
    ...raw, salesOrderId: String(raw?.salesOrderId ?? ""), salesNo: String(raw?.salesNo ?? ""),
    styleNo: String(raw?.styleNo ?? ""), color: String(raw?.color ?? ""), size: String(raw?.size ?? ""),
    group: String(raw?.group ?? ""), requiredQty, pickedQty, remainingQty, pendingQty,
    isAdditional: raw?.isAdditional === true,
    packedIntoPackingListsQty: Math.max(0, Number(raw?.packedIntoPackingListsQty) || 0),
    status: raw?.status ?? "ready",
  };
  let status = line.status;
  if (!["blocked", "pending_stock", "completed"].includes(status)) {
    if (line.remainingQty <= 0) status = "completed";
    else if (!line.barcode) status = line.requiredQty > 0 ? "blocked" : "pending_stock";
    else if (line.requiredQty <= 0) status = "pending_stock";
    else status = line.pickedQty > 0 ? "in_progress" : "ready";
  }
  return { ...line, status };
}
const isPickable = (l) => !l.isAdditional && l.requiredQty > 0 && l.status !== "blocked" && l.status !== "pending_stock";
function buildSummary(rawLines, type) {
  const lines = rawLines.map(normLine);
  const pickable = lines.filter(isPickable);
  const totalRequiredQty = pickable.reduce((s, l) => s + l.requiredQty, 0);
  const totalPickedQty = pickable.reduce((s, l) => s + Math.min(l.pickedQty, l.requiredQty), 0);
  const totalPackedIntoPackingListsQty = lines.reduce((s, l) => s + Math.min(l.packedIntoPackingListsQty, l.pickedQty), 0);
  const pickableLineCount = pickable.length;
  const completedLineCount = pickable.filter((l) => l.remainingQty <= 0).length;
  if (type === "bulk") throw new Error("bulk pick list — not handled by this script");
  let status;
  if (pickableLineCount <= 0 || totalRequiredQty <= 0) status = "Pending";
  else if (completedLineCount >= pickableLineCount || totalPickedQty >= totalRequiredQty) status = "Completed";
  else if (totalPickedQty <= 0) status = "Draft";
  else status = "Partial";
  if (type === "party" && status !== "Pending" && status !== "Draft") status = totalPackedIntoPackingListsQty >= totalRequiredQty ? "Completed" : "Partial";
  const orderMap = new Map();
  for (const l of lines) {
    const o = orderMap.get(l.salesOrderId) ?? { salesOrderId: l.salesOrderId, salesNo: l.salesNo, clientId: l.clientId ?? "", clientName: l.clientName ?? "", requiredQty: 0, pickedQty: 0, pendingQty: 0 };
    if (isPickable(l)) { o.requiredQty += l.requiredQty; o.pickedQty += Math.min(l.pickedQty, l.requiredQty); }
    o.pendingQty += l.pendingQty || 0;
    orderMap.set(l.salesOrderId, o);
  }
  const pickedByLineKey = {};
  for (const l of lines) {
    const key = `${l.salesOrderId}||${l.styleNo}||${l.color}||${l.size}||${l.sleeveType ?? ""}`;
    pickedByLineKey[key] = (pickedByLineKey[key] ?? 0) + l.pickedQty;
  }
  return {
    status, totalRequiredQty, totalPickedQty,
    totalPendingQty: lines.reduce((s, l) => s + l.pendingQty, 0),
    totalAdditionalPickedQty: lines.filter((l) => l.isAdditional).reduce((s, l) => s + l.pickedQty, 0),
    totalPackedIntoPackingListsQty,
    pickableLineCount, completedLineCount,
    orderSummaries: [...orderMap.values()],
    totalRemainingQty: lines.reduce((s, l) => s + l.remainingQty, 0),
    pickedByLineKey,
    partGroups: [...new Set(lines.map((l) => l.group.trim() || "General"))],
  };
}
function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, encodeValue(x)])) } };
}
const patchWrite = (name, data, extra = {}) => ({
  update: { name, fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, encodeValue(v)])) },
  updateMask: { fieldPaths: Object.keys(data) },
  ...extra,
});

async function main() {
  const dcNos = Object.keys(TARGETS);
  console.log(`${APPLY ? "APPLY" : "DRY RUN"} — ${dcNos.length} DC(s)\n`);

  const dcs = (await runQuery("deliveryChallans", fieldFilter("dcNo", "IN", strArray(dcNos))))
    .map((d) => ({ id: docId(d.name), raw: d, ...decodeFields(d.fields) }));
  const missing = dcNos.filter((no) => !dcs.some((dc) => dc.dcNo === no));
  const dupes = dcNos.filter((no) => dcs.filter((dc) => dc.dcNo === no).length > 1);
  if (missing.length) console.log(`NOT FOUND: ${missing.join(", ")}`);
  if (dupes.length) { console.log(`DUPLICATE DC NO.: ${dupes.join(", ")} — aborting`); return; }
  if (!dcs.length) return;

  const dcIds = dcs.map((dc) => dc.id);
  const invoices = [
    ...(await runQuery("invoices", fieldFilter("dcIds", "ARRAY_CONTAINS_ANY", strArray(dcIds)))),
    ...(await runQuery("invoices", fieldFilter("dcId", "IN", strArray(dcIds)))),
  ].map((d) => ({ id: docId(d.name), ...decodeFields(d.fields) }));
  const lrEntries = (await runQuery("lrEntries", fieldFilter("dcId", "IN", strArray(dcIds))))
    .map((d) => ({ id: docId(d.name), ...decodeFields(d.fields) }));

  const plIds = [...new Set(dcs.map((dc) => dc.packingListId).filter(Boolean))];
  for (const dc of dcs.filter((d) => !d.packingListId)) console.log(`SKIP ${dc.dcNo} — no packing list`);
  const allDcsOfPls = (await runQuery("deliveryChallans", fieldFilter("packingListId", "IN", strArray(plIds))))
    .map((d) => ({ id: docId(d.name), raw: d, ...decodeFields(d.fields) }));

  // Read every Packing List + lines first: a Pick List's "fed only by
  // targets" check needs the full target set.
  const pls = [];
  for (const plId of plIds) {
    const plDoc = await getDoc(`packingLists/${plId}`);
    if (!plDoc) { console.log(`SKIP packing list ${plId} — not found`); continue; }
    const pl = { id: plId, raw: plDoc, ...decodeFields(plDoc.fields) };
    pl.lines = (await listDocs(`packingLists/${plId}/lines`)).map((d) => ({ lineId: docId(d.name), raw: d, ...decodeFields(d.fields) }));
    pl.dcs = allDcsOfPls.filter((d) => d.packingListId === plId);
    pls.push(pl);
  }
  const targetPlIds = new Set(pls.map((p) => p.id));

  const pickCache = new Map();
  async function loadPick(pickListId) {
    if (!pickCache.has(pickListId)) {
      const pickDoc = await getDoc(`pickLists/${pickListId}`);
      if (!pickDoc) { pickCache.set(pickListId, null); return null; }
      const pick = { id: pickListId, raw: pickDoc, ...decodeFields(pickDoc.fields) };
      pick.lines = (await listDocs(`pickLists/${pickListId}/lines`)).map((d) => ({ lineId: docId(d.name), raw: d, ...decodeFields(d.fields) }));
      const feeding = [
        ...(await runQuery("packingLists", fieldFilter("pickListIds", "ARRAY_CONTAINS", { stringValue: pickListId }))),
        ...(await runQuery("packingLists", fieldFilter("pickListId", "EQUAL", { stringValue: pickListId }))),
      ].map((d) => docId(d.name));
      pick.feedingPlIds = [...new Set(feeding)];
      pickCache.set(pickListId, pick);
    }
    return pickCache.get(pickListId);
  }

  const plans = [];
  const inventoryCache = new Map();
  for (const pl of pls) {
    const problems = [];
    const outsiders = pl.dcs.filter((d) => !(d.dcNo in TARGETS));
    if (outsiders.length) problems.push(`also holds DC ${outsiders.map((d) => d.dcNo).join(", ")} not in the list`);
    let dcTotal = 0;
    for (const dc of pl.dcs) {
      const qty = Number(dc.totalQty) || 0;
      dcTotal += qty;
      if (dc.dcNo in TARGETS && qty !== TARGETS[dc.dcNo]) problems.push(`${dc.dcNo} qty ${qty} ≠ sheet qty ${TARGETS[dc.dcNo]}`);
      const linked = invoices.filter((inv) => inv.dcId === dc.id || (inv.dcIds ?? []).includes(dc.id));
      if (dc.invoiceId || dc.invoiceNo || linked.length) problems.push(`${dc.dcNo} has an invoice`);
      if ((dc.deliveries ?? []).length) problems.push(`${dc.dcNo} has delivery record(s)`);
      if (dc.balanceClosure) problems.push(`${dc.dcNo} balance already closed`);
      if (lrEntries.some((lr) => lr.dcId === dc.id)) problems.push(`${dc.dcNo} has an LR entry`);
    }
    if (pl.invoiceId) problems.push("packing list has an invoice");
    if (pl.stockDeducted !== true) problems.push("packing list never deducted stock");
    if (pl.packingType === "bulk") problems.push("bulk packing list — not handled");

    const returns = new Map();
    const add = (id, q) => returns.set(id, (returns.get(id) ?? 0) + q);
    let packedTotal = 0;
    for (const line of pl.lines) {
      const qty = Number(line.packedQty) || 0;
      if (qty <= 0) continue;
      packedTotal += qty;
      if (!line.inventoryId) { problems.push(`line ${line.styleNo} ${line.size} x${qty} has no inventoryId`); continue; }
      add(line.inventoryId, qty);
    }
    if (packedTotal !== dcTotal) problems.push(`packed qty ${packedTotal} ≠ DC total ${dcTotal}`);

    // Pick List claims.
    const wholePicks = [];
    const cuts = []; // { pick, line, qty }
    let pickedTotal = 0;
    const pickListIds = [...new Set([...(pl.pickListIds ?? []), pl.pickListId].filter(Boolean))];
    for (const pickListId of pickListIds) {
      const pick = await loadPick(pickListId);
      if (!pick) { problems.push(`pick list ${pickListId} not found`); continue; }
      if (pick.type === "bulk") { problems.push(`pick list ${pick.pickListNo} is bulk`); continue; }
      const otherFeeders = pick.feedingPlIds.filter((id) => !targetPlIds.has(id));
      if (!otherFeeders.length) {
        // Only target Packing Lists use it — delete whole; return its picked qty once.
        if (!plans.some((p) => p.wholePicks.some((k) => k.id === pick.id))) {
          if (!pick.inventoryReserved) for (const line of pick.lines) {
            const qty = Number(line.pickedQty) || 0;
            if (qty <= 0) continue;
            if (!line.inventoryId) { problems.push(`pick line ${line.styleNo} ${line.size} has no inventoryId`); continue; }
            add(line.inventoryId, qty); pickedTotal += qty;
          }
          wholePicks.push(pick);
        }
        continue;
      }
      const claim = new Map();
      for (const line of pl.lines) {
        const sources = Array.isArray(line.sources) ? line.sources : [];
        if (sources.length) {
          for (const s of sources) if (s?.pickListId === pickListId && s?.pickListLineId) claim.set(s.pickListLineId, (claim.get(s.pickListLineId) ?? 0) + (Number(s.qty) || 0));
        } else if (pickListIds.length === 1 && line.pickListLineId) {
          claim.set(line.pickListLineId, (claim.get(line.pickListLineId) ?? 0) + (Number(line.requiredQty) || Number(line.packedQty) || 0));
        }
      }
      if (!claim.size) { problems.push(`can't tell this list's part of shared pick list ${pick.pickListNo}`); continue; }
      for (const [lineId, qty] of claim) {
        if (qty <= 0) continue;
        const line = pick.lines.find((l) => l.lineId === lineId);
        if (!line) { problems.push(`pick line ${lineId} of ${pick.pickListNo} not found`); continue; }
        cuts.push({ pick, line, qty });
        const ret = Math.min(qty, Number(line.pickedQty) || 0);
        if (pick.inventoryReserved || ret <= 0) continue;
        if (!line.inventoryId) { problems.push(`pick line ${line.styleNo} ${line.size} has no inventoryId`); continue; }
        add(line.inventoryId, ret); pickedTotal += ret;
      }
    }

    for (const invId of returns.keys()) {
      if (!inventoryCache.has(invId)) {
        const d = await getDoc(`inventory/${invId}`);
        inventoryCache.set(invId, d ? { id: invId, raw: d, ...decodeFields(d.fields) } : null);
      }
      if (!inventoryCache.get(invId)) problems.push(`inventory ${invId} not found`);
    }
    plans.push({ pl, returns, packedTotal, pickedTotal, wholePicks, cuts, problems });
  }

  for (const p of plans) {
    const status = p.problems.length ? `SKIP — ${p.problems.join("; ")}` : "OK";
    console.log(`${p.pl.packingListNo}  DCs ${p.pl.dcs.map((d) => `${d.dcNo}(${d.totalQty})`).join(" + ")}  ${p.pl.dcs[0]?.clientName ?? ""}  [${status}]`);
    console.log(`    return packed ${p.packedTotal} + picked ${p.pickedTotal} = ${p.packedTotal + p.pickedTotal} pcs to ${p.returns.size} item(s)`);
    const cutPicks = [...new Set(p.cuts.map((c) => c.pick.pickListNo))];
    if (cutPicks.length) console.log(`    shared pick list(s) reduced: ${cutPicks.join(", ")} — ${p.cuts.length} line(s), ${p.cuts.reduce((s, c) => s + c.qty, 0)} pcs`);
    if (p.wholePicks.length) console.log(`    pick list(s) deleted whole: ${p.wholePicks.map((k) => k.pickListNo).join(", ")}`);
    if (process.argv.includes("--verbose")) for (const [invId, qty] of p.returns) {
      const inv = inventoryCache.get(invId);
      console.log(`      ${inv?.styleNo} ${inv?.color} ${inv?.sleeveType ?? ""} ${inv?.size}: stock ${inv?.currentStock} + ${qty}`);
    }
  }
  const ok = plans.filter((p) => !p.problems.length);
  console.log(`\n${ok.length} packing list(s) ready, ${plans.length - ok.length} skipped. DCs: ${ok.reduce((s, p) => s + p.pl.dcs.length, 0)}. Total return: ${ok.reduce((s, p) => s + p.packedTotal + p.pickedTotal, 0)} pcs.`);

  if (!APPLY) { console.log("\nDry run only — re-run with --apply to write."); return; }
  if (!ok.length) return;

  const backupPath = join(__dirname, `pl-delete-return-stock-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const touchedPicks = [...new Map(ok.flatMap((p) => [...p.wholePicks, ...p.cuts.map((c) => c.pick)]).map((k) => [k.id, k])).values()];
  await writeFile(backupPath, JSON.stringify({
    packingLists: ok.map((p) => ({
      dcs: p.pl.dcs.map((d) => d.raw), packingList: p.pl.raw, packingListLines: p.pl.lines.map((l) => l.raw),
      returns: Object.fromEntries(p.returns),
      pickCuts: p.cuts.map((c) => ({ pickListId: c.pick.id, lineId: c.line.lineId, qty: c.qty })),
      wholePickListIds: p.wholePicks.map((k) => k.id),
    })),
    pickLists: touchedPicks.map((k) => ({ pickList: k.raw, lines: k.lines.map((l) => l.raw) })),
    inventoryBefore: [...inventoryCache.values()].filter(Boolean).map((i) => i.raw),
  }, null, 2));
  console.log(`\nBackup written: ${backupPath}`);

  const now = new Date().toISOString();
  const salesOrderIds = new Set();
  const reducedPickIds = new Set();
  for (const p of ok) {
    // Re-read shared pick lines just before writing (an earlier Packing List
    // in this run may have cut the same Pick List) and guard with updateTime.
    const lineWrites = [];
    const cutByLine = new Map();
    for (const c of p.cuts) {
      const key = `${c.pick.id}/${c.line.lineId}`;
      const prev = cutByLine.get(key);
      cutByLine.set(key, { pick: c.pick, lineId: c.line.lineId, qty: (prev?.qty ?? 0) + c.qty });
    }
    for (const c of cutByLine.values()) {
      const fresh = await getDoc(`pickLists/${c.pick.id}/lines/${c.lineId}`);
      if (!fresh) continue;
      const line = decodeFields(fresh.fields);
      if (line.salesOrderId) salesOrderIds.add(line.salesOrderId);
      reducedPickIds.add(c.pick.id);
      const requiredQty = Math.max(0, (Number(line.requiredQty) || 0) - c.qty);
      if (requiredQty <= 0) { lineWrites.push({ delete: fresh.name, currentDocument: { updateTime: fresh.updateTime } }); continue; }
      const pickedQty = Math.max(0, (Number(line.pickedQty) || 0) - c.qty);
      const remainingQty = Math.max(0, requiredQty - pickedQty);
      const keepStatus = line.status === "blocked" || line.status === "pending_stock";
      const data = {
        requiredQty, pickedQty, remainingQty,
        balanceQty: remainingQty + Math.max(0, Number(line.pendingQty) || 0),
        packedIntoPackingListsQty: Math.max(0, (Number(line.packedIntoPackingListsQty) || 0) - c.qty),
        ...(keepStatus ? {} : { status: remainingQty <= 0 ? "completed" : pickedQty > 0 ? "in_progress" : "ready" }),
      };
      lineWrites.push(patchWrite(fresh.name, data, {
        updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
        currentDocument: { updateTime: fresh.updateTime },
      }));
    }
    for (const k of p.wholePicks) for (const so of k.salesOrderIds ?? []) salesOrderIds.add(so);

    const writes = [
      ...p.pl.dcs.map((dc) => ({ delete: dc.raw.name, currentDocument: { updateTime: dc.raw.updateTime } })),
      ...[...p.returns].map(([invId, qty]) => ({
        update: { name: `${DB}/documents/inventory/${invId}`, fields: { updatedAt: { timestampValue: now } } },
        updateMask: { fieldPaths: ["updatedAt"] },
        updateTransforms: [{ fieldPath: "currentStock", increment: { integerValue: String(qty) } }],
        currentDocument: { exists: true },
      })),
      { delete: p.pl.raw.name, currentDocument: { updateTime: p.pl.raw.updateTime } },
      ...p.wholePicks.map((k) => ({ delete: k.raw.name, currentDocument: { updateTime: k.raw.updateTime } })),
      ...lineWrites,
    ];
    if (writes.length > 495) throw new Error(`${p.pl.packingListNo}: ${writes.length} writes exceeds commit limit`);
    await commit(writes);
    const lineDeletes = [...p.pl.lines, ...p.wholePicks.flatMap((k) => k.lines)].map((l) => ({ delete: l.raw.name }));
    for (let i = 0; i < lineDeletes.length; i += 450) await commit(lineDeletes.slice(i, i + 450));
    console.log(`  deleted ${p.pl.packingListNo} + DC ${p.pl.dcs.map((d) => d.dcNo).join(", ")}, returned ${p.packedTotal + p.pickedTotal} pcs (${writes.length} writes)`);
  }

  // Recalculate each reduced Pick List's summary/status.
  for (const pickId of reducedPickIds) {
    const pickDoc = await getDoc(`pickLists/${pickId}`);
    if (!pickDoc) continue;
    const pick = decodeFields(pickDoc.fields);
    const lines = (await listDocs(`pickLists/${pickId}/lines`)).map((d) => decodeFields(d.fields));
    const summary = buildSummary(lines, pick.type);
    await commit([{
      ...patchWrite(pickDoc.name, summary),
      // "items" in the mask but absent from data = delete the legacy field, as the app does.
      updateMask: { fieldPaths: [...Object.keys(summary), "items"] },
      updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
    }]);
    console.log(`  pick list ${pick.pickListNo}: ${pick.status} -> ${summary.status}, picked ${pick.totalPickedQty} -> ${summary.totalPickedQty}`);
  }

  // Re-sync Sales Order Shipped status (PickListService.syncSalesOrderShipment).
  for (const soId of salesOrderIds) {
    const soDoc = await getDoc(`salesOrders/${soId}`);
    if (!soDoc) continue;
    const order = decodeFields(soDoc.fields);
    const ordered = (order.items ?? []).reduce((t, it) => t + (it.itemSizes ?? []).reduce((s, sz) => s + (Number(sz.quantity) || 0), 0), 0);
    const picks = (await runQuery("pickLists", fieldFilter("salesOrderIds", "ARRAY_CONTAINS", { stringValue: soId }))).map((d) => decodeFields(d.fields));
    const picked = picks.reduce((t, k) => {
      const s = (k.orderSummaries ?? []).find((x) => x.salesOrderId === soId);
      return t + (s ? Math.min(Number(s.pickedQty) || 0, Number(s.requiredQty) || 0) : 0);
    }, 0);
    const next = ordered > 0 && picked >= ordered ? "Shipped" : order.status === "Shipped" ? "Confirmed" : order.status;
    if (next !== order.status) {
      await commit([patchWrite(soDoc.name, { status: next }, { updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }] })]);
    }
    console.log(`  sales order ${order.salesNo ?? soId}: ${order.status}${next !== order.status ? ` -> ${next}` : " (unchanged)"}`);
  }
  console.log("\nDone.");
}

main().catch((err) => { console.error(err); process.exit(1); });
