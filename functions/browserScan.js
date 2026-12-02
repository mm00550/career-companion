// Headless-browser scan of a company career site.
//
// What a person does on a career site, done by a script:
//   1. open the page, dismiss the cookie banner,
//   2. find the site's own job search (following a "see open positions" link if needed),
//   3. type each role title into it and read the results,
//   4. click through every page of results (Next / numbered pages / Load more / scrolling),
//   5. collect the postings — from the page itself and from the JSON the page loads behind the scenes.
// If the site has no search box, the listing itself is paged through instead.
//
// A real browser is needed because most career sites build their job list with JavaScript.
// In the cloud it is @sparticuz/chromium; for local testing set LOCAL_BROWSER=msedge (or chrome).

const { chromium: playwright } = require("playwright-core");

const MAX_TERMS = 4;        // role titles searched per company
const MAX_PAGES = 12;       // result pages read per search
const MAX_HOPS = 2;         // "see open positions" links followed to reach a job search
const MAX_SCROLLS = 8;      // infinite-scroll attempts
const QUIET_MS = 600;       // network must be quiet this long before we read a page
const QUIET_CAP_MS = 7000;  // ...but never wait longer than this for it
const NAV_TIMEOUT_MS = 25000;

const JOB_HREF = "\\/(jobs?|vacanc\\w*|careers?|positions?|openings?|jobb|tj[aä]nster?|annons(er)?|lediga-jobb|requisitions?|job-details?|posting|opportunit\\w*)\\/";
const HAS_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\\d{4,}|(?:^|\\/)[0-9a-f]{6,}(?:\\/|$)";
const GENERIC_LINK_TEXT = "^(läs mer|read more|view job|view details|see job|apply|apply now|ansök|se jobbdetaljer|more info|details?|show more|visa mer|learn more)$";

// ─────────────────────────── browser ───────────────────────────
let browserPromise = null;
async function getBrowser() {
  if (!browserPromise) {
    browserPromise = (async () => {
      let browser;
      if (process.env.LOCAL_BROWSER) {
        browser = await playwright.launch({ channel: process.env.LOCAL_BROWSER, headless: true });
      } else {
        const chromium = require("@sparticuz/chromium").default;
        browser = await playwright.launch({ args: chromium.args, executablePath: await chromium.executablePath(), headless: true });
      }
      browser.on("disconnected", () => { browserPromise = null; });
      return browser;
    })();
    browserPromise.catch(() => { browserPromise = null; });
  }
  return browserPromise;
}
async function closeBrowser() {
  if (!browserPromise) return;
  try { (await browserPromise).close(); } catch { /* already gone */ }
  browserPromise = null;
}

