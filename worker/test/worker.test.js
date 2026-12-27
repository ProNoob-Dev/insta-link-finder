import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  cfg, extractInstagramUrls, shortcodeFromUrl, cleanIgUrl, parseWebhook,
  verifySignature, isProductUrl, addAffiliate, searchLinks, labelFor,
  identifyFromCaption, composeDm, handleRequest, RETAILERS, parseBraveHtml,
  directCandidates, parseProductPage, buildButtonTemplate, searchPageRelevant, searchPageVerdict, coreQuery, cleanSearchQuery, sendProductDm, captionStoreLinks, identifyProducts, cfg as _cfg, resolveShopifyProduct,
} from "../src/index.js";

// --------------------------------------------------------------- test doubles
function mockKv() {
  const map = new Map();
  return {
    map,
    async get(k) { return map.get(k) ?? null; },
    async put(k, v) { map.set(k, v); },
  };
}
let fetchCalls;
function mockFetch(handler) {
  fetchCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    fetchCalls.push({ url: String(url), opts });
    return handler(String(url), opts);
  };
}
const jsonResp = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const SECRET = "test-app-secret";
const sign = (body) => "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
const baseEnv = () => ({
  RESULTS: mockKv(),
  WEBHOOK_VERIFY_TOKEN: "verify-me",
  IG_APP_SECRET: SECRET,
  IG_ACCESS_TOKEN: "token",
});
const dmPayload = (message) => JSON.stringify({
  entry: [{ messaging: [{ sender: { id: "user1" }, message }] }],
});
const savereelOk = () => jsonResp({
  ok: true,
  result: {
    caption: "Best neck massager for desk work",
    author: { username: "creator" },
    items: [{ href: "/api/dl?x=1", kind: "image" }],
  },
});

beforeEach(() => mockFetch(async () => jsonResp({})));

// ------------------------------------------------------------------ URL parse
test("extract/shortcode/clean strip tracking params", () => {
  const urls = extractInstagramUrls(
    "see https://www.instagram.com/reel/ABC123_-x/?igsh=zzz and https://instagram.com/p/XYZ789/");
  assert.deepEqual(urls, [
    "https://www.instagram.com/reel/ABC123_-x/",
    "https://www.instagram.com/p/XYZ789/",
  ]);
  assert.equal(shortcodeFromUrl("https://www.instagram.com/seekho_with_jai/reel/ABC123/"), "ABC123");
  assert.equal(shortcodeFromUrl("https://example.com/reel/ABC123/"), null);
  assert.equal(cleanIgUrl("https://www.instagram.com/reels/ABC123/?l=1"),
    "https://www.instagram.com/reel/ABC123/");
});

test("parseWebhook: text, share/reel/story_mention attachments, echo dropped", () => {
  const events = parseWebhook({ entry: [{ messaging: [
    { sender: { id: "1" }, message: { mid: "m1", text: "https://instagram.com/reel/AAA111/" } },
    { sender: { id: "2" }, message: { mid: "m2", attachments: [
      { type: "share", payload: { url: "https://www.instagram.com/reel/BBB222/?igsh=x" } },
      { type: "reel", payload: { url: "https://www.instagram.com/reel/CCC333/" } },
      { type: "story_mention", payload: { url: "https://www.instagram.com/p/DDD444/" } },
      { type: "image", payload: { url: "https://www.instagram.com/reel/EEE555/" } },
    ] } },
    { sender: { id: "3" }, message: { mid: "m3", is_echo: true, text: "https://instagram.com/reel/FFF666/" } },
  ] }] });
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].urls, ["https://www.instagram.com/reel/AAA111/"]);
  assert.deepEqual(events[1].urls, [
    "https://www.instagram.com/reel/BBB222/",
    "https://www.instagram.com/reel/CCC333/",
    "https://www.instagram.com/p/DDD444/",
  ]);
});

// ------------------------------------------------------------------ signature
test("verifySignature good and bad", async () => {
  assert.equal(await verifySignature("body", sign("body"), SECRET), true);
  assert.equal(await verifySignature("body", sign("other"), SECRET), false);
  assert.equal(await verifySignature("body", "", SECRET), false);
  assert.equal(await verifySignature("body", sign("body"), ""), false);
});

