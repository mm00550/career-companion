const { onRequest } = require("firebase-functions/v2/https");
const cheerio = require("cheerio");
const Anthropic = require("@anthropic-ai/sdk");
const { zodOutputFormat } = require("@anthropic-ai/sdk/helpers/zod");
const { z } = require("zod");
const { keywordMatchesLevel } = require("./titleMatch");

const UA = "Mozilla/5.0 (compatible; JobScanner/1.0; +https://job-search-tracker-ddace.web.app)";

// Workday-hosted career sites (myworkdayjobs.com) serve postings from a
// client-side JSON API, same principle as the other KNOWN_ATS entries below —
// just with a tenant/datacenter/site path to pull out of the URL first.
// Matches both a direct Workday URL and one with a locale prefix (e.g. "/en-US/").
const WORKDAY_URL_RE = /https?:\/\/([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/"'?#\s]+)/i;
const WORKDAY_PAGE_SIZE = 20; // Workday's CXS API rejects a larger "limit" with HTTP 400
const WORKDAY_MAX_PAGES = 20; // reasonable cap — up to 400 postings, well past a typical company's open reqs
// Workday's search API only gives a vague "N Locations" summary for a
// multi-location posting — the actual per-location breakdown isn't in this
// endpoint's response. The posting's own URL does embed one real location
// though (e.g. "/job/Gothenburg/Senior-Product-Manager..."), so that's used
// as a fallback whenever locationsText is just a bare count like this —
// otherwise a location-filtered search wrongly excludes postings that are
// genuinely open in the requested city, just not the only one listed.
const VAGUE_LOCATION_COUNT = /^\d+\s+Locations?$/i;
function workdayLocationFromPath(externalPath) {
  const m = (externalPath || "").match(/^\/job\/([^/]+)\//);
  return m ? decodeURIComponent(m[1]).replace(/-/g, " ").trim() : "";
}
async function fetchWorkdayJobs(tenant, wd, site) {
  const jobs = [];
  for (let page = 0; page < WORKDAY_MAX_PAGES; page++) {
    const r = await fetch(`https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appliedFacets: {}, limit: WORKDAY_PAGE_SIZE, offset: page * WORKDAY_PAGE_SIZE, searchText: "" }),
    });
    if (!r.ok) break;
    const data = await r.json();
    const postings = data.jobPostings || [];
    postings.forEach((j) => {
      if (!j.title) return;
      const location = (j.locationsText && !VAGUE_LOCATION_COUNT.test(j.locationsText))
        ? j.locationsText
        : workdayLocationFromPath(j.externalPath) || j.locationsText || "";
      jobs.push({
        title: j.title,
        location,
        workModel: j.remoteType || "", // "On-Site" / "Hybrid" / "Remote" — Workday's own field, not available from generic scraping
        url: `https://${tenant}.${wd}.myworkdayjobs.com/${site}${j.externalPath}`,
      });
    });
    // Workday's own "total" field is unreliable across pages (comes back 0
    // on later pages even mid-list) — a short page is the only trustworthy
    // end-of-list signal.
    if (postings.length < WORKDAY_PAGE_SIZE) break;
  }
  return jobs;
}

