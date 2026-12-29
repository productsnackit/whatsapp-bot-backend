/* =========================================================
    LOCATION STOCK (Live Stock)
    How much of each product is at each client location (the Refill Audit locations):
      • warehouse data (an Excel: location, item, quantity) sets the stock — a count;
      • delivery challans add to it. DCs are sent as PDF (or photo) to the Snackit WhatsApp
        number from the numbers set in Live Stock → Settings, or uploaded on the page; each is
        read (DC number, date, Bill To / Ship To, items and quantities). The same DC number again
        replaces the earlier one. A DC whose location isn't clear waits in the DC inbox; once a
        DC's party is assigned to a location it is remembered;
      • Wendor sales (the reports uploaded on the page, see machineStock.js) take away what the
        machines at that location sold (machines are linked to their location).
    Stock of an item at a location = last count (or 0) + DC quantities since then − sales since
    then. Product names differ between warehouse, DCs and Wendor; one item list links them
    (same cleaned name or a remembered spelling), and two items can be merged.
========================================================= */
import XLSX from "xlsx";
import { hasPage } from "./accessControl.js";
import { matchSite, normaliseText } from "./siteMatcher.js";
import { cleanName, displayName, likeness } from "./supplyParse.js";
import { bestMatches, nameParts, similarity, sure } from "./productMatch.js";
import { storeDashboardFile, storeIncomingMedia } from "./ticketChat.js";
import { sendWhatsApp } from "./whatsapp.js";
import { noteInbound } from "./whatsappOutbox.js";
import { sendPushToUsers } from "./pushNotifications.js";

let db = null;
let onChange = () => {};
// Results are kept until something changes (a count, a DC, sales, a product or price), so the
// pages open at once instead of working everything out again on every visit.
let version = 0;
const results = new Map();
export function stockChanged() { version += 1; results.clear(); }

// A sale whose product isn't known (VendVitor reports give only the slot) is saved as "slot:301".
// It counts in the location's totals (units, value, sales) but not against any product.
const SLOT = "slot:";
export const slotProduct = (position) => `${SLOT}${position}`;
export const slotOfSale = (product) => (String(product || "").startsWith(SLOT) ? String(product).slice(SLOT.length) : null);
export const saleName = (product) => (slotOfSale(product) != null ? `Slot ${slotOfSale(product)} (no product name)` : product);
const changed = () => { stockChanged(); onChange(); };
async function remembered(key, fn, ttl = 10 * 60000) {
  const hit = results.get(key);
  if (hit && hit.version === version && Date.now() - hit.at < ttl) return hit.value;
  const value = await fn();
  results.set(key, { version, at: Date.now(), value });
  return value;
}
const IST = 330 * 60000;
const istDay = (date = new Date()) => new Date(new Date(date).getTime() + IST).toISOString().slice(0, 10);
const addDays = (date, days) => { const day = new Date(`${date}T00:00:00Z`); day.setUTCDate(day.getUTCDate() + days); return day.toISOString().slice(0, 10); };
const last10 = (phone) => String(phone || "").replace(/\D/g, "").slice(-10);
const round = (value) => Math.round(Number(value) * 1000) / 1000;
// The DC's Unit column. Pack sizes in names (32g, 500gm, 200ml) are never quantities.
const UNIT_WORDS = "nos|no|pcs|pc|piece|pieces|kg|kgs|box|boxes|pkt|pkts|packet|packets|ltr|ltrs|bottle|bottles|tray|trays|bunch|units?|ea|dozen|doz";

export async function ensureLocationStock(database, { onChanged } = {}) {
  db = database;
  if (onChanged) onChange = onChanged;
  await db.query(`
    CREATE TABLE IF NOT EXISTS stock_items (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, aliases TEXT[] NOT NULL DEFAULT '{}',
      unit TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS stock_moves (
      id SERIAL PRIMARY KEY, location_id INTEGER NOT NULL, item_id INTEGER NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, qty NUMERIC NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT NOW(), ref TEXT, raw_name TEXT, by TEXT
    );
    CREATE INDEX IF NOT EXISTS stock_moves_loc_idx ON stock_moves (location_id, item_id, at);
    CREATE TABLE IF NOT EXISTS stock_dcs (
      id SERIAL PRIMARY KEY, ref TEXT, location_id INTEGER, party TEXT, ship_to TEXT, dc_date DATE, dc_at TIMESTAMPTZ,
      lines JSONB NOT NULL DEFAULT '[]', units NUMERIC NOT NULL DEFAULT 0, file_url TEXT, from_phone TEXT, source TEXT,
      status TEXT NOT NULL DEFAULT 'unassigned', problem TEXT, by TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS stock_dcs_ref_idx ON stock_dcs (ref) WHERE ref IS NOT NULL;
    CREATE TABLE IF NOT EXISTS stock_party_links (party_key TEXT PRIMARY KEY, location_id INTEGER NOT NULL);
    -- Price of one unit (MRP from closing stock, or set on the page), for stock values.
    ALTER TABLE stock_items ADD COLUMN IF NOT EXISTS price NUMERIC, ADD COLUMN IF NOT EXISTS price_from TEXT;
    -- The Product List (Wendor's active products): the master names every other name links to.
    ALTER TABLE stock_items
      ADD COLUMN IF NOT EXISTS in_list BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS wendor_ids TEXT[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS brand TEXT,
      ADD COLUMN IF NOT EXISTS price_ok BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS price_options NUMERIC[] NOT NULL DEFAULT '{}';
    -- Two names the admin said are different products (not asked again).
    CREATE TABLE IF NOT EXISTS stock_item_not_same (a INTEGER NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (a, b));
    -- Each closing stock taken (on the Closing Stock page or uploaded), to look back and export.
    CREATE TABLE IF NOT EXISTS stock_closings (
      id SERIAL PRIMARY KEY, location_id INTEGER NOT NULL, at TIMESTAMPTZ NOT NULL, day DATE NOT NULL,
      lines JSONB NOT NULL DEFAULT '[]', units NUMERIC NOT NULL DEFAULT 0, expired NUMERIC NOT NULL DEFAULT 0, value NUMERIC,
      source TEXT, file_name TEXT, note TEXT, by TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS stock_closings_loc_idx ON stock_closings (location_id, at);
  `);
  setTimeout(() => seedProductList().catch((err) => console.log("PRODUCT LIST SEED ERROR:", err.message)), 5000);
}

/* ---------- Items: one list for warehouse, DC and Wendor names ---------- */
let itemCache = { at: 0, rows: [] };
// Product names for reports: a Wendor name → its Product List name (same cleaned name or a
// remembered spelling), else the Wendor name tidied.
export async function productNamer() {
  const list = await items();
  const byKey = new Map();
  for (const item of list) { byKey.set(item.key, item.name); for (const alias of item.aliases || []) if (!byKey.has(alias)) byKey.set(alias, item.name); }
  const memo = new Map();
  return (raw) => {
    if (!memo.has(raw)) memo.set(raw, slotOfSale(raw) != null ? saleName(raw) : byKey.get(cleanName(raw)) || String(raw || "").replace(/\s+/g, " ").trim());
    return memo.get(raw);
  };
}

async function items() {
  if (Date.now() - itemCache.at < 30000) return itemCache.rows;
  const { rows } = await db.query(
    `SELECT id, name, key, aliases, unit, price::float AS price, price_from, in_list, wendor_ids, brand, price_ok,
       ARRAY(SELECT unnest(price_options)::float) AS price_options FROM stock_items ORDER BY name`
  );
  for (const row of rows) row.parts = nameParts(row.name);
  itemCache = { at: Date.now(), rows };
  return rows;
}
// The item for a name: same cleaned name or a remembered spelling; else the Product List product
// it surely is (spelling slips, short names — see productMatch.js), remembered as its spelling;
// else a new item, which the Product List page asks the admin about.
export async function itemFor(name, unit = null, { price = null } = {}) {
  const key = cleanName(name);
  if (!key) return null;
  const list = await items();
  const found = list.find((item) => item.key === key || (item.aliases || []).includes(key));
  if (found) return found.id;
  const match = sure(bestMatches(name, list.filter((item) => item.in_list), { price }));
  if (match) {
    await db.query("UPDATE stock_items SET aliases = array_append(aliases, $2) WHERE id = $1 AND NOT ($2 = ANY(aliases))", [match.id, key]);
    itemCache.at = 0;
    return match.id;
  }
  const { rows } = await db.query(
    "INSERT INTO stock_items (name, key, unit) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET key = EXCLUDED.key RETURNING id",
    [displayName(name).slice(0, 160), key, unit]
  );
  itemCache.at = 0;
  return rows[0].id;
}

// Two names are one product: everything of "from" moves to "into", whose name stays; "from"'s
// spellings are remembered for "into".
async function mergeItems(from, into) {
  if (!from || !into || from === into) return { error: "Choose two different items" };
  const { rows } = await db.query("SELECT * FROM stock_items WHERE id = ANY($1)", [[from, into]]);
  const old = rows.find((row) => row.id === from);
  const keep = rows.find((row) => row.id === into);
  if (!old || !keep) return { error: "Item not found" };
  await db.query("UPDATE stock_moves SET item_id = $2 WHERE item_id = $1", [from, into]);
  await db.query(
    `UPDATE stock_items SET aliases = (SELECT ARRAY(SELECT DISTINCT unnest(aliases || $2::text[]))),
       wendor_ids = (SELECT ARRAY(SELECT DISTINCT unnest(wendor_ids || $3::text[]))), in_list = in_list OR $4,
       brand = COALESCE(brand, $5), price_options = (SELECT ARRAY(SELECT DISTINCT unnest(price_options || $6::numeric[])))
     WHERE id = $1`,
    [into, [old.key, ...(old.aliases || [])], old.wendor_ids || [], old.in_list, old.brand, old.in_list && old.price != null ? [old.price] : []]
  );
  if (old.price != null) await db.query("UPDATE stock_items SET price = $2, price_from = $3 WHERE id = $1 AND price IS NULL", [into, old.price, old.price_from]);
  // Two Product List products with different prices: the admin confirms which.
  await db.query("UPDATE stock_items SET price_ok = FALSE WHERE id = $1 AND array_length(price_options, 1) > 1 AND NOT price_ok", [into]);
  await db.query("DELETE FROM stock_items WHERE id = $1", [from]);
  await db.query("DELETE FROM stock_item_not_same WHERE a = $1 OR b = $1", [from]);
  // DC lines keep pointing at the right item.
  await db.query(`UPDATE stock_dcs SET lines = (SELECT jsonb_agg(CASE WHEN (line->>'item_id')::int = $1 THEN jsonb_set(line, '{item_id}', to_jsonb($2::int)) ELSE line END) FROM jsonb_array_elements(lines) AS line) WHERE lines @> $3::jsonb`, [from, into, JSON.stringify([{ item_id: from }])]);
  itemCache.at = 0;
  changed();
  return { success: true };
}

/* ---------- Locations ---------- */
async function locations() {
  const { rows } = await db.query("SELECT id, name, machine_code FROM audit_locations ORDER BY name").catch(() => ({ rows: [] }));
  return rows;
}
const partyKey = (text) => normaliseText(text).replace(/\b(pvt|private|ltd|limited|india|technologies|technology|solutions)\b/g, "").replace(/\s+/g, " ").trim();
// A DC's location: a remembered party, else the Ship To / Bill To text matched to a location.
async function locationForParty(...texts) {
  for (const text of texts.filter(Boolean)) {
    const { rows } = await db.query("SELECT location_id FROM stock_party_links WHERE party_key = $1", [partyKey(text)]);
    if (rows[0]) return rows[0].location_id;
  }
  const list = await locations();
  for (const text of texts.filter(Boolean)) {
    const exact = list.find((location) => partyKey(location.name) === partyKey(text));
    if (exact) return exact.id;
    const site = await matchSite(text).catch(() => null);
    if (site?.site_match === "site" && site.site_id) return site.site_id;
  }
  return null;
}

