/* =========================================================
    COMPANY SHOP · PANTRY, FRUIT AND OFFICE SUPPLIES
    The lists Snackit sells to companies (Dec 2026), each added once to the items and shown in
    the company shop (/?shop and the order link) under its sub-category, in two sections:
    Pantry and Office Supplies (supply_products.shop_section). Items already known (same name)
    just get the category and are put in the shop. Names, photos and categories are changed in
    Direct Supply → Setup → Items.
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

// Fresh fruit (sold per kg), in the Pantry & Food section under "Fresh Fruit".
export const FRUITS = [["Fresh Fruit", ["Apple", "Banana", "Elaichi Banana", "Pears", "Guava", "Muskmelon", "Watermelon", "Pineapple", "Pomegranate",
  "Green Apple", "Mini/Baby Orange", "Citrus Orange", "Grapes (Season)", "Dragon Fruit", "Butter Fruit"]]];

export const OFFICE = [
  ["Adhesives & Packaging", ["Brown Tape", "BUBBLE WRAP ROLL (10M)", "CAMLIN GUM (100ML)", "Cello Tape", "COURIER BAGS (PACK OF 50)", "DOUBLE-SIDED TAPE", "Fevi kwik", "FEVICOL MR (200G)", "Gift Wrapping", "Glue Stick", "MASKING TAPE 1 INCH", "PACKING TWINE / SUTLI", "Sling wrap", "TAPE DISPENSER"]],
  ["Batteries & Utility", ["9V BATTERY", "Dura Cell D 12V Battey", "DURACELL AAA BATTERY (PACK OF 4)", "Duro Cell AA Battery", "FIRE EXTINGUISHER ABC 2KG", "RECHARGEABLE TORCH"]],
  ["Boards & Presentation", ["CAMLIN WHITEBOARD MARKER BLACK (PACK OF 10)", "CORK NOTICE BOARD 2x3 FT", "LUXOR WHITEBOARD MARKER BLUE", "MAGNETIC BOARD BUTTONS (PACK OF 10)", "WALL CLOCK", "WHITEBOARD 2x3 FT", "WHITEBOARD CLEANER SPRAY", "WHITEBOARD DUSTER", "WIRELESS PRESENTER WITH LASER POINTER"]],
  ["Computer & Electronics", ["1080P WEBCAM", "5-SOCKET EXTENSION BOARD WITH SWITCH", "CABLE ORGANISER CLIPS", "CABLE TIES (PACK OF 100)", "CASIO DJ-240D CALCULATOR", "CASIO MJ-120D CALCULATOR", "CAT6 LAN CABLE (5M)", "COMPRESSED AIR DUSTER", "HDMI CABLE (1.5M)", "Kangaro DP 280", "LAPTOP STAND", "MOUSE PAD", "PRINTER INK BOTTLE BLACK (CANON GI-790 TYPE)", "SCREEN CLEANING KIT", "SURGE PROTECTOR", "USB FLASH DRIVE 64GB", "USB HEADSET WITH MIC", "USB KEYBOARD", "WIRED OPTICAL MOUSE", "WIRELESS KEYBOARD & MOUSE COMBO"]],
  ["Desk Accessories & Stamps", ["DESK ORGANIZER (MULTI-COMPARTMENT)", "ID CARD HOLDER WITH LANYARD (PACK OF 10)", "LETTER TRAY 3-TIER", "MAGAZINE HOLDER", "PEN STAND", "SELF-INKING DATE STAMP", "Snackit Card", "STAMP INK BOTTLE", "STAMP PAD", "VISITING CARD HOLDER"]],
  ["Filing & Folders", ["A4 Size White Covers", "BOX FILE A4", "CLEAR L-FOLDERS (PACK OF 25)", "CLIPBOARD A4", "DOCUMENT HOLDERS WITH BUTTON (PACK OF 10)", "EXPANDING FILE 13 POCKET", "LEVER ARCH FILE 2 INCH", "RING BINDER 2D A4"]],
  ["Laminating & Shredding", ["A4 LAMINATOR", "LAMINATING POUCHES A4 (PACK OF 100)", "PAPER SHREDDER"]],
  ["Paper & Notebooks", ["A3 COPIER PAPER 75GSM (500 SHEETS)", "A4 SELF-ADHESIVE LABEL SHEETS (PACK OF 25)", "BROWN ENVELOPES A4 (PACK OF 50)", "COLOUR COPIER PAPER A4 100GSM (100 SHEETS)", "DESK CALENDAR 2027", "FLIP CHART PAD", "JK COPIER A4 PAPER 75GSM (500 SHEETS)", "LONG NOTEBOOK (172 PAGES)", "PAGE FLAGS / INDEX TABS (5 COLOURS)", "Registor book 200 Pages", "SPIRAL NOTEBOOK A5", "STENO PAD", "STICKY NOTES 3x3 INCH (100 SHEETS)", "THERMAL PAPER ROLL 57MM (PACK OF 10)", "VISITOR REGISTER (200 PAGES)", "WHITE ENVELOPES DL (PACK OF 50)", "WRITING PAD A4 RULED (100 SHEETS)"]],
  ["Stapling, Cutting & Fastening", ["2-HOLE PAPER PUNCH", "BINDER CLIPS ASSORTED (PACK OF 12)", "CUTTER BLADES (PACK OF 10)", "CUTTING MAT A3", "HEAVY DUTY STAPLER", "Jim clip", "KANGARO STAPLER HD-10", "PAPER CUTTER KNIFE", "PAPER TRIMMER 12 INCH", "PUSH PINS (BOX)", "Rubber Band", "Scissors", "STAPLE REMOVER", "STAPLER PINS NO. 10 (BOX)"]],
  ["Writing & Correction", ["APSARA PLATINUM PENCILS (PACK OF 10)", "APSARA SHARPENERS (PACK OF 20)", "CAMLIN CORRECTION FLUID (20ML)", "CD Marker pen", "CELLO BUTTERFLOW BALL PEN BLUE (PACK OF 10)", "Doms Pens", "FABER-CASTELL GRIP 2001 PENCIL (PACK OF 10)", "Highlighter", "KORES CORRECTION TAPE", "NATRAJ ERASERS (PACK OF 20)", "PENTEL ENERGEL GEL PEN 0.7MM", "Permanent Marker", "PILOT V5 HI-TECPOINT PEN", "REYNOLDS 045 FINE CARBURE PEN BLUE (PACK OF 10)", "STEEL RULER 30CM", "UNIBALL EYE MICRO PEN"]],
];

// Units written one way after a number: 132GMS → 132g, 1LTR → 1L, 64GB → 64GB, 30CM → 30cm.
const UNIT = { g: "g", gm: "g", gms: "g", gram: "g", grams: "g", kg: "kg", kgs: "kg", ml: "ml", mls: "ml", l: "L", ltr: "L", ltrs: "L",
  mm: "mm", cm: "cm", m: "m", gb: "GB", gsm: "gsm", v: "V", p: "p", d: "D" };
const UPPER = new Set(["mtr", "mrp", "usb", "hdmi", "lan", "id", "abc", "cd", "dl", "aa", "aaa", "mr", "jk", "hd", "dp", "dj", "mj", "gi", "a3", "a4", "a5", "2d", "cat6", "v5", "x"]);
// "ALPENLIEBE GOLD(132GMS)" → "Alpenliebe Gold (132g)", "CASIO DJ-240D CALCULATOR" → "Casio DJ-240D Calculator".
export function shopName(raw) {
  const tidy = String(raw || "").replace(/\s+/g, " ").replace(/(\S)\(/g, "$1 (").replace(/(\d)\s*-\s+/g, "$1-").trim();
  return tidy.replace(/[A-Za-z0-9.]+/g, (token, at, all) => {
    const word = token.toLowerCase();
    const before = all[at - 1];
    if (before === "'" || before === "’") return word; // Bagrry's
    const size = word.match(/^(\d+(?:\.\d+)?)([a-z]+)$/);
    if (size && UNIT[size[2]]) return size[1] + UNIT[size[2]];
    if (/^\d+x\d+$/.test(word) || word === "ft") return word; // 2x3 ft
    if (UPPER.has(word) || (/\d/.test(word) && /[a-z]/.test(word))) return word.toUpperCase(); // model codes: 240D, GI-790
    if (/^\d/.test(word) || word === "of" && at > 0) return word;
    return word[0].toUpperCase() + word.slice(1);
  });
}

async function seedList(db, flag, list, section, label) {
  const { rows: done } = await db.query("SELECT 1 FROM app_settings WHERE key = $1", [flag]);
  if (done.length) return;
  const { rows: products } = await db.query("SELECT id, key, aliases FROM supply_products");
  const byKey = new Map();
  for (const p of products) { byKey.set(p.key, p.id); for (const a of p.aliases || []) byKey.set(a, p.id); }
  let added = 0;
  let updated = 0;
  for (const [category, names] of list) {
    for (const raw of names) {
      const fruit = category === "Fresh Fruit";
      const name = raw === "Apple Fruit" ? "Apple" : shopName(raw);
      const key = cleanName(name);
      const id = byKey.get(key);
      if (id) {
        await db.query("UPDATE supply_products SET category = $2, in_shop = TRUE, shop_section = $3 WHERE id = $1", [id, category, section]);
        updated += 1;
        continue;
      }
      const { rows } = await db.query(
        `INSERT INTO supply_products (name, key, unit, category, segment, in_shop, shop_section) VALUES ($1, $2, $3, $4, $5, TRUE, $6)
         ON CONFLICT (key) DO UPDATE SET category = EXCLUDED.category, in_shop = TRUE, shop_section = EXCLUDED.shop_section RETURNING id`,
        [name, key, fruit ? "kg" : "pcs", category, fruit ? "fruits" : "packaged", section]
      );
      byKey.set(key, rows[0].id);
      added += 1;
    }
  }
  await db.query("INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [flag, new Date().toISOString()]);
  console.log(`🛒 Company shop: ${label} list added (${added} new items, ${updated} already there)`);
}

export async function seedShopLists(db) {
  await seedList(db, "shop_pantry_v1", PANTRY, "pantry", "pantry");
  await seedList(db, "shop_office_v1", OFFICE, "office", "office supplies");
  await seedList(db, "shop_fruits_v1", FRUITS, "pantry", "fruit");
}