// ─────────────────────────── pure helpers (unit-tested) ───────────────────────────
// Reads job postings out of a JSON document a page loaded (arrays of objects that look like jobs).
const TITLE_KEYS = ["title", "jobTitle", "job_title", "positionTitle", "displayJobTitle", "name", "text"];
const STRONG_TITLE_KEYS = new Set(["title", "jobTitle", "job_title", "positionTitle", "displayJobTitle"]);
const URL_KEYS = ["url", "absolute_url", "applyUrl", "jobUrl", "job_url", "link", "href", "canonicalPositionUrl", "detailUrl", "externalUrl"];
const ID_KEYS = ["id", "jobId", "job_id", "requisitionId", "reqId", "positionId", "postingId"];
const LOC_KEYS = ["location", "locations", "city", "country", "locationsText", "primaryLocation", "jobLocation", "office"];
function pick(o, keys) { for (const k of keys) { if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k]; } return undefined; }
function locationText(v) {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(locationText).filter(Boolean).join("; ");
  if (typeof v === "object") return v.name || [v.city, v.state || v.region, v.country].filter(Boolean).join(", ") || "";
  return "";
}
function looksLikeJob(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const tk = TITLE_KEYS.find((k) => typeof o[k] === "string" && o[k].trim().length >= 4 && o[k].trim().length <= 160);
  if (!tk) return false;
  const hasUrl = URL_KEYS.some((k) => typeof o[k] === "string" && o[k]);
  const hasId = ID_KEYS.some((k) => o[k] !== undefined && o[k] !== null && o[k] !== "");
  const hasLoc = LOC_KEYS.some((k) => o[k] !== undefined && o[k] !== null && o[k] !== "");
  if (STRONG_TITLE_KEYS.has(tk)) return hasUrl || hasId || hasLoc;
  return hasUrl || hasLoc; // a bare "name"/"text" with just an id is usually a category or menu entry, not a job
}
function jobsFromJson(data, baseUrl) {
  const found = [];
  const walk = (n, depth) => {
    if (depth > 8 || !n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      const objs = n.filter((o) => o && typeof o === "object" && !Array.isArray(o));
      if (objs.length && objs.filter(looksLikeJob).length / objs.length >= 0.6) {
        objs.filter(looksLikeJob).forEach((o) => {
          const title = String(pick(o, TITLE_KEYS)).replace(/\s+/g, " ").trim();
          let url = pick(o, URL_KEYS) || "";
          try { if (url && baseUrl) url = new URL(url, baseUrl).href; } catch { /* keep as is */ }
          found.push({ title, url: typeof url === "string" ? url : "", location: locationText(pick(o, LOC_KEYS)).slice(0, 160), id: String(pick(o, ID_KEYS) ?? "") });
        });
        return;
      }
      n.forEach((x) => walk(x, depth + 1));
      return;
    }
    Object.values(n).forEach((v) => walk(v, depth + 1));
  };
  walk(data, 0);
  return found;
}

// De-duplicates while collecting. Postings read from the page (they carry a link) and postings read from the
// JSON the page loaded are kept apart, then merged: JSON postings only count where they add more postings of a
// title than the page itself shows — so the same job seen both ways is counted once, while the same title
// in several cities is not collapsed.
class JobSet {
  constructor() { this.dom = new Map(); this.json = new Map(); }
  add(job, fromJson) {
    const title = (job.title || "").trim();
    if (!title) return false;
    const tkey = title.toLowerCase(), loc = (job.location || "").toLowerCase();
    const rec = { title, url: job.url || "", location: job.location || "" };
    if (fromJson) {
      const key = job.url ? job.url : `${tkey}|${loc}|${job.id || ""}`;
      if (this.json.has(key)) return false;
      this.json.set(key, rec); return true;
    }
    const key = job.url ? job.url : `${tkey}|${loc}`;
    if (this.dom.has(key)) return false;
    this.dom.set(key, rec); return true;
  }
  list() {
    const out = [...this.dom.values()];
    const domCount = {};
    out.forEach((j) => { const k = j.title.toLowerCase(); domCount[k] = (domCount[k] || 0) + 1; });
    const byUrl = new Map(out.filter((j) => j.url).map((j) => [j.url, j]));
    const seen = {};
    for (const j of this.json.values()) {
      if (j.url && byUrl.has(j.url)) {
        // same posting seen both ways: keep the page's record, but borrow what it lacks from the JSON
        const d = byUrl.get(j.url);
        if (!d.location && j.location) d.location = j.location;
        if (d.title.length > j.title.length && d.title.startsWith(j.title)) d.title = j.title;
        continue;
      }
      const k = j.title.toLowerCase();
      seen[k] = (seen[k] || 0) + 1;
      if (seen[k] > (domCount[k] || 0)) out.push(j);
    }
    return out;
  }
  get size() { return this.list().length; }
}

