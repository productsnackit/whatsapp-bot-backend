/* =========================================================
    NUTANIX REPORTS BY EMAIL (Gmail)
    vNetra emails its scheduled reports (Transactions Log CSV, Sales By Machine / Sales By
    Product PDF or Excel) every day. Every 30 minutes (not in the 12–7am quiet hours) the server
    looks at the last 3 days of the inbox, takes each report attachment it hasn't taken before and
    feeds it to the Nutanix dashboard exactly like "⬆ Upload Wendor report". Emails are only read,
    never changed or deleted.

    Render env vars (never typed in chat):
      NUTANIX_GMAIL_USER          the Gmail address that gets the reports
      NUTANIX_GMAIL_APP_PASSWORD  a Google "App password" for it (16 letters)
    Without them nothing runs.
========================================================= */
import { ImapFlow } from "imapflow";
import { importNutanixReport } from "./nutanixDashboard.js";
import { hasPage } from "./accessControl.js";

let db = null;
let running = false;

const user = () => String(process.env.NUTANIX_GMAIL_USER || "").trim();
const password = () => String(process.env.NUTANIX_GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
export const mailConfigured = () => Boolean(user() && password());

// A report file: by its name (vNetra's "Transactions-Log-…", "Sales-By-Product-…"), or any
// CSV / PDF / Excel in an email that says vNetra.
const REPORT_NAME = /transactions?[\s_-]*log|sales[\s_-]*by[\s_-]*(product|machine)/i;
const REPORT_TYPE = /\.(csv|pdf|xlsx|xls)$/i;

export async function ensureNutanixMail(database) {
  db = database;
  await db.query(`
    CREATE TABLE IF NOT EXISTS nutanix_mail_files (
      key TEXT PRIMARY KEY, message_id TEXT, file_name TEXT, mail_from TEXT, subject TEXT, mail_at TIMESTAMPTZ,
      status TEXT NOT NULL, result JSONB, error TEXT, done_at TIMESTAMPTZ DEFAULT NOW()
    )`);
}

async function setStatus(patch) {
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'nutanix_mail_status'");
  const next = { ...(rows[0] ? JSON.parse(rows[0].value) : {}), ...patch };
  await db.query(
    "INSERT INTO app_settings (key, value, updated_at) VALUES ('nutanix_mail_status', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
    [JSON.stringify(next)]
  );
}

function attachmentsOf(node, out = []) {
  if (!node) return out;
  if (node.childNodes?.length) node.childNodes.forEach((child) => attachmentsOf(child, out));
  else {
    const name = node.dispositionParameters?.filename || node.parameters?.name || "";
    if (name) out.push({ part: node.part || "1", name, size: node.size || 0 });
  }
  return out;
}

/* One look at the inbox. Returns { checked, imported: [...], skipped, errors: [...] }. */
export async function checkNutanixMail({ by = "Email (vNetra)", makeClient = null } = {}) {
  if (!db || (!mailConfigured() && !makeClient)) return { configured: false };
  if (running) return { busy: true };
  running = true;
  const summary = { checked: 0, imported: [], errors: [] };
  // makeClient: only for tests (a pretend inbox).
  const client = makeClient ? makeClient() : new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: user(), pass: password() }, logger: false });
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const since = new Date(Date.now() - 3 * 24 * 3600 * 1000);
      const uids = await client.search({ since }, { uid: true });
      const found = [];
      for await (const msg of client.fetch(uids, { uid: true, envelope: true, bodyStructure: true, internalDate: true }, { uid: true })) {
        summary.checked += 1;
        const from = (msg.envelope?.from || []).map((a) => `${a.name || ""} <${a.address || ""}>`).join(", ");
        const subject = msg.envelope?.subject || "";
        const vnetra = /vnetra/i.test(`${from} ${subject}`);
        for (const file of attachmentsOf(msg.bodyStructure)) {
          if (!REPORT_TYPE.test(file.name) || !(REPORT_NAME.test(file.name) || vnetra)) continue;
          const messageId = msg.envelope?.messageId || `uid-${msg.uid}`;
          found.push({ uid: msg.uid, part: file.part, name: file.name, key: `${messageId}|${file.name}`, messageId, from, subject, at: msg.internalDate });
        }
      }
      // Oldest first, so a newer report of the same days is the one that stays.
      found.sort((a, b) => new Date(a.at) - new Date(b.at));
      for (const file of found) {
        const { rows: seen } = await db.query("SELECT 1 FROM nutanix_mail_files WHERE key = $1", [file.key]);
        if (seen.length) continue;
        try {
          const { content } = await client.download(String(file.uid), file.part, { uid: true });
          const chunks = [];
          for await (const chunk of content) chunks.push(chunk);
          const buffer = Buffer.concat(chunks);
          const result = await importNutanixReport({ base64: buffer.toString("base64"), fileName: file.name, by });
          await db.query(
            "INSERT INTO nutanix_mail_files (key, message_id, file_name, mail_from, subject, mail_at, status, result) VALUES ($1, $2, $3, $4, $5, $6, 'imported', $7) ON CONFLICT (key) DO NOTHING",
            [file.key, file.messageId, file.name, file.from, file.subject, file.at, JSON.stringify({ report: result.report, day_from: result.day_from, day_to: result.day_to, sold: result.sold, sales: result.sales })]
          );
          summary.imported.push({ file: file.name, report: result.report, day_from: result.day_from, day_to: result.day_to, sold: result.sold });
        } catch (err) {
          // A file it can't read is remembered too (not tried every 30 minutes); its error is shown.
          await db.query(
            "INSERT INTO nutanix_mail_files (key, message_id, file_name, mail_from, subject, mail_at, status, error) VALUES ($1, $2, $3, $4, $5, $6, 'failed', $7) ON CONFLICT (key) DO NOTHING",
            [file.key, file.messageId, file.name, file.from, file.subject, file.at, String(err.message).slice(0, 300)]
          );
          summary.errors.push({ file: file.name, error: err.message });
        }
      }
    } finally {
      lock.release();
    }
    await client.logout().catch(() => {});
    await setStatus({ last_check: new Date().toISOString(), last_error: null, ...(summary.imported.length ? { last_import: new Date().toISOString() } : {}) });
    if (summary.imported.length) console.log(`📧 Nutanix mail: imported ${summary.imported.map((f) => f.file).join(", ")}`);
  } catch (err) {
    const message = /auth|credentials|invalid/i.test(String(err.responseText || err.message))
      ? "Gmail didn't accept the address / app password. Check NUTANIX_GMAIL_USER and NUTANIX_GMAIL_APP_PASSWORD on Render."
      : `Couldn't read the inbox: ${err.responseText || err.message}`;
    console.log("NUTANIX MAIL ERROR:", err.responseText || err.message);
    await setStatus({ last_check: new Date().toISOString(), last_error: message }).catch(() => {});
    summary.error = message;
    client.close?.();
  } finally {
    running = false;
  }
  return summary;
}