// ------------------------------------------------------------------ retailers
test("registry has 14 retailers incl Meesho/Shopsy; product URL filtering", () => {
  assert.equal(RETAILERS.length, 14);
  const c = cfg({});
  assert.equal(isProductUrl("https://www.amazon.in/Some-Product/dp/B012345678", c), true);
  assert.equal(isProductUrl("https://www.amazon.in/s?k=massager", c), false);
  assert.equal(isProductUrl("https://www.meesho.com/neck-massager/p/abc123", c), true);
  assert.equal(isProductUrl("https://www.meesho.com/search?q=massager", c), false);
  assert.equal(isProductUrl("https://www.shopsy.in/massager/p/itm123", c), true);
  assert.equal(isProductUrl("https://www.flipkart.com/massager/p/itm123", c), true);
  assert.equal(isProductUrl("https://www.myntra.com/shoes/nike/1234567/buy", c), true);
  assert.equal(isProductUrl("https://evil.example.com/dp/B012345678", c), false);
  assert.equal(isProductUrl("https://amazon.in.evil.com/dp/B012345678", c), false);
});

test("affiliate tagging per retailer", () => {
  const c = cfg({ AMAZON_AFFILIATE_TAG: "seekho-21", MEESHO_AFFILIATE_TAG: "seekho" });
  assert.match(addAffiliate("https://www.amazon.in/dp/B012345678", c), /tag=seekho-21/);
  assert.match(addAffiliate("https://www.meesho.com/x/p/abc123", c), /utm_source=seekho/);
  assert.equal(addAffiliate("https://www.flipkart.com/x/p/itm1", c),
    "https://www.flipkart.com/x/p/itm1");
});

test("search fallback links are labelled search, never direct", () => {
  const links = searchLinks({ search_query: "neck massager" }, cfg({}));
  assert.equal(links.length, 6);
  assert.ok(links.every((l) => l.kind === "search" && l.label === "similar"));
  assert.ok(links.some((l) => l.retailer === "Meesho"));
  assert.ok(links.some((l) => l.retailer === "Shopsy"));
});

test("exact labelling is conservative", () => {
  const strong = { name: "SiaaSoo neck massager", confidence: 0.9, exact_clues: ["logo visible"] };
  assert.equal(labelFor(strong, "SiaaSoo Neck Massager for pain relief"), "exact");
  assert.equal(labelFor(strong, "Generic back roller"), "similar");
  assert.equal(labelFor({ ...strong, confidence: 0.5 }, "SiaaSoo Neck Massager"), "similar");
  assert.equal(labelFor({ ...strong, exact_clues: [] }, "SiaaSoo Neck Massager"), "similar");
  const caption = identifyFromCaption("Best neck massager #gadgets @someone");
  assert.equal(caption[0].confidence, 0.45);
  assert.equal(labelFor(caption[0], caption[0].name), "similar");
});

test("composeDm caps links and includes result page", () => {
  const result = { products: [{ name: "Massager", links: [
    { retailer: "Amazon", kind: "direct", label: "exact", price: "₹999", url: "https://www.amazon.in/dp/B1" },
    { retailer: "Meesho", kind: "search", label: "similar", price: "", url: "https://www.meesho.com/search?q=x" },
  ] }] };
  const dm = composeDm(result, "https://x.workers.dev/r/ABC", cfg({}));
  assert.match(dm, /Amazon \(exact match\) ₹999/);
  assert.match(dm, /Meesho \(search\)/);
  assert.match(dm, /All options: https:\/\/x\.workers\.dev\/r\/ABC/);
});

// --------------------------------------------------------------------- routes
test("pages render: landing, health, privacy, terms, data-deletion", async () => {
  const env = baseEnv();
  for (const [path, needle] of [
    ["/", "seekho_with_jai"], ["/privacy", "Privacy policy"],
    ["/terms", "Terms of use"], ["/data-deletion", "Data deletion"],
  ]) {
    const resp = await handleRequest(new Request(`https://x.workers.dev${path}`), env);
    assert.equal(resp.status, 200, path);
    assert.match(await resp.text(), new RegExp(needle));
  }
  const health = await handleRequest(new Request("https://x.workers.dev/health"), env);
  assert.deepEqual(await health.json(), { ok: true, app: "Seekho With Jai", handle: "seekho_with_jai" });
  const missing = await handleRequest(new Request("https://x.workers.dev/r/NOPE"), env);
  assert.equal(missing.status, 404);
});

