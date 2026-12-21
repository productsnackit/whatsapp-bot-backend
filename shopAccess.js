/* =========================================================
    COMPANY SHOPS · WHO CAN ORDER WHAT
    Each company that orders through the shop (/?shop logins and order links) has its own
    settings on the dashboard (Direct Supply → Setup → Company shops):
      • its admins' logins and passwords (clientPortal.js);
      • which product categories it can order (supply_companies.shop_categories:
        NULL = everything, otherwise the list of categories it sees in its shop).
    An item's category is its category, or "Fresh Fruit" / "Other items" when it has none.
========================================================= */
let db = null;

// The 21 companies on the shop list (Dec 2026), added once if they aren't there yet.
const SHOP_COMPANIES = ["Solera", "Sanas", "Anthropic", "UiPath", "Alphadyne", "Kennametal", "Nutanix", "Fivetran", "Game Infinity", "Fleek",
  "Observe.AI", "Tredence", "Paychex", "Point72", "Prophecy", "Pixxel", "SCB", "Cred ONE", "AERO", "Cred Bhive", "Newtap"];
const norm = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");

export const CATEGORY_SQL = "COALESCE(NULLIF(p.category, ''), CASE WHEN p.segment = 'fruits' THEN 'Fresh Fruit' ELSE 'Other items' END)";
const SECTION_SQL = "COALESCE(p.shop_section, CASE WHEN p.segment = 'fruits' THEN 'pantry' ELSE 'other' END)";

export async function ensureShopAccess(database) {
  db = database;
  await db.query("ALTER TABLE supply_companies ADD COLUMN IF NOT EXISTS shop_categories TEXT[]");
  const { rows: done } = await db.query("SELECT 1 FROM app_settings WHERE key = 'shop_companies_v1'");
  if (done.length) return;
  const { rows: existing } = await db.query("SELECT id, name FROM supply_companies");
  let added = 0;
  for (const name of SHOP_COMPANIES) {
    const key = norm(name);
    if (existing.some((company) => norm(company.name) === key || (key === "uipath" && norm(company.name).startsWith("uipath")))) continue;
    await db.query("INSERT INTO supply_companies (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [name]);
    added += 1;
  }
  await db.query("INSERT INTO app_settings (key, value) VALUES ('shop_companies_v1', $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
  console.log(`🏢 Company shops: ${added} companies added from the shop list`);
}

// Can this company order this item? (the company row has shop_categories)
export const allows = (company, category) => !Array.isArray(company?.shop_categories) || company.shop_categories.includes(category);

export function registerShopAccessRoutes(app, { auth }) {
  const handle = (label, fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) { console.error(`${label} ERROR:`, err.message); res.status(500).json({ error: "Something went wrong. Please try again." }); }
  };

  // Every company with its access and number of logins, and every category in the shop.
  app.get("/supply/shop-companies", auth, handle("SHOP COMPANIES", async (req, res) => {
    const [{ rows: companies }, { rows: categories }] = await Promise.all([
      db.query(`SELECT c.id, c.name, c.active, c.shop_categories,
                       COUNT(u.id)::int AS logins, COUNT(u.id) FILTER (WHERE u.active)::int AS active_logins, MAX(u.last_login_at) AS last_login_at
                FROM supply_companies c LEFT JOIN supply_client_users u ON u.company_id = c.id
                GROUP BY c.id ORDER BY c.active DESC, c.name`),
      db.query(`SELECT ${SECTION_SQL} AS section, ${CATEGORY_SQL} AS category, COUNT(*)::int AS items
                FROM supply_products p
                WHERE p.in_shop OR p.sell_price IS NOT NULL
                   OR EXISTS (SELECT 1 FROM supply_lines l WHERE l.product_id = p.id AND l.created_at > NOW() - INTERVAL '120 days')
                GROUP BY 1, 2 ORDER BY 1, 2`),
    ]);
    res.json({ companies, categories });
  }));

  // What a company can order: categories = null (everything) or a list.
  app.patch("/supply/companies/:id/shop-access", auth, handle("SHOP ACCESS", async (req, res) => {
    const raw = req.body?.categories;
    const categories = raw === null ? null : Array.isArray(raw) ? [...new Set(raw.map((c) => String(c || "").trim()).filter(Boolean))].slice(0, 200) : undefined;
    if (categories === undefined) return res.status(400).json({ error: "Choose the categories" });
    const { rows } = await db.query("UPDATE supply_companies SET shop_categories = $2 WHERE id = $1 RETURNING id, name, shop_categories", [req.params.id, categories]);
    if (!rows.length) return res.status(404).json({ error: "Company not found" });
    res.locals.activity = { section: "Direct Supply", action: `Shop access for ${rows[0].name}: ${categories ? `${categories.length} categories` : "everything"}` };
    res.json(rows[0]);
  }));
}
