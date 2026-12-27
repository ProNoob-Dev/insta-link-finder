// Seekho With Jai — Instagram DM product-link finder (Cloudflare Worker).
// Original implementation. Free-plan friendly: no ffmpeg/filesystem; product
// identification uses the reel cover/thumbnail (when the resolver returns
// one) + caption. Network waits don't count against the 10ms CPU budget,
// so keep all CPU work in this file tiny.
import retailersData from "./retailers.js";

export const RETAILERS = retailersData;

const IG_URL_RE =
  /https?:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/gi;
const SKIP_ATTACHMENT_TYPES = new Set(["image", "video", "audio", "file", "sticker"]);

export function cfg(env = {}) {
  return {
    appName: env.APP_NAME || "Seekho With Jai",
    igHandle: (env.IG_HANDLE || "seekho_with_jai").replace(/^@/, ""),
    publicBaseUrl: (env.PUBLIC_BASE_URL || "").replace(/\/$/, ""),
    contactEmail: env.CONTACT_EMAIL || "",
    cacheTtlSeconds: Number(env.CACHE_TTL_HOURS || 72) * 3600,
    rateLimitPerHour: Number(env.RATE_LIMIT_PER_HOUR || 10),
    savereelUrl: (env.SAVEREEL_URL || "https://savereel.genuinetv.workers.dev").replace(/\/$/, ""),
    visionApiKey: env.VISION_API_KEY || "",
    geminiApiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "",
    geminiModel: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    ai: env.AI || null,
    visionBaseUrl: (env.VISION_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, ""),
    visionModel: env.VISION_MODEL || "gpt-4o-mini",
    serperApiKey: env.SERPER_API_KEY || "",
    braveApiKey: env.BRAVE_SEARCH_API_KEY || "",
    retailers: (env.RETAILERS || "").split(",").map((s) => s.trim()).filter(Boolean),
    maxLinksPerProduct: Number(env.MAX_LINKS_PER_PRODUCT || 8),
    dmMaxLinks: Number(env.DM_MAX_LINKS || 4),
    igAccessToken: env.IG_ACCESS_TOKEN || "",
    igUserId: env.IG_USER_ID || "me",
    graphHost: env.GRAPH_HOST || "graph.instagram.com",
    graphApiVersion: env.GRAPH_API_VERSION || "v21.0",
    igAppSecret: env.IG_APP_SECRET || "",
    webhookVerifyToken: env.WEBHOOK_VERIFY_TOKEN || "",
    allowUnsignedWebhook: env.ALLOW_UNSIGNED_WEBHOOK === "1",
    env,
  };
}

// ------------------------------------------------------------------ KV store
// RESULTS KV binding in production; in-memory fallback keeps local dev and
// tests working without a namespace (state resets on redeploy/isolate churn).
const memoryStore = new Map();
function store(env) {
  if (env.RESULTS) return env.RESULTS;
  return {
    async get(key) {
      const hit = memoryStore.get(key);
      if (!hit || (hit.expires && hit.expires < Date.now())) return null;
      return hit.value;
    },
    async put(key, value, opts = {}) {
      memoryStore.set(key, {
        value,
        expires: opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : 0,
      });
    },
  };
}

// ------------------------------------------------------- URL / payload parsing
export function cleanIgUrl(url) {
  const m = new RegExp(IG_URL_RE.source, "i").exec(url || "");
  if (!m) return url;
  const kind = ["reel", "reels"].includes(m[1].toLowerCase()) ? "reel" : m[1].toLowerCase();
  return `https://www.instagram.com/${kind}/${m[2]}/`;
}

export function extractInstagramUrls(text) {
  if (!text) return [];
  return [...String(text).matchAll(IG_URL_RE)].map((m) => cleanIgUrl(m[0]));
}

export function shortcodeFromUrl(url) {
  const m = new RegExp(IG_URL_RE.source, "i").exec(url || "");
  return m ? m[2] : null;
}

export function parseWebhook(payload) {
  const events = [];
  for (const entry of payload?.entry || []) {
    for (const key of ["messaging", "standby"]) {
      for (const item of entry[key] || []) {
        const message = item.message || {};
        if (message.is_echo) continue;
        const text = message.text || "";
        let urls = extractInstagramUrls(text);
        for (const att of message.attachments || []) {
          if (SKIP_ATTACHMENT_TYPES.has(att.type)) continue;
          // Shared reels arrive with varying type names (share/ig_reel/...)
          // and the permalink may sit in any payload field; scan them all.
          urls.push(...extractInstagramUrls(JSON.stringify(att)));
        }
        events.push({
          senderId: String(item.sender?.id || ""),
          messageId: message.mid || "",
          text,
          urls: [...new Set(urls)],
        });
      }
    }
  }
  return events;
}

export async function verifySignature(bodyText, header, secret) {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(bodyText));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const given = header.slice("sha256=".length);
  if (given.length !== hex.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// ------------------------------------------------------------- reel resolver
export class ResolveError extends Error {}

export async function resolveReel(url, c) {
  const clean = cleanIgUrl(url); // tracking params make SaveReel return thumbnail-only
  let body;
  try {
    const resp = await fetch(`${c.savereelUrl}/api/search`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ q: clean }),
      signal: AbortSignal.timeout(12000),
    });
    body = await resp.json();
    if (!body?.ok) throw new ResolveError(body?.message || `resolver answered ${resp.status}`);
  } catch (err) {
    if (err instanceof ResolveError) throw err;
    throw new ResolveError(`resolver unreachable: ${err.message}`);
  }
  const result = body.result || {};
  const media = (result.items || [])
    .filter((i) => i.href && ["video", "image"].includes(i.kind))
    .map((i) => ({ url: new URL(i.href, `${c.savereelUrl}/`).href, kind: i.kind, raw: i }));
  if (!media.length) throw new ResolveError("no media found (post may be private or deleted)");
  // Cover/thumbnail: explicit fields if present, else an image item.
  const cover =
    result.thumbnail || result.cover || result.image_url || result.thumbnail_url ||
    media.find((m) => m.raw.thumbnail || m.raw.poster)?.raw.thumbnail ||
    media.find((m) => m.raw.poster)?.raw.poster ||
    media.find((m) => m.kind === "image")?.url || "";
  return {
    caption: result.caption || "",
    author: result.author?.username || "",
    media: media.map(({ url: u, kind }) => ({ url: u, kind })),
    coverUrl: cover ? new URL(cover, `${c.savereelUrl}/`).href : "",
    imageUrls: media.filter((m) => m.kind === "image").map((m) => m.url),
  };
}

// ------------------------------------------------------ product identification
const VISION_PROMPT =
  "You identify purchasable products shown in a social-media reel cover image " +
  "and caption. Reply with JSON only, no markdown, no explanation: " +
  '{"products":[{"name":"...","brand":"...","search_query":"...",' +
  '"confidence":0.0,"exact_clues":["..."]}]}. ' +
  "Rules: max 4 products. The image is the main evidence; the caption hook " +
  "line (e.g. 'every girl needs this') is NOT a product name. " +
  "Only put a brand or model if that exact text/logo is readable in the image " +
  "or stated in the caption, and quote that visible text in exact_clues. " +
  "Never guess a famous brand from shape alone (a click-wheel music player " +
  "is not automatically an Apple iPod). If brand text is not readable, " +
  'brand must be "" and name must be colour + product type + distinctive ' +
  "features, e.g. 'yellow MP3 player with click wheel'. " +
  "confidence: 0.8+ only with readable brand/model text, 0.5-0.7 for a clear " +
  "generic product type, below 0.35 if unsure what the product is. " +
  "search_query is what a shopper would type on Amazon India. " +
  'If no purchasable product is visible, return {"products":[]}.';

// Filler/CTA words that pollute a shopper query. Caption fallback must turn
// "Meet Eiliko, your adorable little AI powered companion that..." into the
// query "Eiliko AI companion robot", not the first 8 caption words.
const CAPTION_STOP = new Set((
  "meet introducing intro your yours you adorable cute little tiny small amazing awesome best " +
  "new viral trending must have has this that with from for the and are was will can our " +
  "powered brings bring comes come gets get got make makes made like just now today check " +
  "link bio comment comments dm order shop buy price follow share save watch reel reels " +
  "video product products gadget gadgets thing things stuff one two all any more most " +
  "yeh ye hai hain karo kar dekho wala wali wale mein me pe par aur bhi toh to ka ki ke " +
  "ghar home desk work daily use using used really very super perfect ideal great good " +
  "girls girl boys boy guys gonna love loves loved wait omg wow finally everyone everybody " +
  "every needs need wanted wants should hide hidden secret secrets pov watch till end " +
  "send dms dm link links bio viral budget best ever"
).split(" "));

