/* =========================================================
    NUTANIX DASHBOARD
    Nutanix's vending machines, on their own: not in Live Stock, Sale Data or tickets.
    Filled from the Wendor (vNetra) transactions reports (the scheduled report emails): an
    upload replaces the days of each machine it covers, so sending the same day twice, or a
    fuller report later, never counts twice.
    Kept per day, hour, machine, product, payment (cash / cashless) and success / fail.
    Beverages vs snacks: from the machine's name ("… Beverage Machine", "… Snack Machine"),
    else from the product's name.
========================================================= */
import XLSX from "xlsx";
import { hasPage } from "./accessControl.js";

let db = null;
const IST = 5.5 * 3600 * 1000;
const pad = (n) => String(n).padStart(2, "0");
const istDay = (date = new Date()) => new Date(new Date(date).getTime() + IST).toISOString().slice(0, 10);
const addDays = (date, days) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

export async function ensureNutanix(database) {
  db = database;
  await db.query(`
    CREATE TABLE IF NOT EXISTS nutanix_sales (
      day DATE NOT NULL, hour SMALLINT NOT NULL, machine_id TEXT NOT NULL, product TEXT NOT NULL,
      pay TEXT NOT NULL, ok BOOLEAN NOT NULL, qty INTEGER NOT NULL, amount NUMERIC NOT NULL, orders INTEGER NOT NULL,
      PRIMARY KEY (day, machine_id, hour, product, pay, ok)
    );
    CREATE TABLE IF NOT EXISTS nutanix_machines (
      machine_id TEXT PRIMARY KEY, name TEXT, kind TEXT, last_day DATE
    );
    CREATE TABLE IF NOT EXISTS nutanix_uploads (
      id SERIAL PRIMARY KEY, file_name TEXT, day_from DATE, day_to DATE, rows INTEGER, sold INTEGER, failed INTEGER,
      machines INTEGER, uploaded_by TEXT, uploaded_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

/* ---------- What a machine / product is ---------- */
const kindOfMachine = (name) => (/beverage|coffee|venus|tea|drink/i.test(name || "") ? "beverage" : /snack/i.test(name || "") ? "snack" : null);
const DRINK = /coffee|tea\b|chai|latte|cappuccino|espresso|mocha|milk\s*shake|milkshake|lassi|juice|water|soda|cola|coke|pepsi|sprite|fanta|thums|limca|7\s*up|red\s*bull|monster|sting|energy drink|drink|beverage|buttermilk|chaas|smoothie|kombucha|tender coconut|coconut water|can\b|\d+\s*ml\b/i;
const kindOfProduct = (name) => (DRINK.test(name || "") ? "beverage" : "snack");

/* ---------- Reading the report ---------- */
// Wendor's transactions report: a header row with Machine ID and Product Name, then one row per item.
function readRows(base64) {
  const buffer = Buffer.from(String(base64 || "").replace(/^data:[^,]+,/, ""), "base64");
  const workbook = XLSX.read(buffer, { type: "buffer", dense: true, cellFormula: false, cellHTML: false, cellStyles: false, cellText: false, cellDates: false });
  const rows = [];
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    const grid = sheet["!data"] || (Array.isArray(sheet) ? sheet : []);
    const text = (cell) => (cell == null || cell.v == null ? "" : String(cell.v).trim());
    const label = (cell) => text(cell).toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
    const headerAt = grid.findIndex((row) => row && row.some((cell) => /machine (id|code)|device id/.test(label(cell))) && row.some((cell) => /product( name)?|item name/.test(label(cell))));
    if (headerAt < 0) continue;
    const header = grid[headerAt].map(label);
    const col = (...names) => { for (const want of names) { const at = header.findIndex((cell) => cell === want); if (at >= 0) return at; } return -1; };
    const like = (pattern) => header.findIndex((cell) => pattern.test(cell));
    const at = {
      date: col("date", "transaction date", "order date", "created at", "created on", "date time", "timestamp"),
      time: col("time", "transaction time", "order time"),
      order: col("order id", "transaction id", "txn id", "order no", "order number"),
      product: col("product name", "product", "item name"),
      qty: col("quantity", "qty"),
      amount: col("amount", "total amount", "total", "price", "product price", "selling price"),
      status: col("vend status", "status", "order status"),
      comment: col("vend comment"),
      machine: col("machine name", "device name"),
      machineId: col("machine id", "machine code", "device id"),
      pay: like(/payment (mode|method|type)|pay mode|mode of payment|^mode$/),
    };
    if (at.date < 0 || at.product < 0 || at.machineId < 0) continue;
    for (let index = headerAt + 1; index < grid.length; index += 1) {
      const row = grid[index];
      if (!row) continue;
      const out = {};
      for (const [key, column] of Object.entries(at)) out[key] = column >= 0 ? row[column]?.v : undefined;
      rows.push(out);
    }
  }
  return rows;
}

// A date / time cell (Excel number, "01/12/2026", "2026-12-01 14:05", "01-Dec-2026 2:05 PM") → { day, hour }.
function whenOf(date, time) {
  let day = null;
  let hour = null;
  if (typeof date === "number") {
    const d = XLSX.SSF.parse_date_code(date);
    if (d) { day = `${d.y}-${pad(d.m)}-${pad(d.d)}`; if (date % 1) hour = d.H; }
  } else {
    const s = String(date ?? "").trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) day = `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
    else if ((m = s.match(/^(\d{1,2})[/\-. ]([a-z]{3,9}|\d{1,2})[/\-. ,]+(\d{2,4})/i))) {
      const month = /\d/.test(m[2]) ? Number(m[2]) : MONTHS[m[2].slice(0, 3).toLowerCase()];
      if (month) day = `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${pad(month)}-${pad(m[1])}`;
    }
    const t = s.match(/[ T](\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?/i);
    if (t) hour = t[3] ? (Number(t[1]) % 12) + (/p/i.test(t[3]) ? 12 : 0) : Number(t[1]);
  }
  if (time != null && time !== "") {
    if (typeof time === "number") { const d = XLSX.SSF.parse_date_code(time); if (d) hour = d.H; }
    else {
      const t = String(time).match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?/i);
      if (t) hour = t[3] ? (Number(t[1]) % 12) + (/p/i.test(t[3]) ? 12 : 0) : Number(t[1]);
    }
  }
  if (!day) return null;
  return { day, hour: hour == null || hour > 23 ? 0 : hour };
}

