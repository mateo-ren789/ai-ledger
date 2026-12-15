// The AI Ledger: a small newspaper style AI news site.
// Serves index.html, reads and writes posts.json in GitHub, and calls the Google Gemini API.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 10000;
const KEY = process.env.GEMINI_API_KEY || "";
const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const MODEL_FAST = process.env.GEMINI_MODEL_FAST || "gemini-3.5-flash-lite";
const ADMIN = process.env.ADMIN_PASSWORD || "";
const GH_TOKEN = process.env.GITHUB_TOKEN || "";
const GH_REPO = process.env.GITHUB_REPO || "mateo-ren789/ai-ledger";
const GH_BRANCH = process.env.GITHUB_BRANCH || "main";
const DAILY_CAP = +process.env.DAILY_CAP || 200;
const PER_IP_HOUR = +process.env.PER_IP_HOUR || 20;
const INDEX = fs.readFileSync(path.join(__dirname, "index.html"));
const LOCAL_POSTS = path.join(__dirname, "posts.json");

// ---------- rate limits ----------
let day = new Date().toISOString().slice(0, 10), used = 0;
const hits = new Map();
function allow(ip) {
  const d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; used = 0; hits.clear(); }
  if (used >= DAILY_CAP) return "The Ledger's AI desk is closed for today. Please try again tomorrow.";
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  if (list.length >= PER_IP_HOUR) return "Too many AI requests this hour. Please wait a bit.";
  list.push(now); hits.set(ip, list); used++;
  return null;
}
const ipOf = req => (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
function send(res, code, obj) { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); }
function body(req) { return new Promise(r => { let b = ""; req.on("data", c => { b += c; if (b.length > 2e6) req.destroy(); }); req.on("end", () => r(b)); }); }

