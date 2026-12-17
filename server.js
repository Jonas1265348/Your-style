import express from "express";
import crypto from "crypto";

const KEY = process.env.GEMINI_API_KEY;
const TEXT_MODEL = process.env.TEXT_MODEL || "gemini-flash-latest";
const IMAGE_MODEL = process.env.IMAGE_MODEL || "gpt-image-1";
const IMAGE_QUALITY = process.env.IMAGE_QUALITY || "low"; // low = günstig
const app = express();
app.use(express.json({ limit: "50kb" }));
app.get("/", (req, res) => res.sendFile("index.html", { root: process.cwd() }));

const cache = new Map(); // spart API-Kosten bei identischen Anfragen
const hits = new Map();
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const clip = (s, n) => String(s ?? "").slice(0, n);
const SERP = process.env.SERPAPI_KEY;
const MAX_SEARCHES = parseInt(process.env.MAX_SEARCHES_PER_REQUEST) || 25;
const BD = process.env.BRIGHTDATA_API_KEY;
const BD_ZONE = process.env.BRIGHTDATA_ZONE || "serp_api1";
const LIMIT = parseInt(process.env.SEARCH_LIMIT_PER_MONTH) || 4500; // Schutz vor dem Aufbrauchen der 5.000 Gratis-Credits
const usage = { month: "", n: 0 };
const num = (s) => {
  const t = String(s ?? "").replace(/[^\d.,]/g, "");
  if (!t) return 0;
  return parseFloat(t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t) || 0;
};
async function product(q) {
  if (!SERP && !BD) return null;
  const k = "p:" + q.toLowerCase();
  if (cache.has(k)) return cache.get(k);
  let rows;
  if (BD) {
    const m = new Date().toISOString().slice(0, 7);
    if (usage.month !== m) { usage.month = m; usage.n = 0; }
    if (usage.n >= LIMIT) { console.error("Monatliches Suchlimit erreicht."); return null; }
    usage.n++;
    const target = "https://www.google.com/search?" + new URLSearchParams({ q, tbm: "shop", gl: "de", hl: "de", brd_json: "1" });
    const r = await fetch("https://api.brightdata.com/request", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + BD },
      body: JSON.stringify({ zone: BD_ZONE, url: target, format: "raw" }),
    });
    if (!r.ok) { console.error("Bright-Data-Fehler:", r.status); return null; }
    const j = await r.json().catch(() => ({}));
    rows = (j.shopping || []).map((p) => ({ title: p.title, price: num(p.price), shop: p.shop, link: p.link, image: p.image }));
  } else {
    const u = new URL("https://serpapi.com/search.json");
    u.search = new URLSearchParams({ engine: "google_shopping", q, gl: "de", hl: "de", google_domain: "google.de", api_key: SERP });
    const r = await fetch(u);
    if (!r.ok) { console.error("SerpAPI-Fehler:", r.status); return null; }
    const j = await r.json();
    rows = (j.shopping_results || []).map((p) => ({ title: p.title, price: p.extracted_price, shop: p.source, link: p.product_link || p.link, image: p.thumbnail }));
  }
  const list = rows
    .map((p) => ({ ...p, link: String(p.link || "").startsWith("/") ? "https://www.google.com" + p.link : p.link }))
    .filter((p) => p.price && /^https:/.test(p.link || ""))
    .slice(0, 6)
    .map((p) => ({ title: clip(p.title, 120), price: p.price, shop: clip(p.shop, 40), link: p.link, image: /^https:/.test(p.image || "") ? p.image : "" }));
  if (cache.size > 600) cache.delete(cache.keys().next().value);
  cache.set(k, list);
  return list;
}
let RULES = {};
try { RULES = JSON.parse(process.env.AFFILIATE_RULES || "{}"); } catch { console.error("AFFILIATE_RULES ist kein gültiges JSON."); }
function affiliate(p) {
  if (!p) return p;
  const key = Object.keys(RULES).find((k) => p.shop.toLowerCase().includes(k.toLowerCase()));
  if (!key || !/^https:.*\{url\}/.test(RULES[key])) return { ...p, ad: false };
  return { ...p, link: RULES[key].replace("{url}", encodeURIComponent(p.link)), ad: true };
}
const arr = (a, n, m) => (Array.isArray(a) ? a : []).slice(0, n).map((x) => clip(x, m));

function rate(req, res, next) {
  const now = Date.now();
  const list = (hits.get(req.ip) || []).filter((t) => now - t < 60000);
  if (list.length >= 20) return res.status(429).json({ error: "Zu viele Anfragen. Bitte warte eine Minute." });
  list.push(now);
  hits.set(req.ip, list);
  next();
}