/* ---------- Reading a delivery challan ---------- */
// From the DC's text (PDF text, or a photo read by OCR): number, date, Bill To, Ship To, items.
export function parseDcText(text) {
  const raw = String(text || "").replace(/\r/g, "");
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
  const after = (label) => {
    const index = lines.findIndex((line) => new RegExp(`^${label}\\b`, "i").test(line));
    if (index < 0) return null;
    const rest = lines[index].replace(new RegExp(`^${label}\\s*:?\\s*`, "i"), "").trim();
    return rest && !/^(ship to|bill to)$/i.test(rest) ? rest : lines[index + 1] || null;
  };
  // The DC number: after "Invoice No." / "Challan No." / "DC No." on that line, or on the next
  // few lines (in a box its label sits on one line and the number below, e.g. "MAC1869").
  const CODE = /\b([A-Z]{1,6}[-/]?\d{3,12})\b/;
  let ref = null;
  const labelAt = lines.findIndex((line) => /\b(invoice|challan|dc|delivery\s*note|bill)\s*(no|number|#)\b/i.test(line));
  if (labelAt >= 0) {
    const sameLine = lines[labelAt].replace(/^.*?\b(?:invoice|challan|dc|delivery\s*note|bill)\s*(?:no|number|#)\.?\s*:?\s*/i, "");
    ref = (sameLine.match(CODE) || [])[1] || null;
    for (let index = labelAt + 1; !ref && index <= labelAt + 4 && index < lines.length; index += 1) ref = (lines[index].match(CODE) || [])[1] || null;
  }
  if (!ref) ref = (raw.match(/\b([A-Z]{2,6}\d{5,12})\b/) || [])[1] || null;
  const date = raw.match(/\b(\d{2})[-/](\d{2})[-/](\d{4})(?:,?\s*(\d{1,2}):(\d{2})\s*([AP]M))?/i);
  let dcAt = null;
  if (date) {
    let hour = date[4] ? Number(date[4]) % 12 + (/pm/i.test(date[6]) ? 12 : 0) : 12;
    dcAt = new Date(`${date[3]}-${date[2]}-${date[1]}T${String(hour).padStart(2, "0")}:${date[5] || "00"}:00+05:30`);
    if (Number.isNaN(dcAt.getTime())) dcAt = null;
  }
  let party = after("Bill To");
  if (party && /^(ship to)$/i.test(party)) party = null;
  let shipTo = after("Ship To");
  if (shipTo && /^#|item name/i.test(shipTo)) shipTo = null;
  // Items: rows numbered 1, 2, 3… each ending with "<quantity> <unit>"; a long name can wrap.
  const start = raw.search(/item\s*name/i);
  const end = raw.search(/\n\s*total\b/i);
  const body = raw.slice(start >= 0 ? start : 0, end > start ? end : undefined).replace(/item\s*name.*?\n/i, "\n").replace(/\s+/g, " ");
  const rows = [];
  let cursor = 0;
  const qtyUnit = new RegExp(`(?:^|\\s)(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS})\\b`, "i");
  for (let number = 1; number <= 400; number += 1) {
    const startAt = body.slice(cursor).search(new RegExp(`(?:^|\\s)${number}\\s+(?=\\S)`));
    if (startAt < 0) break;
    const rest = body.slice(cursor + startAt).replace(new RegExp(`^\\s*${number}\\s+`), "");
    // The quantity is the first "<number> <unit>" in the row (pack sizes like 32g never match).
    const found = rest.match(qtyUnit);
    if (!found) break;
    const before = rest.slice(0, found.index);
    const afterUnit = rest.slice(found.index + found[0].length);
    // A long name can wrap onto a line after the quantity: those words belong to the name.
    const nextAt = afterUnit.search(new RegExp(`(?:^|\\s)${number + 1}\\s+(?=\\S)`));
    const wrapped = (nextAt >= 0 ? afterUnit.slice(0, nextAt) : afterUnit).trim();
    const name = `${before.replace(/(\s+\d{2}\/\d{2}\/\d{4}){1,2}\s*$/, "").replace(/\s+\d{4,8}$/, "").replace(/(\s+\d{2}\/\d{2}\/\d{4}){1,2}\s*$/, "").trim()} ${wrapped}`.replace(/\s+/g, " ").trim();
    const unit = found[2].toLowerCase();
    rows.push({ name, qty: Number(found[1]) * (/^(dozen|doz)$/.test(unit) ? 12 : 1), unit: /^(kg|kgs)$/.test(unit) ? "kg" : "pcs" });
    cursor = cursor + startAt + (body.slice(cursor + startAt).length - afterUnit.length) + (nextAt >= 0 ? nextAt : afterUnit.length);
  }
  return { ref, dc_at: dcAt, party, ship_to: shipTo, lines: rows };
}

// A PDF's text pieces with their place on the page (x from the left, y from the bottom).
// A broken PDF gives an error, never a crash.
export async function pdfPages(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 });
  const doc = await task.promise;
  const pages = [];
  try {
    for (let number = 1; number <= Math.min(doc.numPages, 10); number += 1) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      pages.push(content.items.filter((item) => String(item.str || "").trim()).map((item) => ({ text: String(item.str).trim(), x: item.transform[4], y: item.transform[5], w: item.width || 0 })));
    }
  } finally {
    await doc.destroy().catch(() => {});
  }
  return pages;
}

// Text line by line, cells on one line kept apart by two spaces ("21069099  12", never "2106909912").
function pagesText(pages) {
  return pages.map((items) => {
    const lines = [];
    for (const item of items) {
      let line = lines.find((entry) => Math.abs(entry.y - item.y) < 3);
      if (!line) { line = { y: item.y, cells: [] }; lines.push(line); }
      line.cells.push(item);
    }
    return lines.sort((a, b) => b.y - a.y).map((line) => line.cells.sort((a, b) => a.x - b.x).map((cell) => cell.text).join("  ")).join("\n");
  }).join("\n");
}

export async function pdfText(buffer) {
  return pagesText(await pdfPages(buffer));
}

/* The item table of a DC, read by its columns as a person would: the header row (Item name …
   Quantity … Unit) gives each column's place; each row starts at its number in the "#" column;
   a long name wrapped onto lines above and below the row still belongs to that row; HSN, dates
   and GST in other columns never get into the name. Returns [] when there's no such table. */
export function dcTableFromPages(pages) {
  const out = [];
  let columns = null;
  for (const items of pages) {
    const isName = (text) => /^(item\s*name|item|items|particulars|product|product\s*name|description(\s*of\s*goods)?)$/i.test(text);
    const isQty = (text) => /^(qty|quantity)\.?$/i.test(text);
    const nameHead = items.find((item) => isName(item.text) && items.some((other) => isQty(other.text) && Math.abs(other.y - item.y) < 3));
    let top = Infinity;
    if (nameHead) {
      const header = items.filter((item) => Math.abs(item.y - nameHead.y) < 3).sort((a, b) => a.x - b.x);
      columns = header.map((cell, index) => {
        const prev = header[index - 1];
        const next = header[index + 1];
        return {
          text: cell.text,
          from: prev ? (prev.x + prev.w + cell.x) / 2 : -Infinity,
          to: next ? (cell.x + cell.w + next.x) / 2 : Infinity,
        };
      });
      top = nameHead.y - 2;
    }
    if (!columns) continue;
    const columnOf = (item) => columns.findIndex((column) => item.x + item.w / 2 >= column.from && item.x + item.w / 2 < column.to);
    const nameAt = columns.findIndex((column) => isName(column.text));
    const qtyAt = columns.findIndex((column) => isQty(column.text));
    const unitAt = columns.findIndex((column) => /^(unit|uom|units)$/i.test(column.text));
    const numberAt = columns.findIndex((column) => /^(#|s\.?\s*no\.?|sl\.?\s*no\.?|sr\.?\s*no\.?|no\.?)$/i.test(column.text));
    const below = items.filter((item) => item.y < top);
    // The table ends at its "Total" row.
    const totalRow = below.filter((item) => /^(grand\s*)?total$/i.test(item.text)).sort((a, b) => b.y - a.y)[0];
    const rows = below.filter((item) => !totalRow || item.y > totalRow.y + 2);
    const anchors = rows.filter((item) => columnOf(item) === (numberAt >= 0 ? numberAt : qtyAt) && /^\d+(\.\d+)?$/.test(item.text)).sort((a, b) => b.y - a.y);
    if (!anchors.length) continue;
    const nearest = (item) => anchors.reduce((best, anchor) => (Math.abs(anchor.y - item.y) < Math.abs(best.y - item.y) ? anchor : best), anchors[0]);
    const byRow = new Map(anchors.map((anchor) => [anchor, { name: [], qty: null, unit: null }]));
    for (const item of rows) {
      const column = columnOf(item);
      const row = byRow.get(nearest(item));
      if (column === nameAt) row.name.push(item);
      else if (column === qtyAt && /^\d+(\.\d+)?$/.test(item.text.replace(/,/g, ""))) row.qty = row.qty ?? Number(item.text.replace(/,/g, ""));
      else if (column === unitAt) row.unit = row.unit || item.text;
    }
    for (const anchor of anchors) {
      const row = byRow.get(anchor);
      const name = row.name.sort((a, b) => b.y - a.y || a.x - b.x).map((item) => item.text).join(" ").replace(/\s+/g, " ").trim();
      if (!name || !(row.qty > 0)) continue;
      const unit = String(row.unit || "").toLowerCase();
      out.push({ name, qty: row.qty * (/^(dozen|doz)$/.test(unit) ? 12 : 1), unit: /^(kg|kgs)$/.test(unit) ? "kg" : "pcs" });
    }
  }
  return out;
}
async function imageText(buffer) {
  const { createWorker } = await import("tesseract.js");
  const worker = await createWorker("eng");
  try { return (await worker.recognize(buffer)).data.text; } finally { await worker.terminate().catch(() => {}); }
}

/* Saves a DC: its lines become stock at its location (or it waits in the inbox). The same DC
   number again replaces the earlier one. Returns the saved DC. */
async function saveDc({ parsed, fileUrl, fromPhone, source, by, locationId = null }) {
  const location = locationId || await locationForParty(parsed.ship_to, parsed.party);
  const lines = [];
  for (const line of parsed.lines) lines.push({ ...line, item_id: await itemFor(line.name, line.unit) });
  const units = lines.reduce((sum, line) => sum + line.qty, 0);
  const problem = !lines.length ? "No items could be read" : !location ? "Location not clear" : null;
  const status = problem ? (lines.length ? "unassigned" : "unreadable") : "added";
  let dc;
  if (parsed.ref) {
    const { rows: old } = await db.query("SELECT id FROM stock_dcs WHERE ref = $1", [parsed.ref]);
    if (old[0]) {
      await db.query("DELETE FROM stock_moves WHERE kind = 'dc' AND ref = $1", [parsed.ref]);
      const { rows } = await db.query(
        `UPDATE stock_dcs SET location_id = $2, party = $3, ship_to = $4, dc_date = $5, dc_at = $6, lines = $7, units = $8, file_url = COALESCE($9, file_url),
           from_phone = COALESCE($10, from_phone), source = $11, status = $12, problem = $13, by = $14, created_at = NOW() WHERE id = $1 RETURNING *`,
        [old[0].id, location, parsed.party, parsed.ship_to, parsed.dc_at ? istDay(parsed.dc_at) : null, parsed.dc_at, JSON.stringify(lines), units, fileUrl, fromPhone, source, status, problem, by]
      );
      dc = { ...rows[0], replaced: true };
    }
  }
  if (!dc) {
    const { rows } = await db.query(
      `INSERT INTO stock_dcs (ref, location_id, party, ship_to, dc_date, dc_at, lines, units, file_url, from_phone, source, status, problem, by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
      [parsed.ref, location, parsed.party, parsed.ship_to, parsed.dc_at ? istDay(parsed.dc_at) : null, parsed.dc_at, JSON.stringify(lines), units, fileUrl, fromPhone, source, status, problem, by]
    );
    dc = rows[0];
  }
  if (status === "added") await addDcMoves(dc);
  changed();
  return dc;
}

async function addDcMoves(dc) {
  await db.query("DELETE FROM stock_moves WHERE kind = 'dc' AND ref = $1", [dc.ref || `dc-${dc.id}`]);
  for (const line of dc.lines || []) {
    if (!line.item_id || !(line.qty > 0)) continue;
    await db.query("INSERT INTO stock_moves (location_id, item_id, kind, qty, at, ref, raw_name, by) VALUES ($1, $2, 'dc', $3, $4, $5, $6, $7)",
      [dc.location_id, line.item_id, line.qty, dc.dc_at || dc.created_at, dc.ref || `dc-${dc.id}`, line.name, dc.by]);
  }
}

export async function readDcFile({ buffer, mime, fileName, fileUrl, fromPhone, source, by, locationId = null }) {
  const isPdf = /pdf/i.test(mime || "") || /\.pdf$/i.test(fileName || "");
  const pages = isPdf ? await pdfPages(buffer) : null;
  const text = isPdf ? pagesText(pages) : await imageText(buffer);
  const parsed = parseDcText(text);
  // A PDF's table read by its columns is surer than reading its text line by line.
  const table = isPdf ? dcTableFromPages(pages) : [];
  if (table.length) parsed.lines = table;
  if (!parsed.lines.length && isPdf) parsed.problem = "No items could be read";
  return saveDc({ parsed, fileUrl, fromPhone, source: isPdf ? source : `${source} (photo)`, by, locationId });
}

/* An Excel of DCs (the billing software's sales export): one row per item with Date,
   Invoice No., Party Name, Item Name, Quantity, Unit…; each Invoice No. is one DC. Sale returns
   are left out. Prices aren't taken: UnitPrice there is the cost before tax, not the MRP. */
export function dcsFromExcel(buffer) {
  const workbook = XLSX.read(buffer, { type: "buffer", cellDates: false });
  const dcs = new Map();
  for (const sheetName of workbook.SheetNames) {
    const sheet = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: "", raw: false });
    // The same cells unformatted: a real Excel date is a day number, read without guessing its format.
    const rawSheet = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: "", raw: true });
    const headerAt = sheet.findIndex((row) => row.some((cell) => /item\s*name/i.test(String(cell))) && row.some((cell) => /^qty$|quantity/i.test(String(cell).trim())));
    if (headerAt < 0) continue;
    const header = sheet[headerAt].map((cell) => String(cell).trim().toLowerCase());
    const find = (pattern) => header.findIndex((cell) => pattern.test(cell));
    const col = {
      date: find(/^date$|invoice\s*date|dc\s*date/), ref: find(/invoice|challan|dc\s*no|txn|bill\s*no/), party: find(/party|customer|bill\s*to/),
      item: find(/item\s*name/), qty: find(/^qty$|quantity/), unit: find(/^unit$|uom/), type: find(/transaction\s*type|^type$/),
    };
    for (const [index, row] of sheet.entries()) {
      if (index <= headerAt) continue;
      const name = String(row[col.item] || "").replace(/\s+/g, " ").trim();
      const qty = Number(String(row[col.qty] || "").replace(/[, ]/g, ""));
      if (!name || !(qty > 0) || /^(grand\s*)?total$/i.test(name)) continue;
      if (col.type >= 0 && /return|cancel/i.test(String(row[col.type]))) continue;
      const ref = String(row[col.ref] || "").trim() || `${sheetName}`;
      if (!dcs.has(ref)) {
        // Dates as written in India: 05/11/2026 is 5 Nov (also 5-11-2026, 2026-11-05).
        const serial = rawSheet[index]?.[col.date];
        const code = typeof serial === "number" ? XLSX.SSF.parse_date_code(serial) : null;
        const text = String(row[col.date] || "").trim();
        const dmy = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
        const ymd = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
        const day = code ? `${code.y}-${String(code.m).padStart(2, "0")}-${String(code.d).padStart(2, "0")}` : dmy ? `${dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}` : ymd ? ymd[0] : null;
        const at = day ? new Date(`${day}T12:00:00+05:30`) : null;
        dcs.set(ref, { ref, dc_at: at && !Number.isNaN(at.getTime()) ? at : null, party: col.party >= 0 ? String(row[col.party] || "").trim() || null : null, ship_to: null, lines: [] });
      }
      const unit = String(row[col.unit] || "").toLowerCase();
      dcs.get(ref).lines.push({ name, qty: qty * (/^(dozen|doz)/.test(unit) ? 12 : 1), unit: /^(kg|kgs)$/.test(unit) ? "kg" : "pcs" });
    }
  }
  return [...dcs.values()];
}

export async function readDcExcel({ buffer, fileUrl, by, locationId = null }) {
  const saved = [];
  for (const parsed of dcsFromExcel(buffer)) saved.push(await saveDc({ parsed, fileUrl, fromPhone: null, source: "excel", by, locationId }));
  return saved;
}

/* ---------- DCs on WhatsApp from the DC numbers ---------- */
async function dcSenders() {
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'stock_dc_senders'").catch(() => ({ rows: [] }));
  try { return JSON.parse(rows[0]?.value || "[]"); } catch { return []; }
}

export async function handleStockDcWhatsApp(msg) {
  if (!db || !msg?.from || !["document", "image"].includes(msg.type)) return false;
  const senders = await dcSenders();
  const sender = senders.find((item) => last10(item.phone) === last10(msg.from));
  if (!sender) return false;
  const isPdf = msg.type === "document" && (/pdf/i.test(msg.document?.mime_type || "") || /\.pdf$/i.test(msg.document?.filename || ""));
  if (msg.type === "document" && !isPdf) return false; // e.g. an Excel order goes on to the rest of the bot
  await noteInbound(msg.from);
  try {
    const media = await storeIncomingMedia(msg);
    if (!media?.url) throw new Error("Couldn't download the file");
    const { default: axios } = await import("axios");
    const file = await axios.get(media.url, { responseType: "arraybuffer", timeout: 30000 });
    const dc = await readDcFile({ buffer: Buffer.from(file.data), mime: isPdf ? "application/pdf" : "image", fileName: media.fileName, fileUrl: media.url, fromPhone: msg.from, source: "whatsapp", by: sender.name || msg.from });
    const { rows } = dc.location_id ? await db.query("SELECT name FROM audit_locations WHERE id = $1", [dc.location_id]) : { rows: [] };
    const where = rows[0]?.name;
    const reply = dc.status === "added"
      ? `✅ DC ${dc.ref || ""} read${dc.replaced ? " (replaced the earlier one)" : ""}: ${dc.lines.length} items, ${round(dc.units)} units added to *${where}*'s stock.${!isPdf ? "\nIt was a photo: please check the items on Live Stock → DC inbox." : ""}`
      : dc.status === "unassigned"
        ? `📥 DC ${dc.ref || ""} read: ${dc.lines.length} items, but the location isn't clear${dc.party ? ` ("${dc.party}")` : ""}. Assign it on Live Stock → DC inbox; it will be remembered next time.`
        : `⚠️ Couldn't read the items on this DC${dc.ref ? ` (${dc.ref})` : ""}. Please send the PDF from the billing software, or add it on Live Stock → DC inbox.`;
    await sendWhatsApp(msg.from, reply);
    if (dc.status !== "added") sendPushToUsers(db, ["admin"], { title: "DC needs attention", body: `${dc.ref || "A DC"}: ${dc.problem}`, view: "live-stock" }).catch(() => {});
  } catch (err) {
    console.log("STOCK DC WHATSAPP ERROR:", err.message);
    await sendWhatsApp(msg.from, "⚠️ Couldn't read that DC. Please send it again, or upload it on Live Stock.").catch(() => {});
  }
  return true;
}

/* ---------- Warehouse data: counts per location and item ---------- */
function readWarehouse(base64) {
  const workbook = XLSX.read(Buffer.from(String(base64).replace(/^data:[^,]+,/, ""), "base64"), { type: "buffer" });
  const out = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: "", raw: false });
    const headerAt = sheet.findIndex((row) => row.some((cell) => /item|product|sku|name/i.test(String(cell))) && row.some((cell) => /qty|quantity|stock|count|closing|balance/i.test(String(cell))));
    if (headerAt < 0) continue;
    const header = sheet[headerAt].map((cell) => String(cell).trim().toLowerCase());
    const find = (pattern, not = null) => header.findIndex((cell) => pattern.test(cell) && !(not && not.test(cell)));
    const col = {
      location: find(/location|site|client|company|place|store/),
      item: find(/item|product|sku|name/, /location|site|client|company/),
      qty: find(/closing|balance|stock|qty|quantity|count/),
      unit: find(/^unit|uom/),
      expired: find(/expir|damage/),
      price: find(/mrp|price|rate/),
    };
    if (col.item < 0 || col.qty < 0) continue;
    for (const row of sheet.slice(headerAt + 1)) {
      const item = String(row[col.item] || "").trim();
      if (/^(grand\s*)?total$/i.test(item)) continue;
      const qty = Number(String(row[col.qty] || "").replace(/[, ]/g, "")); // blank = none left
      const expired = col.expired >= 0 ? Number(String(row[col.expired] || "").replace(/[, ]/g, "")) || 0 : 0;
      const price = col.price >= 0 ? Number(String(row[col.price] || "").replace(/[₹, ]/g, "")) || null : null;
      if (!item || Number.isNaN(qty)) continue;
      // No location column: the location is chosen on upload, or read from the file / sheet name.
      out.push({ location: col.location >= 0 ? String(row[col.location] || "").trim() : null, sheet: sheetName, item, qty, expired, price, unit: col.unit >= 0 ? String(row[col.unit] || "").trim() : "" });
    }
  }
  return out;
}

/* ---------- Product List ---------- */
function productsFromExcel(buffer) {
  const workbook = XLSX.read(buffer, { type: "buffer" });
  const out = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: "", raw: false });
    const headerAt = sheet.findIndex((row) => row.some((cell) => /product\s*name|item\s*name/i.test(String(cell))));
    if (headerAt < 0) continue;
    const header = sheet[headerAt].map((cell) => String(cell).trim().toLowerCase());
    const col = {
      id: header.findIndex((cell) => /^(product\s*)?id$|product\s*code|sku/.test(cell)),
      name: header.findIndex((cell) => /product\s*name|item\s*name/.test(cell)),
      price: header.findIndex((cell) => /price|mrp|rate/.test(cell)),
      brand: header.findIndex((cell) => /brand\s*name|^brand$/.test(cell)),
      status: header.findIndex((cell) => /^status$/.test(cell)),
    };
    for (const row of sheet.slice(headerAt + 1)) {
      const name = String(row[col.name] || "").replace(/\s+/g, " ").trim();
      if (!name) continue;
      if (col.status >= 0 && /^(false|inactive|no)$/i.test(String(row[col.status]).trim())) continue;
      const price = Number(String(row[col.price] ?? "").replace(/[₹, ]/g, ""));
      out.push({ id: col.id >= 0 ? String(row[col.id] || "").trim() || null : null, name, price: price > 0 ? price : null, brand: col.brand >= 0 ? String(row[col.brand] || "").trim() || null : null });
    }
  }
  return out;
}

