"""LinkKaro-style Instagram DM product-link finder (original implementation).

Flow: user DMs a public reel/post to the professional account -> Meta webhook
-> resolve media (SaveReel) -> frames + caption -> vision model identifies
products -> web search filtered to retailer product pages -> DM reply with
direct links + a result page. Everything configurable via env; see README.
"""
import base64
import hashlib
import hmac
import html
import json
import logging
import os
import re
import sqlite3
import subprocess
import tempfile
import time
import urllib.parse
from dataclasses import dataclass, field

import httpx
from fastapi import BackgroundTasks, FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse

log = logging.getLogger("linkkaro")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


# Retailer registry: name, domains, product-URL path pattern (direct pages
# only), search-URL template ({q}=url-encoded query, {q_dash}=dash query),
# affiliate query param. Affiliate tag value comes from <NAME>_AFFILIATE_TAG.
# Enable a subset / reorder with RETAILERS="Amazon,Meesho,Shopsy".
RETAILER_REGISTRY = [
    {"name": "Amazon", "domains": ["amazon.in"], "product": r"/dp/|/gp/product/",
     "search": "https://www.amazon.in/s?k={q}", "affiliate_param": "tag"},
    {"name": "Flipkart", "domains": ["flipkart.com"], "product": r"/p/",
     "search": "https://www.flipkart.com/search?q={q}", "affiliate_param": "affid"},
    {"name": "Meesho", "domains": ["meesho.com"], "product": r"/p/[a-z0-9]+",
     "search": "https://www.meesho.com/search?q={q}", "affiliate_param": "utm_source"},
    {"name": "Shopsy", "domains": ["shopsy.in"], "product": r"/p/",
     "search": "https://www.shopsy.in/search?q={q}", "affiliate_param": "affid"},
    {"name": "Myntra", "domains": ["myntra.com"], "product": r"/buy$|/\d{5,}(?:/|$)",
     "search": "https://www.myntra.com/{q_dash}", "affiliate_param": "utm_source"},
    {"name": "AJIO", "domains": ["ajio.com"], "product": r"/p/\d+",
     "search": "https://www.ajio.com/search/?text={q}", "affiliate_param": "utm_source"},
    {"name": "Nykaa", "domains": ["nykaa.com", "nykaafashion.com"], "product": r"/p/\d+",
     "search": "https://www.nykaa.com/search/result/?q={q}", "affiliate_param": "utm_source"},
    {"name": "Tata CLiQ", "domains": ["tatacliq.com"], "product": r"/p-[a-z0-9]+",
     "search": "https://www.tatacliq.com/search/?searchCategory=all&text={q}",
     "affiliate_param": "utm_source"},
    {"name": "Snapdeal", "domains": ["snapdeal.com"], "product": r"^/product/",
     "search": "https://www.snapdeal.com/search?keyword={q}", "affiliate_param": "utm_source"},
    {"name": "JioMart", "domains": ["jiomart.com"], "product": r"^/p/",
     "search": "https://www.jiomart.com/search/{q}", "affiliate_param": "utm_source"},
    {"name": "Croma", "domains": ["croma.com"], "product": r"/p/\d+",
     "search": "https://www.croma.com/searchB?q={q}", "affiliate_param": "utm_source"},
    {"name": "Reliance Digital", "domains": ["reliancedigital.in"], "product": r"/p/\d+",
     "search": "https://www.reliancedigital.in/search?q={q}", "affiliate_param": "utm_source"},
]


def affiliate_env_name(retailer_name: str) -> str:
    return re.sub(r"[^A-Z0-9]+", "_", retailer_name.upper()).strip("_") + "_AFFILIATE_TAG"


@dataclass
class Config:
    app_name: str = "Seekho With Jai"
    ig_handle: str = "seekho_with_jai"
    public_base_url: str = ""
    contact_email: str = ""
    db_path: str = "linkkaro.db"
    cache_ttl_hours: float = 72
    rate_limit_per_hour: int = 10
    # Reel resolver (same SaveReel worker WA-BOT uses; WA-BOT itself untouched)
    savereel_url: str = "https://savereel.genuinetv.workers.dev"
    # Vision (any OpenAI-compatible endpoint)
    vision_api_key: str = ""
    vision_base_url: str = "https://api.openai.com/v1"
    vision_model: str = "gpt-4o-mini"
    # Web search (either key enables direct product links)
    serper_api_key: str = ""
    brave_search_api_key: str = ""
    # Affiliate tags per retailer name (optional), from <NAME>_AFFILIATE_TAG
    affiliate_tags: dict = field(default_factory=dict)
    retailers: list = field(default_factory=list)  # enabled names; [] = all
    max_links_per_product: int = 8
    dm_max_links: int = 4
    # Instagram / Meta
    ig_access_token: str = ""
    ig_user_id: str = "me"
    graph_host: str = "graph.instagram.com"
    graph_api_version: str = "v21.0"
    ig_app_secret: str = ""
    webhook_verify_token: str = ""
    allow_unsigned_webhook: bool = False