export async function importNutanixReport({ base64, fileName, by }) {
  const rows = readRows(base64);
  if (!rows.length) throw new Error("This doesn't look like a Wendor transactions report (it needs Date, Machine ID and Product Name columns).");
  // A report of the whole organisation: keep only Nutanix's machines when it names them.
  const named = rows.some((row) => /nutanix/i.test(String(row.machine || "")));
  const groups = new Map();
  const seen = new Set();
  const machines = new Map();
  const days = new Set();
  let skipped = 0;
  let sold = 0;
  let failed = 0;
  for (const row of rows) {
    const machineId = String(row.machineId ?? "").trim();
    const product = String(row.product ?? "").replace(/\s+/g, " ").trim();
    const when = whenOf(row.date, row.time);
    if (!machineId || !product || !when) { skipped += 1; continue; }
    if (named && !/nutanix/i.test(String(row.machine || ""))) { skipped += 1; continue; }
    const status = `${row.status ?? ""} ${row.comment ?? ""}`;
    if (/refund|cancel/i.test(status) && !/success/i.test(status)) { skipped += 1; continue; }
    const ok = !/fail|not\s*started|^\s*started\s*$|error/i.test(status) || /vend_success|success/i.test(String(row.comment ?? ""));
    const order = String(row.order ?? "").trim();
    // The same line twice in a file counts once.
    const line = order ? `${order}#${machineId}#${product}#${row.amount}` : null;
    if (line && seen.has(line)) continue;
    if (line) seen.add(line);
    const pay = /cash/i.test(String(row.pay ?? "")) && !/cashless|non[\s-]?cash/i.test(String(row.pay ?? "")) ? "cash" : "cashless";
    const qty = Math.max(1, Math.round(Number(row.qty) || 1));
    const amount = Number(String(row.amount ?? "").replace(/[₹,\s]/g, "")) || 0;
    machines.set(machineId, String(row.machine || "").trim() || machines.get(machineId) || machineId);
    days.add(when.day);
    const key = `${when.day}|${machineId}|${when.hour}|${product}|${pay}|${ok}`;
    const group = groups.get(key) || { day: when.day, machine_id: machineId, hour: when.hour, product, pay, ok, qty: 0, amount: 0, orders: new Set(), lines: 0 };
    group.qty += qty;
    group.amount += amount;
    group.lines += 1;
    if (order) group.orders.add(order);
    groups.set(key, group);
    if (ok) sold += qty; else failed += 1;
  }
  if (!groups.size) throw new Error(named ? "No Nutanix sales found in this report." : "No sales found in this report.");

  const list = [...groups.values()];
  const machineDays = [...new Set(list.map((g) => `${g.machine_id}|${g.day}`))];
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Replace the days of each machine this report covers.
    await client.query(
      "DELETE FROM nutanix_sales s USING unnest($1::text[], $2::date[]) AS x(machine_id, day) WHERE s.machine_id = x.machine_id AND s.day = x.day",
      [machineDays.map((k) => k.split("|")[0]), machineDays.map((k) => k.split("|")[1])]
    );
    for (let i = 0; i < list.length; i += 2000) {
      const batch = list.slice(i, i + 2000);
      await client.query(
        `INSERT INTO nutanix_sales (day, hour, machine_id, product, pay, ok, qty, amount, orders)
         SELECT * FROM unnest($1::date[], $2::smallint[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::int[], $8::numeric[], $9::int[])`,
        [batch.map((g) => g.day), batch.map((g) => g.hour), batch.map((g) => g.machine_id), batch.map((g) => g.product), batch.map((g) => g.pay),
          batch.map((g) => g.ok), batch.map((g) => g.qty), batch.map((g) => round(g.amount)), batch.map((g) => g.orders.size || g.lines)]
      );
    }
    for (const [id, name] of machines) {
      const last = list.filter((g) => g.machine_id === id).reduce((max, g) => (g.day > max ? g.day : max), "");
      await client.query(
        `INSERT INTO nutanix_machines (machine_id, name, last_day) VALUES ($1, $2, $3)
         ON CONFLICT (machine_id) DO UPDATE SET name = EXCLUDED.name, last_day = GREATEST(nutanix_machines.last_day, EXCLUDED.last_day)`,
        [id, name, last]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const dayList = [...days].sort();
  const { rows: saved } = await db.query(
    "INSERT INTO nutanix_uploads (file_name, day_from, day_to, rows, sold, failed, machines, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, file_name, day_from::text, day_to::text, rows, sold, failed, machines, uploaded_by, uploaded_at",
    [fileName || null, dayList[0], dayList[dayList.length - 1], rows.length, sold, failed, machines.size, by || null]
  );
  return { ...saved[0], skipped, only_nutanix: named };
}

/* ---------- The numbers for the page ---------- */
async function overview({ from, to }) {
  const today = istDay();
  const { rows: bounds } = await db.query("SELECT MIN(day)::text AS first, MAX(day)::text AS last FROM nutanix_sales");
  const last = bounds[0].last;
  to = /^\d{4}-\d{2}-\d{2}$/.test(to || "") ? to : last || today;
  from = /^\d{4}-\d{2}-\d{2}$/.test(from || "") ? from : addDays(to, -8);
  if (from > to) [from, to] = [to, from];

  const { rows: machineRows } = await db.query("SELECT machine_id, name, kind, last_day::text FROM nutanix_machines ORDER BY name");
  const machineInfo = new Map(machineRows.map((m) => [m.machine_id, m]));
  const kindOf = (machineId, product) => machineInfo.get(machineId)?.kind || kindOfMachine(machineInfo.get(machineId)?.name) || kindOfProduct(product);
  const nameOf = (machineId) => machineInfo.get(machineId)?.name || machineId;

  const q = (sql, params = [from, to]) => db.query(sql, params).then((r) => r.rows);
  const [daily, byMachine, byProduct, byHour, monthly, machineMonth] = await Promise.all([
    q(`SELECT day::text AS date, pay, ok, SUM(qty)::int AS qty, SUM(amount)::float AS amount, SUM(orders)::int AS orders
       FROM nutanix_sales WHERE day BETWEEN $1 AND $2 GROUP BY 1, 2, 3`),
    q(`SELECT machine_id, day::text AS date, ok, SUM(qty)::int AS qty, SUM(amount)::float AS amount, SUM(orders)::int AS orders
       FROM nutanix_sales WHERE day BETWEEN $1 AND $2 GROUP BY 1, 2, 3`),
    q(`SELECT machine_id, product, SUM(qty)::int AS qty, SUM(amount)::float AS amount
       FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1, 2`),
    q(`SELECT hour, SUM(amount)::float AS amount, SUM(orders)::int AS orders FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1`),
    // Month by month: the 12 months up to the end of the range.
    q(`SELECT to_char(day, 'YYYY-MM') AS month, pay, SUM(amount)::float AS amount, SUM(qty)::int AS qty, SUM(orders)::int AS orders, COUNT(DISTINCT day)::int AS days
       FROM nutanix_sales WHERE ok AND day > ($1::date - INTERVAL '12 months') AND day <= $1 GROUP BY 1, 2`, [to]),
    q(`SELECT machine_id, to_char(day, 'YYYY-MM') AS month, SUM(amount)::float AS amount, SUM(qty)::int AS qty
       FROM nutanix_sales WHERE ok AND day > ($1::date - INTERVAL '12 months') AND day <= $1 GROUP BY 1, 2`, [to]),
  ]);

  // Day by day: every day of the range (a day with no sales shows as 0).
  const days = [];
  for (let d = from; d <= to && days.length < 400; d = addDays(d, 1)) days.push(d);
  const dayMap = new Map(days.map((d) => [d, { date: d, cash: 0, cashless: 0, total: 0, units: 0, orders: 0, failed: 0 }]));
  const totals = { sales: 0, cash: 0, cashless: 0, units: 0, orders: 0, failed: 0 };
  for (const r of daily) {
    const day = dayMap.get(r.date);
    if (!day) continue;
    if (!r.ok) { day.failed += r.orders; totals.failed += r.orders; continue; }
    day[r.pay] += r.amount; day.total += r.amount; day.units += r.qty; day.orders += r.orders;
    totals[r.pay] += r.amount; totals.sales += r.amount; totals.units += r.qty; totals.orders += r.orders;
  }

  const months = new Map();
  for (const r of monthly) {
    const m = months.get(r.month) || { month: r.month, cash: 0, cashless: 0, total: 0, units: 0, orders: 0, days: 0 };
    m[r.pay] += r.amount; m.total += r.amount; m.units += r.qty; m.orders += r.orders; m.days = Math.max(m.days, r.days);
    months.set(r.month, m);
  }

  // Machines: sales, units, orders, fails, and day by day.
  const machines = new Map();
  const machineOf = (id) => {
    if (!machines.has(id)) machines.set(id, { id, name: nameOf(id), kind: machineInfo.get(id)?.kind || kindOfMachine(nameOf(id)), sales: 0, units: 0, orders: 0, failed: 0, days: {}, months: {} });
    return machines.get(id);
  };
  for (const r of byMachine) {
    const m = machineOf(r.machine_id);
    if (!r.ok) { m.failed += r.orders; continue; }
    m.sales += r.amount; m.units += r.qty; m.orders += r.orders;
    m.days[r.date] = round((m.days[r.date] || 0) + r.amount);
  }
  for (const r of machineMonth) machineOf(r.machine_id).months[r.month] = round(r.amount);

  // Products, and beverages vs snacks.
  const products = new Map();
  const kinds = { beverage: { sales: 0, units: 0, products: 0 }, snack: { sales: 0, units: 0, products: 0 } };
  for (const r of byProduct) {
    const kind = kindOf(r.machine_id, r.product);
    const key = `${kind}|${r.product.toLowerCase()}`;
    const p = products.get(key) || { name: r.product, kind, units: 0, sales: 0 };
    p.units += r.qty; p.sales += r.amount;
    products.set(key, p);
    kinds[kind].sales += r.amount; kinds[kind].units += r.qty;
  }
  for (const p of products.values()) kinds[p.kind].products += 1;
  const productList = [...products.values()].map((p) => ({ ...p, sales: round(p.sales) })).sort((a, b) => b.sales - a.sales || b.units - a.units);

  const peak = byHour.sort((a, b) => b.amount - a.amount)[0];
  const active = [...machines.values()].filter((m) => m.orders > 0).length;
  const allMachines = new Set([...machineInfo.keys(), ...machines.keys()]);

  return {
    range: { from, to, first: bounds[0].first, last },
    totals: {
      ...Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round(v)])),
      days: days.length,
      avg_product: totals.units ? round(totals.sales / totals.units) : 0,
      avg_order: totals.orders ? round(totals.sales / totals.orders) : 0,
      per_day: days.length ? round(totals.sales / days.length) : 0,
      machines: allMachines.size,
      active,
      inactive: allMachines.size - active,
      peak_hour: peak ? peak.hour : null,
    },
    daily: [...dayMap.values()].map((d) => ({ ...d, cash: round(d.cash), cashless: round(d.cashless), total: round(d.total) })),
    monthly: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map((m) => ({ ...m, cash: round(m.cash), cashless: round(m.cashless), total: round(m.total) })),
    machines: [...allMachines].map((id) => machineOf(id)).map((m) => ({ ...m, sales: round(m.sales) })).sort((a, b) => b.sales - a.sales || a.name.localeCompare(b.name)),
    products: productList,
    kinds: { beverage: { ...kinds.beverage, sales: round(kinds.beverage.sales) }, snack: { ...kinds.snack, sales: round(kinds.snack.sales) } },
  };
}