test("webhook GET verification good/bad", async () => {
  const env = baseEnv();
  const good = await handleRequest(new Request(
    "https://x.workers.dev/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42"), env);
  assert.equal(good.status, 200);
  assert.equal(await good.text(), "42");
  const bad = await handleRequest(new Request(
    "https://x.workers.dev/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42"), env);
  assert.equal(bad.status, 403);
});

test("webhook POST bad signature rejected; unsigned rejected when secret unset", async () => {
  const body = dmPayload({ mid: "m1", text: "hi" });
  const bad = await handleRequest(new Request("https://x.workers.dev/webhook", {
    method: "POST", body, headers: { "x-hub-signature-256": sign("nope") },
  }), baseEnv());
  assert.equal(bad.status, 403);
  const unsigned = await handleRequest(new Request("https://x.workers.dev/webhook", {
    method: "POST", body,
  }), { RESULTS: mockKv() });
  assert.equal(unsigned.status, 503);
});

test("signed webhook end-to-end: DM reply sent, duplicate ignored, result cached", async () => {
  mockFetch(async (url) => {
    if (url.includes("/api/search")) return savereelOk();
    if (url.includes("graph.instagram.com")) return jsonResp({ message_id: "sent1" });
    return new Response("<html>neck massager desk</html>", {status:200});
  });
  const env = baseEnv();
  const body = dmPayload({ mid: "m1", text: "https://www.instagram.com/reel/ABC123/?igsh=x" });
  const req = () => new Request("https://x.workers.dev/webhook", {
    method: "POST", body, headers: { "x-hub-signature-256": sign(body) },
  });
  let waited;
  const ctx = { waitUntil: (p) => { waited = p; } };
  const resp = await handleRequest(req(), env, ctx);
  assert.equal(resp.status, 200);
  await waited;
  const dmSends = () => fetchCalls.filter((f) => f.url.includes("graph.instagram.com"));
  assert.equal(dmSends().length, 2); // instant ack + product buttons
  assert.match(JSON.parse(dmSends()[0].opts.body).message.text, /Looking for this product/);
  const sentMsg = JSON.parse(dmSends()[1].opts.body).message;
  assert.equal(sentMsg.attachment.payload.template_type, "generic");
  const buttons = sentMsg.attachment.payload.elements.flatMap((e) => e.buttons);
  assert.ok(buttons.some((b) => /meesho/.test(b.url)));
  assert.ok(buttons.some((b) => b.url === "https://x.workers.dev/r/ABC123"));
  assert.ok(env.RESULTS.map.has("result:v10:ABC123"));

  await handleRequest(req(), env, ctx); // same mid again
  await waited;
  assert.equal(dmSends().length, 2, "duplicate message must not send a second DM");

  const page = await handleRequest(new Request("https://x.workers.dev/r/ABC123"), env);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Affiliate disclosure/);
});

test("api/find validates URL and returns labelled search links without keys", async () => {
  mockFetch(async (url) => url.includes("/api/search") ? savereelOk() : new Response("<html>neck massager desk</html>", {status:200}));
  const env = baseEnv();
  const bad = await handleRequest(new Request("https://x.workers.dev/api/find", {
    method: "POST", body: JSON.stringify({ url: "https://example.com/x" }),
    headers: { "content-type": "application/json" },
  }), env);
  assert.equal(bad.status, 400);
  const ok = await handleRequest(new Request("https://x.workers.dev/api/find", {
    method: "POST", body: JSON.stringify({ url: "https://www.instagram.com/reel/ABC123/" }),
    headers: { "content-type": "application/json" },
  }), env);
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(data.id, "ABC123");
  assert.ok(data.products[0].links.every((l) => l.kind === "search"));
});

