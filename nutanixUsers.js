/* Nutanix dashboard logins (people from Nutanix, like their director).
   They aren't Snackit employees: they never show in Employees, Internal Chat or tasks, and they can
   only open the Nutanix dashboard (view only). The owner adds and removes them on the Nutanix page.
   Kept in Postgres (nutanix_users) and in memory (global.nutanixUsers) for quick session checks. */
import { generatePassword, hashPassword, verifyPassword, newSessionToken } from "./accessControl.js";

let db;
global.nutanixUsers = global.nutanixUsers || [];

async function reload() {
  const { rows } = await db.query("SELECT id, name, username, password, created_by, created_at, last_login_at FROM nutanix_users ORDER BY created_at");
  global.nutanixUsers = rows;
}

export async function ensureNutanixUsers(database) {
  db = database;
  await db.query(`CREATE TABLE IF NOT EXISTS nutanix_users (
    id SERIAL PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE, password TEXT NOT NULL,
    created_by TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), last_login_at TIMESTAMPTZ
  )`);
  await reload();
}

const findUser = (id) => global.nutanixUsers.find((u) => String(u.id) === String(id));

// The person behind a session (server.js sessionUser): view only, the Nutanix page alone.
export function nutanixSessionUser(session) {
  const user = findUser(session.nutanixUserId);
  if (!user) return null; // removed: logged out
  return { role: "nutanix", nutanixUserId: user.id, name: user.name, username: user.username, pages: ["nutanix"], readOnly: true, isAdmin: false, accessRole: "nutanix", roleLabel: "Nutanix viewer" };
}

export function nutanixLoginPayload(user, token) {
  return { token, role: "nutanix", name: user.name, username: user.username, pages: ["nutanix"], readOnly: true, isAdmin: false, accessRole: "nutanix", roleLabel: "Nutanix viewer" };
}

// /login: a Nutanix login with this username and password, or null.
export async function nutanixLogin(username, password) {
  const user = global.nutanixUsers.find((u) => u.username.toLowerCase() === String(username).toLowerCase());
  if (!user || !verifyPassword(password, user.password)) return null;
  const token = newSessionToken();
  global.internalSessions.set(token, { nutanixUserId: user.id, name: user.name, createdAt: Date.now() });
  user.last_login_at = new Date();
  db.query("UPDATE nutanix_users SET last_login_at = NOW() WHERE id = $1", [user.id]).catch(() => {});
  return { user, payload: nutanixLoginPayload(user, token) };
}

function endSessions(id) {
  for (const [token, session] of global.internalSessions) if (String(session.nutanixUserId) === String(id)) global.internalSessions.delete(token);
}

const publicOf = (u) => ({ id: u.id, name: u.name, username: u.username, created_by: u.created_by, created_at: u.created_at, last_login_at: u.last_login_at });

export function registerNutanixUserRoutes(app, { auth, usernameTaken, saveSessions }) {
  const ownerOnly = (req, res, next) => (req.user?.isAdmin ? next() : res.status(403).json({ error: "Only the owner can manage Nutanix logins" }));
  const handle = (label, fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) { console.log(`${label} ERROR:`, err.message); res.status(err.expose ? 400 : 500).json({ error: err.expose ? err.message : "Server error" }); }
  };
  const fail = (message) => Object.assign(new Error(message), { expose: true });

  app.get("/nutanix/users", auth, ownerOnly, handle("NUTANIX USERS", async (req, res) => {
    res.json(global.nutanixUsers.map(publicOf));
  }));

  // A new login: the password is made here and shown once.
  app.post("/nutanix/users", auth, ownerOnly, handle("NUTANIX USER ADD", async (req, res) => {
    const name = String(req.body?.name || "").trim().slice(0, 80);
    if (!name) throw fail("Enter the person's name");
    const base = String(req.body?.username || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "") || "nutanix";
    if (req.body?.username && (usernameTaken(base) || global.nutanixUsers.some((u) => u.username === base))) throw fail(`The username "${base}" is already taken`);
    let username = base;
    for (let n = 2; usernameTaken(username) || global.nutanixUsers.some((u) => u.username === username); n += 1) username = `${base}${n}`;
    const password = generatePassword();
    await db.query("INSERT INTO nutanix_users (name, username, password, created_by) VALUES ($1, $2, $3, $4)", [name, username, hashPassword(password), req.user?.name || req.user?.username || null]);
    await reload();
    res.locals.activity = { section: "Nutanix", action: `Added Nutanix dashboard login for ${name} (${username})` };
    res.json({ user: publicOf(global.nutanixUsers.find((u) => u.username === username)), credentials: { username, password } });
  }));

  // A new password (the old one stops working; they're logged out).
  app.post("/nutanix/users/:id/password", auth, ownerOnly, handle("NUTANIX USER PASSWORD", async (req, res) => {
    const user = findUser(req.params.id);
    if (!user) throw fail("That login doesn't exist any more");
    const password = generatePassword();
    await db.query("UPDATE nutanix_users SET password = $2 WHERE id = $1", [user.id, hashPassword(password)]);
    await reload();
    endSessions(user.id);
    saveSessions();
    res.locals.activity = { section: "Nutanix", action: `New password for Nutanix login ${user.name} (${user.username})` };
    res.json({ credentials: { username: user.username, password } });
  }));

  app.delete("/nutanix/users/:id", auth, ownerOnly, handle("NUTANIX USER REMOVE", async (req, res) => {
    const user = findUser(req.params.id);
    if (!user) return res.json({ ok: true });
    await db.query("DELETE FROM nutanix_users WHERE id = $1", [user.id]);
    await reload();
    endSessions(user.id);
    saveSessions();
    res.locals.activity = { section: "Nutanix", action: `Removed Nutanix dashboard login ${user.name} (${user.username})` };
    res.json({ ok: true });
  }));
}
