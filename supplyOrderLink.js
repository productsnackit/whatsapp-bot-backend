/* =========================================================
    DIRECT SUPPLY · ORDER LINK (phase 4)
    Each company can get a private link (dashboard address + "/?order=<token>"). Their admin
    opens it on a phone, picks the delivery date, types quantities next to Snackit's items
    (their usual items first, with last time's quantity), adds anything else by name, and
    submits. The order lands in that delivery date like a pasted one, marked "order link".
    Submitting again replaces their link order for that date, so they can correct it while
    the date is still collecting orders. The link can be replaced (the old one stops working)
    or switched off. No login: the token in the link is the key.
    The page looks like a shop: item photos (Setup → Items), a cart, quantities in the item's
    unit (pcs, kg…). No prices are shown to the company.
========================================================= */
import { seedShopLists } from "./shopPantry.js";
import { CATEGORY_SQL, allows } from "./shopAccess.js";
import crypto from "crypto";
import { saveOrderLines } from "./directSupply.js";
import { displayName } from "./supplyParse.js";
import { splitBySegment } from "./supplySegments.js";
import { sendPushToUsers } from "./pushNotifications.js";
import { storeDashboardFile } from "./ticketChat.js";

let db = null;
let onChange = () => {};
const pad = (n) => String(n).padStart(2, "0");
const plainDate = (value) => (value instanceof Date ? `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}` : value);
const todayIst = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
const UNITS = ["pcs", "kg", "box", "pkt", "bottle", "l", "bunch", "tray"];

export async function ensureSupplyOrderLink(database, { onChanged } = {}) {
  db = database;
  if (onChanged) onChange = onChanged;
  await db.query(`
    ALTER TABLE supply_companies
      ADD COLUMN IF NOT EXISTS order_token TEXT UNIQUE,
      ADD COLUMN IF NOT EXISTS order_link_on BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE supply_orders ADD COLUMN IF NOT EXISTS submitted_by TEXT, ADD COLUMN IF NOT EXISTS note TEXT;
    ALTER TABLE supply_products ADD COLUMN IF NOT EXISTS image_url TEXT;
    ALTER TABLE supply_products ADD COLUMN IF NOT EXISTS segment TEXT;
    ALTER TABLE supply_products ADD COLUMN IF NOT EXISTS in_shop BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE supply_products ADD COLUMN IF NOT EXISTS shop_section TEXT;
  `);
  // The pantry and office supplies lists (once each): always shown in the company shop, priced or not.
  await seedShopLists(db).catch((err) => console.error("SHOP PANTRY ERROR:", err.message));
}

async function companyByToken(token) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(token || ""))) return null;
  const { rows } = await db.query("SELECT * FROM supply_companies WHERE order_token = $1 AND order_link_on = TRUE AND active = TRUE", [token]);
  return rows[0] || null;
}