// ─────────────────────────── in-page functions ───────────────────────────
// Run inside the browser through page.evaluate — they must be self-contained.
function domExtractInPage({ jobHref, hasId, generic }) {
  const JOB_HREF_RE = new RegExp(jobHref, "i"), HAS_ID_RE = new RegExp(hasId, "i"), GENERIC_RE = new RegExp(generic, "i");
  const JOB_QUERY_RE = /[?&](job|jobid|job_id|jid|reqid|requisition|posting|position)=[\w-]+/i;
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const out = new Map();
  document.querySelectorAll("a[href]").forEach((a) => {
    const href = a.getAttribute("href");
    if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) return;
    let abs; try { abs = new URL(href, location.href).href; } catch { return; }
    const path = abs.replace(/^https?:\/\/[^/]+/, "");
    const looksJob = (JOB_HREF_RE.test(path) && HAS_ID_RE.test(path)) || (JOB_QUERY_RE.test(path) && /job|career|position|vacan|opening/i.test(path));
    if (!looksJob) return;
    const card = a.closest("article, li, tr, [class*='card' i], [class*='job' i], [class*='result' i], [class*='position' i], [class*='vacanc' i]") || a.parentElement;
    // A link that wraps the whole card holds title + tags + place run together: prefer its heading, else its first line
    const inner = a.querySelector("h1,h2,h3,h4,h5,[class*='title' i],[class*='heading' i]");
    let title = inner ? clean(inner.textContent) : clean((a.innerText || a.textContent || "").split("\n").map((x) => x.trim()).filter(Boolean)[0] || a.textContent);
    if (!title || title.length < 4 || title.length > 120 || GENERIC_RE.test(title)) {
      const h = card && card.querySelector("h1,h2,h3,h4,h5,[class*='title' i],[class*='heading' i]");
      title = clean(h ? h.textContent : "") || clean(a.getAttribute("aria-label"));
    }
    if (!title || title.length < 4 || title.length > 160) return;
    let loc = "";
    if (card) {
      const l = card.querySelector("[class*='location' i],[class*='city' i],[class*='place' i],[data-location],[itemprop='addressLocality']");
      if (l) loc = clean(l.textContent).slice(0, 120);
    }
    const prev = out.get(abs);
    if (prev) { if (title.length > prev.title.length && title.length <= 160) prev.title = title; if (!prev.location && loc) prev.location = loc; return; }
    out.set(abs, { title, url: abs, location: loc });
  });
  document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
    try {
      const walk = (n) => {
        if (!n) return;
        if (Array.isArray(n)) { n.forEach(walk); return; }
        if (typeof n !== "object") return;
        const t = n["@type"];
        if (t === "JobPosting" || (Array.isArray(t) && t.includes("JobPosting"))) {
          const title = clean(n.title), url = n.url || "";
          const jl = Array.isArray(n.jobLocation) ? n.jobLocation[0] : n.jobLocation;
          const addr = jl && jl.address;
          if (title) out.set(url || title, { title, url, location: clean(addr && (addr.addressLocality || addr.addressRegion) || "") });
        }
        Object.values(n).forEach(walk);
      };
      walk(JSON.parse(s.textContent));
    } catch { /* ignore broken JSON-LD */ }
  });
  return [...out.values()];
}