test("direct links via Serper filtered to product pages, dead link dropped", async () => {
  mockFetch(async (url, opts) => {
    if (url.includes("/api/search")) return savereelOk();
    if (url.includes("serper.dev")) return jsonResp({ organic: [
      { title: "Neck Massager", link: "https://www.amazon.in/dp/B012345678", snippet: "₹1,299" },
      { title: "Search page", link: "https://www.meesho.com/search?q=x" },
      { title: "Dead", link: "https://www.shopsy.in/x/p/itm404" },
      { title: "Massager", link: "https://www.meesho.com/massager/p/abc123", snippet: "₹499" },
    ] });
    if (opts.method === "HEAD") {
      return new Response(null, { status: url.includes("itm404") ? 404 : 403 }); // 403 = unknown, keep
    }
    return jsonResp({});
  });
  const env = { ...baseEnv(), SERPER_API_KEY: "k", AMAZON_AFFILIATE_TAG: "seekho-21" };
  const resp = await handleRequest(new Request("https://x.workers.dev/api/find", {
    method: "POST", body: JSON.stringify({ url: "https://www.instagram.com/reel/ABC123/" }),
    headers: { "content-type": "application/json" },
  }), env);
  const data = await resp.json();
  const links = data.products[0].links;
  assert.deepEqual(links.slice(0, 2).map((l) => l.retailer), ["Meesho", "Amazon"]); // cheapest direct first
  assert.ok(links.slice(0, 2).every((l) => l.kind === "direct" && l.label === "similar"));
  assert.ok(links.slice(2).every((l) => l.kind === "search")); // fill, labelled
  assert.match(links[1].url, /tag=seekho-21/);
  assert.equal(links[1].price, "₹1,299");
  assert.equal(links[0].price, "₹499");
});

test("rate limit stops replies after the hourly cap", async () => {
  mockFetch(async (url) => url.includes("graph.instagram.com")
    ? jsonResp({ message_id: "s" }) : jsonResp({}));
  const env = { ...baseEnv(), RATE_LIMIT_PER_HOUR: "1" };
  const send = async (mid) => {
    const body = dmPayload({ mid, text: "hello" });
    let waited;
    await handleRequest(new Request("https://x.workers.dev/webhook", {
      method: "POST", body, headers: { "x-hub-signature-256": sign(body) },
    }), env, { waitUntil: (p) => { waited = p; } });
    await waited;
  };
  await send("r1");
  await send("r2");
  assert.equal(fetchCalls.filter((f) => f.url.includes("graph.instagram.com")).length, 1);
});

test("caption extraction: Meet Eiliko -> clean brand query, not truncated sentence", () => {
  const [p] = identifyFromCaption(
    "Meet Eiliko, your adorable little AI powered companion that talks to you! Link in bio #viral");
  assert.equal(p.brand, "Eiliko");
  assert.equal(p.search_query, "Eiliko AI companion");
  assert.equal(p.name, "Eiliko AI companion");
  assert.ok(p.exact_clues.length);
  assert.equal(labelFor(p, "eiliko smart ai companion robot"), "exact");
  assert.equal(labelFor(p, "eilik cute robot companion"), "similar"); // Eilik != Eiliko
  const [g] = identifyFromCaption("Best neck massager for desk work, comment LINK for order");
  assert.equal(g.brand, "");
  assert.match(g.search_query, /neck massager/);
  assert.doesNotMatch(g.search_query, /comment|LINK|Best/);
});

test("free Brave HTML parsing + direct candidates incl generic shop, junk rejected", () => {
  const htmlText = `
    <a href="https://bearhugs.in/products/eiliko-smart-ai-companion-robot?variant=1">Eiliko robot</a>
    <a href="https://bearhugs.in/products/eiliko-smart-ai-companion-robot?variant=2">Eiliko robot</a>
    <a href="https://bearhugs.in/products/eilik-cute-robot">Eilik robot</a>
    <a href="https://www.amazon.in/Eiliko/dp/B012345678">Eiliko on Amazon</a>
    <a href="https://www.amazon.com/dp/B0XXXX">Eiliko US</a>
    <a href="https://www.instagram.com/reel/ABC/">Eiliko reel</a>
    <a href="/a/redirect?click_url=https%3A%2F%2Fwww.flipkart.com%2Feiliko%2Fp%2Fitm1">Eiliko Flipkart</a>`;
  const product = identifyFromCaption("Meet Eiliko, your adorable little AI powered companion")[0];
  const cands = directCandidates(parseBraveHtml(htmlText), product, cfg({}));
  assert.deepEqual(cands.map((x) => x.retailer), ["bearhugs.in", "Amazon", "Flipkart"]);
  assert.equal(cands[0].url, "https://bearhugs.in/products/eiliko-smart-ai-companion-robot");
});

