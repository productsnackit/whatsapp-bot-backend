/* =========================================================
    NUTANIX DASHBOARD
    Nutanix's vending machines, on their own: not in Live Stock, Sale Data or tickets.
    Filled from the Wendor (vNetra) transactions reports (the scheduled report emails): an
    upload replaces the days of each machine it covers, so sending the same day twice, or a
    fuller report later, never counts twice.
    Kept per day, hour, machine, product, payment (cash / cashless) and success / fail.
    Beverages vs snacks: from the machine's name ("… Beverage Machine", "… Snack Machine"),
    else from the product's name.
    Also the "Sales By Machine" report (PDF or Excel): each machine's totals for a period (a
    month): quantity and sales, cash and cashless, with its location and supervisor. Those
    totals count wherever there are no day-by-day sales for that machine in that period.
========================================================= */
import XLSX from "xlsx";
import zlib from "zlib";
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
  // The daily summary report (Sales By Location (Days)): each location's sales per day, used to
  // check the dashboard's own day totals.
  await db.query(`CREATE TABLE IF NOT EXISTS nutanix_location_days (
    location TEXT NOT NULL, day DATE NOT NULL, sales NUMERIC NOT NULL DEFAULT 0, upload_id INTEGER, PRIMARY KEY (location, day)
  )`);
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
    ALTER TABLE nutanix_machines ADD COLUMN IF NOT EXISTS location TEXT, ADD COLUMN IF NOT EXISTS supervisor TEXT, ADD COLUMN IF NOT EXISTS category TEXT;
    ALTER TABLE nutanix_uploads ADD COLUMN IF NOT EXISTS report TEXT, ADD COLUMN IF NOT EXISTS sales NUMERIC;
    -- How each sale was paid (UPI, Vend Tokens, Pluxee card, cash…), from the Payment Gateway column.
    ALTER TABLE nutanix_sales ADD COLUMN IF NOT EXISTS method TEXT NOT NULL DEFAULT '';
    ALTER TABLE nutanix_sales DROP CONSTRAINT IF EXISTS nutanix_sales_pkey;
    CREATE INDEX IF NOT EXISTS nutanix_sales_day_machine ON nutanix_sales (day, machine_id);
    -- A machine with no location: Pune if its name says so, else Bangalore.
    UPDATE nutanix_machines SET location = CASE WHEN name ~* 'pune' THEN 'Pune' ELSE 'Bangalore' END WHERE COALESCE(location, '') = '';
    -- "Sales By Machine": one machine's totals for a period.
    CREATE TABLE IF NOT EXISTS nutanix_machine_totals (
      machine_id TEXT NOT NULL, day_from DATE NOT NULL, day_to DATE NOT NULL,
      qty INTEGER NOT NULL DEFAULT 0, cash_qty INTEGER NOT NULL DEFAULT 0, cashless_qty INTEGER NOT NULL DEFAULT 0,
      sales NUMERIC NOT NULL DEFAULT 0, cash_sales NUMERIC NOT NULL DEFAULT 0, cashless_sales NUMERIC NOT NULL DEFAULT 0,
      upload_id INTEGER, PRIMARY KEY (machine_id, day_from, day_to)
    );
    -- "Sales By Product": one product's totals for a period (all Nutanix machines together).
    CREATE TABLE IF NOT EXISTS nutanix_product_totals (
      product_key TEXT NOT NULL, name TEXT NOT NULL, code TEXT, brand TEXT, category TEXT, price NUMERIC,
      day_from DATE NOT NULL, day_to DATE NOT NULL,
      qty INTEGER NOT NULL DEFAULT 0, cash_qty INTEGER NOT NULL DEFAULT 0, cashless_qty INTEGER NOT NULL DEFAULT 0,
      sales NUMERIC NOT NULL DEFAULT 0, cash_sales NUMERIC NOT NULL DEFAULT 0, cashless_sales NUMERIC NOT NULL DEFAULT 0,
      upload_id INTEGER, PRIMARY KEY (product_key, day_from, day_to)
    );
    -- Beverage / snack set by hand for a product whose name doesn't say it.
    CREATE TABLE IF NOT EXISTS nutanix_product_kinds (product_key TEXT PRIMARY KEY, kind TEXT NOT NULL);
  `);
}

/* ---------- How a sale was paid ---------- */
// Wendor's Payment Gateway: "vendekin-points" = Vend Tokens, "sodexo" = Pluxee card (Sodexo's new name), "…upi" = UPI.
const methodOf = (gateway) => {
  const g = String(gateway ?? "").trim().toLowerCase();
  if (!g || g === "-") return "";
  if (/sodexo|pluxee/.test(g)) return "pluxee";
  if (/vendekin|points?|token/.test(g)) return "vend_tokens";
  if (/upi/.test(g)) return "upi";
  if (/cash/.test(g) && !/cashless|non[\s-]?cash/.test(g)) return "cash";
  if (/card|debit|credit/.test(g)) return "card";
  return g.slice(0, 40);
};

/* ---------- What a machine / product is ---------- */
// Nutanix machines are in Bangalore, except the Pune ones (their name says Pune).
const cityOf = (name) => (/pune/i.test(name || "") ? "Pune" : "Bangalore");
// "… Beverage Machine", "CVM" (coffee) → beverage; "… Snack Machine", "SVM", "RTE" (ready to eat) → snack; "Combo" → combo.
const kindOfMachine = (name) => {
  const n = name || "";
  if (/combo/i.test(n)) return "combo";
  if (/beverage|coffee|\bcvm\b|\btea\b|drink/i.test(n)) return "beverage";
  if (/snack|\bsvm\b|\brte\b/i.test(n)) return "snack";
  return null;
};
// A product: words that only a drink has win; then words of a snack (Dairy Milk chocolate, a coffee crunch bar); then drink words.
const SURELY_DRINK = /\b(milk\s*shakes?|milkshakes?|thick shake|shakes?|juice|drinks?|soda|cold coffee|kombucha|seltzer|smoothie|lassi|butter\s*milk|chaasa?|chaas|latte|iced tea|beverage|mojito|coconut water|energy shots?|ors|nescafe|smoodh|mixers?)\b|\bcan\b|\d+\s*ml\b/i;
const SURELY_SNACK = /chocolate|\bchoco\b|\bbars?\b|wafers?|cookies?|biscuits?|chips|crunch|brownie|fudge|muesli|cake|khakhra|peanuts?|makhana|crisps|kunafa|kit\s*kat|galaxy|dairy milk|\bsilk\b|\bnuts?\b|almonds?\b|cashew|\bseeds?\b|\boats\b|noodles|bhujia|\bsev\b|mixture|chikki|namkeen|kurkure|\blays\b|popcorn|puffcorn|sticks|roasted|khakhri|bourbon|cream sandwich/i;
const DRINK = /coffee|\btea\b|\bchai\b|cappuccino|espresso|mocha|\bwater\b|\bcola\b|\bcoke\b|\bpepsi\b|sprite|\bfanta\b|thums|thumbs up|limca|mirinda|mountain dew|7\s*up|red\s*bull|monster|\bsting\b|frooti|maaza|tropicana|paper boat|gatorade|prolyte|electral|ginger ale|tonic|alo\s*frut|alofruit|friva|peping|bore\s*cha|borecha|\bmilk\b|jaljeera|aam panna|aam ras|shikanji|nimbu pani|hydration/i;
const kindOfProduct = (name) => {
  const n = name || "";
  if (SURELY_DRINK.test(n)) return "beverage";
  if (SURELY_SNACK.test(n)) return "snack";
  return DRINK.test(n) ? "beverage" : "snack";
};

/* ---------- Reading the report ---------- */
// One CSV row at a time (cells are cut out of the text, not built letter by letter): a month's log is ~20 MB, so nothing big is kept.
function* csvRows(text) {
  const n = text.length;
  let i = 0;
  while (i < n) {
    const row = [];
    for (;;) {
      let cell;
      if (text[i] === '"') {
        let j = i + 1;
        let parts = "";
        for (;;) {
          const q = text.indexOf('"', j);
          if (q < 0) { parts += text.slice(j); j = n; break; }
          if (text[q + 1] === '"') { parts += text.slice(j, q + 1); j = q + 2; continue; }
          parts += text.slice(j, q); j = q + 1; break;
        }
        // Anything after the closing quote up to the comma (like ="230083").
        let k = j;
        while (k < n && text[k] !== "," && text[k] !== "\n" && text[k] !== "\r") k += 1;
        cell = parts + text.slice(j, k);
        i = k;
      } else {
        let k = i;
        while (k < n && text[k] !== "," && text[k] !== "\n" && text[k] !== "\r") k += 1;
        cell = text.slice(i, k);
        i = k;
      }
      row.push(cell);
      if (i >= n) break;
      if (text[i] === ",") { i += 1; if (i >= n) { row.push(""); break; } continue; }
      if (text[i] === "\r" && text[i + 1] === "\n") i += 2; else i += 1;
      break;
    }
    yield row;
  }
}

// Wendor's transactions report: a header row with Machine ID and Product Name, then one row per item.
// Rows are handed out one by one, so even a big month never sits in memory as a whole.
function* eachRow(buffer) {
  const isCsv = !(buffer[0] === 0x50 && buffer[1] === 0x4b) && !(buffer[0] === 0xd0 && buffer[1] === 0xcf);
  const grids = [];
  if (isCsv) grids.push(csvRows(buffer.toString("utf8").replace(/^\uFEFF/, "")));
  else {
    const workbook = XLSX.read(buffer, { type: "buffer", dense: true, cellFormula: false, cellHTML: false, cellStyles: false, cellText: false, cellDates: false });
    for (const name of workbook.SheetNames) {
      const sheet = workbook.Sheets[name];
      grids.push((sheet["!data"] || (Array.isArray(sheet) ? sheet : [])).map((r) => (r || []).map((c) => (c == null ? "" : c.v))));
    }
  }
  // Excel-safe text like ="230083" is just 230083.
  const clean = (v) => (typeof v === "string" ? v.trim().replace(/^="(.*)"$/, "$1") : v);
  const labelOf = (v) => String(v ?? "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  for (const grid of grids) {
    let at = null;
    for (const row of grid) {
      if (!at) {
        if (!(row && row.some((v) => /machine (id|code)|device id/.test(labelOf(v))) && row.some((v) => /product( name)?|item name/.test(labelOf(v))))) continue;
        const header = row.map(labelOf);
        const col = (...names) => { for (const want of names) { const found = header.findIndex((cell) => cell === want); if (found >= 0) return found; } return -1; };
        const like = (pattern) => header.findIndex((cell) => pattern.test(cell));
        const found = {
          date: col("date", "transaction date", "order date", "created at", "created on", "date time", "timestamp"),
          time: col("time", "transaction time", "order time"),
          order: col("order id", "transaction id", "txn id", "order no", "order number"),
          product: col("product name", "product", "item name"),
          qty: col("quantity", "qty"),
          amount: col("payment price", "amount", "total amount", "total", "price", "product price", "selling price", "unit price"),
          status: col("vend status", "status", "order status"),
          dispense: col("dispense status"),
          paid: col("payment status"),
          comment: col("vend comment"),
          machine: col("machine name", "device name"),
          machineId: col("machine id", "machine code", "device id"),
          pay: like(/payment (mode|method|type|gateway)|pay mode|mode of payment|^mode$/),
        };
        if (found.date < 0 || found.product < 0 || found.machineId < 0) break;
        at = Object.entries(found);
        continue;
      }
      if (!row || row.length < 2) continue;
      const out = {};
      for (const [key, column] of at) out[key] = column >= 0 ? clean(row[column]) : undefined;
      yield out;
    }
  }
}

/* ---------- The "Sales By Machine" report ---------- */
// Column names: letters only, without a currency word ("Total Sales (INR)", "Total Sales Rs" = "total sales").
const label = (text) => String(text ?? "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\b(inr|rs|rupees?)\b/g, " ").replace(/\s+/g, " ").trim();
const SBM_COLUMNS = {
  id: ["machine id"], name: ["machine name"], location: ["machine location", "location"], supervisor: ["supervisor name", "supervisor"],
  category: ["machine category", "category"], qty: ["quantity", "total quantity"], cash_qty: ["cash quantity"], cashless_qty: ["cashless quantity"],
  sales: ["total sales"], cash_sales: ["cash sales"], cashless_sales: ["cashless sales"],
};
const NUMBER_KEYS = ["qty", "cash_qty", "cashless_qty", "sales", "cash_sales", "cashless_sales"];
const isSalesByMachine = (labels) => labels.includes("machine id") && labels.includes("total sales") && !labels.some((l) => /product/.test(l));
// "₹1,000.00", "Rs. 1,000", "1 000" → 1000 (any currency sign or word is ignored).
const num = (value) => (typeof value === "number" ? value : Number(String(value ?? "").replace(/^[^\d.-]+/, "").replace(/[^\d.-]/g, "")) || 0);

// "Nov 1, 2026, 12:00 AM - Nov 30, 2026, 11:59 PM", or the file name "…-01Nov26_00_00_00-30Nov26_23_59_59-…".
function periodOf(text, fileName) {
  const day = (d, mon, y) => { const m = MONTHS[String(mon).slice(0, 3).toLowerCase()]; return m ? `${String(y).length === 2 ? `20${y}` : y}-${pad(m)}-${pad(d)}` : null; };
  let m = String(text || "").match(/([a-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})[^-–]*[-–]\s*([a-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/i);
  if (m) return { from: day(m[2], m[1], m[3]), to: day(m[5], m[4], m[6]) };
  m = String(text || "").match(/(\d{1,2})[\s/-]([a-z]{3,9})[\s/-](\d{2,4})[^-–]*[-–]\s*(\d{1,2})[\s/-]([a-z]{3,9})[\s/-](\d{2,4})/i);
  if (m) return { from: day(m[1], m[2], m[3]), to: day(m[4], m[5], m[6]) };
  m = String(fileName || "").match(/(\d{2})([a-z]{3})(\d{2})_\d{2}_\d{2}_\d{2}-(\d{2})([a-z]{3})(\d{2})_/i);
  if (m) return { from: day(m[1], m[2], m[3]), to: day(m[4], m[5], m[6]) };
  // "2026-12-01 to 2026-12-30", "01/12/2026 - 30/12/2026" (day first, as written in India).
  const all = `${text || ""} ${fileName || ""}`;
  m = all.match(/(\d{4})-(\d{2})-(\d{2})[^\d]{1,12}?(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { from: `${m[1]}-${m[2]}-${m[3]}`, to: `${m[4]}-${m[5]}-${m[6]}` };
  m = all.match(/(\d{1,2})[/.](\d{1,2})[/.](\d{4})[^\d]{1,12}?(\d{1,2})[/.](\d{1,2})[/.](\d{4})/);
  if (m) return { from: `${m[3]}-${pad(m[2])}-${pad(m[1])}`, to: `${m[6]}-${pad(m[5])}-${pad(m[4])}` };
  // One day only: "30 Dec 2026", "Dec 30, 2026", "2026-12-30", "30/12/2026", "30Dec26".
  m = all.match(/(\d{1,2})[\s-]?([a-z]{3,9})[\s,-]*(\d{4}|\d{2})(?!\d)/i);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) { const d = day(m[1], m[2], m[3]); return { from: d, to: d }; }
  m = all.match(/([a-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/i);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) { const d = day(m[2], m[1], m[3]); return { from: d, to: d }; }
  m = all.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { from: m[0], to: m[0] };
  m = all.match(/(\d{1,2})[/.](\d{1,2})[/.](\d{4})/);
  if (m) { const d = `${m[3]}-${pad(m[2])}-${pad(m[1])}`; return { from: d, to: d }; }
  return null;
}

// Every page of a PDF (the product report runs to 40+ pages): text pieces with their place.
async function allPdfPages(buffer) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 }).promise;
  const pages = [];
  try {
    for (let number = 1; number <= Math.min(doc.numPages, 300); number += 1) {
      const content = await (await doc.getPage(number)).getTextContent();
      pages.push(content.items.filter((i) => String(i.str || "").trim()).map((i) => ({ text: String(i.str).trim(), x: i.transform[4], y: i.transform[5], w: i.width || 0 })));
    }
  } finally {
    await doc.destroy().catch(() => {});
  }
  return pages;
}

// A Wendor report PDF, read by columns as a person would: the header gives each column's middle
// (two-line headers like "Cash" over "Quantity" joined); each row is the line of its numbers; a
// long name or category wrapped over lines above and below stays with the nearest row.
function pdfReport(pages, { first, columns, numberKeys }) {
  const rows = [];
  let text = "";
  for (const items of pages) {
    text += ` ${items.map((i) => i.text).join(" ")}`;
    const firstHead = items.find((i) => label(i.text) === first);
    if (!firstHead) continue;
    const band = items.filter((i) => Math.abs(i.y - firstHead.y) <= 10);
    const heads = [];
    for (const item of band.sort((a, b) => b.y - a.y || a.x - b.x)) {
      const x0 = item.x;
      const x1 = item.x + item.w;
      const same = heads.find((h) => x0 < h.x1 - 2 && x1 > h.x0 + 2 && Math.abs(h.y - item.y) > 3);
      if (same) { same.label = `${same.label} ${label(item.text)}`; same.x0 = Math.min(same.x0, x0); same.x1 = Math.max(same.x1, x1); same.y = item.y; }
      else heads.push({ label: label(item.text), x0, x1, y: item.y });
    }
    const cols = heads.map((h) => ({ key: Object.keys(columns).find((k) => columns[k].includes(h.label)), mid: (h.x0 + h.x1) / 2 })).filter((c) => c.key);
    const numberCols = cols.filter((c) => numberKeys.includes(c.key)).sort((a, b) => a.mid - b.mid);
    const textCols = cols.filter((c) => !numberKeys.includes(c.key));
    if (!numberCols.length) continue;
    const firstNumberX = numberCols[0].mid - 35;
    const lastCol = numberCols[numberCols.length - 1];
    const isNumber = (i) => /^-?[\d,]+(\.\d+)?$/.test(i.text) && i.x + i.w / 2 >= firstNumberX;
    const body = items.filter((i) => i.y < firstHead.y - 12 && !/^page \d+ of \d+$/i.test(i.text));
    // Rows: one per number in the last column (Total Sales).
    const anchors = body.filter((i) => isNumber(i) && Math.abs(i.x + i.w - (lastCol.mid + 30)) < 45).sort((a, b) => b.y - a.y);
    const here = anchors.map((a) => ({ y: a.y, cells: {}, numbers: [] }));
    for (const item of body) {
      let best = null;
      for (const r of here) if (!best || Math.abs(r.y - item.y) < Math.abs(best.y - item.y)) best = r;
      if (!best) continue;
      if (isNumber(item)) { if (Math.abs(best.y - item.y) <= 3) best.numbers.push(item); continue; }
      const mid = item.x + item.w / 2;
      const col = textCols.reduce((a, c) => (!a || Math.abs(c.mid - mid) < Math.abs(a.mid - mid) ? c : a), null);
      if (!col) continue;
      (best.cells[col.key] = best.cells[col.key] || []).push(item);
    }
    for (const r of here) {
      const out = {};
      for (const [key, list] of Object.entries(r.cells)) out[key] = list.sort((a, b) => b.y - a.y || a.x - b.x).map((i) => i.text).join(" ").replace(/\s+/g, " ").trim();
      const nums = r.numbers.sort((a, b) => a.x - b.x);
      const at = (n) => numberCols.reduce((a, c) => (!a || Math.abs(c.mid - (n.x + n.w / 2)) < Math.abs(a.mid - (n.x + n.w / 2)) ? c : a), null);
      if (nums.length === numberCols.length) numberCols.forEach((c, i) => { out[c.key] = num(nums[i].text); });
      else for (const n of nums) out[at(n).key] = num(n.text);
      rows.push(out);
    }
  }
  return { rows, text };
}

const salesByMachineFromPdf = (pages) => pdfReport(pages, { first: "machine id", columns: SBM_COLUMNS, numberKeys: NUMBER_KEYS });

/* ---------- The "Sales By Product" report ---------- */
const SBP_COLUMNS = {
  code: ["product code"], name: ["product name"], brand: ["brand name", "brand"], category: ["category", "product category"], hsn: ["hsn code"],
  price: ["price", "product price"], cash_qty: ["cash quantity"], cashless_qty: ["cashless quantity"], qty: ["total quantity", "quantity"],
  cash_sales: ["cash sales"], cashless_sales: ["cashless sales"], sales: ["total sales"],
};
const SBP_NUMBERS = ["price", "cash_qty", "cashless_qty", "qty", "cash_sales", "cashless_sales", "sales"];
const isSalesByProduct = (labels) => labels.includes("product name") && labels.includes("total sales") && !labels.includes("machine id");
const productKey = (name) => String(name || "").toLowerCase().replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();

function salesByProductFromSheet(workbook) {
  for (const name of workbook.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: true, defval: "" });
    const headerAt = grid.findIndex((row) => isSalesByProduct(row.map(label)));
    if (headerAt < 0) continue;
    const header = grid[headerAt].map(label);
    const at = Object.fromEntries(Object.entries(SBP_COLUMNS).map(([k, names]) => [k, header.findIndex((h) => names.includes(h))]));
    const rows = [];
    for (const row of grid.slice(headerAt + 1)) {
      const out = {};
      for (const [k, i] of Object.entries(at)) if (i >= 0) out[k] = SBP_NUMBERS.includes(k) ? num(row[i]) : String(row[i] ?? "").trim();
      if (out.name) rows.push(out);
    }
    return { rows, text: grid.slice(0, headerAt).flat().join(" ") };
  }
  return null;
}

async function importSalesByProduct({ rows, text, fileName, by }) {
  const period = periodOf(text, fileName);
  if (!period?.from || !period?.to) throw Object.assign(new Error("No date range found in this Sales By Product report."), { expose: true });
  // The same product twice (a name typed two ways) is one line.
  const products = new Map();
  for (const r of rows) {
    if (!r.name) continue;
    const codeWords = String(r.code || "").split(/\s+/).filter(Boolean);
    r.code = codeWords.filter((w) => /\d/.test(w)).join(" ");
    const stray = codeWords.filter((w) => !/\d/.test(w)).join(" ");
    if (stray) r.name = `${r.name} ${stray}`;
    const key = productKey(r.name);
    const p = products.get(key) || { key, name: r.name.replace(/\s+/g, " ").trim(), code: r.code || "", brand: r.brand || "", category: r.category || "", price: r.price || 0, qty: 0, cash_qty: 0, cashless_qty: 0, sales: 0, cash_sales: 0, cashless_sales: 0 };
    for (const k of ["qty", "cash_qty", "cashless_qty", "sales", "cash_sales", "cashless_sales"]) p[k] += r[k] || 0;
    if (!p.code && r.code) p.code = r.code;
    if (!p.brand && r.brand) p.brand = r.brand;
    products.set(key, p);
  }
  const list = [...products.values()].filter((p) => p.qty || p.sales);
  if (!list.length) throw Object.assign(new Error("No products found in this Sales By Product report."), { expose: true });
  const sales = list.reduce((sum, p) => sum + p.sales, 0);
  const qty = list.reduce((sum, p) => sum + p.qty, 0);
  const client = await db.connect();
  let upload;
  try {
    await client.query("BEGIN");
    upload = (await client.query(
      "INSERT INTO nutanix_uploads (file_name, day_from, day_to, rows, sold, failed, machines, uploaded_by, report, sales) VALUES ($1, $2, $3, $4, $5, 0, 0, $6, 'sales_by_product', $7) RETURNING id, file_name, day_from::text, day_to::text, rows, sold, failed, machines, uploaded_by, uploaded_at, report, sales::float",
      [fileName || null, period.from, period.to, rows.length, qty, by || null, round(sales)]
    )).rows[0];
    // The report covers every product: it replaces product totals for overlapping dates.
    await client.query("DELETE FROM nutanix_product_totals WHERE day_from <= $2 AND day_to >= $1", [period.from, period.to]);
    for (let i = 0; i < list.length; i += 500) {
      const b = list.slice(i, i + 500);
      for (const p of b) {
        await client.query(
          `INSERT INTO nutanix_product_totals (product_key, name, code, brand, category, price, day_from, day_to, qty, cash_qty, cashless_qty, sales, cash_sales, cashless_sales, upload_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [p.key, p.name, p.code || null, p.brand || null, p.category || null, p.price || null, period.from, period.to, p.qty, p.cash_qty, p.cashless_qty, p.sales, p.cash_sales, p.cashless_sales, upload.id]
        );
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { ...upload, report: "sales_by_product", products: list.length, sold: qty };
}

