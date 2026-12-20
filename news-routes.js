// MudyHub News: headlines from the publishers' own public RSS feeds.
// Register with: registerNews({ app, authenticatedUid });
// The server reads each feed (browsers cannot, because of CORS), keeps the result for 10 minutes and sends the
// same list to everyone. MudyHub shows only the headline, a short summary and a picture, and every story opens on
// the publisher's own website. A feed that is down or has moved is skipped; the others still show.
// To add or remove a source, edit the SOURCES list below. Needs Node 18 or newer (built-in fetch).
import crypto from "crypto";

// Sources per language. "en" is the full English list; the other languages use the publishers that write in them.
// The first source to list a story decides its category, so the narrow categories come before "nigeria".
const BBC = p => "https://feeds.bbci.co.uk/" + p + "/rss.xml";
const SOURCES_BY_LANG = {
  en: [
    { name: "Premium Times", category: "education", url: "https://www.premiumtimesng.com/category/education/feed" },
    { name: "Punch", category: "education", url: "https://punchng.com/topics/education/feed/" },
    { name: "BBC Sport", category: "sports", url: BBC("sport/football") },
    { name: "Punch", category: "sports", url: "https://punchng.com/topics/sports/feed/" },
    { name: "Punch", category: "politics", url: "https://punchng.com/topics/politics/feed/" },
    { name: "Vanguard", category: "politics", url: "https://www.vanguardngr.com/category/politics/feed/" },
    { name: "Channels TV", category: "politics", url: "https://www.channelstv.com/category/politics/feed/" },
    { name: "BBC News", category: "politics", url: BBC("news/politics") },
    { name: "Punch", category: "business", url: "https://punchng.com/topics/business/feed/" },
    { name: "Premium Times", category: "business", url: "https://www.premiumtimesng.com/category/business/feed" },
    { name: "Vanguard", category: "business", url: "https://www.vanguardngr.com/category/business/feed/" },
    { name: "BBC Business", category: "business", url: BBC("news/business") },
    { name: "The Guardian", category: "business", url: "https://www.theguardian.com/business/rss" },
    { name: "BBC News", category: "technology", url: BBC("news/technology") },
    { name: "BBC News", category: "health", url: BBC("news/health") },
    { name: "BBC News", category: "entertainment", url: BBC("news/entertainment_and_arts") },
    { name: "BBC News", category: "africa", url: BBC("news/world/africa") },
    { name: "BBC News", category: "world", url: BBC("news/world") },
    { name: "Al Jazeera", category: "world", url: "https://www.aljazeera.com/xml/rss/all.xml" },
    { name: "The Guardian", category: "world", url: "https://www.theguardian.com/world/rss" },
    { name: "Punch", category: "nigeria", url: "https://punchng.com/feed/" },
    { name: "Premium Times", category: "nigeria", url: "https://www.premiumtimesng.com/feed" },
    { name: "Vanguard", category: "nigeria", url: "https://www.vanguardngr.com/feed/" },
    { name: "Channels TV", category: "nigeria", url: "https://www.channelstv.com/feed/" }
  ],
  ha:  [{ name: "BBC Hausa", category: "top", url: BBC("hausa") }, { name: "DW Hausa", category: "world", url: "https://rss.dw.com/xml/rss-ha-all" }],
  pcm: [{ name: "BBC Pidgin", category: "top", url: BBC("pidgin") }],
  yo:  [{ name: "BBC Yoruba", category: "top", url: BBC("yoruba") }],
  ig:  [{ name: "BBC Igbo", category: "top", url: BBC("igbo") }],
  fr:  [{ name: "BBC Afrique", category: "top", url: BBC("afrique") }, { name: "DW Français", category: "world", url: "https://rss.dw.com/xml/rss-fr-all" }],
  ar:  [{ name: "BBC Arabic", category: "top", url: BBC("arabic") }, { name: "DW Arabic", category: "world", url: "https://rss.dw.com/xml/rss-ar-all" }],
  sw:  [{ name: "BBC Swahili", category: "top", url: BBC("swahili") }, { name: "DW Swahili", category: "world", url: "https://rss.dw.com/xml/rss-sw-all" }]
};

const TTL_MS = 10 * 60 * 1000;      // how long one read of the feeds is reused
const RETRY_MS = 60 * 1000;         // when every feed failed, try again after this long
const FETCH_TIMEOUT_MS = 8000;
const MAX_FEED_BYTES = 2_000_000;
const PER_FEED = 12;
const MAX_ITEMS = 260;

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

export default function registerNews({ app, authenticatedUid, fetchFeed = fetchText, sources, sourcesByLang = SOURCES_BY_LANG }) {
  if (sources) sourcesByLang = { en: sources };   // (used by the tests)
  const caches = {}, inflights = {};

  async function refresh(lang) {
    let cache = caches[lang] || { at: 0, items: [] };
    const sources = sourcesByLang[lang];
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
    caches[lang] = cache;
  }

  app.get("/api/news", async (req, res) => {
    try {
      await authenticatedUid(req);
      const asked = String((req.query && req.query.lang) || "en").toLowerCase();
      const lang = Object.prototype.hasOwnProperty.call(sourcesByLang, asked) ? asked : "en";   // only known languages
      let cache = caches[lang] || { at: 0, items: [] };
      if (Date.now() - cache.at > TTL_MS) {
        if (!inflights[lang]) inflights[lang] = refresh(lang).finally(() => { inflights[lang] = null; });
        await inflights[lang];
        cache = caches[lang];
      }
      if (!cache.items.length) return res.status(503).json({ error: "News is unavailable right now. Please try again in a few minutes." });
      res.set("Cache-Control", "private, max-age=120");
      return res.json({ ok: true, lang, updatedAt: cache.at, items: cache.items });
    } catch (e) {
      const status = e.status || (e.message === "Unauthorized" ? 401 : 500);
      if (status === 500) console.error("News route error:", e);
      return res.status(status).json({ error: status === 500 ? "Something went wrong. Please try again." : e.message });
    }
  });
}