test("button template shape + text fallback when template rejected", async () => {
  const result = { cover_url: "https://img.example/x.jpg", products: [{ name: "Eiliko AI companion", links: [
    { retailer: "bearhugs.in", kind: "direct", label: "exact", price: "", url: "https://bearhugs.in/products/eiliko" },
    { retailer: "Amazon", kind: "search", label: "similar", price: "", url: "https://www.amazon.in/s?k=Eiliko" },
    { retailer: "Flipkart", kind: "search", label: "similar", price: "", url: "https://www.flipkart.com/search?q=Eiliko" },
    { retailer: "Meesho", kind: "search", label: "similar", price: "", url: "https://www.meesho.com/search?q=Eiliko" },
  ] }] };
  const tpl = buildButtonTemplate(result, "https://x.workers.dev/r/ABC", cfg({}));
  const els = tpl.attachment.payload.elements;
  assert.equal(els[0].title, "Great! I found this product");
  assert.match(els[0].subtitle, /Eiliko AI companion/);
  assert.equal(els[0].buttons.length, 3);
  assert.ok(els[0].buttons[0].title.length <= 20);
  assert.ok(els.flatMap((e) => e.buttons).some((b) => b.title === "All options"));
  assert.ok(els.every((e) => e.title.length <= 80 && e.buttons.every((b) => b.title.length <= 20)));

  let calls = 0;
  mockFetch(async () => (++calls === 1 ? jsonResp({ error: "no" }, 400) : jsonResp({ message_id: "s" })));
  const mode = await sendProductDm("u1", result, "https://x.workers.dev/r/ABC",
    cfg({ IG_ACCESS_TOKEN: "t", GRAPH_HOST: "graph.facebook.com" }));
  assert.equal(mode, "text");
  assert.equal(calls, 2);
  assert.match(JSON.parse(fetchCalls[1].opts.body).message.text, /bearhugs\.in \(exact match\)/);
});

test("caption official store link becomes exact direct link, tracking stripped", () => {
  const product = identifyFromCaption("Meet Eiliko, your AI companion")[0];
  const links = captionStoreLinks(
    "product link in bio https://store.energizelab.com/?ref=sceltxaj #eiliko", product);
  assert.equal(links.length, 1);
  assert.equal(links[0].url, "https://store.energizelab.com/");
  assert.equal(links[0].kind, "direct");
  assert.equal(links[0].label, "exact");
});

test("exact identification: Energize Lab Eiliko Fantasy Forest from caption", () => {
  const caption = "Meet Eiliko by @energizelab_official , your adorable little AI-powered " +
    "companion that is the cutest bag charm\nBut here is the Fantasy Forest Mystery Box! " +
    "Four characters Foxy Bunny Cubby Wooly. product link in bio https://store.energizelab.com/?ref=x";
  const [p] = identifyFromCaption(caption);
  assert.equal(p.company, "Energize Lab");
  assert.equal(p.brand, "Eiliko");
  assert.equal(p.series, "Fantasy Forest");
  assert.equal(p.name, "Energize Lab Eiliko Fantasy Forest");
  assert.equal(p.search_query, "Energize Lab Eiliko Fantasy Forest");
  // plural slug eilikos accepted, sibling product eilik rejected
  const cands = directCandidates([
    { title: "", url: "https://store.energizelab.com/products/eilikos-spinkit-iv-fantasy-forest", price: "" },
    { title: "", url: "https://store.energizelab.com/products/eilik-blue", price: "" },
  ], p, cfg({}));
  assert.deepEqual(cands.map((x) => x.url),
    ["https://store.energizelab.com/products/eilikos-spinkit-iv-fantasy-forest"]);
  assert.equal(labelFor(p, "eilikos spinkit iv fantasy forest"), "exact");
});

