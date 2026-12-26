/* =========================================================
    GATE REGISTER (the tablet at the gate, in place of the paper registers)
    Three registers, each with a photo:
      - Attendance: staff tap their name (staff list kept in the dashboard), take a selfie,
        and are marked IN or OUT (the opposite of their last mark today).
      - Visitors (visitor / vendor / delivery person): check-in with a photo; a returning phone
        number fills in the name; checked out from the "inside now" list.
      - Returns inward / outward (outward: regular stock or expired) — same form as stock.
      - Assets inward / outward: a machine (serial, vendor device ID, vendor, SIM / Wi-Fi, company),
        a device (name, location, who takes it) or a SIM (number, location, who takes it), with a photo.
      - Stock inward / outward: a register only (distributor / company, delivery person and
        mobile, cases, amount, invoice, photos of goods / invoice). It does not change Live Stock.
    Photos go to Cloudinary (snackit/gate) and are deleted after 90 days
    (GATE_PHOTO_DAYS); the entries themselves are kept.
    No login on the tablet: it opens a private link (/?gate=<key>) copied from the dashboard;
    the key only allows the tablet's own actions (marking, checking in / out, stock entries),
    never the history. "Make a new link" in the dashboard stops the old one.
========================================================= */
import crypto from "crypto";
import XLSX from "xlsx";
import cloudinary from "./cloudinary.js";
import { hasPage } from "./accessControl.js";
import { destroyFiles } from "./imageRetention.js";