// Concrete product types. Caption-only identification is allowed ONLY with
// brand/model evidence or one of these types; a hook line alone ("Every
// girl needs this", "Send me the reel in my DMs") is never a product.
const PRODUCT_TYPES = [
  "mp3 player", "music player", "neck massager", "massager", "fridge organiser",
  "fridge organizer", "organiser", "organizer", "earbuds", "headphones",
  "speaker", "smartwatch", "watch", "lamp", "light", "bottle", "bag",
  "backpack", "shoes", "sneakers", "sandals", "heels", "dress", "shirt",
  "jacket", "chair", "table", "shelf", "rack", "holder", "stand", "charger",
  "cable", "keyboard", "mouse", "camera", "projector", "fan", "heater",
  "kettle", "mixer", "blender", "toaster", "vacuum", "mop", "brush",
  "trimmer", "dryer", "straightener", "perfume", "lipstick", "serum",
  "cream", "toy", "plush", "robot", "companion", "keychain", "wallet",
  "sunglasses", "umbrella", "mat", "pillow", "blanket", "curtain",
  "recorder", "microphone", "tripod", "gimbal", "drone", "console",
  "controller", "phone case", "cover", "saree", "kurti", "hoodie",
  "lighter", "fidget", "slider", "massage gun",
];
export function productTypeIn(text) {
  const t = ` ${(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  for (const type of PRODUCT_TYPES) {
    if (t.includes(` ${type} `) || t.includes(` ${type}s `)) return type;
  }
  return "";
}

export function identifyFromCaption(caption) {
  const raw = (caption || "").replace(/https?:\/\/\S+|#[\w]+|@[\w.]+/g, " ");
  // Drop CTA sentences ("link in bio", "comment LINK", "order now"...).
  const sentences = raw.split(/[.!?\n|•]+/)
    .filter((s) => !/\b(link in bio|comment|dm me|order now|shop now|follow for|save this)\b/i.test(s));
  const text = (sentences[0] || raw).replace(/[^A-Za-z0-9 ]+/g, " ");
  const tokens = text.split(/\s+/).filter(Boolean);
  // Brand: "Meet X" / "Introducing X", else a Capitalised token mid-sentence
  // or a CamelCase/model token. Sentence-initial capitals don't count.
  let brand = "";
  const meet = /\b(?:meet|introducing)\s+([A-Z][A-Za-z0-9]{2,})/.exec(text);
  if (meet) brand = meet[1];
  if (!brand) {
    brand = tokens.slice(1).find((w) =>
      (/^[A-Z][a-z]{2,}$/.test(w) || /^[A-Z][a-z]+[A-Z]/.test(w) || /^[A-Za-z]+\d+[A-Za-z0-9]*$/.test(w)) &&
      !CAPTION_STOP.has(w.toLowerCase())) || "";
  }
  const words = [];
  for (const w of tokens) {
    const lw = w.toLowerCase();
    if (lw === brand.toLowerCase() || CAPTION_STOP.has(lw)) continue;
    if (lw.length < 3 && lw !== "ai" && !/\d/.test(lw)) continue;
    if (!words.some((x) => x.toLowerCase() === lw)) words.push(w);
    if (words.length >= (brand ? 2 : 5)) break;
  }
  const categoryText = (caption || "").slice(0, 300) + " " +
    ((caption || "").match(/#[\w]+/g) || []).join(" ");
  const category = productTypeIn(categoryText);
  if (!brand && !category) return []; // hook line only: not a product
  if (brand && !words.length && !category) words.push("product");
  // Company: "by @energizelab_official" or a store domain in the caption
  // (store.energizelab.com -> Energize Lab). Series: a Capitalised phrase
  // before Mystery Box/Series/Collection ("Fantasy Forest Mystery Box").
  let company = "";
  const handle = /\bby\s+@([a-z0-9]+?)(?:_official|official)?\b/i.exec(caption || "");
  const storeHost = /(?:store|shop)\.([a-z0-9-]+)\./i.exec(caption || "");
  const companySlug = (handle?.[1] || storeHost?.[1] || "").toLowerCase();
  if (companySlug && companySlug !== brand.toLowerCase()) {
    company = companySlug
      .replace(/(lab|labs|tech|official)$/, " $1")
      .replace(/\b\w/g, (ch) => ch.toUpperCase()).trim();
  }
  const seriesMatch = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s+(?:Mystery Box|Series|Collection)\b/
    .exec(caption || "");
  const series = seriesMatch && !/^(The|This|New)$/.test(seriesMatch[1]) ? seriesMatch[1] : "";
  const exactParts = [company, brand, series].filter(Boolean);
  let query, name;
  if (series || company) {
    query = exactParts.join(" ");
    name = query;
  } else if (brand) {
    query = [brand, ...(words.length >= 2 ? words : category ? [category] : words)].join(" ");
    name = query;
  } else {
    // Category-only caption evidence ("budget ipod... best mp3 players"):
    // generic type, never the hook sentence.
    const pretty = category.replace(/\b\w/g, (ch) => ch.toUpperCase())
      .replace(/Mp3/, "MP3");
    name = pretty;
    query = category;
  }
  return [{
    name, brand, company, series, search_query: cleanSearchQuery(query),
    confidence: brand ? 0.8 : 0.45,
    exact_clues: brand
      ? [`caption names ${brand}`, ...(series ? [`series ${series}`] : [])]
      : [`caption mentions ${category}`],
    source: "caption",
  }];
}

async function identifyWithVision(coverUrl, caption, c) {
  const content = [{ type: "text", text: `Caption: ${(caption || "(none)").slice(0, 1000)}\nIdentify the products.` }];
  if (coverUrl) content.push({ type: "image_url", image_url: { url: coverUrl } });
  const resp = await fetch(`${c.visionBaseUrl}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${c.visionApiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: c.visionModel,
      messages: [
        { role: "system", content: VISION_PROMPT },
        { role: "user", content },
      ],
      temperature: 0.1,
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) throw new Error(`vision answered ${resp.status}`);
  const data = await resp.json();
  const text = data.choices[0].message.content.replace(/^```(?:json)?|```$/gm, "").trim();
  const parsed = JSON.parse(text);
  return (parsed.products || []).slice(0, 4).filter((p) => p.name).map((p) => ({
    name: String(p.name).slice(0, 120),
    brand: String(p.brand || "").slice(0, 60),
    search_query: String(p.search_query || p.name).slice(0, 120),
    confidence: Math.max(0, Math.min(1, Number(p.confidence ?? 0.3))),
    exact_clues: (p.exact_clues || []).slice(0, 5).map((x) => String(x).slice(0, 120)),
    source: "vision",
  }));
}

async function fetchMediaBytes(url, maxBytes, diag = []) {
  try {
    const resp = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) { diag.push(`media fetch ${resp.status}`); return null; }
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.length > 1000 && buf.length <= maxBytes)
      return { buf, mime: (resp.headers.get("content-type") || "video/mp4").split(";")[0] };
    diag.push(`media bad size ${buf.length}`);
  } catch (err) { diag.push(`media fetch error ${err.message}`); }
  return null;
}

function toBase64(buf) {
  let bin = "";
  for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192));
  return btoa(bin);
}

export async function identifyWithGemini(resolved, c) {
  const diag = resolved._diag || (resolved._diag = []);
  const prompt = VISION_PROMPT +
    " You may receive the reel video itself: use all frames, especially close-ups" +
    " and any on-screen text, not only the first frame." +
    " Extra: if the distinctive design strongly matches a known product, you may" +
    " name its exact brand and model even when brand text is not readable; then" +
    " put 'recognised design: <brand model>' in exact_clues and keep confidence" +
    " at most 0.75. If the match is only generic, keep brand empty." +
    " Also add \"overview\":\"2 short sentences what it is and who it suits\"," +
    " \"features\":[\"up to 4 visible features\"], \"buying_note\":\"one honest" +
    " check-before-buying line\", and" +
    " \"candidates\":[{\"name\":\"\",\"brand\":\"\",\"probability\":0.0}]" +
    " with top 3 exact known products this could be, including budget clones" +
    " and lesser-known brands, not only the famous original. In viral reels a" +
    " modern budget clone in a colour variant is more likely than a discontinued" +
    " original; weight candidates accordingly." +
    `\nCaption: ${(resolved.caption || "(none)").slice(0, 1000)}\nIdentify the products. JSON only.`;
  const callGemini = async (parts) => {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${c.geminiModel}:generateContent`,
      {
        method: "POST",
        headers: { "x-goog-api-key": c.geminiApiKey, "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }, ...parts] }],
          generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
        }),
        signal: AbortSignal.timeout(20000),
      });
    if (!resp.ok) throw new Error(`gemini answered ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    const data = await resp.json();
    const text = (data.candidates?.[0]?.content?.parts || [])
      .map((x) => x.text || "").join("")
      .replace(/^```(?:json)?|```$/gm, "").trim();
    if (!text.includes("{")) { diag.push("gemini non-json"); return []; }
    const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    return validateVisionProducts(
      (parsed.products || []).slice(0, 4).filter((x) => x.name).map((x) => ({
        name: String(x.name).slice(0, 120),
        brand: String(x.brand || "").slice(0, 60),
        search_query: cleanSearchQuery(x.search_query || x.name),
        confidence: Math.max(0, Math.min(1, Number(x.confidence ?? 0.4))),
        exact_clues: (x.exact_clues || []).slice(0, 5).map((y) => String(y).slice(0, 120)),
        overview: String(x.overview || "").slice(0, 400),
        features: (x.features || []).slice(0, 4).map((y) => String(y).slice(0, 120)),
        buying_note: String(x.buying_note || "").slice(0, 240),
        candidates: (x.candidates || []).slice(0, 3).map((y) => ({
          name: String(y.name || "").slice(0, 120),
          brand: String(y.brand || "").slice(0, 60),
          probability: Math.max(0, Math.min(1, Number(y.probability ?? 0))),
        })).filter((y) => y.name && y.brand),
        source: "gemini-vision",
      })), resolved.caption);
  };
  // Video (frames) and cover in parallel: sequential video-then-cover
  // blew the 30s waitUntil budget and the DM never went out (DfH2g3ypgB6).
  const videoUrl = (resolved.media || []).find((m) => m.kind === "video")?.url;
  const imageUrl = [...new Set([resolved.coverUrl, ...(resolved.imageUrls || [])].filter(Boolean))][0];
  const tasks = [];
  if (videoUrl) tasks.push((async () => {
    const fetched = await fetchMediaBytes(videoUrl, 12_000_000, diag);
    if (!fetched) return [];
    const products = await callGemini([
      { inlineData: { mimeType: fetched.mime.startsWith("video/") ? fetched.mime : "video/mp4",
                      data: toBase64(fetched.buf) } },
    ]);
    if (products.length) diag.push("gemini used reel video frames");
    return products;
  })());
  if (imageUrl) tasks.push((async () => {
    const fetched = await fetchImageBytes(imageUrl, diag);
    if (!fetched) return [];
    return callGemini([
      { inlineData: { mimeType: fetched.mime.split(";")[0], data: toBase64(fetched.buf) } },
    ]);
  })());
  const settled = await Promise.allSettled(tasks);
  for (const r of settled) if (r.status === "fulfilled" && r.value.length) return r.value;
  const failed = settled.find((r) => r.status === "rejected");
  if (failed && settled.every((r) => r.status === "rejected")) throw failed.reason;
  diag.push("gemini uncertain/rejected");
  return [];
}