test("shopify suggest resolves exact Fantasy Forest product page", async () => {
  mockFetch(async () => jsonResp({ resources: { results: { products: [
    { title: "Eiliko's SpinKit IV - Fantasy Forest", handle: "eilikos-spinkit-iv-fantasy-forest", price: "89.90" },
    { title: "Eilik Blue", handle: "eilik-blue", price: "139.99" },
  ] } } }));
  const product = identifyFromCaption(
    "Meet Eiliko by @energizelab_official Fantasy Forest Mystery Box https://store.energizelab.com/")[0];
  const link = await resolveShopifyProduct(
    { retailer: "store.energizelab.com", url: "https://store.energizelab.com/" }, product);
  assert.equal(link.url, "https://store.energizelab.com/products/eilikos-spinkit-iv-fantasy-forest");
  assert.equal(link.label, "exact");
  assert.match(fetchCalls[0].url, /suggest\.json/);
});

test("search validation: no-result and unrelated pages rejected", () => {
  const p = { name: "Magnetic Fridge Organiser", brand: "", search_query: "magnetic fridge organiser" };
  assert.equal(searchPageRelevant("<html>No results for your search query. Try checking your spelling. women heels sandals</html>", p), false);
  assert.equal(searchPageRelevant("<html>women heels sandals shoes</html>", p), false);
  assert.equal(searchPageRelevant("<html>magnetic fridge organiser shelf</html>", p), true);
  assert.equal(cleanSearchQuery("Buy best Magnetic Fridge Organiser online India price"), "Magnetic Fridge Organiser");
});

test("captionless reel: Workers AI vision identifies magnetic fridge organiser", async () => {
  mockFetch(async () => new Response(new Uint8Array(2000), {status:200, headers:{"content-type":"image/jpeg"}}));
  const c = cfg({}); c.ai = { run: async () => ({ response: JSON.stringify({products:[{name:"Magnetic Fridge Organiser",brand:"",search_query:"magnetic fridge organiser shelf",confidence:0.6,exact_clues:["fridge side shelf"]}]}) }) };
  const out = await identifyProducts({caption:"Girls are gonna love this", coverUrl:"https://img.example/x.jpg"}, c);
  assert.equal(out[0].name, "Magnetic Fridge Organiser");
  assert.equal(out[0].source, "workers-ai-vision");
});

test("validation balance: bot-wall unknown kept, definite none dropped, core query", () => {
  const p = { name: "Magnetic Fridge Organiser", brand: "", search_query: "magnetic fridge organiser shelf rack" };
  assert.equal(searchPageVerdict("<html>captcha verify you are human</html>", p), "unknown");
  assert.equal(searchPageVerdict("<html>No results for your search query</html>", p), "none");
  assert.equal(searchPageVerdict("<html>women heels</html>", p), "unknown"); // JS shell, not proof
  assert.equal(searchPageVerdict("<html>no results for template magnetic fridge organiser</html>", p), "relevant");
  assert.equal(searchPageVerdict("<html>No results for your search query women heels</html>", p), "none");
  assert.equal(coreQuery(p), "magnetic fridge organiser shelf");
  assert.equal(coreQuery({brand:"Eiliko", search_query:"Energize Lab Eiliko Fantasy Forest"}),
    "Eiliko Energize Lab Fantasy");
});

test("magnetic fridge direct candidates from scoped search, synonyms match", () => {
  const p = { name: "Magnetic Fridge Organiser", brand: "", search_query: "magnetic fridge organiser" };
  const cands = directCandidates([
    { title: "", url: "https://www.amazon.in/Allkartz-Magnetic-Refrigerator-Organizer/dp/B0CR1RMPXK", price: "" },
    { title: "", url: "https://www.flipkart.com/lifekrafts-magnetic-storage-organizer-refrigerator/p/itm72b2c91128885", price: "" },
    { title: "", url: "https://www.amazon.in/women-heels-sandals/dp/B0XXXXXXX1", price: "" },
  ], p, cfg({}));
  assert.deepEqual(cands.map((x) => x.retailer), ["Amazon", "Flipkart"]);
});

