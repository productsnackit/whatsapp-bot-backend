/* =========================================================
    NUTANIX REPORTS BY EMAIL (Gmail)
    vNetra emails its scheduled reports (Transactions Log CSV, Sales By Machine / Sales By
    Product PDF or Excel) every day. Every 30 minutes (not in the 12–7am quiet hours) the server
    looks at the last 3 days of the inbox, takes each report attachment it hasn't taken before and
    feeds it to the Nutanix dashboard exactly like "⬆ Upload report". Emails are only read,
    never changed or deleted.

    Render env vars (never typed in chat):
      NUTANIX_GMAIL_USER          the Gmail address that gets the reports
      NUTANIX_GMAIL_APP_PASSWORD  a Google "App password" for it (16 letters)
    Without them nothing runs.
========================================================= */
import crypto from "crypto";
import { ImapFlow } from "imapflow";
import XLSX from "xlsx";
import { importNutanixReport } from "./nutanixDashboard.js";

let db = null;
let running = false;

const user = () => String(process.env.NUTANIX_GMAIL_USER || "").trim();
const password = () => String(process.env.NUTANIX_GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
export const mailConfigured = () => Boolean(user() && password());

// A report file: by its name (vNetra's "Transactions-Log-…", "Sales-By-Product-…"), or any
// CSV / PDF / Excel in an email that says vNetra.
const REPORT_NAME = /transactions?[\s_-]*log|sales[\s_-]*by[\s_-]*(product|machine)/i;
const REPORT_TYPE = /\.(csv|pdf|xlsx|xls|zip)$/i;

export async function ensureNutanixMail(database) {
  db = database;
  await db.query(`
    CREATE TABLE IF NOT EXISTS nutanix_mail_files (
      key TEXT PRIMARY KEY, message_id TEXT, file_name TEXT, mail_from TEXT, subject TEXT, mail_at TIMESTAMPTZ,
      status TEXT NOT NULL, result JSONB, error TEXT, done_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  // The same report is often emailed more than once: a file with the same contents is skipped.
  await db.query("ALTER TABLE nutanix_mail_files ADD COLUMN IF NOT EXISTS content_hash TEXT");
  await db.query("CREATE INDEX IF NOT EXISTS nutanix_mail_files_hash_idx ON nutanix_mail_files (content_hash)");
}

async function setStatus(patch) {
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'nutanix_mail_status'");
  const next = { ...(rows[0] ? JSON.parse(rows[0].value) : {}), ...patch };
  await db.query(
    "INSERT INTO app_settings (key, value, updated_at) VALUES ('nutanix_mail_status', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
    [JSON.stringify(next)]
  );
}

// The text parts of an email (HTML first), to find a "Download report" link in it.
function textPartsOf(node, out = []) {
  if (!node) return out;
  if (node.childNodes?.length) node.childNodes.forEach((child) => textPartsOf(child, out));
  else if (/^text\/(html|plain)$/i.test(node.type || "") && node.disposition !== "attachment") out.push({ part: node.part || "1", html: /html/i.test(node.type) });
  return out.sort((a, b) => b.html - a.html);
}

const unescapeHtml = (text) => String(text).replace(/&amp;/g, "&").replace(/&#x2F;/gi, "/").replace(/&#47;/g, "/").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/* The report links in an email body: links whose words or address say download / report / export,
   or point at a CSV / PDF / Excel file. */
export function reportLinksIn(body, html) {
  const links = [];
  if (html) {
    for (const found of String(body).matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const url = unescapeHtml(found[1]).trim();
      const words = found[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (/^https:\/\//i.test(url) && (/download|report|export/i.test(words) || /\.(csv|pdf|xlsx|xls)(\?|$)|download|export/i.test(url))) links.push({ url, words });
    }
  }
  if (!links.length) {
    for (const found of String(body).matchAll(/https:\/\/[^\s"'<>]+/gi)) {
      const url = unescapeHtml(found[0]).replace(/[).,]+$/, "");
      if (/\.(csv|pdf|xlsx|xls)(\?|$)|download|export/i.test(url)) links.push({ url, words: "" });
    }
  }
  return [...new Map(links.map((link) => [link.url, link])).values()].slice(0, 5);
}

const linkKey = (url) => crypto.createHash("sha1").update(url).digest("hex").slice(0, 16);

/* Download a report link (as "Download report" would in a browser). A web page instead of a file
   means the link needs a login or has expired. */
// A file address inside a web page: an automatic redirect, or a link to a CSV / Excel / PDF / ZIP
// or to cloud storage.
function fileLinkInPage(page, base) {
  const html = unescapeHtml(page);
  const candidates = [
    html.match(/http-equiv=["']?refresh["']?[^>]*content=["'][^"']*url=([^"'>\s]+)/i)?.[1],
    html.match(/(?:window\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i)?.[1],
    ...[...html.matchAll(/(?:href|src)\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]).filter((u) => /\.(csv|pdf|xlsx|xls|zip)(\?|$)|amazonaws\.com|blob\.core\.windows\.net|storage\.googleapis\.com|download|export/i.test(u)),
    ...[...html.matchAll(/https:\/\/[^\s"'<>]+\.(?:csv|pdf|xlsx|xls|zip)(?:\?[^\s"'<>]*)?/gi)].map((m) => m[0]),
  ].filter(Boolean);
  for (const raw of candidates) {
    try { const url = new URL(raw, base).toString(); if (/^https:/i.test(url) && url !== base) return url; } catch { /* not an address */ }
  }
  return null;
}

/* A ZIP of reports (not an Excel file, which is a ZIP inside too): its CSV / Excel / PDF files. */
function filesInZip(buffer, name) {
  if (!(buffer[0] === 0x50 && buffer[1] === 0x4b) || /\.xlsx?$/i.test(name)) return null;
  let zip;
  try { zip = XLSX.CFB.read(buffer, { type: "buffer" }); } catch { return null; }
  const paths = zip.FullPaths || [];
  if (paths.some((path) => /\[Content_Types\]\.xml$/i.test(path))) return null; // an Excel file
  const files = zip.FileIndex.map((entry, i) => ({ name: String(paths[i] || entry.name).split("/").pop(), buffer: Buffer.from(entry.content || []) }))
    .filter((file) => file.buffer.length && /\.(csv|pdf|xlsx|xls)$/i.test(file.name));
  return files.length ? files : null;
}

// What a file looks like, to explain a file it couldn't read.
function describe(buffer, name) {
  const kb = `${Math.max(1, Math.round(buffer.length / 1024))} KB`;
  const head = buffer.subarray(0, 4).toString("latin1");
  const kind = head.startsWith("%PDF") ? "PDF" : head.startsWith("PK") ? "Excel / ZIP" : buffer[0] === 0xd0 && buffer[1] === 0xcf ? "old Excel (.xls)" : /^\s*</.test(buffer.subarray(0, 50).toString("utf8")) ? "web page / HTML" : "text";
  const firstLine = kind === "text" ? buffer.subarray(0, 300).toString("utf8").split(/\r?\n/)[0].replace(/[^\x20-\x7e₹]/g, "").slice(0, 120) : "";
  return `${name} · ${kind} · ${kb}${firstLine ? ` · first line: ${firstLine}` : ""}`;
}

async function fetchReport(url, hop = 0) {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120000), headers: { "User-Agent": "Mozilla/5.0 (Snackit dashboard)" } });
  if (!res.ok) throw Object.assign(new Error(`The download link answered ${res.status}${res.status === 403 || res.status === 404 ? " (it may have expired)" : ""}.`), { final: res.status < 500 });
  const type = res.headers.get("content-type") || "";
  const disposition = res.headers.get("content-disposition") || "";
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > 80 * 1024 * 1024) throw Object.assign(new Error("The report file is too big (over 80 MB)."), { final: true });
  const looksHtml = /text\/html/i.test(type) || /^\s*<(!doctype|html)/i.test(buffer.subarray(0, 200).toString("utf8"));
  if (looksHtml && !/attachment/i.test(disposition)) {
    // Some links open a small page that then sends the browser on to the file: follow that once.
    const next = hop < 1 ? fileLinkInPage(buffer.toString("utf8"), res.url || url) : null;
    if (next) return fetchReport(next, hop + 1);
    const title = buffer.toString("utf8").match(/<title[^>]*>([^<]{1,80})/i)?.[1]?.trim();
    throw Object.assign(new Error(`The download link opened a web page instead of a file${title ? ` ("${title}")` : ""} — it may need a login, or has expired.`), { final: true });
  }
  const named = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)?.[1];
  const fromUrl = decodeURIComponent(new URL(res.url || url).pathname.split("/").pop() || "");
  return { buffer, name: (named ? decodeURIComponent(named) : /\.(csv|pdf|xlsx|xls)$/i.test(fromUrl) ? fromUrl : "report").slice(0, 160) };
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
export async function checkNutanixMail({ by = "Email", makeClient = null } = {}) {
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
        const messageId = msg.envelope?.messageId || `uid-${msg.uid}`;
        let attached = 0;
        for (const file of attachmentsOf(msg.bodyStructure)) {
          if (!REPORT_TYPE.test(file.name) || !(REPORT_NAME.test(file.name) || vnetra)) continue;
          attached += 1;
          found.push({ uid: msg.uid, part: file.part, name: file.name, key: `${messageId}|${file.name}`, messageId, from, subject, at: msg.internalDate });
        }
        // No file attached: the email has a "Download report" button. Links are only followed in
        // the report sender's emails.
        if (!attached && vnetra) found.push({ uid: msg.uid, body: textPartsOf(msg.bodyStructure)[0], messageId, from, subject, at: msg.internalDate });
      }
      // Oldest first, so a newer report of the same days is the one that stays.
      found.sort((a, b) => new Date(a.at) - new Date(b.at));
      const readPart = async (uid, part) => {
        const { content } = await client.download(String(uid), part, { uid: true });
        const chunks = [];
        for await (const chunk of content) chunks.push(chunk);
        return Buffer.concat(chunks);
      };
      // Emails with a download button: read the email, then each report link in it.
      const files = [];
      for (const item of found) {
        if (!("body" in item)) { files.push(item); continue; }
        if (!item.body) continue;
        const { rows: done } = await db.query("SELECT 1 FROM nutanix_mail_files WHERE message_id = $1 AND key LIKE $2 LIMIT 1", [item.messageId, `${item.messageId}|link:%`]);
        if (done.length) continue;
        const text = (await readPart(item.uid, item.body.part)).toString("utf8");
        const words = text.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").slice(0, 600);
        reportLinksIn(text, item.body.html).forEach((link, index) => files.push({ ...item, words, link: link.url, name: link.words || `report link ${index + 1}`, key: `${item.messageId}|link:${linkKey(link.url)}` }));
      }
      for (const file of files) {
        const { rows: seen } = await db.query("SELECT 1 FROM nutanix_mail_files WHERE key = $1", [file.key]);
        if (seen.length) continue;
        try {
          let buffer;
          if (file.link) {
            try {
              const got = await fetchReport(file.link);
              buffer = got.buffer;
              file.name = got.name;
            } catch (err) {
              // A network hiccup is tried again next time; a wrong / expired link isn't.
              if (!err.final) { summary.errors.push({ file: file.name, error: err.message }); continue; }
              throw err;
            }
          } else {
            buffer = await readPart(file.uid, file.part);
          }
          // Exactly the same file as one already loaded (the same report emailed again): skipped.
          const hash = crypto.createHash("sha1").update(buffer).digest("hex");
          const { rows: same } = await db.query("SELECT file_name FROM nutanix_mail_files WHERE content_hash = $1 AND status = 'imported' LIMIT 1", [hash]);
          if (same.length) {
            await db.query(
              "INSERT INTO nutanix_mail_files (key, message_id, file_name, mail_from, subject, mail_at, status, content_hash) VALUES ($1, $2, $3, $4, $5, $6, 'duplicate', $7) ON CONFLICT (key) DO NOTHING",
              [file.key, file.messageId, file.name, file.from, file.subject, file.at, hash]
            );
            summary.duplicates = (summary.duplicates || 0) + 1;
            continue;
          }
          // A ZIP can hold several reports: each is loaded.
          const parts = filesInZip(buffer, file.name) || [{ name: file.name, buffer }];
          const results = [];
          const problems = [];
          for (const part of parts) {
            try {
              const result = await importNutanixReport({ base64: part.buffer.toString("base64"), fileName: part.name, by, hint: `${file.subject || ""} ${file.words || ""}` });
              results.push(result);
              summary.imported.push({ file: part.name, report: result.report, day_from: result.day_from, day_to: result.day_to, sold: result.sold });
            } catch (err) {
              problems.push(`${err.message} [${describe(part.buffer, part.name)}]`);
            }
          }
          if (!results.length) throw Object.assign(new Error(problems.join(" | ")), { notReport: problems.every((text) => /doesn't look like|isn't a report I know|No /i.test(text)) });
          await db.query(
            "INSERT INTO nutanix_mail_files (key, message_id, file_name, mail_from, subject, mail_at, status, result, error, content_hash) VALUES ($1, $2, $3, $4, $5, $6, 'imported', $7, $8, $9) ON CONFLICT (key) DO NOTHING",
            [file.key, file.messageId, file.name, file.from, file.subject, file.at, JSON.stringify(results.map((r) => ({ report: r.report, day_from: r.day_from, day_to: r.day_to, sold: r.sold, sales: r.sales }))), problems.length ? problems.join(" | ").slice(0, 600) : null, hash]
          );
        } catch (err) {
          // A file it can't read is remembered too (not tried every 30 minutes); its reason is shown,
          // and "Try again" on the dashboard tries it again. Other kinds of report are "not a sales report".
          const status = err.notReport ? "not_report" : "failed";
          await db.query(
            "INSERT INTO nutanix_mail_files (key, message_id, file_name, mail_from, subject, mail_at, status, error) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (key) DO NOTHING",
            [file.key, file.messageId, file.name, file.from, file.subject, file.at, status, String(err.message).slice(0, 600)]
          );
          summary.errors.push({ file: file.name, status, error: err.message });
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
    "SELECT file_name, mail_at, status, result, error, done_at FROM nutanix_mail_files WHERE status <> 'duplicate' ORDER BY done_at DESC LIMIT 10"
  ).catch(() => ({ rows: [] }));
  const address = user();
  return {
    configured: mailConfigured(),
    // Only part of the address is shown.
    address: address ? address.replace(/^(.{2}).*(@.*)$/, "$1…$2") : null,
    ...(rows[0] ? JSON.parse(rows[0].value) : {}),
    files,
    duplicates: (await db.query("SELECT COUNT(*)::int AS n FROM nutanix_mail_files WHERE status = 'duplicate' AND done_at > NOW() - INTERVAL '7 days'").catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n,
  };
}

export function registerNutanixMailRoutes(app, { auth }) {
  // The report email (status, files, checking) is for the owner only, never for the people the dashboard is shared with.
  const guard = (req, res, next) => (req.user?.isAdmin ? next() : res.status(403).json({ error: "Only the owner can see this" }));
  app.get("/nutanix/mail", auth, guard, async (req, res) => {
    try { res.json(await nutanixMailStatus()); } catch (err) { console.log("NUTANIX MAIL STATUS ERROR:", err.message); res.status(500).json({ error: "Server error" }); }
  });
  // "Try again": files it couldn't read (last 3 days) are read again.
  app.post("/nutanix/mail/retry", auth, guard, async (req, res) => {
    try {
      if (!mailConfigured()) return res.status(400).json({ error: "Email isn't connected yet." });
      await db.query("DELETE FROM nutanix_mail_files WHERE status IN ('failed', 'not_report') AND done_at > NOW() - INTERVAL '4 days'");
      const result = await checkNutanixMail({ by: `Email (checked by ${req.user?.name || req.user?.username || "staff"})` });
      if (result.busy) return res.status(409).json({ error: "Already checking the email — try again in a minute." });
      if (result.error) return res.status(400).json({ error: result.error });
      res.json({ ...result, status: await nutanixMailStatus() });
    } catch (err) {
      console.log("NUTANIX MAIL RETRY ERROR:", err.message);
      res.status(500).json({ error: "Server error" });
    }
  });
  // "Check email now" on the dashboard.
  app.post("/nutanix/mail/check", auth, guard, async (req, res) => {
    try {
      if (!mailConfigured()) return res.status(400).json({ error: "Email isn't connected yet: NUTANIX_GMAIL_USER and NUTANIX_GMAIL_APP_PASSWORD need to be set on Render." });
      const result = await checkNutanixMail({ by: `Email (checked by ${req.user?.name || req.user?.username || "staff"})` });
      if (result.busy) return res.status(409).json({ error: "Already checking the email — try again in a minute." });
      if (result.error) return res.status(400).json({ error: result.error });
      if (result.imported.length) res.locals.activity = { section: "Nutanix", action: `Loaded ${result.imported.length} report(s) from email` };
      res.json({ ...result, status: await nutanixMailStatus() });
    } catch (err) {
      console.log("NUTANIX MAIL CHECK ERROR:", err.message);
      res.status(500).json({ error: "Server error" });
    }
  });
}
