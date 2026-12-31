import fs from "fs";
import "dotenv/config";

/* ================= IMPORTS ================= */
import express from "express";
import compression from "compression";
import http from "http";
import cors from "cors";
import axios from "axios";
import multer from "multer";
import XLSX from "xlsx";
import { Server } from "socket.io";
import { v2 as cloudinary } from "cloudinary";

import { getOrCreateTicket, verifyPaymentOnPaytm, storePaytmVerification } from "./ticketService.js";
import db from "./db.js";
import { sendWhatsApp, sendWhatsAppTemplate } from "./whatsapp.js";
import { registerAuditRoutes } from "./auditRoutes.js";
import { registerPushRoutes, sendPushToUsers, pushUserKey } from "./pushNotifications.js";
import { handleRefillerWhatsApp, setCapaEscalationPush } from "./refillerTasks.js";
import { loadInternalState, internalSaveMiddleware, scheduleInternalSave } from "./internalStore.js";
import { accessFor, canUsePath, hasPage, hashPassword, verifyPassword, generatePassword, newSessionToken, migrateUserPasswords, migrateChatAccess, publicUser, PAGES, ROLE_PRESETS } from "./accessControl.js";
import { ensureActivityLog, activityMiddleware, registerActivityRoutes, logActivity } from "./activityLog.js";
import { ensureRefillTables, registerRefillRoutes, refillTick } from "./refillSchedule.js";
import { registerTaskRoutes, taskReminderTick } from "./internalTasks.js";
import { registerMyHomeRoutes } from "./myHome.js";
import { ensureRefillerApp, registerRefillerAppRoutes, refillerLogin, looksLikePhone, refillerByPhone, refillerSession } from "./refillerApp.js";
import { registerOtpRoutes } from "./otpLogin.js";
import { ensureSavedInvoices, registerSavedInvoiceRoutes, cleanOldInvoices } from "./savedInvoices.js";
import { ensureOfficeBot, registerOfficeBotRoutes, handleOfficeWebhook } from "./officeBot.js";
import { ensureImageRetention, cleanOldImages, registerImageRetentionRoutes } from "./imageRetention.js";
import { registerAnalyticsOverview } from "./analyticsOverview.js";
import { registerMachineRoutes } from "./machines.js";
import { ensureMachineStock, registerMachineStockRoutes } from "./machineStock.js";
import { ensureLocationStock, registerLocationStockRoutes, handleStockDcWhatsApp } from "./locationStock.js";
import { ensureSalesData, registerSalesDataRoutes } from "./salesData.js";
import { ensureNutanix, registerNutanixRoutes } from "./nutanixDashboard.js";
import { ensureNutanixMail, registerNutanixMailRoutes, checkNutanixMail, mailConfigured } from "./nutanixMail.js";
import { ensureNutanixUsers, registerNutanixUserRoutes, nutanixSessionUser, nutanixLogin, nutanixLoginPayload } from "./nutanixUsers.js";
import { ensureGateRegister, registerGateRoutes, cleanGatePhotos } from "./gateRegister.js";
import { initSupplyAnalytics, registerSupplyAnalyticsRoutes } from "./supplyAnalytics.js";
import { registerFindingsRoutes, handleFindingWhatsApp } from "./findingsRoutes.js";
import { registerExpiryRoutes } from "./expiryRoutes.js";
import { ensureUpiScanColumns, scanUpiScreenshot, registerUpiScanRoutes, readUpiImage, readMissedScreenshots } from "./upiScanner.js";
import { ensureWhatsAppOutbox, applyOutboxStatuses, noteInbound, refillerWindowOpen } from "./whatsappOutbox.js";
import { registerTicketCleanupRoutes } from "./ticketCleanup.js";
import { ensureSiteMatching, matchSite, siteFields, registerSiteRoutes } from "./siteMatcher.js";
import { ensureTicketWatch, addTicketWatch, alertOverdueTickets, fingerprintMissedScreenshots, registerTicketWatchRoutes } from "./ticketWatch.js";
import { ensureTicketChatSchema, registerTicketChatRoutes, storeIncomingMedia, saveTicketMessage, applyStatusUpdates } from "./ticketChat.js";
import { ensureCallLog, registerCallLogRoutes, handleCallLogWhatsApp } from "./callLog.js";
import { ensureDirectSupply, registerDirectSupplyRoutes } from "./directSupply.js";
import { ensureSupplyBilling, registerSupplyBillingRoutes } from "./supplyBilling.js";
import { ensureSupplyOrderLink, registerSupplyOrderLinkRoutes } from "./supplyOrderLink.js";
import { ensureClientPortal, registerClientPortalRoutes } from "./clientPortal.js";
import { ensureShopAccess, registerShopAccessRoutes } from "./shopAccess.js";
import { ensureLocationTeams, registerLocationTeamRoutes, myLocations } from "./locationTeams.js";
import { initSupplyReports, registerSupplyReportRoutes } from "./supplyReports.js";
import { initSupplyWhatsApp, handleSupplyWhatsApp } from "./supplyWhatsApp.js";
import { ensureSupplyBuyer, registerSupplyBuyerRoutes, supplyBuyerTick, handleSupplyBuyerWhatsApp, buyerContact } from "./supplyBuyer.js";
import { ensureSupplyChallan, registerSupplyChallanRoutes } from "./supplyChallan.js";
import { ensureSupplySegments } from "./supplySegments.js";
import { ensureCapaOverdue, capaOverdueTick, registerCapaOverdueRoutes, handleCapaOverdueWhatsApp } from "./capaOverdue.js";
import { ensureAttention, attentionReason, isExpectedAnswer, alertAdmins, registerAttentionRoutes, locationProblem, LOCATION_AGAIN } from "./attention.js";
import { CHARGED_MORE_THAN_ONCE, PRODUCT_QUESTION, COUNT_QUESTION, paymentPrompt, parseChargeCount, extractTransactionIds, paymentId, refundFor, receivedMessage, doneMessage, mergePayments } from "./multiPayment.js";

/* ================= CLOUDINARY ================= */
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

/* ================= INIT ================= */
const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  },
});

/* Quiet hours: Neon bills every hour the database is awake, and it only sleeps after 5 quiet
   minutes. From 12 am to 7 am (India time) the automatic checks (ticket auto-close, refill
   reminders, overdue alerts, the buyer's list, photo clean-up) pause, unless someone is using
   the system: any request (a WhatsApp message, a login, the dashboard) wakes them for 15
   minutes. What only becomes due at night alerts at 7 am. QUIET_HOURS="0-7" on Render changes it
   ("off" = never pause). */
const QUIET = (() => {
  const value = String(process.env.QUIET_HOURS || "0-7").trim().toLowerCase();
  const match = value.match(/^(\d{1,2})-(\d{1,2})$/);
  return value === "off" || !match ? null : { from: Number(match[1]) % 24, to: Number(match[2]) % 24 };
})();
let lastActivityAt = Date.now();
app.use((req, res, next) => {
  // "/" is only the health check, "/me" is the dashboard asking who is logged in, and
  // "/gate/today" is the gate tablet refreshing itself (every 5 seconds).
  if (req.path !== "/" && req.path !== "/me" && req.path !== "/gate/today") lastActivityAt = Date.now();
  next();
});
function isQuietNow() {
  if (!QUIET || Date.now() - lastActivityAt < 15 * 60000) return false;
  const hour = new Date(Date.now() + 330 * 60000).getUTCHours();
  return QUIET.from <= QUIET.to ? hour >= QUIET.from && hour < QUIET.to : hour >= QUIET.from || hour < QUIET.to;
}
const unlessQuiet = (fn) => () => (isQuietNow() ? undefined : fn());

// Replies are gzipped: the tickets list is several times smaller over the network.
app.use(compression());
app.use(cors());
app.use(express.json({ limit: "25mb" }));

// Tells open dashboards that tickets changed, so they refresh the list straight away
// (a signal only, no ticket data). Many changes close together send one signal.
let ticketsChangedTimer = null;
function ticketsChanged() {
  clearTimeout(ticketsChangedTimer);
  ticketsChangedTimer = setTimeout(() => io.emit("tickets-changed", { at: Date.now() }), 400);
}
app.use((req, res, next) => {
  const customerMessage = req.path === "/webhook" && req.method === "POST" && req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.length;
  const ticketChange = req.method !== "GET" && /^\/(ticket|tickets|admin\/(send|takeover|release|tickets|messages))(\/|$)/.test(req.path);
  if (customerMessage || ticketChange) res.on("finish", () => { if (res.statusCode < 400) ticketsChanged(); });
  next();
});
// Internal chat, employees and logins are saved to the database after each change.
app.use(["/internal", "/login", "/me"], internalSaveMiddleware);
app.use(activityMiddleware);

const operationsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, callback) => {
    const allowed = /\.(xlsx|xls)$/i.test(file.originalname || "");
    callback(allowed ? null : new Error("Only .xlsx and .xls files are allowed"), allowed);
  },
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError || err?.message === "Only .xlsx and .xls files are allowed") {
    return res.status(400).json({ error: err.message || "Invalid spreadsheet upload" });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ error: "Attachments are too large. Please send smaller files." });
  }
  if (err instanceof SyntaxError && err.status === 400 && err.body) {
    return res.status(400).json({ error: "Invalid request data. Please try the attachment again." });
  }
  return next(err);
});

io.on("connection", (socket) => {
  socket.on("join-internal-room", ({ department }) => {
    if (department) {
      socket.join(department);
    }
  });

  socket.on("join-internal-user", ({ userId }) => {
    if (userId) socket.join(`internal-user-${String(userId)}`);
  });
});

/* ================= FIX: SERVE UPLOADS ================= */
app.use("/uploads", express.static("uploads"));

/* ================= GLOBAL STATE ================= */
if (!global.feedbackActive) global.feedbackActive = {};
if (!global.feedbackTargetTicket) global.feedbackTargetTicket = {};
if (!global.upiActive) global.upiActive = {};
if (!global.adminTakeover) global.adminTakeover = {};
if (!global.retryCount) global.retryCount = {}; // Track retry attempts
if (!global.paytmVerificationAttempts) global.paytmVerificationAttempts = {}; // Paytm retry tracking

if (!global.botSettings) {
  global.botSettings = {
    paytm_verification_enabled: process.env.PAYTM_VERIFICATION_ENABLED === "true",
    auto_close_inactive_tickets: true,
    auto_close_minutes: 5,
    premium_message_mode: true,
  };
}

if (!global.internalUsers) {
  global.internalUsers = [
    ["Deepika", "Accounts", "Accounts Head"],
    ["Sushmitha", "Accounts", "Accounts executive"],
    ["Bala Supriya M", "HR", "HR Manager"],
    ["Yashmittha", "Operations", "Growth Officer"],
    ["Praharsha", "Product", "Product Manager"],
    ["Aparna", "Audit", "Audit Officer"],
    ["Wilson", "Technical", "Technical Executive"],
    ["Kushith", "Operations", "Operations Executive"],
    ["Monish", "Operations", "Operations Executive"],
    ["Srikanta", "Operations", "Operations Executive"],
    ["Vikas", "Operations", "Executive"],
    ["Tanu", "Operations", "Senior Executive"],
    ["Ganesh", "Operations", "Senior Executive"],
    ["Arun", "Operations", "Operations head"],
    ["Yash vardhan", "Operations", "Operations head"],
    ["Shantveer", "Operations", "Direct Sale Manager"],
    ["Xavier", "Technical", "Oprations and Technical Head"],
    ["Sujan", "Technical", "Technician"],
    ["Darshan", "Logistics", "Logistics Executive"],
  ].map(([name, department, role], index) => ({
    id: Date.now() + index,
    username: name.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, ""),
    password: `Snackit@${String(index + 1).padStart(3, "0")}`,
    name,
    department,
    role,
    tags: [],
    isAdmin: false,
  }));
}

if (!global.internalSessions) {
  global.internalSessions = new Map();
}

if (!global.internalChats) {
  global.internalChats = [];
}

if (!global.internalNotifications) {
  global.internalNotifications = [];
}

if (!global.internalSavedReplies) {
  global.internalSavedReplies = [
    { id: "reply-follow-up", title: "Follow-up", text: "I am checking this with the team and will share an update shortly." },
    { id: "reply-resolved", title: "Resolved", text: "This has been resolved. Please reply here if anything else is needed." },
  ];
}

function getInternalTagList(tags) {
  return Array.isArray(tags)
    ? tags.map((tag) => String(tag).trim()).filter(Boolean).filter((tag, index, arr) => arr.indexOf(tag) === index)
    : [];
}

function addInternalNotification({ department, priority, title, targetUsers, message, sourceUser }) {
  const notification = {
    id: Date.now() + Math.random(),
    department,
    priority,
    title,
    targetUsers,
    message,
    sourceUser,
    createdAt: new Date().toISOString(),
  };

  global.internalNotifications.unshift(notification);
  return notification;
}

function getInternalUserKey(user) {
  if (user?.role === "admin") return "admin";
  return String(user?.userId || user?.id || user?.name || "user");
}

/* Direct (one-to-one) chats: department "Direct", visible only to its two members.
   Members are user keys: an employee's id, or "admin". */
function isDirectChat(chat) {
  return chat?.type === "direct";
}

function canSeeInternalChat(chat, user) {
  return !isDirectChat(chat) || (chat.members || []).includes(getInternalUserKey(user));
}

function internalUserNameForKey(key) {
  if (key === "admin") return "Admin";
  return global.internalUsers.find((user) => String(user.id) === String(key))?.name || "Former employee";
}

// Department chats go to the department room; direct chats only to their two members.
function emitInternalChat(chat, event, payload) {
  if (isDirectChat(chat)) {
    (chat.members || []).forEach((key) => io.to(`internal-user-${key}`).emit(event, payload));
  } else {
    io.to(chat.department).emit(event, payload);
  }
}

async function ensurePaytmSettingTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
  } catch (err) {
    console.log("APP SETTINGS TABLE ERROR:", err.message);
  }
}

async function ensureSupportColumns() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS machines (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        location TEXT NOT NULL UNIQUE,
        lat NUMERIC,
        lng NUMERIC,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS customer_risk (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL UNIQUE,
        risk_score INTEGER NOT NULL DEFAULT 0,
        ticket_count INTEGER NOT NULL DEFAULT 0,
        last_ticket_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      ALTER TABLE tickets
        ADD COLUMN IF NOT EXISTS priority TEXT DEFAULT 'normal',
        ADD COLUMN IF NOT EXISTS assigned_to TEXT,
        ADD COLUMN IF NOT EXISTS admin_notes TEXT DEFAULT '',
        ADD COLUMN IF NOT EXISTS reopened_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS last_customer_message_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS machine_id INTEGER REFERENCES machines(id),
        ADD COLUMN IF NOT EXISTS refund_stage TEXT DEFAULT 'RAISED',
        ADD COLUMN IF NOT EXISTS risk_score INTEGER DEFAULT 0,
        ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ
    `);
    await db.query("ALTER TABLE feedback ADD COLUMN IF NOT EXISTS ticket_id INTEGER REFERENCES tickets(id)");
    // What a brand enquiry is about (asked after "Brand Enquiry"): their products in our machines, or a machine.
    await db.query("ALTER TABLE product_leads ADD COLUMN IF NOT EXISTS topic TEXT").catch(() => {});
    await ensureUpiScanColumns(db);
    await ensureAttention(db);
    await ensureTicketChatSchema(db);
    await db.query(`
      INSERT INTO machines (name, location)
      SELECT DISTINCT LEFT(TRIM(location), 200), TRIM(location)
      FROM tickets
      WHERE NULLIF(TRIM(location), '') IS NOT NULL
      ON CONFLICT (location) DO NOTHING
    `);
    await db.query(`
      UPDATE tickets t SET machine_id = m.id
      FROM machines m
      WHERE t.machine_id IS NULL AND LOWER(TRIM(t.location)) = LOWER(m.location)
    `);
    await db.query("UPDATE tickets SET last_customer_message_at = COALESCE(last_customer_message_at, updated_at, created_at)");
    await db.query("UPDATE tickets SET refund_stage = CASE WHEN LOWER(status) IN ('refunded', 'auto_refunded', 'resolved') THEN 'PROCESSED' WHEN state = 'DONE' THEN 'UNDER_REVIEW' ELSE COALESCE(refund_stage, 'RAISED') END WHERE refund_stage IS NULL");
    await ensureOperationsTables();
  } catch (err) {
    console.log("SUPPORT COLUMNS ERROR:", err.message);
  }
}

async function ensureOperationsTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS host_sites (
        id SERIAL PRIMARY KEY, company_name TEXT NOT NULL, contact_name TEXT, contact_phone TEXT,
        contact_email TEXT, address TEXT, city TEXT, sector TEXT, contract_start DATE,
        contract_end DATE, service_charge NUMERIC DEFAULT 0, status TEXT DEFAULT 'active',
        created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS machine_slots (
        id SERIAL PRIMARY KEY, machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        slot_number TEXT NOT NULL, sku_id INTEGER, capacity INTEGER DEFAULT 0, current_stock INTEGER DEFAULT 0,
        low_stock_threshold INTEGER DEFAULT 2, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(machine_id, slot_number)
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS brands (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, contact_email TEXT, contact_phone TEXT,
        onboarded_at TIMESTAMPTZ DEFAULT NOW(), status TEXT DEFAULT 'active', created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS skus (
        id SERIAL PRIMARY KEY, brand_id INTEGER REFERENCES brands(id) ON DELETE SET NULL, name TEXT NOT NULL,
        category TEXT, unit_price NUMERIC DEFAULT 0, onboarded_at TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS stock_movements (
        id SERIAL PRIMARY KEY, machine_slot_id INTEGER REFERENCES machine_slots(id) ON DELETE CASCADE,
        sku_id INTEGER REFERENCES skus(id) ON DELETE SET NULL, change_type TEXT NOT NULL,
        quantity INTEGER NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS site_notes (
        id SERIAL PRIMARY KEY, host_site_id INTEGER NOT NULL REFERENCES host_sites(id) ON DELETE CASCADE,
        note TEXT NOT NULL, created_by TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY, full_name TEXT NOT NULL, phone TEXT, email TEXT,
        enquiry_type TEXT DEFAULT 'other', service_option TEXT, message TEXT, city TEXT,
        stage TEXT DEFAULT 'new', assigned_to TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS import_batches (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL,
        cloudinary_url TEXT,
        uploaded_by TEXT,
        sheet_type TEXT NOT NULL,
        total_rows INTEGER DEFAULT 0,
        success_count INTEGER DEFAULT 0,
        error_count INTEGER DEFAULT 0,
        status TEXT DEFAULT 'processing',
        error_report JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      ALTER TABLE machines
        ADD COLUMN IF NOT EXISTS city TEXT,
        ADD COLUMN IF NOT EXISTS sector TEXT,
        ADD COLUMN IF NOT EXISTS install_date DATE,
        ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS host_site_id INTEGER REFERENCES host_sites(id),
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()
    `);
    await db.query("ALTER TABLE machine_slots ADD COLUMN IF NOT EXISTS sku_id INTEGER REFERENCES skus(id)");
    await db.query("ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS sku_id INTEGER REFERENCES skus(id)");
  } catch (err) {
    console.log("OPERATIONS TABLES ERROR:", err.message);
  }
}

async function loadBotSettingsFromDb() {
  try {
    await ensurePaytmSettingTable();
    await ensureSupportColumns();
    const result = await db.query(
      "SELECT key, value FROM app_settings WHERE key IN ('paytm_verification_enabled', 'auto_close_inactive_tickets', 'auto_close_minutes', 'premium_message_mode', 'admin_logo')"
    );

    for (const row of result.rows) {
      if (row.key === "admin_logo") {
        global.botSettings.admin_logo = row.value;
      } else if (row.key === "auto_close_minutes") {
        const minutes = Number(row.value);
        if (Number.isFinite(minutes) && minutes >= 1 && minutes <= 1440) {
          global.botSettings.auto_close_minutes = minutes;
        }
      } else {
        global.botSettings[row.key] = row.value === "true";
      }
    }
  } catch (err) {
    console.log("LOAD BOT SETTINGS ERROR:", err.message);
  }
}

async function loadPaytmSettingFromDb() {
  try {
    await ensurePaytmSettingTable();
    const result = await db.query(
      "SELECT value FROM app_settings WHERE key = 'paytm_verification_enabled'"
    );

    if (result.rows.length > 0) {
      global.paytmVerificationEnabled = result.rows[0].value === "true";
    } else {
      await db.query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO NOTHING",
        ["paytm_verification_enabled", String(Boolean(global.paytmVerificationEnabled))]
      );
    }
  } catch (err) {
    console.log("LOAD PAYTM SETTING ERROR:", err.message);
  }
}

async function savePaytmSettingToDb(enabled) {
  try {
    await ensurePaytmSettingTable();
    global.botSettings.paytm_verification_enabled = Boolean(enabled);

    await db.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('paytm_verification_enabled', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [String(global.botSettings.paytm_verification_enabled)]
    );
  } catch (err) {
    console.log("SAVE PAYTM SETTING ERROR:", err.message);
  }
}

async function saveBotSetting(key, value) {
  try {
    await ensurePaytmSettingTable();
    global.botSettings[key] = key === "auto_close_minutes"
      ? Number(value)
      : key === "admin_logo" ? String(value || "") : Boolean(value);

    await db.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, String(global.botSettings[key])]
    );
  } catch (err) {
    console.log("SAVE BOT SETTING ERROR:", err.message);
  }
}

function premiumMessage(text) {
  return String(text || "")
    .replace(/[❌✅💳💸🔒📸⚠️📍🔄⏳📦📷🚫💰]/gu, "")   // 👈 added u flag
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function sendPremiumWhatsApp(phone, message) {
  const finalText = global.botSettings?.premium_message_mode === false ? String(message || "") : premiumMessage(message);
  return sendWhatsApp(phone, finalText);
}

/* ================= AUTH CONFIG ================= */
// The shared owner login only works when ADMIN_PASS is set on the server (no admin/admin fallback).
// ADMIN_SECRET_TOKEN, if set, is still accepted as a fixed owner token for scripts.
const SECRET_TOKEN = process.env.ADMIN_SECRET_TOKEN || "";
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "";
const SESSION_DAYS = 30;

/* ================= HELPERS ================= */
function cleanText(text) {
  return (text || "").trim().toLowerCase();
}

function extractMedia(jobData) {
  const mediaUrl =
    jobData?.mediaUrl ||
    jobData?.url ||
    jobData?.image ||
    jobData?.file ||
    null;

  return {
    isImage: Boolean(
      jobData?.isImage ||
        jobData?.type === "image" ||
        jobData?.mediaType === "image" ||
        jobData?.mediaType?.startsWith?.("image") ||
        mediaUrl
    ),
    mediaUrl,
    mediaType: jobData?.mediaType || null,
  };
}

async function uploadToCloudinary(url, type = "image") {
  try {
    if (!url) return null;

    // Already on Cloudinary (the webhook stores customer media as it arrives).
    if (url.includes("res.cloudinary.com")) return url;

    let uploadSource = url;

    if (url.includes("lookaside.fbsbx.com")) {
      const mediaRes = await axios.get(url, {
        responseType: "arraybuffer",
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        },
      });

      const contentType = mediaRes.headers["content-type"] || "image/jpeg";
      const base64 = Buffer.from(mediaRes.data).toString("base64");

      uploadSource = `data:${contentType};base64,${base64}`;
    }

    const result = await cloudinary.uploader.upload(uploadSource, {
      resource_type: type,
    });

    return result.secure_url;
  } catch (err) {
    console.log("Cloudinary Upload Error:", err.response?.data || err.message);
    return null;
  }
}

async function updateTicketByPhone(phone, fields) {
  const keys = Object.keys(fields);
  const values = Object.values(fields);

  const setQuery = keys.map((key, i) => `${key}=$${i + 1}`).join(", ");

  await db.query(
    `UPDATE tickets SET ${setQuery} WHERE phone=$${keys.length + 1}`,
    [...values, phone]
  );
}