def load_config() -> Config:
    env = os.environ
    return Config(
        app_name=env.get("APP_NAME", "Seekho With Jai"),
        ig_handle=env.get("IG_HANDLE", "seekho_with_jai").lstrip("@"),
        public_base_url=env.get("PUBLIC_BASE_URL", "").rstrip("/"),
        contact_email=env.get("CONTACT_EMAIL", ""),
        db_path=env.get("DB_PATH", "linkkaro.db"),
        cache_ttl_hours=float(env.get("CACHE_TTL_HOURS", "72")),
        rate_limit_per_hour=int(env.get("RATE_LIMIT_PER_HOUR", "10")),
        savereel_url=env.get("SAVEREEL_URL", "https://savereel.genuinetv.workers.dev").rstrip("/"),
        vision_api_key=env.get("VISION_API_KEY", ""),
        vision_base_url=env.get("VISION_BASE_URL", "https://api.openai.com/v1").rstrip("/"),
        vision_model=env.get("VISION_MODEL", "gpt-4o-mini"),
        serper_api_key=env.get("SERPER_API_KEY", ""),
        brave_search_api_key=env.get("BRAVE_SEARCH_API_KEY", ""),
        affiliate_tags={
            r["name"]: env.get(affiliate_env_name(r["name"]), "")
            for r in RETAILER_REGISTRY
            if env.get(affiliate_env_name(r["name"]))
        },
        retailers=[s.strip() for s in env.get("RETAILERS", "").split(",") if s.strip()],
        max_links_per_product=int(env.get("MAX_LINKS_PER_PRODUCT", "8")),
        dm_max_links=int(env.get("DM_MAX_LINKS", "4")),
        ig_access_token=env.get("IG_ACCESS_TOKEN", ""),
        ig_user_id=env.get("IG_USER_ID", "me"),
        graph_host=env.get("GRAPH_HOST", "graph.instagram.com"),
        graph_api_version=env.get("GRAPH_API_VERSION", "v21.0"),
        ig_app_secret=env.get("IG_APP_SECRET", ""),
        webhook_verify_token=env.get("WEBHOOK_VERIFY_TOKEN", ""),
        allow_unsigned_webhook=env.get("ALLOW_UNSIGNED_WEBHOOK", "") == "1",
    )


cfg = load_config()
app = FastAPI(title=cfg.app_name)

# ---------------------------------------------------------------- storage