// Finds the job-search text box and tags it data-cc-search; returns what it found.
function findSearchBoxInPage() {
  const clean = (s) => (s || "").toLowerCase();
  document.querySelectorAll("[data-cc-search]").forEach((e) => e.removeAttribute("data-cc-search"));
  const vis = (el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 40 && r.height > 14 && cs.visibility !== "hidden" && cs.display !== "none" && !el.disabled; };
  const good = /search|sök|keyword|job|title|role|query|position|nyckelord|find|vacanc|what/;
  const bad = /location|city|ort|plats|postal|zip|email|e-mail|mail|newsletter|subscribe|password|phone|name$|where|country|distance|radius/;
  let best = null, bestScore = 0;
  document.querySelectorAll("input[type=search], input[type=text], input:not([type]), input[role=combobox], input[role=searchbox]").forEach((el) => {
    if (!vis(el)) return;
    const meta = clean([el.name, el.id, el.placeholder, el.getAttribute("aria-label"), el.className, el.getAttribute("role"), el.type].join(" "));
    if (bad.test(meta) && !good.test(meta.replace(bad, ""))) return;
    let score = 0;
    if (el.type === "search" || el.getAttribute("role") === "searchbox") score += 2;
    if (good.test(meta)) score += 3;
    if (/job|title|role|position|keyword|nyckelord|vacanc/.test(meta)) score += 3;   // job-specific beats a generic site search
    if (/job|career|position|vacanc|karri/.test(clean(location.href))) score += 1;
    const form = el.closest("form");
    if (form && /search|sök/.test(clean(form.getAttribute("role") + " " + form.className + " " + form.id + " " + form.action))) score += 1;
    if (el.closest("header, nav") && !/job|title|role|position|keyword|nyckelord|vacanc/.test(meta)) return; // a site-wide search in the page header is not the job search
    if (score > bestScore) { best = el; bestScore = score; }
  });
  if (!best || bestScore < 2) return null;
  best.setAttribute("data-cc-search", "1");
  const meta = clean([best.name, best.id, best.placeholder, best.getAttribute("aria-label"), best.className].join(" "));
  // A location box next to the keyword box is often pre-filled from where the visitor is; we clear it later.
  document.querySelectorAll("[data-cc-location]").forEach((e) => e.removeAttribute("data-cc-location"));
  const scope = best.closest("form") || best.parentElement?.parentElement?.parentElement || document;
  const loc = [...scope.querySelectorAll("input[type=text], input[type=search], input:not([type])")].find((x) => x !== best && vis(x) && /location|city|ort|plats|where|place|postal|zip/.test(clean([x.name, x.id, x.placeholder, x.getAttribute("aria-label")].join(" "))));
  if (loc) loc.setAttribute("data-cc-location", "1");
  return { score: bestScore, placeholder: best.placeholder || "", jobSpecific: /job|title|role|position|keyword|nyckelord|vacanc/.test(meta), hasLocation: !!loc };
}