// Delivery dates a company can order for, one entry per date (id = the date, "YYYY-MM-DD"):
//   • dates Snackit already opened (collecting), today or later (India time), and
//   • every day from tomorrow for ORDER_DAYS days, so the shop is never empty; that date's
//     delivery is opened automatically when the first order comes in.
// A date whose delivery has already gone to the buyer isn't offered again.
const ORDER_DAYS = Math.max(1, Number(process.env.SUPPLY_ORDER_DAYS) || 14);
const addDays = (date, days) => { const next = new Date(`${date}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + days); return next.toISOString().slice(0, 10); };
async function openRounds() {
  const today = todayIst();
  const { rows } = await db.query(
    "SELECT id, ref, delivery_date, title, segment, status FROM supply_rounds WHERE delivery_date >= $1::date ORDER BY delivery_date, id",
    [today]
  );
  const byDate = new Map();
  const started = new Set(); // dates with a delivery already past collecting
  for (const round of rows) {
    const date = plainDate(round.delivery_date);
    if (round.status !== "Collecting") { started.add(date); continue; }
    const entry = byDate.get(date) || { id: date, ref: round.ref, delivery_date: date, title: round.title, round_ids: [], segments: {} };
    entry.round_ids.push(round.id);
    entry.segments[round.segment] = round.id;
    byDate.set(date, entry);
  }
  for (let day = 1; day <= ORDER_DAYS; day += 1) {
    const date = addDays(today, day);
    if (!byDate.has(date) && !started.has(date)) byDate.set(date, { id: date, ref: null, delivery_date: date, title: null, round_ids: [], segments: {} });
  }
  return [...byDate.values()].sort((x, y) => x.delivery_date.localeCompare(y.delivery_date));
}

// A few submissions per link per hour is plenty; this stops a leaked link being hammered.
const recent = new Map();
function tooMany(token) {
  const now = Date.now();
  const list = (recent.get(token) || []).filter((time) => now - time < 3600000);
  list.push(now);
  recent.set(token, list);
  return list.length > 30;
}

/* ---------- Shared with the company login (clientPortal.js) ---------- */
// What a company sees: open delivery dates, items (their usual first, with photos, no prices)
// and what they already ordered through the link / login for each open date.
export async function catalogFor(company) {
  const rounds = await openRounds();
  // Items: anything priced, or ordered by anyone in the last 4 months; this company's own items first.
  // Only the categories this company may order (Direct Supply → Setup → Company shops).
  const { rows: items } = await db.query(
    `SELECT p.id, p.name, p.unit, p.category, p.segment, p.image_url, p.shop_section, ${CATEGORY_SQL} AS access_category,
            mine.last_qty, mine.last_unit, mine.times
     FROM supply_products p
     LEFT JOIN supply_company_prices cp ON cp.company_id = $1 AND cp.product_id = p.id AND cp.unit = p.unit
     LEFT JOIN LATERAL (
       SELECT (ARRAY_AGG(l.qty ORDER BY l.created_at DESC))[1] AS last_qty, (ARRAY_AGG(l.unit ORDER BY l.created_at DESC))[1] AS last_unit, COUNT(*)::int AS times
       FROM supply_lines l WHERE l.company_id = $1 AND l.product_id = p.id
     ) mine ON TRUE
     WHERE p.in_shop OR p.sell_price IS NOT NULL OR cp.price IS NOT NULL
        OR EXISTS (SELECT 1 FROM supply_lines l2 WHERE l2.product_id = p.id AND l2.created_at > NOW() - INTERVAL '120 days')
     ORDER BY (mine.times IS NOT NULL AND mine.times > 0) DESC, p.category NULLS LAST, p.name`,
    [company.id]
  );
  // What they already sent through the link, per open date (so they can change it).
  const { rows: mine } = await db.query(
    `SELECT o.round_id, o.note, o.submitted_by, o.created_at, json_agg(json_build_object('product_id', l.product_id, 'name', l.raw_name, 'qty', l.qty, 'unit', l.unit) ORDER BY l.id) AS lines
     FROM supply_orders o JOIN supply_lines l ON l.order_id = o.id
     WHERE o.company_id = $1 AND o.source = 'link' AND o.round_id = ANY($2) GROUP BY o.id`,
    [company.id, rounds.flatMap((round) => round.round_ids)]
  );
  // Fruits and packaged orders for one date are shown together under that date.
  const dateOf = new Map(rounds.flatMap((round) => round.round_ids.map((id) => [id, round.id])));
  for (const order of mine) order.round_id = dateOf.get(order.round_id) || order.round_id;
  const merged = new Map();
  for (const order of mine) {
    const entry = merged.get(order.round_id);
    if (entry) entry.lines = [...entry.lines, ...order.lines];
    else merged.set(order.round_id, { ...order });
  }
  mine.splice(0, mine.length, ...merged.values());
  const { rows: seller } = await db.query("SELECT value FROM app_settings WHERE key = 'supply_seller'").catch(() => ({ rows: [] }));
  let sellerName = "Snackit";
  try { sellerName = JSON.parse(seller[0]?.value || "{}").name || "Snackit"; } catch { /* default name */ }
  return {
    company: { name: company.name, contact_name: company.contact_name },
    seller: sellerName,
    rounds,
    items: items.filter((item) => allows(company, item.access_category)).map(({ access_category, ...item }) => ({ ...item, last_qty: item.last_qty == null ? null : Number(item.last_qty), usual: Number(item.times) > 0 })),
    units: UNITS,
    sent: Object.fromEntries(mine.map((order) => [order.round_id, { note: order.note, submitted_by: order.submitted_by, at: order.created_at, lines: order.lines.map((line) => ({ ...line, qty: Number(line.qty) })) }])),
  };
}

// Places (or replaces) a company's order for an open delivery date. Returns { status, json }.
export async function placeOrder(company, body, via = "order link") {
  const wanted = String(body?.round_id || body?.delivery_date || "");
  const round = (await openRounds()).find((item) => item.id === wanted || item.round_ids.includes(Number(wanted)));
  if (!round) return { status: 400, json: { error: "That delivery date is no longer taking orders. Please refresh the page." } };
  const { rows: known } = await db.query(`SELECT p.id, p.name, p.unit, ${CATEGORY_SQL} AS access_category FROM supply_products p`);
  const byId = new Map(known.map((item) => [item.id, item]));
  const lines = [];
  for (const raw of (Array.isArray(body?.lines) ? body.lines : []).slice(0, 200)) {
    const amount = Number(raw.qty);
    if (!(amount > 0) || amount > 100000) continue;
    const unit = UNITS.includes(raw.unit) ? raw.unit : null;
    const item = raw.product_id ? byId.get(Number(raw.product_id)) : null;
    if (item && !allows(company, item.access_category)) return { status: 400, json: { error: `${item.name} isn't available for ${company.name}. Please remove it from the cart.` } };
    if (item) lines.push({ product_id: item.id, name: item.name, qty: amount, unit: unit || item.unit });
    else if (String(raw.name || "").trim()) lines.push({ name: displayName(String(raw.name).slice(0, 120)), qty: amount, unit: unit || "pcs" });
  }
  if (!lines.length) return { status: 400, json: { error: "Add a quantity for at least one item." } };
  const submittedBy = String(body?.name || "").trim().slice(0, 80) || null;
  const note = String(body?.note || "").trim().slice(0, 500) || null;
  // Fruits and packaged items each go to that supply's delivery for the date. If that supply's
  // delivery for the date already went to the buyer, don't open a second one.
  const parts = Object.entries(await splitBySegment(lines));
  for (const [segment] of parts) {
    if (round.segments?.[segment]) continue;
    const { rows: gone } = await db.query("SELECT 1 FROM supply_rounds WHERE delivery_date = $1 AND segment = $2 AND status <> 'Collecting'", [round.delivery_date, segment]);
    if (gone.length) return { status: 400, json: { error: `The ${segment === "fruits" ? "fruits" : "packaged items"} for ${round.delivery_date} have already been ordered from our suppliers. Please choose another date.` } };
  }
  // A new submission for the same date replaces their earlier link order (both supplies).
  const { rows: previous } = await db.query("DELETE FROM supply_orders WHERE company_id = $1 AND round_id = ANY($2) AND source = 'link' RETURNING id", [company.id, round.round_ids]);
  for (const [segment, part] of parts) {
    // (another company may have opened this date's delivery a moment ago)
    let roundId = round.segments?.[segment]
      || (await db.query("SELECT id FROM supply_rounds WHERE delivery_date = $1 AND segment = $2 AND status = 'Collecting' ORDER BY id LIMIT 1", [round.delivery_date, segment])).rows[0]?.id;
    if (!roundId) {
      const { rows: created } = await db.query("INSERT INTO supply_rounds (delivery_date, title, created_by, segment) VALUES ($1, $2, $3, $4) RETURNING id", [round.delivery_date, round.title, `${company.name} (${via})`, segment]);
      roundId = created[0].id;
      await db.query(`UPDATE supply_rounds SET ref = '${segment === "packaged" ? "PS" : "DS"}-' || LPAD(id::text, 4, '0') WHERE id = $1`, [roundId]);
    }
    const { rows: order } = await db.query(
      "INSERT INTO supply_orders (round_id, company_id, source, raw_text, submitted_by, note, created_by) VALUES ($1, $2, 'link', $3, $4, $5, $6) RETURNING id",
      [roundId, company.id, note, submittedBy, note, `${submittedBy || company.name} (${via})`]
    );
    await saveOrderLines(order[0].id, roundId, company.id, part);
  }
  onChange();
  sendPushToUsers(db, ["admin"], {
    title: `${previous.length ? "Order updated" : "New order"} · ${company.name}`,
    body: `${lines.length} item${lines.length === 1 ? "" : "s"} for ${round.ref || "delivery"} (${round.delivery_date})${submittedBy ? ` from ${submittedBy}` : ""}`,
    view: "supply",
  }).catch(() => {});
  console.log(`🛒 ${via}: ${company.name} ${previous.length ? "updated" : "sent"} ${lines.length} items for ${round.delivery_date}`);
  return { status: 201, json: { success: true, updated: previous.length > 0, round, items: lines.length } };
}