// Gate every vision result: a hook phrase or a guessed famous brand must
// never become the product. Brand survives only if caption states it or
// exact_clues quote it as visible text.
export function validateVisionProducts(products, caption) {
  const out = [];
  for (const prod of products || []) {
    const name = String(prod.name || "").trim();
    const tokens = name.toLowerCase().match(/[a-z0-9]+/g) || [];
    const meaningful = tokens.filter((w) => !CAPTION_STOP.has(w));
    if (!meaningful.length) continue;
    if (!prod.brand && !productTypeIn(name) && !productTypeIn(prod.search_query)) continue;
    if ((prod.confidence ?? 0) < 0.35) continue;
    const brand = String(prod.brand || "").trim();
    const captionHasBrand = brand &&
      new RegExp(`\\b${brand.replace(/[^A-Za-z0-9]/g, "")}\\b`, "i").test(caption || "");
    const cluesQuoteBrand = brand && (prod.exact_clues || [])
      .some((clue) => /visible|logo|text|reads|printed|recognised design|recognized design/i.test(clue) &&
        clue.toLowerCase().includes(brand.toLowerCase()));
    if (brand && !captionHasBrand && !cluesQuoteBrand) {
      // Shape-guessed brand (e.g. Apple for a click-wheel player): strip it,
      // keep the generic type, downgrade so links label similar.
      prod.brand = "";
      prod.confidence = Math.min(prod.confidence ?? 0.5, 0.55);
      prod.exact_clues = [];
      const strip = (txt) => cleanSearchQuery(String(txt || "")
        .replace(new RegExp(`\\b${brand}\\b`, "ig"), " "));
      prod.search_query = strip(prod.search_query) || strip(name);
      if (!productTypeIn(prod.search_query)) {
        const cat = productTypeIn(caption) || productTypeIn(name);
        if (cat) prod.search_query = cleanSearchQuery(`${prod.search_query} ${cat}`);
      }
      prod.name = prod.search_query
        ? prod.search_query.replace(/\b\w/g, (ch) => ch.toUpperCase()).replace(/Mp3/, "MP3")
        : name;
    }
    prod.search_query = cleanSearchQuery(prod.search_query || prod.name);
    if (!prod.search_query) continue;
    out.push(prod);
  }
  return out;
}

async function fetchImageBytes(url, diag = []) {
  const attempts = [url,
    `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=720&output=jpg`];
  for (const attempt of attempts) {
    try {
      const img = await fetch(attempt, {
        headers: { "user-agent": "Mozilla/5.0", accept: "image/jpeg,image/png,image/webp,*/*" },
        signal: AbortSignal.timeout(8000),
      });
      if (!img.ok) { diag.push(`cover fetch ${img.status}`); console.warn("cover fetch", img.status, attempt.slice(0, 60)); continue; }
      const buf = new Uint8Array(await img.arrayBuffer());
      if (buf.length > 1000 && buf.length <= 5_000_000)
        return { buf, mime: img.headers.get("content-type") || "image/jpeg" };
      diag.push(`cover bad size ${buf.length}`); console.warn("cover fetch bad size", buf.length);
    } catch (err) { diag.push(`cover fetch error ${err.message}`); console.warn("cover fetch failed:", err.message); }
  }
  return null;
}

export async function identifyWithWorkersAi(resolved, c) {
  const diag = resolved._diag || (resolved._diag = []);
  if (!c.ai?.run) { diag.push('no AI binding'); return []; }
  const imageUrls = [...new Set([resolved.coverUrl, ...(resolved.imageUrls || [])].filter(Boolean))];
  for (const imageUrl of imageUrls.slice(0, 3)) {
    const fetched = await fetchImageBytes(imageUrl, diag);
    if (!fetched) continue;
    const { buf, mime } = fetched;
    let bin = "";
    for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192));
    const runVision = () => c.ai.run("@cf/meta/llama-3.2-11b-vision-instruct", {
      messages: [
        { role: "system", content: VISION_PROMPT },
        { role: "user", content: `Caption: ${(resolved.caption || "(none)").slice(0, 1000)}\nIdentify the purchasable product shown in the image. JSON only.` },
      ],
      image: `data:${mime};base64,${btoa(bin)}`,
      max_tokens: 512,
    });
    let resp;
    try {
      resp = await runVision();
    } catch (err) {
      // First use throws (not returns) until Meta licence is agreed; that
      // throw silently killed vision before. Agree once, then retry.
      if (!/licen[cs]e|acceptable use|agree/i.test(err.message || "")) throw err;
      console.warn("vision licence agree + retry");
      await c.ai.run("@cf/meta/llama-3.2-11b-vision-instruct", { prompt: "agree" }).catch(() => {});
      resp = await runVision();
    }
    const rawResp = resp?.choices?.[0]?.message?.content ?? resp?.response ??
      resp?.result?.response ?? resp?.result ?? "";
    let text = typeof rawResp === "string" ? rawResp : JSON.stringify(rawResp);
    text = text.replace(/^```(?:json)?|```$/gm, "").trim();
    if (!text.includes("{")) { diag.push(`vision non-json: ${text.slice(0, 120)}`); console.warn("vision non-json:", text.slice(0, 200)); continue; }
    let parsed;
    try { parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); }
    catch { diag.push(`vision bad json: ${text.slice(0, 120)}`); console.warn("vision bad json:", text.slice(0, 200)); continue; }
    let products = validateVisionProducts(
      (parsed.products || []).slice(0, 4).filter((x) => x.name).map((x) => ({
        name: String(x.name).slice(0, 120), brand: String(x.brand || "").slice(0, 60),
        search_query: cleanSearchQuery(x.search_query || x.name),
        confidence: Math.max(0, Math.min(1, Number(x.confidence ?? 0.4))),
        exact_clues: (x.exact_clues || []).slice(0, 5).map((y) => String(y).slice(0, 120)),
        source: "workers-ai-vision",
      })), resolved.caption);
    if (products.length) return products;
    diag.push("vision uncertain/rejected, retrying focused");
    try {
      const retry = await c.ai.run("@cf/meta/llama-3.2-11b-vision-instruct", {
        messages: [
          { role: "system", content: VISION_PROMPT },
          { role: "user", content: "Look only at the object held in the hand or in the foreground. Ignore the person, background and text overlays. What purchasable product is it? Give colour, type and distinctive feature. JSON only." },
        ],
        image: `data:${mime};base64,${btoa(bin)}`,
        max_tokens: 512,
      });
      const rawRetry = retry?.choices?.[0]?.message?.content ?? retry?.response ?? "";
      const retryText = typeof rawRetry === "string" ? rawRetry : JSON.stringify(rawRetry);
      const retryParsed = JSON.parse(retryText.slice(retryText.indexOf("{"), retryText.lastIndexOf("}") + 1));
      products = validateVisionProducts(
        (retryParsed.products || []).slice(0, 4).filter((x) => x.name).map((x) => ({
          name: String(x.name).slice(0, 120), brand: String(x.brand || "").slice(0, 60),
          search_query: cleanSearchQuery(x.search_query || x.name),
          confidence: Math.max(0, Math.min(1, Number(x.confidence ?? 0.4))),
          exact_clues: (x.exact_clues || []).slice(0, 5).map((y) => String(y).slice(0, 120)),
          source: "workers-ai-vision",
        })), resolved.caption);
      if (products.length) return products;
    } catch (err) { diag.push(`vision retry error ${err.message}`); }
    diag.push("vision uncertain/rejected"); console.warn("vision uncertain on image, trying next");
  }
  return [];
}

export function cleanSearchQuery(q) {
  const stop = new Set("buy online india price best shop store product official new".split(" "));
  const seen = new Set(); const out = [];
  for (const w of String(q || "").match(/[A-Za-z0-9]+/g) || []) {
    const lw = w.toLowerCase();
    if (stop.has(lw) || seen.has(lw)) continue;
    seen.add(lw); out.push(w);
    if (out.length >= 7) break;
  }
  return out.join(" ");
}


// Gemini hypotheses are not proof. Verify each exact candidate against real
// listing titles (colour included, so a yellow clone beats the famous
// original that never came in yellow) before upgrading generic -> exact.
export async function verifyCandidates(product, c) {
  const cands = (product.candidates || []).filter((x) => x.probability >= 0.15);
  if (!cands.length || product.brand) return product;
  const colour = (product.name.toLowerCase().match(/\b(yellow|red|blue|green|pink|black|white|purple|orange|silver|gold)\b/) || [])[1] || "";
  let best = null;
  await Promise.all(cands.map(async (cand) => {
    try {
      const results = await freeWebSearch(cleanSearchQuery(`${colour} ${cand.name}`));
      const brandTok = cand.brand.toLowerCase().replace(/[^a-z0-9]/g, "");
      const modelToks = (cand.name.toLowerCase().match(/[a-z0-9]+/g) || [])
        .filter((w) => w.length > 1 && w !== brandTok);
      let hits = 0;
      for (const r of results.slice(0, 10)) {
        const hay = `${r.title} ${r.url}`.toLowerCase().replace(/[^a-z0-9]+/g, " ");
        if (hay.includes(brandTok) && modelToks.some((w) => hay.includes(w)) &&
            (!colour || hay.includes(colour))) hits++;
      }
      const score = hits * 2 + cand.probability;
      if (hits >= 2 && (!best || score > best.score)) best = { cand, hits, score };
    } catch { /* search down: stay generic, honest similar */ }
  }));
  if (best) {
    product.name = best.cand.name;
    product.brand = best.cand.brand;
    product.search_query = cleanSearchQuery(best.cand.name);
    product.confidence = Math.max(product.confidence || 0, 0.72);
    product.exact_clues = [...(product.exact_clues || []),
      `recognised design: ${best.cand.name}`, `catalog verified: ${best.hits} listings`];
  }
  delete product.candidates;
  return product;
}

export async function identifyProducts(resolved, c) {
  const captionProducts = identifyFromCaption(resolved.caption);
  // Caption with brand+series is stronger than a cover guess (Eiliko case).
  if (captionProducts[0]?.confidence >= 0.8 && captionProducts[0]?.series) return captionProducts;
  const mergeCaptionBrand = (v) => {
    const cap = captionProducts[0];
    if (cap?.brand && !v[0].brand) {
      v[0].brand = cap.brand;
      v[0].exact_clues = [...(v[0].exact_clues || []), `caption names ${cap.brand}`];
      if (!v[0].search_query.toLowerCase().includes(cap.brand.toLowerCase()))
        v[0].search_query = cleanSearchQuery(`${cap.brand} ${v[0].search_query}`);
    }
    return v;
  };
  if (c.geminiApiKey) {
    try {
      const v = await identifyWithGemini(resolved, c);
      if (v.length) {
        for (const prod of v) await verifyCandidates(prod, c);
        return mergeCaptionBrand(v);
      }
    } catch (err) {
      (resolved._diag ||= []).push(`gemini error ${err.message}`);
      console.warn("gemini vision failed:", err.message);
    }
  }
  if (c.visionApiKey) {
    try {
      const v = validateVisionProducts(
        await identifyWithVision(resolved.coverUrl, resolved.caption, c), resolved.caption);
      if (v.length) return mergeCaptionBrand(v);
    } catch (err) { console.warn("vision failed:", err.message); }
  }
  try {
    const v = await Promise.race([identifyWithWorkersAi(resolved, c),
      new Promise((r) => { const t = setTimeout(() => r([]), 10000); t.unref?.(); })]);
    if (v.length) return mergeCaptionBrand(v);
  } catch (err) { (resolved._diag ||= []).push(`vision error ${err.message}`); console.warn("workers ai vision failed:", err.message); }
  return captionProducts;
}