test("general gate: hook captions never become products", () => {
  assert.deepEqual(identifyFromCaption("Every girl needs this 😳"), []);
  assert.deepEqual(identifyFromCaption("Girls are gonna love this"), []);
  assert.deepEqual(identifyFromCaption("Send me the reel in my DMs for the link"), []);
  assert.deepEqual(identifyFromCaption("Hide this from your girl"), []);
  assert.deepEqual(identifyFromCaption(""), []);
  // Category evidence deeper in caption/hashtags wins over hook line
  const [mp3] = identifyFromCaption(
    "Every girl needs this 😳\n\nThis viral budget ipod is the best mp3 players ever 💯\n\n#spotify #ipod #mp3player #gadgets");
  assert.equal(mp3.name, "MP3 Player");
  assert.equal(mp3.search_query, "mp3 player");
  assert.doesNotMatch(mp3.search_query, /girl|needs/i);
});

test("vision gate: guessed Apple brand stripped, yellow MP3 player kept", async () => {
  const { validateVisionProducts } = await import("../src/index.js");
  const out = validateVisionProducts([{
    name: "iPod Classic", brand: "Apple", search_query: "Apple iPod Classic yellow",
    confidence: 0.8, exact_clues: ["iPod", "Classic", "Apple"], source: "workers-ai-vision",
  }], "Every girl needs this. best mp3 players ever");
  assert.equal(out.length, 1);
  assert.equal(out[0].brand, "");
  assert.ok(out[0].confidence <= 0.55);
  assert.doesNotMatch(out[0].search_query, /apple/i);
  assert.match(out[0].search_query, /mp3 player|ipod/i);
  // Hook junk and uncertain vision rejected entirely
  assert.deepEqual(validateVisionProducts([{
    name: "Every girl needs", brand: "", search_query: "every girl needs",
    confidence: 0.9, exact_clues: [],
  }], "Every girl needs this"), []);
  assert.deepEqual(validateVisionProducts([{
    name: "Magnetic Fridge Organiser", brand: "", search_query: "magnetic fridge organiser",
    confidence: 0.2, exact_clues: [],
  }], ""), []);
});

test("vision licence throw: agree then retry identifies Innioasis-style player", async () => {
  mockFetch(async () => new Response(new Uint8Array(2000), {status:200, headers:{"content-type":"image/jpeg"}}));
  const c = cfg({}); let calls = 0;
  c.ai = { run: async (model, input) => {
    calls++;
    if (input.prompt === "agree") return { response: "agreed" };
    if (calls === 1) throw new Error("Model Agreement: you must submit the prompt 'agree' to the licence");
    return { response: JSON.stringify({products:[{
      name:"Yellow MP3 Player with Click Wheel", brand:"",
      search_query:"yellow mp3 player click wheel", confidence:0.65,
      exact_clues:["yellow player with click wheel"]}]}) };
  } };
  const out = await identifyProducts(
    {caption:"Every girl needs this. best mp3 players ever", coverUrl:"https://img.example/x.jpg"}, c);
  assert.equal(out[0].name, "Yellow MP3 Player with Click Wheel");
  assert.equal(out[0].source, "workers-ai-vision");
});

test("uncertain vision + hook caption: no junk product", async () => {
  mockFetch(async () => new Response(new Uint8Array(2000), {status:200, headers:{"content-type":"image/jpeg"}}));
  const c = cfg({});
  c.ai = { run: async () => ({ response: JSON.stringify({products:[]}) }) };
  const out = await identifyProducts(
    {caption:"Every girl needs this", coverUrl:"https://img.example/x.jpg"}, c);
  assert.deepEqual(out, []);
});

