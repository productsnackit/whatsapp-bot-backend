/* =========================================================
    COMPANY SHOP · PANTRY ITEMS
    The pantry list Snackit sells to companies (Dec 2026), added once to the items and shown in
    the company shop (/?shop and the order link) under its sub-category. Items already known
    (same name) just get the category and are put in the shop. Names, photos and categories are
    changed in Direct Supply → Setup → Items.
========================================================= */
import { cleanName } from "./supplyParse.js";

export const PANTRY = [
  ["Candy & Chocolates", ["ALPENLIEBE GOLD STRAWBERRY(132GMS)", "ALPENLIEBE GOLD STRAWBERRY(297GMS)", "ALPENLIEBE GOLD(132GMS)", "ALPENLIEBE GOLD(297GMS)", "CADBURY CHOCLAIRS GOLD(588GMS)", "CADBURY DAIRY MILK CHOCOLATE FRUIT & NUT (36gm)", "Ferrero Rocher 200gm", "KOPIKO CANDY (140GMS)", "KOPIKO CANDY (297.5GMS)", "PASS PASS PULSE (526.5GMS)"]],
  ["Cereals & Oats", ["Bagrry's crunchy museli (500G)", "Bagrry's Fruit & nut cranberry Museli (400G)", "Bagrry's mixed fruit museli (500G)", "Bagrry's Nutty Fruity Museli (425G)", "KELLOGGS CORNFLAKES ALMOND HONEY(1KG)", "KELLOGGS MUESLI FRUIT NUT AND SEEDS(750GMS)", "KELLOGG’S CORN FLAKES ORIGINAL (875G)", "KELLOGS MULTIGRAIN CHOCOS(385GMS)", "QUAKER OATS (600GMS)", "SAFFOLA MASALA OATS CLASSIC MASALA (38G)", "SAFFOLA MASALA OATS CURRY CORN PEPPER (38G)", "SAFFOLA MASALA OATS MASALA CORRIANDER (38G)", "SAFFOLA MASALA OATS PEPPY TOMATO (38G)", "SAFFOLA MASALA OATS VEGGIE TWIST (38G)"]],
  ["Chips & Snacks", ["KELLOGGS PRINGLES ORIGINAL", "KELLOGGS PRINGLES SOUR & CREAM", "Pringles sour cream & onion"]],
  ["Coffee", ["BRU SUPER STRONG(2.2GMS)", "COTHAS COFFEE SOUTH INDIAN FILTER COFFEE(500GMS)", "MEDIUM ROASTED COFFEE BEANS(500GMS)", "NESCAFE SUNRISE INSTANT COFFEE(1.3GMS)"]],
  ["Dairy", ["AMUL BUTTER (100G)", "AMUL BUTTER (500G)", "Epigamia Flavoured Yogurts 85GM", "Epigamia Plain Yogurts 85GM", "MILKY MIST TONED MILK(1LTR)"]],
  ["Dry Fruits & Nuts", ["HAPPILO AFGHANI ANJEER(200GM)", "HAPPILO CALIFORNIA ALMOND (500GMS)"]],
  ["Fresh Fruit", ["Apple Fruit"]],
  ["Frozen Desserts / Cups", ["CAMEROON CHOCOLATE CUPS 100ML", "MAJESTIC ROASTED ALMOND CUPS 125ML"]],
  ["Health Drink Mixes", ["BOOST (500GMS)", "BOOST (MRP-5)", "Boost 1Kg", "Horlicks (MRP-5)", "Horlicks 470gm", "MTR BADAM DRINK MIX"]],
  ["Instant Meals", ["MAGGI 2- MINUTE NOODLES (75GM)", "MAGGI MASALA CUPPA NOODLES (70.5GM)", "MTR KHATTA MEETHA POHA(60GM)", "MTR MAGIC MASALA UPMA(60GM)", "MTR POHA (60G)", "MTR Poha (60gm)", "MTR Poha cup", "MTR POHA KHATTA MEETHA (60G)", "MTR VEGGIE UPMA (80GM)", "MTR VEGGIE UPMA(60GM)"]],
  ["Soups", ["KNORR CHICKEN SOUP", "KNORR CHICKEN SOUP (44G)", "KNORR HOT & SOUR VEGETABLE SOUP (41G)", "KNORR MIX VEGETABLE SOUP (40G)", "KNORR SWEET CORN SOUP (42G)", "KNORR THICK TOMATO SOUP (51G)"]],
  ["Spices", ["EVEREST CHILLI POWDER (100G)", "GHI Gourmet Cardamom 100gm"]],
  ["Spreads & Syrups", ["HERSHEY’S CHOCOLATE SYRUP (623G)", "KISSAN MIXED FRUIT JAM (700G)", "KISSAN MIXED FRUIT JAM(500GMS)", "KISSAN PEANUT BUTTER (350GMS)"]],
  ["Sugar, Jaggery & Sweeteners", ["DABUR HONEY(500GMS)", "Organic tattva Brown sugar", "ORGANIC TATTVA BROWN SUGAR 500G", "Organic Tattva Jaggery powder (500g)", "Parrys Brown sugar", "Parrys jaggery powder", "PARRYS SUGAR (500G)", "PARRYS WHITE LABEL SUGAR(1KG)", "PARRYS WHITE LABEL SUGAR(5KG)", "sugar sachets", "SUGARFREE GOLD PLUS (75GMS)"]],
  ["Tea", ["BROOKE BOND 3 ROSES TEA(500GMS)", "Kanan Devan tea powder 1kg", "RED LABEL NATURAL CARE(1KG)", "Tetley Ginger Zing 50 Bags", "TETLEY GREEN TEA (50 UNITS)", "TETLEY GREEN TEA CLASSIC (130GMS)", "TETLEY GREEN TEA LEMON & HONEY", "TETLEY LEMON TWIST (50 UNITS)", "TETLEY ORIGINAL TEA BAGS(170GMS)", "Twinnings Assam Tea 100 Bags", "Wagh Bakri Tea powder 1kg", "Wagh Bakri Tea Powder 500gm"]],
  ["Water & Beverages", ["KINLEY WATER BOTTLE (300ML)", "KINLEY WATER BOTTLE (500ML)", "Perrier Sparkling Water 330ml"]],
];

