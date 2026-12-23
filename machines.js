/* =========================================================
    MACHINE IDs
    Every Snackit vending machine has an ID (av00001, vv00002 …). Customers pay the machine on
    UPI, so the payment screenshot shows it in "paid to" (e.g. snackitvv0002@ybl or "Snackit
    VV00002"). Reading it tells us exactly which machine and location, which is surer than the
    few words a customer types. The list (machineList.js) is saved here on every start; each
    machine is linked to the Refill Audit location with the same name when there is one.
    "snackitvv0002", "VV 0002" and "vv00002" are the same machine (letters + number).
========================================================= */
import XLSX from "xlsx";
import { MACHINE_LIST } from "./machineList.js";

let db = null;
let cache = { at: 0, rows: [] };

export const machineKey = (letters, number) => `${String(letters).toLowerCase()}${String(Number(number)).padStart(5, "0")}`;

export async function ensureMachines(database) {
  db = database;
  await db.query(`
    CREATE TABLE IF NOT EXISTS vending_machines (
      code TEXT PRIMARY KEY,
      location TEXT NOT NULL,
      address TEXT,
      site_id INTEGER,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Each machine's own Paytm merchant ID (MID), typed on Admin Settings. The list upsert below
  // never touches it, so it stays across restarts.
  await db.query("ALTER TABLE vending_machines ADD COLUMN IF NOT EXISTS paytm_mid TEXT").catch((err) => console.log("MACHINES MID COLUMN:", err.message));
  await db.query("ALTER TABLE tickets ADD COLUMN IF NOT EXISTS paid_machine TEXT").catch((err) => console.log("MACHINES TICKET COLUMN:", err.message));
  for (const [location, id, address] of MACHINE_LIST) {
    const match = String(id).match(/^([a-z]+)0*(\d+)$/i);
    if (!match) continue;
    await db.query(
      `INSERT INTO vending_machines (code, location, address) VALUES ($1, $2, $3)
       ON CONFLICT (code) DO UPDATE SET location = EXCLUDED.location, address = EXCLUDED.address, updated_at = NOW()`,
      [machineKey(match[1], match[2]), location, address || null]
    );
  }
  cache.at = 0;
}

export async function allMachines() {
  if (!db) return [];
  if (Date.now() - cache.at < 60000) return cache.rows;
  const { rows } = await db.query(
    `SELECT m.code, m.location, m.address, m.site_id, a.name AS site_name
     FROM vending_machines m LEFT JOIN audit_locations a ON a.id = m.site_id ORDER BY m.code`
  ).catch(() => ({ rows: [] }));
  cache = { at: Date.now(), rows };
  return rows;
}

export async function linkMachine(code, siteId) {
  await db.query("UPDATE vending_machines SET site_id = $2 WHERE code = $1", [code, siteId]);
  cache.at = 0;
}

/* Machine IDs in some text (screenshot text, a UPI ID, or what a customer typed), allowing
   the usual reading mistakes in screenshots: "VV" read as "W", "O" for 0, "I"/"l" for 1,
   "S" for 5, "B" for 8, spaces or dashes inside. After "snackit" the ID is taken as written;
   without it, only a clean ID with 4+ digits counts ("VV0046"), so random text never matches.
   Returns codes like "vv00002" in the order found. */
const DIGIT_FIX = { o: "0", d: "0", q: "0", i: "1", l: "1", "|": "1", "!": "1", s: "5", b: "8", z: "2", g: "6" };
export function machineCodesIn(text) {
  const raw = String(text || "");
  const codes = [];
  const after = /sn[a@4]\s?[ck]{1,2}\s?[i1l|!]\s?t\s*[-_.:]?\s*(a\s?v|v\s?v|w|v\s?w|w\s?v|\\\/\s?v|v\s?\\\/|u\s?v|v\s?u)\s*[-_.]?\s*([0-9oOdDqQiIlL|!sSbBzZgG]{1,6})(?![0-9a-z])/gi;
  for (const found of raw.matchAll(after)) {
    const letters = found[1].replace(/\s/g, "").toLowerCase().startsWith("a") ? "av" : "vv";
    const digits = found[2].toLowerCase().replace(/[^0-9]/g, (char) => DIGIT_FIX[char] ?? "");
    if (digits && /^\d+$/.test(digits) && /\d/.test(found[2])) codes.push(machineKey(letters, digits));
  }
  for (const found of raw.matchAll(/\b(av|vv|w)\s?-?\s?(\d{4,6})(?!\d)/gi)) {
    codes.push(machineKey(found[1].toLowerCase() === "av" ? "av" : "vv", found[2]));
  }
  return [...new Set(codes)];
}

/* The machine in some text: the first ID that is in the list, else the first ID written after
   "snackit" (shown as "not in the list"). */
export async function findMachine(text, { allowUnknown = false } = {}) {
  const machines = await allMachines();
  const byCode = new Map(machines.map((machine) => [machine.code, machine]));
  const codes = machineCodesIn(text);
  const known = codes.map((code) => byCode.get(code)).find(Boolean);
  if (known) return known;
  if (allowUnknown && codes.length && /sn[a@4]\s?[ck]{1,2}\s?[i1l|!]\s?t/i.test(String(text))) return { code: codes[0], location: null, site_id: null, unknown: true };
  return null;
}

/* Analytics: complaints per machine (machine ID read from the payment screenshot) today, this
   month and all time (India dates), with the last complaint and the most common issue.
   IDs read from screenshots that aren't in the machine list are included too. */
/* "VV0002", "snackit vv 2", "vv00002" → "vv00002"; anything else → null. */
export function normalMachineCode(value) {
  const match = String(value || "").toLowerCase().replace(/^snackit/, "").replace(/[\s_-]/g, "").match(/^([a-z]+)0*(\d+)$/);
  return match ? machineKey(match[1], match[2]) : null;
}
const cleanMid = (value) => String(value ?? "").trim().replace(/\s+/g, "") || null;

/* Paytm MIDs per machine (Admin Settings, admin only — these paths have no access rule).
   Only the MID is kept here; merchant keys are never stored in this table. */
function registerPaytmMidRoutes(app, auth) {
  const list = async () => (await db.query(
    "SELECT code, location, address, paytm_mid FROM vending_machines ORDER BY location, code"
  )).rows;

  app.get("/admin/paytm-mids", auth, async (req, res) => {
    try {
      res.json({ machines: await list() });
    } catch (err) {
      console.log("PAYTM MIDS ERROR:", err.message);
      res.status(500).json({ error: "Could not load machines" });
    }
  });

  app.patch("/admin/paytm-mids/:code", auth, async (req, res) => {
    try {
      const code = normalMachineCode(req.params.code);
      const mid = cleanMid(req.body?.mid);
      if (mid && !/^[A-Za-z0-9]{4,40}$/.test(mid)) return res.status(400).json({ error: "A MID has only letters and numbers" });
      const { rows } = await db.query(
        "UPDATE vending_machines SET paytm_mid = $2 WHERE code = $1 RETURNING code, location, address, paytm_mid", [code, mid]
      );
      if (!rows[0]) return res.status(404).json({ error: "Machine not found" });
      cache.at = 0;
      res.locals.activity = { action: mid ? `Set Paytm MID for ${rows[0].code.toUpperCase()} (${rows[0].location})` : `Cleared Paytm MID for ${rows[0].code.toUpperCase()}` };
      res.json({ machine: rows[0] });
    } catch (err) {
      console.log("PAYTM MID SAVE ERROR:", err.message);
      res.status(500).json({ error: "Could not save the MID" });
    }
  });

  // Excel / CSV with a machine ID column and a MID column (any order, headers found by name).
  app.post("/admin/paytm-mids/upload", auth, async (req, res) => {
    try {
      const data = String(req.body?.file?.data || "");
      if (!data) return res.status(400).json({ error: "Choose an Excel file" });
      const workbook = XLSX.read(Buffer.from(data.replace(/^data:[^,]*,/, ""), "base64"), { type: "buffer" });
      const sheetRows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: "", raw: false });
      const headerAt = sheetRows.findIndex((row) => row.some((cell) => /\bmid\b|merchant/i.test(String(cell))));
      if (headerAt < 0) return res.status(400).json({ error: "Couldn't find a MID column. Name the columns \"Machine ID\" and \"MID\"." });
      const header = sheetRows[headerAt].map((cell) => String(cell).trim().toLowerCase());
      const midCol = header.findIndex((h) => /\bmid\b|merchant/.test(h));
      let codeCol = header.findIndex((h, i) => i !== midCol && /machine|code|vm|device|asset/.test(h));
      if (codeCol < 0) codeCol = header.findIndex((h, i) => i !== midCol && /\bid\b/.test(h));
      if (codeCol < 0) return res.status(400).json({ error: "Couldn't find a Machine ID column. Name the columns \"Machine ID\" and \"MID\"." });
      const known = new Set((await list()).map((m) => m.code));
      let saved = 0;
      const notFound = [];
      for (const row of sheetRows.slice(headerAt + 1)) {
        const rawCode = String(row[codeCol] || "").trim();
        const mid = cleanMid(row[midCol]);
        if (!rawCode || !mid) continue;
        const code = normalMachineCode(rawCode);
        if (!code || !known.has(code) || !/^[A-Za-z0-9]{4,40}$/.test(mid)) { notFound.push(rawCode); continue; }
        await db.query("UPDATE vending_machines SET paytm_mid = $2 WHERE code = $1", [code, mid]);
        saved += 1;
      }
      cache.at = 0;
      res.locals.activity = { action: `Uploaded Paytm MIDs: ${saved} machines` };
      res.json({ saved, not_found: notFound.slice(0, 50), not_found_count: notFound.length, machines: await list() });
    } catch (err) {
      console.log("PAYTM MID UPLOAD ERROR:", err.message);
      res.status(500).json({ error: "Could not read the sheet" });
    }
  });
}

export function registerMachineRoutes(app, { auth }) {
  registerPaytmMidRoutes(app, auth);
  app.get("/analytics/machines", auth, async (req, res) => {
    try {
      const { rows } = await db.query(`
        WITH t AS (
          SELECT paid_machine AS code, created_at, (created_at AT TIME ZONE 'Asia/Kolkata') AS ist, main_issue,
                 LOWER(COALESCE(status, '')) AS status
          FROM tickets WHERE paid_machine IS NOT NULL
        ), today AS (SELECT (NOW() AT TIME ZONE 'Asia/Kolkata')::date AS d)
        SELECT t.code,
               m.location, m.address,
               COUNT(*) FILTER (WHERE t.ist::date = (SELECT d FROM today))::int AS today,
               COUNT(*) FILTER (WHERE date_trunc('month', t.ist) = date_trunc('month', (SELECT d FROM today)::timestamp))::int AS month,
               COUNT(*)::int AS all_time,
               COUNT(*) FILTER (WHERE t.status IN ('refunded', 'auto_refunded'))::int AS refunded,
               MAX(t.created_at) AS last_at,
               MODE() WITHIN GROUP (ORDER BY t.main_issue) AS top_issue
        FROM t LEFT JOIN vending_machines m ON m.code = t.code
        GROUP BY t.code, m.location, m.address
        ORDER BY month DESC, all_time DESC, t.code`);
      const { rows: count } = await db.query("SELECT COUNT(*)::int AS machines FROM vending_machines");
      res.json({ machines: rows, machine_count: count[0].machines });
    } catch (err) {
      console.log("MACHINE ANALYTICS ERROR:", err.message);
      res.status(500).json({ error: "Could not load machine analytics" });
    }
  });
}