test("gemini vision runs first and recognised-design brand survives gate", async () => {
  const img = new Uint8Array(2000).fill(7);
  mockFetch(async (url) => {
    if (url.includes("generativelanguage.googleapis.com")) {
      return jsonResp({ candidates: [{ content: { parts: [{ text: JSON.stringify({
        products: [{ name: "Innioasis Y1 MP3 Player", brand: "Innioasis",
          search_query: "Innioasis Y1 MP3 player", confidence: 0.72,
          exact_clues: ["recognised design: Innioasis Y1"] }],
      }) }] } }] });
    }
    return new Response(img, { status: 200, headers: { "content-type": "image/jpeg" } });
  });
  const c = cfg({ GEMINI_API_KEY: "test-key", AI: { run: async () => { throw new Error("cf should not run"); } } });
  const products = await identifyProducts(
    { caption: "Every girl needs this", coverUrl: "https://img.example/cover.jpg", imageUrls: [] }, c);
  assert.equal(products[0].name, "Innioasis Y1 MP3 Player");
  assert.equal(products[0].source, "gemini-vision");
  assert.ok(fetchCalls.some((f) => f.url.includes("gemini-3.5-flash-lite:generateContent")));
});

test("niche stores: spiderman compound, Etsy listing, STL junk rejected, price parse", () => {
  const p = { name: "Spider-Man magnetic fidget", brand: "", search_query: "Spider Man magnetic fidget flip toy" };
  const cands = directCandidates([
    { title: "", url: "https://tork3d.in/product/6-spiderman-magnetic-fidget", price: "" },
    { title: "", url: "https://www.etsy.com/in-en/listing/4531824855/spider-man-and-web-magnetic-fidget", price: "" },
    { title: "", url: "https://www.etsy.com/in-en/listing/748578164/chibi-spider-man-stl-files-3d", price: "" },
    { title: "", url: "https://quirkyneeds.com/products/spiderman-magnetic-fidget-toy", price: "" },
    { title: "", url: "https://www.flipkart.com/marvel-spiderman-fidget-spinner/p/itm1", price: "" },
  ], p, cfg({}));
  assert.deepEqual(cands.map((x) => x.retailer).sort(),
    ["Etsy", "quirkyneeds.com", "tork3d.in"]);
  const info = parseProductPage(
    `<meta property="og:title" content="Spiderman Magnetic Fidget">` +
    `<meta property="og:image" content="https://img.example/a.jpg">` +
    `<meta property="product:price:amount" content="349.00">`);
  assert.equal(info.price, "₹349");
  assert.equal(info.image, "https://img.example/a.jpg");
});

test("panda night light: silicone lamp synonym finds direct stores", async () => {
  const { freeSearchQueries, retailerLogo } = await import("../src/index.js");
  const p = { name: "Panda Night Light", brand: "", search_query: "panda night light" };
  assert.ok(freeSearchQueries(p.search_query, p).some((q) => q.includes("silicone lamp")));
  const cands = directCandidates([
    { title: "", url: "https://www.amazon.in/Silicone-Panda-Lamp/dp/B0PANDA123", price: "" },
    { title: "", url: "https://quirkyneeds.com/products/silicone-panda-lamp", price: "" },
    { title: "", url: "https://www.flipkart.com/panda-soft-toy/p/itm9", price: "" },
  ], p, cfg({}));
  assert.deepEqual(cands.map((x) => x.retailer).sort(), ["Amazon", "quirkyneeds.com"]);
  assert.match(retailerLogo({ retailer: "Amazon", url: "https://www.amazon.in/dp/x" }), /domain=amazon\.in/);
  assert.match(retailerLogo({ retailer: "tork3d.in", url: "https://tork3d.in/product/x" }), /domain=tork3d\.in/);
});

test("fallback product gets overview/features/buying resources", async () => {
  const { enrichProductResources } = await import("../src/index.js");
  const prod = enrichProductResources({ name: "Wireless Earbuds With Flower Decorations",
    brand: "OberaiMobile", search_query: "OberaiMobile wireless earbuds flower decorations",
    source: "workers-ai-vision", exact_clues: ["caption names OberaiMobile"],
    links: [{ kind: "search", retailer: "Amazon", url: "https://www.amazon.in/s?k=x" }] });
  assert.match(prod.overview, /Wireless Earbuds/);
  assert.ok(prod.features.length >= 2);
  assert.match(prod.buying_note, /Check the design/);
  assert.ok(prod.category);
  assert.equal(coreQuery(prod), "OberaiMobile wireless earbuds flower");
});