// Finds the "next page" control and tags it data-cc-next. kind says how it was recognised.
function findNextInPage() {
  document.querySelectorAll("[data-cc-next]").forEach((e) => e.removeAttribute("data-cc-next"));
  const vis = (el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 2 && r.height > 2 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const isDisabled = (el) => el.disabled || el.getAttribute("aria-disabled") === "true" || /(^|\s)(disabled|inactive)(\s|$)/i.test(el.className || "") || !!el.closest("[aria-disabled='true'], .disabled, li.disabled, li.inactive");
  const label = (el) => ((el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "")).replace(/\s+/g, " ").trim();
  const text = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();
  const notCarousel = (el) => !/slide|carousel|testimonial|story|image|photo|gallery/i.test(label(el) + " " + (el.className || "") + " " + (el.closest("[class*=carousel i],[class*=slider i],[class*=swiper i]") ? "carousel" : ""));
  const cands = [...document.querySelectorAll("a, button, [role=button], li")].filter((el) => vis(el) && !isDisabled(el) && notCarousel(el));
  const mark = (el, kind) => { el.setAttribute("data-cc-next", "1"); return { kind }; };
  let el = cands.find((c) => c.getAttribute("rel") === "next" && (c.tagName === "A" || c.tagName === "BUTTON"));
  if (el) return mark(el, "rel");
  const nextWord = /\b(next|nästa|weiter|suivant|siguiente)\b/i;
  el = cands.find((c) => (c.tagName === "A" || c.tagName === "BUTTON" || c.getAttribute("role") === "button") && nextWord.test(label(c)));
  if (el) return mark(el, "aria");
  el = cands.find((c) => (c.tagName === "A" || c.tagName === "BUTTON") && text(c).length <= 18 && /^\W*(next|nästa)( page| sida)?\W*$/i.test(text(c)));
  if (el) return mark(el, "text");
  el = cands.find((c) => (c.tagName === "A" || c.tagName === "BUTTON") && /^[›»>→▶❯]$/.test(text(c)));
  if (el) return mark(el, "symbol");
  // numbered pagination: click the number after the current one
  const pagers = [...document.querySelectorAll("[class*='pagination' i], [class*='paging' i], [class*='pager' i], nav[aria-label*='pag' i], [role=navigation][aria-label*='pag' i]")];
  for (const p of pagers) {
    const items = [...p.querySelectorAll("a, button, li")].filter((x) => vis(x) && /^\d{1,3}$/.test(text(x)));
    const cur = items.find((x) => x.getAttribute("aria-current") === "page" || x.getAttribute("aria-current") === "true" || /(^|\s)(active|current|selected)(\s|$)/i.test(x.className || "") || (x.parentElement && /(^|\s)(active|current|selected)(\s|$)/i.test(x.parentElement.className || "")));
    if (!cur) continue;
    const want = String(Number(text(cur)) + 1);
    const nx = items.find((x) => text(x) === want && !isDisabled(x) && (x.tagName === "A" || x.tagName === "BUTTON"));
    if (nx) return mark(nx, "number");
  }
  const more = /(load more|show more|view more|see more|more jobs|more results|more positions|visa fler|visa mer|ladda fler|fler jobb)/i;
  el = cands.find((c) => (c.tagName === "A" || c.tagName === "BUTTON" || c.getAttribute("role") === "button") && text(c).length <= 30 && more.test(text(c) + " " + label(c)));
  if (el) return mark(el, "more");
  return null;
}

// A link that leads to the site's job search / list of openings.
function findJobsLinkInPage() {
  const re = /\b(search (for )?(jobs|roles|vacancies|positions)|find (a |your )?(job|role)|(open|current|all|available) (positions|roles|vacancies|openings|jobs)|view (all )?(jobs|openings|positions|vacancies)|browse (all )?(jobs|roles)|see (all |our )?(open )?(jobs|positions|vacancies|roles)|job (search|openings|listings)|lediga (jobb|tjänster)|sök (lediga )?(jobb|tjänster)|alla (jobb|tjänster)|jobs? at )\b/i;
  const skip = /^(mailto:|tel:|javascript:|#)|linkedin\.com|facebook\.com|twitter\.com|instagram\.com|youtube\.com/i;
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const cands = [];
  document.querySelectorAll("a[href]").forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (skip.test(href) || !vis(a)) return;
    const t = ((a.textContent || "") + " " + (a.getAttribute("aria-label") || "")).replace(/\s+/g, " ").trim();
    if (!t || t.length > 80 || !re.test(t)) return;
    try { cands.push({ href: new URL(href, location.href).href, len: t.length }); } catch { /* skip */ }
  });
  cands.sort((a, b) => a.len - b.len);
  return cands.length ? cands[0].href : null;
}

// Clicks the cookie banner's accept button, if there is one.
function acceptCookiesInPage() {
  const accept = /^(accept( all)?( cookies)?|allow( all)?( cookies)?|i agree|agree|ok(ay)?|got it|godkänn( alla)?|acceptera( alla)?|tillåt( alla)?|jag godkänner)\W*$/i;
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2; };
  const known = document.querySelector("#onetrust-accept-btn-handler, #CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll, #CybotCookiebotDialogBodyButtonAccept, button[id*='accept' i][id*='cookie' i], .cc-allow, .cc-accept, [data-testid='uc-accept-all-button']");
  if (known && vis(known)) { known.click(); return true; }
  const box = [...document.querySelectorAll("[id*='cookie' i], [class*='cookie' i], [id*='consent' i], [class*='consent' i], [id*='gdpr' i], [class*='gdpr' i], [id*='cmp' i], [role=dialog]")].filter(vis);
  for (const b of box) {
    const btn = [...b.querySelectorAll("button, a[role=button], a")].find((x) => vis(x) && accept.test((x.textContent || "").replace(/\s+/g, " ").trim()));
    if (btn) { btn.click(); return true; }
  }
  return false;
}