async function saveMessageByPhone(phone, sender, message) {
  try {
    const res = await db.query(
      "SELECT id FROM tickets WHERE phone = $1",
      [phone]
    );

    if (!res.rows.length) return;

    const ticketId = res.rows[0].id;

    await db.query(
      "INSERT INTO messages (ticket_id, sender, message) VALUES ($1, $2, $3)",
      [ticketId, sender, message]
    );

    await db.query(
      "UPDATE tickets SET updated_at = NOW(), last_customer_message_at = NOW() WHERE phone = $1",
      [phone]
    );
  } catch (err) {
    console.error("Error saving message:", err);
  }
}

async function saveMessage(ticketId, sender, message) {
  try {
    if (!ticketId) return;
    await db.query(
      "INSERT INTO messages (ticket_id, sender, message) VALUES ($1, $2, $3)",
      [ticketId, sender, message]
    );
  } catch (err) {
    console.error("Error saving message:", err);
  }
}

async function updateTicket(id, fields) {
  const currentResult = await db.query("SELECT phone, state, refund_stage, site_match, paid_machine, machine_source FROM tickets WHERE id=$1", [id]);
  const current = currentResult.rows[0];
  const nextFields = { ...fields };

  if (nextFields.location && !nextFields.machine_id) {
    const location = String(nextFields.location).trim().replace(/\s+/g, " ");
    const machine = await db.query(
      `INSERT INTO machines (name, location) VALUES ($1, $2)
       ON CONFLICT (location) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [location.slice(0, 200), location]
    );
    nextFields.machine_id = machine.rows[0]?.id || null;
    nextFields.location = location;
    // Which of our sites the customer's words point to (see siteMatcher.js), unless the site was
    // already read from the payment screenshot's machine ID or set by hand.
    // The machine too, when the location points to exactly one (siteFields).
    if (!["machine", "manual"].includes(current?.site_match)) Object.assign(nextFields, await siteFields(await matchSite(location).catch(() => ({})), current || {}).catch(() => ({})));
  }

  const nextStage = getRefundStage(nextFields.refund_stage || nextFields.status, nextFields.state || current?.state, current?.refund_stage);
  if (nextStage && nextStage !== current?.refund_stage) nextFields.refund_stage = nextStage;
  if (["resolved", "refunded", "auto_refunded"].includes(String(nextFields.status || "").toLowerCase())) {
    nextFields.resolved_at = new Date();
  }

  const keys = Object.keys(nextFields);
  const values = Object.values(nextFields);

  keys.push("updated_at");
  values.push(new Date());

  const setQuery = keys.map((key, i) => `${key}=$${i + 1}`).join(", ");

  await db.query(
    `UPDATE tickets SET ${setQuery} WHERE id=$${keys.length + 1}`,
    [...values, id]
  );

  await refreshCustomerRisk(id, current?.phone);
  ticketsChanged();

  // Read the payment screenshot in the background; the customer's reply isn't delayed.
  if (nextFields.upi_image) scanUpiScreenshot(id).catch(() => {});

  if (current?.phone && nextFields.refund_stage && nextFields.refund_stage !== current.refund_stage && nextFields.refund_stage !== "PROCESSED") {
    const stageMessages = {
      RAISED: "Your Snackit support request has been raised.",
      VERIFYING: "Your Snackit request is being verified.",
      UNDER_REVIEW: "Your Snackit request is under review by our team.",
      PROCESSED: "Your Snackit request has been processed.",
    };
    await sendWhatsApp(current.phone, stageMessages[nextFields.refund_stage]);
  }
}

function getRefundStage(value, state, currentStage = "RAISED") {
  const normalized = String(value || "").toLowerCase();
  if (["refunded", "auto_refunded", "resolved", "closed"].includes(normalized)) return "PROCESSED";
  if (state === "DONE" || normalized === "processing") return "UNDER_REVIEW";
  if (["STEP1", "STEP2", "STEP2_RETRY", "STEP3", "EXP_IMG", "EXP_UPI", "EXP_UPI_IMG", "PRICE_IMG", "PRICE_UPI", "PRICE_UPI_IMG", "DAM_IMG", "DAM_UPI", "DAM_UPI_IMG", "MULTI_PRODUCT", "MULTI_COUNT", "MULTI_PAY"].includes(state)) return "VERIFYING";
  return currentStage || "RAISED";
}

async function refreshCustomerRisk(ticketId, phone) {
  try {
    if (!phone) return;
    const result = await db.query(
      `SELECT COUNT(*)::int AS count,
              COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS weekly_count,
              COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS monthly_count
       FROM tickets WHERE phone=$1`,
      [phone]
    );
    const row = result.rows[0];
    const riskScore = Math.min(100, Number(row.weekly_count) * 15 + Number(row.monthly_count) * 2);
    await db.query(
      `INSERT INTO customer_risk (phone, risk_score, ticket_count, last_ticket_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW())
       ON CONFLICT (phone) DO UPDATE SET risk_score=EXCLUDED.risk_score,
         ticket_count=EXCLUDED.ticket_count, last_ticket_at=EXCLUDED.last_ticket_at, updated_at=NOW()`,
      [phone, riskScore, row.count]
    );
    await db.query("UPDATE tickets SET risk_score=$1 WHERE id=$2", [riskScore, ticketId]);
  } catch (err) {
    console.log("CUSTOMER RISK ERROR:", err.message);
  }
}

/* ================= VALIDATION FUNCTIONS ================= */

function validateUPIId(upiId) {
  if (!upiId || upiId.length < 5) return false;
  const upiRegex = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9]+$/;
  return upiRegex.test(upiId);
}

function isAlphabetOnly(text) {
  return /^[a-zA-Z\s]+$/.test(text);
}

function isValidTransactionId(text) {
  return /^[a-zA-Z0-9]{5,}$/.test(text);
}

function isValidImage(mediaType) {
  return mediaType === "image" || (mediaType && mediaType.startsWith("image/"));
}

function isVideo(mediaType) {
  return mediaType === "video" || (mediaType && mediaType.startsWith("video/"));
}

function getRetryKey(ticketId, step) {
  return `${ticketId}-${step}`;
}

function incrementRetry(key) {
  if (!global.retryCount[key]) global.retryCount[key] = 0;
  global.retryCount[key]++;
  return global.retryCount[key];
}

function resetRetry(key) {
  delete global.retryCount[key];
}

function getRetryCount(key) {
  return global.retryCount[key] || 0;
}

// A ticket is finished once it's refunded, resolved or closed (by the team or automatically).
function isClosedTicket(ticket) {
  return String(ticket?.state || "").toUpperCase() === "CLOSED"
    || ["closed", "auto_closed", "resolved", "refunded", "auto_refunded"].includes(String(ticket?.status || "").toLowerCase());
}
const CLOSED_TICKET_ERROR = "This ticket is closed. Reopen it first to message the customer or change it.";

async function isDuplicateTransaction(transactionId, ticketId) {
  const result = await db.query(
    `SELECT id FROM tickets
     WHERE id <> $1
       AND (upi_id = $2 OR paytm_transaction_id = $2
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(payments, '[]'::jsonb)) p WHERE p->>'utr' = $2 OR p->>'app_id' = $2))
       AND LOWER(COALESCE(status, '')) NOT IN ('closed', 'auto_closed')
     LIMIT 1`,
    [ticketId, transactionId]
  );
  return result.rows.length > 0;
}

// The customer sends the payment screenshot instead of typing the transaction ID; it is read here.
// The product photo is optional: customers who don't have one reply SKIP.
const PHOTO_OPTIONAL_LINE = "No photo? Reply *SKIP* to continue without it.";
const isSkipPhoto = (text) => /^(skip|no|no photo|no image|don'?t have|dont have one|don'?t have one)[.!]?$/i.test(String(text || "").trim());
const PHOTO_SKIPPED = "👍 No problem, we'll continue without a photo.";

const PAYMENT_SCREENSHOT_PROMPT = `📸 *SEND YOUR UPI PAYMENT SCREENSHOT*

Send the screenshot of this payment from your UPI app (GPay, PhonePe, Paytm…). We'll read the transaction ID from it automatically.

You can also type the transaction ID instead.`;

async function readPaymentScreenshot(mediaUrl) {
  const uploaded = await uploadToCloudinary(mediaUrl);
  if (!uploaded) return null;
  try {
    const file = await axios.get(uploaded, { responseType: "arraybuffer", timeout: 20000 });
    const { result } = await readUpiImage(Buffer.from(file.data));
    return {
      url: uploaded,
      utr: result.utr || null,
      app_id: result.app_txn_id || null,
      app: result.app || null,
      amount: result.amount ?? null,
      amount_uncertain: Boolean(result.amount_uncertain),
    };
  } catch (err) {
    console.log("PAYMENT SCREENSHOT READ ERROR:", err.message);
    return { url: uploaded, utr: null };
  }
}

async function checkPaytm(ticketId, transactionId, from) {
  if (!isPaytmVerificationEnabled()) return false;
  const result = await verifyAndProcessPayment(ticketId, transactionId, from);
  return Boolean(result?.verified || result?.status === "TXN_SUCCESS");
}

// Screenshot received at the transaction-ID step: read the ID, then finish the ticket.
async function finishWithPaymentScreenshot({ ticketId, from, mediaUrl, doneMessage }) {
  await sendWhatsApp(from, "⏳ Reading your payment screenshot...");
  const read = await readPaymentScreenshot(mediaUrl);
  if (!read) return sendWhatsApp(from, "❌ Upload failed. Please send the screenshot again.");
  if (!read.utr) {
    await updateTicket(ticketId, { upi_image: read.url });
    return sendWhatsApp(from, `We saved your screenshot, but couldn't read the transaction ID clearly.

Please type the transaction ID (UTR / UPI Ref No.) shown on it.`);
  }
  if (await isDuplicateTransaction(read.utr, ticketId)) {
    await updateTicket(ticketId, { upi_image: read.url });
    return sendWhatsApp(from, `This transaction (${read.utr}) has already been linked to another request.

If this is a different payment, please send its screenshot or type its transaction ID.`);
  }
  const verified = await checkPaytm(ticketId, read.utr, from);
  await updateTicket(ticketId, { upi_id: read.utr, upi_image: read.url, transaction_verified: verified, state: "DONE", status: "PROCESSING" });
  return sendWhatsApp(from, `Transaction ID *${read.utr}* read from your screenshot.

${doneMessage}`);
}

// They typed the ID after an unreadable screenshot: the screenshot is already saved, so finish.
async function finishWithTypedId({ ticketId, from, transactionId, doneMessage }) {
  if (await isDuplicateTransaction(transactionId, ticketId)) {
    return sendWhatsApp(from, "This transaction has already been linked to another request. Please check the transaction ID or contact support.");
  }
  const verified = await checkPaytm(ticketId, transactionId, from);
  await updateTicket(ticketId, { upi_id: transactionId, transaction_verified: verified, state: "DONE", status: "PROCESSING" });
  return sendWhatsApp(from, doneMessage);
}

/* ---------- Needs a person (see attention.js) ---------- */

// Admin Mode (the bot stops replying), high priority, a "Needs attention" badge, and a
// WhatsApp + push alert to the admins.
async function handOffToAdmin(ticket, from, text, reason) {
  const closed = isClosedTicket(ticket);
  await updateTicket(ticket.id, {
    takeover: true,
    priority: "high",
    status: "OPEN",
    ...(closed ? { category: "MENU", state: "MENU", reopened_at: new Date() } : {}),
    attention_at: new Date(),
    attention_reason: reason,
    attention_text: String(text || "").slice(0, 1000) || null,
  });
  console.log(`🔔 Ticket #${ticket.id} needs attention: ${reason}`);
  sendPushToUsers(db, ["admin"], {
    title: `Ticket #${ticket.id} needs attention`,
    body: `${reason}${text ? `: "${text}"` : ""}`.slice(0, 180),
    view: "tickets",
    ticketId: String(ticket.id),
    phone: from,
  });
  alertAdmins(ticket, text, reason).catch((err) => console.log("ATTENTION ALERT ERROR:", err.message));
  return sendWhatsApp(from, "A support specialist will continue this conversation shortly. Please keep this chat open.");
}

/* ---------- Charged more than once (see multiPayment.js) ---------- */

// One customer's payments are added one message at a time, so two screenshots sent together are both kept.
const paymentLocks = new Map();
function withTicketLock(ticketId, task) {
  const next = (paymentLocks.get(ticketId) || Promise.resolve()).catch(() => {}).then(task);
  paymentLocks.set(ticketId, next);
  next.catch(() => {}).finally(() => { if (paymentLocks.get(ticketId) === next) paymentLocks.delete(ticketId); });
  return next;
}

async function paymentUsedElsewhere(ids, ticketId) {
  for (const id of ids) if (await isDuplicateTransaction(id, ticketId)) return true;
  return false;
}

const customerPhone = (phone) => (phone && !String(phone).startsWith("91") ? `91${phone}` : phone);

// Submits the ticket with the payments sent so far; the refund amount is filled in when every amount is clear.
async function finishChargedPayments(ticket, to, { idle = false } = {}) {
  const payments = ticket.payments || [];
  const withId = payments.find((payment) => paymentId(payment));
  const withImage = payments.find((payment) => payment.image);
  const refund = refundFor(payments, ticket.product_received);
  await updateTicket(ticket.id, {
    upi_id: withId ? paymentId(withId) : null,
    ...(withImage ? { upi_image: withImage.image } : {}),
    ...(refund != null ? { refund_amount: refund } : {}),
    state: "DONE",
    status: "PROCESSING",
  });
  return sendWhatsApp(to, doneMessage(payments, ticket.product_received, { idle }));
}

