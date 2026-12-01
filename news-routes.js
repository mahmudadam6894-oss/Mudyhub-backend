// MudyHub News: headlines from the publishers' own public RSS feeds.
// Register with: registerNews({ app, authenticatedUid });
// The server reads each feed (browsers cannot, because of CORS), keeps the result for 10 minutes and sends the
// same list to everyone. MudyHub shows only the headline, a short summary and a picture, and every story opens on
// the publisher's own website. A feed that is down or has moved is skipped; the others still show.
// To add or remove a source, edit the SOURCES list below. Needs Node 18 or newer (built-in fetch).
import crypto from "crypto";

const SOURCES = [
  // The first source to list a story decides its category, so the narrow categories come before "nigeria".
  { name: "Premium Times", category: "education", url: "https://www.premiumtimesng.com/category/education/feed" },
  { name: "Punch", category: "education", url: "https://punchng.com/topics/education/feed/" },
  { name: "BBC Sport", category: "sports", url: "https://feeds.bbci.co.uk/sport/football/rss.xml" },
  { name: "Punch", category: "sports", url: "https://punchng.com/topics/sports/feed/" },
  { name: "BBC News", category: "africa", url: "https://feeds.bbci.co.uk/news/world/africa/rss.xml" },
  { name: "Punch", category: "nigeria", url: "https://punchng.com/feed/" },
  { name: "Premium Times", category: "nigeria", url: "https://www.premiumtimesng.com/feed" },
  { name: "Vanguard", category: "nigeria", url: "https://www.vanguardngr.com/feed/" },
  { name: "Channels TV", category: "nigeria", url: "https://www.channelstv.com/feed/" }
];

const TTL_MS = 10 * 60 * 1000;      // how long one read of the feeds is reused
const RETRY_MS = 60 * 1000;         // when every feed failed, try again after this long
const FETCH_TIMEOUT_MS = 8000;
const MAX_FEED_BYTES = 2_000_000;
const PER_FEED = 15;
const MAX_ITEMS = 120;

const chr = n => { try { return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; } catch (_) { return ""; } };
const decode = s => String(s)
  .replace(/&#(\d+);/g, (_, n) => chr(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => chr(parseInt(n, 16)))
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, " ")
  .replace(/&amp;/g, "&");
const CDATA = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/;
// The content of a tag as HTML text: CDATA is taken as it is, anything else has its entities decoded.
const htmlOf = raw => { const m = String(raw || "").match(CDATA); return m ? m[1] : decode(raw || ""); };
const plain = html => decode(String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const tag = (block, name) => { const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i")); return m ? m[1] : ""; };
const attr = (block, re) => { const m = block.match(re); return m ? decode(m[1]) : ""; };
const isUrl = u => /^https?:\/\/[^\s"'<>]{4,580}$/i.test(u);

function cut(text, max) {
  if (text.length <= max) return text;
  const t = text.slice(0, max);
  return t.slice(0, Math.max(t.lastIndexOf(" "), 40)).replace(/[\s,.;:-]+$/, "") + "…";
}

// Turns one RSS or Atom feed into a clean list of stories.
export function parseFeed(xml, source, now = Date.now()) {
  const items = [];
  const blocks = String(xml).match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  for (const block of blocks.slice(0, 40)) {
    const title = plain(htmlOf(tag(block, "title")));
    let link = decode(tag(block, "link").replace(CDATA, "$1")).trim();
    if (!isUrl(link)) link = attr(block, /<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i) || attr(block, /<link[^>]*href=["']([^"']+)["']/i);
    if (!isUrl(link)) { const g = decode(tag(block, "guid").replace(CDATA, "$1")).trim(); if (isUrl(g)) link = g; }
    if (!title || !isUrl(link)) continue;

    const body = htmlOf(tag(block, "content:encoded") || tag(block, "description") || tag(block, "summary") || tag(block, "content"));
    let image = attr(block, /<media:content[^>]*url=["']([^"']+)["']/i)
      || attr(block, /<media:thumbnail[^>]*url=["']([^"']+)["']/i)
      || attr(block, /<enclosure[^>]*url=["']([^"']+)["'][^>]*type=["']image/i)
      || attr(block, /<enclosure[^>]*type=["']image[^>]*url=["']([^"']+)["']/i)
      || attr(body, /<img[^>]*src=["']([^"']+)["']/i);
    if (!/^https:\/\//i.test(image) || !isUrl(image)) image = "";   // https pictures only

    let when = Date.parse(decode(tag(block, "pubDate") || tag(block, "published") || tag(block, "updated") || tag(block, "dc:date")).trim());
    if (!Number.isFinite(when) || when <= 0) when = 0;
    if (when > now + 24 * 3600 * 1000) when = now;

    let summary = cut(plain(body), 220);
    if (summary.toLowerCase().startsWith(title.toLowerCase().slice(0, 40))) summary = "";   // some feeds repeat the headline
    items.push({
      id: crypto.createHash("sha1").update(link).digest("hex").slice(0, 16),
      title: cut(title, 200), link, source: source.name, category: source.category, image, summary, publishedAt: when
    });
    if (items.length >= PER_FEED) break;
  }
  return items;
}

async function fetchText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "follow", headers: { "User-Agent": "MudyHubNews/1.0 (+https://mudyhub.pages.dev)", Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return (await res.text()).slice(0, MAX_FEED_BYTES);
  } finally { clearTimeout(timer); }
}

export default function registerNews({ app, authenticatedUid, fetchFeed = fetchText, sources = SOURCES }) {
  let cache = { at: 0, items: [] };
  let inflight = null;

  async function refresh() {
    const results = await Promise.allSettled(sources.map(async s => parseFeed(await fetchFeed(s.url), s)));
    const seen = new Set();
    const items = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const it of r.value) if (!seen.has(it.link)) { seen.add(it.link); items.push(it); }
    }
    items.sort((a, b) => b.publishedAt - a.publishedAt);
    if (items.length) cache = { at: Date.now(), items: items.slice(0, MAX_ITEMS) };
    else cache = { at: Date.now() - TTL_MS + RETRY_MS, items: cache.items };   // keep the old list and look again soon
  }

  app.get("/api/news", async (req, res) => {
    try {
      await authenticatedUid(req);
      if (Date.now() - cache.at > TTL_MS) {
        if (!inflight) inflight = refresh().finally(() => { inflight = null; });
        await inflight;
      }
      if (!cache.items.length) return res.status(503).json({ error: "News is unavailable right now. Please try again in a few minutes." });
      res.set("Cache-Control", "private, max-age=120");
      return res.json({ ok: true, updatedAt: cache.at, items: cache.items });
    } catch (e) {
      const status = e.status || (e.message === "Unauthorized" ? 401 : 500);
      if (status === 500) console.error("News route error:", e);
      return res.status(status).json({ error: status === 500 ? "Something went wrong. Please try again." : e.message });
    }
  });
}