const KEEP_UPPER = new Set(["mtr", "mrp"]);
// "ALPENLIEBE GOLD(132GMS)" → "Alpenliebe Gold (132g)", "KELLOGG’S CORN FLAKES" → "Kellogg’s Corn Flakes".
export function shopName(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .replace(/(\S)\(/g, "$1 (")
    .replace(/(\d)\s*-\s+/g, "$1-")
    .toLowerCase()
    .replace(/[a-z]+/g, (word, at, all) => {
      if (KEEP_UPPER.has(word)) return word.toUpperCase();
      const before = all[at - 1];
      if (before === "'" || before === "’" || /\d/.test(before || "")) return word; // Bagrry's, 132g
      return word[0].toUpperCase() + word.slice(1);
    })
    .replace(/(\d+(?:\.\d+)?)\s*(gms|gm|grams|gram|g)\b/gi, "$1g")
    .replace(/(\d+(?:\.\d+)?)\s*(mls|ml)\b/gi, "$1ml")
    .replace(/(\d+(?:\.\d+)?)\s*(ltrs|ltr|litres|litre|l)\b/gi, "$1L")
    .replace(/(\d+(?:\.\d+)?)\s*(kgs|kg)\b/gi, "$1kg")
    .trim();
}

export async function seedShopPantry(db) {
  const { rows: done } = await db.query("SELECT 1 FROM app_settings WHERE key = 'shop_pantry_v1'");
  if (done.length) return;
  const { rows: products } = await db.query("SELECT id, key, aliases FROM supply_products");
  const byKey = new Map();
  for (const p of products) { byKey.set(p.key, p.id); for (const a of p.aliases || []) byKey.set(a, p.id); }
  let added = 0;
  let updated = 0;
  for (const [category, names] of PANTRY) {
    for (const raw of names) {
      const fruit = category === "Fresh Fruit";
      const name = fruit ? "Apple" : shopName(raw);
      const key = cleanName(name);
      const id = byKey.get(key);
      if (id) {
        await db.query("UPDATE supply_products SET category = $2, in_shop = TRUE WHERE id = $1", [id, category]);
        updated += 1;
        continue;
      }
      const { rows } = await db.query(
        `INSERT INTO supply_products (name, key, unit, category, segment, in_shop) VALUES ($1, $2, $3, $4, $5, TRUE)
         ON CONFLICT (key) DO UPDATE SET category = EXCLUDED.category, in_shop = TRUE RETURNING id`,
        [name, key, fruit ? "kg" : "pcs", category, fruit ? "fruits" : "packaged"]
      );
      byKey.set(key, rows[0].id);
      added += 1;
    }
  }
  await db.query("INSERT INTO app_settings (key, value) VALUES ('shop_pantry_v1', $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
  console.log(`🛒 Company shop: pantry list added (${added} new items, ${updated} already there)`);
}