// Capgemini's own career-site widget (a custom "cg-jobs" WordPress plugin,
// not a third-party ATS) renders entirely client-side from a bespoke Azure
// API — reverse-engineered from its bundled widget JS
// (cg-jobs-search-frontend.build.js): GET .../api/job-search accepts
// search/country_code/page/size and returns real, indexed job postings.
// Unlike every other KNOWN_ATS entry below (which fetch everything and let
// matchesCriteria filter afterwards), this API supports genuine server-side
// full-text search, so pinned Role Titles are sent as real "search" queries
// here rather than only filtering the full list after the fact.
const CAPGEMINI_API = "https://cg-jobstream-api.azurewebsites.net/api/job-search";
const CAPGEMINI_PAGE_SIZE = 100;
const CAPGEMINI_MAX_PAGES = 5; // up to 500 postings per query, well past what one country/keyword returns
function capgeminiCountryCode(url) {
  try {
    const u = new URL(url);
    const qp = u.searchParams.get("country_code");
    if (qp) return qp;
    // Capgemini locale paths look like /se-en/careers/... — fall back to
    // pulling the code from there when the URL wasn't copied with the query
    // string intact.
    const seg = u.pathname.split("/").find((s) => /^[a-z]{2}-[a-z]{2}$/i.test(s));
    return seg || "";
  } catch {
    return "";
  }
}
async function fetchCapgeminiPage(countryCode, search, page) {
  const params = new URLSearchParams({ page: String(page), size: String(CAPGEMINI_PAGE_SIZE) });
  if (countryCode) params.set("country_code", countryCode);
  if (search) params.set("search", search);
  const r = await fetch(`${CAPGEMINI_API}?${params.toString()}`, { headers: { "User-Agent": UA } });
  if (!r.ok) return { data: [], count: 0 };
  return r.json();
}
async function fetchCapgeminiJobs(url, criteria) {
  const countryCode = capgeminiCountryCode(url);
  const keywords = ((criteria && criteria.keywords) || []).map((k) => k.trim()).filter(Boolean);
  // No pinned Role Titles → nothing to search for, just page through every
  // open role for that country (same "no filter = show everything" rule
  // matchesCriteria applies everywhere else).
  const searches = keywords.length ? keywords : [""];
  const byId = new Map();
  for (const search of searches) {
    for (let page = 1; page <= CAPGEMINI_MAX_PAGES; page++) {
      const data = await fetchCapgeminiPage(countryCode, search, page);
      const postings = data.data || [];
      postings.forEach((j) => {
        if (!j.title || byId.has(j.id)) return;
        byId.set(j.id, {
          title: j.title,
          location: j.location || "",
          url: j.apply_job_url || j.wp_url || url,
        });
      });
      if (postings.length < CAPGEMINI_PAGE_SIZE || page * CAPGEMINI_PAGE_SIZE >= (data.count || 0)) break;
    }
  }
  return Array.from(byId.values());
}