// The strip at the top: yesterday / last 7 days / last 30 days, against the same length before.
async function summary() {
  const { rows: lastRow } = await db.query("SELECT MAX(day)::text AS last FROM nutanix_sales");
  const today = istDay();
  const yesterday = addDays(today, -1);
  const end = lastRow[0].last && lastRow[0].last < yesterday ? lastRow[0].last : yesterday;
  const out = {};
  for (const [key, length] of [["daily", 1], ["weekly", 7], ["monthly", 30]]) {
    const from = addDays(end, -(length - 1));
    const prevFrom = addDays(from, -length);
    const prevTo = addDays(from, -1);
    const [now, before, topMachine, topProduct, hour] = await Promise.all([
      db.query("SELECT COALESCE(SUM(amount) FILTER (WHERE ok), 0)::float AS sales, COALESCE(SUM(orders) FILTER (WHERE ok), 0)::int AS orders, COALESCE(SUM(orders) FILTER (WHERE NOT ok), 0)::int AS failed FROM nutanix_sales WHERE day BETWEEN $1 AND $2", [from, end]),
      db.query("SELECT COALESCE(SUM(amount), 0)::float AS sales FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2", [prevFrom, prevTo]),
      db.query("SELECT s.machine_id, m.name, SUM(s.orders)::int AS orders FROM nutanix_sales s LEFT JOIN nutanix_machines m USING (machine_id) WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 1", [from, end]),
      db.query("SELECT product, SUM(qty)::int AS qty FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC LIMIT 1", [from, end]),
      db.query("SELECT hour, SUM(orders)::int AS orders FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC LIMIT 1", [from, end]),
    ]);
    const sales = now.rows[0].sales;
    const prev = before.rows[0].sales;
    out[key] = {
      from, to: end, sales: round(sales), orders: now.rows[0].orders, failed: now.rows[0].failed,
      change: prev ? Math.round(((sales - prev) / prev) * 100) : null,
      machine: topMachine.rows[0] ? { id: topMachine.rows[0].machine_id, name: topMachine.rows[0].name, orders: topMachine.rows[0].orders } : null,
      product: topProduct.rows[0] ? { name: topProduct.rows[0].product, qty: topProduct.rows[0].qty } : null,
      peak_hour: hour.rows[0] ? hour.rows[0].hour : null,
    };
  }
  return out;
}