// A message at the "send payment k of n" step, or a payment sent after the ticket was submitted.
async function handleChargedPayment({ ticketId, from, text, isImage, mediaUrl, mediaType }) {
  if (isVideo(mediaType)) return sendWhatsApp(from, "❌ Please send an *IMAGE* (screenshot), not a video.");
  const incoming = { typed: extractTransactionIds(text) };
  if (isImage && mediaUrl) {
    await sendWhatsApp(from, "⏳ Reading your payment screenshot...");
    const read = await readPaymentScreenshot(mediaUrl);
    if (!read) return sendWhatsApp(from, "❌ Upload failed. Please send the screenshot again.");
    incoming.screenshot = { utr: read.utr, app_id: read.app_id, app: read.app, amount: read.amount, amount_uncertain: read.amount_uncertain, image: read.url, source: "screenshot" };
  }
  const finished = /^(done|finish(ed)?|submit|no more|that'?s all|thats all)[.!]?$/i.test(String(text || "").trim());

  return withTicketLock(ticketId, async () => {
    const ticket = (await db.query("SELECT * FROM tickets WHERE id = $1", [ticketId])).rows[0];
    if (!ticket) return null;
    if (isClosedTicket(ticket)) return sendWhatsApp(from, "Your previous ticket is closed. Reply with 1 to start a new request, or type menu to see the available options.");
    const late = ticket.state !== "MULTI_PAY";
    const total = Number(ticket.charged_times) || 2;
    const withIds = (list) => (list || []).filter((payment) => paymentId(payment)).length;

    if (!incoming.screenshot && !incoming.typed.length) {
      if (late) return sendWhatsApp(from, "✅ Your ticket is already raised. Our team will assist you shortly.");
      if (finished) {
        if (!(ticket.payments || []).length) return sendWhatsApp(from, `Please send at least one payment first.\n\n${paymentPrompt(1, total)}`);
        return finishChargedPayments(ticket, from);
      }
      return sendWhatsApp(from, `❌ Please send the screenshot of the payment, or type its transaction ID.\n\n${paymentPrompt(withIds(ticket.payments) + 1, total)}`);
    }

    const merged = await mergePayments(ticket.payments, incoming, (ids) => paymentUsedElsewhere(ids, ticketId));
    if (merged.added) {
      await db.query("UPDATE tickets SET payments = $2, updated_at = NOW() WHERE id = $1", [ticketId, JSON.stringify(merged.payments)]);
      ticketsChanged();
    }
    const notes = merged.notes.length ? `${merged.notes.join("\n")}\n\n` : "";
    const askForId = "We saved your screenshot, but couldn't read the transaction ID clearly.\n\nPlease type the transaction ID (UTR / UPI Ref No.) shown on it.";

    if (late) {
      if (!merged.added) return sendWhatsApp(from, notes.trim() || "✅ Your ticket is already raised. Our team will assist you shortly.");
      // The refund amount follows the added payment, unless someone on the team typed a different one.
      const before = refundFor(ticket.payments, ticket.product_received);
      const after = refundFor(merged.payments, ticket.product_received);
      const current = Number(ticket.refund_amount) || 0;
      const changes = {};
      if (after != null && (!current || current === before)) changes.refund_amount = after;
      if (!ticket.upi_image && merged.added.image) changes.upi_image = merged.added.image;
      if (Object.keys(changes).length) await updateTicket(ticketId, changes);
      return sendWhatsApp(from, `${notes}✅ This payment has been added to your ticket.${merged.needsId ? `\n\n${askForId}` : ""}`);
    }

    if (merged.needsId) return sendWhatsApp(from, `${notes}${askForId}`);
    const count = withIds(merged.payments);
    if (count >= total) {
      if (notes) await sendWhatsApp(from, notes.trim());
      return finishChargedPayments({ ...ticket, payments: merged.payments }, from);
    }
    if (!merged.added) return sendWhatsApp(from, `${notes}${paymentPrompt(count + 1, total)}`);
    const received = count - withIds(ticket.payments) > 1 ? `✅ ${count} of ${total} payments received.` : receivedMessage(merged.added, count);
    return sendWhatsApp(from, `${notes}${received}\n\n${paymentPrompt(count + 1, total)}`);
  });
}

const DONE_REFUND = `✅ *TICKET SUBMITTED SUCCESSFULLY!*

📋 Your refund request has been received.

🕐 Processing time: 1 working day

Our team will review and process your refund within 24 hours.

Thank you for choosing Snackit!`;
const DONE_EXPIRED = `✅ *TICKET SUBMITTED!*

Your request has been received. We'll review within 24 hours.

Thank you! 🙏`;
const DONE_PRICE = `✅ *TICKET SUBMITTED!*

We've received your complaint. Expected resolution: 24 hours.

Thank you!`;
const DONE_DAMAGED = `✅ *TICKET SUBMITTED!*

We regret the inconvenience. Our team will process this within 24 hours.

Thank you for your patience!`;

// At a transaction-ID step: a screenshot is read automatically; a typed ID after an unreadable
// screenshot finishes the ticket. Returns false when the normal typed-ID steps should continue.
async function handlePaymentStep({ ticketId, from, text, isImage, mediaUrl, mediaType, existingTicket, doneMessage }) {
  if (isImage && mediaUrl && !isVideo(mediaType)) {
    await finishWithPaymentScreenshot({ ticketId, from, mediaUrl, doneMessage });
    return true;
  }
  const typed = String(text || "").trim();
  if (existingTicket.upi_image && typed && isValidTransactionId(typed) && !isAlphabetOnly(typed)) {
    await finishWithTypedId({ ticketId, from, transactionId: typed, doneMessage });
    return true;
  }
  return false;
}

const FINAL_MSG = "✅ Ticket has been raised, we will process your concern soon.";
const MAX_RETRIES = 3;

const BANK_CHECK_MSG = `*Have you checked your bank account statement?*

1️⃣ YES
2️⃣ NO`;

const REFUND_OPTIONS_MSG = `💰 *REFUND OPTIONS*

What's your refund issue?

1️⃣ Product Not Dispensed
2️⃣ Product Issue
3️⃣ Charged Higher Price
4️⃣ Received Damaged Product
5️⃣ Charged More Than Once

Please reply with the number (1-5)`;
const AUTO_CLOSE_TICKET_MINUTES = 5; // Auto-close after 5 minutes of inactivity

function isPaytmVerificationEnabled() {
  return (
    Boolean(global.botSettings?.paytm_verification_enabled) &&
    Boolean(process.env.PAYTM_MERCHANT_ID) &&
    Boolean(process.env.PAYTM_MERCHANT_KEY)
  );
}

async function closeInactiveTicket(ticket) {
  try {
    if (!ticket || !ticket.phone) return;

    let phone = ticket.phone;
    if (phone && !phone.startsWith("91")) {
      phone = "91" + phone;
    }

    const closeMessage =
      "🔒 *Ticket Closed*\n\nNo response was received from your side, so this ticket has been automatically closed.\n\nFor new issues, Type 1.";

    await sendPremiumWhatsApp(phone, closeMessage);

    await db.query(
      "UPDATE tickets SET status='auto_closed', state='CLOSED', updated_at=NOW() WHERE id=$1",
      [ticket.id]
    );

    console.log(`Auto-closed inactive ticket ${ticket.id} for ${phone}`);
  } catch (err) {
    console.log("AUTO CLOSE ERROR:", err.message);
  }
}

async function autoCloseInactiveTickets() {
  try {
    if (global.botSettings?.auto_close_inactive_tickets === false) return;

    const closeMinutes = Math.max(1, Math.min(1440, Number(global.botSettings?.auto_close_minutes) || 5));
    const result = await db.query(
      `
        SELECT *
        FROM tickets
        -- Only conversations the customer abandoned half-way through the bot's steps.
        -- Submitted requests (DONE) wait for the team, and taken-over chats wait for an
        -- admin; neither is the customer's silence, so they are never auto-closed.
        WHERE LOWER(COALESCE(status, '')) NOT IN ('closed', 'auto_closed', 'resolved', 'refunded', 'auto_refunded', 'processing')
          AND COALESCE(state, '') NOT IN ('CLOSED', 'DONE')
          AND COALESCE(takeover, FALSE) = FALSE
          AND COALESCE(last_customer_message_at, updated_at) < NOW() - ($1 * INTERVAL '1 minute')
      `,
      [closeMinutes]
    );

    for (const ticket of result.rows) {
      // "Charged more than once": finding every payment takes time, so after 30 quiet minutes the
      // payments already sent are submitted instead of the ticket being closed.
      if (ticket.state === "MULTI_PAY" && (ticket.payments || []).length) {
        const quietMinutes = (Date.now() - new Date(ticket.last_customer_message_at || ticket.updated_at).getTime()) / 60000;
        if (quietMinutes < Math.max(30, closeMinutes)) continue;
        await withTicketLock(ticket.id, async () => {
          const fresh = (await db.query("SELECT * FROM tickets WHERE id = $1", [ticket.id])).rows[0];
          if (fresh?.state === "MULTI_PAY") await finishChargedPayments(fresh, customerPhone(fresh.phone), { idle: true });
        }).catch((err) => console.log("CHARGED PAYMENTS SUBMIT ERROR:", err.message));
        continue;
      }
      await closeInactiveTicket(ticket);
    }
  } catch (err) {
    console.log("AUTO CLOSE CHECK ERROR:", err.message);
  }
}

/* ================= PAYTM PAYMENT VERIFICATION ================= */
async function verifyAndProcessPayment(ticketId, upiId, from) {
  try {
    console.log("🔍 Verifying payment on Paytm for Order ID:", upiId);

    // Call Paytm API
    const paytmResult = await verifyPaymentOnPaytm(upiId);

    console.log("✅ Paytm Response:", paytmResult);

    // Store verification in DB
    await storePaytmVerification(ticketId, paytmResult);

    return paytmResult;
  } catch (err) {
    console.error("❌ Payment verification error:", err.message);
    return {
      status: "ERROR",
      verified: false,
      message: "Could not verify payment",
    };
  }
}

/* ================= BOT MESSAGE PROCESSOR - PAYTM INTEGRATED ================= */
async function processMessage(jobData) {
  console.log("JOB RECEIVED:", jobData);

  try {
    const { ticketId, from, text } = jobData || {};

    if (!ticketId || !from) {
      console.log("Missing ticketId or from");
      return;
    }

    const { isImage, mediaUrl, mediaType } = extractMedia(jobData);
    const message = cleanText(text);

    const res = await db.query("SELECT * FROM tickets WHERE id=$1", [ticketId]);

    if (!res.rows.length) {
      console.log("Ticket not found");
      return;
    }

    const existingTicket = res.rows[0];

    if (global.feedbackTargetTicket[from] && !["FEEDBACK", "RATING", "COMMENT"].includes(existingTicket.state)) {
      await updateTicket(ticketId, { category: "FEEDBACK", state: "RATING", main_issue: "Feedback" });
    }

    

    let state = existingTicket.state || "START";
    let category = existingTicket.category || null;
    let subIssue = existingTicket.sub_issue || null;

    if (global.feedbackTargetTicket[from]) {
      category = "FEEDBACK";
      state = "RATING";
    }

    state = typeof state === "string" ? state.trim().toUpperCase() : "START";
    category = typeof category === "string" ? category.trim().toUpperCase() : null;
    subIssue = typeof subIssue === "string" ? subIssue.trim() : null;

    console.log("STATE:", state);
    console.log("CATEGORY:", category);
    console.log("SUB ISSUE:", subIssue);

    if (message === "menu" || message === "back") {
      await updateTicket(ticketId, { category: "MENU", state: "MENU", status: "OPEN", takeover: false });
      return sendWhatsApp(from, "Main menu\n\n1. Refund support\n2. Product enquiry\n3. Share feedback\n\nReply with 1, 2, or 3.");
    }

        if (message === "restart" || message === "reset") {
      await updateTicket(ticketId, {
        category: null,
        main_issue: null,
        sub_issue: null,
        state: "START",
        status: "OPEN",
        takeover: false,
      });
      return sendWhatsApp(from, "Let us start again. Please reply with 1 for refund support, 2 for product enquiry, or 3 to share feedback.");
    }

    // ADMIN TAKEOVER CHECK — after recovery commands, so users are never permanently stuck
    if (existingTicket.takeover === true || existingTicket.takeover === "true") {
      console.log("Admin handling this chat");
      return;
    }

    // No "talk to admin" option in the menus: the bot reads the message and hands the chat to the
    // team when they ask for a person, are upset, or write something the options don't cover (see attention.js).
    const choiceKey = getRetryKey(ticketId, `CHOICE-${category}-${state}`);
    const reason = attentionReason({
      category, state, text, isImage,
      hasTransactionIds: extractTransactionIds(text).length > 0,
      misses: getRetryCount(choiceKey),
    });
    if (reason) {
      resetRetry(choiceKey);
      return handOffToAdmin(existingTicket, from, text, reason);
    }
    const expected = isImage ? null : isExpectedAnswer(category, state, text);
    if (expected === true) resetRetry(choiceKey);
    else if (expected === false) incrementRetry(choiceKey);

        // Recover tickets stuck after max retries — otherwise these get zero replies forever
    if (["FAILED_STEP1", "FAILED_STEP2", "FAILED_STEP3"].includes(state)) {
      return sendWhatsApp(
        from,
        `❌ We couldn't process your last request after multiple attempts.\n\nType *restart* to start over, or type *agent* to talk to a support specialist.`
      );
    }

    // Already closed or done states
    if (state === "DONE") {
      // "Charged more than once": a payment sent after the ticket was submitted is still added to it.
      if (subIssue === CHARGED_MORE_THAN_ONCE && (isImage || extractTransactionIds(text).length)) {
        return handleChargedPayment({ ticketId, from, text, isImage, mediaUrl, mediaType });
      }
      return sendWhatsApp(
        from,
        "✅ Your ticket is already raised. Our team will assist you shortly."
      );
    }

    if (state === "CLOSED") {
      if (message === "1") {
        await updateTicket(ticketId, {
          category: "MENU",
          state: "MENU",
          status: "OPEN",
          takeover: false,
          reopened_at: new Date(),
        });
        return sendWhatsApp(from, "Your request has been reopened.\n\n1. Refund support\n2. Product enquiry\n3. Share feedback\n\nReply with 1, 2, or 3.");
      }

      return sendWhatsApp(
        from,
        "Your previous ticket is closed. Reply with 1 to start a new request, or type menu to see the available options."
      );
    }

    // INITIAL MENU
    if (!category) {
      await updateTicket(ticketId, { category: "MENU" });

      return sendWhatsApp(
        from,
        `👋 *WELCOME TO SNACKIT!*

How can we help you today?

1️⃣ Refund Need
2️⃣ Product Enquiry
3️⃣ Share Feedback

Please reply with the number (1, 2, or 3)`
      );
    }

    // CATEGORY SELECTION
    if (category === "MENU") {
      if (message === "1") {
        await updateTicket(ticketId, {
          category: "REFUND",
          state: "BANK_CHECK",
        });

        return sendWhatsApp(from, BANK_CHECK_MSG);
      }

      if (message === "2") {
        await updateTicket(ticketId, {
          category: "PRODUCT",
          state: "OPTIONS",
        });

        return sendWhatsApp(
          from,
          `🛍️ *PRODUCT ENQUIRY*

What would you like to do?

1️⃣ Brand Enquiry
2️⃣ Partnership/Collaboration

Please reply with the number (1 or 2)`
        );
      }

      if (message === "3") {
        await updateTicket(ticketId, {
          category: "FEEDBACK",
          state: "RATING",
        });

        return sendWhatsApp(
          from,
          `⭐ *RATE YOUR EXPERIENCE*

Please rate us on a scale of 1-5:
1️⃣ Very Bad
2️⃣ Bad
3️⃣ Average
4️⃣ Good
5️⃣ Excellent

Reply with your rating (1-5)`
        );
      }

      return sendWhatsApp(
        from,
        `❌ Invalid option. Please reply with *1*, *2*, or *3* only.`
      );
    }

    // ===== REFUND LOGIC =====
    if (category === "REFUND") {
      // Ask whether the customer checked their bank statement before showing refund options.
      // On "No" the ticket stays open, so autoCloseInactiveTickets closes it if they don't reply.
      if (state === "BANK_CHECK") {
        if (message === "1") {
          await updateTicket(ticketId, { state: "MAIN" });
          return sendWhatsApp(from, REFUND_OPTIONS_MSG);
        }

        if (message === "2") {
          return sendWhatsApp(
            from,
            `🏦 *Please check your bank statement*

Kindly check your bank account statement and come back to us.

If the amount is not refunded, reply with *1* to raise a ticket.`
          );
        }

        return sendWhatsApp(from, `❌ Invalid option. Please reply with *1* or *2* only.`);
      }

      if (state === "MAIN") {
        const map = {
          "1": "Product Not Dispensed",
          "2": "Product Issue",
          "3": "Charged Higher MRP",
          "4": "Received Damaged Product",
          "5": CHARGED_MORE_THAN_ONCE,
        };

        if (!map[message]) {
          return sendWhatsApp(
            from,
            `❌ Invalid choice. Please reply with *1*, *2*, *3*, *4*, or *5* only.`
          );
        }

        subIssue = map[message];

        await updateTicket(ticketId, {
          main_issue: "Refund",
          sub_issue: subIssue,
          state: "LOCATION",
        });

        return sendWhatsApp(
          from,
          `📍 *MACHINE LOCATION REQUIRED*

Please share the machine location along with the company/store name.

Example: "Bangalore Airport Terminal 2, TCS Canteen"`
        );
      }

      // Location step (every refund issue): a reply that isn't a place is asked again, so the
      // ticket gets a real location; after two more tries the chat goes to the team.
      if (state === "LOCATION" && text && text.trim().length >= 5) {
        const locationKey = getRetryKey(ticketId, "LOCATION_CHECK");
        const problem = locationProblem(text, await matchSite(text).catch(() => null));
        if (problem) {
          incrementRetry(locationKey);
          if (getRetryCount(locationKey) >= 3) {
            resetRetry(locationKey);
            return handOffToAdmin(existingTicket, from, text, "Couldn't give the machine location");
          }
          return sendWhatsApp(from, LOCATION_AGAIN);
        }
        resetRetry(locationKey);
      }

      // PRODUCT NOT DISPENSED
      if (subIssue === "Product Not Dispensed") {
        if (state === "LOCATION") {
          if (!text || text.length < 5) {
            return sendWhatsApp(
              from,
              `❌ Please provide a valid location. Include store name and city.`
            );
          }

          await updateTicket(ticketId, {
            location: text,
            state: "STEP1",
          });

          return sendWhatsApp(
            from,
            `📸 *SEND PRODUCT IMAGE*

Please send a clear photo of the product/machine where issue occurred.

⚠️ Make sure:
✓ Image is clear and visible
✓ You can see the product/machine clearly

${PHOTO_OPTIONAL_LINE}`
          );
        }

        if (state === "STEP1") {
          const retryKey = getRetryKey(ticketId, "STEP1_IMAGE");

          if (!isImage && isSkipPhoto(text)) {
            resetRetry(retryKey);
            await updateTicket(ticketId, { state: "STEP2" });
            return sendWhatsApp(from, `${PHOTO_SKIPPED}\n\n${PAYMENT_SCREENSHOT_PROMPT}`);
          }

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            if (retries >= MAX_RETRIES) {
              await updateTicket(ticketId, { state: "FAILED_STEP1" });
              return sendWhatsApp(
                from,
                `❌ Maximum attempts exceeded for image upload. Please type *1* to restart or contact support.`
              );
            }

            return sendWhatsApp(
              from,
              `❌ Please send an *IMAGE*, not a video.

Attempt ${retries}/${MAX_RETRIES}

Send a clear photo of the product/machine.`
            );
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            if (retries >= MAX_RETRIES) {
              await updateTicket(ticketId, { state: "FAILED_STEP1" });
              return sendWhatsApp(
                from,
                `❌ Could not process image. Please type *1* to restart.`
              );
            }

            return sendWhatsApp(
              from,
              `❌ Image not received properly.

Attempt ${retries}/${MAX_RETRIES}

Please send a clear photo.

${PHOTO_OPTIONAL_LINE}`
            );
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            if (retries >= MAX_RETRIES) {
              await updateTicket(ticketId, { state: "FAILED_STEP1" });
              return sendWhatsApp(
                from,
                `❌ Image upload failed multiple times. Please type *1* to restart.`
              );
            }

            return sendWhatsApp(
              from,
              `❌ Upload failed. Attempt ${retries}/${MAX_RETRIES}

Please try again.`
            );
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            image: uploaded,
            state: "STEP2",
          });

          return sendWhatsApp(
            from,
            `✅ Image received!

${PAYMENT_SCREENSHOT_PROMPT}`
          );
        }

        if (state === "STEP2") {
          const retryKey = getRetryKey(ticketId, "STEP2_UPI");

          const paymentStep = await handlePaymentStep({ ticketId, from, text, isImage, mediaUrl, mediaType, existingTicket, doneMessage: DONE_REFUND });
          if (paymentStep) return;

          const transactionId = text.trim();

          if (!transactionId) {
            return sendWhatsApp(
              from,
              `❌ Please enter a valid transaction ID.`
            );
          }

          if (await isDuplicateTransaction(transactionId, ticketId)) {
            return sendWhatsApp(from, "This transaction has already been linked to another request. Please check the transaction ID or contact support.");
          }

          if (!isPaytmVerificationEnabled()) {
            resetRetry(retryKey);
            await updateTicket(ticketId, {
              upi_id: transactionId,
              transaction_verified: false,
              state: "STEP3",
            });

            return sendWhatsApp(
              from,
              `✅ *Transaction ID received!*

📸 *SEND UPI TRANSACTION SCREENSHOT*

Please send a screenshot of the transaction from your payment app.

⚠️ Make sure:
✓ Screenshot shows date & time
✓ Transaction amount is visible
✓ Status is clear`
            );
          }

          // Check if it's alphabetic only
          if (isAlphabetOnly(text)) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            return sendWhatsApp(
              from,
              `❌ Transaction ID contains only letters. This is invalid.

Attempt ${retries}/${MAX_RETRIES}

Transaction ID should have numbers. Example: "36263772828822"`
            );
          }

          // Validate format
          if (!isValidTransactionId(text)) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            if (retries >= MAX_RETRIES) {
              await updateTicket(ticketId, { state: "FAILED_STEP2" });
              return sendWhatsApp(
                from,
                `❌ Invalid Transaction ID format after multiple attempts. Please type *1* to restart.`
              );
            }

            return sendWhatsApp(
              from,
              `❌ Invalid Transaction ID.

Attempt ${retries}/${MAX_RETRIES}

Transaction ID should be alphanumeric (numbers & letters only, no spaces).

Example: "UTR123456789ABC" or "1234567890"`
            );
          }

          // ========== 🔥 PAYTM VERIFICATION STARTS HERE ==========
          resetRetry(retryKey);

          if (!isPaytmVerificationEnabled()) {
            await updateTicket(ticketId, {
              upi_id: transactionId,
              transaction_verified: false,
              state: "STEP3",
            });

            return sendWhatsApp(
              from,
              `✅ *Transaction ID received!*

📸 *SEND UPI TRANSACTION SCREENSHOT*

Please send a screenshot of the transaction from your payment app.

⚠️ Make sure:
✓ Screenshot shows date & time
✓ Transaction amount is visible
✓ Status is clear`
            );
          }

          // Send "Verifying..." message
          await sendWhatsApp(
            from,
            `⏳ *VERIFYING PAYMENT*

Please wait while we verify your transaction on Paytm...`
          );

          // Call Paytm verification
          const paytmResult = await verifyAndProcessPayment(
            ticketId,
            transactionId,
            from
          );

          console.log("🔍 Paytm Result:", paytmResult);

          // ========== HANDLE PAYTM RESPONSES ==========
          if (paytmResult.status === "TXN_SUCCESS" || paytmResult.verified) {
            // ✅ PAYMENT SUCCESSFUL - AUTO-ADVANCE
            await updateTicket(ticketId, {
              upi_id: transactionId,
              transaction_verified: true,
              state: "STEP3",
            });

            return sendWhatsApp(
              from,
              `✅ *PAYMENT VERIFIED!*

Transaction Status: *SUCCESS*
Transaction ID: ${paytmResult.txnId || transactionId}
Amount: ₹${paytmResult.amount || "N/A"}

📸 *SEND UPI TRANSACTION SCREENSHOT*

Please send a screenshot of the transaction from your payment app.

⚠️ Make sure:
✓ Screenshot shows date & time
✓ Transaction amount is visible
✓ Status is clear`
            );
          } else if (
            paytmResult.status === "TXN_FAILURE" ||
            paytmResult.status === "FAILED"
          ) {
            // ❌ PAYMENT FAILED
            await updateTicket(ticketId, {
              upi_id: transactionId,
              transaction_verified: false,
              paytm_status: "FAILED",
              state: "STEP2_RETRY",
            });

            return sendWhatsApp(
              from,
              `❌ *PAYMENT VERIFICATION FAILED*

Transaction Status: *FAILED*
Error: ${paytmResult.message || "Payment was not successful"}

🔄 *RETRY PAYMENT*

Please check your payment and try with a different transaction ID, or:
1. Retry with another transaction ID
2. Type *1* to restart the process
3. Contact support for assistance

What would you like to do?`
            );
          } else if (paytmResult.status === "PENDING") {
            // ⏳ PAYMENT PENDING
            return sendWhatsApp(
              from,
              `⏳ *PAYMENT PENDING*

Transaction Status: *PENDING*

Your payment is still being processed. This usually takes 1-2 minutes.

🔄 *PLEASE WAIT*

Please try again in a moment. If it still shows pending:
1. Check your bank/payment app for confirmation
2. If money was deducted, share the screenshot
3. If not, type *1* to restart

Type "retry" to verify again.`
            );
          } else if (paytmResult.status === "TXN_INITIATED") {
            // 🔄 PROCESSING
            return sendWhatsApp(
              from,
              `🔄 *PAYMENT PROCESSING*

Transaction Status: *PROCESSING*

Your payment is being processed. Please wait a moment.

Type "retry" to check status again, or share a screenshot if payment was completed.`
            );
          } else if (paytmResult.status === "ERROR" || !paytmResult.verified) {
            // ⚠️ API ERROR OR UNKNOWN
            return sendWhatsApp(
              from,
              `⚠️ *VERIFICATION ERROR*

We couldn't verify your payment at this moment:
${paytmResult.message || "Unknown error"}

📸 *PLEASE SEND SCREENSHOT INSTEAD*

For now, please send a screenshot of your transaction receipt from your payment app. Our team will verify it manually.

⚠️ Make sure:
✓ Screenshot shows transaction details clearly
✓ Transaction ID is visible
✓ Status and amount are clear`
            );
          }
        }

        if (state === "STEP2_RETRY") {
          // User retrying after payment failed
          if (message === "retry" || isValidTransactionId(text)) {
            const newTransactionId = isValidTransactionId(text)
              ? text.trim()
              : null;

            if (newTransactionId) {
              // Try verification again
              await sendWhatsApp(from, `⏳ Verifying new transaction...`);

              const paytmResult = await verifyAndProcessPayment(
                ticketId,
                newTransactionId,
                from
              );

              if (paytmResult.verified) {
                await updateTicket(ticketId, {
                  upi_id: newTransactionId,
                  transaction_verified: true,
                  state: "STEP3",
                });

                return sendWhatsApp(
                  from,
                  `✅ *PAYMENT VERIFIED!*\n\n📸 Now send your transaction screenshot.`
                );
              } else {
                return sendWhatsApp(
                  from,
                  `❌ This transaction also failed. \n\nPlease send a screenshot of a successful transaction instead.`
                );
              }
            } else {
              return sendWhatsApp(
                from,
                `❌ Invalid transaction ID. Please try again with correct format.`
              );
            }
          }

          return sendWhatsApp(
            from,
            `Please enter a valid transaction ID or type "1" to restart.`
          );
        }

        if (state === "STEP3") {
          const retryKey = getRetryKey(ticketId, "STEP3_IMAGE");

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            if (retries >= MAX_RETRIES) {
              await updateTicket(ticketId, { state: "FAILED_STEP3" });
              return sendWhatsApp(
                from,
                `❌ Maximum attempts exceeded. Please type *1* to restart.`
              );
            }

            return sendWhatsApp(
              from,
              `❌ Please send an *IMAGE*, not a video.

Attempt ${retries}/${MAX_RETRIES}

Send your transaction screenshot.`
            );
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            if (retries >= MAX_RETRIES) {
              await updateTicket(ticketId, { state: "FAILED_STEP3" });
              return sendWhatsApp(
                from,
                `❌ Image could not be processed. Please type *1* to restart.`
              );
            }

            return sendWhatsApp(
              from,
              `❌ Screenshot not received.

Attempt ${retries}/${MAX_RETRIES}

Please send your UPI transaction screenshot.`
            );
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            incrementRetry(retryKey);
            const retries = getRetryCount(retryKey);

            if (retries >= MAX_RETRIES) {
              await updateTicket(ticketId, { state: "FAILED_STEP3" });
              return sendWhatsApp(
                from,
                `❌ Upload failed multiple times. Please type *1* to restart.`
              );
            }

            return sendWhatsApp(
              from,
              `❌ Upload failed. Attempt ${retries}/${MAX_RETRIES}

Try again.`
            );
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            upi_image: uploaded,
            state: "DONE",
            status: "PROCESSING",
          });

          return sendWhatsApp(
            from,
            `✅ *TICKET SUBMITTED SUCCESSFULLY!*

📋 Your refund request has been received and verified.

🕐 Processing time: 1 working day

💳 Payment Status: VERIFIED ✅

Our team will review and process your refund within 24 hours.

Thank you for choosing Snackit!`
          );
        }
      }

      // PRODUCT ISSUE
      if (subIssue === "Product Issue") {
        if (state === "LOCATION") {
          if (!text || text.length < 5) {
            return sendWhatsApp(
              from,
              `❌ Please provide a valid location.`
            );
          }

          await updateTicket(ticketId, {
            location: text,
            state: "EXP_IMG",
          });

          return sendWhatsApp(
            from,
            `📸 *SEND PRODUCT IMAGE*

Please send a clear photo showing the expiry date or damage.

${PHOTO_OPTIONAL_LINE}`
          );
        }

        if (state === "EXP_IMG") {
          const retryKey = getRetryKey(ticketId, "EXP_IMG");

          if (!isImage && isSkipPhoto(text)) {
            resetRetry(retryKey);
            await updateTicket(ticketId, { state: "EXP_UPI" });
            return sendWhatsApp(from, `${PHOTO_SKIPPED}\n\n${PAYMENT_SCREENSHOT_PROMPT}`);
          }

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Please send an *IMAGE*, not a video.`);
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Image not received. Please try again.\n\n${PHOTO_OPTIONAL_LINE}`);
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            return sendWhatsApp(from, `❌ Upload failed. Please try again.`);
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            image: uploaded,
            state: "EXP_UPI",
          });

          return sendWhatsApp(
            from,
            `✅ Image received!

${PAYMENT_SCREENSHOT_PROMPT}`
          );
        }

        if (state === "EXP_UPI") {
          const retryKey = getRetryKey(ticketId, "EXP_UPI");

          const paymentStep = await handlePaymentStep({ ticketId, from, text, isImage, mediaUrl, mediaType, existingTicket, doneMessage: DONE_EXPIRED });
          if (paymentStep) return;

          if (isAlphabetOnly(text)) {
            incrementRetry(retryKey);
            return sendWhatsApp(
              from,
              `❌ Transaction ID should contain numbers. Please re-enter.`
            );
          }

          if (!isValidTransactionId(text)) {
            incrementRetry(retryKey);
            return sendWhatsApp(
              from,
              `❌ Invalid Transaction ID format. Try again.`
            );
          }

          resetRetry(retryKey);

          // Verify payment
          const paytmResult = await verifyAndProcessPayment(
            ticketId,
            text.trim(),
            from
          );

          if (paytmResult.verified) {
            await updateTicket(ticketId, {
              upi_id: text.trim(),
              transaction_verified: true,
              state: "EXP_UPI_IMG",
            });

            return sendWhatsApp(
              from,
              `✅ Payment Verified!

📸 *SEND TRANSACTION SCREENSHOT*

Please send your transaction screenshot.`
            );
          } else {
            await updateTicket(ticketId, {
              upi_id: text.trim(),
              transaction_verified: false,
            });

            return sendWhatsApp(
              from,
              `⚠️ Payment verification failed or pending.

📸 Please send your transaction screenshot anyway. Our team will verify manually.`
            );
          }
        }

        if (state === "EXP_UPI_IMG") {
          const retryKey = getRetryKey(ticketId, "EXP_UPI_IMG");

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Please send an *IMAGE*, not a video.`);
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Screenshot not received. Try again.`);
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            return sendWhatsApp(from, `❌ Upload failed. Try again.`);
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            upi_image: uploaded,
            state: "DONE",
            status: "PROCESSING",
          });

          return sendWhatsApp(
            from,
            `✅ *TICKET SUBMITTED!*

Your request has been received. We'll review within 24 hours.

Thank you! 🙏`
          );
        }
      }

      // CHARGED HIGHER MRP
      if (subIssue === "Charged Higher MRP") {
        if (state === "LOCATION") {
          if (!text || text.length < 5) {
            return sendWhatsApp(
              from,
              `Please provide a valid location.`
            );
          }

          await updateTicket(ticketId, {
            location: text,
            state: "PRICE_IMG",
          });

          return sendWhatsApp(
            from,
            `📸 *SEND PRODUCT PRICE IMAGE*

Show the product with its price tag clearly visible.

${PHOTO_OPTIONAL_LINE}`
          );
        }

        if (state === "PRICE_IMG") {
          const retryKey = getRetryKey(ticketId, "PRICE_IMG");

          if (!isImage && isSkipPhoto(text)) {
            resetRetry(retryKey);
            await updateTicket(ticketId, { state: "PRICE_UPI" });
            return sendWhatsApp(from, `${PHOTO_SKIPPED}\n\n${PAYMENT_SCREENSHOT_PROMPT}`);
          }

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Please send an *IMAGE*, not a video.`);
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Image not received. Try again.\n\n${PHOTO_OPTIONAL_LINE}`);
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            return sendWhatsApp(from, `❌ Upload failed. Try again.`);
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            image: uploaded,
            state: "PRICE_UPI",
          });

          return sendWhatsApp(
            from,
            `Image received!

${PAYMENT_SCREENSHOT_PROMPT}`
          );
        }

        if (state === "PRICE_UPI") {
          const retryKey = getRetryKey(ticketId, "PRICE_UPI");

          const paymentStep = await handlePaymentStep({ ticketId, from, text, isImage, mediaUrl, mediaType, existingTicket, doneMessage: DONE_PRICE });
          if (paymentStep) return;

          if (isAlphabetOnly(text)) {
            incrementRetry(retryKey);
            return sendWhatsApp(
              from,
              `❌ Transaction ID should have numbers. Please re-enter.`
            );
          }

          if (!isValidTransactionId(text)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Invalid Transaction ID format. Try again.`);
          }

          resetRetry(retryKey);

          const paytmResult = await verifyAndProcessPayment(
            ticketId,
            text.trim(),
            from
          );

          if (paytmResult.verified) {
            await updateTicket(ticketId, {
              upi_id: text.trim(),
              transaction_verified: true,
              state: "PRICE_UPI_IMG",
            });

            return sendWhatsApp(
              from,
              `✅ Payment Verified!

📸 *SEND TRANSACTION SCREENSHOT*`
            );
          } else {
            return sendWhatsApp(
              from,
              `⚠️ Payment verification pending.

📸 Please send your screenshot. We'll verify manually.`
            );
          }
        }

        if (state === "PRICE_UPI_IMG") {
          const retryKey = getRetryKey(ticketId, "PRICE_UPI_IMG");

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Please send an *IMAGE*, not a video.`);
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Screenshot not received. Try again.`);
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            return sendWhatsApp(from, `❌ Upload failed. Try again.`);
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            upi_image: uploaded,
            state: "DONE",
            status: "PROCESSING",
          });

          return sendWhatsApp(
            from,
            `✅ *TICKET SUBMITTED!*

We've received your complaint. Expected resolution: 24 hours.

Thank you!`
          );
        }
      }

      // RECEIVED DAMAGED PRODUCT
      if (subIssue === "Received Damaged Product") {
        if (state === "LOCATION") {
          if (!text || text.length < 5) {
            return sendWhatsApp(
              from,
              `❌ Please provide a valid location.`
            );
          }

          await updateTicket(ticketId, {
            location: text,
            state: "DAM_IMG",
          });

          return sendWhatsApp(
            from,
            `📸 *SEND DAMAGED PRODUCT IMAGE*

Show the damage clearly in the photo.

${PHOTO_OPTIONAL_LINE}`
          );
        }

        if (state === "DAM_IMG") {
          const retryKey = getRetryKey(ticketId, "DAM_IMG");

          if (!isImage && isSkipPhoto(text)) {
            resetRetry(retryKey);
            await updateTicket(ticketId, { state: "DAM_UPI" });
            return sendWhatsApp(from, `${PHOTO_SKIPPED}\n\n${PAYMENT_SCREENSHOT_PROMPT}`);
          }

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Please send an *IMAGE*, not a video.`);
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Image not received. Try again.\n\n${PHOTO_OPTIONAL_LINE}`);
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            return sendWhatsApp(from, `❌ Upload failed. Try again.`);
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            image: uploaded,
            state: "DAM_UPI",
          });

          return sendWhatsApp(
            from,
            `✅ Image received!

${PAYMENT_SCREENSHOT_PROMPT}`
          );
        }

        if (state === "DAM_UPI") {
          const retryKey = getRetryKey(ticketId, "DAM_UPI");

          const paymentStep = await handlePaymentStep({ ticketId, from, text, isImage, mediaUrl, mediaType, existingTicket, doneMessage: DONE_DAMAGED });
          if (paymentStep) return;

          if (isAlphabetOnly(text)) {
            incrementRetry(retryKey);
            return sendWhatsApp(
              from,
              `❌ Transaction ID should have numbers. Please re-enter.`
            );
          }

          if (!isValidTransactionId(text)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Invalid Transaction ID format. Try again.`);
          }

          resetRetry(retryKey);

          const paytmResult = await verifyAndProcessPayment(
            ticketId,
            text.trim(),
            from
          );

          if (paytmResult.verified) {
            await updateTicket(ticketId, {
              upi_id: text.trim(),
              transaction_verified: true,
              state: "DAM_UPI_IMG",
            });

            return sendWhatsApp(
              from,
              `✅ Payment Verified!

📸 *SEND TRANSACTION SCREENSHOT*`
            );
          } else {
            return sendWhatsApp(
              from,
              `⚠️ Payment verification pending.

📸 Please send your screenshot.`
            );
          }
        }

        if (state === "DAM_UPI_IMG") {
          const retryKey = getRetryKey(ticketId, "DAM_UPI_IMG");

          if (isVideo(mediaType)) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Please send an *IMAGE*, not a video.`);
          }

          if (!isImage || !mediaUrl) {
            incrementRetry(retryKey);
            return sendWhatsApp(from, `❌ Screenshot not received. Try again.`);
          }

          const uploaded = await uploadToCloudinary(mediaUrl);

          if (!uploaded) {
            return sendWhatsApp(from, `❌ Upload failed. Try again.`);
          }

          resetRetry(retryKey);
          await updateTicket(ticketId, {
            upi_image: uploaded,
            state: "DONE",
            status: "PROCESSING",
          });

          return sendWhatsApp(
            from,
            `✅ *TICKET SUBMITTED!*

We regret the inconvenience. Our team will process this within 24 hours.

Thank you for your patience!`
          );
        }
      }

      // CHARGED MORE THAN ONCE (see multiPayment.js)
      if (subIssue === CHARGED_MORE_THAN_ONCE) {
        if (state === "LOCATION") {
          if (!text || text.length < 5) {
            return sendWhatsApp(from, `❌ Please provide a valid location. Include store name and city.`);
          }
          await updateTicket(ticketId, { location: text, state: "MULTI_PRODUCT" });
          return sendWhatsApp(from, PRODUCT_QUESTION);
        }

        if (state === "MULTI_PRODUCT") {
          const gotProduct = message === "1" || /^yes\b/.test(message) ? true : message === "2" || /^no\b/.test(message) ? false : null;
          if (gotProduct === null) return sendWhatsApp(from, `❌ Invalid option. Please reply with *1* or *2* only.`);
          await updateTicket(ticketId, { product_received: gotProduct, state: "MULTI_COUNT" });
          return sendWhatsApp(from, COUNT_QUESTION);
        }

        if (state === "MULTI_COUNT") {
          // A screenshot straight away: taken as the first of two payments.
          if (isImage) {
            await updateTicket(ticketId, { charged_times: 2, payments: "[]", state: "MULTI_PAY" });
            return handleChargedPayment({ ticketId, from, text, isImage, mediaUrl, mediaType });
          }
          const count = parseChargeCount(text);
          if (count === 1) {
            return sendWhatsApp(from, `This option is for payments charged more than once. If you were charged only once, type *restart* and choose the issue that matches.

Otherwise, reply with the number of times you were charged, e.g. *2*`);
          }
          if (!count || count > 10) return sendWhatsApp(from, `❌ Please reply with a number from 2 to 10, e.g. *2*`);
          await updateTicket(ticketId, { charged_times: count, payments: "[]", state: "MULTI_PAY" });
          return sendWhatsApp(from, paymentPrompt(1, count));
        }

        if (state === "MULTI_PAY") {
          return handleChargedPayment({ ticketId, from, text, isImage, mediaUrl, mediaType });
        }
      }
    }

    // ===== PRODUCT ENQUIRY LOGIC =====
    if (category === "PRODUCT") {
      if (state === "OPTIONS" && message === "1") {
        await updateTicket(ticketId, { state: "BRAND_TOPIC" });
        return sendWhatsApp(
          from,
          `🛍️ *BRAND ENQUIRY*

What is your enquiry about?

1️⃣ Placing your products in our machines
2️⃣ A vending machine (rent or buy)

Please reply with the number (1 or 2)`
        );
      }

      if (state === "BRAND_TOPIC") {
        const topic = { 1: "Products in machines", 2: "Vending machine" }[message];
        if (!topic) return sendWhatsApp(from, `❌ Invalid option. Please reply with *1* or *2*.`);
        await db.query(
          "INSERT INTO product_leads (phone, type, topic) VALUES ($1, $2, $3)",
          [from, "Brand Enquiry", topic]
        );

        await updateTicket(ticketId, {
          main_issue: "Product",
          sub_issue: `Brand Enquiry · ${topic}`,
          state: "CLOSED",
          status: "closed",
        });

          return sendWhatsApp(
            from,
            `✅ *Thank you for your interest!*

Snackit is a fast-growing smart vending solutions company providing seamless, cashless food and beverage experiences through automated machines across India.

🤝 If you're a brand looking to showcase or distribute your products through our network, we'd love to collaborate!

📧 *Contact us:* info@snackit.in

Our team will reach out shortly. 🚀`
          );
      }

      if (state === "OPTIONS") {
        if (message === "2") {
          await db.query(
            "INSERT INTO product_leads (phone, type) VALUES ($1, $2)",
            [from, "Collaboration"]
          );

          await updateTicket(ticketId, {
            main_issue: "Product",
            sub_issue: "Collaboration",
            state: "CLOSED",
            status: "closed",
          });

          return sendWhatsApp(
            from,
            `✅ *Partnership Opportunity!*

Snackit partners with innovative brands to introduce exciting products through our smart vending machine network.

🌟 Benefits:
✓ Increased product visibility
✓ Wider customer reach
✓ Seamless integration

📧 *Contact:* info@snackit.in

We're always open to mutually beneficial collaborations! 🤝`
          );
        }

        return sendWhatsApp(
          from,
          `❌ Invalid option. Please reply with *1* or *2*.`
        );
      }
    }

    // ===== FEEDBACK LOGIC =====
    if (category === "FEEDBACK") {
      if (state === "RATING") {
        if (!["1", "2", "3", "4", "5"].includes(message)) {
          return sendWhatsApp(
            from,
            `❌ Invalid rating. Please reply with a number between *1* and *5*.`
          );
        }

        if (!global.feedbackActive) global.feedbackActive = {};
        global.feedbackActive[from] = message;

        await updateTicket(ticketId, {
          main_issue: "Feedback",
          state: "COMMENT",
        });

        return sendWhatsApp(
          from,
          `✅ Thanks for rating us *${message}/5*!

📝 *SHARE YOUR FEEDBACK*

Tell us what we can improve. Any comments or suggestions?`
        );
      }

      if (state === "COMMENT") {
        const rating = global.feedbackActive?.[from] || null;

        if (!text || text.length < 3) {
          return sendWhatsApp(
            from,
            `❌ Please share meaningful feedback (at least 3 characters).`
          );
        }

        await db.query(
          "INSERT INTO feedback (phone, ticket_id, rating, comment) VALUES ($1, $2, $3, $4)",
          [from, global.feedbackTargetTicket[from] || ticketId, rating, text || ""]
        );

        if (global.feedbackActive) {
          delete global.feedbackActive[from];
        }
        delete global.feedbackTargetTicket[from];

        await updateTicket(ticketId, {
          state: "CLOSED",
          status: "closed",
        });

        return sendWhatsApp(
          from,
          `✅ *THANK YOU FOR YOUR FEEDBACK!*

Your feedback helps us improve. We appreciate it!

Keep using Snackit! 🎉`
        );
      }
    }

  } catch (err) {
    console.log("PROCESS MESSAGE ERROR:", err.message);
  }
}