def db() -> sqlite3.Connection:
    conn = sqlite3.connect(cfg.db_path)
    conn.row_factory = sqlite3.Row
    conn.execute(
        "CREATE TABLE IF NOT EXISTS results ("
        " shortcode TEXT PRIMARY KEY, source_url TEXT, caption TEXT,"
        " author TEXT, products_json TEXT, created_at REAL)"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS processed_messages ("
        " message_id TEXT PRIMARY KEY, sender_id TEXT, created_at REAL)"
    )
    conn.commit()
    return conn


def claim_message(message_id: str, sender_id: str) -> bool:
    """True if this message id is new (dedupe)."""
    if not message_id:
        return True
    conn = db()
    try:
        conn.execute(
            "INSERT INTO processed_messages VALUES (?,?,?)",
            (message_id, sender_id, time.time()),
        )
        conn.commit()
        return True
    except sqlite3.IntegrityError:
        return False
    finally:
        conn.close()


def recent_message_count(sender_id: str, window_seconds: int = 3600) -> int:
    conn = db()
    try:
        row = conn.execute(
            "SELECT COUNT(*) c FROM processed_messages WHERE sender_id=? AND created_at>?",
            (sender_id, time.time() - window_seconds),
        ).fetchone()
        return row["c"]
    finally:
        conn.close()


def cache_get(shortcode: str):
    conn = db()
    try:
        row = conn.execute("SELECT * FROM results WHERE shortcode=?", (shortcode,)).fetchone()
    finally:
        conn.close()
    if not row:
        return None
    if time.time() - row["created_at"] > cfg.cache_ttl_hours * 3600:
        return None
    return {
        "id": row["shortcode"],
        "source_url": row["source_url"],
        "caption": row["caption"],
        "author": row["author"],
        "products": json.loads(row["products_json"]),
        "cached": True,
    }


def cache_put(result: dict) -> None:
    conn = db()
    try:
        conn.execute(
            "INSERT OR REPLACE INTO results VALUES (?,?,?,?,?,?)",
            (
                result["id"],
                result["source_url"],
                result.get("caption", ""),
                result.get("author", ""),
                json.dumps(result["products"]),
                time.time(),
            ),
        )
        conn.commit()
    finally:
        conn.close()

# ------------------------------------------------------- URL / payload parsing

IG_URL_RE = re.compile(
    r"https?://(?:www\.)?instagram\.com/(?:[\w.]+/)?(reel|reels|p|tv)/([A-Za-z0-9_-]+)",
    re.IGNORECASE,
)


def extract_instagram_urls(text: str) -> list[str]:
    if not text:
        return []
    return [clean_ig_url(m.group(0)) for m in IG_URL_RE.finditer(text)]


def shortcode_from_url(url: str):
    m = IG_URL_RE.search(url or "")
    return m.group(2) if m else None


def clean_ig_url(url: str) -> str:
    """Canonical URL without tracking params (SaveReel returns only a
    thumbnail when tracking params are present — same lesson as WA-BOT)."""
    m = IG_URL_RE.search(url or "")
    if not m:
        return url
    kind = "reel" if m.group(1).lower() in ("reel", "reels") else m.group(1).lower()
    return f"https://www.instagram.com/{kind}/{m.group(2)}/"


ATTACHMENT_TYPES_WITH_URL = {"share", "reel", "story_mention", "post", "link"}


def parse_webhook(payload: dict) -> list[dict]:
    """Meta messaging webhook -> [{sender_id, message_id, urls, text}].
    Echoes (our own sent messages) are dropped."""
    events = []
    for entry in payload.get("entry", []) or []:
        for key in ("messaging", "standby"):
            for item in entry.get(key, []) or []:
                message = item.get("message") or {}
                if message.get("is_echo"):
                    continue
                sender_id = str((item.get("sender") or {}).get("id", ""))
                text = message.get("text", "") or ""
                urls = extract_instagram_urls(text)
                for att in message.get("attachments", []) or []:
                    if att.get("type") not in ATTACHMENT_TYPES_WITH_URL:
                        continue
                    att_payload = att.get("payload") or {}
                    for candidate in (att_payload.get("url"), att_payload.get("title")):
                        if candidate:
                            urls.extend(extract_instagram_urls(str(candidate)))
                # de-dupe, keep order
                urls = list(dict.fromkeys(urls))
                events.append(
                    {
                        "sender_id": sender_id,
                        "message_id": message.get("mid", ""),
                        "text": text,
                        "urls": urls,
                    }
                )
    return events


def verify_signature(body: bytes, header: str, secret: str) -> bool:
    if not secret or not header or not header.startswith("sha256="):
        return False
    expected = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, header[len("sha256="):])

# ------------------------------------------------------------- reel resolver

class ResolveError(Exception):
    pass


def resolve_reel(url: str) -> dict:
    """Public reel/post -> {caption, author, media:[{url, kind}]} via SaveReel."""
    clean = clean_ig_url(url)
    try:
        resp = httpx.post(
            f"{cfg.savereel_url}/api/search",
            data={"q": clean},
            headers={"accept": "application/json"},
            timeout=20,
        )
        body = resp.json()
    except Exception as exc:
        raise ResolveError(f"resolver unreachable: {exc}") from exc
    if not body.get("ok"):
        raise ResolveError(body.get("message") or f"resolver answered {resp.status_code}")
    result = body.get("result") or {}
    media = []
    for item in result.get("items") or []:
        if item.get("href") and item.get("kind") in ("video", "image"):
            media.append(
                {"url": urllib.parse.urljoin(cfg.savereel_url + "/", item["href"]),
                 "kind": item["kind"]}
            )
    if not media:
        raise ResolveError("no media found (post may be private or deleted)")
    author = (result.get("author") or {}).get("username", "")
    return {"caption": result.get("caption", "") or "", "author": author, "media": media}


def _download(url: str, dest: str, max_bytes: int = 60 * 1024 * 1024) -> None:
    with httpx.stream("GET", url, timeout=60, follow_redirects=True) as resp:
        resp.raise_for_status()
        size = 0
        with open(dest, "wb") as fh:
            for chunk in resp.iter_bytes(65536):
                size += len(chunk)
                if size > max_bytes:
                    raise ResolveError("media too large")
                fh.write(chunk)