// ------------------------------------------------------------ retailer links
export function affiliateEnvName(name) {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "") + "_AFFILIATE_TAG";
}

export function enabledRetailers(c) {
  if (!c.retailers.length) return RETAILERS;
  const byName = new Map(RETAILERS.map((r) => [r.name.toLowerCase(), r]));
  return c.retailers.map((n) => byName.get(n.toLowerCase())).filter(Boolean);
}

export function retailerEntry(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  return RETAILERS.find((e) => e.domains.some((d) => host === d || host.endsWith("." + d))) || null;
}

export function isProductUrl(url, c) {
  const entry = retailerEntry(url);
  if (!entry || !enabledRetailers(c).includes(entry)) return false;
  return entry.product.test(new URL(url).pathname.toLowerCase());
}

export function addAffiliate(url, c) {
  const entry = retailerEntry(url);
  const value = entry && c.env[affiliateEnvName(entry.name)];
  if (!value) return url;
  const u = new URL(url);
  u.searchParams.set(entry.affiliateParam, value);
  return u.href;
}

export function searchLinks(product, c, limit = 6) {
  const q = encodeURIComponent(product.search_query).replace(/%20/g, "+");
  const qDash = encodeURIComponent(
    product.search_query.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
  return enabledRetailers(c).slice(0, limit).map((entry) => ({
    retailer: entry.name,
    url: addAffiliate(entry.search.replace("{q}", q).replace("{q_dash}", qDash), c),
    kind: "search", label: "similar", title: "", price: "",
  }));
}

async function webSearch(query, c) {
  const sites = enabledRetailers(c).flatMap((e) => e.domains).map((d) => `site:${d}`).join(" OR ");
  const scoped = `${query} (${sites})`;
  try {
    if (c.serperApiKey) {
      const resp = await fetch("https://google.serper.dev/search", {
        method: "POST",
        headers: { "X-API-KEY": c.serperApiKey, "content-type": "application/json" },
        body: JSON.stringify({ q: scoped, num: 20, gl: "in" }),
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) throw new Error(`serper ${resp.status}`);
      const data = await resp.json();
      return (data.organic || []).map((r) => ({
        title: r.title || "", url: r.link || "",
        price: r.price ? `₹${r.price}` : priceFromText(r.snippet),
      }));
    }
    if (c.braveApiKey) {
      const u = new URL("https://api.search.brave.com/res/v1/web/search");
      u.searchParams.set("q", scoped);
      u.searchParams.set("count", "20");
      u.searchParams.set("country", "IN");
      const resp = await fetch(u, {
        headers: { "X-Subscription-Token": c.braveApiKey },
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) throw new Error(`brave ${resp.status}`);
      const data = await resp.json();
      return (data.web?.results || []).map((r) => ({
        title: r.title || "", url: r.url || "", price: priceFromText(r.description),
      }));
    }
  } catch (err) {
    console.warn("web search failed:", err.message);
  }
  return [];
}

function priceFromText(text) {
  const m = /₹\s?([\d,]+(?:\.\d+)?)/.exec(text || "");
  return m ? `₹${m[1]}` : "";
}

// False only on a definite dead signal (404/410); 403/timeout = unknown, keep.
async function checkLink(url) {
  try {
    const resp = await fetch(url, {
      method: "HEAD", redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(3000),
    });
    return resp.status !== 404 && resp.status !== 410;
  } catch {
    return true;
  }
}

export function labelFor(product, title) {
  const recognised = (product.exact_clues || []).some((x) => /recognised design|recognized design/i.test(x));
  if (!product.exact_clues?.length) return "similar";
  if ((product.confidence || 0) < (recognised ? 0.65 : 0.75)) return "similar";
  const tokens = (s) => new Set((s || "").toLowerCase().match(/[a-z0-9]+/g) || []);
  const nameTokens = [...tokens(product.name)].filter((w) => w.length > 2);
  const titleTokens = tokens(title);
  if (!nameTokens.length) return "similar";
  // Whole-token brand match (Eiliko != Eilik) is exact-product evidence.
  const b = (product.brand || "").toLowerCase();
  if (b && (titleTokens.has(b) || titleTokens.has(b + "s"))) return "exact";
  const hits = nameTokens.filter((w) => titleTokens.has(w)).length;
  return hits / nameTokens.length >= 0.6 ? "exact" : "similar";
}

// Free fallback when no search API key: parse Brave Search HTML results.
// Accepts registry retailer product pages plus generic shop product pages
// (Shopify-style /products/<slug>); requires query-token overlap with the
// title/slug so junk results never become "direct" links.
export function parseBraveHtml(htmlText) {
  const out = [];
  // href-only scan: Brave result anchors wrap rich snippets (>300 chars),
  // and the URL slug carries enough title tokens for matching/labelling.
  const hrefRe = /href="([^"]+)"/g;
  let m;
  while ((m = hrefRe.exec(htmlText)) && out.length < 300) {
    let url = m[1].replace(/&amp;/g, "&");
    const redirect = /[?&]click_url=([^&]+)/.exec(url);
    if (redirect) { try { url = decodeURIComponent(redirect[1]); } catch { continue; } }
    if (!/^https?:\/\//.test(url) || /search\.brave\.com/.test(url)) continue;
    out.push({ title: "", url, price: "" });
  }
  // Organic/shopping results also sit in embedded JSON as url:"..." with a
  // price nearby; href-only scanning missed the real .in product pages.
  const jsonRe = /url:"(https?:\/\/[^"]+)"/g;
  while ((m = jsonRe.exec(htmlText)) && out.length < 600) {
    const url = m[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
    if (/search\.brave\.com/.test(url)) continue;
    const priceM = /"price"\s*:\s*"?([\d,]+(?:\.\d+)?)/.exec(htmlText.slice(m.index, m.index + 400));
    out.push({ title: "", url, price: priceM ? `₹${priceM[1]}` : "" });
  }
  return out;
}

const GENERIC_PRODUCT_RE = /\/(products?|listing|item|shop)\/[a-z0-9][a-z0-9-]{2,}/i;
// Compound words in slugs ("spiderman") must match split query tokens
// ("spider man") and vice versa - this alone hid Tork3d/Etsy stores.
const COMPOUNDS = { spiderman: ["spider", "man"], batman: ["bat", "man"],
  superman: ["super", "man"], ironman: ["iron", "man"] };
const CANON = { organiser: "organizer", fridge: "refrigerator" };
const SYNONYMS = { light: ["lamp"], lamp: ["light"], torch: ["flashlight"] };
export function tokenize(text) {
  const out = [];
  for (const w of (String(text || "").toLowerCase().match(/[a-z0-9]+/g) || [])) {
    out.push(CANON[w] || w, ...(COMPOUNDS[w] || []), ...(SYNONYMS[w] || []));
  }
  return out;
}
const DIGITAL_RE = /\b(stl|3mf|digital download|printable file|stl file|3d print file)\b/i;
const SKIP_HOSTS = /(instagram|facebook|youtube|tiktok|twitter|x\.com|pinterest|reddit|google|bing|brave|duckduckgo)\./i;

export function directCandidates(results, product, c) {
  const qTokens = [...new Set(tokenize(product.search_query)
    .filter((w) => w.length > 2 || w === "ai"))];
  const brand = (product.brand || "").toLowerCase();
  const seen = new Set();
  const candidates = [];
  for (const r of results) {
    let u;
    try { u = new URL(r.url); } catch { continue; }
    if (SKIP_HOSTS.test(u.hostname)) continue;
    const entry = retailerEntry(r.url);
    const isRegistry = entry && isProductUrl(r.url, c);
    const isGeneric = !entry && GENERIC_PRODUCT_RE.test(u.pathname) && !/amazon\./i.test(u.hostname);
    if (!isRegistry && !isGeneric) continue;
    const hay = `${r.title} ${u.pathname.replace(/[-_/]/g, " ")}`.toLowerCase();
    if (DIGITAL_RE.test(hay)) continue; // STL/print files are not the product
    const hayTokens = new Set(tokenize(hay));
    const hits = qTokens.filter((w) => hayTokens.has(w)).length;
    const key = [...qTokens].sort((a, b) => b.length - a.length)[0];
    if (brand ? !(hayTokens.has(brand) || hayTokens.has(brand + "s"))
      : hits < Math.max(1, Math.ceil(qTokens.length / 2)) ||
        (key.length >= 6 && !hayTokens.has(key))) continue;
    const clean = `${u.origin}${u.pathname}`;
    if (seen.has(clean)) continue;
    const retailerName = entry ? entry.name : u.hostname.replace(/^www\./, "");
    if (candidates.filter((x) => x.retailer === retailerName).length >= 2) continue;
    seen.add(clean);
    candidates.push({
      title: r.title || u.pathname.replace(/[-_/]/g, " ").trim(),
      url: clean,
      price: r.price || "",
      retailer: retailerName,
      _hits: hits, _india: /\.in$/.test(u.hostname) || /\/in-en\//.test(u.pathname),
    });
  }
  // Best token match first, India stores before global, priced first.
  candidates.sort((a, b) => b._hits - a._hits || b._india - a._india ||
    Boolean(b.price) - Boolean(a.price));
  return candidates.slice(0, c.maxLinksPerProduct)
    .map(({ _hits, _india, ...rest }) => rest);
}

// Fetch a direct product page once for price + gallery image + real title.
// Meta/JSON-LD only; a bot-wall just leaves the link unpriced.
export function parseProductPage(htmlText) {
  const html = String(htmlText || "");
  const meta = (prop) => {
    const m = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, "i").exec(html) ||
      new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, "i").exec(html);
    return m ? m[1].replace(/&amp;/g, "&") : "";
  };
  let price = meta("product:price:amount") || meta("og:price:amount");
  if (!price) {
    const m = /"price"\s*:\s*"?([\d,]+(?:\.\d{1,2})?)"?/.exec(html);
    if (m) price = m[1];
  }
  if (!price) price = priceFromText(html.slice(0, 200000)).replace("₹", "");
  const n = Number(String(price).replace(/,/g, ""));
  return {
    price: n > 0 && n < 1000000 ? `₹${Math.round(n).toLocaleString("en-IN")}` : "",
    image: meta("og:image"),
    title: meta("og:title").slice(0, 140),
  };
}
export async function enrichDirect(link) {
  if (link.price && link.image) return link;
  // Shopify /products/<slug>.js and WooCommerce Store API expose price +
  // images even when the HTML page is a JS shell (niche Indian stores).
  try {
    const u = new URL(link.url);
    const slug = u.pathname.split("/").filter(Boolean).pop();
    const api = /\/products\//.test(u.pathname) ? `${link.url}.js`
      : /\/product\//.test(u.pathname)
        ? `${u.origin}/wp-json/wc/store/v1/products?slug=${slug}` : "";
    if (api) {
      const r = await fetch(api, { headers: { accept: "application/json" },
        signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const d = await r.json();
        const item = Array.isArray(d) ? d[0] : d;
        const raw = item?.price ?? item?.prices?.price;
        const minor = item?.prices?.currency_minor_unit ?? 2;
        const n = raw != null ? Number(raw) / 10 ** minor : 0;
        if (n > 0) return { ...link, price: link.price ||
          `₹${Math.round(n).toLocaleString("en-IN")}`,
          image: item.featured_image || item.images?.[0]?.src || link.image || "",
          title: String(item.title || item.name || link.title).slice(0, 140) };
      }
    }
  } catch { /* fall through to HTML */ }
  try {
    const resp = await fetch(link.url, {
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
        "accept-language": "en-IN,en;q=0.9" },
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return link;
    const info = parseProductPage((await resp.text()).slice(0, 400000));
    return { ...link, price: link.price || info.price,
      image: info.image || "", title: info.title || link.title };
  } catch { return link; }
}

async function braveHtml(q) {
  const u = new URL("https://search.brave.com/search");
  u.searchParams.set("q", q);
  u.searchParams.set("country", "in");
  const resp = await fetch(u, {
    headers: {
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      "accept-language": "en-IN,en;q=0.9",
    },
    signal: AbortSignal.timeout(9000),
  });
  const body = await resp.text();
  console.info("free search", resp.status, body.length);
  if (!resp.ok) throw new Error(`brave html ${resp.status}`);
  return parseBraveHtml(body);
}

export function freeSearchQueries(query, product) {
  const scoped = `${query} (site:amazon.in OR site:flipkart.com OR site:meesho.com OR site:shopsy.in OR site:jiomart.com OR site:tatacliq.com)`;
  const core = product ? coreQuery(product) : query;
  // Sellers name it differently (panda night light = silicone panda lamp);
  // without the synonym variant direct pages never surface (0 stores).
  const variant = core.replace(/night light/i, "silicone lamp").replace(/\blight\b/i, "lamp");
  return [scoped, ...(variant !== core ? [`${variant} buy india price`] : []),
    `${query} buy india price`,
    `${core} (site:etsy.com OR site:ebay.in OR site:ubuy.co.in)`,
    `${core} buy online india`,
    ...(core.includes("fidget") ? [`${core} slider 3d printed india`] : [])];
}
async function freeWebSearch(query, product) {
  // First 3 queries in parallel (sequential blew the 30s DM budget);
  // the rest only if direct candidates are still thin.
  const queries = freeSearchQueries(query, product);
  const run = async (qs) => (await Promise.allSettled(qs.map(braveHtml)))
    .flatMap((r) => r.status === "fulfilled" ? r.value : []);
  const out = await run(queries.slice(0, 3));
  if (queries.length > 3 && (!product || directCandidates(out, product, cfg({})).length < 2))
    out.push(...await run(queries.slice(3)));
  return out;
}

const NO_RESULT_RE = /(no results for|did not match any products|no products found|0 results|we couldn't find|could not find any|no matches found|no results found)/i;
// Tri-state: "relevant" | "none" (definite no-results) | "unknown"
// (captcha/403/JS shell - retailer bot-walls must not kill good links).
export function searchPageVerdict(htmlText, product) {
  const text = String(htmlText || "").toLowerCase();
  if (!text) return "unknown";
  const tokens = cleanSearchQuery(product.search_query).toLowerCase().split(" ").filter((w) => w.length > 2);
  const brand = (product.brand || "").toLowerCase();
  const hits = tokens.filter((w) => text.includes(w)).length;
  // Retailer pages embed "no results" template strings even on good
  // searches; token presence wins. Definite none only when the page says
  // no-results AND the query/brand is absent (the unrelated-heels case).
  if (brand ? text.includes(brand) : hits >= Math.min(2, tokens.length)) return "relevant";
  if (NO_RESULT_RE.test(text)) return "none";
  return "unknown";
}
export function searchPageRelevant(htmlText, product) {
  return searchPageVerdict(htmlText, product) === "relevant";
}
export async function validateSearchLink(link, product) {
  try {
    const resp = await fetch(link.url, {
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36", "accept-language": "en-IN,en;q=0.9" },
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return "unknown";
    return searchPageVerdict((await resp.text()).slice(0, 300000), product);
  } catch { return "unknown"; }
}
// Core shopper query: brand + first tokens, max 4 - broad enough that
// retailer search actually returns results.
export function coreQuery(product) {
  const filler = new Set("with for and the of a an in on".split(" "));
  const toks = cleanSearchQuery(product.search_query).split(" ").filter((t) => t && !filler.has(t.toLowerCase()));
  const brand = (product.brand || "").trim();
  const rest = brand ? toks.filter((t) => t.toLowerCase() !== brand.toLowerCase()) : toks;
  const core = brand ? [brand, ...rest].slice(0, 4) : toks.slice(0, 4);
  return core.join(" ");
}

export async function findLinks(product, c) {
  if (c.deadline && c.deadline - Date.now() < 9000)
    return searchLinks({ ...product, search_query: coreQuery(product) }, c, 6);
  const results = (c.serperApiKey || c.braveApiKey)
    ? await webSearch(product.search_query, c)
    : await freeWebSearch(product.search_query, product);
  let candidates = directCandidates(results, product, c);
  if (!candidates.length && product.brand) {
    // Caption/seller brand (e.g. a shop handle) must not hide every store:
    // retry generic distinctive query, token overlap still guards junk.
    const generic = { ...product, brand: "",
      search_query: cleanSearchQuery(product.search_query.replace(new RegExp(product.brand, "ig"), " ")) || product.name };
    const more = (c.serperApiKey || c.braveApiKey) ? [] : await freeWebSearch(generic.search_query, generic);
    candidates = directCandidates([...results, ...more], generic, c);
  }
  const alive = await Promise.all(candidates.map(async (r) => (await checkLink(r.url)) ? r : null));
  const enriched = await Promise.all(alive.filter(Boolean).map(enrichDirect));
  const links = enriched.map((r) => ({
    retailer: r.retailer,
    url: addAffiliate(r.url, c),
    kind: "direct",
    label: labelFor(product, `${r.title} ${r.url}`),
    title: (r.title || "").slice(0, 140),
    price: r.price || "",
    image: r.image || "",
  }));
  // Fill remaining slots with labelled search links for retailers that had
  // no direct page, so the DM always offers the big stores too.
  const have = new Set(links.map((l) => l.retailer));
  const core = { ...product, search_query: coreQuery(product) };
  const searches = searchLinks(core, c, 14).filter((x) => !have.has(x.retailer)).slice(0, 4);
  const checked = await Promise.all(searches.map(async (x) => {
    const verdict = await validateSearchLink(x, core);
    if (verdict !== "none") return x; // relevant or unknown (bot-wall): keep
    // Definite no-results: retry once with an even broader 2-token query.
    const broad = { ...product, search_query: coreQuery(product).split(" ").slice(0, 2).join(" ") };
    if (broad.search_query === core.search_query) return null;
    const retry = searchLinks(broad, c, 14).find((y) => y.retailer === x.retailer);
    return retry && (await validateSearchLink(retry, broad)) !== "none" ? retry : null;
  }));
  for (const s of checked.filter(Boolean)) {
    if (links.length >= c.maxLinksPerProduct) break;
    links.push(s);
  }
  return links;
}

// Official store/product URLs pasted in the caption are the strongest
// exact link available (e.g. store.energizelab.com for Eiliko).
export function captionStoreLinks(caption, product) {
  const urls = (caption || "").match(/https?:\/\/[^\s)]+/gi) || [];
  const out = [];
  for (const raw of urls) {
    let u;
    try { u = new URL(raw.replace(/[.,]+$/, "")); } catch { continue; }
    if (SKIP_HOSTS.test(u.hostname) || /linktr\.ee|beacons\.ai/i.test(u.hostname)) continue;
    const host = u.hostname.replace(/^www\./, "");
    const brand = (product.brand || "").toLowerCase();
    const looksStore = /^(store|shop)\./i.test(host) || GENERIC_PRODUCT_RE.test(u.pathname) ||
      (brand && host.toLowerCase().includes(brand));
    if (!looksStore) continue;
    for (const k of [...u.searchParams.keys()]) {
      if (/^(ref|utm_|igsh|fbclid)/i.test(k)) u.searchParams.delete(k);
    }
    out.push({
      retailer: host, url: u.href, kind: "direct",
      label: brand ? "exact" : "similar",
      title: `${product.name} official store`, price: "",
    });
    if (out.length >= 2) break;
  }
  return out;
}

// Shopify stores expose predictive search; use it to turn a caption store
// homepage into the exact product page (Fantasy Forest, not the homepage).
export async function resolveShopifyProduct(storeLink, product) {
  try {
    const origin = new URL(storeLink.url).origin;
    const q = [product.brand, product.series].filter(Boolean).join(" ") || product.search_query;
    const u = new URL(`${origin}/search/suggest.json`);
    u.searchParams.set("q", q);
    u.searchParams.set("resources[type]", "product");
    u.searchParams.set("resources[limit]", "5");
    const resp = await fetch(u, {
      headers: { "user-agent": "Mozilla/5.0", accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const items = data?.resources?.results?.products || [];
    const want = (product.search_query.toLowerCase().match(/[a-z0-9]+/g) || []);
    let best = null;
    for (const item of items) {
      const hay = new Set(`${item.title} ${item.handle}`.toLowerCase().match(/[a-z0-9]+/g) || []);
      const brand = (product.brand || "").toLowerCase();
      if (brand && !(hay.has(brand) || hay.has(brand + "s"))) continue;
      const score = want.filter((w) => hay.has(w) || hay.has(w + "s")).length;
      if (!best || score > best.score) best = { item, score };
    }
    if (!best || best.score < 2) return null;
    return {
      retailer: storeLink.retailer,
      url: `${origin}/products/${best.item.handle}`,
      kind: "direct", label: "exact",
      title: String(best.item.title || product.name).slice(0, 140),
      price: "",
    };
  } catch (err) {
    console.warn("shopify resolve failed:", err.message);
    return null;
  }
}


// Every identified product gets page resources, whichever identifier ran.
// Gemini supplies these; caption/Workers-AI fallback previously left the
// page bare (Dguoqr5z0z_: no overview/features/buying note). Fill only
// from visible name/clues/listing titles - no invented specs or claims.
export function enrichProductResources(product) {
  const links = product.links || [];
  const direct = links.filter((l) => l.kind === "direct");
  const type = productTypeIn(product.name) || productTypeIn(product.search_query) || "product";
  const distinctive = cleanSearchQuery(product.search_query).split(" ")
    .filter((w) => w.length > 2 && w.toLowerCase() !== (product.brand || "").toLowerCase())
    .slice(0, 4).join(" ");
  if (!product.category) product.category = type.replace(/\b\w/g, (ch) => ch.toUpperCase());
  if (!product.overview) product.overview =
    `${product.name} is the ${type} shown in this reel` +
    (distinctive ? `, identified by its ${distinctive} design` : "") +
    `. Links below are labelled exact or similar so you can compare before buying.`;
  if (!product.features?.length) {
    const feats = [];
    for (const clue of product.exact_clues || [])
      if (!/caption names/i.test(clue)) feats.push(String(clue).slice(0, 120));
    if (distinctive) feats.push(`Distinctive look: ${distinctive}`);
    feats.push(`${direct.length} direct store page${direct.length === 1 ? "" : "s"} found, cheapest first`);
    if (links.some((l) => l.price)) feats.push("Prices shown where the store listing exposes them");
    product.features = [...new Set(feats)].slice(0, 4);
  }
  if (!product.buying_note) product.buying_note =
    `Check the design, size and seller rating on the store page before ordering; ` +
    `similar links are close alternatives, not the exact reel product.`;
  return product;
}

// ------------------------------------------------------------------ pipeline
export async function processUrl(url, c, { refresh = false } = {}) {
  const shortcode = shortcodeFromUrl(url);
  if (!shortcode) throw new ResolveError("not an Instagram reel/post URL");
  const kv = store(c.env);
  if (!refresh) {
    const cached = await kv.get(`result:v10:${shortcode}`);
    if (cached) return { ...JSON.parse(cached), cached: true };
  }
  const resolved = await resolveReel(url, c);
  const identified = await identifyProducts(resolved, c);
  const products = [];
  for (const prod of identified) {
    const toks = new Set((prod.search_query.toLowerCase().match(/[a-z0-9]+/g) || []));
    const dup = products.some((kept) => {
      const kt = new Set((kept.search_query.toLowerCase().match(/[a-z0-9]+/g) || []));
      const overlap = [...toks].filter((w) => kt.has(w)).length;
      return overlap >= 2 && overlap / Math.max(1, Math.min(toks.size, kt.size)) >= 0.5;
    });
    if (!dup) products.push(prod);
  }
  if (!products.length) throw new ResolveError("uncertain: could not identify the product clearly in this reel");
  for (const product of products) {
    const found = await findLinks(product, c);
    const exactHosts = new Set(found.filter((l) => l.kind === "direct")
      .map((l) => { try { return new URL(l.url).hostname; } catch { return ""; } }));
    let storeLinks = captionStoreLinks(resolved.caption, product)
      .filter((l) => !exactHosts.has(new URL(l.url).hostname) || /\/products?\//.test(l.url));
    storeLinks = await Promise.all(storeLinks.map(async (l) =>
      /\/products?\//.test(l.url) ? l : (await resolveShopifyProduct(l, product)) || l));
    product.links = [...storeLinks, ...found]
      .sort((a, b) => linkScore(b) - linkScore(a) || priceValue(a.price) - priceValue(b.price))
      .slice(0, c.maxLinksPerProduct);
    enrichProductResources(product);
  }
  const result = {
    id: shortcode,
    source_url: cleanIgUrl(url),
    caption: resolved.caption,
    author: resolved.author,
    cover_url: resolved.coverUrl,
    products,
    diagnostics: resolved._diag || [],
    cached: false,
  };
  await kv.put(`result:v10:${shortcode}`, JSON.stringify(result), { expirationTtl: c.cacheTtlSeconds });
  return result;
}

export function priceValue(price) {
  const n = Number(String(price || "").replace(/[^0-9.]/g, ""));
  return n > 0 ? n : Infinity;
}
export function linkScore(link) {
  return (link.kind === "direct") * 2 + (link.label === "exact") * 3 +
    (link.price ? 0.5 : 0);
}
export function rankedLinks(result) {
  const ranked = [];
  for (const product of result.products) {
    for (const link of product.links) {
      ranked.push({ score: linkScore(link), name: product.name, product, link });
    }
  }
  return ranked.sort((a, b) => b.score - a.score ||
    priceValue(a.link.price) - priceValue(b.link.price));
}

export function composeDm(result, pageUrl, c) {
  const ranked = rankedLinks(result);
  const lines = ["Found these for you 👇"];
  let shown = null;
  for (const { name, product, link } of ranked.slice(0, c.dmMaxLinks)) {
    const tag = link.kind === "search" ? "search" : link.label === "exact" ? "exact match" : "similar";
    const line = `${link.retailer} (${tag})${link.price ? " " + link.price : ""}: ${link.url}`;
    const header = name !== shown
      ? `\n${name}${product?.confidence ? ` (${Math.round(product.confidence * 100)}% sure)` : ""}` : null;
    const extra = (header ? header.length + 1 : 0) + line.length + 1;
    if (lines.join("\n").length + extra > 850) break;
    if (header) { lines.push(header); shown = name; }
    lines.push(line);
  }
  lines.push(`\nAll options: ${pageUrl}`);
  lines.push("Prices can change. Some links may earn us a commission.");
  return lines.join("\n").slice(0, 1000);
}

// Instagram generic template: card(s) with up to 3 web_url buttons each
// (Link-Plox style). Title/subtitle cap 80 chars, button title 20.
export function buildButtonTemplate(result, pageUrl, c, productIndex = 0) {
  const product = result.products[productIndex];
  if (!product?.links?.length) return null;
  const ranked = [...product.links].sort((a, b) =>
    linkScore(b) - linkScore(a) || priceValue(a.price) - priceValue(b.price));
  const btn = (link) => ({
    type: "web_url", url: link.url,
    title: `${link.retailer}${link.price ? " " + link.price : ""}${link.label === "exact" ? " exact" : link.kind === "direct" ? " similar" : " search"}`.slice(0, 20),
  });
  const elements = [{
    title: "Great! I found this product",
    subtitle: `${product.name}${product.confidence ? ` · ${Math.round(product.confidence * 100)}% sure` : ""}`.slice(0, 80),
    ...(result.cover_url?.startsWith("https://") ? { image_url: result.cover_url } : {}),
    default_action: { type: "web_url", url: ranked[0].url },
    buttons: ranked.slice(0, 3).map(btn),
  }];
  if (ranked.length > 3) elements.push({
    title: "Great! I found this product",
    subtitle: "More options below",
    buttons: [...ranked.slice(3, 5).map(btn), { type: "web_url", url: pageUrl, title: "All options" }].slice(0, 3),
  });
  return { attachment: { type: "template", payload: { template_type: "generic", elements } } };
}

export async function sendDmMessage(recipientId, message, c) {
  if (!c.igAccessToken) {
    console.warn("IG_ACCESS_TOKEN not set; DM not sent to", recipientId);
    return false;
  }
  try {
    const resp = await fetch(
      `https://${c.graphHost}/${c.graphApiVersion}/${c.igUserId}/messages?access_token=${encodeURIComponent(c.igAccessToken)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ recipient: { id: recipientId }, message }),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!resp.ok) {
      console.error("DM send failed", resp.status, (await resp.text()).slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.error("DM send error:", err.message);
    return false;
  }
}

export function sendDm(recipientId, text, c) {
  return sendDmMessage(recipientId, { text }, c);
}

// Buttons first; plain text links if the template is rejected (desktop,
// app-review limits, payload issues) so the user always gets the links.
export async function sendProductDm(recipientId, result, pageUrl, c) {
  if (!rankedLinks(result).length) {
    await sendDm(recipientId, "I could not find a reliable buying link for this one yet. Try another reel and I will check again.", c);
    return "none";
  }
  let sent = 0;
  for (let i = 0; i < Math.min(3, result.products.length); i++) {
    const template = buildButtonTemplate(result, pageUrl, c, i);
    if (template && await sendDmMessage(recipientId, template, c)) sent++;
  }
  if (sent) return "buttons";
  await sendDm(recipientId, composeDm(result, pageUrl, c), c);
  return "text";
}

const HELP_TEXT = "Send me a public Instagram reel or post link and I will find direct shopping links for the products in it.";
const ERROR_TEXT = "Sorry, I could not read that reel. Make sure it is public and try again.";

export async function handleEvent(event, c, origin) {
  if (!event.senderId) return;
  const kv = store(c.env);
  const hour = Math.floor(Date.now() / 3600000);
  const rateKey = `rate:${event.senderId}:${hour}`;
  const count = Number(await kv.get(rateKey)) || 0;
  if (count >= c.rateLimitPerHour) {
    console.info("rate limited sender", event.senderId);
    return;
  }
  await kv.put(rateKey, String(count + 1), { expirationTtl: 3600 });
  if (!event.urls.length) {
    await sendDm(event.senderId, HELP_TEXT, c);
    return;
  }
  // waitUntil gives only 30s after the webhook ack; budget the pipeline
  // to 24s so the reply DM always goes out, and ack immediately so the
  // user is never left with silence on a slow reel.
  const started = Date.now();
  c.deadline = started + 24000;
  const shortcode = shortcodeFromUrl(event.urls[0]) || "";
  const cached = shortcode && await kv.get(`result:v10:${shortcode}`).catch(() => null);
  if (!cached) await sendDm(event.senderId, "Looking for this product, one moment…", c);
  let outcome = "ok";
  try {
    const result = await processUrl(event.urls[0], c);
    const base = c.publicBaseUrl || origin;
    outcome = await sendProductDm(event.senderId, result, `${base}/r/${result.id}`, c);
  } catch (err) {
    outcome = `error: ${err.message}`.slice(0, 200);
    console.info("pipeline failed:", err.message);
    await sendDm(event.senderId, /^uncertain:/.test(err.message)
      ? "I could not identify the product clearly in this reel yet, so I will not send wrong links. Try another reel and I will check again."
      : ERROR_TEXT, c);
  }
  try { await kv.put("debug:last-status", JSON.stringify(
    { at: new Date().toISOString(), shortcode, outcome, ms: Date.now() - started }),
    { expirationTtl: 86400 }); } catch {}
}

// --------------------------------------------------------------------- pages
const CSS = `
:root{--teal:#0b6e5d;--teal-d:#084f43;--ink:#12211d;--mut:#5c6f6a;--line:#dde8e3;--bg:#f5f8f7;--card:#fff;--amber:#b45309;--amber-bg:#fef3c7;--green-bg:#e2f2ec}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;color:var(--ink);background:var(--bg);line-height:1.55}
a{color:var(--teal);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:880px;margin:0 auto;padding:0 18px}
header.top{position:sticky;top:0;z-index:20;background:rgba(255,255,255,.92);backdrop-filter:blur(10px);border-bottom:1px solid var(--line)}
.top-in{display:flex;align-items:center;gap:12px;padding:12px 18px;max-width:880px;margin:0 auto}
.mark{width:40px;height:40px;border-radius:11px;background:linear-gradient(135deg,#0e8a73,var(--teal-d));color:#fff;display:grid;place-items:center;font-weight:800;font-size:20px;flex:0 0 auto;box-shadow:0 4px 14px rgba(11,110,93,.28)}
.brand{font-weight:800;font-size:17px;letter-spacing:-.02em;line-height:1.15}
.brand small{display:block;font-weight:600;color:var(--mut);font-size:12px;letter-spacing:.02em}
.top nav{margin-left:auto;display:flex;gap:16px;font-size:14px;font-weight:600}
main{padding:26px 0 8px}
.eyebrow{font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:var(--teal);margin:0 0 6px}
h1{font-size:clamp(28px,6vw,40px);line-height:1.12;letter-spacing:-.03em;margin:0 0 8px}
h2{font-size:clamp(22px,5vw,30px);letter-spacing:-.02em;margin:0 0 10px}
h3{font-size:17px;margin:22px 0 10px;letter-spacing:-.01em}
.muted{color:var(--mut);font-size:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:20px;margin:16px 0;box-shadow:0 2px 10px rgba(18,33,29,.04)}
.hero{display:grid;grid-template-columns:280px 1fr;gap:22px;align-items:start}
.gallery img.main{width:100%;aspect-ratio:4/5;object-fit:cover;border-radius:16px;display:block;background:#e8efec}
.thumbs{display:flex;gap:8px;margin-top:8px;overflow-x:auto;padding-bottom:2px}
.thumbs img{width:62px;height:62px;object-fit:cover;border-radius:10px;flex:0 0 auto;border:1px solid var(--line)}
.badges{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}
.tag{font-size:12.5px;font-weight:700;background:var(--green-bg);color:var(--teal-d);border-radius:99px;padding:4px 11px}
.tag.amber{background:var(--amber-bg);color:var(--amber)}
.tag.grey{background:#eef2f0;color:var(--mut)}
.trust{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:16px 0}
.trust div{background:#fff;border:1px solid var(--line);border-radius:14px;padding:12px;text-align:center;font-size:12.5px;font-weight:700;color:var(--teal-d)}
.trust span{display:block;font-size:19px;margin-bottom:3px}
.store{display:flex;align-items:center;gap:14px;border:1px solid var(--line);border-radius:16px;padding:14px 16px;margin:10px 0;background:#fff;transition:transform .15s,box-shadow .15s}
.store:hover{transform:translateY(-2px);box-shadow:0 8px 22px rgba(18,33,29,.09);text-decoration:none}
.store img.logo{width:44px;height:44px;border-radius:11px;object-fit:contain;background:#fff;border:1px solid var(--line);padding:5px;flex:0 0 auto}
.store .who{min-width:0;flex:1;display:block;overflow:hidden}
.store .name{font-weight:800;font-size:16px;color:var(--ink);display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.store .title{display:block;color:var(--mut);font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.store .price{font-weight:800;font-size:19px;color:var(--ink);white-space:nowrap;text-align:right}
.store .price small{display:block;font-size:11.5px;color:var(--mut);font-weight:600}
.visit{background:var(--teal);color:#fff;font-weight:700;border-radius:11px;padding:10px 16px;white-space:nowrap}
.visit:hover{background:var(--teal-d)}
.search-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.search-card{display:flex;align-items:center;gap:12px;background:#fff;border:1px solid var(--line);border-radius:16px;padding:13px 15px;font-weight:700;color:var(--ink);transition:transform .15s,box-shadow .15s}
.search-card:hover{transform:translateY(-2px);box-shadow:0 8px 22px rgba(18,33,29,.09);text-decoration:none}
.search-card img{width:36px;height:36px;border-radius:9px;object-fit:contain;border:1px solid var(--line);padding:4px}
.search-card .arrow{margin-left:auto;color:var(--teal);font-weight:800}
table.specs{width:100%;border-collapse:collapse;font-size:14.5px}
table.specs td{padding:9px 4px;border-bottom:1px solid var(--line);vertical-align:top}
table.specs td:first-child{color:var(--mut);font-weight:700;width:150px}
ul{padding-left:20px;margin:8px 0}li{margin:5px 0}
input{width:100%;padding:13px 14px;border:1px solid #b9d4cb;border-radius:12px;font-size:16px}
button{background:var(--teal);color:#fff;border:0;padding:13px 22px;border-radius:12px;margin-top:10px;cursor:pointer;font-weight:700;font-size:15px}
button:hover{background:var(--teal-d)}
.btn{display:inline-block;background:var(--teal);color:#fff;padding:10px 16px;border-radius:11px;font-weight:700;margin:4px 4px 4px 0}
footer{background:var(--teal-d);color:#d7ece6;margin-top:34px;padding:30px 0 36px;font-size:14px}
footer a{color:#fff;font-weight:600}
.foot-in{display:flex;flex-wrap:wrap;gap:18px;justify-content:space-between;align-items:flex-start}
.disclosure{font-size:13px;color:var(--mut);border-top:1px solid var(--line);padding-top:14px;margin-top:20px}
@media(max-width:640px){.hero{grid-template-columns:1fr}.gallery img.main{aspect-ratio:1/1}.trust{grid-template-columns:1fr 1fr}.search-grid{grid-template-columns:1fr}.store{flex-wrap:wrap}.store .price{text-align:left}.visit{margin-left:auto}.top nav{display:none}main{padding-top:18px}.card{padding:16px}}
`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

// Real retailer logo (the store's own favicon) - never a drawn look-alike.
export function retailerLogo(link) {
  let host = "";
  try { host = new URL(link.url).hostname.replace(/^www\./, ""); } catch {}
  const entry = RETAILERS.find((r) => r.name === link.retailer);
  const domain = entry?.domains[0] || host;
  return domain ? `https://www.google.com/s2/favicons?domain=${domain}&sz=128` : "";
}

function page(c, title, body, status = 200, meta = {}) {
  const desc = meta.description || "Send a reel, get direct shopping links for the product in it. Exact and similar options across Indian stores.";
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(title)} · ${esc(c.appName)}</title>` +
    `<meta name="description" content="${esc(desc)}">` +
    `<meta property="og:title" content="${esc(title)} · ${esc(c.appName)}">` +
    `<meta property="og:description" content="${esc(desc)}">` +
    (meta.image ? `<meta property="og:image" content="${esc(meta.image)}">` : "") +
    `<meta name="theme-color" content="#0b6e5d">` +
    `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='15' fill='%230b6e5d'/%3E%3Ctext x='32' y='44' font-size='34' font-family='sans-serif' font-weight='800' fill='white' text-anchor='middle'%3ES%3C/text%3E%3C/svg%3E">` +
    `<style>${CSS}</style></head><body>` +
    `<header class="top"><div class="top-in"><a href="/" style="display:flex;gap:12px;align-items:center;color:inherit">` +
    `<span class="mark">S</span><span class="brand">${esc(c.appName)}<small>Reel to product links</small></span></a>` +
    `<nav><a href="/">Find links</a><a href="https://www.instagram.com/${esc(c.igHandle)}/">@${esc(c.igHandle)}</a></nav></div></header>` +
    `<main><div class="wrap">${body}</div></main>` +
    `<footer><div class="wrap foot-in"><div><strong style="color:#fff">${esc(c.appName)}</strong><br>` +
    `Send a reel on Instagram, get the product links.<br>` +
    `<a href="https://www.instagram.com/${esc(c.igHandle)}/">DM @${esc(c.igHandle)}</a></div>` +
    `<div><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/data-deletion">Data deletion</a><br>` +
    `<span>India (IN) stores · Prices can change</span></div></div></footer>` +
    `</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function landing(c) {
  return page(c, "Product link finder", `
    <h1>${esc(c.appName)} — product link finder</h1>
    <p>DM a public Instagram reel or post to
    <a href="https://www.instagram.com/${esc(c.igHandle)}/">@${esc(c.igHandle)}</a>
    and get direct shopping links for the products in it. Or test it here:</p>
    <div class="card">
      <input id="url" placeholder="https://www.instagram.com/reel/..." />
      <button id="go">Find product links</button>
      <div id="out"></div>
    </div>
    <p class="muted">Links are labelled exact match or similar. Prices can
    change. Some links may earn us a commission at no extra cost to you.</p>
    <p class="muted"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>
    · <a href="/data-deletion">Data deletion</a></p>
    <script>
    document.getElementById('go').onclick = async () => {
      const out = document.getElementById('out');
      out.textContent = 'Looking… this can take a few seconds.';
      const r = await fetch('/api/find', {method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify({url: document.getElementById('url').value})});
      const d = await r.json();
      out.textContent = '';
      if (!r.ok) { out.textContent = d.error || 'Something went wrong'; return; }
      for (const p of d.products) {
        const h = document.createElement('h3'); h.textContent = p.name; out.append(h);
        for (const l of p.links) {
          const a = document.createElement('a');
          a.className = 'btn'; a.target = '_blank'; a.rel = 'noopener'; a.href = l.url;
          a.textContent = l.retailer + (l.price ? ' · ' + l.price : '');
          const tag = document.createElement('span'); tag.className = 'tag';
          tag.textContent = l.kind === 'search' ? 'search link'
            : (l.label === 'exact' ? 'exact match' : 'similar');
          out.append(a, tag, document.createElement('br'));
        }
      }
      const p = document.createElement('p');
      const a = document.createElement('a'); a.href = '/r/' + d.id; a.textContent = 'Open result page';
      p.append(a); out.append(p);
    };
    </script>`);
}

async function resultPage(id, c) {
  const raw = await store(c.env).get(`result:v10:${id}`) || await store(c.env).get(`result:v9:${id}`) || await store(c.env).get(`result:v8:${id}`);
  if (!raw) {
    return page(c, "Not found",
      "<h1>Result not found</h1><p>Send the reel again in DM to regenerate it.</p>", 404);
  }
  const result = JSON.parse(raw);
  for (const prod of result.products) enrichProductResources(prod);
  const first = result.products[0] || {};
  const parts = [`<p class="eyebrow">Product found</p><h1>Products from this reel</h1>`,
    `<p class="muted">Source: <a href="${esc(result.source_url)}">Instagram post</a>` +
    (result.author ? ` by @${esc(result.author)}` : "") + " · India (IN) stores</p>",
    `<div class="trust"><div><span>✓</span>Exact labelled</div>` +
    `<div><span>₹</span>Cheapest first</div><div><span>🇮🇳</span>Indian stores</div>` +
    `<div><span>↗</span>No extra cost</div></div>`];
  const gallery = [...new Set([result.cover_url,
    ...result.products.flatMap((p) => p.links.map((l) => l.image))].filter(Boolean))].slice(0, 6);
  for (const product of result.products) {
    const direct = product.links.filter((l) => l.kind === "direct");
    const searches = product.links.filter((l) => l.kind !== "direct");
    const exact = direct.filter((l) => l.label === "exact").length;
    const priced = direct.filter((l) => l.price)
      .sort((a, b) => priceValue(a.price) - priceValue(b.price));
    const compare = [...direct].sort((a, b) =>
      (a.label !== "exact") - (b.label !== "exact") ||
      priceValue(a.price) - priceValue(b.price));
    parts.push(`<section class="card"><div class="hero">`);
    if (gallery.length) parts.push(`<div class="gallery"><img class="main" src="${esc(gallery[0])}" alt="${esc(product.name)}">` +
      (gallery.length > 1 ? `<div class="thumbs">${gallery.slice(1).map((src) =>
        `<img src="${esc(src)}" alt="Product image" loading="lazy">`).join("")}</div>` : "") + `</div>`);
    parts.push(`<div><h2>${esc(product.name)}</h2><div class="badges">` +
      `<span class="tag">${Math.round((product.confidence || 0) * 100)}% sure</span>` +
      `<span class="tag">${exact} exact</span><span class="tag grey">${direct.length - exact} similar</span>` +
      (priced.length ? `<span class="tag amber">Best price ${esc(priced[0].price)}</span>` : "") + `</div>`);
    if (product.overview) parts.push(`<h3>AI overview</h3><p>${esc(product.overview)}</p>`);
    if (product.features?.length) parts.push(`<h3>Features</h3>` +
      `<ul>${product.features.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>`);
    parts.push(`</div></div>`);
    parts.push(`<h3>Compare stores <span class="tag grey">${compare.length} stores</span></h3>`);
    if (!compare.length) parts.push(`<p class="muted">No direct product page found yet. Search the stores below, the product is usually listed under a slightly different name.</p>`);
    compare.forEach((link, i) => {
      const best = priced.length && link.price === priced[0].price;
      parts.push(
        `<a class="store" target="_blank" rel="noopener sponsored" href="${esc(link.url)}">` +
        `<img class="logo" src="${esc(retailerLogo(link))}" alt="${esc(link.retailer)} logo" loading="lazy">` +
        `<span class="who"><span class="name">${esc(link.retailer)} ` +
        `<span class="tag${link.label === "exact" ? "" : " grey"}">${link.label === "exact" ? "Exact match" : "Similar"}</span>` +
        (best ? `<span class="tag amber">Best price</span>` : "") + `</span>` +
        (link.title ? `<span class="title">${esc(link.title)}</span>` : "") + `</span>` +
        (link.price ? `<span class="price">${esc(link.price)}<small>check on store</small></span>` : "") +
        `<span class="visit">Visit ↗</span></a>`);
    });
    if (searches.length) {
      parts.push(`<h3>Couldn't find your product?</h3><p class="muted">SEARCH ON · ${searches.length} stores</p><div class="search-grid">`);
      for (const link of searches) parts.push(
        `<a class="search-card" target="_blank" rel="noopener sponsored" href="${esc(link.url)}">` +
        `<img src="${esc(retailerLogo(link))}" alt="${esc(link.retailer)} logo" loading="lazy">` +
        `<span>Search on ${esc(link.retailer)}</span><span class="arrow">→</span></a>`);
      parts.push(`</div>`);
    }
    if (product.buying_note) parts.push(
      `<h3>Buying note</h3><p>${esc(product.buying_note)}</p>`);
    parts.push(`<h3>Specs</h3><table class="specs">` +
      (product.brand ? `<tr><td>Brand</td><td>${esc(product.brand)}</td></tr>` : "") +
      (product.category ? `<tr><td>Category</td><td>${esc(product.category)}</td></tr>` : "") +
      `<tr><td>Search</td><td>${esc(product.search_query)}</td></tr>` +
      `<tr><td>Identified by</td><td>${esc(product.source || "caption")}</td></tr>` +
      `<tr><td>Market</td><td>India (IN)</td></tr>` +
      (product.exact_clues?.length
        ? `<tr><td>Evidence</td><td>${esc(product.exact_clues.join("; "))}</td></tr>` : "") +
      `</table></section>`);
  }
  parts.push(`<p class="disclosure">AI-generated overview, not a hands-on test.
    Affiliate disclosure: some links may earn us a commission at no extra
    cost to you. Prices and availability can change; check the retailer page
    before buying. Exact match means visible brand/model evidence or a
    catalog-verified design match; similar means a close alternative.
    Store names and logos belong to their owners.</p>`);
  return page(c, first.name || "Products from this reel", parts.join(""), 200,
    { image: result.cover_url || "", description: `${first.name || "Product"} - compare prices and buy from Indian stores.` });
}

function privacy(c) {
  const contact = c.contactEmail || `DM @${c.igHandle} on Instagram`;
  return page(c, "Privacy policy", `
    <h1>Privacy policy</h1>
    <p>${esc(c.appName)} (@${esc(c.igHandle)}) helps you find shopping links
    for products shown in public Instagram reels and posts you send us by
    direct message.</p>
    <h2>What we process</h2>
    <ul><li>The reel/post link you send, its public caption and cover image,
    used only to identify products and find retailer links.</li>
    <li>Your Instagram-scoped sender ID, used to reply to you, prevent
    duplicate replies and apply rate limits.</li></ul>
    <h2>What we store</h2>
    <p>Product results per public post (so repeat requests are fast), message
    IDs for deduplication, and hourly rate-limit counters. We do not store
    your message text beyond processing, and we never sell personal data.</p>
    <h2>Third parties</h2>
    <p>The cover image/caption may be sent to an AI vision provider and
    product search queries to a search provider, only to produce your links.
    Retailer links may contain affiliate tags.</p>
    <h2>Your choices</h2>
    <p>Stop using the service at any time. To request deletion of data linked
    to you, see <a href="/data-deletion">data deletion</a> or contact:
    ${esc(contact)}.</p>`);
}

function terms(c) {
  return page(c, "Terms", `
    <h1>Terms of use</h1>
    <p>${esc(c.appName)} finds retailer links for products that appear in
    public Instagram content you send us. Identification is AI-assisted and
    can be wrong: links are labelled exact match or similar, and you should
    verify the product, price and seller on the retailer site before buying.
    Purchases are made with the retailer, who handles payment, delivery,
    returns and support. Some links are affiliate links and may earn us a
    commission. Only send public content; do not misuse the service or exceed
    rate limits.</p>`);
}

function dataDeletion(c) {
  const contact = c.contactEmail || `DM @${c.igHandle} on Instagram`;
  return page(c, "Data deletion", `
    <h1>Data deletion</h1>
    <p>To delete data associated with your Instagram account (sender ID,
    message IDs and rate-limit records), contact us: ${esc(contact)}. Tell us
    your Instagram username and we will delete it within 30 days and confirm.
    Cached results for public posts contain no personal data and expire
    automatically.</p>`);
}

// -------------------------------------------------------------------- router
export async function handleRequest(request, env = {}, ctx = null) {
  const c = cfg(env);
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/health") return json({ ok: true, app: c.appName, handle: c.igHandle });
  if (path === "/" && request.method === "GET") return landing(c);
  if (path === "/privacy") return privacy(c);
  if (path === "/terms") return terms(c);
  if (path === "/data-deletion") return dataDeletion(c);
  if (path.startsWith("/r/") && request.method === "GET") {
    return resultPage(decodeURIComponent(path.slice(3)), c);
  }

  if (path === "/api/find" && request.method === "POST") {
    let data;
    try { data = await request.json(); } catch { return json({ error: "bad json" }, 400); }
    const target = String(data.url || "").trim();
    if (!shortcodeFromUrl(target)) {
      return json({ error: "Paste a public Instagram reel or post URL." }, 400);
    }
    try {
      return json(await processUrl(target, c, { refresh: Boolean(data.refresh) }));
    } catch (err) {
      if (err instanceof ResolveError) return json({ error: err.message }, 422);
      console.error("api/find failed:", err);
      return json({ error: "Something went wrong. Try again." }, 500);
    }
  }

  if (path === "/webhook" && request.method === "GET") {
    const p = url.searchParams;
    if (p.get("hub.mode") === "subscribe" && c.webhookVerifyToken &&
        p.get("hub.verify_token") === c.webhookVerifyToken) {
      return new Response(p.get("hub.challenge") || "", { headers: { "content-type": "text/plain" } });
    }
    return new Response("verification failed", { status: 403 });
  }

  if (path === "/webhook" && request.method === "POST") {
    const body = await request.text();
    if (c.igAppSecret) {
      if (!(await verifySignature(body, request.headers.get("x-hub-signature-256"), c.igAppSecret))) {
        return new Response("bad signature", { status: 403 });
      }
    } else if (!c.allowUnsignedWebhook) {
      console.error("IG_APP_SECRET not set; rejecting webhook");
      return new Response("not configured", { status: 503 });
    }
    let payload;
    try { payload = JSON.parse(body || "{}"); }
    catch { return new Response("bad json", { status: 400 }); }
    const kv = store(env);
    // Debug: keep last raw webhook payload (1h) to inspect attachment shapes.
    try { await kv.put("debug:last-webhook", body.slice(0, 8000), { expirationTtl: 3600 }); } catch {}
    const work = [];
    for (const event of parseWebhook(payload)) {
      if (event.messageId) {
        if (await kv.get(`msg:${event.messageId}`)) {
          console.info("duplicate message ignored", event.messageId);
          continue;
        }
        await kv.put(`msg:${event.messageId}`, event.senderId, { expirationTtl: 86400 });
      }
      work.push(handleEvent(event, c, url.origin));
    }
    const all = Promise.allSettled(work);
    if (ctx?.waitUntil) ctx.waitUntil(all); else await all;
    return json({ ok: true }); // fast ack; processing runs in waitUntil
  }

  return page(c, "Not found", "<h1>Not found</h1>", 404);
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