let db = null;
const PHOTO_DAYS = Math.max(1, Number(process.env.GATE_PHOTO_DAYS) || 90);
const TZ = "Asia/Kolkata";
const istDay = (date = new Date()) => new Date(new Date(date).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const text = (value, max = 200) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
const fail = (message) => Object.assign(new Error(message), { expose: true });

// The tablet's key (app_settings "gate_tablet_key"), made once.
let tabletKey = null;
async function getTabletKey(fresh = false) {
  if (tabletKey && !fresh) return tabletKey;
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'gate_tablet_key'");
  if (rows[0]?.value) { tabletKey = rows[0].value; return tabletKey; }
  return newTabletKey();
}
async function newTabletKey() {
  tabletKey = crypto.randomBytes(18).toString("base64url");
  await db.query(
    "INSERT INTO app_settings (key, value, updated_at) VALUES ('gate_tablet_key', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
    [tabletKey]
  );
  return tabletKey;
}
// Kiosk mode PIN (to leave kiosk mode on the tablet): kept hashed in app_settings.
const pinHash = (pin, salt) => crypto.createHash("sha256").update(`${salt}:${pin}`).digest("hex");
async function getKioskPin() {
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'gate_kiosk_pin'");
  return rows[0]?.value || "";
}
const wrongPins = { count: 0, until: 0 };

const sameKey = (a, b) => { const x = Buffer.from(String(a || "")); const y = Buffer.from(String(b || "")); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export async function ensureGateRegister(database) {
  db = database;
  await db.query("CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())");
  await db.query(`
    CREATE TABLE IF NOT EXISTS gate_staff (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, role TEXT, phone TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS gate_attendance (
      id SERIAL PRIMARY KEY, staff_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW(), photo TEXT, photo_deleted_at TIMESTAMPTZ, by TEXT
    );
    CREATE INDEX IF NOT EXISTS gate_attendance_at ON gate_attendance (at);
    CREATE TABLE IF NOT EXISTS gate_visitors (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT, company TEXT, purpose TEXT, meet TEXT,
      people INTEGER NOT NULL DEFAULT 1, vehicle TEXT, notes TEXT, photo TEXT, photo_deleted_at TIMESTAMPTZ,
      in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), out_at TIMESTAMPTZ, by TEXT, out_by TEXT
    );
    CREATE INDEX IF NOT EXISTS gate_visitors_in ON gate_visitors (in_at);
    CREATE TABLE IF NOT EXISTS gate_stock (
      id SERIAL PRIMARY KEY, direction TEXT NOT NULL, party TEXT, vehicle TEXT, driver TEXT, doc_no TEXT,
      items JSONB NOT NULL DEFAULT '[]', staff TEXT, notes TEXT, photos JSONB NOT NULL DEFAULT '[]',
      photo_deleted_at TIMESTAMPTZ, at TIMESTAMPTZ NOT NULL DEFAULT NOW(), by TEXT
    );
    CREATE INDEX IF NOT EXISTS gate_stock_at ON gate_stock (at);
    ALTER TABLE gate_attendance ALTER COLUMN staff_id DROP NOT NULL;
    ALTER TABLE gate_attendance ADD COLUMN IF NOT EXISTS role TEXT;
    ALTER TABLE gate_visitors ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE gate_stock ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'stock';
    ALTER TABLE gate_stock ADD COLUMN IF NOT EXISTS sub TEXT;
    CREATE TABLE IF NOT EXISTS gate_machines (
      id SERIAL PRIMARY KEY, direction TEXT NOT NULL, serial TEXT NOT NULL, vendor_device_id TEXT, vendor TEXT,
      connectivity TEXT, sim_number TEXT, company TEXT, person TEXT, person_phone TEXT, staff TEXT, notes TEXT,
      photos JSONB NOT NULL DEFAULT '[]', photo_deleted_at TIMESTAMPTZ, at TIMESTAMPTZ NOT NULL DEFAULT NOW(), by TEXT
    );
    CREATE INDEX IF NOT EXISTS gate_machines_at ON gate_machines (at);
    ALTER TABLE gate_machines ADD COLUMN IF NOT EXISTS asset_type TEXT NOT NULL DEFAULT 'machine';
    ALTER TABLE gate_machines ADD COLUMN IF NOT EXISTS device_name TEXT;
    ALTER TABLE gate_machines ALTER COLUMN serial DROP NOT NULL;
    ALTER TABLE gate_machines ADD COLUMN IF NOT EXISTS brand TEXT;
    ALTER TABLE gate_machines ADD COLUMN IF NOT EXISTS has_device BOOLEAN;
    ALTER TABLE gate_machines ADD COLUMN IF NOT EXISTS vehicle TEXT;
    ALTER TABLE gate_staff ADD COLUMN IF NOT EXISTS employee_id TEXT;
    ALTER TABLE gate_staff ADD COLUMN IF NOT EXISTS team TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS gate_staff_employee ON gate_staff (employee_id) WHERE employee_id IS NOT NULL;
    ALTER TABLE gate_visitors ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'visitor';
    CREATE INDEX IF NOT EXISTS gate_visitors_phone ON gate_visitors (phone);
    ALTER TABLE gate_stock ADD COLUMN IF NOT EXISTS driver_phone TEXT;
    ALTER TABLE gate_stock ADD COLUMN IF NOT EXISTS cases INTEGER;
    ALTER TABLE gate_stock ADD COLUMN IF NOT EXISTS amount NUMERIC(14, 2);
  `);
  await seedOpsTeam();
}

/* Office - Ops (refillers): their own list on the tablet (name + selfie). The first list is put in
   once; after that it is kept on the dashboard's Staff tab (add, edit, hide). */
const OPS_TEAM = [
  "Augustin Anandraj", "Saroj Kumar Sharma", "Rajan Kumar Paswad", "Rishi Kumar Thakur", "Rajesh", "Kaushal patel",
  "Rafi", "Ashok Kumar Choudhary", "Bhushan Kumar", "Akash Kumar", "Jitendar Kumar", "Nitish Kumar", "Karan Kumar Sharma R",
  "Manoj Kumar Sah ESI", "Charan", "MD Chand", "Kailash Kumar Kamat", "Saroj Kumar Mahaseth", "Vinod", "Vishnu", "Vijay",
  "Pramod", "Haresh", "Rahul", "Karan Kumar Sharma",
];
async function seedOpsTeam() {
  const done = await db.query("SELECT 1 FROM app_settings WHERE key = 'gate_ops_seeded'");
  if (done.rows.length) return;
  for (const name of OPS_TEAM) {
    await db.query(
      `INSERT INTO gate_staff (name, role, team) SELECT $1, 'Office - Ops', 'ops'
        WHERE NOT EXISTS (SELECT 1 FROM gate_staff WHERE team = 'ops' AND LOWER(TRIM(name)) = LOWER($1))`,
      [name]
    );
  }
  await db.query("INSERT INTO app_settings (key, value) VALUES ('gate_ops_seeded', $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
  console.log(`🚚 Gate register: Office - Ops list added (${OPS_TEAM.length} names)`);
}

// A photo from the tablet camera (a data: URL) → Cloudinary.
async function savePhoto(dataUrl, kind) {
  const value = String(dataUrl || "");
  if (!/^data:image\/(jpeg|jpg|png|webp);base64,/.test(value)) throw fail("Please take the photo first.");
  if (value.length > 6 * 1024 * 1024) throw fail("The photo is too large. Please take it again.");
  const result = await cloudinary.uploader.upload(value, {
    folder: `snackit/gate/${kind}`, resource_type: "image",
    transformation: [{ width: 1280, height: 1280, crop: "limit", quality: "auto:good" }],
  });
  return result.secure_url;
}

// From / to (India dates) for the lists; default the last 7 days.
function rangeOf(query) {
  const to = isDay(query.to) ? query.to : istDay();
  const fromDefault = istDay(new Date(Date.now() - 6 * 24 * 3600 * 1000));
  const from = isDay(query.from) ? query.from : fromDefault;
  return from <= to ? { from, to } : { from: to, to: from };
}

// Each staff member with today's marks (to show IN / OUT on the tablet).
/* The dashboard's employees (Employees & access) are on the attendance list by themselves:
   new employees are added, name / department / phone follow the dashboard, and someone removed
   from the dashboard is hidden. Hiding an employee here (Staff tab) stays as chosen. People who
   aren't dashboard employees (security, loaders…) can still be added by hand. */
let lastSync = 0;
export async function syncEmployees(force = false) {
  if (!db || (!force && Date.now() - lastSync < 60000)) return;
  lastSync = Date.now();
  const people = (global.internalUsers || []).filter((u) => u && u.id != null && String(u.name || "").trim());
  const { rows } = await db.query("SELECT id, name, employee_id, team FROM gate_staff");
  const byEmployee = new Map(rows.filter((r) => r.employee_id).map((r) => [r.employee_id, r]));
  const byName = new Map(rows.filter((r) => !r.employee_id && r.team !== "ops").map((r) => [r.name.trim().toLowerCase(), r]));
  for (const u of people) {
    const employeeId = String(u.id);
    const name = String(u.name).trim().slice(0, 80);
    const role = String(u.department || u.role || "").trim().slice(0, 80) || null;
    const phone = String(u.phone || "").replace(/\D/g, "").slice(-10) || null;
    const linked = byEmployee.get(employeeId) || byName.get(name.toLowerCase());
    if (linked) {
      await db.query("UPDATE gate_staff SET employee_id = $2, name = $3, role = $4, phone = COALESCE($5, phone) WHERE id = $1", [linked.id, employeeId, name, role, phone]);
    } else {
      await db.query("INSERT INTO gate_staff (name, role, phone, employee_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [name, role, phone, employeeId]);
    }
  }
  const current = people.map((u) => String(u.id));
  await db.query("UPDATE gate_staff SET active = FALSE WHERE employee_id IS NOT NULL AND NOT (employee_id = ANY($1::text[]))", [current]);
}

async function staffWithToday() {
  await syncEmployees().catch((err) => console.error("GATE EMPLOYEE SYNC:", err.message));
  const today = istDay();
  const { rows } = await db.query(
    `SELECT s.id, s.name, s.role, s.phone, s.active, s.team, (s.employee_id IS NOT NULL) AS employee,
            (SELECT json_build_object('kind', a.kind, 'at', a.at) FROM gate_attendance a
              WHERE a.staff_id = s.id AND (a.at AT TIME ZONE $1)::date = $2::date ORDER BY a.at DESC LIMIT 1) AS last,
            (SELECT MIN(a.at) FROM gate_attendance a WHERE a.staff_id = s.id AND a.kind = 'in' AND (a.at AT TIME ZONE $1)::date = $2::date) AS first_in
       FROM gate_staff s ORDER BY s.active DESC, LOWER(s.name)`,
    [TZ, today]
  );
  return rows;
}

// Photos older than 90 days: deleted from Cloudinary, the entries stay.
export async function cleanGatePhotos() {
  if (!db) return;
  try {
    const old = `NOW() - INTERVAL '${PHOTO_DAYS} days'`;
    const [att, vis, stock, machines] = await Promise.all([
      db.query(`SELECT id, photo FROM gate_attendance WHERE photo IS NOT NULL AND photo_deleted_at IS NULL AND at < ${old} LIMIT 300`),
      db.query(`SELECT id, photo FROM gate_visitors WHERE photo IS NOT NULL AND photo_deleted_at IS NULL AND in_at < ${old} LIMIT 300`),
      db.query(`SELECT id, photos FROM gate_stock WHERE jsonb_array_length(photos) > 0 AND photo_deleted_at IS NULL AND at < ${old} LIMIT 300`),
      db.query(`SELECT id, photos FROM gate_machines WHERE jsonb_array_length(photos) > 0 AND photo_deleted_at IS NULL AND at < ${old} LIMIT 300`),
    ]);
    const urls = [...att.rows.map((r) => r.photo), ...vis.rows.map((r) => r.photo), ...stock.rows.flatMap((r) => r.photos || []), ...machines.rows.flatMap((r) => r.photos || [])];
    if (!urls.length) return;
    await destroyFiles(urls);
    await db.query("UPDATE gate_attendance SET photo = NULL, photo_deleted_at = NOW() WHERE id = ANY($1)", [att.rows.map((r) => r.id)]);
    await db.query("UPDATE gate_visitors SET photo = NULL, photo_deleted_at = NOW() WHERE id = ANY($1)", [vis.rows.map((r) => r.id)]);
    await db.query("UPDATE gate_stock SET photos = '[]', photo_deleted_at = NOW() WHERE id = ANY($1)", [stock.rows.map((r) => r.id)]);
    await db.query("UPDATE gate_machines SET photos = '[]', photo_deleted_at = NOW() WHERE id = ANY($1)", [machines.rows.map((r) => r.id)]);
    console.log(`🧹 Gate register: ${urls.length} photo(s) older than ${PHOTO_DAYS} days deleted`);
  } catch (err) {
    console.log("GATE PHOTO CLEAN-UP ERROR:", err.message);
  }
}

/* ----- The whole register as one Excel file (a sheet per category + a summary) ----- */
const istDate = (at) => (at ? istDay(at) : "");
const istTime = (at) => (at ? new Date(at).toLocaleTimeString("en-IN", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }) : "");
const KIND = { visitor: "Visitor", vendor: "Vendor", samples: "Samples", delivery: "Delivery person" };
const ASSET = { machine: "Machine", device: "Device", sim: "SIM", part: "Machine part", other: "Other" };
const ROLE = { helper: "Helper", security: "Security", ops: "Office - Ops" };
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function sheetOf(rows) {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const widths = (rows[0] || []).map((_, c) => Math.min(48, Math.max(8, ...rows.slice(0, 500).map((r) => String(r[c] ?? "").length + 2))));
  ws["!cols"] = widths.map((wch) => ({ wch }));
  if (rows.length > 1) ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: rows[0].length - 1 } }) };
  return ws;
}