def extract_frames(media: list[dict], tmpdir: str, count: int = 4) -> list[str]:
    """Download first video (or image) and return frame file paths."""
    video = next((m for m in media if m["kind"] == "video"), None)
    if video is None:
        image = media[0]
        path = os.path.join(tmpdir, "frame0.jpg")
        _download(image["url"], path)
        return [path]
    video_path = os.path.join(tmpdir, "media.mp4")
    _download(video["url"], video_path)
    duration = 0.0
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "csv=p=0", video_path],
            capture_output=True, text=True, timeout=20,
        )
        duration = float(out.stdout.strip() or 0)
    except Exception:
        pass
    frames = []
    fractions = [0.1, 0.35, 0.6, 0.85][:count] if duration > 1 else [0.0]
    for i, frac in enumerate(fractions):
        path = os.path.join(tmpdir, f"frame{i}.jpg")
        cmd = ["ffmpeg", "-y", "-v", "error"]
        if duration > 1:
            cmd += ["-ss", str(duration * frac)]
        cmd += ["-i", video_path, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", path]
        try:
            subprocess.run(cmd, check=True, timeout=30, capture_output=True)
            if os.path.exists(path) and os.path.getsize(path) > 0:
                frames.append(path)
        except Exception as exc:
            log.warning("frame extract failed: %s", exc)
    if not frames:
        raise ResolveError("could not extract frames from video")
    return frames

# ------------------------------------------------------ product identification

VISION_PROMPT = (
    "You identify purchasable products shown in social-media reel frames. "
    "Reply with JSON only, no markdown: "
    '{"products":[{"name":"...","brand":"...","search_query":"...",'
    '"confidence":0.0,"exact_clues":["..."]}]}. '
    "Rules: max 4 products; only name a brand or model if it is visible in a "
    "frame (logo/text) or stated in the caption, and list that evidence in "
    "exact_clues; otherwise describe the generic product and keep confidence "
    "low. search_query is what a shopper would type on Amazon India. "
    "If no purchasable product is visible, return {\"products\":[]}."
)


def identify_with_vision(frame_paths: list[str], caption: str) -> list[dict]:
    content = [{"type": "text",
                "text": f"Caption: {caption[:1000] or '(none)'}\nIdentify the products."}]
    for path in frame_paths:
        with open(path, "rb") as fh:
            b64 = base64.b64encode(fh.read()).decode()
        content.append({"type": "image_url",
                        "image_url": {"url": f"data:image/jpeg;base64,{b64}"}})
    resp = httpx.post(
        f"{cfg.vision_base_url}/chat/completions",
        headers={"Authorization": f"Bearer {cfg.vision_api_key}"},
        json={
            "model": cfg.vision_model,
            "messages": [
                {"role": "system", "content": VISION_PROMPT},
                {"role": "user", "content": content},
            ],
            "temperature": 0.1,
        },
        timeout=60,
    )
    resp.raise_for_status()
    text = resp.json()["choices"][0]["message"]["content"]
    text = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.MULTILINE).strip()
    data = json.loads(text)
    products = []
    for p in (data.get("products") or [])[:4]:
        if not p.get("name"):
            continue
        products.append(
            {
                "name": str(p["name"])[:120],
                "brand": str(p.get("brand", ""))[:60],
                "search_query": str(p.get("search_query") or p["name"])[:120],
                "confidence": max(0.0, min(1.0, float(p.get("confidence", 0.3)))),
                "exact_clues": [str(c)[:120] for c in (p.get("exact_clues") or [])][:5],
                "source": "vision",
            }
        )
    return products


def identify_from_caption(caption: str) -> list[dict]:
    """Fallback when no vision key: caption keywords, low confidence, honest."""
    cleaned = re.sub(r"https?://\S+|#\w+|@[\w.]+", " ", caption or "")
    cleaned = re.sub(r"[^A-Za-z0-9 ]+", " ", cleaned)
    words = [w for w in cleaned.split() if len(w) > 2]
    if len(words) < 2:
        return []
    query = " ".join(words[:8])
    return [{
        "name": query,
        "brand": "",
        "search_query": query,
        "confidence": 0.2,
        "exact_clues": [],
        "source": "caption",
    }]


def identify_products(frame_paths: list[str], caption: str) -> list[dict]:
    if cfg.vision_api_key:
        try:
            return identify_with_vision(frame_paths, caption)
        except Exception as exc:
            log.warning("vision failed, caption fallback: %s", exc)
    return identify_from_caption(caption)

# ------------------------------------------------------------ retailer links

def enabled_retailers() -> list[dict]:
    if not cfg.retailers:
        return RETAILER_REGISTRY
    by_name = {r["name"].lower(): r for r in RETAILER_REGISTRY}
    return [by_name[n.lower()] for n in cfg.retailers if n.lower() in by_name]


def retailer_entry(url: str):
    host = urllib.parse.urlparse(url).netloc.lower()
    for entry in RETAILER_REGISTRY:
        if any(host == d or host.endswith("." + d) for d in entry["domains"]):
            return entry
    return None


def retailer_of(url: str):
    entry = retailer_entry(url)
    return entry["name"] if entry else None