// ---------- posts storage (GitHub contents API, local file fallback) ----------
let cache = null, cacheSha = null, cacheAt = 0;
const ghHeaders = () => ({ Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "ai-ledger", "X-GitHub-Api-Version": "2022-11-28" });
async function readPosts(force) {
  if (!force && cache && Date.now() - cacheAt < 30e3) return cache;
  if (GH_TOKEN) {
    try {
      const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/posts.json?ref=${GH_BRANCH}`, { headers: ghHeaders() });
      if (r.ok) {
        const j = await r.json();
        cache = JSON.parse(Buffer.from(j.content, "base64").toString("utf8")); cacheSha = j.sha; cacheAt = Date.now();
        return cache;
      }
    } catch (e) { console.error("GitHub read failed", e.message); }
  }
  if (!cache) { cache = JSON.parse(fs.readFileSync(LOCAL_POSTS, "utf8")); cacheAt = Date.now(); }
  return cache;
}
async function writePosts(posts, message) {
  if (!GH_TOKEN) {
    fs.writeFileSync(LOCAL_POSTS, JSON.stringify(posts, null, 2));
    cache = posts; cacheAt = Date.now();
    return { ok: true, note: "Saved on the server only (no GITHUB_TOKEN set), so it will reset when the server restarts." };
  }
  await readPosts(true);
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/posts.json`, {
    method: "PUT", headers: { ...ghHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ message, branch: GH_BRANCH, sha: cacheSha, content: Buffer.from(JSON.stringify(posts, null, 2) + "\n").toString("base64") })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: j.message || `GitHub returned ${r.status}` };
  cache = posts; cacheSha = j.content && j.content.sha; cacheAt = Date.now();
  return { ok: true };
}

// ---------- Gemini ----------
function parseJSON(t) {
  try { return JSON.parse(t); } catch (e) {}
  const m = String(t).match(/```(?:json)?\s*([\s\S]*?)```/); if (m) { try { return JSON.parse(m[1]); } catch (e) {} }
  const a = t.indexOf("{"), b = t.lastIndexOf("}"); if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
  return null;
}
async function gemini(model, system, user, json) {
  const payload = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: user }] }],
    generationConfig: { temperature: 0.5, maxOutputTokens: 4096, ...(json ? { responseMimeType: "application/json" } : {}) }
  };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": KEY }, body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || `Gemini returned ${r.status}`);
  return ((j.candidates || [])[0]?.content?.parts || []).map(p => p.text || "").join("");
}
// Gemini with Google Search grounding, used for the Live news page
async function geminiSearch(model, user) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: user }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.4, maxOutputTokens: 4096 } })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || `Gemini returned ${r.status}`);
  const c = (j.candidates || [])[0] || {};
  const text = (c.content?.parts || []).map(p => p.text || "").join("");
  const chunks = (c.groundingMetadata?.groundingChunks || []).map(x => x.web).filter(Boolean);
  return { text, chunks };
}
let live = null, liveAt = 0, liveBusy = null;
const LIVE_TTL = 2 * 60e3;
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };
// Live news: newest AI headlines from public news feeds; Gemini writes the short summaries
const FEEDS = [
  ["TechCrunch", "https://techcrunch.com/category/artificial-intelligence/feed/"],
  ["The Verge", "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml"],
  ["VentureBeat", "https://venturebeat.com/category/ai/feed/"],
  ["MIT Technology Review", "https://www.technologyreview.com/topic/artificial-intelligence/feed"],
  ["Google News", "https://news.google.com/rss/search?q=%22artificial+intelligence%22+when:2d&hl=en-US&gl=US&ceid=US:en"]
];
const decode = t => String(t || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&#8217;|&rsquo;/g, "'")
  .replace(/&#8216;|&lsquo;/g, "'").replace(/&#822[01];|&[lr]dquo;/g, '"').replace(/&#8211;|&#8212;|&[mn]dash;/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&#\d+;/g, "").replace(/<[^>]+>/g, " ").replace(/\s+([,.])/g, "$1").replace(/\s+/g, " ").trim();
const tag = (x, n) => { const m = x.match(new RegExp(`<${n}[^>]*>([\\s\\S]*?)</${n}>`, "i")); return m ? m[1] : ""; };
async function readFeed([name, url]) {
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (The AI Ledger news reader)" }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const xml = await r.text();
    const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
    return blocks.slice(0, 15).map(x => {
      let link = decode(tag(x, "link"));
      if (!link) { const m = x.match(/<link[^>]*href="([^"]+)"/i); link = m ? m[1] : ""; }
      let title = decode(tag(x, "title")), source = name;
      if (name === "Google News") { const s = decode(tag(x, "source")); if (s) { source = s; title = title.replace(new RegExp("\\s+-\\s+" + s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$"), ""); } }
      const desc = name === "Google News" ? "" : decode(tag(x, "description") || tag(x, "summary") || tag(x, "content")).slice(0, 700);
      const when = Date.parse(decode(tag(x, "pubDate") || tag(x, "published") || tag(x, "updated") || tag(x, "dc:date"))) || 0;
      return { title, link, source, desc, when };
    }).filter(i => i.title && /^https?:/.test(i.link));
  } catch (e) { return []; }
}
const TOPICS = ["Business", "Research", "Policy", "Products", "Health", "Money"];
function guessTopic(t) {
  t = t.toLowerCase();
  if (/law|rule|regulat|congress|senate|eu |government|court|lawsuit|ban|policy/.test(t)) return "Policy";
  if (/health|hospital|doctor|medical|patient|drug/.test(t)) return "Health";
  if (/fund|raise|valuation|stock|invest|revenue|billion|ipo|bank|earnings/.test(t)) return "Money";
  if (/research|study|paper|scientist|benchmark/.test(t)) return "Research";
  if (/launch|release|app|model|feature|update|device|chip/.test(t)) return "Products";
  return "Business";
}
async function fetchLive() {
  const all = (await Promise.all(FEEDS.map(readFeed))).flat().filter(i => i.when > Date.now() - 3 * 86400e3 && i.when < Date.now() + 3600e3);
  const junk = /stocks? to buy|should you buy|better buy|buy and hold|millionaire|\$\d|top \d+ (ai )?stocks|price prediction/i;
  const badSrc = /facebook|youtube|instagram|tiktok|reddit|^x$|twitter|linkedin|motley fool|benzinga|zacks/i;
  // tech newsrooms first (newest first), then Google News to fill any gaps
  const rank = i => (i.source && FEEDS.some(f => f[0] === i.source) ? 0 : 1);
  all.sort((a, b) => rank(a) - rank(b) || b.when - a.when);
  // 4 newest stories, at most one per outlet, no near duplicate headlines
  const picked = [], seenSrc = new Set(), seenWords = [];
  for (const it of all) {
    const words = new Set(it.title.toLowerCase().match(/[a-z0-9]{4,}/g) || []);
    const dup = seenWords.some(w => [...words].filter(x => w.has(x)).length >= 3);
    if (seenSrc.has(it.source) || dup || junk.test(it.title) || badSrc.test(it.source)) continue;
    picked.push(it); seenSrc.add(it.source); seenWords.push(words);
    if (picked.length === 4) break;
  }
  if (!picked.length) throw new Error("The news feeds did not answer. Try again in a minute.");
  let ai = null;
  if (KEY) {
    try {
      const list = picked.map((p, i) => `${i + 1}. HEADLINE: ${p.title}\nSOURCE: ${p.source}\nEXCERPT: ${p.desc || "(no excerpt, use only the headline)"}`).join("\n\n");
      ai = parseJSON(await gemini(MODEL_FAST, STYLE, `For each news item below, write a summary of two short plain English sentences that anyone can follow, using ONLY the headline and excerpt given (if there is no excerpt, describe only what the headline says). Also write a clearer title under 12 words that keeps the meaning, and pick one topic from: ${TOPICS.join(", ")}.
Return JSON only: {"items":[{"title":"","summary":"","topic":""}]} in the same order.

${list}`, true));
    } catch (e) { console.error("Live summaries failed", e.message); }
  }
  const items = picked.map((p, i) => {
    const g = (ai && ai.items && ai.items[i]) || {};
    const fallback = p.desc ? p.desc.split(/(?<=[.!?])\s/).slice(0, 2).join(" ").slice(0, 260) : "";
    return { title: String(g.title || p.title).slice(0, 160), summary: String(g.summary || fallback).slice(0, 400), source: p.source, url: p.link,
      date: new Date(p.when).toISOString().slice(0, 10), topic: TOPICS.includes(g.topic) ? g.topic : guessTopic(p.title + " " + p.desc) };
  });
  live = { items, fetchedAt: new Date().toISOString() }; liveAt = Date.now();
  return live;
}

const STYLE = "You write for The AI Ledger, a newsletter that explains AI news to people with no technical background. Use plain, friendly, accurate language. Never use dashes or hyphens as punctuation. Do not invent facts, numbers, dates or quotes.";
function postText(p) {
  return `HEADLINE: ${p.headline}\nSUMMARY: ${p.dek}\nIN PLAIN ENGLISH: ${p.plain}\nARTICLE:\n${(p.body || []).join("\n\n")}\nWHY IT MATTERS: ${p.whyItMatters || ""}`;
}

async function ai(req, res, raw) {
  if (!KEY) return send(res, 503, { error: "The AI desk is not set up yet (missing GEMINI_API_KEY)." });
  let b; try { b = JSON.parse(raw); } catch (e) { return send(res, 400, { error: "Bad request" }); }
  const isAdmin = ADMIN && b.password === ADMIN;
  if (!isAdmin) { const why = allow(ipOf(req)); if (why) return send(res, 429, { error: why }); }
  try {
    if (b.mode === "explain") {
      const posts = await readPosts(); const p = posts.find(x => x.id === b.id); if (!p) return send(res, 404, { error: "Story not found" });
      const level = { kid: "a curious 12 year old, using one everyday comparison", manager: "a busy business manager, focusing on cost, risk and what to do next", skeptic: "a reader who wants the honest catch: the downsides, what could go wrong, what is still unproven, and the fine print" }[b.level] || "a curious adult with no tech background";
      const text = await gemini(MODEL_FAST, STYLE, `Explain this story for ${level}. Keep it to about 120 words, in 2 short paragraphs. Use only facts from the story.\n\n${postText(p)}`);
      return send(res, 200, { text });
    }
    if (b.mode === "ask") {
      const posts = await readPosts(); const p = posts.find(x => x.id === b.id); if (!p) return send(res, 404, { error: "Story not found" });
      const q = String(b.question || "").slice(0, 500); if (!q.trim()) return send(res, 400, { error: "Ask a question first." });
      const text = await gemini(MODEL_FAST, STYLE + " Answer reader questions about one story. If the story does not contain the answer, say so plainly and answer only with general, well known background.", `${postText(p)}\n\nREADER QUESTION: ${q}\n\nAnswer in under 110 words.`);
      return send(res, 200, { text });
    }
    if (b.mode === "draft") {
      if (!isAdmin) return send(res, 401, { error: "Newsroom password required." });
      const notes = String(b.notes || "").slice(0, 20000);
      const prompt = `Turn these reporter notes into a story for The AI Ledger. Section: ${b.section || "General"}.
Return JSON only with these keys:
headline (under 12 words), dek (one sentence), plain (two simple sentences anyone can follow),
body (array of 3 or 4 paragraphs, 50 to 90 words each), chartTitle (short),
stats (array of up to 4 objects {label, value (number), unit (like "%" or " days" or "M")} using only numbers in the notes),
whyItMatters (two sentences), glossary (array of 2 or 3 {term, def}), sources (array of {title, url} using only URLs in the notes).

NOTES:
${notes}`;
      const out = parseJSON(await gemini(MODEL, STYLE, prompt, true));
      if (!out) return send(res, 502, { error: "The AI returned something unreadable. Try again." });
      return send(res, 200, { draft: out });
    }
    return send(res, 400, { error: "Unknown mode" });
  } catch (e) { return send(res, 502, { error: e.message }); }
}

// ---------- server ----------
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/api/posts") {
      const posts = await readPosts();
      return send(res, 200, { posts: [...posts].sort((a, b) => (b.date || "").localeCompare(a.date || "")) });
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      const seen = Object.keys(process.env).filter(k => /GEMINI|ADMIN|GITHUB/i.test(k)).map(k => ({ name: JSON.stringify(k), set: !!process.env[k] }));
      return send(res, 200, { ai: !!KEY, storage: GH_TOKEN ? "github" : "local", newsroom: !!ADMIN, env: seen });
    }
    if (req.method === "GET" && url.pathname === "/api/live") {
      const fresh = url.searchParams.get("fresh") === "1";
      if (live && !fresh && Date.now() - liveAt < LIVE_TTL) return send(res, 200, { ...live, cached: true });
      if (fresh) { const why = allow(ipOf(req)); if (why) return live ? send(res, 200, { ...live, cached: true, note: why }) : send(res, 429, { error: why }); }
      try { if (!liveBusy) liveBusy = fetchLive().finally(() => { liveBusy = null; }); return send(res, 200, await liveBusy); }
      catch (e) { return live ? send(res, 200, { ...live, cached: true, note: "Showing the last update. " + e.message }) : send(res, 502, { error: e.message }); }
    }
    if (req.method === "POST" && url.pathname === "/api/ai") return ai(req, res, await body(req));
    if (req.method === "POST" && url.pathname === "/api/login") {
      const b = JSON.parse((await body(req)) || "{}");
      return send(res, ADMIN && b.password === ADMIN ? 200 : 401, { ok: !!(ADMIN && b.password === ADMIN) });
    }
    if (req.method === "POST" && (url.pathname === "/api/posts" || url.pathname === "/api/posts/delete")) {
      const b = JSON.parse((await body(req)) || "{}");
      if (!ADMIN || b.password !== ADMIN) return send(res, 401, { error: "Wrong newsroom password." });
      const posts = [...(await readPosts(true))];
      if (url.pathname.endsWith("/delete")) {
        const next = posts.filter(p => p.id !== b.id);
        return send(res, 200, await writePosts(next, `Remove story ${b.id}`));
      }
      const p = b.post || {};
      if (!p.headline) return send(res, 400, { error: "A headline is required." });
      p.id = p.id || "p" + Date.now().toString(36);
      p.slug = (p.headline || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 8).join("-");
      p.date = p.date || new Date().toISOString().slice(0, 10);
      const i = posts.findIndex(x => x.id === p.id);
      if (i >= 0) posts[i] = p; else posts.unshift(p);
      const r = await writePosts(posts, `Publish: ${p.headline}`);
      return send(res, r.ok ? 200 : 502, { ...r, id: p.id });
    }
    if (req.method === "GET") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }); return res.end(INDEX); }
    send(res, 404, { error: "Not found" });
  } catch (e) { send(res, 500, { error: e.message }); }
}).listen(PORT, () => console.log(`The AI Ledger is running on port ${PORT}`));