export function registerNutanixRoutes(app, { auth }) {
  const guard = (req, res, next) => (hasPage(req.user, "nutanix") ? next() : res.status(403).json({ error: "No access to the Nutanix dashboard" }));
  const handle = (label, fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) { console.log(`${label} ERROR:`, err.message); res.status(err.expose ? 400 : 500).json({ error: err.expose ? err.message : "Server error" }); }
  };

  app.get("/nutanix/overview", auth, guard, handle("NUTANIX", async (req, res) => {
    const [data, strip, uploads] = await Promise.all([
      overview({ from: req.query.from, to: req.query.to }),
      summary(),
      db.query("SELECT id, file_name, day_from::text, day_to::text, rows, sold, failed, machines, uploaded_by, uploaded_at FROM nutanix_uploads ORDER BY uploaded_at DESC LIMIT 5").then((r) => r.rows),
    ]);
    res.json({ ...data, summary: strip, uploads });
  }));

  app.post("/nutanix/upload", auth, guard, handle("NUTANIX UPLOAD", async (req, res) => {
    try {
      const result = await importNutanixReport({ base64: req.body?.file?.data, fileName: req.body?.file?.name, by: req.user?.name || req.user?.username });
      res.locals.activity = { section: "Nutanix", action: `Uploaded Nutanix sales ${result.day_from} to ${result.day_to} (${result.sold} items sold)` };
      res.json(result);
    } catch (err) {
      if (!/^(This doesn't|No )/.test(err.message)) throw err;
      err.expose = true;
      throw err;
    }
  }));

  // Beverage / snack for a machine whose name doesn't say it.
  app.patch("/nutanix/machines/:id", auth, guard, handle("NUTANIX MACHINE", async (req, res) => {
    const kind = ["beverage", "snack"].includes(req.body?.kind) ? req.body.kind : null;
    await db.query("UPDATE nutanix_machines SET kind = $2 WHERE machine_id = $1", [req.params.id, kind]);
    res.json({ ok: true });
  }));
}