def is_product_url(url: str) -> bool:
    """Direct product page on an enabled retailer, not search/category/home."""
    entry = retailer_entry(url)
    if not entry or entry not in enabled_retailers():
        return False
    path = urllib.parse.urlparse(url).path.lower()
    return bool(re.search(entry["product"], path))


def add_affiliate(url: str) -> str:
    entry = retailer_entry(url)
    if not entry:
        return url
    value = cfg.affiliate_tags.get(entry["name"], "")
    if not value:
        return url
    parts = urllib.parse.urlparse(url)
    query = dict(urllib.parse.parse_qsl(parts.query))
    query[entry["affiliate_param"]] = value
    return urllib.parse.urlunparse(parts._replace(query=urllib.parse.urlencode(query)))


def search_links(product: dict, limit: int = 6) -> list[dict]:
    """Honest fallback: retailer search pages, labelled as search links."""
    q = urllib.parse.quote_plus(product["search_query"])
    q_dash = urllib.parse.quote(
        re.sub(r"[^a-z0-9]+", "-", product["search_query"].lower()).strip("-"))
    return [
        {"retailer": entry["name"],
         "url": add_affiliate(entry["search"].format(q=q, q_dash=q_dash)),
         "kind": "search", "label": "similar", "title": "", "price": ""}
        for entry in enabled_retailers()[:limit]
    ]


def web_search(query: str) -> list[dict]:
    """[{title, url}] from Serper or Brave; [] when no key configured."""
    sites = " OR ".join(f"site:{d}" for e in enabled_retailers() for d in e["domains"])
    scoped = f"{query} ({sites})"
    try:
        if cfg.serper_api_key:
            resp = httpx.post(
                "https://google.serper.dev/search",
                headers={"X-API-KEY": cfg.serper_api_key},
                json={"q": scoped, "num": 20, "gl": "in"},
                timeout=20,
            )
            resp.raise_for_status()
            return [{"title": r.get("title", ""), "url": r.get("link", "")}
                    for r in resp.json().get("organic", [])]
        if cfg.brave_search_api_key:
            resp = httpx.get(
                "https://api.search.brave.com/res/v1/web/search",
                headers={"X-Subscription-Token": cfg.brave_search_api_key},
                params={"q": scoped, "count": 20, "country": "IN"},
                timeout=20,
            )
            resp.raise_for_status()
            return [{"title": r.get("title", ""), "url": r.get("url", "")}
                    for r in resp.json().get("web", {}).get("results", [])]
    except Exception as exc:
        log.warning("web search failed: %s", exc)
    return []


def check_link(url: str) -> bool:
    """False only on a definite dead signal (404/410). 403/timeout = unknown,
    keep the link (retailers often block bots)."""
    try:
        resp = httpx.head(url, timeout=6, follow_redirects=True,
                          headers={"User-Agent": "Mozilla/5.0"})
        return resp.status_code not in (404, 410)
    except Exception:
        return True


def page_meta(url: str) -> dict:
    """Best-effort og:title + price from the product page."""
    meta = {"title": "", "price": ""}
    try:
        with httpx.stream("GET", url, timeout=8, follow_redirects=True,
                          headers={"User-Agent": "Mozilla/5.0"}) as resp:
            if resp.status_code != 200:
                return meta
            chunk = b""
            for part in resp.iter_bytes(65536):
                chunk += part
                if len(chunk) > 300_000:
                    break
        text = chunk.decode("utf-8", "ignore")
        m = re.search(r'property="og:title"[^>]*content="([^"]+)"', text) or \
            re.search(r'content="([^"]+)"[^>]*property="og:title"', text)
        if m:
            meta["title"] = html.unescape(m.group(1))[:140]
        m = re.search(r'property="product:price:amount"[^>]*content="([\d.,]+)"', text)
        if m:
            meta["price"] = "₹" + m.group(1)
    except Exception:
        pass
    return meta


def label_for(product: dict, title: str) -> str:
    """Exact only with strong evidence: high vision confidence, visible
    clues, and the retailer title actually matching the product name."""
    if product.get("confidence", 0) < 0.75 or not product.get("exact_clues"):
        return "similar"
    name_tokens = {w for w in re.findall(r"[a-z0-9]+", product["name"].lower()) if len(w) > 2}
    title_tokens = set(re.findall(r"[a-z0-9]+", (title or "").lower()))
    if name_tokens and len(name_tokens & title_tokens) / len(name_tokens) >= 0.6:
        return "exact"
    return "similar"