// The same report as Excel / CSV.
function salesByMachineFromSheet(workbook) {
  for (const name of workbook.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: true, defval: "" });
    const headerAt = grid.findIndex((row) => isSalesByMachine(row.map(label)));
    if (headerAt < 0) continue;
    const header = grid[headerAt].map(label);
    const at = Object.fromEntries(Object.entries(SBM_COLUMNS).map(([k, names]) => [k, header.findIndex((h) => names.includes(h))]));
    const rows = [];
    for (const row of grid.slice(headerAt + 1)) {
      const id = String(row[at.id] ?? "").trim();
      if (!/^\d{3,}$/.test(id)) continue;
      const out = { id };
      for (const [k, i] of Object.entries(at)) if (i >= 0 && k !== "id") out[k] = NUMBER_KEYS.includes(k) ? num(row[i]) : String(row[i] ?? "").trim();
      rows.push(out);
    }
    const text = grid.slice(0, headerAt).flat().join(" ");
    return { rows, text };
  }
  return null;
}

async function importSalesByMachine({ rows, text, fileName, by }) {
  const period = periodOf(text, fileName);
  if (!period?.from || !period?.to) throw Object.assign(new Error("No date range found in this Sales By Machine report."), { expose: true });
  // Keep only Nutanix's machines when the report names them.
  const named = rows.some((r) => /nutanix/i.test(r.name || ""));
  const list = rows.filter((r) => r.id && (!named || /nutanix/i.test(r.name || "")));
  if (!list.length) throw Object.assign(new Error("No Nutanix machines found in this Sales By Machine report."), { expose: true });
  const sales = list.reduce((sum, r) => sum + (r.sales || 0), 0);
  const qty = list.reduce((sum, r) => sum + (r.qty || 0), 0);
  const client = await db.connect();
  let upload;
  try {
    await client.query("BEGIN");
    const saved = await client.query(
      "INSERT INTO nutanix_uploads (file_name, day_from, day_to, rows, sold, failed, machines, uploaded_by, report, sales) VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'sales_by_machine', $8) RETURNING id, file_name, day_from::text, day_to::text, rows, sold, failed, machines, uploaded_by, uploaded_at, report, sales::float",
      [fileName || null, period.from, period.to, rows.length, qty, list.length, by || null, round(sales)]
    );
    upload = saved.rows[0];
    for (const r of list) {
      // A machine's totals for overlapping dates are replaced by the newer report.
      await client.query("DELETE FROM nutanix_machine_totals WHERE machine_id = $1 AND day_from <= $3 AND day_to >= $2", [r.id, period.from, period.to]);
      await client.query(
        `INSERT INTO nutanix_machine_totals (machine_id, day_from, day_to, qty, cash_qty, cashless_qty, sales, cash_sales, cashless_sales, upload_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [r.id, period.from, period.to, r.qty || 0, r.cash_qty || 0, r.cashless_qty || (r.qty || 0) - (r.cash_qty || 0), r.sales || 0, r.cash_sales || 0, r.cashless_sales ?? (r.sales || 0) - (r.cash_sales || 0), upload.id]
      );
      await client.query(
        `INSERT INTO nutanix_machines (machine_id, name, location, supervisor, category) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (machine_id) DO UPDATE SET name = COALESCE(NULLIF(EXCLUDED.name, ''), nutanix_machines.name),
           location = COALESCE(NULLIF(EXCLUDED.location, ''), nutanix_machines.location),
           supervisor = COALESCE(NULLIF(EXCLUDED.supervisor, ''), nutanix_machines.supervisor),
           category = COALESCE(NULLIF(EXCLUDED.category, ''), nutanix_machines.category)`,
        [r.id, r.name || r.id, r.location || cityOf(r.name), r.supervisor || null, r.category || null]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { ...upload, report: "sales_by_machine", sold: qty, machines: list.length, only_nutanix: named };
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

/* ---------- Sales By Location (Days): a location per row, its total, then one amount per day ---------- */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function locationDaysFromPdf(pages) {
  const rows = [];
  let days = [];
  let text = "";
  for (const items of pages) {
    text += ` ${items.map((i) => i.text).join(" ")}`;
    // Lines: pieces at the same height, left to right.
    const lines = new Map();
    for (const item of items) { const y = Math.round(item.y); if (!lines.has(y)) lines.set(y, []); lines.get(y).push(item); }
    for (const line of [...lines.entries()].sort((a, b) => b[0] - a[0]).map(([, list]) => list.sort((a, b) => a.x - b.x))) {
      const dates = line.filter((i) => DAY_RE.test(i.text)).map((i) => i.text);
      if (dates.length >= 1 && dates.length >= line.length / 2) { days = dates; continue; }
      const numbers = line.filter((i) => /^-?[\d,]+(\.\d+)?$/.test(i.text));
      const words = line.filter((i) => !/^-?[\d,]+(\.\d+)?$/.test(i.text) && i.text !== "-").map((i) => i.text).join(" ").trim();
      if (days.length && words && numbers.length === days.length + 1 && !/total|page|date range/i.test(words)) {
        rows.push({ location: words, total: num(numbers[0].text), days: Object.fromEntries(days.map((d, i) => [d, num(numbers[i + 1].text)])) });
      }
    }
  }
  return { rows, text };
}
function locationDaysFromSheet(workbook) {
  for (const name of workbook.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: false, defval: "" });
    const headerAt = grid.findIndex((row) => row.some((c) => label(c) === "machine location") && row.filter((c) => DAY_RE.test(String(c).trim())).length >= 1);
    if (headerAt < 0) continue;
    const header = grid[headerAt].map((c) => String(c).trim());
    const locAt = header.findIndex((c) => label(c) === "machine location");
    const subAt = header.findIndex((c) => label(c) === "sub location");
    const totalAt = header.findIndex((c) => /total/i.test(c));
    const dayCols = header.map((c, i) => (DAY_RE.test(c) ? [c, i] : null)).filter(Boolean);
    const rows = [];
    for (const row of grid.slice(headerAt + 1)) {
      const location = [row[locAt], subAt >= 0 && row[subAt] !== "-" ? row[subAt] : ""].map((v) => String(v || "").trim()).filter(Boolean).join(" · ");
      if (!location || /^total$/i.test(location)) continue;
      rows.push({ location, total: totalAt >= 0 ? num(row[totalAt]) : null, days: Object.fromEntries(dayCols.map(([d, i]) => [d, num(row[i])])) });
    }
    return { rows, text: grid.slice(0, headerAt).flat().join(" ") };
  }
  return null;
}
async function importLocationDays({ rows, text, fileName, by }) {
  const days = [...new Set(rows.flatMap((r) => Object.keys(r.days)))].sort();
  if (!rows.length || !days.length) throw Object.assign(new Error("No days found in this Sales By Location report."), { expose: true });
  const sales = rows.reduce((sum, r) => sum + Object.values(r.days).reduce((x, v) => x + v, 0), 0);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows: up } = await client.query(
      "INSERT INTO nutanix_uploads (file_name, day_from, day_to, rows, sold, failed, machines, uploaded_by, report, sales) VALUES ($1, $2, $3, $4, 0, 0, 0, $5, 'sales_by_location', $6) RETURNING id, file_name, day_from::text, day_to::text, rows, sold, failed, machines, uploaded_by, uploaded_at, report, sales::float",
      [fileName || null, days[0], days[days.length - 1], rows.length, by || null, Math.round(sales * 100) / 100]
    );
    await client.query("DELETE FROM nutanix_location_days WHERE day BETWEEN $1 AND $2", [days[0], days[days.length - 1]]);
    for (const r of rows) {
      for (const [day, value] of Object.entries(r.days)) {
        await client.query(
          "INSERT INTO nutanix_location_days (location, day, sales, upload_id) VALUES ($1, $2, $3, $4) ON CONFLICT (location, day) DO UPDATE SET sales = nutanix_location_days.sales + EXCLUDED.sales, upload_id = EXCLUDED.upload_id",
          [r.location, day, value, up[0].id]
        );
      }
    }
    await client.query("COMMIT");
    return { ...up[0], report: "sales_by_location", sold: 0, locations: rows.length };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Text saved as UTF-16 (some exports do this) is turned into ordinary UTF-8 text.
function asUtf8(buffer) {
  const le = buffer[0] === 0xff && buffer[1] === 0xfe;
  const be = buffer[0] === 0xfe && buffer[1] === 0xff;
  const zeros = !le && !be && buffer.length > 40 && buffer.subarray(0, 400).filter((b, i) => i % 2 === 1 && b === 0).length > 150;
  if (le || zeros) return Buffer.from(buffer.subarray(le ? 2 : 0).toString("utf16le"), "utf8");
  if (be) { const swapped = Buffer.from(buffer.subarray(2)); swapped.swap16(); return Buffer.from(swapped.toString("utf16le"), "utf8"); }
  return buffer;
}

// hint: words from the email (subject, text) that can carry the report's dates.
export async function importNutanixReport(args) {
  try { return await importReport(args); } finally { nutanixChanged(); }
}

async function importReport({ base64, fileName, by, gzip, hint = "" }) {
  let buffer = Buffer.from(String(base64 || "").replace(/^data:[^,]+,/, ""), "base64");
  // Big CSVs come compressed from the browser.
  if (gzip || (buffer[0] === 0x1f && buffer[1] === 0x8b)) buffer = zlib.gunzipSync(buffer);
  buffer = asUtf8(buffer);
  // PDF: the Sales By Machine report.
  if (buffer.subarray(0, 5).toString() === "%PDF-") {
    let pages;
    try { pages = await allPdfPages(buffer); } catch { throw Object.assign(new Error("This PDF couldn't be read."), { expose: true }); }
    const labels = new Set(pages.flat().map((i) => label(i.text)));
    if (labels.has("machine location") && pages.flat().some((i) => DAY_RE.test(i.text))) {
      const read = locationDaysFromPdf(pages);
      if (read.rows.length) return importLocationDays({ ...read, fileName, by });
    }
    if (labels.has("machine id")) {
      const read = salesByMachineFromPdf(pages);
      if (read.rows.length) return importSalesByMachine({ ...read, text: `${read.text || ""} ${hint}`, fileName, by });
    } else if (labels.has("product name")) {
      const read = pdfReport(pages, { first: "product name", columns: SBP_COLUMNS, numberKeys: SBP_NUMBERS });
      if (read.rows.length) return importSalesByProduct({ ...read, text: `${read.text || ""} ${hint}`, fileName, by });
    }
    throw Object.assign(new Error("This PDF isn't a report I know yet (Sales By Machine, Sales By Product or Sales By Location (Days))."), { expose: true });
  }
  // A big CSV is the Transactions Log: read it as text (the report readers below need a workbook).
  const head = buffer.subarray(0, 4000).toString("utf8").toLowerCase();
  if (/dispense status|order id/.test(head) && !(buffer[0] === 0x50 && buffer[1] === 0x4b)) return importTransactions({ buffer, fileName, by });
  // A CSV is read as UTF-8 text, so "₹" and other signs stay as written.
  const isText = !(buffer[0] === 0x50 && buffer[1] === 0x4b) && !(buffer[0] === 0xd0 && buffer[1] === 0xcf);
  const workbook = isText
    ? XLSX.read(buffer.toString("utf8").replace(/^\uFEFF/, ""), { type: "string", cellDates: false, raw: true })
    : XLSX.read(buffer, { type: "buffer", cellDates: false });
  const locationSheet = locationDaysFromSheet(workbook);
  if (locationSheet?.rows.length) return importLocationDays({ ...locationSheet, fileName, by });
  const sheet = salesByMachineFromSheet(workbook);
  if (sheet?.rows.length) return importSalesByMachine({ ...sheet, text: `${sheet.text || ""} ${hint}`, fileName, by });
  const productSheet = salesByProductFromSheet(workbook);
  if (productSheet?.rows.length) return importSalesByProduct({ ...productSheet, text: `${productSheet.text || ""} ${hint}`, fileName, by });
  return importTransactions({ buffer, fileName, by });
}

async function importTransactions({ buffer, fileName, by }) {
  // First look: how many rows, and whether the report names Nutanix's machines.
  // A machine counts as Nutanix's when any of its rows names Nutanix, or it's already on the dashboard
  // (some rows come with the machine name left blank, "-").
  let count = 0;
  let named = false;
  const nutanixIds = new Set();
  const nameOf = new Map();
  const realName = (value) => { const text = String(value ?? "").trim(); return /^[-–\s]*$/.test(text) ? "" : text; };
  for (const row of eachRow(buffer)) {
    count += 1;
    const id = String(row.machineId ?? "").trim();
    const name = realName(row.machine);
    if (name && id) nameOf.set(id, name);
    if (/nutanix/i.test(name)) { named = true; nutanixIds.add(id); }
  }
  if (named) {
    const { rows: known } = await db.query("SELECT machine_id FROM nutanix_machines");
    for (const m of known) nutanixIds.add(m.machine_id);
  }
  if (!count) throw new Error("This doesn't look like a transactions report (it needs Date, Machine ID and Product Name columns).");
  // A report of the whole organisation: keep only Nutanix's machines when it names them.
  const groups = new Map();
  const machines = new Map();
  const days = new Set();
  let skipped = 0;
  let sold = 0;
  let failed = 0;
  for (const row of eachRow(buffer)) {
    const machineId = String(row.machineId ?? "").trim();
    const product = String(row.product ?? "").replace(/\s+/g, " ").trim();
    const when = whenOf(row.date, row.time);
    if (!machineId || !product || !when) { skipped += 1; continue; }
    if (named && !nutanixIds.has(machineId)) { skipped += 1; continue; }
    const status = `${row.status ?? ""} ${row.comment ?? ""}`;
    if (row.paid != null && row.paid !== "" && !/success|paid|captured/i.test(String(row.paid))) { skipped += 1; continue; }
    if (/refund|cancel/i.test(status) && !/success/i.test(status)) { skipped += 1; continue; }
    // "Dispense Status": yes / yes(timeout) = given out; no = failed vend.
    const ok = row.dispense != null && row.dispense !== ""
      ? /^yes/i.test(String(row.dispense).trim())
      : !/fail|not\s*started|^\s*started\s*$|error/i.test(status) || /vend_success|success/i.test(String(row.comment ?? ""));
    const order = String(row.order ?? "").trim();
    // Every row is one item: two of the same thing in one order come as two rows.
    const pay = /cash/i.test(String(row.pay ?? "")) && !/cashless|non[\s-]?cash/i.test(String(row.pay ?? "")) ? "cash" : "cashless";
    const method = methodOf(row.pay);
    const qty = Math.max(1, Math.round(Number(row.qty) || 1));
    const amount = Number(String(row.amount ?? "").replace(/[₹,\s]/g, "")) || 0;
    machines.set(machineId, nameOf.get(machineId) || machines.get(machineId) || machineId);
    days.add(when.day);
    const key = `${when.day}|${machineId}|${when.hour}|${product}|${pay}|${method}|${ok}`;
    const group = groups.get(key) || { day: when.day, machine_id: machineId, hour: when.hour, product, pay, method, ok, qty: 0, amount: 0, orders: new Set(), lines: 0 };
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
        `INSERT INTO nutanix_sales (day, hour, machine_id, product, pay, ok, qty, amount, orders, method)
         SELECT * FROM unnest($1::date[], $2::smallint[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::int[], $8::numeric[], $9::int[], $10::text[])`,
        [batch.map((g) => g.day), batch.map((g) => g.hour), batch.map((g) => g.machine_id), batch.map((g) => g.product), batch.map((g) => g.pay),
          batch.map((g) => g.ok), batch.map((g) => g.qty), batch.map((g) => round(g.amount)), batch.map((g) => g.orders.size || g.lines), batch.map((g) => g.method)]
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
    "INSERT INTO nutanix_uploads (file_name, day_from, day_to, rows, sold, failed, machines, uploaded_by, report, sales) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'transactions', $9) RETURNING id, file_name, day_from::text, day_to::text, rows, sold, failed, machines, uploaded_by, uploaded_at, report, sales::float",
    [fileName || null, dayList[0], dayList[dayList.length - 1], count, sold, failed, machines.size, by || null, round(list.filter((g) => g.ok).reduce((sum, g) => sum + g.amount, 0))]
  );
  return { ...saved[0], skipped, only_nutanix: named };
}

/* ---------- The numbers for the page ---------- */
async function overview({ from, to }) {
  const today = istDay();
  const { rows: bounds } = await db.query(
    `SELECT (SELECT MIN(day)::text FROM nutanix_sales) AS first, (SELECT MAX(day)::text FROM nutanix_sales) AS last,
            (SELECT MAX(day_to)::text FROM nutanix_machine_totals) AS totals_last`
  );
  const last = bounds[0].last;
  to = /^\d{4}-\d{2}-\d{2}$/.test(to || "") ? to : last || today;
  from = /^\d{4}-\d{2}-\d{2}$/.test(from || "") ? from : addDays(to, -8);
  if (from > to) [from, to] = [to, from];

  const { rows: machineRows } = await db.query("SELECT machine_id, name, kind, location, supervisor, category, last_day::text FROM nutanix_machines ORDER BY name");
  const machineInfo = new Map(machineRows.map((m) => [m.machine_id, m]));
  const machineKind = (id) => machineInfo.get(id)?.kind || kindOfMachine(machineInfo.get(id)?.name);
  const nameOf = (machineId) => machineInfo.get(machineId)?.name || machineId;

  const { rows: productKindRows } = await db.query("SELECT product_key, kind FROM nutanix_product_kinds");
  const productKindSet = new Map(productKindRows.map((r) => [r.product_key, r.kind]));

  const q = (sql, params = [from, to]) => db.query(sql, params).then((r) => r.rows);
  const { rows: reportDays } = await db.query(
    "SELECT day::text AS date, location, sales::float AS sales FROM nutanix_location_days WHERE day BETWEEN $1 AND $2 ORDER BY day, location", [from, to]
  ).catch(() => ({ rows: [] }));
  const [daily, byMachine, byProduct, byHour, monthly, machineMonth, periodTotals, yearTotals, productTotals, productDays, productMonths, productTotalMonths, dayHours, payMethods] = await Promise.all([
    q(`SELECT day::text AS date, pay, ok, SUM(qty)::int AS qty, SUM(amount)::float AS amount, SUM(orders)::int AS orders
       FROM nutanix_sales WHERE day BETWEEN $1 AND $2 GROUP BY 1, 2, 3`),
    q(`SELECT machine_id, day::text AS date, ok, pay, SUM(qty)::int AS qty, SUM(amount)::float AS amount, SUM(orders)::int AS orders
       FROM nutanix_sales WHERE day BETWEEN $1 AND $2 GROUP BY 1, 2, 3, 4`),
    q(`SELECT machine_id, product, SUM(qty)::int AS qty, SUM(amount)::float AS amount
       FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1, 2`),
    q(`SELECT hour, SUM(amount)::float AS amount, SUM(orders)::int AS orders FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1`),
    // Month by month: the 12 months up to the end of the range.
    q(`SELECT to_char(day, 'YYYY-MM') AS month, pay, SUM(amount)::float AS amount, SUM(qty)::int AS qty, SUM(orders)::int AS orders, COUNT(DISTINCT day)::int AS days
       FROM nutanix_sales WHERE ok AND day > ($1::date - INTERVAL '12 months') AND day <= $1 GROUP BY 1, 2`, [to]),
    q(`SELECT machine_id, to_char(day, 'YYYY-MM') AS month, SUM(amount)::float AS amount, SUM(qty)::int AS qty
       FROM nutanix_sales WHERE ok AND day > ($1::date - INTERVAL '12 months') AND day <= $1 GROUP BY 1, 2`, [to]),
    // Sales By Machine totals for periods inside the dates shown.
    q(`SELECT t.*, t.day_from::text AS day_from, t.day_to::text AS day_to, t.sales::float AS sales, t.cash_sales::float AS cash_sales, t.cashless_sales::float AS cashless_sales,
              EXISTS (SELECT 1 FROM nutanix_sales s WHERE s.machine_id = t.machine_id AND s.day BETWEEN t.day_from AND t.day_to) AS has_days
       FROM nutanix_machine_totals t WHERE t.day_from >= $1 AND t.day_to <= $2`),
    q(`SELECT t.machine_id, to_char(t.day_from, 'YYYY-MM') AS month, t.qty, t.cash_qty, t.cashless_qty, t.sales::float AS sales, t.cash_sales::float AS cash_sales, t.cashless_sales::float AS cashless_sales,
              EXISTS (SELECT 1 FROM nutanix_sales s WHERE s.machine_id = t.machine_id AND s.day BETWEEN t.day_from AND t.day_to) AS has_days
       FROM nutanix_machine_totals t WHERE t.day_to <= $1 AND t.day_from > ($1::date - INTERVAL '12 months')`, [to]),
    // Sales By Product totals for periods inside the dates shown, where there are no day-by-day sales.
    q(`SELECT t.product_key, t.name, t.code, t.brand, t.price::float AS price, t.day_from::text AS day_from, t.day_to::text AS day_to,
              t.qty, t.cash_qty, t.cashless_qty, t.sales::float AS sales, t.cash_sales::float AS cash_sales, t.cashless_sales::float AS cashless_sales
       FROM nutanix_product_totals t WHERE t.day_from >= $1 AND t.day_to <= $2
         AND NOT EXISTS (SELECT 1 FROM nutanix_sales s WHERE s.day BETWEEN t.day_from AND t.day_to)`),
    // Each product day by day and month by month (for the top beverages and snacks).
    q(`SELECT product, day::text AS date, SUM(qty)::int AS qty, SUM(amount)::float AS amount
       FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1, 2`),
    q(`SELECT product, to_char(day, 'YYYY-MM') AS month, SUM(qty)::int AS qty, SUM(amount)::float AS amount
       FROM nutanix_sales WHERE ok AND day > ($1::date - INTERVAL '12 months') AND day <= $1 GROUP BY 1, 2`, [to]),
    q(`SELECT t.product_key, to_char(t.day_from, 'YYYY-MM') AS month, t.qty, t.sales::float AS amount
       FROM nutanix_product_totals t WHERE t.day_to <= $1 AND t.day_from > ($1::date - INTERVAL '12 months')
         AND NOT EXISTS (SELECT 1 FROM nutanix_sales s WHERE s.day BETWEEN t.day_from AND t.day_to)`, [to]),
    // Peak hours: every day's sales hour by hour.
    q(`SELECT day::text AS date, hour, SUM(amount)::float AS amount, SUM(orders)::int AS orders, SUM(qty)::int AS qty
       FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1, 2`),
    // Payment methods, day by day.
    q(`SELECT day::text AS date, method, SUM(amount)::float AS amount, SUM(orders)::int AS orders, SUM(qty)::int AS qty
       FROM nutanix_sales WHERE ok AND day BETWEEN $1 AND $2 GROUP BY 1, 2`),
  ]);

  // Day by day: every day of the range (a day with no sales shows as 0).
  const days = [];
  for (let d = from; d <= to && days.length < 400; d = addDays(d, 1)) days.push(d);
  const dayMap = new Map(days.map((d) => [d, { date: d, cash: 0, cashless: 0, total: 0, units: 0, orders: 0, failed: 0 }]));
  const totals = { sales: 0, cash: 0, cashless: 0, units: 0, orders: 0, failed: 0, order_sales: 0 };
  for (const r of daily) {
    const day = dayMap.get(r.date);
    if (!day) continue;
    if (!r.ok) { day.failed += r.orders; totals.failed += r.orders; continue; }
    day[r.pay] += r.amount; day.total += r.amount; day.units += r.qty; day.orders += r.orders;
    totals[r.pay] += r.amount; totals.sales += r.amount; totals.units += r.qty; totals.orders += r.orders; totals.order_sales += r.amount;
  }

  const months = new Map();
  const monthOf = (key) => { if (!months.has(key)) months.set(key, { month: key, cash: 0, cashless: 0, total: 0, units: 0, orders: 0, days: 0 }); return months.get(key); };
  for (const r of monthly) {
    const m = monthOf(r.month);
    m[r.pay] += r.amount; m.total += r.amount; m.units += r.qty; m.orders += r.orders; m.days = Math.max(m.days, r.days);
  }

  // Machines: sales, units, orders, fails, cash / cashless, and day by day.
  const machines = new Map();
  const machineOf = (id) => {
    if (!machines.has(id)) {
      const info = machineInfo.get(id) || {};
      machines.set(id, { id, name: nameOf(id), kind: machineKind(id), kind_set: Boolean(info.kind), location: info.location || cityOf(info.name || nameOf(id)), supervisor: info.supervisor || "", sales: 0, cash: 0, cashless: 0, units: 0, cash_qty: 0, cashless_qty: 0, orders: 0, failed: 0, days: {}, months: {} });
    }
    return machines.get(id);
  };
  for (const r of byMachine) {
    const m = machineOf(r.machine_id);
    if (!r.ok) { m.failed += r.orders; continue; }
    m.sales += r.amount; m[r.pay] += r.amount; m.units += r.qty; m[`${r.pay}_qty`] += r.qty; m.orders += r.orders;
    m.days[r.date] = round((m.days[r.date] || 0) + r.amount);
  }
  for (const r of machineMonth) machineOf(r.machine_id).months[r.month] = round(r.amount);

  // Products, and beverages vs snacks.
  const products = new Map();
  const kinds = { beverage: { sales: 0, units: 0, products: 0 }, snack: { sales: 0, units: 0, products: 0 }, combo: { sales: 0, units: 0, products: 0 } };
  for (const r of byProduct) {
    const pkey = productKey(r.product);
    // Machines sell a mix: a product is a beverage or snack by its own name.
    const kind = productKindSet.get(pkey) || kindOfProduct(r.product);
    const key = `${kind}|${pkey}`;
    const p = products.get(key) || { key: pkey, name: r.product, kind, kind_set: productKindSet.has(pkey), units: 0, sales: 0, cash: 0, cashless: 0 };
    p.units += r.qty; p.sales += r.amount;
    products.set(key, p);
    kinds[kind].sales += r.amount; kinds[kind].units += r.qty;
  }
  // Sales By Product: every product's totals (beverage or snack by its name, or as set by hand).
  const productPeriods = new Map();
  for (const t of productTotals) {
    const kind = productKindSet.get(t.product_key) || kindOfProduct(t.name);
    const key = `${kind}|${t.product_key}`;
    const p = products.get(key) || { key: t.product_key, name: t.name, kind, kind_set: productKindSet.has(t.product_key), units: 0, sales: 0, cash: 0, cashless: 0 };
    p.units += t.qty; p.sales += t.sales; p.cash += t.cash_sales; p.cashless += t.cashless_sales;
    if (t.code) p.code = t.code;
    if (t.brand) p.brand = t.brand;
    if (t.price) p.price = t.price;
    products.set(key, p);
    kinds[kind].sales += t.sales; kinds[kind].units += t.qty;
    productPeriods.set(`${t.day_from}|${t.day_to}`, { from: t.day_from, to: t.day_to });
  }
  for (const p of products.values()) kinds[p.kind].products += 1;

  // Sales By Machine totals, where that machine has no day-by-day sales for that period.
  const periods = new Map();
  for (const t of periodTotals) {
    if (t.has_days) continue;
    const m = machineOf(t.machine_id);
    m.sales += t.sales; m.cash += t.cash_sales; m.cashless += t.cashless_sales;
    m.units += t.qty; m.cash_qty += t.cash_qty; m.cashless_qty += t.cashless_qty;
    totals.sales += t.sales; totals.cash += t.cash_sales; totals.cashless += t.cashless_sales; totals.units += t.qty;
    // Beverages vs snacks by machine type, unless the products report already split it.
    if (!productTotals.length) { const kind = m.kind || "combo"; kinds[kind].sales += t.sales; kinds[kind].units += t.qty; }
    periods.set(`${t.day_from}|${t.day_to}`, { from: t.day_from, to: t.day_to });
  }
  for (const t of yearTotals) {
    if (t.has_days) continue;
    const mo = monthOf(t.month);
    mo.cash += t.cash_sales; mo.cashless += t.cashless_sales; mo.total += t.sales; mo.units += t.qty; mo.from_totals = true;
    const m = machineOf(t.machine_id);
    m.months[t.month] = round((m.months[t.month] || 0) + t.sales);
  }

  // The top 15 beverages and top 15 snacks: their days and months (₹ and quantity).
  const productTime = new Map();
  const timeOf = (key) => { if (!productTime.has(key)) productTime.set(key, { days: {}, days_qty: {}, months: {}, months_qty: {} }); return productTime.get(key); };
  const add = (map, at, v) => { map[at] = round((map[at] || 0) + v); };
  for (const r of productDays) { const x = timeOf(productKey(r.product)); add(x.days, r.date, r.amount); add(x.days_qty, r.date, r.qty); }
  for (const r of productMonths) { const x = timeOf(productKey(r.product)); add(x.months, r.month, r.amount); add(x.months_qty, r.month, r.qty); }
  for (const r of productTotalMonths) { const x = timeOf(r.product_key); add(x.months, r.month, r.amount); add(x.months_qty, r.month, r.qty); }
  const ranked = [...products.values()].sort((a, b) => b.sales - a.sales || b.units - a.units);
  const top = new Set([...ranked.filter((p) => p.kind === "beverage").slice(0, 15), ...ranked.filter((p) => p.kind === "snack").slice(0, 15)]);
  for (const p of top) Object.assign(p, productTime.get(p.key) || { days: {}, days_qty: {}, months: {}, months_qty: {} });

  const productList = [...products.values()].map((p) => ({ ...p, sales: round(p.sales), cash: round(p.cash), cashless: round(p.cashless) })).sort((a, b) => b.sales - a.sales || b.units - a.units);
  const peak = byHour.sort((a, b) => b.amount - a.amount)[0];
  const active = [...machines.values()].filter((m) => m.orders > 0 || m.sales > 0).length;
  const allMachines = new Set([...machineInfo.keys(), ...machines.keys()]);
  const roundKind = (k) => ({ ...kinds[k], sales: round(kinds[k].sales) });

  return {
    range: { from, to, first: bounds[0].first, last, totals_last: bounds[0].totals_last },
    // Periods counted from the Sales By Machine report (no day-by-day split).
    totals_periods: [...periods.values()].sort((a, b) => a.from.localeCompare(b.from)),
    // Periods whose products come from the Sales By Product report.
    product_periods: [...productPeriods.values()].sort((a, b) => a.from.localeCompare(b.from)),
    kinds_by: productTotals.length ? "product" : periodTotals.length ? "machine" : "product",
    totals: {
      ...Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round(v)])),
      days: days.length,
      avg_product: totals.units ? round(totals.sales / totals.units) : 0,
      avg_order: totals.orders ? round(totals.order_sales / totals.orders) : 0,
      per_day: days.length ? round(totals.sales / days.length) : 0,
      machines: allMachines.size,
      active,
      inactive: allMachines.size - active,
      peak_hour: peak ? peak.hour : null,
    },
    daily: [...dayMap.values()].map((d) => ({ ...d, cash: round(d.cash), cashless: round(d.cashless), total: round(d.total) })),
    monthly: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map((m) => ({ ...m, cash: round(m.cash), cashless: round(m.cashless), total: round(m.total) })),
    machines: [...allMachines].map((id) => machineOf(id)).map((m) => ({ ...m, sales: round(m.sales), cash: round(m.cash), cashless: round(m.cashless) })).sort((a, b) => b.sales - a.sales || a.name.localeCompare(b.name)),
    products: productList,
    // Hour by hour (0–23): the whole range, and each day.
    hours: Array.from({ length: 24 }, (_, hour) => {
      const rows = dayHours.filter((r) => r.hour === hour);
      return { hour, sales: round(rows.reduce((x, r) => x + r.amount, 0)), orders: rows.reduce((x, r) => x + r.orders, 0), units: rows.reduce((x, r) => x + r.qty, 0) };
    }),
    // UPI / Vend Tokens / Pluxee card…: the whole range, and each day.
    payments: Object.values(payMethods.reduce((acc, r) => {
      const m = acc[r.method] || (acc[r.method] = { method: r.method, sales: 0, orders: 0, units: 0 });
      m.sales += r.amount; m.orders += r.orders; m.units += r.qty;
      return acc;
    }, {})).map((m) => ({ ...m, sales: round(m.sales) })).sort((a, b) => b.sales - a.sales),
    payments_daily: payMethods.map((r) => ({ date: r.date, method: r.method, sales: round(r.amount), orders: r.orders, units: r.qty })),
    day_hours: dayHours.map((r) => ({ date: r.date, hour: r.hour, sales: round(r.amount), orders: r.orders, units: r.qty })),
    kinds: { beverage: roundKind("beverage"), snack: roundKind("snack"), combo: roundKind("combo") },
    // The daily summary report against the dashboard's own day totals (only days the report has).
    check: (() => {
      if (!reportDays.length) return null;
      const byDay = new Map();
      for (const r of reportDays) {
        const d = byDay.get(r.date) || { date: r.date, report: 0, locations: {} };
        d.report += r.sales; d.locations[r.location] = round((d.locations[r.location] || 0) + r.sales);
        byDay.set(r.date, d);
      }
      const list = [...byDay.values()].map((d) => ({ ...d, report: round(d.report), ours: round(dayMap.get(d.date)?.total || 0) }))
        .map((d) => ({ ...d, diff: round(d.ours - d.report) }));
      return {
        from: list[0].date, to: list[list.length - 1].date,
        locations: [...new Set(reportDays.map((r) => r.location))],
        report: round(list.reduce((x, d) => x + d.report, 0)), ours: round(list.reduce((x, d) => x + d.ours, 0)),
        days: list,
      };
    })(),
  };
}

// The strip at the top: yesterday / last 7 days / last 30 days, against the same length before.
async function summary() {
  const { rows: lastRow } = await db.query("SELECT MAX(day)::text AS last FROM nutanix_sales");
  const today = istDay();
  const yesterday = addDays(today, -1);
  const end = lastRow[0].last && lastRow[0].last < yesterday ? lastRow[0].last : yesterday;
  const out = {};
  // The three periods at once (not one after another).
  await Promise.all([["daily", 1], ["weekly", 7], ["monthly", 30]].map(async ([key, length]) => {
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
  }));
  return out;
}

/* ---------- Kept in memory ---------- */
// The page's numbers for a date range are worked out once and kept until a report is loaded or a
// machine / product setting changes; then the ranges people looked at last are worked out again
// straight away, so the next visit opens at once.
const pageCache = new Map();
const recentRanges = [];
async function buildPage(from, to) {
  const [data, strip, uploads] = await Promise.all([
    overview({ from, to }),
    summary(),
    db.query("SELECT id, file_name, day_from::text, day_to::text, rows, sold, failed, machines, uploaded_by, uploaded_at, report, sales::float FROM nutanix_uploads ORDER BY uploaded_at DESC LIMIT 5").then((r) => r.rows),
  ]);
  return { ...data, summary: strip, uploads };
}
function cachedPage(from = "", to = "") {
  const key = `${from}|${to}|${istDay()}`;
  let hit = pageCache.get(key);
  if (!hit) {
    hit = buildPage(from, to);
    pageCache.set(key, hit);
    hit.catch(() => { if (pageCache.get(key) === hit) pageCache.delete(key); });
    while (pageCache.size > 40) pageCache.delete(pageCache.keys().next().value);
  }
  const at = recentRanges.findIndex((r) => r.from === from && r.to === to);
  if (at >= 0) recentRanges.splice(at, 1);
  recentRanges.unshift({ from, to });
  recentRanges.length = Math.min(recentRanges.length, 4);
  return hit;
}
let warmTimer = null;
export function nutanixChanged() {
  pageCache.clear();
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => {
    for (const r of recentRanges.slice()) cachedPage(r.from, r.to).catch(() => {});
  }, 1500);
}

export function registerNutanixRoutes(app, { auth }) {
  const guard = (req, res, next) => (hasPage(req.user, "nutanix") ? next() : res.status(403).json({ error: "No access to the Nutanix dashboard" }));
  const ownerOnly = (req, res, next) => (req.user?.isAdmin ? next() : res.status(403).json({ error: "Only the owner can change this" }));
  const handle = (label, fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) { console.log(`${label} ERROR:`, err.message); res.status(err.expose ? 400 : 500).json({ error: err.expose ? err.message : "Server error" }); }
  };

  app.get("/nutanix/overview", auth, guard, handle("NUTANIX", async (req, res) => {
    const clean = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : "");
    const page = await cachedPage(clean(req.query.from), clean(req.query.to));
    // Uploads, the check against the summary report and settings are for the owner only.
    res.json(req.user?.isAdmin ? { ...page, manage: true } : { ...page, check: null, uploads: [], manage: false });
  }));

  app.post("/nutanix/upload", auth, guard, ownerOnly, handle("NUTANIX UPLOAD", async (req, res) => {
    try {
      const result = await importNutanixReport({ base64: req.body?.file?.data, fileName: req.body?.file?.name, gzip: req.body?.file?.gzip, by: req.user?.name || req.user?.username });
      res.locals.activity = { section: "Nutanix", action: `Uploaded Nutanix ${result.report === "sales_by_product" ? "sales by product" : result.report === "sales_by_machine" ? "sales by machine" : "sales"} ${result.day_from} to ${result.day_to} (${result.sold} items sold)` };
      res.json(result);
    } catch (err) {
      if (!/^(This doesn't|No )/.test(err.message)) throw err;
      err.expose = true;
      throw err;
    }
  }));

  // Beverage / snack for a product whose name doesn't say it ("auto" goes back to the name).
  app.patch("/nutanix/products/:key", auth, guard, ownerOnly, handle("NUTANIX PRODUCT", async (req, res) => {
    const key = productKey(req.params.key);
    if (["beverage", "snack"].includes(req.body?.kind)) {
      await db.query("INSERT INTO nutanix_product_kinds (product_key, kind) VALUES ($1, $2) ON CONFLICT (product_key) DO UPDATE SET kind = EXCLUDED.kind", [key, req.body.kind]);
    } else {
      await db.query("DELETE FROM nutanix_product_kinds WHERE product_key = $1", [key]);
    }
    nutanixChanged();
    res.json({ ok: true });
  }));

  // Beverage / snack for a machine whose name doesn't say it.
  app.patch("/nutanix/machines/:id", auth, guard, ownerOnly, handle("NUTANIX MACHINE", async (req, res) => {
    const kind = ["beverage", "snack", "combo"].includes(req.body?.kind) ? req.body.kind : null;
    await db.query("UPDATE nutanix_machines SET kind = $2 WHERE machine_id = $1", [req.params.id, kind]);
    nutanixChanged();
    res.json({ ok: true });
  }));
}