export async function nutanixMailStatus() {
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'nutanix_mail_status'").catch(() => ({ rows: [] }));
  const { rows: files } = await db.query(
    "SELECT file_name, mail_at, status, result, error, done_at FROM nutanix_mail_files ORDER BY done_at DESC LIMIT 10"
  ).catch(() => ({ rows: [] }));
  const address = user();
  return {
    configured: mailConfigured(),
    // Only part of the address is shown.
    address: address ? address.replace(/^(.{2}).*(@.*)$/, "$1…$2") : null,
    ...(rows[0] ? JSON.parse(rows[0].value) : {}),
    files,
  };
}

export function registerNutanixMailRoutes(app, { auth }) {
  const guard = (req, res, next) => (hasPage(req.user, "nutanix") ? next() : res.status(403).json({ error: "No access to the Nutanix dashboard" }));
  app.get("/nutanix/mail", auth, guard, async (req, res) => {
    try { res.json(await nutanixMailStatus()); } catch (err) { console.log("NUTANIX MAIL STATUS ERROR:", err.message); res.status(500).json({ error: "Server error" }); }
  });
  // "Check email now" on the dashboard.
  app.post("/nutanix/mail/check", auth, guard, async (req, res) => {
    try {
      if (!mailConfigured()) return res.status(400).json({ error: "Email isn't connected yet: NUTANIX_GMAIL_USER and NUTANIX_GMAIL_APP_PASSWORD need to be set on Render." });
      const result = await checkNutanixMail({ by: `Email (checked by ${req.user?.name || req.user?.username || "staff"})` });
      if (result.busy) return res.status(409).json({ error: "Already checking the email — try again in a minute." });
      if (result.error) return res.status(400).json({ error: result.error });
      if (result.imported.length) res.locals.activity = { section: "Nutanix", action: `Loaded ${result.imported.length} vNetra report(s) from email` };
      res.json({ ...result, status: await nutanixMailStatus() });
    } catch (err) {
      console.log("NUTANIX MAIL CHECK ERROR:", err.message);
      res.status(500).json({ error: "Server error" });
    }
  });
}