def find_links(product: dict) -> list[dict]:
    if not (cfg.serper_api_key or cfg.brave_search_api_key):
        return search_links(product)
    results = [r for r in web_search(product["search_query"]) if is_product_url(r["url"])]
    links, seen_retailers = [], set()
    for r in results:
        retailer = retailer_of(r["url"])
        if retailer in seen_retailers:
            continue
        if not check_link(r["url"]):
            continue
        meta = page_meta(r["url"])
        title = meta["title"] or r["title"]
        links.append({
            "retailer": retailer,
            "url": add_affiliate(r["url"]),
            "kind": "direct",
            "label": label_for(product, title),
            "title": title,
            "price": meta["price"],
        })
        seen_retailers.add(retailer)
        if len(links) >= cfg.max_links_per_product:
            break
    return links or search_links(product)

# ------------------------------------------------------------------ pipeline

def process_url(url: str, refresh: bool = False) -> dict:
    shortcode = shortcode_from_url(url)
    if not shortcode:
        raise ResolveError("not an Instagram reel/post URL")
    if not refresh:
        cached = cache_get(shortcode)
        if cached:
            return cached
    resolved = resolve_reel(url)
    with tempfile.TemporaryDirectory() as tmpdir:
        frames = extract_frames(resolved["media"], tmpdir)
        products = identify_products(frames, resolved["caption"])
    if not products:
        raise ResolveError("no product spotted in this reel")
    for product in products:
        product["links"] = find_links(product)
    result = {
        "id": shortcode,
        "source_url": clean_ig_url(url),
        "caption": resolved["caption"],
        "author": resolved["author"],
        "products": products,
        "cached": False,
    }
    cache_put(result)
    return result


def result_page_url(result_id: str, request: Request = None) -> str:
    base = cfg.public_base_url
    if not base and request is not None:
        base = str(request.base_url).rstrip("/")
    return f"{base}/r/{result_id}" if base else f"/r/{result_id}"


def compose_dm(result: dict, page_url: str) -> str:
    """Best few links across retailers; full list lives on the result page."""
    ranked = []
    for product in result["products"]:
        for link in product["links"]:
            score = (link["kind"] == "direct") * 2 + (link["label"] == "exact")
            ranked.append((score, product["name"], link))
    ranked.sort(key=lambda item: -item[0])
    lines = ["Found these for you 👇"]
    shown_product = None
    for _, name, link in ranked[: cfg.dm_max_links]:
        if name != shown_product:
            lines.append(f"\n{name}")
            shown_product = name
        tag = "exact match" if link["label"] == "exact" else "similar"
        if link["kind"] == "search":
            tag = "search"
        price = f" {link['price']}" if link.get("price") else ""
        line = f"{link['retailer']} ({tag}){price}: {link['url']}"
        if sum(len(x) + 1 for x in lines) + len(line) > 850:
            break
        lines.append(line)
    lines.append(f"\nAll options: {page_url}")
    lines.append("Prices can change. Some links may earn us a commission.")
    return "\n".join(lines)[:1000]


def send_dm(recipient_id: str, text: str) -> bool:
    """Instagram Graph API send (Instagram Login route by default)."""
    if not cfg.ig_access_token:
        log.warning("IG_ACCESS_TOKEN not set; DM not sent to %s", recipient_id)
        return False
    url = f"https://{cfg.graph_host}/{cfg.graph_api_version}/{cfg.ig_user_id}/messages"
    try:
        resp = httpx.post(
            url,
            params={"access_token": cfg.ig_access_token},
            json={"recipient": {"id": recipient_id}, "message": {"text": text}},
            timeout=20,
        )
        if resp.status_code >= 400:
            log.error("DM send failed %s: %s", resp.status_code, resp.text[:300])
            return False
        return True
    except Exception as exc:
        log.error("DM send error: %s", exc)
        return False


HELP_TEXT = (
    "Send me a public Instagram reel or post link and I will find direct "
    "shopping links for the products in it."
)
ERROR_TEXT = (
    "Sorry, I could not read that reel. Make sure it is public and try again."
)


def handle_event(event: dict) -> None:
    sender = event["sender_id"]
    if not sender:
        return
    if recent_message_count(sender) > cfg.rate_limit_per_hour:
        log.info("rate limited sender %s", sender)
        return
    if not event["urls"]:
        send_dm(sender, HELP_TEXT)
        return
    try:
        result = process_url(event["urls"][0])
    except ResolveError as exc:
        log.info("resolve failed: %s", exc)
        send_dm(sender, ERROR_TEXT)
        return
    except Exception:
        log.exception("pipeline failed")
        send_dm(sender, ERROR_TEXT)
        return
    send_dm(sender, compose_dm(result, result_page_url(result["id"])))

# --------------------------------------------------------------------- pages