// ─────────────────────────── crawl ───────────────────────────
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function crawlCompany(company, criteria, opts = {}) {
  const startedAt = Date.now();
  const deadline = startedAt + (opts.budgetMs || 120000);
  const timeLeft = () => deadline - Date.now();
  const keywords = (criteria.keywords || []).map((k) => String(k).trim()).filter(Boolean).slice(0, MAX_TERMS);
  const jobs = new JobSet();
  const diag = { searches: 0, pages: 0, hops: 0, searchBox: false, stoppedEarly: false, method: "listing" };

  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
    locale: "en-GB", viewport: { width: 1366, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  let inflight = 0, jsonJobs = 0;
  try {
    await context.route("**/*", (route) => {
      const req = route.request(), type = req.resourceType();
      if (type === "image" || type === "media" || type === "font") return route.abort();
      if (/google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|clarity\.ms|linkedin\.com\/px|adsrvr|criteo/i.test(req.url())) return route.abort();
      return route.continue();
    });
    page.on("request", () => { inflight++; });
    page.on("requestfinished", () => { inflight = Math.max(0, inflight - 1); });
    page.on("requestfailed", () => { inflight = Math.max(0, inflight - 1); });
    page.on("response", async (resp) => {
      try {
        if (!/json/i.test(resp.headers()["content-type"] || "")) return;
        if (Number(resp.headers()["content-length"] || 0) > 3e6) return;
        const found = jobsFromJson(await resp.json(), page.url());
        found.forEach((j) => { if (jobs.add(j, true)) jsonJobs++; });
      } catch { /* not JSON we can read */ }
    });

    const quiet = async () => {
      const t0 = Date.now();
      let calmSince = Date.now();
      while (Date.now() - t0 < QUIET_CAP_MS && timeLeft() > 0) {
        if (inflight > 0) calmSince = Date.now();
        else if (Date.now() - calmSince >= QUIET_MS) return;
        await sleep(100);
      }
    };
    const collect = async () => {
      let added = 0;
      try {
        const found = await page.evaluate(domExtractInPage, { jobHref: JOB_HREF, hasId: HAS_ID, generic: GENERIC_LINK_TEXT });
        found.forEach((j) => { if (jobs.add(j, false)) added++; });
      } catch { /* page navigated mid-read */ }
      return added;
    };
    const signature = async () => {
      try { return await page.evaluate(() => [...document.querySelectorAll("a[href]")].slice(0, 400).map((a) => a.getAttribute("href")).join("|").length + ":" + document.body.innerText.length); } catch { return ""; }
    };
    const dismissOverlays = async () => { try { if (await page.evaluate(acceptCookiesInPage)) { await sleep(400); await quiet(); } } catch { /* page navigating */ } };
    const go = async (url) => { await page.goto(url, { waitUntil: "domcontentloaded" }); await quiet(); try { await page.evaluate(acceptCookiesInPage); await sleep(300); } catch { /* none */ } await quiet(); };

    // Walks the result pages of whatever is currently showing.
    const paginate = async () => {
      for (let i = 0; i < MAX_PAGES && timeLeft() > 5000; i++) {
        diag.pages++;
        await collect();
        const before = await signature();
        const nxt = await page.evaluate(findNextInPage);
        if (nxt) {
          try { await page.locator("[data-cc-next]").first().click({ timeout: 4000 }); } catch { break; }
          await quiet();
          let after = await signature();
          if (after === before) { await sleep(1200); await quiet(); after = await signature(); }
          if (after === before) break; // nothing changed: that was the last page
          continue;
        }
        // no Next control: try scrolling for more results (infinite scroll), then stop
        let progressed = false;
        for (let s = 0; s < MAX_SCROLLS && timeLeft() > 4000; s++) {
          const b = await signature();
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          await quiet();
          const a = await signature();
          if (a === b) break;
          progressed = true;
          await collect();
        }
        if (!progressed) break;
      }
    };

    await go(company.careerSite);
    await dismissOverlays();
    let listingUrl = page.url();
    // Some career pages just link out to a known job platform (Workday, Greenhouse, ...): hand over to its direct reader
    if (opts.atsInHtml && !company.directResults) {
      await collect();
      if (!jobs.size) { const ats = opts.atsInHtml(await page.content()); if (ats) { diag.handoff = ats; return { jobs: [], diag, handoff: ats }; } }
    }
    // A career landing page often has no search: follow its "open positions" link
    let box = await page.evaluate(findSearchBoxInPage);
    for (let hop = 0; !company.directResults && (!box || !box.jobSpecific) && hop < MAX_HOPS && timeLeft() > 20000; hop++) {
      const next = await page.evaluate(findJobsLinkInPage);
      if (!next || next === page.url()) break;
      if (opts.isKnownAts && opts.isKnownAts(next)) { diag.handoff = next; return { jobs: [], diag, handoff: next }; }
      diag.hops++;
      await go(next);
      await dismissOverlays();
      listingUrl = page.url();
      box = await page.evaluate(findSearchBoxInPage); // the page changed, so a box found before the hop no longer exists
    }
    if (opts.isKnownAts && opts.isKnownAts(page.url()) && page.url() !== company.careerSite) { diag.handoff = page.url(); return { jobs: [], diag, handoff: page.url() }; }
    diag.searchBox = !!box;

    if (company.directResults || !box || !keywords.length) {
      // No search to type into (or nothing to search for): read the whole listing
      diag.method = company.directResults ? "results page" : "listing";
      await paginate();
    } else {
      diag.method = "search";
      for (let t = 0; t < keywords.length && timeLeft() > 12000; t++) {
        if (t > 0) { await go(listingUrl); await dismissOverlays(); if (!(await page.evaluate(findSearchBoxInPage))) break; }
        const input = page.locator("[data-cc-search]").first();
        try {
          await dismissOverlays();
          const locInput = page.locator("[data-cc-location]").first();
          if (await locInput.count()) { await locInput.fill("", { timeout: 2000 }).catch(() => {}); }
          await input.fill(keywords[t]);
          const before = await signature();
          await input.press("Enter");
          await quiet();
          if ((await signature()) === before) {
            // Enter did nothing: press a search button in the same form / container
            await page.evaluate(() => {
              const el = document.querySelector("[data-cc-search]"); if (!el) return;
              const scope = el.closest("form") || el.parentElement?.parentElement || document;
              const b = [...scope.querySelectorAll("button, input[type=submit], [role=button]")].find((x) => /search|sök|find|go|submit/i.test((x.textContent || "") + (x.getAttribute("aria-label") || "") + (x.value || "")));
              if (b) b.click();
            });
            await quiet();
          }
          diag.searches++;
          await paginate();
        } catch (e) { diag.searchError = diag.searchError || String((e && e.message) || e).split("\n")[0].slice(0, 160); /* this term failed; carry on with the next */ }
      }
      if (!jobs.size) { diag.method = "listing"; await go(listingUrl); await paginate(); } // search produced nothing readable: fall back to the whole listing
    }
    if (timeLeft() <= 5000) diag.stoppedEarly = true;
  } finally {
    await context.close().catch(() => {});
  }
  diag.jsonJobs = jsonJobs;
  diag.seconds = Math.round((Date.now() - startedAt) / 100) / 10;
  return { jobs: jobs.list(), diag };
}

module.exports = { crawlCompany, getBrowser, closeBrowser, jobsFromJson, looksLikeJob, JobSet, domExtractInPage, findSearchBoxInPage, findNextInPage, findJobsLinkInPage, JOB_HREF, HAS_ID, GENERIC_LINK_TEXT };
