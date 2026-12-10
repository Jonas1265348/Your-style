import express from "express";
import crypto from "crypto";

const KEY = process.env.OPENAI_API_KEY;
const TEXT_MODEL = process.env.TEXT_MODEL || "gpt-4o-mini";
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
async function product(q) {
  if (!SERP) return null;
  const k = "p:" + q.toLowerCase();
  if (cache.has(k)) return cache.get(k);
  const u = new URL("https://serpapi.com/search.json");
  u.search = new URLSearchParams({ engine: "google_shopping", q, gl: "de", hl: "de", google_domain: "google.de", api_key: SERP });
  const r = await fetch(u);
  if (!r.ok) { console.error("SerpAPI-Fehler:", r.status); return null; }
  const j = await r.json();
  const list = (j.shopping_results || [])
    .filter((p) => p.extracted_price && /^https:/.test(p.product_link || p.link || ""))
    .slice(0, 6)
    .map((p) => ({ title: clip(p.title, 120), price: p.extracted_price, shop: clip(p.source, 40), link: p.product_link || p.link, image: /^https:/.test(p.thumbnail || "") ? p.thumbnail : "" }));
  if (cache.size > 600) cache.delete(cache.keys().next().value);
  cache.set(k, list);
  return list;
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

async function openai(path, body) {
  if (!KEY) throw Object.assign(new Error("Der Server ist noch nicht eingerichtet (OPENAI_API_KEY fehlt)."), { status: 503 });
  const r = await fetch("https://api.openai.com/v1/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("OpenAI-Fehler:", r.status, j.error?.message);
    throw Object.assign(new Error("Der KI-Dienst ist gerade nicht verfügbar. Bitte versuche es später erneut."), { status: 502 });
  }
  return j;
}

const SYSTEM = `Du bist eine erfahrene Stylistin. Antworte NUR mit JSON.
Erstelle genau 5 deutlich verschiedene Looks (unterschiedliche Silhouetten, Farbwelten, Stimmung).
Jeder Look enthält ALLE Kategorien: top (Oberteil), bottom (Hose), outer (Jacke/Mantel), shoes (Schuhe, immer!), accessory (1-2 Accessoires wie Cap, Tasche, Schmuck, Gürtel).
Wünsche der Person sind verbindlich und gelten für JEDEN Look (Farben, Marken, Schnitte, Jahreszeit, Budget, Eleganz). Ist ein Budget genannt, muss die Summe der Preise (EUR) pro Look darunter liegen.
Wenn Wünsche sich widersprechen oder etwas Wichtiges fehlt/unmöglich ist, gib stattdessen {"clarification":"kurze Rückfrage auf Deutsch","looks":[]} zurück.
Format: {"clarification":"","looks":[{"name":"","description":"1-2 Sätze","imagePrompt":"English, full-body photo prompt naming every garment incl. shoes and accessories with colors","items":[{"category":"top|bottom|outer|shoes|accessory","name":"","description":"kurz","price":0}]}]}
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

    const j = await openai("chat/completions", {
      model: TEXT_MODEL,
      response_format: { type: "json_object" },
      temperature: 0.9,
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: JSON.stringify(inp) }],
    });
    const data = JSON.parse(j.choices[0].message.content);
    if (data.clarification && !(data.looks || []).length) return res.json({ clarification: clip(data.clarification, 400), looks: [] });

    const cats = ["top", "bottom", "outer", "shoes", "accessory"];
    const looks = (data.looks || [])
      .filter((l) => cats.every((c) => (l.items || []).some((i) => i.category === c)))
      .map((l) => ({
        name: clip(l.name, 60),
        description: clip(l.description, 300),
        imagePrompt: clip(l.imagePrompt, 700),
        items: l.items.map((i) => ({ category: i.category, name: clip(i.name, 80), description: clip(i.description, 140), price: Number(i.price) || 0 })),
      }));
    if (looks.length < 4) throw Object.assign(new Error("Die KI-Antwort war unvollständig. Bitte versuche es erneut."), { status: 502 });
    let used = 0;
    const gender = inp.zielgruppe === "Alle / Unisex" ? "" : inp.zielgruppe;
    await Promise.all(looks.flatMap((l) => l.items.map(async (it) => {
      if (used >= MAX_SEARCHES) return;
      used++;
      const list = await product((it.name + " " + gender).trim()).catch(() => null);
      if (!list || !list.length) return;
      const cap = it.price ? it.price * 1.3 : Infinity;
      it.product = list.find((p) => p.price <= cap) || list[0];
    })));
    const out = { clarification: "", looks, shopsConnected: !!SERP };
    cache.set(key, out);
    res.json(out);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : "Unerwarteter Fehler. Bitte versuche es erneut." });
  }
});

const STYLE = " Photorealistic full-body fashion editorial photo, one model standing, entire outfit from head to shoes clearly visible, soft neutral light-grey studio background, natural daylight, 85mm lens, high-end magazine look, no text, no logos.";

app.post("/api/image", rate, async (req, res) => {
  try {
    const prompt = clip(req.body?.prompt, 800);
    if (prompt.length < 10) return res.status(400).json({ error: "Bildbeschreibung fehlt." });
    const key = sha(prompt);
    if (cache.has(key)) return res.json({ image: cache.get(key) });
    const j = await openai("images/generations", { model: IMAGE_MODEL, prompt: prompt + STYLE, size: "1024x1536", quality: IMAGE_QUALITY, n: 1 });
    const image = "data:image/png;base64," + j.data[0].b64_json;
    if (cache.size > 150) cache.delete(cache.keys().next().value);
    cache.set(key, image);
    res.json({ image });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : "Bild konnte nicht erstellt werden." });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("your-style läuft auf Port " + (process.env.PORT || 3000)));