CSS = """
body{font-family:system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;
color:#14201d;background:#f4faf8}h1{color:#0b6e5d}a{color:#0b6e5d}
.card{background:#fff;border:1px solid #d8e8e2;border-radius:12px;padding:1rem;margin:1rem 0}
input{width:100%;padding:.7rem;border:1px solid #b9d4cb;border-radius:8px;box-sizing:border-box}
button{background:#0b6e5d;color:#fff;border:0;padding:.7rem 1.2rem;border-radius:8px;
margin-top:.6rem;cursor:pointer}.btn{display:inline-block;background:#0b6e5d;color:#fff;
padding:.5rem 1rem;border-radius:8px;text-decoration:none;margin:.25rem .25rem .25rem 0}
.tag{font-size:.75rem;background:#e2f2ec;border-radius:99px;padding:.15rem .55rem}
.muted{color:#5a6d68;font-size:.9rem}
"""


def page(title: str, body: str) -> HTMLResponse:
    return HTMLResponse(
        f"<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        f"<meta name='viewport' content='width=device-width,initial-scale=1'>"
        f"<title>{html.escape(title)} · {html.escape(cfg.app_name)}</title>"
        f"<style>{CSS}</style></head><body>{body}</body></html>"
    )


@app.get("/health")
def health():
    return {"ok": True, "app": cfg.app_name, "handle": cfg.ig_handle}


@app.get("/", response_class=HTMLResponse)
def landing():
    body = f"""
    <h1>{html.escape(cfg.app_name)} — product link finder</h1>
    <p>DM a public Instagram reel or post to
    <a href="https://www.instagram.com/{html.escape(cfg.ig_handle)}/">
    @{html.escape(cfg.ig_handle)}</a> and get direct shopping links for the
    products in it. Or test it here:</p>
    <div class="card">
      <input id="url" placeholder="https://www.instagram.com/reel/..." />
      <button onclick="find()">Find product links</button>
      <div id="out"></div>
    </div>
    <p class="muted">Links are labelled exact match or similar. Prices can
    change. Some links may earn us a commission at no extra cost to you.</p>
    <p class="muted"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>
    · <a href="/data-deletion">Data deletion</a></p>
    <script>
    async function find() {{
      const out = document.getElementById('out');
      out.innerHTML = '<p>Looking… this can take a few seconds.</p>';
      const r = await fetch('/api/find', {{method:'POST',
        headers:{{'Content-Type':'application/json'}},
        body: JSON.stringify({{url: document.getElementById('url').value}})}});
      const d = await r.json();
      if (!r.ok) {{ out.innerHTML = '<p>' + (d.error || 'Something went wrong') + '</p>'; return; }}
      let h = '';
      for (const p of d.products) {{
        h += '<h3>' + p.name + '</h3>';
        for (const l of p.links) {{
          const tag = l.kind === 'search' ? 'search link'
            : (l.label === 'exact' ? 'exact match' : 'similar');
          h += '<a class="btn" target="_blank" rel="noopener" href="' + l.url + '">'
             + l.retailer + (l.price ? ' · ' + l.price : '') + '</a>'
             + '<span class="tag">' + tag + '</span><br>';
        }}
      }}
      h += '<p><a href="/r/' + d.id + '">Open result page</a></p>';
      out.innerHTML = h;
    }}
    </script>"""
    return page("Product link finder", body)


@app.post("/api/find")
async def api_find(request: Request):
    data = await request.json()
    url = str(data.get("url", "")).strip()
    if not shortcode_from_url(url):
        return JSONResponse({"error": "Paste a public Instagram reel or post URL."},
                            status_code=400)
    try:
        result = process_url(url, refresh=bool(data.get("refresh")))
    except ResolveError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    return result