/* =========================================================
    AUTH MIDDLEWARE
========================================================= */
const OWNER_USER = { role: "admin", owner: true, isAdmin: true, username: ADMIN_USER, name: "Admin", roleLabel: "Owner", pages: Object.keys(PAGES), readOnly: false };

// The person behind a session, with their current access (so changes apply straight away).
function sessionUser(token) {
  const session = global.internalSessions.get(token);
  if (!session) return null;
  if (session.createdAt && Date.now() - session.createdAt > SESSION_DAYS * 24 * 60 * 60 * 1000) {
    global.internalSessions.delete(token);
    return null;
  }
  if (session.owner) return OWNER_USER;
  // A refiller (refillerApp.js): only their own simple app.
  // A Nutanix login (nutanixUsers.js): the Nutanix dashboard only, view only.
  if (session.nutanixUserId) return nutanixSessionUser(session);
  if (session.refillerId) return { role: "refiller", refillerId: session.refillerId, name: session.name, phone: session.phone, pages: [], readOnly: false, isAdmin: false };
  const employee = global.internalUsers.find((user) => String(user.id) === String(session.userId));
  if (!employee) return null; // deleted people are logged out
  const { password, ...profile } = employee;
  return { ...profile, userId: employee.id, role: "employee", ...accessFor(employee) };
}

function auth(req, res, next) {
  try {
    const header = req.headers.authorization;

    if (!header) return res.status(401).json({ error: "Unauthorized" });
    if (!header.startsWith("Bearer "))
      return res.status(401).json({ error: "Unauthorized" });

    const token = header.split(" ")[1];

    if (!token || token === "undefined") {
      return res.status(401).json({ error: "Session expired" });
    }

    const user = SECRET_TOKEN && token === SECRET_TOKEN ? OWNER_USER : sessionUser(token);
    if (!user) return res.status(401).json({ error: "Session expired. Please log in again." });

    if (!canUsePath(user, req.method, req.path)) {
      return res.status(403).json({ error: "You don't have access to this page. Ask an admin." });
    }
    if (user.readOnly && !["GET", "HEAD"].includes(req.method) && !req.path.startsWith("/internal/") && !req.path.startsWith("/me") && req.path !== "/logout") {
      return res.status(403).json({ error: "View-only access: you can't make changes." });
    }

    req.user = user;
    return next();
  } catch (err) {
    console.log("AUTH ERROR:", err.message);
    res.status(500).json({ error: "Auth failure" });
  }
}

/* =========================================================
    LOGIN
========================================================= */
function loginPayload(user, token) {
  if (user.owner) return { token, role: "admin", username: ADMIN_USER, name: "Admin", accessRole: "admin", roleLabel: "Owner", pages: Object.keys(PAGES), readOnly: false, isAdmin: true, owner: true };
  const access = accessFor(user);
  return { token, role: "employee", userId: user.id, username: user.username, name: user.name, department: user.department, ...access };
}