async function gemini(system, user) {
  if (!KEY) throw Object.assign(new Error("Der Server ist noch nicht eingerichtet (GEMINI_API_KEY fehlt)."), { status: 503 });
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + TEXT_MODEL + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.9 },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("Gemini-Fehler:", r.status, j.error?.message);
    const msg = r.status === 429 ? "Das kostenlose Limit der KI ist gerade erreicht. Bitte versuche es in einer Minute oder morgen erneut." : "Der KI-Dienst ist gerade nicht verfügbar. Bitte versuche es später erneut.";
    throw Object.assign(new Error(msg), { status: 502 });
  }
  return j.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "{}";
}

const SYSTEM = `Du bist eine erfahrene Stylistin. Antworte NUR mit JSON.
Erstelle genau 5 deutlich verschiedene Looks (unterschiedliche Silhouetten, Farbwelten, Stimmung).
Jeder Look enthält ALLE Kategorien: top (Oberteil), bottom (Hose), outer (Jacke/Mantel), shoes (Schuhe, immer!), accessory (1-2 Accessoires wie Cap, Tasche, Schmuck, Gürtel).
Wünsche der Person sind verbindlich und gelten für JEDEN Look (Farben, Marken, Schnitte, Jahreszeit, Budget, Eleganz). Ist ein Budget genannt, muss die Summe der Preise (EUR) pro Look darunter liegen. Das Budget ist ein Maximum, kein Ziel: wähle realistische Preise und nicht absichtlich teurere Teile.
Wenn Wünsche sich widersprechen oder etwas Wichtiges fehlt/unmöglich ist, gib stattdessen {"clarification":"kurze Rückfrage auf Deutsch","looks":[]} zurück.
Format: {"clarification":"","looks":[{"name":"","description":"1-2 Sätze","items":[{"category":"top|bottom|outer|shoes|accessory","name":"","description":"kurz","color":"#rrggbb","price":0}]}]}
Bei Kategorie Sport: sportartgerechte Kleidung (z. B. Trikot, Shorts, Trainingsjacke, Sportschuhe passend zur Sportart).`;

app.post("/api/outfits", rate, async (req, res) => {
  try {
    const b = req.body || {};
    const inp = {
      kategorie: b.category === "sport" ? "Sport" : "Mode",
      anlass_oder_sportart: clip(b.occasion, 60),
      stile: arr(b.styles, 6, 30),
      zielgruppe: clip(b.gender, 30),
      farben: arr(b.colors, 12, 30),
      wuensche: clip(b.wishes, 600),
      budget_eur: Math.max(0, parseInt(b.budget) || 0) || "kein Limit",
    };
    const key = sha(JSON.stringify(inp));
    if (!b.fresh && cache.has(key)) return res.json(cache.get(key));

    const data = JSON.parse(await gemini(SYSTEM, JSON.stringify(inp)));
    if (data.clarification && !(data.looks || []).length) return res.json({ clarification: clip(data.clarification, 400), looks: [] });

    const cats = ["top", "bottom", "outer", "shoes", "accessory"];
    const looks = (data.looks || [])
      .filter((l) => cats.every((c) => (l.items || []).some((i) => i.category === c)))
      .map((l) => ({
        name: clip(l.name, 60),
        description: clip(l.description, 300),
        imagePrompt: clip(l.imagePrompt, 700),
        items: l.items.map((i) => ({ category: i.category, name: clip(i.name, 80), description: clip(i.description, 140), color: clip(i.color, 7), price: Number(i.price) || 0 })),
      }));
    const lim = typeof inp.budget_eur === "number" ? inp.budget_eur : 0;
    if (lim) looks.forEach((l) => {
      const sum = l.items.reduce((n, i) => n + i.price, 0);
      if (sum > lim) { const f = (lim * 0.95) / sum; l.items.forEach((i) => (i.price = Math.round(i.price * f))); }
    });
    if (looks.length < 4) throw Object.assign(new Error("Die KI-Antwort war unvollständig. Bitte versuche es erneut."), { status: 502 });
    const out = { clarification: "", looks, shopsConnected: !!(SERP || BD) };
    cache.set(key, out);
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : "Unerwarteter Fehler. Bitte versuche es erneut." });
  }
});

app.post("/api/products", rate, async (req, res) => {
  try {
    if (!SERP && !BD) return res.status(503).json({ error: "Die Produktsuche ist nicht eingerichtet (BRIGHTDATA_API_KEY oder SERPAPI_KEY fehlt)." });
    const g = clip(req.body?.gender, 30);
    const gender = g === "Alle / Unisex" ? "" : g;
    const items = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 5);
    const products = await Promise.all(items.map(async (it) => {
      const list = await product((clip(it.name, 80) + " " + gender).trim()).catch(() => null);
      if (!list || !list.length) return null;
      const target = Number(it.price) || 0;
      const ok = list.filter((p) => !target || p.price <= target * 1.15);
      return ok.length ? ok.slice().sort((a, b) => b.price - a.price)[0] : list.slice().sort((a, b) => a.price - b.price)[0];
    }));
    res.json({ products: products.map(affiliate) });
  } catch (e) {
    res.status(500).json({ error: "Die Produktsuche ist fehlgeschlagen." });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("your-style läuft auf Port " + (process.env.PORT || 3000)));