// Known ATS platforms expose stable JSON APIs — far more reliable than scraping
// the rendered HTML, so we try to match the career site URL against these first.
const KNOWN_ATS = [
  {
    name: "workday",
    test: (url) => WORKDAY_URL_RE.test(url),
    fetchJobs: async (url) => {
      const m = url.match(WORKDAY_URL_RE);
      if (!m) return [];
      return fetchWorkdayJobs(m[1], m[2], m[3]);
    },
  },
  {
    name: "greenhouse",
    test: (url) => /greenhouse\.io/.test(url),
    fetchJobs: async (url) => {
      const board = (url.match(/greenhouse\.io\/([^/?#]+)/) || [])[1];
      if (!board) return [];
      const r = await fetch(`https://boards-api.greenhouse.io/v1/boards/${board}/jobs`);
      if (!r.ok) return [];
      const data = await r.json();
      return (data.jobs || []).map((j) => ({
        title: j.title,
        location: j.location && j.location.name || "",
        url: j.absolute_url,
      }));
    },
  },
  {
    name: "lever",
    test: (url) => /lever\.co/.test(url),
    fetchJobs: async (url) => {
      const company = (url.match(/lever\.co\/([^/?#]+)/) || [])[1];
      if (!company) return [];
      const r = await fetch(`https://api.lever.co/v0/postings/${company}?mode=json`);
      if (!r.ok) return [];
      const data = await r.json();
      return (data || []).map((j) => ({
        title: j.text,
        location: (j.categories && j.categories.location) || "",
        url: j.hostedUrl,
      }));
    },
  },
  {
    name: "capgemini",
    test: (url) => /capgemini\.com/i.test(url),
    fetchJobs: fetchCapgeminiJobs,
  },
  {
    name: "smartrecruiters",
    test: (url) => /smartrecruiters\.com/.test(url),
    fetchJobs: async (url) => {
      const company = (url.match(/smartrecruiters\.com\/([^/?#]+)/) || [])[1];
      if (!company) return [];
      const r = await fetch(`https://api.smartrecruiters.com/v1/companies/${company}/postings`);
      if (!r.ok) return [];
      const data = await r.json();
      return (data.content || []).map((j) => ({
        title: j.name,
        location: (j.location && [j.location.city, j.location.country].filter(Boolean).join(", ")) || "",
        url: j.applyUrl || j.ref || "",
      }));
    },
  },
];

// A career page that just links out to a known job platform: returns that platform URL (used to hand over to its direct reader)
function atsUrlInHtml(html) {
  const urls = (html || "").match(/https?:\/\/[^\s"'<>\\)]+/g) || [];
  return urls.find((u) => !/capgemini\.com/i.test(u) && KNOWN_ATS.some((a) => a.test(u))) || null;
}

// Job-posting URL patterns, English and Swedish — Swedish boards use "jobb",
// "tjänst(er)", "annons(er)" where English ones use "job(s)"/"career(s)" etc.
const JOB_HREF = /\/(jobs?|vacanc\w*|careers?|positions?|openings?|jobb|tj[aä]nster?|annons(er)?|lediga-jobb)\//i;
// An individual posting almost always carries some kind of unique id in the
// URL (a UUID, a run of digits, or a short opaque hex id like ledigajobb.se's
// "/jobb/cc29e5/...") — a category/filter link in the same nav (e.g.
// "/jobb/re-stockholms-lan/") typically doesn't, so this is what tells a real
// listing apart from navigation on the same search-results page.
const HAS_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4,}|(?:^|\/)[0-9a-f]{6,}(?:\/|$)/i;
// Many sites put the actual job title in a heading next to the link rather
// than in the link's own text (the link just says "see job details" or
// similar) — these are the generic phrases that trigger falling back to a
// nearby heading instead of trusting the link text.
const GENERIC_LINK_TEXT = /^(läs mer|read more|view job|see job|apply|ansök|se jobbdetaljer|more info|details?|show more|visa mer)$/i;

// Best-effort fallback for everything else: pull embedded SSR JSON (Next.js
// __NEXT_DATA__ and similar) when present, otherwise fall back to scanning
// <a> tags whose href looks like a job posting link.
async function fetchGeneric(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`Fetch failed: HTTP ${r.status}`);
  const html = await r.text();

  // Some company career pages (e.g. essity.com/careers) are just a thin
  // wrapper around a Workday-hosted job board — the wrapper's own HTML has
  // no postings in it at all, but it does link out to the real
  // myworkdayjobs.com site, so that's worth checking before falling back to
  // <a>-tag scraping (which would find nothing on a page like that anyway).
  const workdayMatch = html.match(WORKDAY_URL_RE);
  if (workdayMatch) {
    const jobs = await fetchWorkdayJobs(workdayMatch[1], workdayMatch[2], workdayMatch[3]);
    if (jobs.length) return jobs;
  }

  const embedded = extractEmbeddedJobs(html);
  if (embedded.length) return embedded;

  const $ = cheerio.load(html);
  const jobs = [];
  // Some sites (e.g. ledigajobb.se) wrap the same posting in several <a>
  // tags — a title link, plus separate location/tag badges pointing at the
  // same URL with just "Göteborg" or "Distans" as their text — so results
  // are deduped by absolute URL, keeping whichever text is most descriptive.
  const byUrl = new Map();
  $("a").each((_, el) => {
    const href = $(el).attr("href");
    if (!href || !JOB_HREF.test(href) || !HAS_ID.test(href)) return;
    let title = $(el).text().trim().replace(/\s+/g, " ");
    if (!title || title.length < 4 || title.length > 120 || GENERIC_LINK_TEXT.test(title)) {
      const card = $(el).closest("article, li, div[class*='card'], div[class*='job']");
      const heading = card.find("h1,h2,h3,h4,[class*='title'],[class*='heading']").first().text().trim().replace(/\s+/g, " ");
      title = heading || $(el).attr("aria-label") || "";
    }
    if (!title || title.length < 4 || title.length > 160) return;
    try {
      const absUrl = new URL(href, url).href;
      const existing = byUrl.get(absUrl);
      if (existing) {
        if (title.length > existing.title.length) existing.title = title;
        return;
      }
      const job = { title, url: absUrl, location: "" };
      byUrl.set(absUrl, job);
      jobs.push(job);
    } catch { /* invalid href */ }
  });
  return jobs;
}

function extractEmbeddedJobs(html) {
  const scriptMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!scriptMatch) return [];
  try {
    const data = JSON.parse(scriptMatch[1]);
    return findJobArray(data, 0);
  } catch {
    return [];
  }
}

function findJobArray(node, depth) {
  if (depth > 6 || !node || typeof node !== "object") return [];
  if (Array.isArray(node)) {
    const looksLikeJobs = node.length > 0 && node.every(
      (o) => o && typeof o === "object" && ("title" in o || "name" in o)
    );
    if (looksLikeJobs) {
      return node.map((o) => ({
        title: o.title || o.name,
        company: o.company || o.employer || (o.company && o.company.name) || (o.employer && o.employer.name) || "",
        location: (o.location && (o.location.name || o.location)) || o.city || "",
        url: o.url || o.absolute_url || o.link || "",
      }));
    }
    return node.flatMap((item) => findJobArray(item, depth + 1));
  }
  return Object.values(node).flatMap((v) => findJobArray(v, depth + 1));
}

// A pinned role title like "Senior Project Manager" should also surface a
// close variant like "Senior IT Project Manager" — a plain substring check
// misses that entirely since neither string contains the other. Instead,
// every significant word in the search term has to appear somewhere in the
// job title (any order, other words allowed in between) — a word-set match
// rather than a phrase match. This is a strict superset of substring
// matching (anything that used to match still does), so it only ever
// surfaces more, never fewer, results than before.
function titleWords(str) {
  return (str || "").toLowerCase().match(/[a-z0-9]+/g) || [];
}
// Exact match, or one word is a prefix of the other — catches plain plurals
// ("Solution" / "Solutions") and other near-variants without needing a real
// stemming library. Skipped for words under 3 chars (e.g. "IT", "AI") so a
// short acronym doesn't prefix-match half the dictionary.
function wordMatches(a, b) {
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  return a.startsWith(b) || b.startsWith(a);
}
function keywordMatches(title, keyword) {
  const kwWords = titleWords(keyword);
  if (!kwWords.length) return false;
  const titleWordList = titleWords(title);
  return kwWords.every((kw) => titleWordList.some((tw) => wordMatches(tw, kw)));
}

// English/Swedish equivalents for search criteria — job ads on Swedish
// company sites often use the Swedish term even when Candidate searches in
// English (e.g. "Göteborg" instead of "Gothenburg"). Add more groups here as
// needed. sameGroup() also still falls back to plain substring containment
// for anything not listed, so this only adds matches, never removes any.
const SYNONYM_GROUPS = [
  ["gothenburg", "göteborg", "goteborg"],
  ["remote", "distans"],
  ["on-site", "onsite", "on site", "på plats", "pa plats", "på kontoret"],
];
function sameGroup(a, b) {
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  return SYNONYM_GROUPS.some((g) => g.some((x) => a.includes(x)) && g.some((x) => b.includes(x)));
}

function matchesCriteria(job, criteria) {
  const title = job.title || "";
  const location = (job.location || "").toLowerCase();
  const workModel = (job.workModel || "").toLowerCase();
  const keywords = (criteria.keywords || []).map((k) => k.trim()).filter(Boolean);
  const locFilter = (criteria.location || "").toLowerCase().trim();
  const workModelFilter = (criteria.workModel || "").toLowerCase().trim();
  // No keywords/role titles pinned at all → nothing to filter by title, so
  // every open role from the site is included (capped by offset/limit below,
  // same as any other search).
  // criteria.matchLevel (1 very loose … 5 exact) comes from the app's "Match closeness" slider; see titleMatch.js.
  // An older app version sends none, which means the original rule.
  const keywordMatch = !keywords.length || keywords.some((k) => keywordMatchesLevel(title, k, criteria.matchLevel));
  const locationMatch = !locFilter || !location || sameGroup(location, locFilter);
  // workModel (On-site/Hybrid/Remote) is only populated for Workday-sourced
  // jobs today (see fetchWorkdayJobs) — generic scraping has no structured
  // field for it. A job with no workModel data passes through regardless,
  // same permissive rule as an unknown location.
  const workModelMatch = !workModelFilter || !workModel || sameGroup(workModel, workModelFilter);
  return keywordMatch && locationMatch && workModelMatch;
}

exports.scanWatchlist = onRequest({ cors: true, timeoutSeconds: 120, region: "us-central1" }, async (req, res) => {
  const { companies = [], criteria = {} } = req.body || {};
  const offset = Math.max(0, Number(req.body && req.body.offset) || 0);
  const limit = Math.min(500, Math.max(1, Number(req.body && req.body.limit) || 100));
  const results = [];

  for (const company of companies) {
    if (!company.careerSite) continue;
    let jobs = [];
    let source = "generic";
    try {
      const ats = KNOWN_ATS.find((a) => a.test(company.careerSite));
      if (ats) {
        jobs = await ats.fetchJobs(company.careerSite, criteria);
        source = ats.name;
      } else {
        jobs = await fetchGeneric(company.careerSite);
      }
      const matched = jobs.filter((j) => matchesCriteria(j, criteria));
      results.push({
        company: company.company,
        companyId: company.id,
        source,
        jobs: matched.slice(offset, offset + limit),
        totalFound: jobs.length,
        totalMatched: matched.length,
        hasMore: offset + limit < matched.length,
        nextOffset: offset + limit,
      });
    } catch (e) {
      results.push({ company: company.company, companyId: company.id, error: e.message, jobs: [] });
    }
  }

  res.json({ results, scannedAt: new Date().toISOString() });
});

// ── scanCompany: the smarter company search ─────────────────────────────────────────────────
// Known job platforms (Workday, Greenhouse, Lever, SmartRecruiters, Capgemini) are read through their own
// fast data feeds. Everything else is opened in a real headless browser (see browserScan.js): it finds the
// site's own job search, searches each pinned role title, clicks through every page of results and reads
// the postings. A career page that only links out to a known platform is handed over to that platform's reader.
// If the browser can't be used, the old plain-HTML reader is the fallback. scanWatchlist (above) is unchanged.
const CRAWL_BUDGET_MS = 150000;       // per company; the app allows a little more than this
const crawlCache = new Map();         // keeps a finished crawl for a few minutes so "Next 100" doesn't crawl again
const CRAWL_CACHE_MS = 10 * 60 * 1000;
function isKnownPlatformUrl(u) { return !/capgemini\.com/i.test(u) && KNOWN_ATS.some((a) => a.test(u)); }
function describeCrawl(d) {
  if (!d) return "";
  if (d.method === "search") return `searched ${d.searches} role title${d.searches === 1 ? "" : "s"}, read ${d.pages} result page${d.pages === 1 ? "" : "s"}`;
  if (d.method === "results page") return `read ${d.pages} result page${d.pages === 1 ? "" : "s"}`;
  return `no job search found; read ${d.pages} page${d.pages === 1 ? "" : "s"} of the listing`;
}
async function scanOneCompany(company, criteria, offset, limit) {
  const base = { company: company.company, companyId: company.id };
  try {
    let jobs = [], source = "generic", note = "";
    const direct = KNOWN_ATS.find((a) => a.test(company.careerSite));
    if (direct && !company.directResults) {
      jobs = await direct.fetchJobs(company.careerSite, criteria);
      source = direct.name;
    } else {
      const key = [company.careerSite, company.directResults ? "direct" : "", (criteria.keywords || []).join(",")].join("|");
      let crawl = (crawlCache.get(key) || {}).crawl;
      if (crawl && Date.now() - crawlCache.get(key).at > CRAWL_CACHE_MS) crawl = null;
      let crawlError = null;
      if (!crawl) {
        try {
          const { crawlCompany } = require("./browserScan");
          crawl = await crawlCompany(company, criteria, {
            budgetMs: CRAWL_BUDGET_MS,
            isKnownAts: isKnownPlatformUrl,
            atsInHtml: (html) => atsUrlInHtml(html),
          });
          if (crawlCache.size > 40) crawlCache.delete(crawlCache.keys().next().value);
          crawlCache.set(key, { crawl, at: Date.now() });
        } catch (e) { crawlError = e; }
      }
      if (crawl && crawl.handoff) {
        const ats = KNOWN_ATS.find((a) => a.test(crawl.handoff));
        jobs = await ats.fetchJobs(crawl.handoff, criteria);
        source = ats.name; note = "followed the career page to its job platform";
      } else if (crawl) {
        jobs = crawl.jobs; source = "browser"; note = describeCrawl(crawl.diag);
        if (crawl.diag && crawl.diag.stoppedEarly) note += " (stopped at the time limit)";
        if (crawl.diag && crawl.diag.searchError && !jobs.length) note += ` [search step failed: ${crawl.diag.searchError}]`;
      }
      if (!jobs.length) {
        // browser unavailable or found nothing: try the plain page reader before giving up
        try {
          const plain = await fetchGeneric(company.careerSite);
          if (plain.length) { jobs = plain; source = "generic"; note = "read the career page directly"; }
        } catch (e) { if (crawlError) throw crawlError; if (!crawl) throw e; }
      }
    }
    const matched = jobs.filter((j) => matchesCriteria(j, criteria));
    return {
      ...base, source, note, jobs: matched.slice(offset, offset + limit),
      totalFound: jobs.length, totalMatched: matched.length,
      hasMore: offset + limit < matched.length, nextOffset: offset + limit,
    };
  } catch (e) {
    return { ...base, error: String((e && e.message) || e).split("\n")[0].slice(0, 200), jobs: [] };
  }
}
exports.scanCompany = onRequest({ cors: true, region: "us-central1", memory: "2GiB", timeoutSeconds: 300, concurrency: 1, maxInstances: 10 }, async (req, res) => {
  const { companies = [], criteria = {} } = req.body || {};
  const offset = Math.max(0, Number(req.body && req.body.offset) || 0);
  const limit = Math.min(500, Math.max(1, Number(req.body && req.body.limit) || 100));
  const results = [];
  for (const company of companies) {
    if (!company.careerSite) continue;
    results.push(await scanOneCompany(company, criteria, offset, limit));
  }
  res.json({ results, scannedAt: new Date().toISOString() });
});

// Same approach as scanWatchlist, but for general job-board search-result
// pages instead of a single company's career page. The caller resolves each
// site's real search URL (Search URL template with {q}/{location} filled in)
// client-side and sends it here already-built — this function just fetches
// and parses whatever URL it's given. Arbetsförmedlingen is deliberately not
// routed through here — it has its own real API, called directly from the
// browser. LinkedIn is deliberately never sent here either — scraping it
// violates their Terms of Service; that stays a manual "Open" link only.
exports.scanJobSites = onRequest({ cors: true, timeoutSeconds: 120, region: "us-central1" }, async (req, res) => {
  const { sites = [], criteria = {} } = req.body || {};
  const results = [];

  for (const site of sites) {
    if (!site.url) continue;
    let jobs = [];
    let matchedVia = "generic";
    try {
      const ats = KNOWN_ATS.find((a) => a.test(site.url));
      if (ats) {
        jobs = await ats.fetchJobs(site.url, criteria);
        matchedVia = ats.name;
      } else {
        jobs = await fetchGeneric(site.url);
      }
      results.push({
        source: site.source,
        sourceId: site.id,
        matchedVia,
        jobs: jobs.filter((j) => matchesCriteria(j, criteria)),
        totalFound: jobs.length,
      });
    } catch (e) {
      results.push({ source: site.source, sourceId: site.id, error: e.message, jobs: [] });
    }
  }

  res.json({ results, scannedAt: new Date().toISOString() });
});

// Fetches a single job-posting page server-side (avoids the CORS wall the
// browser would hit calling the job site directly) and reduces it to plain
// visible text for the AI matching function below. Deliberately just strips
// markup rather than trying to isolate "the job description" specifically —
// nav/footer noise mostly doesn't hurt the model's read, and heuristics to
// remove it reliably across arbitrary career sites aren't worth the fragility.
const JOB_DESCRIPTION_TEXT_CAP = 15000;
exports.fetchJobDescription = onRequest({ cors: true, timeoutSeconds: 60, region: "us-central1" }, async (req, res) => {
  const { url } = req.body || {};
  if (!url) { res.status(400).json({ error: "A job posting URL is required." }); return; }
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA } });
    if (!r.ok) throw new Error(`Fetch failed: HTTP ${r.status}`);
    const html = await r.text();
    const $ = cheerio.load(html);
    $("script, style, nav, header, footer, noscript, svg").remove();
    const text = $("body").text().replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
    if (!text) throw new Error("No readable text found on that page.");
    res.json({ text: text.slice(0, JOB_DESCRIPTION_TEXT_CAP) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// AI-based job-description-vs-CV match analysis, shaped like the LinkedIn
// dashboard's own score/sections/gaps-fixes format so the two features read
// consistently in the UI. Requires an ANTHROPIC_API_KEY secret — until one is
// configured (Console: this function's Edit page -> Variables & Secrets, or
// `firebase functions:secrets:set ANTHROPIC_API_KEY` via CLI), this returns a
// clear "not configured" error instead of failing opaquely.
const MatchSectionSchema = z.object({
  id: z.string().describe("short slug, e.g. 'skills', 'experience', 'keywords', 'seniority'"),
  name: z.string().describe("display name, e.g. 'Skills Match'"),
  tag: z.string().describe("short descriptor shown under the name, e.g. 'tools & technical skills'"),
  score: z.number().describe("0-10, one decimal allowed, e.g. 7.5"),
  summary: z.string().describe("ONE short sentence, max 15 words, on how well the CV shows this area and the single most useful next step, e.g. 'The next step in responsibility needs clearer evidence.'"),
  gaps: z.array(z.string()).describe("1-3 specific gaps (empty if this area has no real gap)"),
  fixes: z.array(z.string()).describe("the practical fix for the gap at the SAME position in gaps — same length, paired by position"),
});
const TailoringSuggestionSchema = z.object({
  section: z.string().describe("which part of the CV this applies to, e.g. 'Summary' or 'Most recent role'"),
  before: z.string().describe("the relevant current CV wording, or '(not currently present)' if it's missing entirely"),
  after: z.string().describe("a concrete rewritten version that better mirrors the job description's language"),
});
const ChecklistItemSchema = z.object({
  label: z.string(),
  impact: z.enum(["high", "medium", "low"]),
});
const MatchAnalysisSchema = z.object({
  roleTitle: z.string().describe("the job title of the role, taken from the job description"),
  overallScore: z.number().describe("0-100 overall match score"),
  readinessSummary: z.string().describe("2-3 sentence honest summary of how strong this match is and why"),
  sections: z.array(MatchSectionSchema).describe("4-6 sections, e.g. Skills, Experience, Keywords, Seniority Fit"),
  matchedKeywords: z.array(z.string()).describe("important terms/skills from the job description that the CV already covers"),
  missingKeywords: z.array(z.string()).describe("important terms/skills from the job description the CV does not cover"),
  tailoringSuggestions: z.array(TailoringSuggestionSchema).describe("2-4 concrete before/after rewrites"),
  checklist: z.array(ChecklistItemSchema).describe("4-6 ranked action items"),
});

const MATCH_TEXT_CAP = 20000; // per input — keeps the request well within budget on very long CVs/postings

exports.matchJobToCV = onRequest({ cors: true, timeoutSeconds: 120, region: "us-central1", secrets: ["ANTHROPIC_API_KEY"] }, async (req, res) => {
  const { targetRole = "", jobDescription = "", cvText = "" } = req.body || {};
  if (!jobDescription.trim() || !cvText.trim()) {
    res.status(400).json({ error: "Both a job description and a CV are required." });
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    res.status(500).json({ error: "AI matching isn't configured yet — add an ANTHROPIC_API_KEY secret to this function." });
    return;
  }
  try {
    const client = new Anthropic();
    const response = await client.messages.parse({
      model: "claude-opus-5",
      max_tokens: 8000,
      system: "You are an expert technical recruiter and CV coach. Compare the candidate's CV against the job description and target role, and produce an honest, specific, actionable match analysis. Be concrete — quote real phrases from the CV and job description rather than generic advice. If the CV is a strong match, say so; don't manufacture gaps that aren't there. Within each section, gaps and fixes must be the same length and paired by position: fixes[0] addresses gaps[0], and so on.",
      messages: [{
        role: "user",
        content: `Target role: ${targetRole || "(not specified)"}\n\n` +
          `--- JOB DESCRIPTION ---\n${jobDescription.slice(0, MATCH_TEXT_CAP)}\n\n` +
          `--- CANDIDATE'S CV ---\n${cvText.slice(0, MATCH_TEXT_CAP)}`,
      }],
      output_config: { format: zodOutputFormat(MatchAnalysisSchema) },
    });
    if (!response.parsed_output) {
      res.status(502).json({ error: "The AI response could not be parsed. Try again." });
      return;
    }
    res.json(response.parsed_output);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── reviewLinkedIn: in-app LinkedIn "recruiter readiness" review ─────────────────────────────────
// Works on the profile TEXT the person provides (LinkedIn's own Save-to-PDF file, or pasted); it never touches
// linkedin.com. Requires a signed-in user on the invite list with the LinkedIn tab, and allows a few reviews per day.
// All logic and the prompt are in linkedinReview.js.
const { handleReview } = require("./linkedinReview");
exports.reviewLinkedIn = onRequest({ cors: true, region: "europe-north1", memory: "512MiB", timeoutSeconds: 150, secrets: ["ANTHROPIC_API_KEY"] }, async (req, res) => {
  const admin = require("firebase-admin");
  if (!admin.apps.length) admin.initializeApp();
  const db = admin.firestore();
  await handleReview(req, res, {
    verifyIdToken: (token) => admin.auth().verifyIdToken(token),
    getInvite: async (email) => { const snap = await db.collection("allowlist").doc(email).get(); return snap.exists ? snap.data() : null; },
    bumpUsage: (uid, day, delta) => {
      const ref = db.collection("llmUsage").doc(`${uid}_${day}`);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const n = Math.max(0, ((snap.exists && snap.data().count) || 0) + delta);
        tx.set(ref, { count: n, uid, day, updatedAt: new Date() });
        return n;
      });
    },
    makeClient: () => new Anthropic(),
    zodOutputFormat,
  });
});