// Wendor's "Product Active List" PDF: "25823  Coca-Cola Zero Sugar Can (300ml)  40  28  1344010  Universal  True …";
// a long name wraps onto the next line.
function productsFromPdf(text) {
  const out = [];
  for (const line of String(text || "").split("\n").map((item) => item.trim()).filter(Boolean)) {
    const cells = line.split(/\s{2,}/);
    if (/^\d{4,7}$/.test(cells[0]) && cells[1] && /[a-z]/i.test(cells[1])) {
      const price = Number(String(cells[2] || "").replace(/[₹,]/g, ""));
      const brandAt = cells.findIndex((cell, index) => index > 2 && /^\d{6,8}$/.test(cell));
      out.push({ id: cells[0], name: cells[1].trim(), price: price > 0 ? price : null, brand: brandAt > 0 ? cells[brandAt + 1] || null : null });
    } else if (out.length && cells.length === 1 && /^[a-z(]/i.test(line) && !/product (active )?list|page \d|product id/i.test(line)) {
      out[out.length - 1].name = `${out[out.length - 1].name} ${line}`.trim(); // the name's second line
    }
  }
  return out;
}

// Each row of the list is one product (a name listed twice stays two products, which the page
// asks the admin to confirm as one). A product is found again by its Wendor ID, else by its name.
async function importProducts(rows) {
  itemCache.at = 0;
  const list = await items();
  const byWendor = new Map();
  const byKey = new Map();
  for (const item of list) {
    for (const id of item.wendor_ids || []) byWendor.set(id, item);
    byKey.set(item.key, item);
    for (const alias of item.aliases || []) if (!byKey.has(alias)) byKey.set(alias, item);
  }
  let added = 0;
  let updated = 0;
  const seen = new Set();
  for (const row of rows) {
    const key = cleanName(row.name);
    if (!key || (row.id && seen.has(row.id))) continue;
    if (row.id) seen.add(row.id);
    let found = row.id ? byWendor.get(row.id) : null;
    // Same name: that product, unless it is already another listed product (a name listed twice).
    if (!found) {
      const named = byKey.get(key);
      if (named && !(named.in_list && (named.wendor_ids || []).length && row.id && !(named.wendor_ids || []).includes(row.id))) found = named;
    }
    const name = displayName(row.name).slice(0, 160);
    if (found) {
      await db.query(
        `UPDATE stock_items SET in_list = TRUE, name = $2, brand = COALESCE($4, brand),
           wendor_ids = CASE WHEN $3::text IS NULL OR $3 = ANY(wendor_ids) THEN wendor_ids ELSE array_append(wendor_ids, $3) END,
           price = CASE WHEN COALESCE(price_from, '') = 'page' OR $5::numeric IS NULL THEN price ELSE $5 END,
           price_from = CASE WHEN COALESCE(price_from, '') = 'page' OR $5::numeric IS NULL THEN price_from ELSE 'product list' END
         WHERE id = $1`,
        [found.id, name, row.id || null, row.brand || null, row.price ?? null]
      );
      found.in_list = true;
      if (row.id) { found.wendor_ids = [...new Set([...(found.wendor_ids || []), row.id])]; byWendor.set(row.id, found); }
      updated += 1;
    } else {
      const uniqueKey = byKey.has(key) ? `${key} ~${row.id || added}` : key;
      const { rows: saved } = await db.query(
        `INSERT INTO stock_items (name, key, in_list, wendor_ids, brand, price, price_from) VALUES ($1, $2, TRUE, $3, $4, $5, $6)
         ON CONFLICT (key) DO NOTHING RETURNING id, key, aliases, wendor_ids, in_list`,
        [name, uniqueKey, row.id ? [row.id] : [], row.brand || null, row.price ?? null, row.price != null ? "product list" : null]
      );
      if (saved[0]) {
        if (!byKey.has(key)) byKey.set(key, saved[0]);
        if (row.id) byWendor.set(row.id, saved[0]);
        added += 1;
      }
    }
  }
  itemCache.at = 0;
  const linked = await linkNames();
  changed();
  return { products: rows.length, rows: rows.length, added, updated, linked };
}

// Names in use (closing stocks, DCs, Wendor sales) that surely are a listed product join it
// (their stock, sales and DCs move to it; the name is remembered). The price written with the
// name (a closing stock's MRP) helps tell apart products that are otherwise alike.
async function linkNames() {
  itemCache.at = 0;
  const all = await items();
  const listed = all.filter((item) => item.in_list);
  if (!listed.length) return 0;
  const notSame = await notSamePairs();
  let linked = 0;
  for (const item of all.filter((row) => !row.in_list)) {
    const match = sure(bestMatches(item.name, listed.filter((other) => !notSame.has(`${item.id}|${other.id}`)), { price: item.price }));
    if (match && !(await mergeItems(item.id, match.id)).error) linked += 1;
  }
  if (linked) changed();
  return linked;
}

// The product list shared on 6 Oct 2026 goes in once by itself (productListData.js).
async function seedProductList() {
  const { rows } = await db.query("SELECT 1 FROM app_settings WHERE key = 'product_list_236_loaded'").catch(() => ({ rows: [] }));
  if (rows.length) {
    // Already loaded: link any names that are surely a listed product (matching may have improved).
    const linked = await linkNames();
    if (linked) console.log(`🏷️ Product List: linked ${linked} more names`);
    return;
  }
  const { PRODUCT_LIST_236 } = await import("./productListData.js");
  const result = await importProducts(PRODUCT_LIST_236.map(([id, name, price, brand]) => ({ id, name, price, brand })));
  await db.query("INSERT INTO app_settings (key, value, updated_at) VALUES ('product_list_236_loaded', $1, NOW()) ON CONFLICT (key) DO NOTHING", [JSON.stringify(result)]);
  console.log(`🏷️ Product List: loaded ${result.products} products (${result.added} new, ${result.updated} updated), ${result.linked} names linked`);
}

async function notSamePairs() {
  const { rows } = await db.query("SELECT a, b FROM stock_item_not_same");
  return new Set(rows.map((row) => `${row.a}|${row.b}`));
}

// The Product List page: every product, where it's used, and what to confirm.
async function productsPage() {
  itemCache.at = 0;
  const list = await items();
  const notSame = await notSamePairs();
  const [{ rows: moves }, { rows: sales }] = await Promise.all([
    db.query("SELECT item_id, COUNT(DISTINCT location_id)::int AS locations, COUNT(*)::int AS entries FROM stock_moves GROUP BY item_id"),
    db.query("SELECT product, SUM(qty)::int AS qty FROM stock_sales WHERE day >= CURRENT_DATE - 60 GROUP BY product").catch(() => ({ rows: [] })),
  ]);
  const byKey = new Map();
  for (const item of list) { byKey.set(item.key, item.id); for (const alias of item.aliases || []) byKey.set(alias, item.id); }
  const sold = new Map();
  for (const sale of sales) { const id = byKey.get(cleanName(sale.product)); if (id) sold.set(id, (sold.get(id) || 0) + sale.qty); }
  const used = new Map(moves.map((row) => [row.item_id, row]));
  const view = (item) => ({
    id: item.id, name: item.name, in_list: item.in_list, wendor_ids: item.wendor_ids, brand: item.brand, aliases: item.aliases,
    price: item.price, price_from: item.price_from, price_ok: item.price_ok, price_options: item.price_options,
    locations: used.get(item.id)?.locations || 0, sold_60d: sold.get(item.id) || 0,
  });
  const listed = list.filter((item) => item.in_list);
  // 1. Names not in the Product List: which listed product is it?
  const matches = [];
  for (const item of list.filter((row) => !row.in_list)) {
    const options = bestMatches(item.name, listed.filter((other) => !notSame.has(`${item.id}|${other.id}`)), { price: item.price, limit: 3 }).filter((option) => option.score >= 0.5);
    matches.push({ item: view(item), options: options.map((option) => ({ ...view(option), score: Math.round(option.score * 100) })) });
  }
  // 2. Two listed products that look like one (the list has some twice).
  // (Pairs sharing at least two words are compared, whatever word they start with:
  // "FAB BOURBON CHOCOLATE (20g)" and "PARLE FAB BOURBON (MRP-20)".)
  const duplicates = [];
  const byWord = new Map();
  listed.forEach((item, index) => { for (const word of new Set(item.parts.words)) if (word.length >= 3) byWord.set(word, [...(byWord.get(word) || []), index]); });
  const shared = new Map();
  for (const indexes of byWord.values()) {
    if (indexes.length > 60) continue; // a very common word ("chocolate") says little
    for (let i = 0; i < indexes.length; i += 1) for (let j = i + 1; j < indexes.length; j += 1) { const key = `${indexes[i]}|${indexes[j]}`; shared.set(key, (shared.get(key) || 0) + 1); }
  }
  for (const [key, count] of shared) {
    if (count < 2) continue;
    const [a, b] = key.split("|").map(Number);
    if (notSame.has(`${listed[a].id}|${listed[b].id}`)) continue;
    const score = Math.max(similarity(listed[a].parts, listed[b].parts), similarity(listed[b].parts, listed[a].parts));
    if (score >= 0.9) duplicates.push({ a: view(listed[a]), b: view(listed[b]), score: Math.round(score * 100) });
  }
  duplicates.sort((x, y) => y.score - x.score);
  // 3. Prices to confirm: two prices for one product, or no price for one in use.
  // (A name still waiting for "which product is this?" gets its price there.)
  const asking = new Set(matches.filter((match) => match.options.length).map((match) => match.item.id));
  const prices = list.filter((item) => !asking.has(item.id) && ((!item.price_ok && (item.price_options || []).length > 1) || (item.price == null && (used.has(item.id) || sold.has(item.id))))).map(view);
  return {
    products: list.map(view),
    confirm: { matches: matches.sort((x, y) => (y.item.locations + y.item.sold_60d) - (x.item.locations + x.item.sold_60d)), duplicates, prices },
    counts: { total: list.length, listed: listed.length, not_listed: list.length - listed.length },
  };
}

/* ---------- Closing stock: saving one ---------- */
// A closing stock of a location at a time: it replaces earlier closing stocks of that location
// for the same day or a later one (e.g. one entered with the wrong date). lines: [{ itemId, name,
// qty, expired, mrp }] — qty counted (expired included), expired not counted as stock.
export async function saveClosing({ locationId, at, day, lines, by, source, fileName = null, note = null, mrpIsSheet = false }) {
  // A new closing stock replaces only that location's closing stock of the same day; later days'
  // closing stocks stay (re-uploading an older count must not wipe newer ones).
  const dayStart = new Date(`${day}T00:00:00+05:30`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);
  await db.query("DELETE FROM stock_moves WHERE kind = 'count' AND ref LIKE 'warehouse%' AND location_id = $1 AND at >= $2 AND at < $3", [locationId, dayStart, dayEnd]);
  await db.query("DELETE FROM stock_closings WHERE location_id = $1 AND at >= $2 AND at < $3", [locationId, dayStart, dayEnd]);
  const list = await items();
  const priceOf = new Map(list.map((item) => [item.id, item]));
  const saved = [];
  // A product with nothing counted needs no line: not in the closing stock = none there.
  for (const line of lines.filter((row) => Number(row.qty) > 0)) {
    const good = Math.max(0, Number(line.qty) - Math.min(Number(line.expired) || 0, Number(line.qty)));
    await db.query("INSERT INTO stock_moves (location_id, item_id, kind, qty, at, ref, raw_name, by) VALUES ($1, $2, 'count', $3, $4, $5, $6, $7)",
      [locationId, line.itemId, good, at, `warehouse ${day}${line.expired ? ` (${line.expired} expired)` : ""}`, line.name, by]);
    const item = priceOf.get(line.itemId);
    const mrp = line.mrp != null && Number(line.mrp) > 0 ? Number(line.mrp) : null;
    saved.push({ item_id: line.itemId, name: item?.name || line.name, qty: Number(line.qty), expired: Number(line.expired) || 0, mrp: mrp ?? item?.price ?? null });
    if (mrp == null || !item) continue;
    if (!item.in_list && !["page", "product list"].includes(item.price_from || "")) {
      // A product not in the Product List takes the MRP written here.
      await db.query("UPDATE stock_items SET price = $2, price_from = 'closing stock' WHERE id = $1", [item.id, mrp]);
    } else if (!mrpIsSheet && item.in_list && !item.price_ok && item.price != null && Number(item.price) !== mrp) {
      // A different MRP for a listed product: asked on the Product List ("prices to confirm").
      await db.query("UPDATE stock_items SET price_options = (SELECT ARRAY(SELECT DISTINCT unnest(price_options || ARRAY[price, $2::numeric]))) WHERE id = $1", [item.id, mrp]);
    }
  }
  itemCache.at = 0;
  const units = saved.reduce((sum, line) => sum + line.qty - Math.min(line.expired, line.qty), 0);
  const expired = saved.reduce((sum, line) => sum + Math.min(line.expired, line.qty), 0);
  const value = saved.reduce((sum, line) => sum + (line.qty - Math.min(line.expired, line.qty)) * (line.mrp || 0), 0);
  const { rows } = await db.query(
    "INSERT INTO stock_closings (location_id, at, day, lines, units, expired, value, source, file_name, note, by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *",
    [locationId, at, day, JSON.stringify(saved), units, expired, Math.round(value), source, fileName, note, by]
  );
  changed();
  return rows[0];
}

/* DCs dated before a closing stock (and after the closing stock before it, if any) are taken as
   already inside that count. For a location's first closing stock that is usually a mistake in
   the date (an opening stock saved with today's date), so the page warns about it. */
export async function dcsCoveredBy(locationId, at) {
  const { rows: prev } = await db.query("SELECT MAX(at) AS at FROM stock_closings WHERE location_id = $1 AND at < $2", [locationId, at]);
  const from = prev[0]?.at || null;
  const { rows } = await db.query(
    `SELECT ref, dc_date::text AS day, units::float AS units FROM stock_dcs
     WHERE location_id = $1 AND status = 'added' AND COALESCE(dc_at, created_at) <= $2 AND ($3::timestamptz IS NULL OR COALESCE(dc_at, created_at) > $3)
     ORDER BY COALESCE(dc_at, created_at)`,
    [locationId, at, from]
  );
  return { first: !from, dcs: rows, units: rows.reduce((sum, row) => sum + Number(row.units || 0), 0) };
}

/* ---------- Working out the stock ---------- */
async function stockFor(locationIds = null) {
  const list = (await locations()).filter((location) => !locationIds || locationIds.includes(location.id));
  const ids = list.map((location) => location.id);
  const [moves, machines, itemRows] = await Promise.all([
    db.query("SELECT location_id, item_id, kind, qty, at, ref FROM stock_moves WHERE location_id = ANY($1) ORDER BY at", [ids]),
    db.query("SELECT id, name, location_id FROM stock_machines WHERE location_id = ANY($1)", [ids]).catch(() => ({ rows: [] })),
    items(),
  ]);
  // Only locations with stock data need their machines' sales, and only from their first count
  // or DC on (and the last week, for "per day").
  const tracked = new Set(moves.rows.map((move) => move.location_id));
  const machineIds = machines.rows.filter((machine) => tracked.has(machine.location_id)).map((machine) => machine.id);
  const firstDay = moves.rows[0]?.at ? addDays(istDay(moves.rows[0].at), -1) : istDay();
  const { rows: allSales } = machineIds.length ? await db.query(
    `SELECT day::text AS day, bucket, machine_id, product, SUM(qty)::int AS qty, SUM(amount)::float AS amount FROM stock_sales
     WHERE machine_id = ANY($1) AND day >= LEAST($2::date, COALESCE((SELECT MAX(day) FROM stock_sales WHERE machine_id = ANY($1)), $2::date) - 8)
     GROUP BY day, bucket, machine_id, product ORDER BY day, bucket`,
    [machineIds, firstDay]
  ).catch(() => ({ rows: [] })) : { rows: [] };
  // Sales without a product name (VendVitor slots) only count in the location's totals.
  const sales = allSales.filter((sale) => slotOfSale(sale.product) == null);
  const unnamedSales = allSales.filter((sale) => slotOfSale(sale.product) != null);
  // Wendor product names → items (same cleaned name or remembered spelling; unknown names become items).
  const byKey = new Map();
  for (const item of itemRows) { byKey.set(item.key, item.id); for (const alias of item.aliases || []) byKey.set(alias, item.id); }
  const keyOf = new Map();
  for (const sale of sales) if (!keyOf.has(sale.product)) keyOf.set(sale.product, cleanName(sale.product));
  for (const [product, key] of keyOf) if (!byKey.has(key)) byKey.set(key, await itemFor(product));
  for (const sale of sales) sale.item_id = byKey.get(keyOf.get(sale.product));
  const allItems = await items();
  const itemName = new Map(allItems.map((item) => [item.id, item.name]));
  // Price of a unit: the item's price (MRP), else what the machines sold it for on average.
  const itemPrice = new Map(allItems.filter((item) => item.price > 0).map((item) => [item.id, item]));
  const salePrice = new Map();
  for (const sale of sales) {
    const id = sale.item_id;
    const sum = salePrice.get(id) || { qty: 0, amount: 0 };
    sum.qty += sale.qty; sum.amount += Number(sale.amount) || 0;
    salePrice.set(id, sum);
  }
  const avgSale = (id) => (salePrice.get(id)?.qty && salePrice.get(id).amount ? Math.round((salePrice.get(id).amount / salePrice.get(id).qty) * 100) / 100 : null);
  // A closing-stock sheet's "Sum of MRP" can be added up over rows (330 for a ₹110 item): when the
  // machines sell it for under half of that, their price is the one used. A price set on the page wins.
  const priceInfo = (id) => {
    const item = itemPrice.get(id);
    const sale = avgSale(id);
    if (item && !(item.price_from === "closing stock" && sale && item.price >= sale * 1.8)) return { price: item.price, from: item.price_from === "page" ? "page" : item.price_from === "product list" ? "list" : "mrp" };
    return sale ? { price: sale, from: "sales" } : { price: null, from: null };
  };
  const machineLocation = new Map(machines.rows.map((machine) => [machine.id, machine.location_id]));
  const saleAt = (sale) => new Date(`${sale.day}T${String(Math.floor(sale.bucket / 6)).padStart(2, "0")}:${String((sale.bucket % 6) * 10).padStart(2, "0")}:00+05:30`);
  const lastSaleDay = allSales.length ? allSales[allSales.length - 1].day : null;

  // Grouped once by location (and by product inside it), not searched again for every product.
  const movesBy = new Map();
  for (const move of moves.rows) { if (!movesBy.has(move.location_id)) movesBy.set(move.location_id, []); movesBy.get(move.location_id).push(move); }
  const salesBy = new Map();
  for (const sale of sales) {
    const place = machineLocation.get(sale.machine_id);
    sale.at = saleAt(sale);
    if (!salesBy.has(place)) salesBy.set(place, []);
    salesBy.get(place).push(sale);
  }
  const unnamedBy = new Map();
  for (const sale of unnamedSales) {
    const place = machineLocation.get(sale.machine_id);
    sale.at = saleAt(sale);
    if (!unnamedBy.has(place)) unnamedBy.set(place, []);
    unnamedBy.get(place).push(sale);
  }
  const groupBy = (rows) => { const out = new Map(); for (const row of rows) { if (!out.has(row.item_id)) out.set(row.item_id, []); out.get(row.item_id).push(row); } return out; };

  const result = new Map();
  for (const location of list) {
    const locMoves = movesBy.get(location.id) || [];
    const locSales = salesBy.get(location.id) || [];
    const movesOf = groupBy(locMoves);
    const salesOf = groupBy(locSales);
    // Tracking starts at this location's first count or DC: sales before that don't count.
    const firstMove = locMoves[0]?.at ? new Date(locMoves[0].at) : null;
    // The latest closing stock (an uploaded count of the whole location).
    const closings = locMoves.filter((move) => move.kind === "count" && String(move.ref || "").startsWith("warehouse"));
    const closingAt = closings.length ? new Date(closings[closings.length - 1].at) : null;
    const itemIds = [...new Set([...locMoves.map((move) => move.item_id), ...locSales.filter((sale) => !firstMove || sale.at >= firstMove).map((sale) => sale.item_id)])];
    const locUnnamed = unnamedBy.get(location.id) || [];
    const salesDays = [...new Set([...locSales, ...locUnnamed].map((sale) => sale.day))].sort();
    const recentDays = salesDays.filter((day) => day > addDays(salesDays[salesDays.length - 1] || istDay(), -7));
    const recentSet = new Set(recentDays);
    const rows = itemIds.map((itemId) => {
      const ofItem = movesOf.get(itemId) || [];
      const itemSales = salesOf.get(itemId) || [];
      const counts = ofItem.filter((move) => move.kind === "count");
      // The latest count; two names counted at the same time that are one product add up.
      let latest = counts[counts.length - 1] || null;
      let lastCount = latest ? { ...latest, qty: counts.filter((move) => new Date(move.at).getTime() === new Date(latest.at).getTime()).reduce((sum, move) => sum + Number(move.qty), 0) } : null;
      // A closing stock covers the whole location: a product not in the latest one had none then.
      if (closingAt && (!lastCount || new Date(lastCount.at) < closingAt)) { latest = { at: closingAt }; lastCount = { kind: "count", qty: 0, at: closingAt }; }
      const from = lastCount ? new Date(lastCount.at) : firstMove;
      const dcIn = ofItem.filter((move) => move.kind === "dc" && (!lastCount || new Date(move.at) > from)).reduce((sum, move) => sum + Number(move.qty), 0);
      const adjust = ofItem.filter((move) => move.kind === "adjust" && (!lastCount || new Date(move.at) > from)).reduce((sum, move) => sum + Number(move.qty), 0);
      const soldSales = from ? itemSales.filter((sale) => sale.at >= from) : [];
      const sold = soldSales.reduce((sum, sale) => sum + sale.qty, 0);
      const { price, from: priceFrom } = priceInfo(itemId);
      const base = lastCount ? Number(lastCount.qty) : 0;
      const raw = base + dcIn + adjust - sold;
      const recentSold = itemSales.filter((sale) => recentSet.has(sale.day)).reduce((sum, sale) => sum + sale.qty, 0);
      const perDay = recentDays.length ? recentSold / recentDays.length : 0;
      const available = Math.max(0, raw);
      return {
        item_id: itemId, name: itemName.get(itemId) || "Item",
        counted: lastCount ? { qty: base, at: lastCount.at } : null,
        dc_in: round(dcIn), adjust: round(adjust), sold, available: round(available),
        short: raw < 0 ? round(-raw) : 0, // sold more than was there: a DC or count is missing
        per_day: Math.round(perDay * 10) / 10,
        days_left: perDay ? Math.round((available / perDay) * 10) / 10 : null,
        status: available <= 0 ? "out" : perDay && available / perDay < 2 ? "low" : "ok",
        price, price_from: priceFrom,
        value: price != null ? Math.round(available * price) : null, // stock value now
        // What went out: the sales amount (a ₹0 sale, e.g. a free vend, at the item's price).
        sold_value: Math.round(soldSales.reduce((sum, sale) => sum + (Number(sale.amount) || sale.qty * (price || 0)), 0)),
        dc_value: price != null ? Math.round(dcIn * price) : null,
      };
    }).sort((a, b) => (a.status === "out") - (b.status === "out") || a.name.localeCompare(b.name));
    // Sold from slots with no product name, since the latest closing stock (or the first count / DC).
    const unnamedFrom = closingAt || firstMove;
    const unnamedSold = unnamedFrom ? locUnnamed.filter((sale) => sale.at >= unnamedFrom) : [];
    const unnamed = {
      units: unnamedSold.reduce((sum, sale) => sum + sale.qty, 0),
      value: Math.round(unnamedSold.reduce((sum, sale) => sum + (Number(sale.amount) || 0), 0)),
      slots: new Set(unnamedSold.map((sale) => `${sale.machine_id}:${slotOfSale(sale.product)}`)).size,
      per_day: recentDays.length ? Math.round((locUnnamed.filter((sale) => recentSet.has(sale.day)).reduce((sum, sale) => sum + sale.qty, 0) / recentDays.length) * 10) / 10 : 0,
    };
    const itemUnits = rows.reduce((sum, row) => sum + row.available, 0);
    const itemValue = rows.reduce((sum, row) => sum + (row.value || 0), 0);
    const locDcs = [...new Set(locMoves.filter((move) => move.kind === "dc").map((move) => move.ref))];
    const lastCountAt = locMoves.filter((move) => move.kind === "count").map((move) => move.at).pop() || null;
    result.set(location.id, {
      id: location.id, name: location.name, machines: machines.rows.filter((machine) => machine.location_id === location.id).map((machine) => machine.name),
      items: rows,
      totals: {
        items: rows.filter((row) => row.available > 0).length, units: round(Math.max(0, itemUnits - unnamed.units)),
        out: rows.filter((row) => row.status === "out").length, low: rows.filter((row) => row.status === "low").length,
        short: rows.filter((row) => row.short > 0).length, per_day: Math.round((rows.reduce((sum, row) => sum + row.per_day, 0) + unnamed.per_day) * 10) / 10,
        dcs: locDcs.length,
        value: Math.max(0, itemValue - unnamed.value),
        sold_value: rows.reduce((sum, row) => sum + row.sold_value, 0) + unnamed.value,
        unnamed, // VendVitor sales (slot only): taken off units and value, not off any product
        dc_value: rows.reduce((sum, row) => sum + (row.dc_value || 0), 0),
        no_price: rows.filter((row) => row.available > 0 && row.price == null).length,
      },
      last_count_at: lastCountAt, sales_to: salesDays[salesDays.length - 1] || null, last_sale_day: lastSaleDay,
    });
  }
  return result;
}

export function registerLocationStockRoutes(app, { auth }) {
  // Which of Live Stock / Closing Stock / Product List a path needs is checked for every request
  // (accessControl.js → canUsePath); here: at least one of them.
  const guard = (req, res, next) => (["live_stock", "closing_stock", "product_list"].some((page) => hasPage(req.user, page)) ? next() : res.status(403).json({ error: "No access to Live Stock" }));
  const who = (user) => (user?.role === "admin" ? "Admin" : user?.name || user?.username || "Staff");
  const handle = (label, fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) { console.log(`${label} ERROR:`, err.message); res.status(500).json({ error: err.message?.length < 160 ? err.message : "Server error" }); }
  };

  app.get("/locstock/overview", auth, guard, handle("LOCSTOCK OVERVIEW", async (req, res) => {
    const stock = await remembered("stock:all", () => stockFor());
    const { rows: inbox } = await db.query("SELECT COUNT(*)::int AS count FROM stock_dcs WHERE status <> 'added'");
    const { rows: machines } = await db.query("SELECT id, name, wendor_id, location_id FROM stock_machines ORDER BY name").catch(() => ({ rows: [] }));
    const { rows: uploads } = await db.query("SELECT id, file_name, day_from::text, day_to::text, sold, uploaded_by, uploaded_at FROM stock_uploads ORDER BY uploaded_at DESC LIMIT 5").catch(() => ({ rows: [] }));
    res.json({
      locations: [...stock.values()].map(({ items: rows, ...rest }) => rest),
      inbox: inbox[0].count, machines, uploads, senders: await dcSenders(), today: istDay(),
    });
  }));

  app.get("/locstock/locations/:id", auth, guard, handle("LOCSTOCK LOCATION", async (req, res) => {
    const stock = await remembered(`stock:${Number(req.params.id)}`, () => stockFor([Number(req.params.id)]));
    const location = stock.get(Number(req.params.id));
    if (!location) return res.status(404).json({ error: "Location not found" });
    const { rows: dcs } = await db.query(
      `SELECT id, ref, dc_date::text, dc_at, units, lines, jsonb_array_length(lines) AS items, source, file_url, from_phone, by, created_at
       FROM stock_dcs WHERE location_id = $1 AND status = 'added' ORDER BY COALESCE(dc_at, created_at) DESC LIMIT 50`,
      [location.id]
    );
    // A DC from before the latest closing stock is already in that count (not added again).
    const lastCount = location.last_count_at ? new Date(location.last_count_at) : null;
    const productName = new Map((await items()).map((item) => [item.id, item.name]));
    for (const dc of dcs) {
      dc.in_count = Boolean(lastCount && new Date(dc.dc_at || dc.created_at) <= lastCount);
      dc.lines = (dc.lines || []).map((line) => ({ name: line.name, qty: line.qty, unit: line.unit, product: productName.get(line.item_id) || null }));
    }
    const { rows: counts } = await db.query(
      `SELECT at, (at AT TIME ZONE 'Asia/Kolkata')::date::text AS day, COUNT(*)::int AS items, SUM(qty) AS units, MAX(by) AS by
       FROM stock_moves WHERE location_id = $1 AND kind = 'count' AND ref LIKE 'warehouse%' GROUP BY at ORDER BY at DESC LIMIT 20`,
      [location.id]
    );
    res.json({ ...location, dcs, counts });
  }));

  // Remove one closing stock of a location (e.g. uploaded with the wrong date).
  app.delete("/locstock/locations/:id/counts", auth, guard, handle("LOCSTOCK COUNT DELETE", async (req, res) => {
    const at = new Date(String(req.query.at || ""));
    if (Number.isNaN(at.getTime())) return res.status(400).json({ error: "Which closing stock?" });
    const { rowCount } = await db.query("DELETE FROM stock_moves WHERE location_id = $1 AND kind = 'count' AND ref LIKE 'warehouse%' AND at = $2", [req.params.id, at]);
    await db.query("DELETE FROM stock_closings WHERE location_id = $1 AND at = $2", [req.params.id, at]);
    changed();
    res.json({ removed: rowCount });
  }));

  // Warehouse data: an Excel with location, item and quantity (a count: it sets the stock).
  // A closing-stock sheet for one location (e.g. "Bitgo Closing Stock": Product, Quantity, Expired)
  // or for many (with a Location column). Expired units aren't counted as stock; the same product
  // on two rows adds up.
  app.post("/locstock/warehouse", auth, guard, handle("LOCSTOCK WAREHOUSE", async (req, res) => {
    const rows = readWarehouse(req.body?.file?.data);
    if (!rows.length) return res.status(400).json({ error: "No rows found. The Excel needs columns for the item (Product) and the quantity." });
    const list = await locations();
    const chosen = Number(req.body?.location_id) || null;
    // The day the closing stock was taken: it is the stock at the end of that day (sales from the
    // next day are taken away). Default today.
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.date || "")) ? req.body.date : istDay();
    if (day > istDay()) return res.status(400).json({ error: "The closing stock date can't be in the future" });
    // The time it was counted (India time); none = the end of that day.
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(req.body?.time || "")) ? `${req.body.time}:00` : "23:59:59";
    if (chosen && !list.some((location) => location.id === chosen)) return res.status(400).json({ error: "Location not found" });
    // A location named in the file name or sheet name ("Bitgo_Closing_Stock.xlsx" → Bitgo).
    const named = (text) => {
      const key = ` ${partyKey(String(text || "").replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " "))} `;
      return list.filter((location) => partyKey(location.name) && key.includes(` ${partyKey(location.name)} `)).sort((a, b) => b.name.length - a.name.length)[0]?.id || null;
    };
    const fromFile = named(req.body?.file?.name);
    const cache = new Map();
    const unmatched = new Set();
    const totals = new Map(); // location|item → { qty, expired }
    const prices = new Map(); // item → MRP in the sheet
    for (const row of rows) {
      let locationId = null;
      if (row.location) {
        if (!cache.has(row.location)) cache.set(row.location, list.find((location) => partyKey(location.name) === partyKey(row.location))?.id || await locationForParty(row.location));
        locationId = cache.get(row.location);
        if (!locationId) { unmatched.add(row.location); continue; }
      } else {
        locationId = chosen || fromFile || named(row.sheet);
        if (!locationId) return res.status(400).json({ error: "Which location is this stock for? Choose it and upload again.", need_location: true });
      }
      const itemId = await itemFor(row.item, row.unit, { price: row.price });
      if (!itemId) continue;
      const key = `${locationId}|${itemId}`;
      const total = totals.get(key) || { locationId, itemId, raw: row.item, qty: 0, expired: 0 };
      if (row.price > 0) prices.set(itemId, row.price);
      total.qty += row.qty;
      total.expired += Math.min(row.expired, row.qty);
      totals.set(key, total);
    }
    const at = new Date(`${day}T${time}+05:30`);
    if (at > new Date()) return res.status(400).json({ error: "The closing stock time can't be in the future" });
    const by = who(req.user);
    const places = [...new Set([...totals.values()].map((total) => total.locationId))];
    const covered = [];
    for (const place of places) {
      const lines = [...totals.values()].filter((total) => total.locationId === place)
        .map((total) => ({ itemId: total.itemId, name: total.raw, qty: total.qty, expired: total.expired, mrp: prices.get(total.itemId) ?? null }));
      await saveClosing({ locationId: place, at, day, lines, by, source: "upload", fileName: req.body?.file?.name || null, mrpIsSheet: true });
      const info = await dcsCoveredBy(place, at);
      if (info.first && info.dcs.length) covered.push({ location_id: place, ...info });
    }
    const names = list.filter((location) => places.includes(location.id)).map((location) => location.name);
    res.locals.activity = { section: "Refills", action: `Uploaded closing stock for ${names.join(", ") || "no location"} (${totals.size} items)` };
    res.json({
      covered, saved: [...totals.values()].filter((total) => total.qty > 0).length, rows: rows.length, date: day, time: time.slice(0, 5), locations: places.length, location_names: names, unmatched: [...unmatched],
      units: [...totals.values()].reduce((sum, total) => sum + Math.max(0, total.qty - total.expired), 0),
      expired: [...totals.values()].reduce((sum, total) => sum + total.expired, 0),
    });
  }));

  // A DC uploaded on the page (PDF or photo).
  app.post("/locstock/dcs", auth, guard, handle("LOCSTOCK DC UPLOAD", async (req, res) => {
    const file = req.body?.file || {};
    const buffer = Buffer.from(String(file.data || "").replace(/^data:[^,]+,/, ""), "base64");
    if (!buffer.length) return res.status(400).json({ error: "Choose the DC file" });
    const isExcel = /\.(xlsx|xls|csv)$/i.test(file.name || "") || /spreadsheet|excel|csv/i.test(file.type || "");
    // The DC itself is kept, to open from the dashboard.
    const stored = await storeDashboardFile({ name: file.name || "DC.pdf", type: file.type || (/\.pdf$/i.test(file.name || "") ? "application/pdf" : isExcel ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "image/jpeg"), data: file.data }).catch(() => null);
    // Uploaded from a location's page: it goes to that location (one company can have several
    // locations with the same Bill To, so the DC's names can't tell them apart).
    const locationId = Number(req.body?.location_id) || null;
    // Where it went, and whether that location's latest closing stock is after it (then it's
    // already in that count and the stock doesn't change), so the upload message can say so.
    const withPlace = async (dc) => {
      if (!dc.location_id) return dc;
      const { rows: place } = await db.query("SELECT name FROM audit_locations WHERE id = $1", [dc.location_id]);
      const { rows: closing } = await db.query("SELECT MAX(at) AS at FROM stock_moves WHERE location_id = $1 AND kind = 'count' AND ref LIKE 'warehouse%'", [dc.location_id]);
      dc.location_name = place[0]?.name || null;
      dc.closing_at = closing[0]?.at || null;
      dc.in_count = Boolean(dc.closing_at && new Date(dc.dc_at || dc.created_at) <= new Date(dc.closing_at));
      return dc;
    };
    if (isExcel) {
      const dcs = await readDcExcel({ buffer, fileUrl: stored?.url || null, by: who(req.user), locationId });
      if (!dcs.length) return res.status(400).json({ error: "No DCs found in the Excel. It needs Item Name and Quantity columns (and Invoice No. for each DC)." });
      const out = [];
      for (const dc of dcs) out.push(await withPlace(dc));
      return res.json({ excel: true, dcs: out });
    }
    const dc = await readDcFile({ buffer, mime: file.type, fileName: file.name, fileUrl: stored?.url || null, fromPhone: null, source: "upload", by: who(req.user), locationId });
    res.json(await withPlace(dc));
  }));

  app.get("/locstock/dcs", auth, guard, handle("LOCSTOCK DCS", async (req, res) => {
    const { rows } = await db.query(
      `SELECT d.*, d.dc_date::text AS dc_date, l.name AS location_name FROM stock_dcs d LEFT JOIN audit_locations l ON l.id = d.location_id
       ORDER BY (d.status = 'added'), COALESCE(d.dc_at, d.created_at) DESC LIMIT 100`
    );
    res.json(rows);
  }));

  // Assign a DC to a location (remembered for that party); or fix its lines.
  app.patch("/locstock/dcs/:id", auth, guard, handle("LOCSTOCK DC UPDATE", async (req, res) => {
    const { rows } = await db.query("SELECT * FROM stock_dcs WHERE id = $1", [req.params.id]);
    const dc = rows[0];
    if (!dc) return res.status(404).json({ error: "DC not found" });
    const locationId = Number(req.body?.location_id) || dc.location_id;
    if (!locationId) return res.status(400).json({ error: "Choose the location" });
    let lines = dc.lines || [];
    if (Array.isArray(req.body?.lines)) {
      lines = [];
      for (const line of req.body.lines) if (String(line.name || "").trim() && Number(line.qty) > 0) lines.push({ name: String(line.name).trim(), qty: Number(line.qty), unit: line.unit || "pcs", item_id: await itemFor(line.name, line.unit) });
    }
    if (!lines.length) return res.status(400).json({ error: "The DC has no items" });
    const { rows: updated } = await db.query(
      "UPDATE stock_dcs SET location_id = $2, lines = $3, units = $4, status = 'added', problem = NULL WHERE id = $1 RETURNING *",
      [dc.id, locationId, JSON.stringify(lines), lines.reduce((sum, line) => sum + line.qty, 0)]
    );
    if (dc.party && req.body?.location_id) await db.query("INSERT INTO stock_party_links (party_key, location_id) VALUES ($1, $2) ON CONFLICT (party_key) DO UPDATE SET location_id = EXCLUDED.location_id", [partyKey(dc.party), locationId]);
    if (dc.ship_to && req.body?.location_id) await db.query("INSERT INTO stock_party_links (party_key, location_id) VALUES ($1, $2) ON CONFLICT (party_key) DO UPDATE SET location_id = EXCLUDED.location_id", [partyKey(dc.ship_to), locationId]);
    await addDcMoves(updated[0]);
    changed();
    res.json(updated[0]);
  }));

  app.delete("/locstock/dcs/:id", auth, guard, handle("LOCSTOCK DC DELETE", async (req, res) => {
    const { rows } = await db.query("DELETE FROM stock_dcs WHERE id = $1 RETURNING ref, id", [req.params.id]);
    if (rows[0]) await db.query("DELETE FROM stock_moves WHERE kind = 'dc' AND ref = $1", [rows[0].ref || `dc-${rows[0].id}`]);
    changed();
    res.json({ success: Boolean(rows[0]) });
  }));

  // A correction at a location: the real count of an item now, or + / − an amount.
  app.post("/locstock/locations/:id/moves", auth, guard, handle("LOCSTOCK MOVE", async (req, res) => {
    const kind = req.body?.kind === "adjust" ? "adjust" : "count";
    const qty = Number(req.body?.qty);
    if (Number.isNaN(qty) || (kind === "count" && qty < 0)) return res.status(400).json({ error: "Enter the quantity" });
    const itemId = Number(req.body?.item_id) || (req.body?.name ? await itemFor(req.body.name) : null);
    if (!itemId) return res.status(400).json({ error: "Choose the item" });
    await db.query("INSERT INTO stock_moves (location_id, item_id, kind, qty, ref, by) VALUES ($1, $2, $3, $4, $5, $6)", [req.params.id, itemId, kind, qty, String(req.body?.note || kind).slice(0, 120), who(req.user)]);
    changed();
    res.json({ success: true });
  }));

  // Items: the list, and merging two names that are one product.
  app.get("/locstock/items", auth, guard, handle("LOCSTOCK ITEMS", async (req, res) => {
    const list = await items();
    // Likely the same product (same sizes, nearly the same words), to merge.
    const similar = [];
    for (let a = 0; a < list.length; a += 1) for (let b = a + 1; b < list.length; b += 1) {
      const score = likeness(list[a].key, list[b].key);
      if (score >= 0.8 && score < 1) similar.push({ a: list[a], b: list[b], score: Math.round(score * 100) });
    }
    res.json({ items: list, similar: similar.sort((x, y) => y.score - x.score).slice(0, 60) });
  }));

  // Admin only: delete a product nobody uses. One counted, in a DC or sold by the machines is
  // refused (its stock history would go, and Wendor sales would bring it back): join it to the
  // right product instead ("Same as…").
  app.delete("/locstock/items/:id", auth, guard, handle("LOCSTOCK ITEM DELETE", async (req, res) => {
    if (!(req.user?.isAdmin || req.user?.role === "admin")) return res.status(403).json({ error: "Only an admin can delete a product" });
    const id = Number(req.params.id);
    const { rows } = await db.query("SELECT id, name, key, aliases FROM stock_items WHERE id = $1", [id]);
    const item = rows[0];
    if (!item) return res.status(404).json({ error: "Product not found" });
    const { rows: used } = await db.query(
      `SELECT (SELECT COUNT(*) FROM stock_moves WHERE item_id = $1)::int AS moves,
              (SELECT COUNT(*) FROM stock_dcs WHERE lines @> $2::jsonb)::int AS dcs`,
      [id, JSON.stringify([{ item_id: id }])]
    );
    const keys = [item.key, ...(item.aliases || [])];
    const { rows: sales } = await db.query("SELECT DISTINCT product FROM stock_sales WHERE day >= CURRENT_DATE - 120").catch(() => ({ rows: [] }));
    const sold = sales.some((sale) => keys.includes(cleanName(sale.product)));
    if (used[0].moves || used[0].dcs || sold) {
      const where = [used[0].moves ? "closing stock / counts" : "", used[0].dcs ? "DCs" : "", sold ? "Wendor sales" : ""].filter(Boolean).join(", ");
      return res.status(400).json({ error: `“${item.name}” is used in ${where}, so it can't be deleted. If it's the same as another product, use “Same as…” to join them.` });
    }
    await db.query("DELETE FROM stock_items WHERE id = $1", [id]);
    await db.query("DELETE FROM stock_item_not_same WHERE a = $1 OR b = $1", [id]);
    itemCache.at = 0;
    changed();
    res.locals.activity = { section: "Refills", action: `Deleted product ${item.name}` };
    res.json({ success: true });
  }));

  app.post("/locstock/items/merge", auth, guard, handle("LOCSTOCK MERGE", async (req, res) => {
    const result = await mergeItems(Number(req.body?.from_id), Number(req.body?.into_id));
    if (result.error) return res.status(400).json(result);
    res.json({ success: true });
  }));

  // An item's price (one unit), used for stock values. Blank = back to the MRP / sales price.
  app.patch("/locstock/items/:id", auth, guard, handle("LOCSTOCK ITEM", async (req, res) => {
    const raw = String(req.body?.price ?? "").trim();
    const price = raw === "" ? null : Number(raw);
    if (price != null && (Number.isNaN(price) || price < 0)) return res.status(400).json({ error: "Enter the price" });
    const { rowCount } = await db.query(
      "UPDATE stock_items SET price = $2, price_from = $3, price_ok = $4, price_options = CASE WHEN $4 THEN '{}' ELSE price_options END WHERE id = $1",
      [req.params.id, price, price == null ? null : "page", price != null]
    );
    if (!rowCount) return res.status(404).json({ error: "Item not found" });
    itemCache.at = 0;
    changed();
    res.json({ success: true });
  }));

  /* ---------- Closing Stock page ---------- */
  // Products to count: the Product List first, then other names in use.
  app.get("/locstock/catalog", auth, guard, handle("LOCSTOCK CATALOG", async (req, res) => {
    itemCache.at = 0;
    const list = await items();
    res.json(list.map((item) => ({ id: item.id, name: item.name, price: item.price, brand: item.brand, in_list: item.in_list, wendor_ids: item.wendor_ids }))
      .sort((a, b) => (b.in_list - a.in_list) || a.name.localeCompare(b.name)));
  }));

  // A closing stock entered on the page: it becomes that location's stock right away.
  app.post("/locstock/closings", auth, guard, handle("LOCSTOCK CLOSING", async (req, res) => {
    const list = await locations();
    const locationId = Number(req.body?.location_id);
    const location = list.find((row) => row.id === locationId);
    if (!location) return res.status(400).json({ error: "Choose the location" });
    const day = String(req.body?.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: "Choose the date of the closing stock" });
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(req.body?.time || "")) ? `${req.body.time}:00` : "23:59:59";
    const at = new Date(`${day}T${time}+05:30`);
    if (at > new Date(Date.now() + 5 * 60000)) return res.status(400).json({ error: "The closing stock time can't be in the future" });
    const known = new Set((await items()).map((item) => item.id));
    const merged = new Map();
    for (const line of Array.isArray(req.body?.lines) ? req.body.lines.slice(0, 1000) : []) {
      const qty = Number(line.qty);
      if (line.qty === "" || line.qty == null || Number.isNaN(qty) || qty < 0) continue;
      const itemId = Number(line.item_id) && known.has(Number(line.item_id)) ? Number(line.item_id) : (line.name ? await itemFor(line.name) : null);
      if (!itemId) continue;
      const entry = merged.get(itemId) || { itemId, name: line.name || "", qty: 0, expired: 0, mrp: null };
      entry.qty += qty;
      entry.expired += Math.max(0, Number(line.expired) || 0);
      if (Number(line.mrp) > 0) entry.mrp = Number(line.mrp);
      merged.set(itemId, entry);
    }
    if (!merged.size) return res.status(400).json({ error: "Enter the quantity of at least one product" });
    const closing = await saveClosing({ locationId, at, day, lines: [...merged.values()], by: who(req.user), source: "page", note: String(req.body?.note || "").slice(0, 300) || null });
    res.locals.activity = { section: "Refills", action: `Closing stock for ${location.name} on ${day} (${merged.size} products)` };
    res.json({ ...closing, location_name: location.name, covered: await dcsCoveredBy(locationId, at) });
  }));

  app.get("/locstock/closings", auth, guard, handle("LOCSTOCK CLOSINGS", async (req, res) => {
    const locationId = Number(req.query.location_id) || null;
    const { rows } = await db.query(
      `SELECT c.id, c.location_id, l.name AS location_name, c.at, c.day::text AS day, jsonb_array_length(c.lines) AS products, c.units, c.expired, c.value, c.source, c.file_name, c.note, c.by, c.created_at
       FROM stock_closings c LEFT JOIN audit_locations l ON l.id = c.location_id WHERE ($1::int IS NULL OR c.location_id = $1) ORDER BY c.at DESC LIMIT 100`,
      [locationId]
    );
    res.json(rows);
  }));

  // Admin only: change when a closing stock was taken (e.g. an opening stock saved with today's
  // date). Its count moves with it; another closing stock of that location on the new day is refused.
  app.patch("/locstock/closings/:id", auth, guard, handle("LOCSTOCK CLOSING DATE", async (req, res) => {
    if (!(req.user?.isAdmin || req.user?.role === "admin")) return res.status(403).json({ error: "Only an admin can change a closing stock's date" });
    const day = String(req.body?.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: "Choose the date" });
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(req.body?.time || "")) ? `${req.body.time}:00` : "23:59:59";
    const at = new Date(`${day}T${time}+05:30`);
    if (Number.isNaN(at.getTime())) return res.status(400).json({ error: "Choose the date" });
    if (at > new Date(Date.now() + 5 * 60000)) return res.status(400).json({ error: "The closing stock time can't be in the future" });
    const { rows } = await db.query("SELECT id, location_id, at FROM stock_closings WHERE id = $1", [req.params.id]);
    const closing = rows[0];
    if (!closing) return res.status(404).json({ error: "Not found" });
    const dayStart = new Date(`${day}T00:00:00+05:30`);
    const { rows: clash } = await db.query(
      "SELECT 1 FROM stock_closings WHERE location_id = $1 AND id <> $2 AND at >= $3 AND at < $4",
      [closing.location_id, closing.id, dayStart, new Date(dayStart.getTime() + 24 * 3600 * 1000)]
    );
    if (clash.length) return res.status(400).json({ error: "This location already has a closing stock on that day. Delete one of them first." });
    await db.query("UPDATE stock_moves SET at = $3 WHERE location_id = $1 AND kind = 'count' AND ref LIKE 'warehouse%' AND at = $2", [closing.location_id, closing.at, at]);
    await db.query("UPDATE stock_moves SET ref = regexp_replace(ref, '^warehouse \\d{4}-\\d{2}-\\d{2}', 'warehouse ' || $3) WHERE location_id = $1 AND kind = 'count' AND ref LIKE 'warehouse%' AND at = $2", [closing.location_id, at, day]);
    const { rows: updated } = await db.query("UPDATE stock_closings SET at = $2, day = $3 WHERE id = $1 RETURNING id, at, day::text AS day, location_id", [closing.id, at, day]);
    changed();
    const { rows: place } = await db.query("SELECT name FROM audit_locations WHERE id = $1", [closing.location_id]);
    res.locals.activity = { section: "Refills", action: `Changed the closing stock date of ${place[0]?.name || "a location"} to ${day}${req.body?.time ? ` ${req.body.time}` : ""}` };
    res.json({ ...updated[0], covered: await dcsCoveredBy(closing.location_id, at) });
  }));

  // Admin only: delete a closing stock (its count leaves Live Stock; the one before it, if any,
  // counts again).
  app.delete("/locstock/closings/:id", auth, guard, handle("LOCSTOCK CLOSING DELETE", async (req, res) => {
    if (!(req.user?.isAdmin || req.user?.role === "admin")) return res.status(403).json({ error: "Only an admin can delete a closing stock" });
    const { rows } = await db.query("DELETE FROM stock_closings WHERE id = $1 RETURNING location_id, at, day::text AS day", [req.params.id]);
    const closing = rows[0];
    if (!closing) return res.status(404).json({ error: "Not found" });
    await db.query("DELETE FROM stock_moves WHERE location_id = $1 AND kind = 'count' AND ref LIKE 'warehouse%' AND at = $2", [closing.location_id, closing.at]);
    changed();
    const { rows: place } = await db.query("SELECT name FROM audit_locations WHERE id = $1", [closing.location_id]);
    res.locals.activity = { section: "Refills", action: `Deleted the closing stock of ${place[0]?.name || "a location"} on ${closing.day}` };
    res.json({ success: true });
  }));

  app.get("/locstock/closings/:id", auth, guard, handle("LOCSTOCK CLOSING ONE", async (req, res) => {
    const { rows } = await db.query("SELECT c.*, c.day::text AS day, l.name AS location_name FROM stock_closings c LEFT JOIN audit_locations l ON l.id = c.location_id WHERE c.id = $1", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Not found" });
    res.json(rows[0]);
  }));

  // Excel of a closing stock; or (id "sheet") a sheet to fill for a location: every product with
  // its MRP and what Live Stock expects there now.
  app.get("/locstock/closings/:id/export", auth, guard, handle("LOCSTOCK CLOSING EXPORT", async (req, res) => {
    const book = XLSX.utils.book_new();
    let name;
    if (req.params.id === "sheet") {
      const locationId = Number(req.query.location_id);
      const location = (await locations()).find((row) => row.id === locationId);
      if (!location) return res.status(400).json({ error: "Choose the location" });
      const stock = (await stockFor([locationId])).get(locationId);
      const expected = new Map((stock?.items || []).map((row) => [row.item_id, row.available]));
      const list = (await items()).filter((item) => item.in_list || expected.has(item.id)).sort((a, b) => a.name.localeCompare(b.name));
      const rows = [["Location", "Product", "Wendor ID", "MRP", "Expected now", "Quantity", "Expired"], ...list.map((item) => [location.name, item.name, (item.wendor_ids || []).join(", "), item.price ?? "", expected.get(item.id) ?? "", "", ""])];
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Closing stock");
      name = `Closing stock sheet - ${location.name}.xlsx`;
    } else {
      const { rows } = await db.query("SELECT c.*, c.day::text AS day, l.name AS location_name FROM stock_closings c LEFT JOIN audit_locations l ON l.id = c.location_id WHERE c.id = $1", [req.params.id]);
      const closing = rows[0];
      if (!closing) return res.status(404).json({ error: "Not found" });
      const when = new Date(closing.at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
      const lines = closing.lines || [];
      const sheet = [
        ["Closing stock", closing.location_name], ["Taken", when], ["By", closing.by || ""], [],
        ["Product", "MRP", "Quantity", "Expired", "Good stock", "Value (₹)"],
        ...lines.map((line) => { const good = line.qty - Math.min(line.expired, line.qty); return [line.name, line.mrp ?? "", line.qty, line.expired || 0, good, line.mrp != null ? good * line.mrp : ""]; }),
        [], ["Total", "", lines.reduce((sum, line) => sum + line.qty, 0), Number(closing.expired), Number(closing.units), Number(closing.value || 0)],
      ];
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(sheet), "Closing stock");
      name = `Closing stock - ${closing.location_name} - ${closing.day}.xlsx`;
    }
    res.json({ name, data: XLSX.write(book, { type: "base64", bookType: "xlsx" }) });
  }));

  /* ---------- Product List ---------- */
  // Wendor's product list (Excel or PDF: Product ID, Product Name, Product Price, Brand Name).
  app.post("/locstock/products/upload", auth, guard, handle("LOCSTOCK PRODUCTS UPLOAD", async (req, res) => {
    const file = req.body?.file || {};
    const buffer = Buffer.from(String(file.data || "").replace(/^data:[^,]+,/, ""), "base64");
    if (!buffer.length) return res.status(400).json({ error: "Choose the product list file" });
    const isPdf = /pdf/i.test(file.type || "") || /\.pdf$/i.test(file.name || "");
    const rows = isPdf ? productsFromPdf(await pdfText(buffer)) : productsFromExcel(buffer);
    if (!rows.length) return res.status(400).json({ error: "No products found. The file needs Product Name and Product Price columns." });
    res.locals.activity = { section: "Refills", action: `Uploaded the product list (${rows.length} products)` };
    res.json(await importProducts(rows));
  }));

  // Every product, with where it is used, and what the admin should confirm.
  app.get("/locstock/products", auth, guard, handle("LOCSTOCK PRODUCTS", async (req, res) => {
    res.json(await remembered("products", () => productsPage()));
  }));

  // "These two are the same product": keep one (its name), and the price to use.
  app.post("/locstock/products/same", auth, guard, handle("LOCSTOCK SAME", async (req, res) => {
    const from = Number(req.body?.from_id);
    const into = Number(req.body?.into_id);
    const result = await mergeItems(from, into);
    if (result.error) return res.status(400).json(result);
    const price = req.body?.price === "" || req.body?.price == null ? null : Number(req.body.price);
    if (price != null && !Number.isNaN(price) && price >= 0) {
      await db.query("UPDATE stock_items SET price = $2, price_from = 'page', price_ok = TRUE, price_options = '{}' WHERE id = $1", [into, price]);
      itemCache.at = 0;
    }
    res.locals.activity = { section: "Refills", action: `Product List: merged two names into one product (#${into})` };
    res.json({ success: true });
  }));

  app.post("/locstock/products/not-same", auth, guard, handle("LOCSTOCK NOT SAME", async (req, res) => {
    const a = Number(req.body?.a_id);
    const b = Number(req.body?.b_id);
    if (!a || !b || a === b) return res.status(400).json({ error: "Choose two products" });
    await db.query("INSERT INTO stock_item_not_same (a, b) VALUES ($1, $2), ($2, $1) ON CONFLICT DO NOTHING", [a, b]);
    stockChanged();
    res.json({ success: true });
  }));

  // Who sends DCs on WhatsApp (their PDFs and photos are read as stock coming in).
  app.put("/locstock/senders", auth, guard, handle("LOCSTOCK SENDERS", async (req, res) => {
    const senders = (Array.isArray(req.body?.senders) ? req.body.senders : [])
      .map((item) => ({ name: String(item.name || "").trim().slice(0, 60), phone: String(item.phone || "").replace(/[^\d+]/g, "") }))
      .filter((item) => item.phone.replace(/\D/g, "").length >= 10);
    await db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('stock_dc_senders', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [JSON.stringify(senders)]);
    res.json({ senders });
  }));
}