export function registerSupplyOrderLinkRoutes(app, { auth }) {
  const handle = (label, fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      console.log(`${label} ERROR:`, err.message);
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  };

  /* ---------- Dashboard: make, replace or switch off a company's link ---------- */
  app.post("/supply/companies/:id/order-link", auth, handle("SUPPLY ORDER LINK", async (req, res) => {
    const { rows: found } = await db.query("SELECT id, name, order_token FROM supply_companies WHERE id = $1", [req.params.id]);
    if (!found.length) return res.status(404).json({ error: "Company not found" });
    const action = req.body?.action || "get";
    let token = found[0].order_token;
    if (!token || action === "new") token = crypto.randomBytes(18).toString("base64url");
    const on = action === "off" ? false : true;
    await db.query("UPDATE supply_companies SET order_token = $2, order_link_on = $3 WHERE id = $1", [found[0].id, token, on]);
    if (action !== "get") res.locals.activity = { section: "Direct Supply", action: `${action === "new" ? "New" : action === "off" ? "Switched off" : "Switched on"} order link for ${found[0].name}` };
    res.json({ token, on });
  }));

  // An item's photo for the order page (Setup → Items): upload { file: { name, type, data } } or remove.
  app.post("/supply/products/:id/image", auth, handle("SUPPLY ITEM PHOTO", async (req, res) => {
    let stored;
    try {
      stored = await storeDashboardFile(req.body?.file);
    } catch (err) {
      return res.status(400).json({ error: err.message || "Could not store the photo" });
    }
    if (stored.kind !== "image") return res.status(400).json({ error: "Choose a photo (JPG or PNG)" });
    const { rows } = await db.query("UPDATE supply_products SET image_url = $2 WHERE id = $1 RETURNING id, name, image_url", [req.params.id, stored.url]);
    if (!rows.length) return res.status(404).json({ error: "Item not found" });
    res.locals.activity = { section: "Direct Supply", action: `Added a photo for ${rows[0].name}` };
    res.json(rows[0]);
  }));
  app.delete("/supply/products/:id/image", auth, handle("SUPPLY ITEM PHOTO", async (req, res) => {
    const { rows } = await db.query("UPDATE supply_products SET image_url = NULL WHERE id = $1 RETURNING id, name", [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "Item not found" });
    res.json(rows[0]);
  }));

  /* ---------- Public: the order page ---------- */
  app.get("/public/supply/order/:token", handle("PUBLIC ORDER PAGE", async (req, res) => {
    const company = await companyByToken(req.params.token);
    if (!company) return res.status(404).json({ error: "This order link isn't valid any more. Please ask Snackit for a new one." });
    res.json(await catalogFor(company));
  }));

  app.post("/public/supply/order/:token", handle("PUBLIC ORDER SUBMIT", async (req, res) => {
    const company = await companyByToken(req.params.token);
    if (!company) return res.status(404).json({ error: "This order link isn't valid any more. Please ask Snackit for a new one." });
    if (tooMany(req.params.token)) return res.status(429).json({ error: "Too many submissions. Please wait a while and try again." });
    const result = await placeOrder(company, req.body, "order link");
    res.status(result.status).json(result.json);
  }));
}