@app.get("/r/{result_id}", response_class=HTMLResponse)
def result_page(result_id: str):
    conn = db()
    try:
        row = conn.execute("SELECT * FROM results WHERE shortcode=?",
                           (result_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        return page("Not found", "<h1>Result not found</h1>"
                    "<p>Send the reel again in DM to regenerate it.</p>")
    products = json.loads(row["products_json"])
    parts = [f"<h1>Products from this reel</h1>",
             f"<p class='muted'>Source: <a href='{html.escape(row['source_url'])}'>"
             f"Instagram post</a>"
             + (f" by @{html.escape(row['author'])}" if row["author"] else "")
             + "</p>"]
    for product in products:
        parts.append(f"<div class='card'><h2>{html.escape(product['name'])}</h2>")
        by_retailer = {}
        for link in product["links"]:
            by_retailer.setdefault(link["retailer"], []).append(link)
        for retailer, links in by_retailer.items():
            parts.append(f"<h3>{html.escape(retailer)}</h3>")
            for link in links:
                tag = ("search link" if link["kind"] == "search"
                       else "exact match" if link["label"] == "exact" else "similar")
                price = f" · {html.escape(link['price'])}" if link.get("price") else ""
                title = (f"<div class='muted'>{html.escape(link['title'])}</div>"
                         if link.get("title") else "")
                parts.append(
                    f"{title}<a class='btn' target='_blank' rel='noopener sponsored' "
                    f"href='{html.escape(link['url'], quote=True)}'>"
                    f"Buy on {html.escape(retailer)}{price}</a>"
                    f"<span class='tag'>{tag}</span>")
        parts.append("</div>")
    parts.append(
        "<p class='muted'>Affiliate disclosure: some links on this page are "
        "affiliate links. If you buy through them we may earn a commission at "
        "no extra cost to you. Prices and availability can change; check the "
        "retailer page before buying. Exact match means the product was "
        "identified with visible brand/model evidence; similar means a close "
        "alternative.</p>")
    return page("Products from this reel", "".join(parts))


@app.get("/privacy", response_class=HTMLResponse)
def privacy():
    contact = cfg.contact_email or f"DM @{cfg.ig_handle} on Instagram"
    return page("Privacy policy", f"""
    <h1>Privacy policy</h1>
    <p>{html.escape(cfg.app_name)} (@{html.escape(cfg.ig_handle)}) helps you
    find shopping links for products shown in public Instagram reels and
    posts you send us by direct message.</p>
    <h2>What we process</h2>
    <ul><li>The reel/post link you send, its public caption and media frames,
    used only to identify products and find retailer links.</li>
    <li>Your Instagram-scoped sender ID, used to reply to you, prevent
    duplicate replies and apply rate limits.</li></ul>
    <h2>What we store</h2>
    <p>Product results per public post (so repeat requests are fast) and
    message IDs for deduplication. We do not store your message text beyond
    processing, and we never sell personal data.</p>
    <h2>Third parties</h2>
    <p>Frames/captions may be sent to an AI vision provider and product
    search queries to a search provider, only to produce your links.
    Retailer links may contain affiliate tags.</p>
    <h2>Your choices</h2>
    <p>Stop using the service at any time. To request deletion of data linked
    to you, see <a href="/data-deletion">data deletion</a> or contact:
    {html.escape(contact)}.</p>""")


@app.get("/terms", response_class=HTMLResponse)
def terms():
    return page("Terms", f"""
    <h1>Terms of use</h1>
    <p>{html.escape(cfg.app_name)} finds retailer links for products that
    appear in public Instagram content you send us. Identification is
    AI-assisted and can be wrong: links are labelled exact match or similar,
    and you should verify the product, price and seller on the retailer site
    before buying. Purchases are made with the retailer, who handles payment,
    delivery, returns and support. Some links are affiliate links and may
    earn us a commission. Only send public content; do not misuse the
    service or exceed rate limits.</p>""")


@app.get("/data-deletion", response_class=HTMLResponse)
def data_deletion():
    contact = cfg.contact_email or f"DM @{cfg.ig_handle} on Instagram"
    return page("Data deletion", f"""
    <h1>Data deletion</h1>
    <p>To delete data associated with your Instagram account (sender ID,
    message IDs and rate-limit records), contact us: {html.escape(contact)}.
    Tell us your Instagram username and we will delete it within 30 days and
    confirm. Cached results for public posts contain no personal data and
    expire automatically.</p>""")

# ------------------------------------------------------------------- webhook

@app.get("/webhook")
def webhook_verify(request: Request):
    params = request.query_params
    if (params.get("hub.mode") == "subscribe"
            and cfg.webhook_verify_token
            and hmac.compare_digest(params.get("hub.verify_token", ""),
                                    cfg.webhook_verify_token)):
        return PlainTextResponse(params.get("hub.challenge", ""))
    return PlainTextResponse("verification failed", status_code=403)


@app.post("/webhook")
async def webhook_receive(request: Request, background: BackgroundTasks):
    body = await request.body()
    if cfg.ig_app_secret:
        if not verify_signature(body, request.headers.get("x-hub-signature-256", ""),
                                cfg.ig_app_secret):
            return PlainTextResponse("bad signature", status_code=403)
    elif not cfg.allow_unsigned_webhook:
        log.error("IG_APP_SECRET not set; rejecting webhook")
        return PlainTextResponse("not configured", status_code=503)
    try:
        payload = json.loads(body or b"{}")
    except json.JSONDecodeError:
        return PlainTextResponse("bad json", status_code=400)
    for event in parse_webhook(payload):
        if claim_message(event["message_id"], event["sender_id"]):
            background.add_task(handle_event, event)
        else:
            log.info("duplicate message %s ignored", event["message_id"])
    return {"ok": True}  # fast ack; work happens in background


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))