export async function gateWorkbook(from, to) {
  const span = [TZ, from, to];
  const [att, vis, stock, assets, staff] = await Promise.all([
    db.query(`SELECT a.*, s.role AS dept FROM gate_attendance a LEFT JOIN gate_staff s ON s.id = a.staff_id
               WHERE (a.at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date ORDER BY a.at`, span),
    db.query("SELECT * FROM gate_visitors WHERE (in_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date ORDER BY in_at", span),
    db.query("SELECT * FROM gate_stock WHERE (at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date ORDER BY at", span),
    db.query("SELECT * FROM gate_machines WHERE (at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date ORDER BY at", span),
    db.query("SELECT * FROM gate_staff ORDER BY active DESC, LOWER(name)"),
  ]);
  const wb = XLSX.utils.book_new();

  // Attendance, day by day: employees with hours; helpers and security counted per day.
  const days = new Map();
  for (const m of att.rows) {
    const day = istDate(m.at);
    const who = m.staff_id ? `s${m.staff_id}` : `r${m.role}`;
    const key = `${day}|${who}`;
    if (!days.has(key)) days.set(key, { day, named: Boolean(m.staff_id), name: m.staff_id ? m.name : ROLE[m.role] || m.role, type: m.staff_id ? (m.role === "ops" ? ROLE.ops : "Employee") : ROLE[m.role] || "", dept: m.dept || "", marks: [] });
    days.get(key).marks.push(m);
  }
  const dayRows = [...days.values()].map((d) => {
    const ins = d.marks.filter((m) => m.kind === "in");
    const outs = d.marks.filter((m) => m.kind === "out");
    let ms = 0; let open = null;
    if (d.named) for (const m of d.marks) { if (m.kind === "in") open = open || new Date(m.at).getTime(); else if (open) { ms += new Date(m.at).getTime() - open; open = null; } }
    return [d.day, d.name, d.type, d.dept, istTime(ins[0]?.at), outs.length ? istTime(outs[outs.length - 1].at) : (d.named ? "No OUT" : ""),
      d.named ? round2(ms / 3600000) : "", ins.length, outs.length];
  }).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

  const empHours = dayRows.filter((r) => r[2] === "Employee").reduce((t, r) => t + (Number(r[6]) || 0), 0);
  const empDays = dayRows.filter((r) => r[2] === "Employee").length;
  const goods = (category, direction, sub) => stock.rows.filter((r) => (r.category || "stock") === category && r.direction === direction && (!sub || r.sub === sub));
  const sumOf = (list) => [list.length, list.reduce((t, r) => t + (r.cases || 0), 0), round2(list.reduce((t, r) => t + Number(r.amount || 0), 0))];

  const summary = [
    ["Snackit · Gate Register"], [`From ${from} to ${to}`], [`Made on ${istDate(new Date())} at ${istTime(new Date())} (India time)`], [],
    ["Category", "What", "Entries", "Cases", "Amount (₹)"],
    ["Attendance", "Employee days present", empDays, "", ""],
    ["Attendance", "Employee hours (total)", round2(empHours), "", ""],
    ["Attendance", "Helpers IN", att.rows.filter((m) => m.role === "helper" && m.kind === "in").length, "", ""],
    ["Attendance", "Security IN", att.rows.filter((m) => m.role === "security" && m.kind === "in").length, "", ""],
    ["Attendance", "Office - Ops days present", dayRows.filter((r) => r[2] === ROLE.ops).length, "", ""],
    ["Attendance", "Office - Ops hours (total)", round2(dayRows.filter((r) => r[2] === ROLE.ops).reduce((t, r) => t + (Number(r[6]) || 0), 0)), "", ""],
    ...Object.entries(KIND).map(([k, l]) => ["Visitors", l, vis.rows.filter((v) => (v.kind || "visitor") === k).length, "", ""]),
    ["Visitors", "All visitors", vis.rows.length, "", ""],
    ["Stock", "Inward", ...sumOf(goods("stock", "in"))],
    ["Stock", "Outward", ...sumOf(goods("stock", "out"))],
    ["Returns", "Inward", ...sumOf(goods("return", "in"))],
    ["Returns", "Outward · Regular stock", ...sumOf(goods("return", "out", "regular"))],
    ["Returns", "Outward · Expired", ...sumOf(goods("return", "out", "expired"))],
    ...Object.entries(ASSET).flatMap(([k, l]) => ["in", "out"].map((dir) => ["Assets", `${l} · ${dir === "in" ? "Inward" : "Outward"}`, assets.rows.filter((a) => (a.asset_type || "machine") === k && a.direction === dir).length, "", ""])),
  ];
  const ws = XLSX.utils.aoa_to_sheet(summary);
  ws["!cols"] = [{ wch: 14 }, { wch: 30 }, { wch: 10 }, { wch: 10 }, { wch: 14 }];
  XLSX.utils.book_append_sheet(wb, ws, "Summary");

  XLSX.utils.book_append_sheet(wb, sheetOf([["Date", "Name", "Type", "Department", "First IN", "Last OUT", "Hours", "IN marks", "OUT marks"], ...dayRows]), "Attendance by day");
  XLSX.utils.book_append_sheet(wb, sheetOf([["Date", "Time", "Name", "Type", "Department", "IN / OUT", "Selfie"],
    ...att.rows.map((m) => [istDate(m.at), istTime(m.at), m.staff_id ? m.name : ROLE[m.role] || m.name, m.staff_id ? (m.role === "ops" ? ROLE.ops : "Employee") : ROLE[m.role] || "", m.dept || "", m.kind.toUpperCase(), m.photo || ""])]), "Attendance marks");
  XLSX.utils.book_append_sheet(wb, sheetOf([["Date", "In", "Out", "Minutes inside", "Type", "Name", "Mobile", "Email", "Company", "Purpose", "Host", "People", "Vehicle", "Photo"],
    ...vis.rows.map((v) => [istDate(v.in_at), istTime(v.in_at), v.out_at ? istTime(v.out_at) : istDay(v.in_at) === istDay() ? "Inside" : "No OUT", v.out_at ? Math.round((new Date(v.out_at) - new Date(v.in_at)) / 60000) : "",
      KIND[v.kind || "visitor"], v.name, v.phone || "", v.email || "", v.company || "", v.purpose || "", v.meet || "", v.people || 1, v.vehicle || "", v.photo || ""])]), "Visitors");
  const goodsRows = (category) => [["Date", "Time", "In / Out", ...(category === "return" ? ["Regular / Expired"] : []), "Distributor / company", "Cases", "Amount (₹)", "Delivery person", "Mobile", "Invoice / DC", "Vehicle", "Handled by", "Notes", "Photos"],
    ...stock.rows.filter((r) => (r.category || "stock") === category).map((r) => [istDate(r.at), istTime(r.at), r.direction === "in" ? "Inward" : "Outward",
      ...(category === "return" ? [r.sub === "expired" ? "Expired" : r.sub === "regular" ? "Regular stock" : ""] : []), r.party || "", r.cases ?? "", r.amount != null ? Number(r.amount) : "",
      r.driver || "", r.driver_phone || "", r.doc_no || "", r.vehicle || "", r.staff || "", r.notes || "", (r.photos || []).join(" ")])];
  XLSX.utils.book_append_sheet(wb, sheetOf(goodsRows("stock")), "Stock");
  XLSX.utils.book_append_sheet(wb, sheetOf(goodsRows("return")), "Returns");
  XLSX.utils.book_append_sheet(wb, sheetOf([["Date", "Time", "In / Out", "Asset", "Brand", "Device fitted", "Device / name", "Serial", "Vendor device ID", "Connection", "SIM number", "Company / location", "Vehicle", "Brought / taken by", "Mobile", "Handled by", "Notes", "Photos"],
    ...assets.rows.map((a) => [istDate(a.at), istTime(a.at), a.direction === "in" ? "Inward" : "Outward", ASSET[a.asset_type || "machine"], a.brand || "",
      a.has_device == null ? "" : a.has_device ? "Yes" : "No", a.device_name || a.vendor || "", a.serial || "", a.vendor_device_id || "",
      a.connectivity === "sim" ? "SIM" : a.connectivity === "wifi" ? "Wi-Fi" : "", a.sim_number || "", a.company || "", a.vehicle || "", a.person || "", a.person_phone || "", a.staff || "", a.notes || "", (a.photos || []).join(" ")])]), "Assets");

  // Distributors / companies: stock and returns per party.
  const parties = new Map();
  for (const r of stock.rows) {
    const p = parties.get(r.party) || { party: r.party, v: Array(12).fill(0) };
    const base = ((r.category || "stock") === "return" ? 6 : 0) + (r.direction === "out" ? 3 : 0);
    p.v[base] += 1; p.v[base + 1] += r.cases || 0; p.v[base + 2] += Number(r.amount || 0);
    parties.set(r.party, p);
  }
  XLSX.utils.book_append_sheet(wb, sheetOf([["Distributor / company", "Stock in · entries", "Stock in · cases", "Stock in · ₹", "Stock out · entries", "Stock out · cases", "Stock out · ₹",
    "Returns in · entries", "Returns in · cases", "Returns in · ₹", "Returns out · entries", "Returns out · cases", "Returns out · ₹"],
    ...[...parties.values()].sort((a, b) => (b.v[2] + b.v[5]) - (a.v[2] + a.v[5])).map((p) => [p.party, ...p.v.map(round2)])]), "Distributors");
  XLSX.utils.book_append_sheet(wb, sheetOf([["Name", "Department", "Phone", "From", "On the tablet"],
    ...staff.rows.map((x) => [x.name, x.role || "", x.phone || "", x.employee_id ? "Employees & access" : "Added in Gate Register", x.active ? "Yes" : "Hidden"])]), "Staff");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

export function registerGateRoutes(app, { auth }) {
  const guard = (req, res, next) => (hasPage(req.user, "gate") ? next() : res.status(403).json({ error: "No access to the Gate register" }));
  const who = (req) => req.user?.name || req.user?.username || null;
  // The tablet (its key, no login), or a logged-in person with the Gate register.
  const tablet = async (req, res, next) => {
    const key = req.headers["x-gate-key"];
    if (!key) return auth(req, res, () => guard(req, res, next));
    try {
      if (sameKey(key, await getTabletKey())) { req.user = { name: "Gate tablet", tablet: true }; return next(); }
      return res.status(401).json({ error: "This tablet link has been changed. Open the new link from the dashboard (Gate Register)." });
    } catch (err) {
      return res.status(500).json({ error: "Server error" });
    }
  };
  const handle = (label, fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      console.log(`${label} ERROR:`, err.message);
      res.status(err.expose ? 400 : 500).json({ error: err.expose ? err.message : "Server error" });
    }
  };

  // The tablet's home: who is in, visitors inside, stock entries today.
  app.get("/gate/today", tablet, handle("GATE TODAY", async (req, res) => {
    const today = istDay();
    const [staff, visitors, stock, parties, machines, vendors] = await Promise.all([
      staffWithToday(),
      db.query("SELECT id, kind, name, phone, email, company, purpose, meet, people, vehicle, photo, in_at FROM gate_visitors WHERE out_at IS NULL AND (in_at AT TIME ZONE $1)::date = $2::date ORDER BY in_at DESC LIMIT 200", [TZ, today]), // inside = came in today; resets at midnight
      db.query("SELECT category, direction, COUNT(*)::int AS n FROM gate_stock WHERE (at AT TIME ZONE $1)::date = $2::date GROUP BY 1, 2", [TZ, today]),
      // Distributors / companies used before, to pick from instead of typing.
      db.query("SELECT party, MAX(at) AS last FROM gate_stock WHERE party IS NOT NULL AND at > NOW() - INTERVAL '180 days' GROUP BY party ORDER BY last DESC LIMIT 80"),
      db.query("SELECT direction, COUNT(*)::int AS n FROM gate_machines WHERE (at AT TIME ZONE $1)::date = $2::date GROUP BY 1", [TZ, today]),
      db.query("SELECT vendor, MAX(at) AS last FROM gate_machines WHERE vendor IS NOT NULL GROUP BY vendor ORDER BY last DESC LIMIT 40"),
    ]);
    const count = (category, direction) => stock.rows.find((r) => r.category === category && r.direction === direction)?.n || 0;
    // The tablet doesn't need phone numbers.
    const active = staff.filter((s) => s.active).map(({ phone, ...s }) => (req.user?.tablet ? s : { ...s, phone }));
    res.json({
      today,
      staff: active,
      present: active.filter((s) => s.last?.kind === "in").length,
      came: active.filter((s) => s.first_in).length,
      visitors_inside: req.user?.tablet ? visitors.rows.map(({ phone, email, ...v }) => v) : visitors.rows,
      stock_in: count("stock", "in"),
      stock_out: count("stock", "out"),
      return_in: count("return", "in"),
      return_out: count("return", "out"),
      machine_in: machines.rows.find((r) => r.direction === "in")?.n || 0,
      machine_out: machines.rows.find((r) => r.direction === "out")?.n || 0,
      vendors: vendors.rows.map((r) => r.vendor),
      kiosk_pin: Boolean(await getKioskPin()),
      parties: parties.rows.map((r) => r.party),
    });
  }));

  /* ----- The tablet's private link (dashboard only) ----- */
  app.get("/gate/tablet-key", auth, guard, handle("GATE KEY", async (req, res) => res.json({ key: await getTabletKey() })));
  app.post("/gate/tablet-key", auth, guard, handle("GATE KEY NEW", async (req, res) => {
    const key = await newTabletKey();
    res.locals.activity = { section: "Gate register", action: "Made a new tablet link (the old one stopped working)" };
    res.json({ key });
  }));

  app.get("/gate/export", auth, guard, handle("GATE EXPORT", async (req, res) => {
    const { from, to } = rangeOf(req.query);
    const file = await gateWorkbook(from, to);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="Snackit_Gate_Register_${from}_to_${to}.xlsx"`);
    res.locals.activity = { section: "Gate register", action: `Downloaded the gate register Excel (${from} to ${to})` };
    res.send(file);
  }));

  /* ----- Kiosk mode: a PIN made on the tablet; only that PIN (or the dashboard) ends it ----- */
  app.post("/gate/kiosk/pin", tablet, handle("GATE KIOSK PIN", async (req, res) => {
    const pin = String(req.body?.pin || "");
    if (!/^\d{4,6}$/.test(pin)) throw fail("The PIN must be 4 to 6 digits.");
    if (await getKioskPin()) throw fail("A kiosk PIN is already set. Remove it from the dashboard to make a new one.");
    const salt = crypto.randomBytes(8).toString("hex");
    await db.query(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('gate_kiosk_pin', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
      [`${salt}:${pinHash(pin, salt)}`]
    );
    res.json({ ok: true });
  }));
  app.post("/gate/kiosk/check", tablet, handle("GATE KIOSK CHECK", async (req, res) => {
    if (Date.now() < wrongPins.until) throw fail(`Too many wrong tries. Try again in ${Math.ceil((wrongPins.until - Date.now()) / 1000)} seconds.`);
    const saved = await getKioskPin();
    if (!saved) return res.json({ ok: true });
    const [salt, hash] = saved.split(":");
    const ok = sameKey(pinHash(String(req.body?.pin || ""), salt), hash);
    if (ok) wrongPins.count = 0;
    else if (++wrongPins.count >= 5) { wrongPins.count = 0; wrongPins.until = Date.now() + 60000; }
    res.json({ ok });
  }));
  app.get("/gate/kiosk", auth, guard, handle("GATE KIOSK", async (req, res) => res.json({ pin: Boolean(await getKioskPin()) })));
  app.delete("/gate/kiosk/pin", auth, guard, handle("GATE KIOSK UNLOCK", async (req, res) => {
    await db.query("DELETE FROM app_settings WHERE key = 'gate_kiosk_pin'");
    res.locals.activity = { section: "Gate register", action: "Removed the kiosk PIN (the tablet leaves kiosk mode)" };
    res.json({ ok: true });
  }));

  /* ----- Staff list (kept in the dashboard) ----- */
  app.get("/gate/staff", auth, guard, handle("GATE STAFF", async (req, res) => res.json(await staffWithToday())));
  app.post("/gate/staff", auth, guard, handle("GATE STAFF ADD", async (req, res) => {
    const name = text(req.body?.name, 80);
    if (!name) throw fail("Name is needed.");
    const team = req.body?.team === "ops" ? "ops" : null;
    const { rows } = await db.query("INSERT INTO gate_staff (name, role, phone, team) VALUES ($1, $2, $3, $4) RETURNING *",
      [name, text(req.body?.role, 80) || (team ? ROLE.ops : null), text(req.body?.phone, 20) || null, team]);
    res.locals.activity = { section: "Gate register", action: `Added ${team ? "Office - Ops" : "staff"} ${name}` };
    res.json(rows[0]);
  }));
  app.patch("/gate/staff/:id", auth, guard, handle("GATE STAFF EDIT", async (req, res) => {
    const { rows } = await db.query(
      `UPDATE gate_staff SET name = COALESCE(NULLIF($2, ''), name), role = COALESCE($3, role), phone = COALESCE($4, phone), active = COALESCE($5, active)
       WHERE id = $1 RETURNING *`,
      [req.params.id, text(req.body?.name, 80), req.body?.role == null ? null : text(req.body.role, 80), req.body?.phone == null ? null : text(req.body.phone, 20), typeof req.body?.active === "boolean" ? req.body.active : null]
    );
    if (!rows.length) throw fail("Staff not found.");
    res.json(rows[0]);
  }));

  /* ----- Attendance ----- */
  app.post("/gate/attendance", tablet, handle("GATE ATTENDANCE", async (req, res) => {
    // Helpers and security: no name, they tap IN or OUT and the selfie shows who it was.
    const role = ["helper", "security"].includes(req.body?.role) && !req.body?.staff_id ? req.body.role : null;
    if (role) {
      const name = text(req.body?.name, 80) || ROLE[role];
      const kind = ["in", "out"].includes(req.body?.kind) ? req.body.kind : "";
      if (!kind) throw fail("Tap IN or OUT.");
      const photo = await savePhoto(req.body?.photo, "attendance");
      const { rows } = await db.query(
        "INSERT INTO gate_attendance (staff_id, name, kind, photo, by, role) VALUES (NULL, $1, $2, $3, $4, $5) RETURNING *",
        [name, kind, photo, who(req), role]
      );
      return res.json(rows[0]);
    }
    const { rows: staffRows } = await db.query("SELECT id, name, team FROM gate_staff WHERE id = $1 AND active", [req.body?.staff_id]);
    if (!staffRows.length) throw fail("Pick your name from the list.");
    const staff = staffRows[0];
    // IN, or OUT when the last mark today was IN.
    const { rows: lastRows } = await db.query(
      "SELECT kind, at FROM gate_attendance WHERE staff_id = $1 AND (at AT TIME ZONE $2)::date = $3::date ORDER BY at DESC LIMIT 1",
      [staff.id, TZ, istDay()]
    );
    // Once checked OUT, that's the end of their day: no IN again until midnight (India time).
    if (lastRows[0]?.kind === "out") {
      const at = new Date(lastRows[0].at).toLocaleTimeString("en-IN", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
      throw fail(`${staff.name.split(" ")[0]}, you already checked OUT today at ${at}. You can check IN again tomorrow.`);
    }
    const kind = lastRows[0]?.kind === "in" ? "out" : "in";
    // The same mark twice within 2 minutes (a double tap) counts once.
    if (lastRows[0] && lastRows[0].kind === kind && Date.now() - new Date(lastRows[0].at).getTime() < 2 * 60 * 1000) throw fail(`Already marked ${kind.toUpperCase()} just now.`);
    // Employees: no selfie (a photo is kept only if one is sent). Office - Ops: selfie needed.
    const ops = staff.team === "ops";
    const photo = ops || req.body?.photo ? await savePhoto(req.body?.photo, "attendance") : null;
    const { rows } = await db.query(
      "INSERT INTO gate_attendance (staff_id, name, kind, photo, by, role) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
      [staff.id, staff.name, kind, photo, who(req), ops ? "ops" : null]
    );
    res.json(rows[0]);
  }));
  app.get("/gate/attendance", auth, guard, handle("GATE ATTENDANCE LIST", async (req, res) => {
    const { from, to } = rangeOf(req.query);
    const { rows } = await db.query(
      `SELECT id, staff_id, role, name, kind, at, (at AT TIME ZONE $1)::date::text AS day, photo FROM gate_attendance
       WHERE (at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date ORDER BY at`,
      [TZ, from, to]
    );
    res.json({ from, to, marks: rows, staff: await staffWithToday() });
  }));

  /* ----- Visitors ----- */
  // A returning visitor: the last visit with this phone number fills in name, company and type.
  app.get("/gate/visitors/known", tablet, handle("GATE VISITOR KNOWN", async (req, res) => {
    const phone = String(req.query.phone || "").replace(/\D/g, "").slice(-10);
    if (phone.length !== 10) return res.json(null);
    const { rows } = await db.query("SELECT kind, name, company, meet, vehicle FROM gate_visitors WHERE phone = $1 ORDER BY in_at DESC LIMIT 1", [phone]);
    res.json(rows[0] || null);
  }));
  app.post("/gate/visitors", tablet, handle("GATE VISITOR", async (req, res) => {
    const b = req.body || {};
    const kind = ["visitor", "vendor", "delivery", "samples"].includes(b.kind) ? b.kind : "visitor";
    const name = text(b.name, 80);
    const phone = String(b.phone || "").replace(/\D/g, "").slice(-10);
    const email = text(b.email, 120).toLowerCase();
    if (!name) throw fail("Visitor's name is needed.");
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail("The email address doesn't look right.");
    if (kind === "samples") {
      if (phone.length !== 10 && !email) throw fail("Enter a 10-digit mobile number or an email address.");
      if (phone && phone.length !== 10) throw fail("Enter a 10-digit mobile number.");
      if (!text(b.company, 120)) throw fail("Which company are the samples from?");
    } else if (phone.length !== 10) throw fail("Enter the visitor's 10-digit phone number.");
    // A photo for everyone; delivery people only for a courier / parcel (Blinkit, food… need none).
    const courier = /courier/i.test(String(b.purpose || ""));
    const photo = kind === "delivery" && !courier && !b.photo ? null : await savePhoto(b.photo, "visitors");
    const { rows } = await db.query(
      `INSERT INTO gate_visitors (name, phone, company, purpose, meet, people, vehicle, notes, photo, by, kind, email)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [name, phone || null, text(b.company, 120) || null, text(b.purpose, 80) || null, text(b.meet, 80) || null,
        Math.min(50, Math.max(1, Math.round(Number(b.people) || 1))), text(b.vehicle, 20).toUpperCase() || null, text(b.notes, 300) || null, photo, who(req), kind, email || null]
    );
    res.json(rows[0]);
  }));
  app.post("/gate/visitors/:id/out", tablet, handle("GATE VISITOR OUT", async (req, res) => {
    const { rows } = await db.query("UPDATE gate_visitors SET out_at = NOW(), out_by = $2 WHERE id = $1 AND out_at IS NULL RETURNING *", [req.params.id, who(req)]);
    if (!rows.length) throw fail("This visitor is already checked out.");
    res.json(rows[0]);
  }));
  app.get("/gate/visitors", auth, guard, handle("GATE VISITORS", async (req, res) => {
    const { from, to } = rangeOf(req.query);
    const { rows } = await db.query(
      `SELECT * FROM gate_visitors WHERE (in_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date ORDER BY in_at DESC LIMIT 2000`,
      [TZ, from, to]
    );
    res.json({ from, to, visitors: rows });
  }));

  /* ----- Stock inward / outward (register only) ----- */
  app.post("/gate/stock", tablet, handle("GATE STOCK", async (req, res) => {
    const b = req.body || {};
    const direction = b.direction === "out" ? "out" : "in";
    const category = b.category === "return" ? "return" : "stock";
    const sub = category === "return" && direction === "out" ? (["regular", "expired"].includes(b.sub) ? b.sub : "") : null;
    if (sub === "") throw fail("Choose Regular stock or Expired.");
    const party = text(b.party, 120);
    const items = (Array.isArray(b.items) ? b.items : [])
      .map((i) => ({ item: text(i?.item, 120), qty: Math.max(0, Number(i?.qty) || 0), unit: text(i?.unit, 20) || "pcs" }))
      .filter((i) => i.item && i.qty > 0)
      .slice(0, 60);
    const driver = text(b.driver, 80);
    const driverPhone = String(b.driver_phone || "").replace(/\D/g, "").slice(-10);
    const cases = Math.round(Number(b.cases) || 0);
    const amount = b.amount === "" || b.amount == null || !(Number(String(b.amount).replace(/[^\d.]/g, "")) > 0) ? null : Math.round(Number(String(b.amount).replace(/[^\d.]/g, "")) * 100) / 100;
    if (!party) throw fail(direction === "in" ? "Which distributor / company is it from?" : "Which distributor / company is it going to?");
    if (!driver) throw fail("Enter the delivery person's name.");
    if (driverPhone && driverPhone.length !== 10) throw fail("The delivery person's mobile must be 10 digits (or leave it empty).");
    if (!(cases > 0) && !items.length) throw fail("How many cases?");
    if (cases > 0 && !(amount > 0) && category !== "return") throw fail("Enter the amount value (₹) from the invoice.");
    // Returns (in and out): photos, the DC / invoice number and the amount are optional.
    const shots = (Array.isArray(b.photos) ? b.photos : []).filter(Boolean).slice(0, 3);
    if (!shots.length && category !== "return") throw fail(direction === "in" ? "Please take a photo of the invoice / DC." : "Please take a photo of the goods.");
    const photos = [];
    for (const shot of shots) photos.push(await savePhoto(shot, `${category}-${direction}`));
    const { rows } = await db.query(
      `INSERT INTO gate_stock (direction, party, vehicle, driver, doc_no, items, staff, notes, photos, by, driver_phone, cases, amount, category, sub)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
      [direction, party, text(b.vehicle, 20).toUpperCase() || null, driver, text(b.doc_no, 60) || null,
        JSON.stringify(items), text(b.staff, 80) || null, text(b.notes, 300) || null, JSON.stringify(photos), who(req),
        driverPhone, cases > 0 ? cases : null, amount, category, sub]
    );
    res.json(rows[0]);
  }));
  app.get("/gate/stock", auth, guard, handle("GATE STOCK LIST", async (req, res) => {
    const { from, to } = rangeOf(req.query);
    const params = [TZ, from, to];
    let where = "(at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date";
    if (["in", "out"].includes(req.query.direction)) { params.push(req.query.direction); where += ` AND direction = $${params.length}`; }
    if (["stock", "return"].includes(req.query.category)) { params.push(req.query.category); where += ` AND category = $${params.length}`; }
    const { rows } = await db.query(`SELECT * FROM gate_stock WHERE ${where} ORDER BY at DESC LIMIT 2000`, params);
    res.json({ from, to, entries: rows });
  }));

  /* ----- Asset inward / outward: a machine, a device or a SIM ----- */
  app.post("/gate/machines", tablet, handle("GATE ASSET", async (req, res) => {
    const b = req.body || {};
    const direction = b.direction === "out" ? "out" : "in";
    const assetType = ["machine", "device", "sim", "part", "other"].includes(b.asset_type) ? b.asset_type : "machine";
    if (assetType !== "machine") return saveSmallAsset(req, res, b, direction, assetType);
    // A machine: its brand, and whether a vending device (VendVitor / Wendor / Vendikin) is fitted.
    const brand = text(b.brand, 60);
    const hasDevice = b.has_device === true || b.has_device === "yes";
    const serial = text(b.serial, 80).toUpperCase();
    const vendorDeviceId = hasDevice ? text(b.vendor_device_id, 80) : "";
    const vendor = hasDevice ? text(b.vendor, 80) : "";
    const connectivity = hasDevice && ["sim", "wifi"].includes(b.connectivity) ? b.connectivity : "";
    const simNumber = text(b.sim_number, 40).replace(/\s+/g, "");
    const company = text(b.company, 120);
    const personPhone = String(b.person_phone || "").replace(/\D/g, "").slice(-10);
    if (!brand) throw fail("Choose the machine brand.");
    if (b.has_device == null || b.has_device === "") throw fail("Is a device fitted? Choose Yes or No.");
    if (!serial) throw fail("Enter the machine serial number.");
    if (hasDevice) {
      if (!vendor) throw fail("Which device? (VendVitor / Wendor / Vendikin)");
      if (!vendorDeviceId) throw fail("Enter the vendor device ID.");
      if (!connectivity) throw fail("Choose SIM or Wi-Fi.");
      if (connectivity === "sim" && !simNumber) throw fail("Enter the SIM number.");
    }
    if (!company) throw fail(direction === "out" ? "Which company is it going to?" : "Which company is it coming from?");
    const vehicle = text(b.vehicle, 20).toUpperCase();
    if (!vehicle) throw fail("Enter the vehicle number.");
    if (personPhone && personPhone.length !== 10) throw fail("Enter a 10-digit mobile number.");
    const shots = (Array.isArray(b.photos) ? b.photos : []).filter(Boolean).slice(0, 3);
    if (!shots.length) throw fail(direction === "in" ? "Please take a photo of the invoice / DC." : "Please take a photo of the machine.");
    const photos = [];
    for (const shot of shots) photos.push(await savePhoto(shot, `machine-${direction}`));
    const { rows } = await db.query(
      `INSERT INTO gate_machines (direction, serial, vendor_device_id, vendor, connectivity, sim_number, company, person, person_phone, staff, notes, photos, by, brand, has_device, vehicle)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING *`,
      [direction, serial, vendorDeviceId || null, vendor || null, connectivity || null, connectivity === "sim" ? simNumber : null, company,
        text(b.person, 80) || null, personPhone || null, text(b.staff, 80) || null, text(b.notes, 300) || null, JSON.stringify(photos), who(req), brand, hasDevice, vehicle]
    );
    res.json(rows[0]);
  }));
  // A device (VendVitor / Wendor / Vendikin), a SIM (number), machine parts or anything else
  // (what it is): where it goes and who takes it.
  async function saveSmallAsset(req, res, b, direction, assetType) {
    const deviceName = text(b.device_name, 120);
    const simNumber = text(b.sim_number, 40).replace(/\s+/g, "");
    const company = text(b.company, 120);
    const person = text(b.person, 80);
    const personPhone = String(b.person_phone || "").replace(/\D/g, "").slice(-10);
    if (assetType === "device" && !deviceName) throw fail("Which device? (VendVitor / Wendor / Vendikin)");
    if (assetType === "part" && !deviceName) throw fail("Which machine part?");
    if (assetType === "other" && !deviceName) throw fail("What is it?");
    if (assetType === "sim" && !simNumber) throw fail("Enter the SIM number.");
    if (!company) throw fail(direction === "out" ? "Which location is it going to?" : "Which location is it coming from?");
    if (!person) throw fail(direction === "out" ? "Who is taking it?" : "Who is bringing it?");
    if (personPhone && personPhone.length !== 10) throw fail("Enter a 10-digit mobile number.");
    const shots = (Array.isArray(b.photos) ? b.photos : []).filter(Boolean).slice(0, 3);
    if (!shots.length) throw fail(direction === "in" ? "Please take a photo of the invoice / DC." : `Please take a photo of the ${({ sim: "SIM", device: "device", part: "part", other: "item" })[assetType]}.`);
    const photos = [];
    for (const shot of shots) photos.push(await savePhoto(shot, `${assetType}-${direction}`));
    const { rows } = await db.query(
      `INSERT INTO gate_machines (direction, asset_type, device_name, serial, sim_number, company, person, person_phone, staff, notes, photos, by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [direction, assetType, assetType === "sim" ? null : deviceName, text(b.serial, 80).toUpperCase() || null, assetType === "sim" ? simNumber : null,
        company, person, personPhone || null, text(b.staff, 80) || null, text(b.notes, 300) || null, JSON.stringify(photos), who(req)]
    );
    res.json(rows[0]);
  }
  app.get("/gate/machines", auth, guard, handle("GATE MACHINES", async (req, res) => {
    const { from, to } = rangeOf(req.query);
    const { rows } = await db.query(
      "SELECT * FROM gate_machines WHERE (at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date ORDER BY at DESC LIMIT 2000",
      [TZ, from, to]
    );
    res.json({ from, to, entries: rows });
  }));
}