app.post("/login", async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");

    if (ADMIN_PASS && username === ADMIN_USER && password === ADMIN_PASS) {
      const token = newSessionToken();
      global.internalSessions.set(token, { owner: true, username: ADMIN_USER, createdAt: Date.now() });
      await logActivity({ user: OWNER_USER, req, section: "Account", action: "Logged in" });
      return res.json(loginPayload(OWNER_USER, token));
    }

    const employee = global.internalUsers.find((user) => user.username === username);
    if (employee && verifyPassword(password, employee.password)) {
      const token = newSessionToken();
      global.internalSessions.set(token, { userId: employee.id, username: employee.username, name: employee.name, department: employee.department, createdAt: Date.now() });
      employee.lastLoginAt = new Date().toISOString();
      await logActivity({ user: { ...employee, userId: employee.id, ...accessFor(employee) }, req, section: "Account", action: "Logged in" });
      return res.json(loginPayload(employee, token));
    }

    // Nutanix logins (people from Nutanix): their dashboard only.
    const viewer = await nutanixLogin(username, password);
    if (viewer) {
      scheduleInternalSave();
      await logActivity({ user: { role: "nutanix", name: viewer.user.name }, req, section: "Account", action: "Nutanix dashboard login", actorName: viewer.user.name });
      return res.json(viewer.payload);
    }

    // Refillers log in with their phone number and app PIN.
    if (looksLikePhone(username)) {
      const refiller = await refillerLogin(username, password);
      if (refiller?.error) return res.status(401).json({ error: refiller.error });
      if (refiller) {
        await logActivity({ user: { role: "refiller", name: refiller.name }, req, section: "Account", action: "Refiller logged in to the app", actorName: refiller.name });
        return res.json(refiller);
      }
    }

    await logActivity({ user: null, req, section: "Account", action: `Failed login for "${username.slice(0, 60)}"`, actorName: username.slice(0, 60) || "Unknown" });
    res.status(401).json({ error: "Invalid credentials" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Who is logged in and what they can open (the dashboard checks this regularly).
app.get("/me", auth, (req, res) => {
  const token = req.headers.authorization.split(" ")[1];
  if (req.user.role === "nutanix") return res.json(nutanixLoginPayload(req.user, token));
  res.json(loginPayload(req.user.owner ? OWNER_USER : global.internalUsers.find((user) => String(user.id) === String(req.user.userId)), token));
});

app.post("/me/password", auth, (req, res) => {
  if (req.user.owner) return res.status(400).json({ error: "The owner password is set on the server (ADMIN_PASS)." });
  const employee = global.internalUsers.find((user) => String(user.id) === String(req.user.userId));
  const current = String(req.body?.current || "");
  const next = String(req.body?.next || "");
  if (!employee || !verifyPassword(current, employee.password)) return res.status(400).json({ error: "Current password is wrong" });
  if (next.length < 8) return res.status(400).json({ error: "New password must be at least 8 characters" });
  employee.password = hashPassword(next);
  // Log out their other devices; this one stays signed in.
  const token = req.headers.authorization.split(" ")[1];
  for (const [key, session] of global.internalSessions) {
    if (String(session.userId) === String(employee.id) && key !== token) global.internalSessions.delete(key);
  }
  res.json({ success: true });
});

app.post("/logout", auth, (req, res) => {
  global.internalSessions.delete(req.headers.authorization.split(" ")[1]);
  scheduleInternalSave();
  res.json({ success: true });
});

/* =========================================================
    GET REFUND TICKETS ONLY
========================================================= */
app.get("/tickets", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        id, phone,
        category,
        main_issue,
        sub_issue,
        issue,
        location,
        upi_id,
        image,
        upi_image,
        -- Everything read from the screenshot except its full text (loaded when opened).
        upi_scan - 'text' AS upi_scan,
        upi_image_hash,
        last_customer_message_at,
        site_id,
        site_name,
        site_match,
        paid_machine,
        machine_source,
        (SELECT vm.location FROM vending_machines vm WHERE vm.code = tickets.paid_machine) AS paid_machine_location,
        -- All machines at the ticket's location, listed when it isn't known which one was used.
        (SELECT COALESCE(json_agg(json_build_object('code', vm.code, 'location', vm.location) ORDER BY vm.code), '[]'::json) FROM vending_machines vm WHERE tickets.site_id IS NOT NULL AND vm.site_id = tickets.site_id) AS site_machines,
        upi_utr,
        payments,
        product_received,
        charged_times,
        attention_at,
        attention_reason,
        attention_text,
        images_deleted_at,
        screenshot_upi_id,
        refund_amount,
        transaction_verified,
        paytm_status,
        status,
        state,
        refund_stage,
        machine_id,
        risk_score,
        takeover,
        priority,
        assigned_to,
        admin_notes,
        reopened_at,
        created_at,
        updated_at
      FROM tickets
      -- Every ticket: refunds, product enquiries, feedback, and chats that stopped at the main
      -- menu ("Not chosen yet"), so no ticket number is missing on the dashboard.
      ORDER BY id DESC
    `);

    const rows = result.rows.map((t) => ({
      ...t,
      risk_flag: Number(t.risk_score || 0) >= 50 ? "high" : Number(t.risk_score || 0) >= 25 ? "medium" : "low",
      image: t.image
        ? t.image.startsWith("http")
          ? t.image
          : `https://whatsapp-bot-backend-b3nb.onrender.com/${t.image}`
        : null,

      upi_image: t.upi_image
        ? t.upi_image.startsWith("http")
          ? t.upi_image
          : `https://whatsapp-bot-backend-b3nb.onrender.com/${t.upi_image}`
        : null,
    }));

    // Adds how long each ticket has waited for the team and the refund checks (ticketWatch.js).
    res.json(await addTicketWatch(rows));
  } catch (err) {
    console.log("FETCH ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

/* =========================================================
    GET FEEDBACK
========================================================= */
app.get("/feedback", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT id, ticket_id, phone, rating, comment, created_at
      FROM feedback
      ORDER BY id DESC
    `);

    res.json(result.rows);
  } catch (err) {
    console.log("FEEDBACK ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

/* =========================================================
   GET PRODUCT LEADS
========================================================= */
app.get("/product-leads", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT id, phone, type, topic, created_at
      FROM product_leads
      ORDER BY id DESC
    `);

    res.json(result.rows);
  } catch (err) {
    console.log("PRODUCT LEADS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

/* =========================================================
    TICKET ACTION
========================================================= */
/* The status message for Refunded / Auto-refunded / Resolved / Closed. Within 24 hours of the
   customer's last message it goes as a normal message (free); after that WhatsApp drops normal
   messages, so the button's approved template goes instead (same text, with the ticket number).
   Template names can be changed with env vars, e.g. TICKET_TEMPLATE_REFUNDED. Returns a note for
   the dashboard when the customer may not get the message. */
const STATUS_TEMPLATES = {
  REFUNDED: process.env.TICKET_TEMPLATE_REFUNDED || "ticket_refunded",
  AUTO_REFUNDED: process.env.TICKET_TEMPLATE_AUTO_REFUNDED || "ticket_auto_refunded",
  RESOLVED: process.env.TICKET_TEMPLATE_RESOLVED || "ticket_resolved",
  CLOSED: process.env.TICKET_TEMPLATE_CLOSED || "ticket_closed",
};

async function sendStatusMessage(phone, action, message, ticketId) {
  if (await refillerWindowOpen(phone)) {
    await sendWhatsApp(phone, message);
    return "";
  }
  const name = STATUS_TEMPLATES[action];
  const sent = await sendWhatsAppTemplate(phone, name, process.env.TICKET_TEMPLATE_LANG || "en", [String(ticketId)]);
  if (sent.ok) {
    console.log(`📨 Ticket #${ticketId}: customer outside 24 hours, sent template ${name}`);
    return `The customer last messaged more than 24 hours ago, so the "${name}" template was sent.`;
  }
  // Template not approved yet (or another problem): the normal message is still tried.
  console.log(`Ticket #${ticketId}: template ${name} failed (${sent.error}), sending a normal message`);
  await sendWhatsApp(phone, message);
  return `⚠ The customer last messaged more than 24 hours ago and the "${name}" template could not be sent (${sent.error}). They may not receive this message.`;
}

app.post("/ticket/action", auth, async (req, res) => {
  try {
    console.log("🔥 API CALLED");

    const { ticketId, action } = req.body;

    console.log("DATA:", ticketId, action);

    if (!ticketId || !action) {
      return res.status(400).json({ error: "Missing data" });
    }

    const result = await db.query(
      "SELECT * FROM tickets WHERE id=$1",
      [ticketId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Ticket not found" });
    }

    const ticket = result.rows[0];
    // Pressing a button twice would send the customer the same message again.
    if (isClosedTicket(ticket)) return res.status(409).json({ error: CLOSED_TICKET_ERROR });

    console.log("PHONE:", ticket.phone);

    let message = "";
    let status = "";

    switch (action) {
      case "REFUNDED":
        message =
          "✅ *Refund Processed!*\n\nYour amount has been processed. Check your bank account in 5-10 minutes.\n\nThank you for your patience!";
        status = "refunded";
        break;

      case "AUTO_REFUNDED":
        message =
          "ℹ️ *Auto-Refund Detected*\n\nYour amount was already credited to your account. Please check your bank statement.\n\nThank you for your patience!";
        status = "auto_refunded";
        break;

      case "RESOLVED":
        message =
          "✅ *Issue Resolved!*\n\nYour concern has been resolved. Thank you for contacting Snackit!\n\nThank you for your patience!";
        status = "resolved";
        break;

      case "CLOSED":
        message =
          "🔒 *Ticket Closed*\n\nYour ticket has been closed. Thank you for using Snackit!\n\nFor new issues, Type 1.";
        status = "closed";
        break;

      default:
        return res.status(400).json({ error: "Invalid action" });
    }

    console.log("MESSAGE:", message);

    let phone = ticket.phone;

    if (phone && !phone.startsWith("91")) {
      phone = "91" + phone;
    }

    // Only the status message: customers aren't asked for a rating afterwards
    // (they can still choose "Feedback" from the bot's menu).
    let delivery = "";
    if (phone) {
      delivery = await sendStatusMessage(phone, action, message, ticket.id);
    } else {
      console.log("❌ No phone found");
    }

    // Closing also ends any takeover, so the bot handles the customer's next message ("1" for a new request).
    await updateTicket(ticketId, { status, state: "CLOSED", refund_stage: "PROCESSED", takeover: false });

    console.log("✅ DONE");

    res.json({ success: true, delivery });
  } catch (err) {
    console.log("❌ ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/admin/settings", auth, async (req, res) => {
  try {
    await ensurePaytmSettingTable();
    const result = await db.query(
      "SELECT key, value FROM app_settings WHERE key IN ('paytm_verification_enabled', 'auto_close_inactive_tickets', 'auto_close_minutes', 'premium_message_mode', 'admin_logo')"
    );

    const settings = {
      paytm_verification_enabled: false,
      auto_close_inactive_tickets: true,
      auto_close_minutes: 5,
      premium_message_mode: true,
      admin_logo: "",
    };

    for (const row of result.rows) {
      settings[row.key] = row.key === "auto_close_minutes"
        ? Number(row.value) || 5
        : row.key === "admin_logo" ? row.value : row.value === "true";
    }

    global.botSettings = { ...global.botSettings, ...settings };
    res.json(settings);
  } catch (err) {
    console.log("GET SETTINGS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/admin/settings", auth, async (req, res) => {
  try {
    if (!hasPage(req.user, "settings")) return res.status(403).json({ error: "Bot settings access required" });
    const { paytm_verification_enabled, auto_close_inactive_tickets, auto_close_minutes, premium_message_mode, admin_logo } = req.body || {};

    if (typeof paytm_verification_enabled !== "undefined") {
      await savePaytmSettingToDb(paytm_verification_enabled);
    }

    if (typeof auto_close_inactive_tickets !== "undefined") {
      await saveBotSetting("auto_close_inactive_tickets", auto_close_inactive_tickets);
    }

    if (typeof auto_close_minutes !== "undefined") {
      const minutes = Number(auto_close_minutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
        return res.status(400).json({ error: "Auto-close time must be between 1 and 1440 minutes" });
      }
      await saveBotSetting("auto_close_minutes", Math.round(minutes));
    }

    if (typeof premium_message_mode !== "undefined") {
      await saveBotSetting("premium_message_mode", premium_message_mode);
    }

    if (typeof admin_logo !== "undefined") {
      const logo = String(admin_logo || "");
      if (logo && (!logo.startsWith("data:image/") || logo.length > 3_000_000)) {
        return res.status(400).json({ error: "Logo must be a valid image smaller than 2 MB" });
      }
      await ensurePaytmSettingTable();
      await db.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        ["admin_logo", logo]
      );
      global.botSettings.admin_logo = logo;
    }

    const settings = {
      paytm_verification_enabled: Boolean(global.botSettings?.paytm_verification_enabled),
      auto_close_inactive_tickets: Boolean(global.botSettings?.auto_close_inactive_tickets),
      auto_close_minutes: Number(global.botSettings?.auto_close_minutes) || 5,
      premium_message_mode: Boolean(global.botSettings?.premium_message_mode),
      admin_logo: String(global.botSettings?.admin_logo || ""),
    };

    res.json(settings);
  } catch (err) {
    console.log("UPDATE SETTINGS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/admin/paytm-setting", auth, async (req, res) => {
  try {
    const result = await db.query(
      "SELECT value FROM app_settings WHERE key = 'paytm_verification_enabled'"
    );

    const enabled = result.rows[0]?.value === "true";
    global.botSettings.paytm_verification_enabled = enabled;

    res.json({ enabled });
  } catch (err) {
    console.log("PAYTM SETTING GET ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/admin/paytm-setting", auth, async (req, res) => {
  try {
    const { enabled } = req.body;
    await savePaytmSettingToDb(enabled);
    res.json({ enabled: Boolean(global.botSettings?.paytm_verification_enabled) });
  } catch (err) {
    console.log("PAYTM SETTING UPDATE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/admin/send", auth, async (req, res) => {
  try {
    const { phone, message, ticketId } = req.body;
    if (ticketId) {
      const current = await db.query("SELECT state, status FROM tickets WHERE id = $1", [ticketId]);
      if (isClosedTicket(current.rows[0])) return res.status(409).json({ error: CLOSED_TICKET_ERROR });
    }

    await sendWhatsApp(phone, message);

    if (ticketId) {
      await saveMessage(ticketId, "admin", message);
    } else {
      await saveMessageByPhone(phone, "admin", message);
    }

    res.json({ success: true });
  } catch (err) {
    console.log("ADMIN SEND ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/admin/takeover", auth, async (req, res) => {
  try {
    const { phone, ticketId } = req.body || {};

    if (!phone && !ticketId) return res.status(400).json({ error: "Phone or ticket ID is required" });

    if (ticketId) {
      const current = await db.query("SELECT state, status FROM tickets WHERE id = $1", [ticketId]);
      if (isClosedTicket(current.rows[0])) return res.status(409).json({ error: CLOSED_TICKET_ERROR });
      await updateTicket(ticketId, { takeover: true, status: "OPEN" });
    } else {
      await updateTicketByPhone(phone, { takeover: true, status: "OPEN" });
    }

    const result = ticketId
      ? await db.query("SELECT * FROM tickets WHERE id=$1", [ticketId])
      : await db.query("SELECT * FROM tickets WHERE phone=$1 ORDER BY updated_at DESC LIMIT 1", [phone]);
    res.json({ success: true, ticket: result.rows[0] || null });
  } catch (err) {
    console.log("TAKEOVER ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/admin/release", auth, async (req, res) => {
  try {
    const { phone, ticketId } = req.body || {};

    if (!phone && !ticketId) return res.status(400).json({ error: "Phone or ticket ID is required" });

    if (ticketId) {
      await updateTicket(ticketId, { takeover: false });
    } else {
      await updateTicketByPhone(phone, { takeover: false });
    }

    const result = ticketId
      ? await db.query("SELECT * FROM tickets WHERE id=$1", [ticketId])
      : await db.query("SELECT * FROM tickets WHERE phone=$1 ORDER BY updated_at DESC LIMIT 1", [phone]);
    res.json({ success: true, ticket: result.rows[0] || null });
  } catch (err) {
    console.log("RELEASE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.patch("/admin/tickets/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { priority, assigned_to, admin_notes } = req.body || {};
    const fields = {};

    if (typeof priority !== "undefined") {
      if (!["low", "normal", "high", "urgent"].includes(priority)) {
        return res.status(400).json({ error: "Invalid priority" });
      }
      fields.priority = priority;
    }
    if (typeof assigned_to !== "undefined") fields.assigned_to = String(assigned_to || "").trim() || null;
    if (typeof admin_notes !== "undefined") fields.admin_notes = String(admin_notes || "").trim();

    const keys = Object.keys(fields);
    if (!keys.length) return res.status(400).json({ error: "No fields to update" });

    const values = keys.map((key) => fields[key]);
    const setQuery = keys.map((key, index) => `${key}=$${index + 1}`).join(", ");
    const result = await db.query(
      `UPDATE tickets SET ${setQuery}, updated_at=NOW() WHERE id=$${keys.length + 1} RETURNING *`,
      [...values, id]
    );

    if (!result.rows.length) return res.status(404).json({ error: "Ticket not found" });
    res.json({ success: true, ticket: result.rows[0] });
  } catch (err) {
    console.log("TICKET UPDATE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/admin/tickets/:id/reopen", auth, async (req, res) => {
  try {
    const result = await db.query(
      `UPDATE tickets
       SET status='OPEN', state='MENU', takeover=false, reopened_at=NOW(), updated_at=NOW()
       WHERE id=$1
       RETURNING *`,
      [req.params.id]
    );

    if (!result.rows.length) return res.status(404).json({ error: "Ticket not found" });

    let phone = result.rows[0].phone;
    if (phone && !phone.startsWith("91")) phone = "91" + phone;
    if (phone) {
      await sendWhatsApp(phone, "Your support request has been reopened. Please reply with the information requested to continue.");
    }

    res.json({ success: true, ticket: result.rows[0] });
  } catch (err) {
    console.log("REOPEN ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/tickets/:id/refund-amount", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const { refund_amount } = req.body;

    if (!id || refund_amount === undefined) {
      return res.status(400).json({ error: "Missing data" });
    }

    await db.query(
      "UPDATE tickets SET refund_amount=$1, updated_at=NOW() WHERE id=$2",
      [refund_amount, id]
    );

    res.json({ success: true });
  } catch (err) {
    console.log("REFUND UPDATE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.delete("/tickets/:id", auth, async (req, res) => {
  try {
    const id = req.params.id;

    await db.query(
      `
      UPDATE tickets 
      SET state='CLOSED', status='closed', updated_at=NOW()
      WHERE id=$1
      `,
      [id]
    );

    res.json({ success: true });
  } catch (err) {
    console.log("DELETE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

function operationFilters(req, prefix = "") {
  const values = [];
  const clauses = [];
  ["city", "sector", "status"].forEach((key) => {
    if (req.query[key]) {
      values.push(String(req.query[key]));
      clauses.push(`${prefix}${key} = $${values.length}`);
    }
  });
  return { values, where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "" };
}

async function emitOperationsEvent(event, payload) {
  try {
    io.emit(event, payload);
  } catch (err) {
    console.log("OPERATIONS SOCKET ERROR:", err.message);
  }
}

async function recalculateInventoryAlerts() {
  try {
    const result = await db.query(`
      SELECT ms.id, ms.machine_id, ms.slot_number, ms.current_stock,
             COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type = 'sale' AND sm.created_at >= NOW() - INTERVAL '7 days'), 0)::numeric / 7 AS daily_sales,
             CASE WHEN COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type = 'sale' AND sm.created_at >= NOW() - INTERVAL '7 days'), 0) > 0
               THEN ms.current_stock / (COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type = 'sale' AND sm.created_at >= NOW() - INTERVAL '7 days'), 0)::numeric / 7)
               ELSE NULL END AS stockout_days
      FROM machine_slots ms LEFT JOIN stock_movements sm ON sm.machine_slot_id = ms.id
      GROUP BY ms.id
      HAVING ms.current_stock <= ms.low_stock_threshold
         OR (COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type = 'sale' AND sm.created_at >= NOW() - INTERVAL '7 days'), 0) > 0
             AND ms.current_stock / (COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type = 'sale' AND sm.created_at >= NOW() - INTERVAL '7 days'), 0)::numeric / 7) <= 2)
      ORDER BY stockout_days NULLS LAST, ms.current_stock ASC
      LIMIT 25
    `);
    if (result.rows.length) await emitOperationsEvent("low-stock-alert", { slots: result.rows, generated_at: new Date().toISOString() });
  } catch (err) {
    console.log("INVENTORY ALERT ERROR:", err.message);
  }
}

async function emitRenewalWarnings() {
  try {
    const result = await db.query("SELECT id, company_name, contract_end, (contract_end - CURRENT_DATE)::int AS days_to_renewal FROM host_sites WHERE contract_end IS NOT NULL AND contract_end BETWEEN CURRENT_DATE AND CURRENT_DATE + 60");
    if (result.rows.length) await emitOperationsEvent("renewal-due", { sites: result.rows, generated_at: new Date().toISOString() });
  } catch (err) {
    console.log("RENEWAL WARNING ERROR:", err.message);
  }
}

app.get("/machines", auth, async (req, res) => {
  try {
    const { values, where } = operationFilters(req, "m.");
    const result = await db.query(
      `SELECT m.*, hs.company_name AS host_site_name,
              COUNT(ms.id)::int AS slot_count,
              COUNT(ms.id) FILTER (WHERE ms.current_stock <= ms.low_stock_threshold)::int AS low_stock_slots
       FROM machines m LEFT JOIN host_sites hs ON hs.id = m.host_site_id
       LEFT JOIN machine_slots ms ON ms.machine_id = m.id
       ${where} GROUP BY m.id, hs.company_name ORDER BY m.name`,
      values
    );
    res.json(result.rows);
  } catch (err) {
    console.log("MACHINES ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/machines/:id/slots", auth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(90, Number(req.query.days) || 14));
    const result = await db.query(
      `SELECT ms.*, s.name AS sku_name, s.category, s.unit_price,
              COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type = 'sale' AND sm.created_at >= NOW() - ($1 * INTERVAL '1 day')), 0)::int AS sales_in_window,
              COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type = 'sale' AND sm.created_at >= NOW() - ($1 * INTERVAL '1 day')), 0)::numeric / $1 AS daily_sales
       FROM machine_slots ms LEFT JOIN skus s ON s.id = ms.sku_id
       LEFT JOIN stock_movements sm ON sm.machine_slot_id = ms.id
       WHERE ms.machine_id=$2 GROUP BY ms.id, s.name, s.category, s.unit_price ORDER BY ms.slot_number`,
      [days, req.params.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.log("MACHINE SLOTS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/machines/:id/slots/:slotId/restock", auth, async (req, res) => {
  try {
    const quantity = Math.round(Number(req.body?.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: "Quantity must be positive" });
    const result = await db.query(
      `UPDATE machine_slots SET current_stock = current_stock + $1, updated_at=NOW()
       WHERE id=$2 AND machine_id=$3 RETURNING *`,
      [quantity, req.params.slotId, req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: "Slot not found" });
    await db.query("INSERT INTO stock_movements (machine_slot_id, sku_id, change_type, quantity) VALUES ($1, $2, 'restock', $3)", [result.rows[0].id, result.rows[0].sku_id, quantity]);
    await emitOperationsEvent("inventory-updated", { machine_id: req.params.id, slot: result.rows[0] });
    res.json({ success: true, slot: result.rows[0] });
  } catch (err) {
    console.log("RESTOCK ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/machines/:id/slots/:slotId/sale", auth, async (req, res) => {
  try {
    const quantity = Math.round(Number(req.body?.quantity || 1));
    if (!Number.isFinite(quantity) || quantity <= 0) return res.status(400).json({ error: "Quantity must be positive" });
    const result = await db.query(
      `UPDATE machine_slots SET current_stock = GREATEST(0, current_stock - $1), updated_at=NOW()
       WHERE id=$2 AND machine_id=$3 AND current_stock >= $1 RETURNING *`,
      [quantity, req.params.slotId, req.params.id]
    );
    if (!result.rows.length) return res.status(409).json({ error: "Slot not found or insufficient stock" });
    await db.query("INSERT INTO stock_movements (machine_slot_id, sku_id, change_type, quantity) VALUES ($1, $2, 'sale', $3)", [result.rows[0].id, result.rows[0].sku_id, quantity]);
    await emitOperationsEvent("inventory-updated", { machine_id: req.params.id, slot: result.rows[0], change_type: "sale" });
    res.json({ success: true, slot: result.rows[0] });
  } catch (err) {
    console.log("SALE MOVEMENT ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/inventory/low-stock", auth, async (req, res) => {
  try {
    const { values, where } = operationFilters(req, "m.");
    const days = Math.max(1, Math.min(90, Number(req.query.days) || 7));
    const result = await db.query(
      `WITH slot_velocity AS (
        SELECT ms.id AS slot_id, ms.slot_number, ms.current_stock, ms.low_stock_threshold,
              m.id AS machine_id, m.name AS machine_name, m.location, m.city, m.sector,
              s.name AS sku_name, COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type='sale' AND sm.created_at >= NOW() - ($${values.length + 1} * INTERVAL '1 day')), 0)::numeric / $${values.length + 1} AS daily_sales,
              CASE WHEN COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type='sale' AND sm.created_at >= NOW() - ($${values.length + 1} * INTERVAL '1 day')), 0) > 0 THEN ms.current_stock / (COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type='sale' AND sm.created_at >= NOW() - ($${values.length + 1} * INTERVAL '1 day')), 0)::numeric / $${values.length + 1}) ELSE NULL END AS stockout_days
       FROM machine_slots ms JOIN machines m ON m.id=ms.machine_id LEFT JOIN skus s ON s.id=ms.sku_id
       LEFT JOIN stock_movements sm ON sm.machine_slot_id=ms.id
       ${where} GROUP BY ms.id, m.id, s.name
      ) SELECT * FROM slot_velocity
        WHERE current_stock <= low_stock_threshold OR (daily_sales > 0 AND stockout_days <= 2)
        ORDER BY stockout_days NULLS FIRST, current_stock ASC`,
      [...values, days]
    );
    res.json(result.rows);
  } catch (err) {
    console.log("LOW STOCK ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/inventory/velocity", auth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
    const result = await db.query(
      `SELECT m.id AS machine_id, m.name AS machine_name, m.city, m.sector, s.id AS sku_id, s.name AS sku_name,
              COALESCE(SUM(sm.quantity), 0)::int AS units_sold, ROUND((COALESCE(SUM(sm.quantity), 0)::numeric / $1), 2) AS average_daily_sales,
              CASE WHEN COALESCE(SUM(sm.quantity), 0) > 0 THEN ROUND((MAX(ms.current_stock)::numeric / (SUM(sm.quantity)::numeric / $1))::numeric, 2) ELSE NULL END AS predicted_stockout_days
       FROM stock_movements sm JOIN machine_slots ms ON ms.id=sm.machine_slot_id JOIN machines m ON m.id=ms.machine_id LEFT JOIN skus s ON s.id=COALESCE(sm.sku_id, ms.sku_id)
       WHERE sm.change_type='sale' AND sm.created_at >= NOW() - ($1 * INTERVAL '1 day')
       GROUP BY m.id, m.name, m.city, m.sector, s.id, s.name ORDER BY units_sold DESC`,
      [days]
    );
    res.json({ window_days: days, rows: result.rows });
  } catch (err) {
    console.log("INVENTORY VELOCITY ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

registerAuditRoutes(app, { db, auth, uploadImage: (dataUrl) => uploadToCloudinary(dataUrl) });
// When a refiller taps "Can't do it", everyone with Refill Audit gets a phone notification.
setCapaEscalationPush((payload) => sendPushToUsers(db, ["admin", ...global.internalUsers.filter((user) => hasPage(accessFor(user), "audit")).map((user) => user.username)], payload));
registerPushRoutes(app, { db, auth });
registerFindingsRoutes(app, { db, auth, onChanged: () => io.emit("findings-changed") });
registerCallLogRoutes(app, { auth });
registerDirectSupplyRoutes(app, { auth });
registerSupplyBillingRoutes(app, { auth });
registerSupplyOrderLinkRoutes(app, { auth });
registerClientPortalRoutes(app, { auth });
registerShopAccessRoutes(app, { auth });
registerLocationTeamRoutes(app, { auth });
registerSupplyReportRoutes(app, { auth });
registerSupplyBuyerRoutes(app, { auth });
registerMachineRoutes(app, { auth });
registerMachineStockRoutes(app, { auth });
registerLocationStockRoutes(app, { auth });
registerSalesDataRoutes(app, { auth });
registerNutanixRoutes(app, { auth });
registerNutanixMailRoutes(app, { auth });
registerNutanixUserRoutes(app, {
  auth,
  usernameTaken: (name) => name === ADMIN_USER || global.internalUsers.some((user) => user.username === name),
  saveSessions: () => scheduleInternalSave(),
});
registerGateRoutes(app, { auth });
registerSupplyAnalyticsRoutes(app, { auth });
registerSupplyChallanRoutes(app, { auth });
registerCapaOverdueRoutes(app, { auth });
registerAttentionRoutes(app, { auth });
registerExpiryRoutes(app, { db, auth });
registerUpiScanRoutes(app, { auth, onScanned: () => ticketsChanged() });
registerTicketChatRoutes(app, { db, auth });
registerActivityRoutes(app, { auth });
registerImageRetentionRoutes(app, { auth });
registerAnalyticsOverview(app, { db, auth });
registerTicketWatchRoutes(app, { auth });
registerTicketCleanupRoutes(app, { auth, db, onChanged: () => ticketsChanged() });
registerSiteRoutes(app, { auth });
registerRefillRoutes(app, { auth });
// Invoices page (invoiceDashboard.html): the invoice maker, only for people with "Invoices".
const INVOICE_PAGE = fs.readFileSync(new URL("./invoiceDashboard.html", import.meta.url), "utf8");
app.get("/invoicing/page", auth, (req, res) => res.json({ html: INVOICE_PAGE }));
registerSavedInvoiceRoutes(app, { auth });
registerOfficeBotRoutes(app, { auth });
// Log in with a code on WhatsApp instead of a password (owner: ADMIN_PHONE; employees; refillers).
registerOtpRoutes(app, {
  findAccount: async (phone) => {
    const ownerPhone = String(process.env.ADMIN_PHONE || "").replace(/\D/g, "");
    if (ownerPhone && (ownerPhone.length === 10 ? `91${ownerPhone}` : ownerPhone) === phone) return { kind: "owner" };
    const employee = global.internalUsers.find((user) => user.phone && user.phone === phone);
    if (employee) return { kind: "employee", employee };
    const refiller = await refillerByPhone(phone);
    return refiller ? { kind: "refiller", refiller } : null;
  },
  startSession: async (account, req) => {
    const token = newSessionToken();
    if (account.kind === "owner") {
      global.internalSessions.set(token, { owner: true, username: ADMIN_USER, createdAt: Date.now() });
      await logActivity({ user: OWNER_USER, req, section: "Account", action: "Logged in with a WhatsApp code" });
      return loginPayload(OWNER_USER, token);
    }
    if (account.kind === "employee") {
      const { employee } = account;
      global.internalSessions.set(token, { userId: employee.id, username: employee.username, name: employee.name, department: employee.department, createdAt: Date.now() });
      employee.lastLoginAt = new Date().toISOString();
      await logActivity({ user: { ...employee, userId: employee.id, ...accessFor(employee) }, req, section: "Account", action: "Logged in with a WhatsApp code" });
      return loginPayload(employee, token);
    }
    await logActivity({ user: { role: "refiller", name: account.refiller.name }, req, section: "Account", action: "Refiller logged in with a WhatsApp code", actorName: account.refiller.name });
    return refillerSession(account.refiller);
  },
});
registerRefillerAppRoutes(app, { auth, adminGuard: (req, res, next) => (hasPage(req.user, "audit") ? next() : res.status(403).json({ error: "Only Refill Audit can set refiller PINs" })) });
registerMyHomeRoutes(app, { db, auth, myLocations, getUserKey: getInternalUserKey, canSeeChat: (chat, user) => hasPage(user, "chat") && canSeeInternalChat(chat, user) });
registerTaskRoutes(app, {
  auth,
  getUserKey: getInternalUserKey,
  canSeeChat: canSeeInternalChat,
  emitChat: emitInternalChat,
  sendPush: (userKeys, payload) => sendPushToUsers(db, userKeys, payload),
  scheduleSave: scheduleInternalSave,
});

app.get("/host-sites/renewals-due", auth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(365, Number(req.query.days) || 60));
    const result = await db.query("SELECT *, (contract_end - CURRENT_DATE)::int AS days_to_renewal, (contract_end <= CURRENT_DATE + $1) AS renewal_risk FROM host_sites WHERE contract_end IS NOT NULL AND contract_end <= CURRENT_DATE + $1 ORDER BY contract_end", [days]);
    res.json(result.rows);
  } catch (err) {
    console.log("RENEWALS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/host-sites", auth, async (req, res) => {
  try {
    const { values, where } = operationFilters(req, "hs.");
    const result = await db.query(`SELECT hs.*, COUNT(m.id)::int AS machine_count, (hs.contract_end IS NOT NULL AND hs.contract_end <= CURRENT_DATE + INTERVAL '60 days') AS renewal_risk FROM host_sites hs LEFT JOIN machines m ON m.host_site_id=hs.id ${where} GROUP BY hs.id ORDER BY hs.contract_end NULLS LAST, hs.company_name`, values);
    res.json(result.rows);
  } catch (err) {
    console.log("HOST SITES ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/host-sites/:id", auth, async (req, res) => {
  try {
    const site = await db.query("SELECT *, (contract_end IS NOT NULL AND contract_end <= CURRENT_DATE + INTERVAL '60 days') AS renewal_risk FROM host_sites WHERE id=$1", [req.params.id]);
    if (!site.rows.length) return res.status(404).json({ error: "Host site not found" });
    const [machines, notes, tickets] = await Promise.all([
      db.query("SELECT m.*, CASE WHEN LOWER(COALESCE(m.status, 'active')) = 'active' THEN 100 ELSE 0 END AS uptime_pct FROM machines m WHERE m.host_site_id=$1 ORDER BY m.name", [req.params.id]),
      db.query("SELECT * FROM site_notes WHERE host_site_id=$1 ORDER BY created_at DESC", [req.params.id]),
      db.query("SELECT COUNT(*)::int AS ticket_count FROM tickets t JOIN machines m ON m.id=t.machine_id WHERE m.host_site_id=$1", [req.params.id]),
    ]);
    res.json({ ...site.rows[0], machines: machines.rows, notes: notes.rows, ticket_count: tickets.rows[0]?.ticket_count || 0 });
  } catch (err) {
    console.log("HOST SITE DETAIL ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/host-sites/:id/notes", auth, async (req, res) => {
  try {
    const note = String(req.body?.note || "").trim();
    if (!note) return res.status(400).json({ error: "Note is required" });
    const result = await db.query("INSERT INTO site_notes (host_site_id, note, created_by) VALUES ($1, $2, $3) RETURNING *", [req.params.id, note, req.user?.name || req.user?.username || "Admin"]);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.log("SITE NOTE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.patch("/host-sites/:id", auth, async (req, res) => {
  try {
    const allowed = ["company_name", "contact_name", "contact_phone", "contact_email", "address", "city", "sector", "contract_start", "contract_end", "service_charge", "status"];
    const fields = allowed.filter((key) => req.body?.[key] !== undefined);
    if (!fields.length) return res.status(400).json({ error: "No fields to update" });
    const values = fields.map((key) => req.body[key]);
    const result = await db.query(`UPDATE host_sites SET ${fields.map((key, index) => `${key}=$${index + 1}`).join(", ")}, updated_at=NOW() WHERE id=$${fields.length + 1} RETURNING *`, [...values, req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: "Host site not found" });
    if (result.rows[0].contract_end && new Date(result.rows[0].contract_end) <= new Date(Date.now() + 60 * 86400000)) await emitOperationsEvent("renewal-due", result.rows[0]);
    res.json(result.rows[0]);
  } catch (err) {
    console.log("HOST SITE UPDATE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/brands", auth, async (req, res) => {
  try {
    const result = await db.query(`SELECT b.*, COUNT(DISTINCT s.id)::int AS sku_count, COALESCE(SUM(sm.quantity) FILTER (WHERE sm.change_type='sale'), 0)::int AS units_sold, COALESCE(SUM(sm.quantity * s.unit_price) FILTER (WHERE sm.change_type='sale'), 0)::numeric AS revenue FROM brands b LEFT JOIN skus s ON s.brand_id=b.id LEFT JOIN stock_movements sm ON sm.sku_id=s.id GROUP BY b.id ORDER BY b.name`);
    res.json(result.rows);
  } catch (err) {
    console.log("BRANDS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/brands", auth, async (req, res) => {
  try {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
    const { name, contact_email, contact_phone, status = "active" } = req.body || {};
    if (!String(name || "").trim()) return res.status(400).json({ error: "Brand name is required" });
    const result = await db.query("INSERT INTO brands (name, contact_email, contact_phone, status) VALUES ($1, $2, $3, $4) RETURNING *", [String(name).trim(), contact_email || null, contact_phone || null, status]);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.log("BRAND CREATE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.post("/skus", auth, async (req, res) => {
  try {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
    const { brand_id, name, category, unit_price = 0 } = req.body || {};
    if (!String(name || "").trim()) return res.status(400).json({ error: "SKU name is required" });
    const result = await db.query("INSERT INTO skus (brand_id, name, category, unit_price) VALUES ($1, $2, $3, $4) RETURNING *", [brand_id || null, String(name).trim(), category || null, unit_price]);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.log("SKU CREATE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/brands/:id/performance", auth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
    const result = await db.query(`SELECT s.id, s.name, s.category, s.unit_price, COALESCE(SUM(sm.quantity), 0)::int AS units_sold, COALESCE(SUM(sm.quantity * s.unit_price), 0)::numeric AS revenue, ROUND((COALESCE(SUM(sm.quantity), 0)::numeric / NULLIF(SUM(CASE WHEN sm.change_type IN ('sale','restock') THEN ABS(sm.quantity) ELSE 0 END), 0) * 100)::numeric, 2) AS sell_through_rate FROM skus s LEFT JOIN stock_movements sm ON sm.sku_id=s.id AND sm.created_at >= NOW() - ($1 * INTERVAL '1 day') AND sm.change_type='sale' WHERE s.brand_id=$2 GROUP BY s.id ORDER BY revenue DESC`, [days, req.params.id]);
    res.json({ window_days: days, rows: result.rows });
  } catch (err) {
    console.log("BRAND PERFORMANCE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

async function skuRanking(req, res, direction) {
  try {
    const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
    const values = [days];
    const clauses = ["sm.change_type='sale'", "sm.created_at >= NOW() - ($1 * INTERVAL '1 day')"];
    ["city", "sector"].forEach((key) => { if (req.query[key]) { values.push(req.query[key]); clauses.push(`m.${key}=$${values.length}`); } });
    const result = await db.query(`SELECT s.id, s.name, b.name AS brand_name, COALESCE(SUM(sm.quantity), 0)::int AS units_sold, COALESCE(SUM(sm.quantity * s.unit_price), 0)::numeric AS revenue FROM stock_movements sm JOIN machine_slots ms ON ms.id=sm.machine_slot_id JOIN machines m ON m.id=ms.machine_id JOIN skus s ON s.id=COALESCE(sm.sku_id, ms.sku_id) LEFT JOIN brands b ON b.id=s.brand_id WHERE ${clauses.join(" AND ")} GROUP BY s.id, b.name ORDER BY units_sold ${direction} LIMIT 25`, values);
    res.json({ window_days: days, rows: result.rows });
  } catch (err) {
    console.log("SKU RANKING ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
}
app.get("/skus/top-performers", auth, (req, res) => skuRanking(req, res, "DESC"));
app.get("/skus/underperformers", auth, (req, res) => skuRanking(req, res, "ASC"));

const leadAttempts = new Map();
app.post("/leads", async (req, res) => {
  try {
    const ip = req.ip || "unknown";
    const now = Date.now();
    const recent = (leadAttempts.get(ip) || []).filter((time) => now - time < 3600000);
    if (recent.length >= 10) return res.status(429).json({ error: "Too many enquiries. Please try again later." });
    recent.push(now); leadAttempts.set(ip, recent);
    const { full_name, phone, email, enquiry_type = "other", service_option, message, city } = req.body || {};
    if (!String(full_name || "").trim()) return res.status(400).json({ error: "Full name is required" });
    const result = await db.query("INSERT INTO leads (full_name, phone, email, enquiry_type, service_option, message, city) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *", [String(full_name).trim(), phone || null, email || null, enquiry_type, service_option || null, message || null, city || null]);
    await emitOperationsEvent("lead-created", result.rows[0]);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.log("LEAD INTAKE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/leads", auth, async (req, res) => {
  try {
    const keys = ["stage", "enquiry_type", "city", "assigned_to"];
    const values = []; const clauses = [];
    keys.forEach((key) => { if (req.query[key]) { values.push(req.query[key]); clauses.push(`${key}=$${values.length}`); } });
    const result = await db.query(`SELECT * FROM leads ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC`, values);
    res.json(result.rows);
  } catch (err) {
    console.log("LEADS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.patch("/leads/:id", auth, async (req, res) => {
  try {
    const allowed = ["stage", "assigned_to", "full_name", "phone", "email", "message", "city", "enquiry_type", "service_option"];
    const fields = allowed.filter((key) => req.body?.[key] !== undefined);
    if (!fields.length) return res.status(400).json({ error: "No fields to update" });
    const values = fields.map((key) => req.body[key]);
    const result = await db.query(`UPDATE leads SET ${fields.map((key, index) => `${key}=$${index + 1}`).join(", ")}, updated_at=NOW() WHERE id=$${fields.length + 1} RETURNING *`, [...values, req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: "Lead not found" });
    await emitOperationsEvent("lead-updated", result.rows[0]);
    res.json(result.rows[0]);
  } catch (err) {
    console.log("LEAD UPDATE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/pipeline", auth, async (req, res) => {
  try {
    const [funnel, city, type] = await Promise.all([
      db.query("SELECT stage, COUNT(*)::int AS count FROM leads GROUP BY stage ORDER BY stage"),
      db.query("SELECT COALESCE(city, 'Unknown') AS city, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE stage='won')::int AS won FROM leads GROUP BY 1 ORDER BY total DESC"),
      db.query("SELECT enquiry_type, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE stage='won')::int AS won FROM leads GROUP BY enquiry_type ORDER BY total DESC"),
    ]);
    const totals = await db.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE stage='won')::int AS won FROM leads");
    const total = totals.rows[0]?.total || 0;
    res.json({ funnel: funnel.rows, by_city: city.rows, by_type: type.rows, win_rate: total ? Math.round((Number(totals.rows[0].won) / total) * 100) : 0 });
  } catch (err) {
    console.log("PIPELINE ANALYTICS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/demand-heatmap", auth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
    const result = await db.query("SELECT EXTRACT(DOW FROM sm.created_at)::int AS day_of_week, EXTRACT(HOUR FROM sm.created_at)::int AS hour_of_day, SUM(sm.quantity)::int AS sales_volume FROM stock_movements sm WHERE sm.change_type='sale' AND sm.created_at >= NOW() - ($1 * INTERVAL '1 day') GROUP BY 1,2 ORDER BY 1,2", [days]);
    res.json({ window_days: days, rows: result.rows });
  } catch (err) {
    console.log("DEMAND HEATMAP ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/demand-by-sector", auth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
    const result = await db.query("SELECT COALESCE(m.sector, 'unknown') AS sector, SUM(sm.quantity)::int AS sales_volume, COUNT(DISTINCT m.id)::int AS machine_count FROM stock_movements sm JOIN machine_slots ms ON ms.id=sm.machine_slot_id JOIN machines m ON m.id=ms.machine_id WHERE sm.change_type='sale' AND sm.created_at >= NOW() - ($1 * INTERVAL '1 day') GROUP BY 1 ORDER BY sales_volume DESC", [days]);
    res.json({ window_days: days, rows: result.rows });
  } catch (err) {
    console.log("DEMAND SECTOR ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/refill-routes", auth, async (req, res) => {
  try {
    const result = await db.query(`WITH slot_velocity AS (
      SELECT ms.machine_id, ms.id, ms.current_stock, ms.low_stock_threshold,
             COALESCE(SUM(sm.quantity), 0)::numeric / 7 AS daily_sales
      FROM machine_slots ms LEFT JOIN stock_movements sm ON sm.machine_slot_id=ms.id
        AND sm.change_type='sale' AND sm.created_at >= NOW() - INTERVAL '7 days'
      GROUP BY ms.id
    )
    SELECT m.id, m.name, m.location, m.city, m.lat, m.lng, COUNT(sv.id)::int AS urgent_slots
    FROM machines m JOIN slot_velocity sv ON sv.machine_id=m.id
    WHERE sv.current_stock <= sv.low_stock_threshold OR (sv.daily_sales > 0 AND sv.current_stock / sv.daily_sales <= 2)
    GROUP BY m.id ORDER BY m.lat NULLS LAST, m.lng NULLS LAST, m.city, m.name`);
    res.json({ stop_count: result.rows.length, route: result.rows });
  } catch (err) {
    console.log("REFILL ROUTE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

const importSchemas = {
  machines: ["name", "location", "city", "sector", "host_site_company_name", "lat", "lng", "install_date"],
  slots: ["machine_location", "slot_number", "sku_name", "capacity", "current_stock", "low_stock_threshold"],
  host_sites: ["company_name", "contact_name", "contact_phone", "contact_email", "address", "city", "sector", "contract_start", "contract_end", "service_charge"],
  brands: ["name", "contact_email", "contact_phone", "status"],
  skus: ["brand_name", "name", "category", "unit_price"],
};

function importUserCanAccess(req) {
  return hasPage(req.user, "operations");
}

function normalizeImportRow(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [
    String(key).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_"),
    typeof value === "string" ? value.trim() : value,
  ]));
}

function importValue(row, key) {
  const value = row[key];
  return value === undefined || value === null ? "" : value;
}

function importNumber(value, label, rowNumber, errors, { integer = false, required = true } = {}) {
  if (value === "" && !required) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || (integer && !Number.isInteger(number))) {
    errors.push({ row: rowNumber, status: "error", message: `${label} must be a valid ${integer ? "integer" : "number"}` });
    return null;
  }
  return number;
}

function importRequired(value, label, rowNumber, errors) {
  if (String(value ?? "").trim() === "") errors.push({ row: rowNumber, status: "error", message: `${label} is required` });
  return String(value ?? "").trim();
}

function importDate(value, label, rowNumber, errors) {
  if (value === "" || value === null || value === undefined) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) errors.push({ row: rowNumber, status: "error", message: `${label} must be a valid date` });
  return value;
}

function importEmail(value, label, rowNumber, errors) {
  if (!value) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value))) errors.push({ row: rowNumber, status: "error", message: `${label} must be a valid email` });
  return value;
}

async function uploadImportFile(file) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { resource_type: "raw", folder: "snackit/imports", use_filename: true, unique_filename: true },
      (error, result) => error ? reject(error) : resolve(result?.secure_url || result?.url)
    );
    stream.end(file.buffer);
  });
}

async function updateImportBatch(id, fields) {
  const keys = Object.keys(fields);
  const values = keys.map((key) => fields[key]);
  await db.query(`UPDATE import_batches SET ${keys.map((key, index) => `${key}=$${index + 1}`).join(", ")} WHERE id=$${keys.length + 1}`, [...values, id]);
}

async function resolveImportReferences(type, rows) {
  for (const item of rows) {
    const { rowNumber, row, errors } = item;
    if (type === "machines") {
      const company = importValue(row, "host_site_company_name");
      if (company) {
        const result = await db.query("SELECT id FROM host_sites WHERE LOWER(company_name)=LOWER($1) LIMIT 1", [company]);
        if (!result.rows.length) errors.push({ row: rowNumber, status: "error", message: `Host site '${company}' not found` });
        else item.hostSiteId = result.rows[0].id;
      }
    }
    if (type === "slots") {
      const location = importRequired(importValue(row, "machine_location"), "machine_location", rowNumber, errors);
      const machine = await db.query("SELECT id FROM machines WHERE LOWER(location)=LOWER($1) LIMIT 1", [location]);
      if (!machine.rows.length) errors.push({ row: rowNumber, status: "error", message: `Machine at '${location}' not found` });
      else item.machineId = machine.rows[0].id;
      const sku = importRequired(importValue(row, "sku_name"), "sku_name", rowNumber, errors);
      const skuResult = await db.query("SELECT id FROM skus WHERE LOWER(name)=LOWER($1) LIMIT 1", [sku]);
      if (!skuResult.rows.length) errors.push({ row: rowNumber, status: "error", message: `SKU '${sku}' not found` });
      else item.skuId = skuResult.rows[0].id;
    }
    if (type === "skus") {
      const brand = importRequired(importValue(row, "brand_name"), "brand_name", rowNumber, errors);
      const brandResult = await db.query("SELECT id FROM brands WHERE LOWER(name)=LOWER($1) LIMIT 1", [brand]);
      if (!brandResult.rows.length) errors.push({ row: rowNumber, status: "error", message: `Brand '${brand}' not found` });
      else item.brandId = brandResult.rows[0].id;
    }
  }
}

async function validateImportRows(type, rawRows) {
  const expected = importSchemas[type];
  const prepared = [];
  const report = [];
  rawRows.forEach((source, index) => {
    const rowNumber = index + 2;
    const row = normalizeImportRow(source);
    const errors = [];
    expected.forEach((column) => {
      if (column !== "host_site_company_name" && column !== "category" && column !== "contact_name" && column !== "contact_phone" && column !== "contact_email" && column !== "address" && column !== "city" && column !== "sector" && column !== "install_date" && column !== "contract_start" && column !== "contract_end" && column !== "service_charge" && column !== "status" && column !== "lat" && column !== "lng") importRequired(importValue(row, column), column, rowNumber, errors);
    });
    if (type === "machines") {
      importRequired(row.name, "name", rowNumber, errors); importRequired(row.location, "location", rowNumber, errors);
      importNumber(row.lat, "lat", rowNumber, errors, { required: false }); importNumber(row.lng, "lng", rowNumber, errors, { required: false });
      importDate(row.install_date, "install_date", rowNumber, errors);
    }
    if (type === "slots") {
      importRequired(row.slot_number, "slot_number", rowNumber, errors); importNumber(row.capacity, "capacity", rowNumber, errors, { integer: true }); importNumber(row.current_stock, "current_stock", rowNumber, errors, { integer: true }); importNumber(row.low_stock_threshold, "low_stock_threshold", rowNumber, errors, { integer: true });
    }
    if (type === "host_sites") { importRequired(row.company_name, "company_name", rowNumber, errors); importNumber(row.service_charge, "service_charge", rowNumber, errors, { required: false }); importEmail(row.contact_email, "contact_email", rowNumber, errors); importDate(row.contract_start, "contract_start", rowNumber, errors); importDate(row.contract_end, "contract_end", rowNumber, errors); }
    if (type === "brands") { importRequired(row.name, "name", rowNumber, errors); importEmail(row.contact_email, "contact_email", rowNumber, errors); if (row.status && !["active", "pending", "inactive"].includes(String(row.status).toLowerCase())) errors.push({ row: rowNumber, status: "error", message: "status must be active, pending, or inactive" }); }
    if (type === "skus") { importRequired(row.name, "name", rowNumber, errors); importNumber(row.unit_price, "unit_price", rowNumber, errors, { required: false }); }
    prepared.push({ rowNumber, row, errors });
  });
  await resolveImportReferences(type, prepared);
  report.push(...prepared.flatMap((item) => item.errors));
  return { prepared, report };
}

async function writeImportRow(type, item) {
  const { row, hostSiteId, machineId, skuId, brandId } = item;
  if (type === "machines") {
    const result = await db.query(`INSERT INTO machines (name, location, city, sector, host_site_id, lat, lng, install_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (location) DO UPDATE SET name=EXCLUDED.name, city=EXCLUDED.city, sector=EXCLUDED.sector, host_site_id=EXCLUDED.host_site_id, lat=EXCLUDED.lat, lng=EXCLUDED.lng, install_date=EXCLUDED.install_date, updated_at=NOW() RETURNING id`, [row.name, row.location, row.city || null, row.sector || null, hostSiteId || null, row.lat === "" ? null : Number(row.lat), row.lng === "" ? null : Number(row.lng), row.install_date || null]);
    return result.rows[0].id;
  }
  if (type === "slots") {
    const result = await db.query(`INSERT INTO machine_slots (machine_id, slot_number, sku_id, capacity, current_stock, low_stock_threshold) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (machine_id, slot_number) DO UPDATE SET sku_id=EXCLUDED.sku_id, capacity=EXCLUDED.capacity, current_stock=EXCLUDED.current_stock, low_stock_threshold=EXCLUDED.low_stock_threshold, updated_at=NOW() RETURNING id`, [machineId, row.slot_number, skuId, Number(row.capacity), Number(row.current_stock), Number(row.low_stock_threshold)]);
    return result.rows[0].id;
  }
  if (type === "host_sites") {
    const existing = await db.query("SELECT id FROM host_sites WHERE LOWER(company_name)=LOWER($1) LIMIT 1", [row.company_name]);
    const result = existing.rows.length
      ? await db.query(`UPDATE host_sites SET contact_name=$1, contact_phone=$2, contact_email=$3, address=$4, city=$5, sector=$6, contract_start=$7, contract_end=$8, service_charge=$9, updated_at=NOW() WHERE id=$10 RETURNING id`, [row.contact_name || null, row.contact_phone || null, row.contact_email || null, row.address || null, row.city || null, row.sector || null, row.contract_start || null, row.contract_end || null, row.service_charge === "" ? 0 : Number(row.service_charge), existing.rows[0].id])
      : await db.query(`INSERT INTO host_sites (company_name, contact_name, contact_phone, contact_email, address, city, sector, contract_start, contract_end, service_charge) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [row.company_name, row.contact_name || null, row.contact_phone || null, row.contact_email || null, row.address || null, row.city || null, row.sector || null, row.contract_start || null, row.contract_end || null, row.service_charge === "" ? 0 : Number(row.service_charge)]);
    return result.rows[0].id;
  }
  if (type === "brands") {
    const result = await db.query(`INSERT INTO brands (name, contact_email, contact_phone, status) VALUES ($1,$2,$3,$4) ON CONFLICT (name) DO UPDATE SET contact_email=EXCLUDED.contact_email, contact_phone=EXCLUDED.contact_phone, status=EXCLUDED.status, updated_at=NOW() RETURNING id`, [row.name, row.contact_email || null, row.contact_phone || null, row.status || "active"]);
    return result.rows[0].id;
  }
  const result = await db.query(`INSERT INTO skus (brand_id, name, category, unit_price) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [brandId, row.name, row.category || null, row.unit_price === "" ? 0 : Number(row.unit_price)]);
  if (result.rows.length) return result.rows[0].id;
  const existing = await db.query("SELECT id FROM skus WHERE brand_id=$1 AND LOWER(name)=LOWER($2) LIMIT 1", [brandId, row.name]);
  if (!existing.rows.length) throw new Error(`SKU '${row.name}' could not be saved`);
  await db.query("UPDATE skus SET category=$1, unit_price=$2, updated_at=NOW() WHERE id=$3", [row.category || null, row.unit_price === "" ? 0 : Number(row.unit_price), existing.rows[0].id]);
  return existing.rows[0].id;
}

app.post("/operations/import", auth, operationsUpload.single("file"), async (req, res) => {
  let batchId = null;
  try {
    if (!importUserCanAccess(req)) return res.status(403).json({ error: "Admin or Operations access required" });
    const type = String(req.body?.type || "").trim().toLowerCase();
    if (!importSchemas[type]) return res.status(400).json({ error: "Invalid import type" });
    if (!req.file) return res.status(400).json({ error: "Spreadsheet file is required" });
    const cloudinaryUrl = await uploadImportFile(req.file);
    const batch = await db.query("INSERT INTO import_batches (filename, cloudinary_url, uploaded_by, sheet_type, status) VALUES ($1,$2,$3,$4,'processing') RETURNING *", [req.file.originalname, cloudinaryUrl, req.user?.name || req.user?.username || "Admin", type]);
    batchId = batch.rows[0].id;
    let rawRows;
    try {
      const workbook = XLSX.read(req.file.buffer, { type: "buffer", cellDates: true });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      rawRows = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: false });
    } catch (err) {
      await updateImportBatch(batchId, { status: "failed", error_count: 1, error_report: JSON.stringify([{ row: 0, status: "error", message: "Could not parse spreadsheet" }]) });
      return res.status(400).json({ error: "Could not parse spreadsheet", batch_id: batchId });
    }
    if (!rawRows.length) throw new Error("Spreadsheet has no data rows");
    const { prepared, report } = await validateImportRows(type, rawRows);
    let successCount = 0;
    for (const item of prepared) {
      if (item.errors.length) continue;
      try {
        const id = await writeImportRow(type, item);
        report.push({ row: item.rowNumber, status: "success", id }); successCount += 1;
      } catch (err) {
        report.push({ row: item.rowNumber, status: "error", message: err.message });
      }
    }
    const errorCount = report.filter((item) => item.status === "error").length;
    const status = successCount === 0 ? "failed" : "completed";
    await updateImportBatch(batchId, { total_rows: rawRows.length, success_count: successCount, error_count: errorCount, status, error_report: JSON.stringify(report) });
    const summary = { id: batchId, filename: req.file.originalname, sheet_type: type, total_rows: rawRows.length, success_count: successCount, error_count: errorCount, status, cloudinary_url: cloudinaryUrl };
    await emitOperationsEvent("import-completed", summary);
    res.status(201).json({ ...summary, error_report: report });
  } catch (err) {
    console.log("IMPORT ERROR:", err.message);
    if (batchId) await updateImportBatch(batchId, { status: "failed", error_count: 1, error_report: JSON.stringify([{ row: 0, status: "error", message: err.message }]) });
    res.status(500).json({ error: err.message || "Import failed", batch_id: batchId });
  }
});

app.get("/operations/imports", auth, async (req, res) => {
  try {
    const values = []; let filter = "";
    if (req.query.type && importSchemas[String(req.query.type)]) { values.push(String(req.query.type)); filter = "WHERE sheet_type=$1"; }
    const result = await db.query(`SELECT id, filename, cloudinary_url, uploaded_by, sheet_type, total_rows, success_count, error_count, status, created_at FROM import_batches ${filter} ORDER BY created_at DESC`, values);
    res.json(result.rows);
  } catch (err) {
    console.log("IMPORT HISTORY ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/operations/imports/:id", auth, async (req, res) => {
  try {
    const result = await db.query("SELECT * FROM import_batches WHERE id=$1", [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: "Import batch not found" });
    res.json(result.rows[0]);
  } catch (err) {
    console.log("IMPORT DETAIL ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/operations/import-template/:type", auth, async (req, res) => {
  try {
    const type = String(req.params.type || "").toLowerCase();
    if (!importSchemas[type]) return res.status(400).json({ error: "Invalid import type" });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([importSchemas[type]]), type);
    const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="snackit-${type}-template.xlsx"`);
    res.send(buffer);
  } catch (err) {
    console.log("IMPORT TEMPLATE ERROR:", err.message);
    res.status(500).json({ error: "Could not generate template" });
  }
});

app.get("/tickets/:id/status", auth, async (req, res) => {
  try {
    const result = await db.query(
      "SELECT id, status, state, refund_stage, updated_at FROM tickets WHERE id=$1",
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: "Ticket not found" });
    res.json({ ...result.rows[0], stages: ["RAISED", "VERIFYING", "UNDER_REVIEW", "PROCESSED"] });
  } catch (err) {
    console.log("TICKET STATUS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

/* =========================================================
   ANALYTICS
========================================================= */
app.get("/analytics/machine-health", auth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(90, Number(req.query.days) || 7));
    const threshold = Math.max(1, Number(req.query.threshold) || 5);
    const result = await db.query(
      `SELECT m.id, m.name, m.location, m.lat, m.lng,
              COUNT(t.id)::int AS complaint_count,
              (COUNT(t.id) >= $2) AS needs_maintenance
       FROM machines m
       LEFT JOIN tickets t ON t.machine_id = m.id AND t.created_at >= NOW() - ($1 * INTERVAL '1 day')
       GROUP BY m.id
       ORDER BY complaint_count DESC, m.name`,
      [days, threshold]
    );
    res.json({ window_days: days, threshold, machines: result.rows });
  } catch (err) {
    console.log("MACHINE HEALTH ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/sla", auth, async (req, res) => {
  try {
    const slaHours = Math.max(1, Number(req.query.sla_hours) || 24);
    const result = await db.query(
      `SELECT COALESCE(NULLIF(main_issue, ''), NULLIF(category, ''), 'Unknown') AS category,
              COUNT(*)::int AS ticket_count,
              ROUND(AVG(EXTRACT(EPOCH FROM (COALESCE(resolved_at, updated_at) - created_at)) / 3600)::numeric, 2) AS average_resolution_hours
       FROM tickets
       WHERE LOWER(COALESCE(status, '')) IN ('resolved', 'refunded', 'auto_refunded', 'closed')
       GROUP BY 1 ORDER BY 1`,
    );
    const breaching = await db.query(
      `SELECT id, phone, category, main_issue, sub_issue, priority, assigned_to, created_at,
              ROUND((EXTRACT(EPOCH FROM (NOW() - created_at)) / 3600)::numeric, 2) AS age_hours
       FROM tickets
       WHERE LOWER(COALESCE(status, '')) NOT IN ('resolved', 'refunded', 'auto_refunded', 'closed')
         AND created_at < NOW() - ($1 * INTERVAL '1 hour')
       ORDER BY created_at ASC`,
      [slaHours]
    );
    res.json({ sla_hours: slaHours, by_category: result.rows, breaching: breaching.rows });
  } catch (err) {
    console.log("SLA ANALYTICS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/agent-performance", auth, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT COALESCE(NULLIF(assigned_to, ''), 'Unassigned') AS agent,
              COUNT(*) FILTER (WHERE LOWER(COALESCE(status, '')) IN ('resolved', 'refunded', 'auto_refunded', 'closed'))::int AS tickets_closed,
              ROUND(AVG(EXTRACT(EPOCH FROM (COALESCE(resolved_at, updated_at) - created_at)) FILTER (WHERE LOWER(COALESCE(status, '')) IN ('resolved', 'refunded', 'auto_refunded', 'closed')) / 3600)::numeric, 2) AS average_resolution_hours
       FROM tickets GROUP BY 1 ORDER BY tickets_closed DESC, agent`
    );
    res.json(result.rows);
  } catch (err) {
    console.log("AGENT ANALYTICS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/csat", auth, async (req, res) => {
  try {
    const byCategory = await db.query(
      `SELECT COALESCE(NULLIF(t.main_issue, ''), NULLIF(t.category, ''), 'Unknown') AS category,
              ROUND(AVG(f.rating::numeric), 2) AS average_rating, COUNT(*)::int AS response_count
       FROM feedback f LEFT JOIN tickets t ON t.id = f.ticket_id
       WHERE f.rating IS NOT NULL GROUP BY 1 ORDER BY 1`
    );
    const byMachine = await db.query(
      `SELECT m.id AS machine_id, m.name, m.location,
              ROUND(AVG(f.rating::numeric), 2) AS average_rating, COUNT(*)::int AS response_count
       FROM feedback f JOIN tickets t ON t.id = f.ticket_id JOIN machines m ON m.id = t.machine_id
       WHERE f.rating IS NOT NULL GROUP BY m.id ORDER BY m.name`
    );
    res.json({ by_category: byCategory.rows, by_machine: byMachine.rows });
  } catch (err) {
    console.log("CSAT ANALYTICS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/product-not-dispensed", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        DATE(created_at) as date,
        COALESCE(NULLIF(sub_issue, ''), 'No Sub Issue') as sub_issue,
        COUNT(*) as count
      FROM tickets
      GROUP BY DATE(created_at), COALESCE(NULLIF(sub_issue, ''), 'No Sub Issue')
      ORDER BY date
    `);
    res.json(result.rows);
  } catch (err) {
    console.log("ANALYTICS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/category", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        COALESCE(NULLIF(main_issue, ''), NULLIF(issue, ''), 'Unknown') as main_issue,
        COALESCE(NULLIF(sub_issue, ''), 'No Sub Issue') as sub_issue,
        COUNT(*) as count
      FROM tickets
      GROUP BY 
        COALESCE(NULLIF(main_issue, ''), NULLIF(issue, ''), 'Unknown'),
        COALESCE(NULLIF(sub_issue, ''), 'No Sub Issue')
      ORDER BY count DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.log("ANALYTICS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/monthly", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT DATE_TRUNC('month', created_at) as month, COUNT(*) as count
      FROM tickets
      GROUP BY month
      ORDER BY month
    `);
    res.json(result.rows);
  } catch (err) {
    console.log("ANALYTICS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/refunds-daily", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        DATE(created_at) as date,
        SUM(CAST(refund_amount AS DECIMAL)) as total_refund
      FROM tickets
      WHERE refund_amount > 0
      GROUP BY DATE(created_at)
      ORDER BY date
    `);
    res.json(result.rows);
  } catch (err) {
    console.log("REFUND DAILY ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/analytics/refunds-monthly", auth, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        DATE_TRUNC('month', created_at) as month,
        SUM(CAST(refund_amount AS DECIMAL)) as total_refund
      FROM tickets
      WHERE refund_amount > 0
      GROUP BY month
      ORDER BY month
    `);
    res.json(result.rows);
  } catch (err) {
    console.log("REFUND MONTHLY ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

/* =========================================================
    WEBHOOK VERIFY
========================================================= */
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
    console.log("Webhook verified");
    return res.status(200).send(challenge);
  }

  console.log("Webhook verification failed");
  res.sendStatus(403);
});

/* =========================================================
   WEBHOOK RECEIVE
========================================================= */
if (!global.processedMessageIds) global.processedMessageIds = new Set();

app.post("/webhook", async (req, res) => {
  try {
    // The director's office number (coexistence): its own office bot, never the refund bot.
    try {
      if (await handleOfficeWebhook(req.body)) return res.sendStatus(200);
    } catch (err) {
      console.log("OFFICE WEBHOOK ERROR:", err.message);
    }

    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const msg = value?.messages?.[0];

    // Delivery ticks (sent / delivered / read / failed) for messages we sent.
    if (!msg && value?.statuses?.length) {
      await applyStatusUpdates(db, value.statuses);
      // Refiller messages (CAPA tasks, refill reminders) that failed late get the template or show why.
      await applyOutboxStatuses(value.statuses);
      return res.sendStatus(200);
    }

    if (!msg) return res.sendStatus(200);

    // De-dupe: WhatsApp can redeliver the same webhook (e.g. slow ack, cold start)
    if (msg.id) {
      if (global.processedMessageIds.has(msg.id)) {
        console.log("DUPLICATE WEBHOOK IGNORED:", msg.id);
        return res.sendStatus(200);
      }
      global.processedMessageIds.add(msg.id);
      // keep the set from growing forever
      if (global.processedMessageIds.size > 5000) {
        const [oldest] = global.processedMessageIds;
        global.processedMessageIds.delete(oldest);
      }
    }

    // Anyone who messages us can get normal messages for 24 hours; after that only templates.
    await noteInbound(msg.from);

    // DCs (PDF or photo) from the DC numbers in Live Stock → Settings add stock at that location.
    try {
      if (await handleStockDcWhatsApp(msg)) return res.sendStatus(200);
    } catch (err) {
      console.log("STOCK DC ERROR:", err.message);
    }

    // Action owners answer their Internal Audit tasks here (Started / Done).
    try {
      if (await handleFindingWhatsApp(msg)) return res.sendStatus(200);
    } catch (err) {
      console.log("FINDING MESSAGE ERROR:", err.message);
    }

    // Employees answer their Call Log tasks here (Started / Done / Forward, and a note after).
    try {
      if (await handleCallLogWhatsApp(msg)) return res.sendStatus(200);
    } catch (err) {
      console.log("CALL LOG MESSAGE ERROR:", err.message);
    }

    // Monish (CAPA overdue alerts) taps "Mark resolved" or says who fixed it.
    try {
      if (await handleCapaOverdueWhatsApp(msg)) return res.sendStatus(200);
    } catch (err) {
      console.log("CAPA OVERDUE MESSAGE ERROR:", err.message);
    }

    // The stock buyer taps Received / Processing / … on the Direct Supply list (see supplyBuyer.js).
    try {
      if (await handleSupplyBuyerWhatsApp(msg)) return res.sendStatus(200);
    } catch (err) {
      console.log("SUPPLY BUYER WHATSAPP ERROR:", err.message);
    }

    // Company admins send Direct Supply orders to this number (see supplyWhatsApp.js).
    try {
      if (await handleSupplyWhatsApp(msg)) return res.sendStatus(200);
    } catch (err) {
      console.log("SUPPLY WHATSAPP ERROR:", err.message);
    }

    // Refillers answer their CAPA tasks here; they never get the customer menu or a ticket.
    try {
      if (await handleRefillerWhatsApp(db, msg)) return res.sendStatus(200);
    } catch (err) {
      // Never lose a customer's message because of this check; carry on to the normal bot.
      console.log("REFILLER MESSAGE ERROR:", err.message);
    }

    const from = msg.from;
    const type = msg.type;

    let text = "";
    let isImage = false;
    let mediaUrl = null;
    let mediaType = null;

    if (type === "text") {
      text = msg.text?.body || "";
    }

    // Photos, videos, documents and voice notes are copied to Cloudinary so the
    // dashboard chat can show them. The bot flow still only treats photos and
    // videos as screenshots, exactly as before.
    const media = await storeIncomingMedia(msg);
    if (media) {
      text = text || media.caption;
      if (type === "image" || type === "video") {
        isImage = true;
        mediaType = type;
        mediaUrl = media.url || media.graphUrl;
      }
    }

    console.log("Incoming:", { from, text, type, isImage, mediaUrl });
    console.log("Creating/getting ticket for:", from);

    const ticket = await getOrCreateTicket(from);

    console.log("Ticket result:", ticket?.id);

    if (!ticket) {
      console.log("Ticket creation failed for:", from);
      return res.sendStatus(200);
    }

    await saveTicketMessage(db, {
      ticketId: ticket.id,
      sender: "user",
      text: text || (media ? "" : "[media]"),
      mediaUrl: media?.url || null,
      mediaType: media?.kind || null,
      fileName: media?.fileName || null,
      mimeType: media?.mimeType || null,
      waMessageId: msg.id || null,
    });
    // The reply timer and auto-close both count from the customer's latest message.
    await db.query("UPDATE tickets SET last_customer_message_at = NOW() WHERE id = $1", [ticket.id]).catch(() => {});

    // During a takeover the admin is told straight away, even with the dashboard closed.
    if (ticket.takeover === true || ticket.takeover === "true") {
      sendPushToUsers(db, ["admin"], {
        title: `Customer ${from} replied`,
        body: (text || (media ? `📎 Sent a ${media.kind === "image" ? "photo" : media.kind}` : "New message")).slice(0, 180),
        view: "tickets",
        ticketId: String(ticket.id),
        phone: from,
      });
    }

    await processMessage({
      ticketId: ticket.id,
      from,
      text,
      type,
      isImage,
      mediaUrl,
      mediaType,
      timestamp: Number(msg.timestamp || Date.now()),
    });

    res.sendStatus(200);
  } catch (err) {
    console.log("WEBHOOK ERROR:", err.message);
    res.sendStatus(200);
  }
});

/* =========================================================
    GET MESSAGES FOR A TICKET
========================================================= */
app.get("/admin/messages/:ticketId", auth, async (req, res) => {
  try {
    const { ticketId } = req.params;

    const result = await db.query(
      "SELECT * FROM messages WHERE ticket_id = $1 ORDER BY created_at ASC",
      [ticketId]
    );

    res.json(result.rows);
  } catch (err) {
    console.log("MESSAGES FETCH ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// The dashboard logo for everyone (the Admin Settings upload), whatever their pages.
app.get("/internal/branding", auth, (req, res) => {
  res.json({ logo: global.botSettings?.admin_logo || "" });
});

app.get("/internal/users", auth, (req, res) => {
  try {
    // Passwords never leave the server; admins also see each person's access.
    res.json(global.internalUsers.map((user) => publicUser(user, { withAccess: Boolean(req.user?.isAdmin) })));
  } catch (err) {
    console.log("INTERNAL USERS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// Checks a requested role and page list; unknown pages are dropped.
function accessFields(body) {
  const fields = {};
  if (body.accessRole !== undefined) {
    if (!ROLE_PRESETS[body.accessRole]) throw new Error("Unknown role");
    fields.accessRole = body.accessRole;
  }
  if (body.pages !== undefined) {
    if (!Array.isArray(body.pages)) throw new Error("Pages must be a list");
    fields.pages = body.pages.filter((page) => PAGES[page]);
  }
  return fields;
}

function endSessionsOf(userId) {
  for (const [token, session] of global.internalSessions) {
    if (String(session.userId) === String(userId)) global.internalSessions.delete(token);
  }
}

app.delete("/internal/users/:id", auth, (req, res) => {
  try {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
    const { id } = req.params;
    const removed = global.internalUsers.find((user) => String(user.id) === String(id));
    if (!removed) return res.status(404).json({ error: "Employee not found" });
    global.internalUsers = global.internalUsers.filter((user) => String(user.id) !== String(id));
    endSessionsOf(id);
    res.locals.activity = { action: `Deleted employee ${removed.name} (${removed.username})` };
    io.emit("internal-user-updated", { removedUserId: id });
    res.json({ success: true });
  } catch (err) {
    console.log("DELETE INTERNAL USER ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// An employee's WhatsApp number (for Call Log tasks): "" to clear, else stored as 91XXXXXXXXXX.
function employeeWhatsApp(value, user = null) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return { phone: "" };
  const phone = digits.length === 10 ? `91${digits}` : digits;
  if (!/^91[6-9]\d{9}$/.test(phone)) return { error: "Enter a 10-digit Indian mobile number for WhatsApp" };
  const other = global.internalUsers.find((item) => item !== user && item.phone === phone);
  if (other) return { error: `${other.name} already has this WhatsApp number` };
  return { phone };
}

app.post("/internal/users", auth, (req, res) => {
  try {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
    const { name, department, role, tags } = req.body || {};
    const whatsapp = employeeWhatsApp(req.body?.phone);
    if (whatsapp.error) return res.status(400).json({ error: whatsapp.error });

    if (!name || !department || !role) {
      return res.status(400).json({ error: "Name, department and role are required" });
    }

    const baseUsername = String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "") || "employee";
    let username = baseUsername;
    let suffix = 2;
    while (global.internalUsers.some((user) => user.username === username) || username === ADMIN_USER || global.nutanixUsers?.some((user) => user.username === username)) {
      username = `${baseUsername}${suffix}`;
      suffix += 1;
    }
    const generatedPassword = generatePassword();

    const nextUser = {
      id: Date.now() + Math.random(),
      username,
      password: hashPassword(generatedPassword),
      name: String(name).trim(),
      department: String(department).trim(),
      role: String(role).trim(),
      tags: getInternalTagList(tags ? String(tags).split(",") : []),
      phone: whatsapp.phone,
      ...accessFields(req.body || {}),
      whatsappTasks: Boolean(req.body?.whatsappTasks), // Internal Audit tasks also sent to their WhatsApp
      chatAccessSet: true, // Internal Chat only if it was ticked
    };

    global.internalUsers.push(nextUser);
    res.locals.activity = { action: `Added employee ${nextUser.name} (${username}) as ${accessFor(nextUser).roleLabel}` };
    io.emit("internal-user-updated", { user: publicUser(nextUser) });
    res.json({ success: true, user: publicUser(nextUser, { withAccess: true }), credentials: { username, password: generatedPassword } });
  } catch (err) {
    console.log("CREATE INTERNAL USER ERROR:", err.message);
    res.status(err.message.startsWith("Unknown") || err.message.startsWith("Pages") ? 400 : 500).json({ error: err.message });
  }
});

app.patch("/internal/users/:id", auth, (req, res) => {
  try {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
    const user = global.internalUsers.find((item) => String(item.id) === String(req.params.id));
    if (!user) return res.status(404).json({ error: "Employee not found" });

    const { name, department, role, tags, username, phone } = req.body || {};
    const before = accessFor(user);
    const beforeProfile = JSON.stringify([user.name, user.department, user.role, user.tags, user.username, user.phone || ""]);
    const snapshot = { name: user.name, department: user.department, role: user.role, tags: (user.tags || []).join(","), username: user.username, phone: user.phone || "" };
    if (phone !== undefined) {
      const whatsapp = employeeWhatsApp(phone, user);
      if (whatsapp.error) return res.status(400).json({ error: whatsapp.error });
      user.phone = whatsapp.phone;
    }
    const access = accessFields(req.body || {});
    if (username !== undefined) {
      const next = String(username).trim();
      if (!next) return res.status(400).json({ error: "Username can't be empty" });
      if (next === ADMIN_USER || global.internalUsers.some((item) => item !== user && item.username === next)) {
        return res.status(400).json({ error: "That username is already taken" });
      }
      user.username = next;
    }
    if (name !== undefined) user.name = String(name).trim();
    if (department !== undefined) user.department = String(department).trim();
    if (role !== undefined) user.role = String(role).trim();
    if (tags !== undefined) user.tags = getInternalTagList(Array.isArray(tags) ? tags : String(tags).split(","));
    Object.assign(user, access);
    const tasksBefore = Boolean(user.whatsappTasks);
    if (req.body?.whatsappTasks !== undefined) user.whatsappTasks = Boolean(req.body.whatsappTasks);

    const after = accessFor(user);
    const labels = { name: "name", department: "department", role: "job title", tags: "tags", username: "username", phone: "WhatsApp" };
    const current = { name: user.name, department: user.department, role: user.role, tags: (user.tags || []).join(","), username: user.username, phone: user.phone || "" };
    const changes = JSON.stringify([user.name, user.department, user.role, user.tags, user.username, user.phone || ""]) === beforeProfile
      ? []
      : Object.keys(labels).filter((key) => snapshot[key] !== current[key]).map((key) => `${labels[key]}: ${snapshot[key] || "—"} → ${current[key] || "—"}`);
    const accessNote = before.accessRole !== after.accessRole || before.pages.join() !== after.pages.join()
      ? ` · access: ${before.roleLabel} → ${after.roleLabel} (${after.pages.map((page) => PAGES[page]).join(", ") || "chat only"})`
      : "";
    const tasksNote = tasksBefore !== Boolean(user.whatsappTasks) ? ` · tasks on WhatsApp ${user.whatsappTasks ? "on" : "off"}` : "";
    res.locals.activity = { action: `Updated employee ${user.name}${changes.length ? ` (${changes.join("; ")})` : ""}${accessNote}${tasksNote}` };
    io.emit("internal-user-updated", { user: publicUser(user) });
    res.json({ success: true, user: publicUser(user, { withAccess: true }) });
  } catch (err) {
    console.log("UPDATE INTERNAL USER ERROR:", err.message);
    res.status(err.message.startsWith("Unknown") || err.message.startsWith("Pages") ? 400 : 500).json({ error: err.message });
  }
});

// Sets a new random password (shown once) and signs the person out everywhere.
app.post("/internal/users/:id/reset-password", auth, (req, res) => {
  if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
  const user = global.internalUsers.find((item) => String(item.id) === String(req.params.id));
  if (!user) return res.status(404).json({ error: "Employee not found" });
  const password = generatePassword();
  user.password = hashPassword(password);
  endSessionsOf(user.id);
  res.locals.activity = { action: `Reset password for ${user.name} (${user.username})` };
  res.json({ success: true, credentials: { username: user.username, password } });
});

// Excel of everyone's login to share with them. Old passwords can't be read (they're scrambled),
// so the list has none; "reset" gives the ticked people new passwords and puts those in the file.
function sendLoginsExcel(res, rows, withPasswords) {
  const loginAt = String(process.env.DASHBOARD_URL || "https://whatsapp-bot-frontend-snackit.vercel.app");
  const header = ["Name", "Username", ...(withPasswords ? ["New password"] : []), "WhatsApp number", "Department", "Job title", "Access", "Log in at", "How to log in"];
  const data = rows.map(({ user, password }) => [
    user.name, user.username, ...(withPasswords ? [password] : []),
    String(user.phone || "").replace(/^91(?=\d{10}$)/, ""), user.department || "", user.role || "", accessFor(user).roleLabel, loginAt,
    user.phone ? "Username + password, or OTP on WhatsApp" : "Username + password",
  ]);
  const sheet = XLSX.utils.aoa_to_sheet([header, ...data]);
  sheet["!cols"] = header.map((title, index) => ({ wch: Math.min(48, Math.max(title.length, ...data.map((row) => String(row[index] || "").length)) + 2) }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Logins");
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="snackit-${withPasswords ? "new-passwords" : "logins"}-${day}.xlsx"`);
  res.send(XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }));
}

app.get("/internal/users/logins.xlsx", auth, (req, res) => {
  if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
  res.locals.activity = { action: "Downloaded the employee login list (no passwords)" };
  sendLoginsExcel(res, global.internalUsers.map((user) => ({ user })), false);
});

// New passwords for the ticked people (never yourself, so you stay logged in), in an Excel.
app.post("/internal/users/reset-passwords.xlsx", auth, (req, res) => {
  if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
  const ids = new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String));
  const chosen = global.internalUsers.filter((user) => ids.has(String(user.id)) && String(user.id) !== String(req.user.userId));
  if (!chosen.length) return res.status(400).json({ error: "Tick at least one person (other than you)" });
  const rows = chosen.map((user) => {
    const password = generatePassword();
    user.password = hashPassword(password);
    endSessionsOf(user.id);
    return { user, password };
  });
  scheduleInternalSave();
  res.locals.activity = { action: `Reset passwords for ${rows.length} employee${rows.length === 1 ? "" : "s"} and downloaded them: ${rows.map(({ user }) => user.name).join(", ")}` };
  sendLoginsExcel(res, rows, true);
});

// Roles and pages the Employees page offers.
app.get("/internal/access-options", auth, (req, res) => {
  res.json({ pages: PAGES, roles: Object.fromEntries(Object.entries(ROLE_PRESETS).map(([key, preset]) => [key, { label: preset.label, pages: preset.pages, readOnly: preset.readOnly }])) });
});

app.get("/internal/chats", auth, (req, res) => {
  try {
    const userKey = getInternalUserKey(req.user);
    res.json(global.internalChats.filter((chat) => canSeeInternalChat(chat, req.user)).map((chat) => ({
      ...chat,
      unread: Number(chat.unreadBy?.[userKey] || 0),
    })));
  } catch (err) {
    console.log("INTERNAL CHATS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.delete("/internal/chats/:id", auth, (req, res) => {
  try {
    if (!req.user?.isAdmin) return res.status(403).json({ error: "Admin access required" });
    const { id } = req.params;
    const deleted = global.internalChats.find((chat) => String(chat.id) === String(id));
    global.internalChats = global.internalChats.filter((chat) => String(chat.id) !== String(id));
    if (deleted && isDirectChat(deleted)) emitInternalChat(deleted, "internal-chat-deleted", { chatId: id });
    else io.emit("internal-chat-deleted", { chatId: id });
    res.json({ success: true });
  } catch (err) {
    console.log("DELETE INTERNAL CHAT ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.patch("/internal/chats/:id", auth, (req, res) => {
  try {
    const chat = global.internalChats.find((item) => String(item.id) === String(req.params.id));
    if (!chat || !canSeeInternalChat(chat, req.user)) return res.status(404).json({ error: "Chat not found" });
    const { title, pinned, archived, favorite, priority } = req.body || {};
    if (title !== undefined) {
      const cleanTitle = String(title).trim();
      if (!cleanTitle) return res.status(400).json({ error: "Chat title cannot be empty" });
      chat.title = cleanTitle;
    }
    if (pinned !== undefined) chat.pinned = Boolean(pinned);
    if (archived !== undefined) chat.archived = Boolean(archived);
    if (favorite !== undefined) chat.favorite = Boolean(favorite);
    if (priority !== undefined && ["low", "medium", "urgent"].includes(priority)) chat.priority = priority;
    emitInternalChat(chat, "internal-chat-updated", { chat });
    res.json({ success: true, chat });
  } catch (err) {
    console.log("UPDATE INTERNAL CHAT ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.patch("/internal/chats/:id/read", auth, (req, res) => {
  try {
    const chat = global.internalChats.find((item) => String(item.id) === String(req.params.id));
    if (!chat || !canSeeInternalChat(chat, req.user)) return res.status(404).json({ error: "Chat not found" });
    chat.unreadBy = { ...(chat.unreadBy || {}), [getInternalUserKey(req.user)]: 0 };
    res.json({ success: true, chat: { ...chat, unread: 0 } });
  } catch (err) {
    console.log("MARK INTERNAL CHAT READ ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/internal/saved-replies", auth, (req, res) => {
  res.json(global.internalSavedReplies);
});

app.post("/internal/saved-replies", auth, (req, res) => {
  const title = String(req.body?.title || "").trim();
  const text = String(req.body?.text || "").trim();
  if (!title || !text) return res.status(400).json({ error: "Title and text are required" });
  const reply = { id: `reply-${Date.now()}`, title, text };
  global.internalSavedReplies.unshift(reply);
  res.json({ success: true, reply });
});

// Open (or create) the one-to-one chat between the signed-in person and another person.
app.post("/internal/direct", auth, (req, res) => {
  try {
    const me = getInternalUserKey(req.user);
    const other = String(req.body?.userKey || "").trim();
    const otherExists = other === "admin" || global.internalUsers.some((user) => String(user.id) === other);
    if (!other || !otherExists) return res.status(404).json({ error: "That person was not found" });
    if (other === me) return res.status(400).json({ error: "You can't start a chat with yourself" });

    let chat = global.internalChats.find((item) => isDirectChat(item) && item.members?.includes(me) && item.members?.includes(other));
    if (!chat) {
      chat = {
        id: Date.now() + Math.random(),
        type: "direct",
        department: "Direct",
        title: "Direct chat",
        members: [me, other],
        priority: "medium",
        participants: [internalUserNameForKey(me), internalUserNameForKey(other)],
        unread: 0,
        unreadBy: {},
        pinned: false,
        archived: false,
        favorite: false,
        messages: [],
      };
      global.internalChats.unshift(chat);
      emitInternalChat(chat, "internal-chat-updated", { chat });
    }
    res.json({ success: true, chat: { ...chat, unread: Number(chat.unreadBy?.[me] || 0) } });
  } catch (err) {
    console.error("DIRECT CHAT ERROR:", err.stack || err.message);
    res.status(500).json({ error: "Could not open the chat" });
  }
});

app.post("/internal/chats", auth, (req, res) => {
  try {
    const { department, title, priority, participants } = req.body || {};

    if (!department || !title) {
      return res.status(400).json({ error: "Department and title are required" });
    }

    const chatPriority = ["low", "medium", "urgent"].includes(priority) ? priority : "medium";
    const newChat = {
      id: Date.now() + Math.random(),
      department: String(department).trim(),
      title: String(title).trim(),
      priority: chatPriority,
      participants: Array.isArray(participants) && participants.length ? participants : ["Admin"],
      unread: 0,
      unreadBy: {},
      pinned: false,
      archived: false,
      favorite: false,
      messages: [],
    };

    global.internalChats.unshift(newChat);
    io.to(newChat.department).emit("internal-chat-updated", { chat: newChat });
    io.emit("internal-notification", {
      title: `${newChat.department} thread created`,
      priority: newChat.priority,
      message: `${newChat.title} was started for ${newChat.department}.`,
    });
    res.json({ success: true, chat: newChat });
  } catch (err) {
    console.error("CREATE INTERNAL CHAT ERROR:", err.stack || err.message);
    res.status(500).json({ error: `Chat could not be created: ${err.message}` });
  }
});

app.post("/internal/chats/:id/messages", auth, (req, res) => {
  try {
    if (!Array.isArray(global.internalChats)) global.internalChats = [];
    if (!Array.isArray(global.internalUsers)) global.internalUsers = [];
    if (!Array.isArray(global.internalNotifications)) global.internalNotifications = [];

    const { id } = req.params;
    const { sender, text, tag, priority, sourceUser } = req.body || {};
    const attachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
    const recipientIds = Array.isArray(req.body?.recipientIds) ? req.body.recipientIds : [];

    let chat = global.internalChats.find((item) => String(item.id) === String(id));
    if (chat && !canSeeInternalChat(chat, req.user)) return res.status(404).json({ error: "Chat not found" });

    if (!chat) {
      const fallbackDepartment = "Accounts";
      chat = {
        id: Number(id),
        department: fallbackDepartment,
        title: `${fallbackDepartment} chat`,
        priority: "medium",
        participants: [],
        unread: 0,
        messages: [],
      };
      global.internalChats.unshift(chat);
    }

    chat.messages = Array.isArray(chat.messages) ? chat.messages : [];
    chat.participants = Array.isArray(chat.participants) ? chat.participants : [];

    const cleanText = String(text || "").trim();
    if (!cleanText && !attachments.length) {
      return res.status(400).json({ error: "Message text or attachment is required" });
    }

    const senderName = req.user?.role === "admin" ? "Admin" : (req.user?.name || sender || "Employee");
    const message = {
      id: Date.now() + Math.random(),
      sender: senderName,
      text: cleanText,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      tag: tag || null,
      priority: ["low", "medium", "urgent"].includes(priority) ? priority : chat.priority || "medium",
      status: "open",
      attachments: attachments.map((file) => ({
        name: String(file?.name || "attachment"),
        type: String(file?.type || "application/octet-stream"),
        size: Number(file?.size || 0),
        dataUrl: typeof file?.dataUrl === "string" && file.dataUrl.length <= 8_000_000 ? file.dataUrl : null,
      })),
      // Everyone in a group sees every message; tags (mentions) highlight who must act.
      recipientIds: isDirectChat(chat) ? recipientIds : [],
      replyTo: req.body?.replyTo ? String(req.body.replyTo) : null,
      // In a department group only that department's people can be tagged.
      mentions: isDirectChat(chat) ? [] : (Array.isArray(req.body?.mentions) ? req.body.mentions.map(String) : [])
        .filter((userId, index, all) => all.indexOf(userId) === index)
        .filter((userId) => global.internalUsers.some((user) => String(user.id) === userId && user.department === chat.department)),
      reactions: {},
      assignedTo: null,
      createdAt: new Date().toISOString(),
      createdByKey: getInternalUserKey(req.user),
    };
    // A tagged message is a task; it can come with a due date.
    if (message.mentions.length && req.body?.dueAt && !Number.isNaN(new Date(req.body.dueAt).getTime())) {
      message.dueAt = new Date(req.body.dueAt).toISOString();
    }

    chat.messages.push(message);
    chat.unreadBy = { ...(chat.unreadBy || {}) };
    const senderKey = getInternalUserKey(req.user);
    // Department groups include everyone (plus admin); direct chats just their two members.
    const recipientKeys = isDirectChat(chat) ? chat.members.map(String) : ["admin", ...global.internalUsers.map((user) => String(user.id))];
    recipientKeys.forEach((userKey) => {
      if (String(userKey) !== senderKey) chat.unreadBy[userKey] = Number(chat.unreadBy[userKey] || 0) + 1;
    });
    chat.unread = Number(chat.unreadBy[senderKey] || 0);
    chat.priority = message.priority;
    // Names only (older chats also stored employee ids here).
    chat.participants = Array.from(new Set([
      ...chat.participants,
      ...recipientIds.map((userId) => internalUserNameForKey(String(userId))),
      senderName,
    ])).filter((name) => !/^\d+(\.\d+)?$/.test(String(name)));

    if (isDirectChat(chat)) {
      // Private: no shared notification feed, only the two members hear about it.
      const notification = {
        id: Date.now() + Math.random(),
        department: "Direct",
        priority: message.priority,
        title: senderName,
        message: cleanText || `Attachment sent (${attachments.length})`,
        sourceUser: sourceUser || sender || senderName,
        recipientIds: chat.members.filter((key) => key !== senderKey),
        createdAt: new Date().toISOString(),
      };
      emitInternalChat(chat, "internal-chat-updated", { chat, notification });
      emitInternalChat(chat, "internal-notification", notification);
      const pushKeys = chat.members
        .filter((key) => key !== senderKey)
        .map((key) => (key === "admin" ? "admin" : global.internalUsers.find((user) => String(user.id) === key)?.username));
      sendPushToUsers(db, pushKeys, {
        title: senderName,
        body: (cleanText || `📎 ${attachments.length} attachment${attachments.length === 1 ? "" : "s"}`).slice(0, 180),
        chatId: String(chat.id),
        department: "Direct",
        priority: message.priority,
      });
      return res.json({ success: true, chat, notification });
    }

    const relatedUsers = global.internalUsers.filter((user) => user.department === chat.department || recipientIds.includes(String(user.id)));
    const targetUsers = relatedUsers.map((user) => user.name);

    const notification = addInternalNotification({
      department: chat.department,
      priority: chat.priority,
      title: chat.title,
      targetUsers,
      message: cleanText || `Attachment sent (${attachments.length})`,
      sourceUser: sourceUser || sender || "Admin",
    });
    notification.mentionUserIds = message.mentions;
    notification.recipientIds = [];
    notification.notifyAll = req.body?.notifyAll === true;

    io.emit("internal-chat-updated", { chat, notification });
    io.emit("internal-notification", notification);

    // Phone notifications to every member but the sender; tagged people get a "tagged you" alert.
    const senderPushKey = pushUserKey(req.user);
    const pushBody = `${senderName}: ${cleanText || `📎 ${attachments.length} attachment${attachments.length === 1 ? "" : "s"}`}`.slice(0, 180);
    const chatUsers = global.internalUsers.filter((user) => hasPage(accessFor(user), "chat")); // only people with Internal Chat
    const taggedUsers = chatUsers.filter((user) => message.mentions.includes(String(user.id)));
    const taggedKeys = taggedUsers.map((user) => user.username);
    sendPushToUsers(db, taggedKeys.filter((key) => key !== senderPushKey), {
      title: `${senderName} tagged you in ${chat.title || chat.department}`,
      body: pushBody,
      chatId: String(chat.id),
      department: chat.department,
      priority: message.priority,
    });
    sendPushToUsers(db, ["admin", ...chatUsers.map((user) => user.username)].filter((key) => key !== senderPushKey && !taggedKeys.includes(key)), {
      title: chat.title || `${chat.department} chat`,
      body: pushBody,
      chatId: String(chat.id),
      department: chat.department,
      priority: message.priority,
    });

    res.json({ success: true, chat, notification });
  } catch (err) {
    console.error("CREATE INTERNAL MESSAGE ERROR:", err.stack || err.message);
    res.status(500).json({ error: `Message could not be sent: ${err.message}` });
  }
});

app.patch("/internal/chats/:chatId/messages/:messageId/status", auth, (req, res) => {
  try {
    const chat = global.internalChats.find((item) => String(item.id) === String(req.params.chatId));
    if (!chat || !canSeeInternalChat(chat, req.user)) return res.status(404).json({ error: "Chat not found" });

    const message = chat.messages.find((item) => String(item.id) === String(req.params.messageId));
    if (!message) return res.status(404).json({ error: "Message not found" });

    const allowedStatuses = ["open", "in-progress", "resolved"];
    if (!allowedStatuses.includes(req.body?.status)) {
      return res.status(400).json({ error: "Invalid message status" });
    }

    // Only the people tagged in the message can move it to In progress / Resolved.
    const isTagged = Array.isArray(message.mentions) && message.mentions.map(String).includes(getInternalUserKey(req.user));
    if (!isTagged) return res.status(403).json({ error: "Only the people tagged in this message can update its status" });

    message.status = req.body.status;
    message.statusUpdatedBy = req.user?.name || "Admin";
    message.statusUpdatedByKey = getInternalUserKey(req.user);
    message.statusUpdatedAt = new Date().toISOString();
    message.completedAt = req.body.status === "resolved" ? message.statusUpdatedAt : null;
    message.history = [...(message.history || []), { at: message.statusUpdatedAt, by: message.statusUpdatedBy, action: { open: "reopened", "in-progress": "started", resolved: "resolved" }[req.body.status] }].slice(-30);
    emitInternalChat(chat, "internal-chat-updated", { chat });
    res.json({ success: true, chat });
  } catch (err) {
    console.log("UPDATE INTERNAL MESSAGE STATUS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.patch("/internal/chats/:chatId/messages/:messageId", auth, (req, res) => {
  try {
    const chat = global.internalChats.find((item) => String(item.id) === String(req.params.chatId));
    if (!chat || !canSeeInternalChat(chat, req.user)) return res.status(404).json({ error: "Chat not found" });
    const message = chat.messages.find((item) => String(item.id) === String(req.params.messageId));
    if (!message) return res.status(404).json({ error: "Message not found" });

    if (req.body?.assignedTo !== undefined) message.assignedTo = req.body.assignedTo ? String(req.body.assignedTo) : null;
    if (req.body?.reaction) {
      const reaction = String(req.body.reaction);
      const userKey = getInternalUserKey(req.user);
      message.reactions = { ...(message.reactions || {}) };
      message.reactions[reaction] = Array.isArray(message.reactions[reaction]) ? message.reactions[reaction] : [];
      message.reactions[reaction] = message.reactions[reaction].includes(userKey)
        ? message.reactions[reaction].filter((key) => key !== userKey)
        : [...message.reactions[reaction], userKey];
    }
    emitInternalChat(chat, "internal-chat-updated", { chat });
    res.json({ success: true, chat });
  } catch (err) {
    console.log("UPDATE INTERNAL MESSAGE ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

app.get("/internal/notifications", auth, (req, res) => {
  try {
    res.json(global.internalNotifications.slice(0, 8));
  } catch (err) {
    console.log("INTERNAL NOTIFICATIONS ERROR:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

/* =========================================================
    HEALTH CHECK
========================================================= */
app.get("/", (req, res) => {
  res.send("Snackit backend running");
});

/* =========================================================
    START SERVER
========================================================= */
const PORT = process.env.PORT || 3000;

loadBotSettingsFromDb();

setInterval(unlessQuiet(() => autoCloseInactiveTickets()), 60 * 1000);

// The Operations pages (low-stock queue, renewals) are hidden (SHOW_OPERATIONS in App.jsx), so
// their 15-minute alerts are off: they only kept the database awake. Turn back on with them.
if (process.env.OPERATIONS_ALERTS === "on") {
  setInterval(unlessQuiet(() => { recalculateInventoryAlerts(); emitRenewalWarnings(); }), 15 * 60 * 1000);
}

try {
  await loadInternalState(db);
} catch (err) {
  console.error("INTERNAL CHAT LOAD ERROR (starting with defaults):", err.message);
}

// Passwords left over from before are scrambled once; the plain text is never kept.
if (migrateUserPasswords(global.internalUsers)) scheduleInternalSave();
if (migrateChatAccess(global.internalUsers)) scheduleInternalSave();
if (!ADMIN_PASS) console.warn("⚠️ ADMIN_PASS is not set: the shared owner login is disabled. Named admin accounts still work.");

try {
  await ensureActivityLog(db);
} catch (err) {
  console.error("ACTIVITY LOG SETUP ERROR:", err.message);
}

// Refill schedule: builds visits from schedules and sends reminders every minute.
try {
  await ensureRefillTables(db, { sendPush: (userKeys, payload) => sendPushToUsers(db, userKeys, payload) });
  await ensureRefillerApp(db).catch((err) => console.error("REFILLER APP SETUP ERROR:", err.message));
  setInterval(unlessQuiet(refillTick), 60 * 1000);
  setInterval(unlessQuiet(taskReminderTick), 5 * 60 * 1000);
  setTimeout(refillTick, 15 * 1000);
  setTimeout(() => readMissedScreenshots(), 60 * 1000);
  // Old photos are deleted from Cloudinary to stay within the free plan (see imageRetention.js).
  await ensureImageRetention(db).catch((err) => console.error("IMAGE CLEAN-UP SETUP ERROR:", err.message));
  await ensureCallLog(db, { onChange: () => io.emit("call-log-changed") }).catch((err) => console.error("CALL LOG SETUP ERROR:", err.message));
  await ensureDirectSupply(db).catch((err) => console.error("DIRECT SUPPLY SETUP ERROR:", err.message));
  // Fruits and packaged products are two supplies (Direct Supply / Packaged Supply pages).
  await ensureSupplySegments(db).catch((err) => console.error("SUPPLY SEGMENTS SETUP ERROR:", err.message));
  await ensureSupplyBilling(db).catch((err) => console.error("SUPPLY BILLING SETUP ERROR:", err.message));
  await ensureSupplyOrderLink(db, { onChanged: () => io.emit("supply-changed") }).catch((err) => console.error("SUPPLY ORDER LINK SETUP ERROR:", err.message));
  await ensureClientPortal(db).catch((err) => console.error("CLIENT PORTAL SETUP ERROR:", err.message));
  await ensureShopAccess(db).catch((err) => console.error("SHOP ACCESS SETUP ERROR:", err.message));
  await ensureLocationTeams(db).catch((err) => console.error("LOCATION TEAMS SETUP ERROR:", err.message));
  initSupplyReports(db);
  initSupplyAnalytics(db);
  // Live Stock: what is in each vending machine (Wendor sales + refill photos).
  await ensureMachineStock(db).catch((err) => console.error("LIVE STOCK SETUP ERROR:", err.message));
  await ensureLocationStock(db, { onChanged: () => io.emit("stock-changed") }).catch((err) => console.error("LOCATION STOCK SETUP ERROR:", err.message));
  ensureSalesData(db);
  // Nutanix dashboard: Nutanix's machines on their own, from the Wendor reports uploaded there.
  await ensureNutanix(db).catch((err) => console.error("NUTANIX SETUP ERROR:", err.message));
  await ensureNutanixUsers(db).catch((err) => console.error("NUTANIX USERS SETUP ERROR:", err.message));
  // vNetra's daily report emails → the Nutanix dashboard (only when the Gmail env vars are set).
  await ensureNutanixMail(db).catch((err) => console.error("NUTANIX MAIL SETUP ERROR:", err.message));
  if (mailConfigured()) {
    setTimeout(() => checkNutanixMail().catch((err) => console.log("NUTANIX MAIL ERROR:", err.message)), 60 * 1000);
    setInterval(unlessQuiet(() => checkNutanixMail().catch((err) => console.log("NUTANIX MAIL ERROR:", err.message))), 30 * 60 * 1000);
  }
  // Gate register (the tablet): attendance, visitors, stock inward / outward; photos kept 90 days.
  await ensureGateRegister(db).catch((err) => console.error("GATE REGISTER SETUP ERROR:", err.message));
  setTimeout(cleanGatePhotos, 7 * 60 * 1000);
  setInterval(unlessQuiet(cleanGatePhotos), 12 * 60 * 60 * 1000);
  initSupplyWhatsApp(db, { onChanged: () => io.emit("supply-changed") });
  // The master sheet goes to the buyer (Admin Settings) when all companies have ordered or at the cutoff.
  await ensureSupplyBuyer(db, { onChanged: () => io.emit("supply-changed") }).catch((err) => console.error("SUPPLY BUYER SETUP ERROR:", err.message));
  // Delivery challans (one per company) when the buyer taps Out for delivery.
  await ensureSupplyChallan(db, { getBuyer: buyerContact, onChanged: () => io.emit("supply-changed") }).catch((err) => console.error("SUPPLY CHALLAN SETUP ERROR:", err.message));
  setInterval(unlessQuiet(supplyBuyerTick), 2 * 60 * 1000);
  setTimeout(supplyBuyerTick, 60 * 1000);
  // CAPA tasks open for 24 hours: WhatsApp alert to Monish (Admin Settings), then a 10 am daily reminder.
  await ensureCapaOverdue(db).catch((err) => console.error("CAPA OVERDUE SETUP ERROR:", err.message));
  setInterval(unlessQuiet(capaOverdueTick), 5 * 60 * 1000);
  setTimeout(capaOverdueTick, 90 * 1000);
  setTimeout(cleanOldImages, 5 * 60 * 1000);
  setInterval(unlessQuiet(cleanOldImages), 6 * 60 * 60 * 1000);
  // Saved invoices older than Admin Settings → "Saved invoices" (0 = keep forever).
  await ensureSavedInvoices(db).catch((err) => console.error("SAVED INVOICES SETUP ERROR:", err.message));
  // Office WhatsApp number + office bot; new leads alert admins and people with Office Leads.
  await ensureOfficeBot(db, { leadAudience: () => ["admin", ...global.internalUsers.filter((user) => hasPage(accessFor(user), "office_leads")).map((user) => user.username)] })
    .catch((err) => console.error("OFFICE BOT SETUP ERROR:", err.message));
  setTimeout(() => cleanOldInvoices().catch(() => {}), 6 * 60 * 1000);
  setInterval(unlessQuiet(() => cleanOldInvoices().catch((err) => console.log("INVOICE CLEAN-UP ERROR:", err.message))), 6 * 60 * 60 * 1000);
} catch (err) {
  console.error("REFILL SCHEDULE SETUP ERROR:", err.message);
}

await ensureWhatsAppOutbox(db).catch((err) => console.error("WHATSAPP OUTBOX SETUP ERROR:", err.message));

// Which of our sites each ticket's location points to; existing tickets are matched too.
const setUpSiteMatching = () => ensureSiteMatching(db, { onChanged: () => ticketsChanged() });
await setUpSiteMatching().catch((err) => {
  console.error("SITE MATCHING SETUP ERROR (trying again shortly):", err.message);
  setTimeout(() => setUpSiteMatching().catch((retryErr) => console.error("SITE MATCHING SETUP ERROR:", retryErr.message)), 20000);
});

// Ticket reply timers (overdue alerts every 5 minutes) and refund checks (see ticketWatch.js).
try {
  await ensureTicketWatch(db, {
    sendWhatsApp,
    // Everyone who can open Tickets gets the phone notification.
    pushToTeam: (payload) => sendPushToUsers(db, ["admin", ...global.internalUsers.filter((user) => hasPage(accessFor(user), "tickets")).map((user) => user.username)], payload),
  });
  setInterval(unlessQuiet(alertOverdueTickets), 5 * 60 * 1000);
  setTimeout(alertOverdueTickets, 2 * 60 * 1000);
  setTimeout(() => fingerprintMissedScreenshots(async (url) => Buffer.from((await axios.get(url, { responseType: "arraybuffer", timeout: 20000 })).data)), 3 * 60 * 1000);
} catch (err) {
  console.error("TICKET WATCH SETUP ERROR:", err.message);
}

// httpServer (not app) so the socket.io live updates are served on the same port.
httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(` Server running on port ${PORT}`);
});