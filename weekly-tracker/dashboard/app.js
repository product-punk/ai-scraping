// Client AI-visibility dashboard: tabbed (Overview / Prompts / Visibility / Sentiment /
// Citations / Fan-out / Insights) with a date-range, model, region and prompt filter bar.
//
// Google AI Overview (AI source "google-aio") is tracked per keyword, not per prompt: picking
// it in the AI source menu shows the client's AIO keyword batches (batches.kind = 'aio'),
// renames Prompts to Keywords, hides Fan-out (Google doesn't expose its searches) and adds
// "Triggers AI Overview" and Google organic rank. It is never part of "All models", which
// combines the ChatGPT sources only.
//
// Metric definitions match the aeo-data-analysis skill so dashboard and Excel agree:
//   Visibility      = answers naming the brand / answers (run grain)
//   Cited rate      = answers citing the brand's domain / answers
//   SOV             = brand mentions / (brand + every competitor's mentions)
//   Citation share  = brand-domain citations / all citations
//   Citation SOV    = brand citations / (brand + every competitor's domain citations)
//   AI presence     = average of named rate, cited rate and top-3 rate (share of answers
//                     that put the brand in the top 3 of a ranked list): who is winning overall
// Competitors = the client-declared list plus competitors found in the answers
// (declared === false, added by scripts/competitors.ts). Metrics always use every competitor;
// the "All / Client-declared" switch only narrows which rows the lists show.
//   Fan-out referral= surfaced search results whose domain/URL the answer cited
// Citation categories: "Your site" and "Competitor" are detected here; every other domain
// carries one of the domain-categorising-agent's fixed 16 categories (clients.profile
// domain_categories / category_order), written by scripts/categorise.ts after every scrape.
// A domain not categorised yet falls into "Other"; the dashboard never shows "Unclassified".

const AIO = "google-aio";
const SOURCES = { "chatgpt-scraped": "Live ChatGPT", "openai-api": "OpenAI API", [AIO]: "Google AI Overview" };
const MODELS = { all: "All models", "chatgpt-scraped": "Live ChatGPT", "openai-api": "OpenAI API", [AIO]: "Google AI Overview" };
const MODEL_HINTS = {
	all: "Live ChatGPT and the OpenAI API combined (Google AI Overview is reported on its own)",
	"chatgpt-scraped": "What people see on chatgpt.com, with web search",
	"openai-api": "The OpenAI model answering directly",
	[AIO]: "Google's AI summary above the search results, tracked per keyword",
};
const isAio = () => S.model === AIO;
/** Words for what a row is: prompts for ChatGPT, keywords for Google AI Overview. */
const W = () => (isAio() ? { one: "keyword", many: "keywords", One: "Keyword", Many: "Keywords" } : { one: "prompt", many: "prompts", One: "Prompt", Many: "Prompts" });
/** The tracked list for the current source: the client's prompts, or its AIO keywords. */
const itemList = () => (isAio() ? DATA.client.aio_keywords || [] : DATA.client.prompts);
const CARET = '<svg class="caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
const RANGES = [["latest", "Latest scrape"], ["30", "Last 30 days"], ["90", "Last 90 days"], ["all", "All time"]];
const REGIONS = { 2840: "United States", 2356: "India", 2826: "United Kingdom", 2124: "Canada", 2036: "Australia", 2276: "Germany", 2250: "France", 2724: "Spain", 2372: "Ireland" };
const TABS = [
	["overview", "Overview", '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'],
	["prompts", "Prompts", '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'],
	["visibility", "Visibility", '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'],
	["sentiment", "Sentiment", '<circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01M15 9h.01"/>'],
	["citations", "Citations", '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>'],
	["fanout", "Fan-out", '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'],
	["insights", "Insights", '<path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>'],
	["outreach", "Outreach", '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>'],
];
const SESSION_KEY = "aeo-dash-session";
const USER_KEY = "aeo-dash-user";
// Respect the OS "reduce motion" setting: charts render without their entry animation.
if (window.Chart && matchMedia("(prefers-reduced-motion: reduce)").matches) Chart.defaults.animation = false;

const S = { oview: "relevance", oq: "", tab: "overview", range: "latest", from: null, to: null, model: "chatgpt-scraped", intent: "all", offering: "all", location: "all", locPick: [], locQuery: "", product: "all", prevLine: false, compareComps: true, category: null, sentPrompt: null, sentUgc: "all", keyword: "all", headline: "presence", compSet: "all", allComps: false };
let DATA = null, SESSION = null;
const charts = {};

// ---------- small utils ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const pct = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 100));
const pctTxt = (x) => (pct(x) == null ? "-" : `${pct(x)}%`);
const fmtDate = (d) => new Date(d).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const fmtShort = (d) => new Date(d).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const icon = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const store = {
	get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
	set(k, v) { try { sessionStorage.setItem(k, v); } catch {} },
	del(k) { try { sessionStorage.removeItem(k); } catch {} },
};
const DAY = 86400000;
const muted = (s) => `<span style="color:var(--muted)">${s}</span>`;

// ---------- domains ----------
const TWO_LEVEL = new Set(["co.uk", "gov.uk", "ac.uk", "org.uk", "com.au", "net.au", "org.au", "gov.au", "edu.au", "com.sg", "gov.sg", "edu.sg", "co.in", "ac.in", "edu.in", "gov.in", "org.in", "net.in", "res.in", "nic.in", "co.nz", "govt.nz", "com.br", "gov.br", "co.jp", "ac.jp", "go.jp"]);
function baseDomain(d) {
	const parts = String(d || "").toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
	if (parts.length <= 2) return parts.join(".");
	const last2 = parts.slice(-2).join(".");
	return TWO_LEVEL.has(last2) ? parts.slice(-3).join(".") : last2;
}
function normUrl(u) {
	try {
		const x = new URL(u);
		for (const k of [...x.searchParams.keys()]) if (k.startsWith("utm_")) x.searchParams.delete(k);
		return `${x.hostname.replace(/^www\./, "")}${x.pathname.replace(/\/$/, "")}${x.search}`.toLowerCase();
	} catch { return String(u || "").toLowerCase(); }
}

// ---------- theme ----------
function hexToRgb(h) {
	const m = /^#?([0-9a-f]{6})$/i.exec(String(h || "").trim());
	return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null;
}
function lum([r, g, b]) {
	const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
	return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
function readableOn(rgb, bg, min = 4.5) {
	const target = lum(bg) < 0.5 ? 255 : 0;
	let c = rgb.slice();
	for (let i = 0; i < 24 && contrast(c, bg) < min; i++) c = c.map((v) => v + (target - v) * 0.12);
	return c.map(Math.round);
}
const currentTheme = () => (document.documentElement.dataset.theme === "light" ? "light" : "dark");
function applyTheme(branding) {
	const card = currentTheme() === "light" ? [255, 255, 255] : [30, 30, 30];
	const root = document.documentElement.style;
	const p = hexToRgb(branding?.primary);
	if (!p) { for (const v of ["--brand", "--brand-2", "--brand-soft", "--on-brand"]) root.removeProperty(v); return; }
	const brand = readableOn(p, card);
	const second = hexToRgb(branding?.accent);
	const brand2 = second ? readableOn(second, card) : brand.map((v) => Math.round(v * 0.7 + (card[0] > 128 ? 0 : 255) * 0.3));
	root.setProperty("--brand", `rgb(${brand.join(",")})`);
	root.setProperty("--brand-2", `rgb(${brand2.join(",")})`);
	root.setProperty("--brand-soft", `rgba(${brand.join(",")},${card[0] > 128 ? 0.1 : 0.14})`);
	root.setProperty("--on-brand", contrast(brand, [255, 255, 255]) >= contrast(brand, [11, 11, 11]) ? "#ffffff" : "#0b0b0b");
}
const SUN = icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>');
const MOON = icon('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>');
const themeButton = (labelled = false) => {
	const next = currentTheme() === "dark" ? "light" : "dark";
	const label = next === "light" ? "Light mode" : "Dark mode";
	return `<button class="icon-btn${labelled ? " wide" : ""}" id="theme-toggle" type="button" aria-label="Switch to ${next} mode" title="Switch to ${next} mode">${next === "light" ? SUN : MOON}${labelled ? `<span>${label}</span>` : ""}</button>`;
};
function toggleTheme() {
	const next = currentTheme() === "dark" ? "light" : "dark";
	document.documentElement.dataset.theme = next;
	try { localStorage.setItem("aeo-dash-theme", next); } catch {}
	applyTheme(DATA?.client?.branding);
	if (DATA) return renderApp();
	const holder = document.createElement("span");
	holder.innerHTML = themeButton();
	document.getElementById("theme-toggle")?.replaceWith(holder.firstChild);
	document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
}

async function rpc(fn, body) {
	const cfg = window.TRACKER_CONFIG || {};
	const res = await fetch(`${cfg.url}/rest/v1/rpc/${fn}`, {
		method: "POST",
		headers: { apikey: cfg.key, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
	return res.json();
}

// ---------- data indexes ----------
let CLIENT_DOMAIN = "", COMP_DOMAINS = new Map(), CITES_BY_RUN = new Map(), FANOUT_BY_RUN = new Map(), SENT_BY_RUN = new Map(), CAT_MAP = new Map(), CAT_ORDER = [], SITE_MAP = new Map();
function indexData() {
	CLIENT_DOMAIN = baseDomain(DATA.client.domain);
	COMP_DOMAINS = new Map();
	for (const c of DATA.client.competitors) for (const d of c.domains || []) COMP_DOMAINS.set(baseDomain(d), c.name);
	CITES_BY_RUN = new Map(); FANOUT_BY_RUN = new Map();
	for (const c of DATA.citations) (CITES_BY_RUN.get(c.run_id) || CITES_BY_RUN.set(c.run_id, []).get(c.run_id)).push(c);
	for (const s of DATA.fanout || []) (FANOUT_BY_RUN.get(s.run_id) || FANOUT_BY_RUN.set(s.run_id, []).get(s.run_id)).push(s);
	SENT_BY_RUN = new Map((DATA.sentiment || []).map((s) => [s.run_id, s]));
	CAT_MAP = new Map(Object.entries(DATA.client.domain_categories || {}).map(([d, c]) => [baseDomain(d), c]));
	CAT_ORDER = Array.isArray(DATA.client.category_order) ? DATA.client.category_order : [];
	SITE_MAP = new Map(Object.entries(DATA.client.domain_site_types || {}).map(([d, t]) => [baseDomain(d), t]));
}

// ---------- citation categories ----------
const FIXED_CATS = ["Your site", "Competitor"];
const TAIL_CATS = ["Other"];
function categoryOf(domain) {
	const d = baseDomain(domain);
	if (d === CLIENT_DOMAIN) return "Your site";
	if (COMP_DOMAINS.has(d)) return "Competitor";
	return CAT_MAP.get(d) || "Other";
}
// Site type (the domain-categorising-agent's fixed 16) for the domain tables; absent for the
// client's own site, competitors and anything not categorised yet.
const siteTypeOf = (domain) => SITE_MAP.get(baseDomain(domain)) || "";
const catCell = (d) => {
	const t = siteTypeOf(d);
	return `${muted(esc(categoryOf(d)))}${t ? `<br><small class="sitetype">${esc(t)}</small>` : ""}`;
};
// Distinct hues for up to 16 categories; beyond that, golden-angle hues keep neighbours apart.
const CAT_COLORS = ["#5e9cff", "#f5a524", "#a78bfa", "#2dd4bf", "#f472b6", "#84cc16", "#fb7185", "#38bdf8", "#facc15", "#e879f9", "#4ade80", "#fb923c", "#94a3b8", "#22d3ee", "#c2410c", "#7c3aed"];
function categoryColor(cat, all) {
	if (cat === "Your site") return css("--brand");
	if (cat === "Competitor") return css("--bad");
	if (cat === "Other") return css("--comp-2");
	const others = all.filter((c) => !["Your site", "Competitor", "Other"].includes(c));
	const i = Math.max(0, others.indexOf(cat));
	return i < CAT_COLORS.length ? CAT_COLORS[i] : `hsl(${Math.round((i * 137.5) % 360)} 65% 60%)`;
}
function sortCategories(cats) {
	const rank = (c) => {
		if (FIXED_CATS.includes(c)) return FIXED_CATS.indexOf(c);
		if (CAT_ORDER.includes(c)) return 10 + CAT_ORDER.indexOf(c);
		if (TAIL_CATS.includes(c)) return 1000 + TAIL_CATS.indexOf(c);
		return 500;
	};
	return [...cats].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

// ---------- prompts / filters ----------
// Prompt tags (intent, offering, location, product, keyword) belong to prompts, not AIO keywords.
const tags = () => (isAio() ? {} : DATA.client.prompt_tags || {});
const intentOf = (p) => (tags()[p]?.intent || "").toLowerCase();
const isBranded = (p) => ["branded", "comparison", "branded/comparison"].includes(intentOf(p));
const hasIntentTags = () => itemList().some((p) => intentOf(p));
const isCommercial = (p) => (hasIntentTags() ? intentOf(p) === "commercial" : !isBranded(p));
function offeringOf(prompt) {
	const tagged = tags()[prompt]?.offering;
	if (tagged) return tagged;
	const lower = prompt.toLowerCase();
	const hits = (DATA.client.offerings || []).filter((o) => [o.name, ...(o.keywords || [])].some((k) => k && lower.includes(String(k).toLowerCase())));
	return hits.length === 1 ? hits[0].name : hits.length > 1 ? "Multiple" : "General";
}
// Location named in the prompt (a state or city, or "National" when none) and the
// product the prompt calls out ("No specific product" when it asks generally). Both
// come from prompt_tags; clients without them simply don't get these filters.
const NATIONAL = "National";
const locationOf = (p) => tags()[p]?.location || "";
const productOf = (p) => tags()[p]?.product || "";
const hasLocationTags = () => itemList().some((p) => locationOf(p));
const hasProductTags = () => itemList().some((p) => productOf(p));
const hasLocation = (p) => !!locationOf(p) && locationOf(p) !== NATIONAL;
// Search keywords behind each prompt (prompt_tags.keyword = primary, .keywords = all), from
// the client's own keyword research. Several prompts can share a keyword.
const keywordOf = (p) => tags()[p]?.keyword || "";
const keywordsOf = (p) => (Array.isArray(tags()[p]?.keywords) && tags()[p].keywords.length ? tags()[p].keywords : keywordOf(p) ? [keywordOf(p)] : []);
const hasKeywordTags = () => itemList().some((p) => keywordOf(p));
const locationPasses = (p) =>
	S.location === "all" || (S.location === "__any" ? hasLocation(p) : S.location === "pick" ? S.locPick.includes(locationOf(p)) : locationOf(p) === S.location);
const promptPasses = (p) =>
	(S.intent === "all" || (S.intent === "commercial" ? isCommercial(p) : S.intent === "branded" ? isBranded(p) : intentOf(p) === S.intent)) &&
	(S.offering === "all" || offeringOf(p) === S.offering) &&
	locationPasses(p) &&
	(S.product === "all" || productOf(p) === S.product) &&
	(S.keyword === "all" || keywordOf(p) === S.keyword);

// ---------- periods ----------
function periods() {
	// ChatGPT and Google AI Overview are scraped as separate batches; each has its own timeline.
	const all = DATA.batches.filter((b) => (b.kind || "chat") === (isAio() ? "aio" : "chat")).sort((a, b) => new Date(a.started_at) - new Date(b.started_at));
	const inWin = (b, from, to) => { const t = new Date(b.started_at).getTime(); return t >= from && t < to; };
	if (S.range === "latest") {
		const cur = all.slice(-1), prev = all.length > 1 ? all.slice(-2, -1) : [];
		return { cur, prev, trend: all.slice(-12), label: cur[0] ? `Scrape of ${fmtDate(cur[0].started_at)}` : "", prevLabel: prev[0] ? `vs ${fmtDate(prev[0].started_at)}` : "" };
	}
	if (S.range === "all") return { cur: all, prev: [], trend: all, label: all.length ? `${fmtDate(all[0].started_at)} to ${fmtDate(all[all.length - 1].started_at)}` : "", prevLabel: "" };
	let from, to;
	if (S.range === "custom" && S.from && S.to) {
		from = new Date(`${S.from}T00:00:00`).getTime();
		to = new Date(`${S.to}T00:00:00`).getTime() + DAY;
	} else {
		to = Date.now() + 1;
		from = to - Number(S.range) * DAY;
	}
	const len = to - from;
	const cur = all.filter((b) => inWin(b, from, to));
	const prev = all.filter((b) => inWin(b, from - len, from));
	return { cur, prev, trend: cur, label: `${fmtDate(from)} to ${fmtDate(to - 1)}`, prevLabel: `vs ${fmtDate(from - len)} to ${fmtDate(from - 1)}` };
}
// AI sources this client actually has answers for. A source with no data (e.g. a client
// scraped without the OpenAI API) is hidden everywhere, and "All models" only appears
// when there is more than one source to combine.
const sourcesPresent = () => Object.keys(SOURCES).filter((k) => DATA.runs.some((r) => r.provider === k));
const chatSources = () => sourcesPresent().filter((k) => k !== AIO);
// "All models" combines the ChatGPT sources only; Google AI Overview is always its own view.
const modelOptions = () => {
	const chat = chatSources();
	return [...(chat.length > 1 ? ["all", ...chat] : chat), ...(sourcesPresent().includes(AIO) ? [AIO] : [])];
};
const runsOf = (batches, model = S.model) => {
	const ids = new Set(batches.map((b) => b.id));
	return DATA.runs.filter((r) => ids.has(r.batch_id) && (model === "all" ? r.provider !== AIO : r.provider === model) && promptPasses(r.prompt));
};

// ---------- metrics ----------
const compNamed = (r, name) => r.competitors_mentioned.includes(name);
function metricsOf(runs) {
	const n = runs.length;
	if (!n) return null;
	const comps = DATA.client.competitors.map((c) => c.name);
	const brandMentions = runs.filter((r) => r.brand_mentioned).length;
	const compMentions = comps.reduce((acc, name) => acc + runs.filter((r) => compNamed(r, name)).length, 0);
	const cites = runs.flatMap((r) => CITES_BY_RUN.get(r.id) || []);
	const brandCites = cites.filter((c) => baseDomain(c.domain) === CLIENT_DOMAIN).length;
	const compCites = cites.filter((c) => COMP_DOMAINS.has(baseDomain(c.domain))).length;
	let surfaced = 0, referred = 0;
	for (const r of runs) {
		// AIO runs store Google's organic results, not a fan-out: they don't count here.
		const fan = r.provider === AIO ? [] : FANOUT_BY_RUN.get(r.id) || [];
		if (!fan.length) continue;
		const rc = CITES_BY_RUN.get(r.id) || [];
		const doms = new Set(rc.map((c) => baseDomain(c.domain)));
		const urls = new Set(rc.map((c) => normUrl(c.url)));
		for (const f of fan) { surfaced++; if (doms.has(baseDomain(f.domain)) || urls.has(normUrl(f.url))) referred++; }
	}
	return {
		n,
		visibility: brandMentions / n,
		citedRate: runs.filter((r) => r.brand_cited).length / n,
		sov: brandMentions + compMentions ? brandMentions / (brandMentions + compMentions) : 0,
		citationShare: cites.length ? brandCites / cites.length : null,
		citationSov: brandCites + compCites ? brandCites / (brandCites + compCites) : null,
		citations: cites.length,
		domains: new Set(cites.map((c) => baseDomain(c.domain))).size,
		referral: surfaced ? referred / surfaced : null,
		surfaced, referred,
	};
}
// ---------- competitors ----------
const isDeclared = (c) => c.declared !== false;
const hasFound = () => DATA.client.competitors.some((c) => !isDeclared(c));
const DECLARED_TAG = '<span class="tag decl" title="On the competitor list the client gave us">Client-declared</span>';
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Same rules as the scraper's namedIn() in scripts/lib.ts: keep the two in step.
const DESCRIPTOR = /[\s,]+(?:solicitors?|law\s+firm|legal|insurance(?:\s+agency)?|academy|inc|ltd|llc|llp|plc|limited|corp|corporation|company|group|(?:&|and)\s+(?:co|company|associates|partners|sons))\.?$/i;
function nameForms(name) {
	const out = [{ text: name.trim(), short: false }];
	let cur = name.trim();
	for (let m = cur.match(DESCRIPTOR); m; m = cur.match(DESCRIPTOR)) {
		cur = cur.slice(0, m.index).trim();
		if (cur.split(/[\s,]+/).filter((w) => /[A-Za-z0-9]/.test(w)).length < 2) break;
		out.push({ text: cur, short: true });
	}
	return out;
}
function formRegex(name) {
	const words = name.replace(/[‘’ʼ`]/g, "'").split(/[\s.\-_/,]+/).filter(Boolean);
	const body = words
		.map((w) => (w === "&" || /^and$/i.test(w) ? "(?:&|and)" : w.split(/(?<=[a-z])(?=[A-Z])/).map(reEsc).join("-?")))
		.join("[\\s.\\-_/,]*");
	return new RegExp(`(?<![a-z0-9])${body}(?![a-z0-9])${words.length > 1 ? "(?!\\.[a-z]{2,})" : ""}`, "gi");
}
function oneEdit(a, b) {
	if (Math.abs(a.length - b.length) > 1) return false;
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	if (i === a.length && i === b.length) return true;
	const tail = (x, y) => a.slice(x) === b.slice(y);
	return tail(i + 1, i + 1) || tail(i + 1, i) || tail(i, i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && tail(i + 2, i + 2));
}
function nameSpans(text, names) {
	const out = [];
	for (const n of names) for (const f of nameForms(String(n || ""))) {
		if (!f.text) continue;
		for (const m of text.matchAll(formRegex(f.text))) if (!f.short || /^[A-Z0-9]/.test(m[0])) out.push([m.index, m.index + m[0].length]);
		const target = f.text.toLowerCase();
		if (target.length < 10 || !/^[a-z0-9]+$/.test(target)) continue;
		for (const m of text.matchAll(/[A-Za-z0-9]+/g)) { const w = m[0].toLowerCase(); if (w !== target && oneEdit(w, target)) out.push([m.index, m.index + w.length]); }
	}
	return out;
}
/** `others`: the other tracked brands, whose longer names win ("Clara Byrne & Co" isn't "Byrne & Co"). */
const nameMatcher = (names, others = []) => (raw) => {
	const text = String(raw || "").replace(/[‘’ʼ`]/g, "'").replace(/&amp;/g, "&");
	const mine = nameSpans(text, names);
	if (!mine.length) return false;
	const theirs = others.flatMap((o) => nameSpans(text, o));
	return mine.some(([s, e]) => !theirs.some(([ts, te]) => ts < e && te > s && (ts < s || (ts === s && te > e))));
};
/**
 * The brand's position in an answer's ranked list: a number, null when the answer is a
 * list without the brand, undefined when the answer isn't a scored list.
 */
function listPos(run, match, isClient) {
	const s = SENT_BY_RUN.get(run.id);
	if (!s || !s.is_list) return undefined;
	if (isClient) { const b = (s.brands || []).find((x) => x.is_client); if (b) return b.rank ?? null; }
	const i = (s.list_entries || []).findIndex(match);
	return i < 0 ? null : i + 1;
}
/** Named, cited, list placement and the overall AI presence score for one brand. */
function brandStats(runs, { me, name, aliases = [] }) {
	const n = runs.length;
	if (!n) return null;
	const named = runs.filter((r) => (me ? r.brand_mentioned : r.competitors_mentioned.includes(name))).length;
	const cited = runs.filter((r) => (me ? r.brand_cited : r.competitors_cited.includes(name))).length;
	const everyone = [[DATA.client.name, ...(DATA.client.aliases || [])], ...DATA.client.competitors.map((c) => [c.name, ...(c.aliases || [])])];
	const match = nameMatcher([name, ...aliases], everyone.filter((ns) => ns[0] !== name));
	const pos = runs.map((r) => listPos(r, match, me)).filter((x) => x !== undefined);
	const placed = pos.filter((x) => x != null);
	const top3 = placed.filter((x) => x <= 3).length;
	const v = named / n, c = cited / n, t3 = top3 / n;
	return { n, mentions: named, v, cited: c, top3: t3, lists: pos.length, placed: placed.length,
		avgPos: placed.length ? placed.reduce((a, x) => a + x, 0) / placed.length : null, score: (v + c + t3) / 3 };
}
/**
 * One row per brand: you plus every competitor (both kinds), sorted by visibility, or by
 * AI presence with { by: "score" }. S.compSet narrows the competitors shown.
 */
function entityRows(cur, prev, { by = "v", all = false } = {}) {
	const brands = [{ me: true, name: DATA.client.name, domain: DATA.client.domain, declared: false },
		...DATA.client.competitors.filter((c) => all || S.compSet === "all" || isDeclared(c))
			.map((c) => ({ me: false, name: c.name, aliases: c.aliases || [], domain: (c.domains || [])[0], declared: isDeclared(c) }))];
	const rows = brands.map((b) => {
		const st = brandStats(cur, b) || { n: 0, mentions: 0, v: null, cited: null, top3: null, lists: 0, placed: 0, avgPos: null, score: null };
		const pst = prev.length ? brandStats(prev, b) : null;
		return { ...b, ...st, pv: pst ? pst.v : null, pscore: pst ? pst.score : null };
	});
	const key = by === "score" ? "score" : "v";
	return rows.sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0) || (b.cited ?? 0) - (a.cited ?? 0) || (b.v ?? 0) - (a.v ?? 0) || Number(b.me) - Number(a.me));
}
/** "All competitors / Client-declared" switch; hidden when a client has no found competitors yet. */
function compSetSwitch() {
	if (!hasFound()) return "";
	const nDecl = DATA.client.competitors.filter(isDeclared).length, nAll = DATA.client.competitors.length;
	return `<div class="seg" role="group" aria-label="Which competitors to list">${[["all", `All competitors (${nAll})`], ["declared", `Client-declared (${nDecl})`]]
		.map(([k, v]) => `<button type="button" data-compset="${k}" class="${S.compSet === k ? "on" : ""}" aria-pressed="${S.compSet === k}">${v}</button>`).join("")}</div>`;
}
const brandName = (r, { youTag = "Owned" } = {}) => `${esc(r.name)}${r.me ? (youTag === "You" ? '<span class="tag me">You</span>' : '<span class="owned">Owned</span>') : r.declared ? DECLARED_TAG : ""}`;

// ---------- UI atoms ----------
// Without a previous period the page says so once (period line); tiles and the rank
// list stay quiet, tables keep a "-" so their columns don't look broken.
function delta(cur, prev, { text = true, blank = false } = {}) {
	if (cur == null || prev == null) return text || blank ? "" : `<span class="delta flat">-</span>`;
	const d = pct(cur) - pct(prev);
	const cls = d === 0 ? "flat" : d > 0 ? "up" : "down";
	return `<span class="delta ${cls}">${d > 0 ? "+" : ""}${d} pts</span>`;
}
function kpi(label, value, prev, note, cls = "c3") {
	const v = pct(value);
	return `<div class="card kpi ${cls}"><h3>${esc(label)}</h3><div class="val">${v ?? "-"}<span class="unit">%</span></div>
		<div class="bar2"><span style="width:${v ?? 0}%"></span></div>${delta(value, prev)}${note ? `<div class="note">${esc(note)}</div>` : ""}</div>`;
}
// Named / cited flags: a hit is a solid brand-coloured chip with a tick; a miss says
// "Not named" / "Not cited" in a faint dashed outline, so the two read apart at a glance.
const TICK = icon('<path d="M20 6 9 17l-5-5"/>');
const flag = (on, yes, no) => `<span class="flag ${on ? "on" : "off"}">${on ? TICK : ""}${on ? yes : no}</span>`;
const pill = (run) => run
	? `<span class="pill">${flag(run.brand_mentioned, "Named", "Not named")}${flag(run.brand_cited, "Cited", "Not cited")}</span>`
	: muted("-");
function favicon(name, domain, me) {
	const b = DATA.client.branding || {};
	if (me && /^https:\/\//.test(b.icon_url || "")) return `<span class="fav"><img src="${esc(b.icon_url)}" alt=""></span>`;
	const init = esc(String(name).slice(0, 1).toUpperCase());
	if (!domain) return `<span class="fav">${init}</span>`;
	return `<span class="fav" data-init="${init}"><img src="https://www.google.com/s2/favicons?domain=${encodeURIComponent(baseDomain(domain))}&sz=64" alt=""></span>`;
}

// ---------- shell ----------
function shell(inner) {
	const { client } = DATA;
	const b = client.branding || {};
	const iconOk = /^https:\/\//.test(b.icon_url || "");
	const initials = client.name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
	return `<div class="shell">
		<aside class="side">
			<div class="dd who-dd"><button type="button" class="who" data-menu="account" aria-haspopup="true" title="Account and weekly updates">${iconOk ? `<div class="logo"><img src="${esc(b.icon_url)}" alt="${esc(client.name)} logo"></div>` : `<div class="logo initials">${esc(initials)}</div>`}
				<div style="min-width:0;text-align:left"><div class="name">${esc(client.name)} <span class="wdot ${weeklyState().key}" title="Weekly updates: ${esc(weeklyState().label)}"></span></div><div class="dom">${esc(client.domain)}</div></div>${CARET}</button>
				${accountMenu()}</div>
			<nav class="tabs" aria-label="Sections">${visibleTabs().map(([id, label, paths]) => `<a href="#${id}" ${S.tab === id ? 'aria-current="page"' : ""}>${icon(paths)}${label}</a>`).join("")}</nav>
		</aside>
		<main id="main">${inner}</main>
	</div>`;
}

// ---------- weekly updates switch (client-controlled; the global switch is owner-only) ----------
function nextMonday() {
	const d = new Date();
	const add = (8 - d.getUTCDay()) % 7 || 7;
	const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 6));
	if (d.getUTCDay() === 1 && d.getUTCHours() < 6) next.setUTCDate(next.getUTCDate() - 7);
	return next;
}
function weeklyState() {
	const w = DATA.client.weekly || {};
	if (!w.enabled) return { key: "off", label: "Off", detail: "Your prompts aren't being re-checked weekly." };
	if (!w.global) return { key: "paused", label: "On · paused", detail: "Weekly runs are paused for all accounts by your account team right now. Your choice is saved and tracking starts as soon as they resume." };
	return { key: "on", label: "On", detail: `Next update ${fmtDate(nextMonday())}. Your prompts are re-checked every Monday and this dashboard updates automatically.` };
}
/** Menu under the client block: who's signed in, and this client's weekly updates switch. */
function accountMenu() {
	const st = weeklyState();
	const on = DATA.client.weekly?.enabled;
	const user = store.get(USER_KEY);
	return `<div class="menu left account-menu" id="menu-account">
		<div class="acct-head"><b>${esc(DATA.client.name)}</b><span>${esc(DATA.client.domain)}${user ? ` · signed in as ${esc(user)}` : ""}</span></div>
		<label>Weekly updates</label>
		<div class="wbody"><div class="wstate"><span class="wdot ${st.key}"></span>${esc(st.label)}</div><p>${esc(st.detail)}</p>
			<button type="button" class="${on ? "btn-ghost" : "btn"}" id="weekly-set" data-on="${on ? "0" : "1"}">${on ? "Turn off weekly updates" : "Turn on weekly updates"}</button></div></div>`;
}
async function setWeekly(enabled) {
	const btn = document.getElementById("weekly-set");
	if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
	try {
		const res = await rpc("client_set_weekly", { p_session: SESSION, p_enabled: enabled });
		if (res?.error === "session") return showLogin("Your session ended. Please sign in again.");
		DATA.client.weekly = { enabled: res.enabled, global: res.global };
		renderApp();
		document.getElementById("menu-account")?.classList.add("open");
	} catch (e) {
		if (btn) { btn.disabled = false; btn.textContent = `Couldn't save: ${e.message}`; }
	}
}

function filterBar(title, P) {
	const offerings = [...new Set(itemList().map(offeringOf))];
	const intents = [...new Set(itemList().map(intentOf).filter(Boolean))];
	const locs = [...new Set(DATA.runs.map((r) => r.location_code).filter(Boolean))];
	const region = locs.length ? locs.map((l) => REGIONS[l] || `Location ${l}`).join(", ") : REGIONS[DATA.client.location_code] || "Default";
	const states = [...new Set(itemList().map(locationOf).filter((l) => l && l !== NATIONAL))].sort();
	const products = [...new Set(itemList().map(productOf).filter(Boolean))].sort((a, b) => (a === "No specific product") - (b === "No specific product") || a.localeCompare(b));
	const locLabel = S.location === "__any" ? "any location" : S.location === NATIONAL ? "no location" : S.location === "pick" ? (S.locPick.length > 2 ? `${S.locPick.length} locations` : S.locPick.join(" + ")) : S.location;
	const keywords = [...new Set(itemList().map(keywordOf).filter(Boolean))].sort();
	const filtered = S.intent !== "all" || S.offering !== "all" || S.location !== "all" || S.product !== "all" || S.keyword !== "all";
	const filterText = [S.intent !== "all" ? S.intent : "", S.offering !== "all" ? S.offering : "", S.location !== "all" ? locLabel : "", S.product !== "all" ? S.product : "", S.keyword !== "all" ? `"${S.keyword}"` : ""].filter(Boolean).join(", ");
	const extraIntents = intents.filter((i) => !["commercial", "branded", "comparison"].includes(i)).map((i) => [i, i[0].toUpperCase() + i.slice(1)]);
	const top = `<div class="topline"><h1>${esc(title)}</h1><div class="top-actions"><button id="export-csv" class="icon-btn wide" type="button" title="Download this page's data as a CSV file (current period and filters)">${icon('<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>')}<span>Export</span></button>${themeButton(true)}<button class="icon-btn" id="logout" type="button" aria-label="Sign out" title="Sign out">${icon('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>')}</button></div></div>`;
	// Outreach is a running plan, not a period: no date, model or prompt filters.
	if (S.tab === "outreach") return top;
	return `${top}
	<div class="bar">
		<div class="ranges">
			${RANGES.map(([k, v]) => `<button type="button" data-range="${k}" class="${S.range === k ? "on" : ""}">${v}</button>`).join("")}
			<div class="dd"><button type="button" class="${S.range === "custom" ? "on" : ""}" data-menu="custom">Custom range ▾</button>
				<div class="menu left" id="menu-custom"><label for="f-from">From</label><input type="date" id="f-from" value="${esc(S.from || "")}">
					<label for="f-to">To</label><input type="date" id="f-to" value="${esc(S.to || "")}"><button class="apply" type="button" id="apply-custom">Apply</button></div></div>
		</div>
		<div class="pickers">
			<div class="dd"><button type="button" class="pickbtn" data-menu="model" aria-haspopup="true" title="Switch AI source">${icon('<path d="M12 3l1.9 5.8L20 10l-5 3.6L16.5 20 12 16.5 7.5 20 9 13.6 4 10l6.1-1.2z"/>')}${esc(MODELS[S.model])}${CARET}</button>
<div class="menu" id="menu-model"><label>AI source</label>${modelOptions().map((k) => [k, MODELS[k]]).map(([k, v]) => `<button class="opt opt2 ${S.model === k ? "on" : ""}" data-model="${k}" type="button"><span><b>${v}</b><small>${MODEL_HINTS[k]}</small></span>${S.model === k ? "✓" : ""}</button>`).join("")}
					${sourcesPresent().includes(AIO) ? `<div class="note" style="padding:6px 10px 8px">${modelOptions().includes("all") ? "All models covers the ChatGPT sources only. " : ""}Google AI Overview is tracked per keyword, so it's reported on its own.</div>` : ""}</div></div>
			<div class="dd"><button type="button" class="pickbtn" data-menu="region">${icon('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>')}${esc(region)}</button>
				<div class="menu" id="menu-region"><label>Region</label><div style="padding:4px 10px 8px">${isAio() ? `Google searches are run from <b>${esc(region)}</b>.` : `Live ChatGPT answers are scraped from <b>${esc(region)}</b>.${sourcesPresent().includes("openai-api") ? " OpenAI API answers have no location." : ""}`}</div></div></div>
			<div class="dd"><button type="button" class="pickbtn ${filtered ? "active" : ""}" data-menu="filter" aria-haspopup="true">${icon('<path d="M4 6h16M7 12h10M10 18h4"/>')}Filter${filtered ? " •" : ""}${CARET}</button>
				<div class="menu" id="menu-filter">
${isAio() ? "" : "<label>Prompt intent</label>"}${(isAio() ? [] : [["all", "All prompts"], ["commercial", "Commercial"], ["branded", "Branded / comparison"], ...extraIntents])
						.map(([k, v]) => `<button class="opt ${S.intent === k ? "on" : ""}" data-intent="${esc(k)}" type="button">${esc(v)}</button>`).join("")}
					<label>Offering</label>${[["all", "All offerings"], ...offerings.map((o) => [o, o])].map(([k, v]) => `<button class="opt ${S.offering === k ? "on" : ""}" data-offering="${esc(k)}" type="button">${esc(v)}</button>`).join("")}
					${hasLocationTags() ? `<label>Location in prompt</label>${[["all", "All"], ["__any", "Any location"], [NATIONAL, "National"]]
						.map(([k, v]) => `<button class="opt ${S.location === k ? "on" : ""}" data-location="${esc(k)}" type="button">${esc(v)}</button>`).join("")}
					${states.length ? `<div class="locpick">
						<div class="locpick-head">${states.length > 8 ? `<input type="search" id="loc-q" placeholder="Search ${states.length} locations" value="${esc(S.locQuery)}" aria-label="Search locations">` : ""}${S.location === "pick" ? `<button type="button" class="linkbtn" id="loc-clear">Clear</button>` : ""}</div>
						<div class="locpick-list">${states.map((st) => `<label class="chk" data-name="${esc(st.toLowerCase())}"${S.locQuery && !st.toLowerCase().includes(S.locQuery.toLowerCase()) ? " hidden" : ""}><input type="checkbox" data-loc-pick="${esc(st)}"${S.location === "pick" && S.locPick.includes(st) ? " checked" : ""}> ${esc(st)}</label>`).join("")}</div>
					</div>` : ""}` : ""}
					${hasProductTags() ? `<label>Product in prompt</label>${[["all", "All prompts"], ...products.map((p) => [p, p])]
						.map(([k, v]) => `<button class="opt ${S.product === k ? "on" : ""}" data-product="${esc(k)}" type="button">${esc(v)}</button>`).join("")}` : ""}
					${hasKeywordTags() ? `<label for="f-keyword">Keyword</label><select id="f-keyword" class="kwsel"><option value="all">All keywords (${keywords.length})</option>${keywords.map((k) => `<option value="${esc(k)}"${S.keyword === k ? " selected" : ""}>${esc(k)}</option>`).join("")}</select>` : ""}
				</div></div>
		</div>
	</div>
	<div class="period">${esc(P.label)}${P.prev.length && P.prevLabel ? ` · ${esc(P.prevLabel)}` : ""}${!P.prev.length && S.range !== "all" ? " · No earlier scrape to compare yet" : ""}${filtered ? ` · filtered to ${esc(filterText)}` : ""}</div>`;
}

// ---------- tabs ----------
function computeAlerts(cur, prev) {
	const out = [];
	if (!prev.length) return [{ kind: "info", title: "No earlier period to compare", text: "Changes appear once there is a previous scrape in range." }];
	const key = (r) => `${r.prompt}|${r.provider}`;
	const prevBy = new Map(prev.map((r) => [key(r), r]));
	for (const r of cur) {
		const p = prevBy.get(key(r));
		if (!p) continue;
		const label = `${r.prompt.length > 70 ? `${r.prompt.slice(0, 70)}…` : r.prompt} (${SOURCES[r.provider]})`;
		if (p.brand_mentioned && !r.brand_mentioned) out.push({ kind: "bad", title: "No longer named", text: label });
		if (!p.brand_mentioned && r.brand_mentioned) out.push({ kind: "good", title: "Now named", text: label });
		if (p.brand_cited && !r.brand_cited) out.push({ kind: "bad", title: "No longer cited", text: label });
		if (!p.brand_cited && r.brand_cited) out.push({ kind: "good", title: "Now cited", text: label });
	}
	for (const c of DATA.client.competitors) {
		const now = cur.filter((r) => compNamed(r, c.name)).length / cur.length;
		const before = prev.filter((r) => compNamed(r, c.name)).length / prev.length;
		if (now - before >= 0.25) out.push({ kind: "bad", title: `${c.name} gaining`, text: `Named in ${pct(now)}% of answers, up from ${pct(before)}%.` });
	}
	return out.length ? out : [{ kind: "info", title: "No major changes", text: `Every ${W().one} held its result versus the previous period.` }];
}

/** With one scrape the line is a single labelled point; say how it grows. */
function trendNote(P) {
	if (P.trend.length >= 2) return "";
	return `<div class="note">${P.trend.length ? "First scrape on record. Each new scrape adds a point to this line." : "No scrapes in this view yet."}</div>`;
}

/** Week-over-week changes: counts first, then one compact line per change (losses first). */
function changesHtml(alerts) {
	const moves = alerts.filter((a) => a.kind !== "info");
	if (!moves.length) return `<div class="alerts">${alerts.map((a) => `<div class="alert ${a.kind}"><b>${esc(a.title)}</b>${esc(a.text)}</div>`).join("")}</div>`;
	const counts = moves.reduce((m, a) => m.set(a.title, { n: (m.get(a.title)?.n || 0) + 1, kind: a.kind }), new Map());
	const sorted = [...moves].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "bad" ? -1 : 1));
	const row = (a) => `<li class="${a.kind}"><span class="cdot"></span><div><b>${esc(a.title)}</b><span>${esc(a.text)}</span></div></li>`;
	return `<div class="ch-summary">${[...counts].map(([t, { n, kind }]) => `<span class="chg ${kind}">${n} ${esc(t.toLowerCase())}</span>`).join("")}</div>
		<ul class="ch-list">${sorted.slice(0, 5).map(row).join("")}</ul>
		${sorted.length > 5 ? `<details class="ch-more"><summary>Show all ${sorted.length} changes</summary><ul class="ch-list">${sorted.slice(5).map(row).join("")}</ul></details>` : ""}`;
}

/** Top 8 of the rank list; when you're further down, your row replaces the 8th. */
function rankItems(rows, myRank, key = "v", pkey = "pv") {
	const show = rows.slice(0, 8);
	if (myRank > 8) show[7] = rows[myRank - 1];
	return show.map((r) => { const i = rows.indexOf(r);
		return `<li class="${r.me ? "me" : ""}"><span class="n">${i + 1}</span>${favicon(r.name, r.domain, r.me)}<span class="nm" title="${esc(r.name)}${!r.me && r.declared ? " (client-declared competitor)" : ""}"><span class="nmt">${esc(r.name)}</span>${r.me ? '<span class="owned">Owned</span>' : r.declared ? '<span class="tag decl">Declared</span>' : ""}</span><span class="v">${pctTxt(r[key])}</span><span class="dd2">${delta(r[key], r[pkey], { text: false, blank: true })}</span></li>`; }).join("");
}

/** Who is winning overall: named, cited and top-3 list placement in one score, every competitor. */
function winnersHtml(cur, prev, { full = false } = {}) {
	const rows = entityRows(cur, prev, { by: "score" }).filter((r) => r.me || r.v || r.cited || r.top3);
	const me = rows.findIndex((r) => r.me) + 1;
	const limit = full && S.allComps ? rows.length : 10;
	const shown = rows.slice(0, limit);
	if (me > limit) shown.push(rows[me - 1]);
	const top10 = rows.filter((r) => !r.me).slice(0, 10);
	const undeclared = top10.filter((r) => !r.declared).length;
	const insight = hasFound() && S.compSet === "all" && top10.length
		? `<div class="note">${undeclared ? `<b>${undeclared} of the ${top10.length} strongest competitors in these answers are not on the client's competitor list.</b> ` : ""}Competitors come from the client's list plus every business the answers rank or cite.</div>`
		: "";
	const lists = Math.max(0, ...rows.map((r) => r.lists));
	return `<section class="sec"><div class="sec-head"><div><h2>Who's winning in AI answers</h2><p class="lead">AI presence score: the average of how often a brand is named, how often its website is cited, and how often it's placed in the top 3 of a ranked list</p></div>${full ? compSetSwitch() : ""}</div>
		<div class="card"><div class="scroll"><table class="winners">
			<thead><tr><th class="num">#</th><th>Company</th><th class="num">AI presence</th><th class="num">Change</th><th class="num">Named</th><th class="num">Cited</th><th class="num">Top 3 in lists</th><th class="num">Avg list position</th></tr></thead><tbody>
			${shown.map((r) => `<tr class="${r.me ? "me" : ""}"><td class="num">${rows.indexOf(r) + 1}</td><td>${brandName(r, { youTag: "You" })}${r.domain ? `<div class="sub">${esc(baseDomain(r.domain))}</div>` : ""}</td>
				<td class="num"><span class="minibar"><span style="width:${pct(r.score) ?? 0}%"></span></span>${pctTxt(r.score)}</td>
				<td class="num">${delta(r.score, r.pscore, { text: false })}</td>
				<td class="num">${pctTxt(r.v)}</td><td class="num">${pctTxt(r.cited)}</td><td class="num">${pctTxt(r.top3)}</td>
				<td class="num">${r.avgPos == null ? "-" : `#${r.avgPos.toFixed(1)}`}${r.placed ? ` ${muted(`(${r.placed} of ${r.lists})`)}` : ""}</td></tr>`).join("")}
		</tbody></table></div>
		${full && rows.length > 10 ? `<button type="button" class="linkbtn" id="toggle-comps">${S.allComps ? "Show top 10" : `Show all ${rows.length}`}</button>` : !full && rows.length > 10 ? `<div class="note">${rows.length - 10} more on the Visibility tab.</div>` : ""}
		${lists ? "" : `<div class="note">No ranked lists in these answers yet, so the score here is named and cited only.</div>`}${insight}</div></section>`;
}

// The Overview's headline metric: AI presence by default, Visibility score one click away.
const HEADLINES = {
	presence: { key: "score", pkey: "pscore", label: "AI presence", title: "AI presence",
		lead: "Who's winning in AI answers: the average of how often you're named, how often your website is cited, and how often you're placed in the top 3 of a ranked list" },
	visibility: { key: "v", pkey: "pv", label: "Visibility", title: "Visibility score",
		lead: "How often your brand is named in AI-generated answers" },
};
const headline = () => HEADLINES[S.headline] || HEADLINES.presence;
/** One brand's headline metric over a set of runs (used per scrape by the trend chart). */
const headlineOf = (runs, brand) => { const st = brandStats(runs, brand); return st ? st[headline().key] : null; };

function tabOverview(P, cur, prev) {
	const m = metricsOf(cur), pm = metricsOf(prev);
	const com = (rs) => rs.filter((r) => isCommercial(r.prompt));
	const mc = metricsOf(com(cur)), pmc = metricsOf(com(prev));
	const H = headline();
	const rows = entityRows(cur, prev, { by: H.key });
	const myRank = rows.findIndex((r) => r.me) + 1;
	const me = rows[myRank - 1];
	const insight = (DATA.insights || []).find((i) => P.cur.some((b) => b.id === i.batch_id));
	const alerts = computeAlerts(cur, prev);
	// Share of voice counts every competitor, whatever the switch shows.
	const sovRows = entityRows(cur, prev, { all: true });
	const totalMentions = Math.max(1, sovRows.reduce((a, x) => a + x.mentions, 0));
	const sovTop = sovRows.filter((r) => r.me || r.mentions).slice(0, 8);
	const sovRest = sovRows.filter((r) => !sovTop.includes(r) && r.mentions);
	return `
	<section class="sec"><div class="sec-head"><div><h2>${H.title}</h2><p class="lead">${H.lead}</p></div>
		<div class="seg" role="group" aria-label="Headline metric">${Object.entries(HEADLINES).map(([k, h]) => `<button type="button" data-headline="${k}" class="${S.headline === k || (k === "presence" && !HEADLINES[S.headline]) ? "on" : ""}" aria-pressed="${S.headline === k}">${h.title}</button>`).join("")}</div></div>
		<div class="split">
			<div>
				<div class="big">${pctTxt(me[H.key])} <span class="d">${delta(me[H.key], me[H.pkey], { text: false, blank: true })}</span></div>
				<div class="chartbox"><canvas id="ch-vis" role="img" aria-label="${H.title} over time"></canvas></div>
				<div class="toggles"><label><input type="checkbox" checked disabled> Current period</label>
					<label><input type="checkbox" id="tg-prev" ${S.prevLine ? "checked" : ""}> Previous period</label>
					<label><input type="checkbox" id="tg-comp" ${S.compareComps ? "checked" : ""}> Compare competitors</label></div>
				${trendNote(P)}</div>
			<div><div class="rank-head"><h3 style="font:500 14px var(--sans);color:var(--muted);margin:0">${H.title} rank</h3>${compSetSwitch()}</div>
				<div class="big">#${myRank} <span class="of">of ${rows.length}</span></div>
				<ol class="rank">${rankItems(rows, myRank, H.key, H.pkey)}</ol></div>
		</div>
	</section>
	${winnersHtml(cur, prev)}
	<section class="sec"><h2>Key metrics</h2><p class="lead">Headline figures for the selected period and filters</p>
		<div class="grid">
			${isAio()
				? kpi("Keywords with an AI Overview", aioRate(cur), prev.length ? aioRate(prev) : null, `${cur.filter((r) => r.aio_shown).length} of ${cur.length} keyword checks`)
				: kpi("Visibility · commercial prompts", mc?.visibility ?? null, pmc?.visibility, hasIntentTags() ? `${mc?.n ?? 0} commercial answers` : "Prompts not tagged by intent yet")}
			${kpi(`Visibility · all ${W().many}`, m.visibility, pm?.visibility)}
			${isAio() ? kpi("Share of voice", m.sov, pm?.sov) : kpi("Share of voice · commercial", mc?.sov ?? null, pmc?.sov)}
			${kpi("Brand citation share", m.citationShare, pm?.citationShare, `${m.citations} citations`)}
		</div>
	</section>
	<section class="sec"><h2>What changed</h2><p class="lead">${esc(P.prevLabel ? `Compared ${P.prevLabel.replace(/^vs /, "with ")}` : "Compared with the previous period")}</p>
		<div class="grid top">
			<div class="card c7">${insight ? `<p class="headline">${esc(insight.headline)}</p>${insight.summary ? `<p class="summary">${esc(insight.summary)}</p>` : ""}` : ""}
				${changesHtml(alerts)}</div>
			<div class="card c5"><h3>Share of voice · all ${W().many} <small>mentions vs every competitor named</small></h3>
				<table><tbody>${sovTop.map((r) => `<tr class="${r.me ? "me" : ""}"><td>${esc(r.name)}${!r.me && r.declared ? DECLARED_TAG : ""}</td><td class="num"><span class="minibar"><span style="width:${(r.mentions / totalMentions) * 100}%"></span></span>${pctTxt(r.mentions / totalMentions)}</td></tr>`).join("")}
				${sovRest.length ? `<tr><td>${muted(`${sovRest.length} other competitors`)}</td><td class="num"><span class="minibar"><span style="width:${(sovRest.reduce((a, r) => a + r.mentions, 0) / totalMentions) * 100}%"></span></span>${pctTxt(sovRest.reduce((a, r) => a + r.mentions, 0) / totalMentions)}</td></tr>` : ""}</tbody></table></div>
		</div>
	</section>`;
}

/** What moved for one prompt and source since the previous period: only differences, as small tags. */
function changeTags(now, before) {
	if (!now || !before) return muted("-");
	const t = [];
	if (now.brand_mentioned !== before.brand_mentioned) t.push(now.brand_mentioned ? ["good", "Now named"] : ["bad", "No longer named"]);
	if (now.brand_cited !== before.brand_cited) t.push(now.brand_cited ? ["good", "Now cited"] : ["bad", "No longer cited"]);
	if (now.aio_shown != null && before.aio_shown != null && now.aio_shown !== before.aio_shown) t.push(["", now.aio_shown ? "AI Overview appeared" : "AI Overview gone"]);
	return t.length ? t.map(([k, l]) => `<span class="chg ${k}">${l}</span>`).join("") : muted("No change");
}

const aioRate = (rs) => (rs.length ? rs.filter((r) => r.aio_shown).length / rs.length : null);
/**
 * Google AI Overview, one row per keyword: whether the search triggers an AI Overview, whether
 * you're named or cited in it, your place when it lists options, and your Google organic rank.
 */
function tabKeywords(P, cur, prev) {
	const order = new Map(itemList().map((q, i) => [q, i]));
	const kws = [...new Set(cur.map((r) => r.prompt))].sort((a, b) => (order.get(a) ?? 999) - (order.get(b) ?? 999));
	const curBy = latestBy(cur), prevBy = latestBy(prev);
	const at = (q) => curBy.get(`${q}|${AIO}`), was = (q) => prevBy.get(`${q}|${AIO}`);
	const shown = kws.filter((q) => at(q)?.aio_shown).length;
	const named = kws.filter((q) => at(q)?.brand_mentioned).length;
	const top10 = kws.filter((q) => at(q)?.organic_rank != null).length;
	const trig = (r) => (r?.aio_shown == null ? muted("-") : `<span class="flag ${r.aio_shown ? "on" : "off"}">${r.aio_shown ? `${TICK}Yes` : "No"}</span>`);
	const listCell = (r) => {
		if (!r?.aio_shown) return muted("-");
		const sn = SENT_BY_RUN.get(r.id), rk = rankText(sn, sn?.brands.find((x) => x.is_client));
		return `<span class="rankchip ${rk.cls}">${esc(rk.t)}</span>`;
	};
	const orgCell = (r, p) => {
		if (!r) return muted("-");
		const v = r.organic_rank, o = p?.organic_rank;
		if (v == null) return muted("Not in top 10");
		const d = o != null && o !== v ? ` <span class="delta ${v < o ? "up" : "down"}">${v < o ? "▲" : "▼"}${Math.abs(v - o)}</span>` : "";
		return `#${v}${d}`;
	};
	return `<section class="sec"><h2>Keywords</h2><p class="lead">${kws.length} keywords: <b>${shown}</b> trigger an AI Overview, you're named in ${named}${top10 ? ` and you rank in Google's top 10 for ${top10}` : ""}. Click a row to read the AI Overview.</p>
	<div class="card"><div class="scroll"><table>
		<thead><tr><th class="num">#</th><th>Keyword</th><th title="Whether Google showed an AI Overview for this search">Triggers AI Overview</th><th>You in the AI Overview</th><th title="Your position when the AI Overview lists options">Position in AI Overview</th><th class="num" title="Your best position in Google's normal results (top 10)">Google organic rank</th>${prev.length ? "<th>Change</th>" : ""}<th>Competitors named</th></tr></thead><tbody>
		${kws.map((q) => {
			const r = at(q), p = was(q);
			return `<tr class="click prompt" tabindex="0" data-prompt="${esc(q)}"><td class="num">${(order.get(q) ?? 0) + 1}</td><td>${esc(q)}</td><td>${trig(r)}</td>
				<td>${r?.aio_shown ? pill(r) : muted("No AI Overview")}</td><td>${listCell(r)}</td><td class="num">${orgCell(r, p)}</td>
				${prev.length ? `<td>${changeTags(r, p)}</td>` : ""}<td>${muted(esc((r?.competitors_mentioned || []).join(", ") || "-"))}</td></tr>`;
		}).join("") || `<tr><td colspan="8">${muted("No keywords in this view.")}</td></tr>`}
	</tbody></table></div>
	<div class="note">Searched on Google (desktop) from ${esc(REGIONS[DATA.client.location_code] || "your region")}. Google doesn't show an AI Overview for every search, and that can change week to week. A keyword without one counts as not named and not cited.</div></div></section>`;
}

function tabPrompts(P, cur, prev) {
	if (isAio()) return tabKeywords(P, cur, prev);
	const order = new Map(itemList().map((q, i) => [q, i]));
	let prompts = [...new Set(cur.map((r) => r.prompt))].sort((a, b) => (order.get(a) ?? 999) - (order.get(b) ?? 999));
	// With keywords, prompts that share one sit together (groups in the order their first prompt appears).
	const withKw = hasKeywordTags();
	const perKw = new Map();
	if (withKw) {
		for (const q of prompts) { const k = keywordOf(q) || "~"; (perKw.get(k) || perKw.set(k, []).get(k)).push(q); }
		prompts = [...perKw.values()].flat();
	}
	const kwCell = (q) => {
		const k = keywordOf(q), all = keywordsOf(q), n = (perKw.get(k) || []).length;
		if (!k) return `<td>${muted("-")}</td>`;
		const more = all.length - 1;
		return `<td class="kw"><span class="kwp">${esc(k)}</span>${more > 0 ? `<span class="kwm" title="${esc(all.join(", "))}">+${more} more</span>` : ""}${n > 1 ? `<span class="tag" title="Prompts tracking this keyword">${n} prompts</span>` : ""}</td>`;
	};
	const engines = S.model === "all" ? sourcesPresent() : [S.model];
	const prevBy = latestBy(prev), curBy = latestBy(cur);
	// One offering for every prompt says nothing per row; show it once in the lead instead.
	const offerings = new Set(prompts.map(offeringOf));
	const oneOffering = offerings.size === 1 ? [...offerings][0] : null;
	const changed = prev.length ? prompts.filter((q) => engines.some((e) => { const n = curBy.get(`${q}|${e}`), o = prevBy.get(`${q}|${e}`); return n && o && (n.brand_mentioned !== o.brand_mentioned || n.brand_cited !== o.brand_cited); })).length : 0;
	return `<section class="sec"><h2>Prompts</h2><p class="lead">${prompts.length} prompts${withKw ? ` across ${[...perKw.keys()].filter((k) => k !== "~").length} keywords` : ""}${oneOffering ? ` for ${esc(oneOffering)}` : ""}${prev.length ? `, ${changed} changed since the previous scrape` : ""}. Click a row to read the full answer.</p>
	<div class="card"><div class="scroll"><table>
		<thead><tr><th class="num">#</th><th>${W().One}</th>${withKw ? '<th title="Primary search keyword this prompt represents">Keyword</th>' : ""}${oneOffering ? "" : "<th>Offering</th>"}${engines.map((e) => `<th>${esc(SOURCES[e])}</th>${prev.length ? `<th data-label="Change ${esc(SOURCES[e])}">Change</th>` : ""}`).join("")}<th>Competitors named</th></tr></thead><tbody>
		${prompts.map((q) => {
			const comps = [...new Set(cur.filter((r) => r.prompt === q).flatMap((r) => r.competitors_mentioned))];
			const intent = intentOf(q);
			const loc = hasLocation(q) ? locationOf(q) : "";
			const prod = productOf(q) && productOf(q) !== "No specific product" ? productOf(q) : "";
			return `<tr class="click prompt" tabindex="0" data-prompt="${esc(q)}"><td class="num">${(order.get(q) ?? 0) + 1}</td><td>${esc(q)}${intent ? ` <span class="tag">${esc(intent)}</span>` : ""}${loc ? ` <span class="tag" title="Location in the prompt">${esc(loc)}</span>` : ""}${prod ? ` <span class="tag" title="Product in the prompt">${esc(prod)}</span>` : ""}</td>${withKw ? kwCell(q) : ""}${oneOffering ? "" : `<td>${muted(esc(offeringOf(q)))}</td>`}
				${engines.map((e) => `<td>${pill(curBy.get(`${q}|${e}`))}</td>${prev.length ? `<td>${changeTags(curBy.get(`${q}|${e}`), prevBy.get(`${q}|${e}`))}</td>` : ""}`).join("")}
				<td>${muted(esc(comps.length > 4 ? `${comps.slice(0, 4).join(", ")} +${comps.length - 4} more` : comps.join(", ") || "-"))}</td></tr>`;
		}).join("") || `<tr><td colspan="9">${muted(`No ${W().many} match these filters.`)}</td></tr>`}
	</tbody></table></div></div></section>`;
}

function tabVisibility(P, cur, prev) {
	const scoreRows = modelOptions().slice().sort((a, b) => (a === "all") - (b === "all")).map((e) => {
		const rs = runsOf(P.cur, e);
		return { label: e === "all" ? "Combined" : MODELS[e], e, m: metricsOf(rs), mc: metricsOf(rs.filter((r) => isCommercial(r.prompt))) };
	}).filter((x) => x.m);
	const groupRow = (name, rs) => {
		const m = metricsOf(rs);
		const top = DATA.client.competitors.map((c) => ({ name: c.name, n: rs.filter((r) => compNamed(r, c.name)).length })).sort((a, b) => b.n - a.n)[0];
		return { name, prompts: new Set(rs.map((r) => r.prompt)).size, m, top: top && top.n ? `${top.name} (${top.n})` : "-" };
	};
	const breakdown = (keyOf) => [...new Set(cur.map((r) => keyOf(r.prompt)).filter(Boolean))]
		.map((name) => groupRow(name, cur.filter((r) => keyOf(r.prompt) === name && !isBranded(r.prompt))))
		.filter((o) => o.m).sort((a, b) => b.m.visibility - a.m.visibility);
	const offerings = breakdown(offeringOf);
	const nonBranded = cur.filter((r) => !isBranded(r.prompt));
	const locSummary = hasLocationTags() ? [groupRow("With a location in the prompt", nonBranded.filter((r) => hasLocation(r.prompt))), groupRow("No location (national)", nonBranded.filter((r) => locationOf(r.prompt) === NATIONAL))].filter((o) => o.m) : [];
	const locations = hasLocationTags() ? breakdown((p) => (hasLocation(p) ? locationOf(p) : "")) : [];
	const products = hasProductTags() ? breakdown(productOf) : [];
	const keywordRows = hasKeywordTags() ? breakdown(keywordOf) : [];
	const groupTable = (h, lead, col, list, extra = "") => `<section class="sec"><h2>${h}</h2><p class="lead">${lead}</p>
		<div class="card"><div class="scroll"><table>
			<thead><tr><th>${col}</th><th class="num">${W().Many}</th><th class="num">Visibility</th><th class="num">Cited rate</th><th class="num">Citation share</th><th class="num">SOV</th><th>Top competitor</th></tr></thead><tbody>
			${extra}${list.map((o) => `<tr><td>${esc(o.name)}${o.prompts < 3 ? '<span class="tag dir" title="Fewer than 3 prompts">Directional</span>' : ""}</td><td class="num">${o.prompts}</td><td class="num">${pctTxt(o.m.visibility)}</td><td class="num">${pctTxt(o.m.citedRate)}</td><td class="num">${pctTxt(o.m.citationShare)}</td><td class="num">${pctTxt(o.m.sov)}</td><td>${esc(o.top)}</td></tr>`).join("") || `<tr><td colspan="7">${muted("Nothing to show for these filters.")}</td></tr>`}
		</tbody></table></div></div></section>`;
	const summaryRows = locSummary.map((o) => `<tr class="me"><td><b>${esc(o.name)}</b></td><td class="num">${o.prompts}</td><td class="num">${pctTxt(o.m.visibility)}</td><td class="num">${pctTxt(o.m.citedRate)}</td><td class="num">${pctTxt(o.m.citationShare)}</td><td class="num">${pctTxt(o.m.sov)}</td><td>${esc(o.top)}</td></tr>`).join("");
	const br = metricsOf(cur.filter((r) => isBranded(r.prompt)));
	return `
	<section class="sec"><h2>Scorecard by source</h2><p class="lead">${isAio() ? "Every metric for Google AI Overview, across your keywords" : `${chatSources().length > 1 ? "Every metric for Live ChatGPT, the OpenAI API and both combined" : `Every metric for ${esc(chatSources().map((k) => SOURCES[k]).join(", ") || "this source")}`} (commercial prompts in brackets)`}</p>
		<div class="card"><div class="scroll"><table>
			<thead><tr><th>Source</th><th class="num">Answers</th><th class="num">Visibility</th><th class="num">Cited rate</th><th class="num">Citation share</th><th class="num">Share of voice</th><th class="num">Citation SOV</th><th class="num">Fan-out referral</th></tr></thead><tbody>
			${scoreRows.map(({ label, e, m, mc }) => `<tr class="${e === S.model ? "me" : ""}"><td>${esc(label)}</td><td class="num">${m.n}</td>
				<td class="num">${pctTxt(m.visibility)} ${muted(`(${pctTxt(mc?.visibility)})`)}</td><td class="num">${pctTxt(m.citedRate)}</td>
				<td class="num">${pctTxt(m.citationShare)}</td><td class="num">${pctTxt(m.sov)} ${muted(`(${pctTxt(mc?.sov)})`)}</td>
				<td class="num">${pctTxt(m.citationSov)}</td><td class="num">${m.surfaced ? `${pctTxt(m.referral)} ${muted(`${m.referred}/${m.surfaced}`)}` : "-"}</td></tr>`).join("")}
		</tbody></table></div>${br ? `<div class="note">Branded and comparison prompts (${br.n} answers) are kept out of commercial figures. Their visibility: ${pctTxt(br.visibility)}.</div>` : ""}</div>
	</section>
	<section class="sec"><h2>Visibility over time</h2><p class="lead">Visibility, cited rate and citation share per scrape</p>
		<div class="card"><div class="chartbox"><canvas id="ch-vis2" role="img" aria-label="Visibility metrics over time"></canvas></div>${trendNote(P)}</div></section>
	${winnersHtml(cur, prev, { full: true })}
	<section class="sec"><h2>Offering performance</h2><p class="lead">${isAio() ? "Keywords per offering" : "Non-branded prompts per offering"}, strongest to weakest</p>
		<div class="card"><div class="scroll"><table>
			<thead><tr><th>Offering</th><th class="num">${W().Many}</th><th class="num">Visibility</th><th class="num">Cited rate</th><th class="num">Citation share</th><th class="num">SOV</th><th>Top competitor</th></tr></thead><tbody>
			${offerings.map((o) => `<tr><td>${esc(o.name)}${o.prompts < 3 ? '<span class="tag dir" title="Fewer than 3 prompts">Directional</span>' : ""}</td><td class="num">${o.prompts}</td><td class="num">${pctTxt(o.m.visibility)}</td><td class="num">${pctTxt(o.m.citedRate)}</td><td class="num">${pctTxt(o.m.citationShare)}</td><td class="num">${pctTxt(o.m.sov)}</td><td>${esc(o.top)}</td></tr>`).join("") || `<tr><td colspan="7">${muted("No offerings yet.")}</td></tr>`}
		</tbody></table></div></div></section>
	${hasLocationTags() ? groupTable("Visibility by location", "Prompts that name a location vs national ones, then each location, strongest to weakest", "Location", locations, summaryRows) : ""}
	${hasKeywordTags() ? groupTable("Visibility by keyword", "Each search keyword's prompts, strongest to weakest", "Keyword", keywordRows) : ""}
	${hasProductTags() ? groupTable("Product in the prompt", "Visibility when the prompt names a specific product vs asks generally", "Product", products) : ""}`;
}

// ---------- sentiment ----------
// One row per answer (run_sentiment): each tracked brand the answer names gets a tone,
// per-aspect tones, positioning labels, verbatim quotes (with the sources cited next to
// them) and short phrases. List rank = the brand's position in the answer's ranked list.
//   Net sentiment = % of mentions positive − % negative (−100 to +100)
const UGC = new Set(["reddit.com", "quora.com", "youtube.com", "linkedin.com", "medium.com", "x.com", "twitter.com", "facebook.com", "instagram.com", "tiktok.com", "threads.net", "discord.com", "stackoverflow.com", "stackexchange.com", "glassdoor.com", "glassdoor.co.in", "ambitionbox.com", "trustpilot.com", "g2.com", "capterra.com", "producthunt.com", "indeed.com", "substack.com", "github.com", "careers360.com", "shiksha.com", "coursereport.com", "switchup.org"]);
const hostOf = (u) => { try { return baseDomain(new URL(u).hostname); } catch { return ""; } };
const isUgc = (u) => UGC.has(hostOf(u));
const TONE_ORDER = { negative: 0, neutral: 1, positive: 2 };
const QUOTE_ORDER = { negative: 0, positive: 1, neutral: 2 };
const TONE_TEXT = { positive: "Positive", neutral: "Neutral", negative: "Negative" };
const TONE_PATHS = {
	positive: '<circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="3"/>',
	neutral: '<circle cx="12" cy="12" r="9"/><path d="M8 15h8"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="3"/>',
	negative: '<circle cx="12" cy="12" r="9"/><path d="M16 16s-1.5-2-4-2-4 2-4 2"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="3"/>',
};
const toneIcon = (tone, title) => tone ? `<span class="tone ${tone}" title="${esc(title || TONE_TEXT[tone])}" role="img" aria-label="${esc(title || TONE_TEXT[tone])}">${icon(TONE_PATHS[tone])}</span>` : "";
const fmtNet = (v) => (v == null ? "-" : `${v > 0 ? "+" : ""}${v}`);
/** prompt|source → that prompt's run from the most recent scrape in the set. */
function latestBy(runs) {
	const when = new Map(DATA.batches.map((b) => [b.id, new Date(b.started_at).getTime()]));
	const out = new Map();
	for (const r of runs) {
		const k = `${r.prompt}|${r.provider}`;
		const have = out.get(k);
		if (!have || when.get(r.batch_id) > when.get(have.batch_id)) out.set(k, r);
	}
	return out;
}

/** Sentiment for one brand over a set of runs (only runs that have been analysed count). */
function sentMetrics(runs, name) {
	const rows = runs.map((r) => ({ r, s: SENT_BY_RUN.get(r.id) })).filter((x) => x.s).map((x) => ({ ...x, b: x.s.brands.find((b) => b.name === name) }));
	const named = rows.filter((x) => x.b);
	const count = (t) => named.filter((x) => x.b.tone === t).length;
	const pos = count("positive"), neu = count("neutral"), neg = count("negative"), n = named.length;
	const lists = rows.filter((x) => x.s.is_list);
	const ranked = lists.filter((x) => x.b?.rank);
	const labels = new Map(), aspects = new Map(), phrases = new Map();
	for (const { b } of named) {
		for (const l of b.labels || []) labels.set(l, (labels.get(l) || 0) + 1);
		for (const a of b.aspects || []) { const e = aspects.get(a.aspect) || { positive: 0, neutral: 0, negative: 0 }; e[a.tone]++; aspects.set(a.aspect, e); }
		for (const p of b.phrases || []) { const e = phrases.get(p.text) || { n: 0, positive: 0, neutral: 0, negative: 0 }; e.n++; e[p.tone]++; phrases.set(p.text, e); }
	}
	return {
		scored: rows.length, total: runs.length, n, pos, neu, neg,
		net: n ? Math.round(((pos - neg) / n) * 100) : null,
		lists: lists.length, listed: ranked.length,
		avgRank: ranked.length ? ranked.reduce((a, x) => a + x.b.rank, 0) / ranked.length : null,
		top1: lists.length ? ranked.filter((x) => x.b.rank === 1).length / lists.length : null,
		top3: lists.length ? ranked.filter((x) => x.b.rank <= 3).length / lists.length : null,
		labels, aspects, phrases, named,
	};
}
const netOf = (e) => { const n = e.positive + e.neutral + e.negative; return n ? Math.round(((e.positive - e.negative) / n) * 100) : null; };
/** Majority tone of a phrase's uses; ties read as neutral. */
const topTone = (e) => (e.positive > e.neutral && e.positive > e.negative ? "positive" : e.negative > e.neutral && e.negative > e.positive ? "negative" : "neutral");
function split3(pos, neu, neg) {
	const n = pos + neu + neg || 1;
	return `<span class="split3" title="${pos} positive · ${neu} neutral · ${neg} negative"><span class="p" style="width:${(pos / n) * 100}%"></span><span class="u" style="width:${(neu / n) * 100}%"></span><span class="n" style="width:${(neg / n) * 100}%"></span></span>`;
}
/** Change in a −100..100 or count value; lower-is-better flips the colour (list rank). */
function deltaNum(cur, prev, { unit = "", lowerBetter = false, digits = 0 } = {}) {
	if (cur == null || prev == null) return "";
	const d = Number((cur - prev).toFixed(digits));
	const good = lowerBetter ? d < 0 : d > 0;
	const cls = d === 0 ? "flat" : good ? "up" : "down";
	return `<span class="delta ${cls}">${d > 0 ? "+" : ""}${d}${unit} vs previous</span>`;
}

/** Where the client sits in one answer: "#2 of 6", "Not in list", "Named, unranked"… */
function rankText(s, b) {
	if (!s) return { t: "Not analysed", cls: "" };
	if (b?.rank) return { t: `#${b.rank} of ${s.list_entries.length}`, cls: b.rank === 1 ? "good" : b.rank <= 3 ? "ok" : "" };
	if (s.is_list) return { t: b ? "Outside main list" : "Not in list", cls: "bad" };
	return { t: b ? "Named, unranked" : "Not named", cls: b ? "" : "muted" };
}
function sentCell(run) {
	if (!run) return muted("-");
	const s = SENT_BY_RUN.get(run.id);
	const b = s?.brands.find((x) => x.is_client);
	const rk = rankText(s, b);
	return `<span class="sentcell">${b ? toneIcon(b.tone) : '<span class="tone none" title="Not named"></span>'}<span class="rankchip ${rk.cls}">${esc(rk.t)}</span></span>`;
}
function sentChange(now, before) {
	if (!now || !before) return muted("-");
	const sn = SENT_BY_RUN.get(now.id), so = SENT_BY_RUN.get(before.id);
	if (!sn || !so) return muted("-");
	const bn = sn.brands.find((x) => x.is_client), bo = so.brands.find((x) => x.is_client);
	const t = [];
	if (bn && bo && bn.tone !== bo.tone) t.push(TONE_ORDER[bn.tone] > TONE_ORDER[bo.tone] ? ["good", `Tone ${bo.tone} → ${bn.tone}`] : ["bad", `Tone ${bo.tone} → ${bn.tone}`]);
	if (bn && !bo) t.push(["good", "Now named"]);
	if (!bn && bo) t.push(["bad", "No longer named"]);
	const rn = bn?.rank ?? null, ro = bo?.rank ?? null;
	if (rn && ro && rn !== ro) t.push(rn < ro ? ["good", `Rank #${ro} → #${rn}`] : ["bad", `Rank #${ro} → #${rn}`]);
	else if (rn && !ro && so.is_list) t.push(["good", `Entered list at #${rn}`]);
	else if (rn && !ro) t.push(["good", `Ranked #${rn}`]);
	else if (!rn && ro) t.push(["bad", `Dropped from list (was #${ro})`]);
	return t.length ? t.map(([k, l]) => `<span class="chg ${k}">${esc(l)}</span>`).join("") : muted("No change");
}
const sourceLinks = (urls) => urls.length
	? urls.map((u) => `<a class="srclink" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(hostOf(u) || u)}</a>${isUgc(u) ? '<span class="tag ugc">UGC</span>' : ""}`).join(" ")
	: muted("No source cited next to this claim");

function tabSentiment(P, curAll, prevAll) {
	const order = new Map(itemList().map((q, i) => [q, i]));
	const promptList = [...new Set(curAll.map((r) => r.prompt))].sort((a, b) => (order.get(a) ?? 999) - (order.get(b) ?? 999));
	if (S.sentPrompt && !promptList.includes(S.sentPrompt)) S.sentPrompt = null;
	const onPrompt = (r) => !S.sentPrompt || r.prompt === S.sentPrompt;
	const cur = curAll.filter(onPrompt), prev = prevAll.filter(onPrompt);
	const me = DATA.client.name;
	const m = sentMetrics(cur, me), pm = prev.length ? sentMetrics(prev, me) : null;
	const hasPrev = pm && pm.scored > 0;
	const controls = `<div class="sent-controls">
<label class="selwrap"><span>${W().One}</span><select id="sent-prompt"><option value="">All ${promptList.length} ${W().many} in view</option>${promptList.map((q) => `<option value="${esc(q)}" ${S.sentPrompt === q ? "selected" : ""}>${(order.get(q) ?? 0) + 1}. ${esc(q.length > 90 ? `${q.slice(0, 90)}…` : q)}</option>`).join("")}</select></label>
		<div class="ranges" role="group" aria-label="Sources">${[["all", "All sources"], ["ugc", "UGC only"]].map(([k, v]) => `<button type="button" data-ugc="${k}" class="${(S.sentUgc || "all") === k ? "on" : ""}">${v}</button>`).join("")}</div></div>`;
	if (!m.scored) {
		return `<section class="sec"><h2>Sentiment</h2><p class="lead">How AI answers describe you and where you rank in their lists</p>${controls}
			<div class="card empty">These answers haven't been analysed for sentiment yet. Analysis runs automatically after each scrape.</div></section>`;
	}
	const coverage = m.scored < m.total ? `<div class="note">${m.total - m.scored} of ${m.total} answers in this view are still being analysed and aren't counted yet.</div>` : "";
	const pctN = (x) => (x == null ? "-" : `${pct(x)}<span class="unit">%</span>`);

	// Tiles
	const tiles = `<div class="grid">
		<div class="card kpi c3"><h3>Net sentiment</h3><div class="val">${fmtNet(m.net)}</div>${split3(m.pos, m.neu, m.neg)}
			<div class="note">${m.pos} positive · ${m.neu} neutral · ${m.neg} negative, across ${m.n} answer${m.n === 1 ? "" : "s"} naming you</div>${hasPrev ? deltaNum(m.net, pm.net) : ""}</div>
		<div class="card kpi c3"><h3>Average list rank</h3><div class="val">${m.avgRank == null ? "-" : `#${m.avgRank.toFixed(1)}`}</div>
			<div class="note">Listed in ${m.listed} of ${m.lists} ranked list${m.lists === 1 ? "" : "s"}</div>${hasPrev ? deltaNum(m.avgRank, pm.avgRank, { lowerBetter: true, digits: 1 }) : ""}</div>
		<div class="card kpi c3"><h3>#1 in lists</h3><div class="val">${pctN(m.top1)}</div><div class="bar2"><span style="width:${pct(m.top1) ?? 0}%"></span></div>${hasPrev ? delta(m.top1, pm.top1) : ""}</div>
		<div class="card kpi c3"><h3>Top 3 in lists</h3><div class="val">${pctN(m.top3)}</div><div class="bar2"><span style="width:${pct(m.top3) ?? 0}%"></span></div>${hasPrev ? delta(m.top3, pm.top3) : ""}</div>
	</div>${coverage}`;

	// You vs competitors
	const brands = [{ name: me, me: true }, ...DATA.client.competitors.filter((c) => S.compSet === "all" || isDeclared(c)).map((c) => ({ name: c.name, me: false, declared: isDeclared(c) }))]
		.map((x) => ({ ...x, m: sentMetrics(cur, x.name), pm: hasPrev ? sentMetrics(prev, x.name) : null }))
		.filter((x) => x.me || x.m.n || x.pm?.n)
		.sort((a, b) => Number(b.me) - Number(a.me) || b.m.n - a.m.n);
	const topLabels = (mm, k = 2) => [...mm.labels.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([l]) => `<span class="lbl">${esc(l)}</span>`).join("") || muted("-");
	const brandTable = `<div class="card"><div class="scroll"><table>
		<thead><tr><th>Brand</th><th class="num">Answers naming</th><th class="num">Net</th><th>Tone split</th><th class="num">Change</th><th class="num">Avg list rank</th><th class="num">#1 in lists</th><th>Described as</th></tr></thead><tbody>
		${brands.map((x) => `<tr class="${x.me ? "me" : ""}"><td>${brandName(x, { youTag: "You" })}</td><td class="num">${x.m.n}</td><td class="num">${fmtNet(x.m.net)}</td><td>${x.m.n ? split3(x.m.pos, x.m.neu, x.m.neg) : muted("-")}</td>
			<td class="num">${x.pm && x.m.net != null && x.pm.net != null ? deltaNum(x.m.net, x.pm.net).replace(" vs previous", "") : muted("-")}</td>
			<td class="num">${x.m.avgRank == null ? "-" : `#${x.m.avgRank.toFixed(1)}`}</td><td class="num">${pctTxt(x.m.top1)}</td><td>${topLabels(x.m)}</td></tr>`).join("")}
		</tbody></table></div>${brands.length === 1 ? `<div class="note">No competitor is named in these answers yet.</div>` : ""}</div>`;

	// Aspects
	const asp = [...m.aspects.entries()].map(([a, e]) => ({ a, e, n: e.positive + e.neutral + e.negative, net: netOf(e), p: pm?.aspects.get(a) })).sort((x, y) => y.n - x.n);
	const aspectCard = `<div class="card c6"><h3>By aspect <small>what the answers comment on about you</small></h3>
		${asp.length ? `<div class="scroll"><table class="tight"><thead><tr><th>Aspect</th><th class="num">Mentions</th><th>Tone split</th><th class="num">Net</th><th class="num">Change</th></tr></thead><tbody>
		${asp.map((x) => `<tr><td>${esc(x.a[0].toUpperCase() + x.a.slice(1))}</td><td class="num">${x.n}</td><td>${split3(x.e.positive, x.e.neutral, x.e.negative)}</td><td class="num">${fmtNet(x.net)}</td><td class="num">${x.p ? deltaNum(x.net, netOf(x.p)).replace(" vs previous", "") || muted("-") : muted(hasPrev ? "New" : "-")}</td></tr>`).join("")}
		</tbody></table></div>` : `<p class="note">No aspect-level comments in these answers.</p>`}</div>`;

	// Positioning labels
	const lbls = [...m.labels.entries()].sort((a, b) => b[1] - a[1]);
	const labelCard = `<div class="card c6"><h3>How you're positioned <small>share of answers naming you</small></h3>
		${lbls.length ? `<ul class="poslist">${lbls.map(([l, n]) => { const p = pm?.labels.get(l) || 0; const d = hasPrev ? n - p : null; return `<li><span class="nm">${esc(l)}</span><span class="minibar"><span style="width:${(n / Math.max(1, m.n)) * 100}%;background:var(--brand)"></span></span><span class="v">${pctTxt(n / Math.max(1, m.n))}</span><span class="dd2">${d == null ? "" : d === 0 ? muted("=") : `<span class="delta ${d > 0 ? "up" : "down"}">${d > 0 ? "+" : ""}${d}</span>`}</span></li>`; }).join("")}</ul>` : `<p class="note">No positioning labels apply yet.</p>`}
		<div class="note">Affordable, Premium, Expensive and similar labels are given only when an answer clearly supports them.</div></div>`;

	// Phrases (n-grams the answers use about you)
	const phr = [...m.phrases.entries()].map(([t, e]) => ({ t, e, p: pm?.phrases.get(t)?.n || 0 })).sort((a, b) => b.e.n - a.e.n || TONE_ORDER[topTone(a.e)] - TONE_ORDER[topTone(b.e)]);
	const phrChange = (x) => (!hasPrev ? "" : !x.p ? '<span class="chg good">New</span>' : x.e.n === x.p ? "" : `<span class="delta ${x.e.n > x.p ? "up" : "down"}">${x.e.n > x.p ? "+" : ""}${x.e.n - x.p}</span>`);
	const phraseCard = `<div class="card c12"><h3>Phrases used about you <small>most frequent first${hasPrev ? ", change vs previous" : ""}</small></h3>
		${phr.length ? `<ul class="phrlist">${phr.slice(0, 24).map((x) => `<li>${toneIcon(topTone(x.e))}<span class="t">“${esc(x.t)}”</span><span class="x">${x.e.n > 1 ? `×${x.e.n}` : ""}</span>${phrChange(x)}</li>`).join("")}</ul>
		${phr.length > 24 ? `<div class="note">+ ${phr.length - 24} phrases used once.</div>` : ""}` : `<p class="note">No descriptive phrases yet.</p>`}</div>`;

	// Evidence: quotes about you + the pages cited next to them
	const ugcOnly = S.sentUgc === "ugc";
	const quotes = m.named.flatMap(({ r, b }) => (b.quotes || []).map((q) => ({ ...q, prompt: r.prompt, provider: r.provider })))
		.filter((q) => !ugcOnly || q.sources.some(isUgc))
		.sort((a, b) => QUOTE_ORDER[a.tone] - QUOTE_ORDER[b.tone]);
	const srcMap = new Map();
	for (const q of m.named.flatMap(({ b }) => b.quotes || [])) {
		for (const u of q.sources) {
			const d = hostOf(u);
			if (!d || (ugcOnly && !isUgc(u))) continue;
			const e = srcMap.get(d) || { d, positive: 0, neutral: 0, negative: 0, url: u, ugc: isUgc(u) };
			e[q.tone]++;
			srcMap.set(d, e);
		}
	}
	const srcRows = [...srcMap.values()].sort((a, b) => b.positive + b.neutral + b.negative - (a.positive + a.neutral + a.negative));
	const allQuotes = m.named.flatMap(({ b }) => b.quotes || []);
	const unsourced = allQuotes.filter((q) => !q.sources.length).length;
	const ugcEmpty = ugcOnly ? `<p class="note">None of the claims about you in this view cite a UGC page (Reddit, Quora, YouTube, review sites). Answers are drawing on publishers and official sites instead.</p>` : "";
	const qRow = (q) => `<li class="quote ${q.tone}">${toneIcon(q.tone)}<div><q>${esc(q.text)}</q><div class="qmeta">${sourceLinks(q.sources)} ${muted(`· ${esc(SOURCES[q.provider] || q.provider)} · “${esc(q.prompt.length > 60 ? `${q.prompt.slice(0, 60)}…` : q.prompt)}”`)}</div></div></li>`;
	const evidence = `<div class="grid top">
		<div class="card c7"><h3>What the answers say about you <small>criticism first, then praise</small></h3>
			${quotes.length ? `<ul class="quotes">${quotes.slice(0, 6).map(qRow).join("")}</ul>${quotes.length > 6 ? `<details class="ch-more"><summary>Show all ${quotes.length} quotes</summary><ul class="quotes">${quotes.slice(6).map(qRow).join("")}</ul></details>` : ""}` : ugcEmpty || `<p class="note">No quotes in this view.</p>`}</div>
		<div class="card c5"><h3>Sources behind the claims <small>cited next to them</small></h3>
			${srcRows.length ? `<div class="scroll"><table class="tight"><thead><tr><th>Source</th><th class="num" title="Positive claims">${toneIcon("positive")}</th><th class="num" title="Neutral claims">${toneIcon("neutral")}</th><th class="num" title="Negative claims">${toneIcon("negative")}</th></tr></thead><tbody>
			${srcRows.slice(0, 12).map((x) => `<tr><td><a class="srclink" href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.d)}</a>${x.ugc ? '<span class="tag ugc">UGC</span>' : ""}${x.d === CLIENT_DOMAIN ? '<span class="tag me">You</span>' : ""}</td><td class="num">${x.positive}</td><td class="num">${x.neutral}</td><td class="num">${x.negative}</td></tr>`).join("")}
			</tbody></table></div>` : ugcEmpty || `<p class="note">No cited pages next to claims in this view.</p>`}
			${!ugcOnly && allQuotes.length ? `<div class="note">${allQuotes.length - unsourced} of ${allQuotes.length} quotes have a source cited next to them. The rest come from list items or tables the answer didn't cite.</div>` : ""}</div>
	</div>`;

	// Per-prompt table
	const engines = S.model === "all" ? sourcesPresent() : [S.model];
	const curBy = latestBy(cur), prevBy = latestBy(prev);
	const promptRows = (S.sentPrompt ? [S.sentPrompt] : promptList).map((q) => {
		const cells = engines.map((e) => ({ now: curBy.get(`${q}|${e}`), before: prevBy.get(`${q}|${e}`) }));
		const lbl = new Map();
		for (const { now } of cells) { const b = SENT_BY_RUN.get(now?.id)?.brands.find((x) => x.is_client); for (const l of b?.labels || []) lbl.set(l, (lbl.get(l) || 0) + 1); }
		const intent = intentOf(q);
		return `<tr class="click sentrow" tabindex="0" data-prompt="${esc(q)}"><td class="num">${(order.get(q) ?? 0) + 1}</td><td>${esc(q)}${intent ? ` <span class="tag">${esc(intent)}</span>` : ""}</td>
			${cells.map(({ now, before }) => `<td>${sentCell(now)}</td>${prev.length ? `<td>${sentChange(now, before)}</td>` : ""}`).join("")}
			<td>${[...lbl.keys()].slice(0, 2).map((l) => `<span class="lbl">${esc(l)}</span>`).join("") || muted("-")}</td></tr>`;
	}).join("");
	const promptTable = `<div class="card"><div class="scroll"><table>
		<thead><tr><th class="num">#</th><th>${W().One}</th>${engines.map((e) => `<th data-label="${esc(SOURCES[e])}">${esc(SOURCES[e])}</th>${prev.length ? `<th data-label="Change ${esc(SOURCES[e])}">Change</th>` : ""}`).join("")}<th>Described as</th></tr></thead>
		<tbody>${promptRows || `<tr><td colspan="8">${muted(`No ${W().many} match these filters.`)}</td></tr>`}</tbody></table></div>
		<div class="note">${toneIcon("positive")} positive ${toneIcon("neutral")} neutral ${toneIcon("negative")} negative tone toward you. "#2 of 6" is your position in the answer's ranked list. Click a row for the quotes, sources and full list.</div></div>`;

	return `<section class="sec"><h2>Sentiment</h2><p class="lead">How AI answers describe you, and where you rank when they list options${S.sentPrompt ? " · one prompt" : ""}</p>${controls}${tiles}</section>
		<section class="sec"><h2>Sentiment over time</h2><p class="lead">Net sentiment toward you and your average list rank, per scrape</p>
			<div class="card"><div class="chartbox"><canvas id="ch-sent" role="img" aria-label="Net sentiment and list rank over time"></canvas></div>${trendNote(P)}</div></section>
		<section class="sec"><div class="sec-head"><div><h2>You vs competitors</h2><p class="lead">Tone and list position for every brand the answers name${hasFound() ? ". Competitors found in the answers get tone scores from the next weekly scrape" : ""}</p></div>${compSetSwitch()}</div>${brandTable}</section>
		<section class="sec"><h2>Positioning</h2><p class="lead">The labels, aspects and words the answers attach to you</p>
			<div class="grid top">${labelCard}${aspectCard}${phraseCard}</div></section>
		<section class="sec"><h2>Evidence</h2><p class="lead">The sentences behind the sentiment, and the pages cited next to them${ugcOnly ? " · UGC only" : ""}</p>${evidence}</section>
<section class="sec"><h2>By ${W().one}</h2><p class="lead">Your tone and list position in each answer${prev.length ? ", with what changed since the previous scrape" : ""}</p>${promptTable}</section>`;
}

/** Sentiment detail for one prompt: per source, the ranked list, each brand's tone, labels, quotes. */
function openSentiment(prompt, runs) {
	const matches = newestFirst(runs.filter((r) => r.prompt === prompt));
	document.getElementById("d-title").textContent = prompt;
	const body = document.getElementById("d-body");
	body.innerHTML = matches.map((r) => {
		const s = SENT_BY_RUN.get(r.id);
		const when = (DATA.batches.find((b) => b.id === r.batch_id) || {}).started_at;
		const head = `<h4>${esc(SOURCES[r.provider] || r.provider)} ${muted(when ? `· ${fmtDate(when)}` : "")}${latestTag(r, matches)}</h4>`;
		if (!s) return `${head}<p>${muted("Not analysed yet.")}</p><hr>`;
		const compNames = new Set(DATA.client.competitors.map((c) => c.name));
		const list = s.is_list ? `<div class="sd-list"><b>Ranked list in this answer</b><ol>${s.list_entries.map((e, i) => {
			const who = s.brands.find((b) => b.rank === i + 1);
			return `<li class="${who?.is_client ? "me" : ""}">${esc(e.replace(/^\d+[.)]\s+/, ""))}${who ? (who.is_client ? '<span class="tag me">You</span>' : compNames.has(who.name) ? '<span class="tag">Competitor</span>' : "") : ""}</li>`;
		}).join("")}</ol></div>` : `<p class="note">This answer isn't a ranked list.</p>`;
		const brands = s.brands.length ? s.brands.slice().sort((a, b) => Number(b.is_client) - Number(a.is_client)).map((b) => `<div class="sd-brand ${b.is_client ? "me" : ""}">
			<div class="sd-head">${toneIcon(b.tone)}<b>${esc(b.name)}</b>${b.is_client ? '<span class="tag me">You</span>' : ""}<span class="rankchip">${esc(rankText(s, b).t)}</span></div>
			${(b.labels || []).length || (b.aspects || []).length ? `<div class="sd-tags">${(b.labels || []).map((l) => `<span class="lbl">${esc(l)}</span>`).join("")}${(b.aspects || []).map((a) => `<span class="asp ${a.tone}">${esc(a.aspect)}: ${esc(a.tone)}</span>`).join("")}</div>` : ""}
			${(b.quotes || []).length ? `<ul class="quotes">${b.quotes.map((q) => `<li class="quote ${q.tone}">${toneIcon(q.tone)}<div><q>${esc(q.text)}</q><div class="qmeta">${sourceLinks(q.sources)}</div></div></li>`).join("")}</ul>` : ""}
			${(b.phrases || []).length ? `<div class="sd-phr">${b.phrases.map((p) => `<span class="phr ${p.tone}">“${esc(p.text)}”</span>`).join("")}</div>` : ""}</div>`).join("")
			: `<p>${muted(`No tracked brand is named in this answer.`)}</p>`;
		return `${head}${list}${brands}<hr>`;
	}).join("") + `<button type="button" class="btn" id="sd-full">Read the full answer${matches.length > 1 ? "s" : ""}</button>`;
	document.getElementById("sd-full")?.addEventListener("click", () => openPrompt(prompt, runs));
	const dlg = document.getElementById("detail");
	if (!dlg.open) dlg.showModal();
	dlg.scrollTop = 0;
}

// Citations-tab state kept between in-place category selections (no full re-render).
let CAT_CTX = null;

function catListsHtml() {
	const { cites, dc, pdc, prev, allCats } = CAT_CTX;
	const ranked = [...dc.entries()].filter(([d]) => !S.category || categoryOf(d) === S.category).sort((a, b) => b[1] - a[1]);
	const shown = S.allDomains ? ranked : ranked.slice(0, 15);
	const maxN = shown[0]?.[1] || 1;
	const urlCount = cites.filter((c) => !S.category || categoryOf(c.domain) === S.category).reduce((acc, c) => { const e = acc.get(c.url) || { url: c.url, title: c.title, domain: c.domain, n: 0 }; e.n++; acc.set(c.url, e); return acc; }, new Map());
	const topUrls = [...urlCount.values()].sort((a, b) => b.n - a.n).slice(0, 12);
	return `<h2>Top cited domains${S.category ? ` · ${esc(S.category)} <button type="button" class="tag" id="clear-cat" style="cursor:pointer;background:none">clear ✕</button>` : ""}</h2><p class="lead">Ranked by citations in the selected period</p>
		<div class="grid">
			<div class="card c7"><div class="scroll"><table>
				<thead><tr><th>Domain</th><th>Category</th><th class="num">Citations</th><th class="num">Previous</th></tr></thead><tbody>
				${shown.map(([d, n]) => `<tr class="${d === CLIENT_DOMAIN ? "me" : ""}"><td>${esc(d)}${COMP_DOMAINS.has(d) ? `<div class="sub">${esc(COMP_DOMAINS.get(d))}</div>` : ""}</td><td>${catCell(d)}</td><td class="num"><span class="minibar"><span style="width:${(n / maxN) * 100}%;background:${categoryColor(categoryOf(d), allCats)}"></span></span>${n}</td><td class="num">${prev.length ? pdc.get(d) || 0 : "-"}</td></tr>`).join("") || `<tr><td colspan="4">${muted("No citations.")}</td></tr>`}
			</tbody></table></div>${ranked.length > 15 ? `<button type="button" class="linkbtn" id="toggle-domains">${S.allDomains ? "Show top 15 only" : `Show all ${ranked.length} domains`}</button>` : ""}</div>
			<div class="card c5"><h3>Most-cited pages</h3><div class="scroll"><table><tbody>
				${topUrls.map((u) => `<tr><td><a href="${esc(u.url)}" target="_blank" rel="noopener noreferrer">${esc(u.title || u.url.replace(/^https?:\/\//, "").slice(0, 70))}</a><div style="color:var(--muted);font-size:12px">${esc(baseDomain(u.domain))}</div></td><td class="num">${u.n}</td></tr>`).join("")}
			</tbody></table></div></div>
		</div>`;
}

/** Under the donut: each category's top site, or, with a category selected, that category's top sites. */
function catSideHtml() {
	const { dc, allCats, leaders = [] } = CAT_CTX;
	if (!S.category) {
		return `<h3 style="margin-top:20px">Top site per category</h3>
			<table class="tight"><tbody>${leaders.map((r) => `<tr class="click cat" tabindex="0" data-cat="${esc(r.c)}"><td><span class="swatch" style="background:${categoryColor(r.c, allCats)}"></span>${esc(r.d)}<div class="sub2">${esc(r.c)}</div></td><td class="num">${r.n}</td></tr>`).join("")}</tbody></table>`;
	}
	const color = categoryColor(S.category, allCats);
	const sites = [...dc.entries()].filter(([d]) => categoryOf(d) === S.category).sort((a, b) => b[1] - a[1]);
	const total = sites.reduce((a, [, n]) => a + n, 0) || 1;
	return `<h3 style="margin-top:20px;align-items:center">Top sites in ${esc(S.category)} <button type="button" class="linkbtn" id="side-clear">← All categories</button></h3>
		${sites.length ? "" : `<p class="note">No citations in this category in the selected period.</p>`}
		<table class="tight"><tbody>${sites.slice(0, 10).map(([d, n]) => `<tr class="${d === CLIENT_DOMAIN ? "me" : ""}"><td><span class="swatch" style="background:${color}"></span>${esc(d)}<div class="sub2"><span class="minibar" style="width:96px"><span style="width:${(n / total) * 100}%;background:${color}"></span></span>${pctTxt(n / total)} of this category</div></td><td class="num">${n}</td></tr>`).join("")}</tbody></table>
		${sites.length > 10 ? `<div class="note">+ ${sites.length - 10} more in the domain list below.</div>` : ""}`;
}

/** Clicking a row in a category list (table or side panel) selects that category. */
function bindCatRows(root = document) {
	root.querySelectorAll("tr.cat").forEach((tr) => {
		const go = () => selectCategory(tr.dataset.cat);
		tr.addEventListener("click", go);
		tr.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
	});
	root.querySelector("#side-clear")?.addEventListener("click", () => selectCategory(null));
}

function donutCenterHtml() {
	const { cites, cats } = CAT_CTX;
	if (!S.category) return `<div class="n">${cites.length}</div><div class="l">citations</div>`;
	const n = cats.get(S.category) || 0;
	return `<div class="n">${n}</div><div class="l">${esc(S.category)}<br>${pctTxt(cites.length ? n / cites.length : 0)} of citations</div>`;
}

function tabCitations(P, cur, prev) {
	const m = metricsOf(cur), pm = metricsOf(prev);
	const cites = cur.flatMap((r) => CITES_BY_RUN.get(r.id) || []);
	const pcites = prev.flatMap((r) => CITES_BY_RUN.get(r.id) || []);
	const byCat = (list) => list.reduce((acc, c) => { const k = categoryOf(c.domain); acc.set(k, (acc.get(k) || 0) + 1); return acc; }, new Map());
	const cats = byCat(cites), pcats = byCat(pcites);
	const allCats = sortCategories([...new Set([...cats.keys(), ...pcats.keys()])]);
	if (S.category && !cats.has(S.category)) S.category = null;
	const catRows = allCats.map((c) => ({ c, n: cats.get(c) || 0, share: cites.length ? (cats.get(c) || 0) / cites.length : 0,
		pshare: pcites.length ? (pcats.get(c) || 0) / pcites.length : null, domains: new Set(cites.filter((x) => categoryOf(x.domain) === c).map((x) => baseDomain(x.domain))).size }))
		.filter((r) => r.n || r.pshare)
		// Biggest first; categories that dropped to zero sink to the bottom (shown muted).
		.sort((a, b) => b.n - a.n);
	const domCount = (list) => list.reduce((acc, c) => acc.set(baseDomain(c.domain), (acc.get(baseDomain(c.domain)) || 0) + 1), new Map());
	const dc = domCount(cites), pdc = domCount(pcites);
	CAT_CTX = { cites, cats, dc, pdc, prev, allCats };
	// Most-cited domain in each category (skip the client's own site), biggest categories first.
	const leaders = catRows.filter((r) => r.n && r.c !== "Your site" && r.c !== "Other").map((r) => {
		const top = [...dc.entries()].filter(([d]) => categoryOf(d) === r.c).sort((a, b) => b[1] - a[1])[0];
		return top ? { c: r.c, d: top[0], n: top[1], total: r.n } : null;
	}).filter(Boolean).sort((a, b) => b.total - a.total).slice(0, 8);
	CAT_CTX.leaders = leaders;
	const kpiNum = (label, v, pv) => `<div class="card kpi c3"><h3>${esc(label)}</h3><div class="val">${v ?? "-"}</div>${pv == null ? "" : `<span class="delta ${v - pv > 0 ? "up" : v - pv < 0 ? "down" : "flat"}">${v - pv > 0 ? "+" : ""}${v - pv} vs previous</span>`}</div>`;
	return `
	<section class="sec"><h2>Citations</h2><p class="lead">The sources AI engines read and link to when they answer your prompts</p>
		<div class="grid">
			${kpiNum("Total citations", m.citations, pm?.citations ?? null)}
			${kpiNum("Unique domains", m.domains, pm?.domains ?? null)}
			${kpi("Brand citation share", m.citationShare, pm?.citationShare)}
			${kpi("Citation share of voice", m.citationSov, pm?.citationSov, "Your citations vs every competitor's")}
		</div></section>
	<section class="sec"><h2>Citation categories</h2><p class="lead">What kind of site gets cited. Click a category to highlight it and filter the lists below.</p>
		<div class="grid">
			<div class="card c5 catcard"><div class="chartbox short"><canvas id="ch-cat" role="img" aria-label="Citations by category"></canvas>
				<div class="donut-center" id="donut-center">${donutCenterHtml()}</div></div>
				<div id="cat-side">${catSideHtml()}</div></div>
			<div class="card c7"><div class="scroll"><table>
				<thead><tr><th>Category</th><th class="num">Citations</th><th class="num">Share</th><th class="num">Change</th><th class="num">Domains</th></tr></thead><tbody>
				${catRows.map((r) => `<tr class="click cat ${S.category === r.c ? "sel" : ""}${r.n ? "" : " zero"}" tabindex="0" data-cat="${esc(r.c)}" ${r.n ? "" : 'title="No citations in this period"'}><td><span class="swatch" style="background:${categoryColor(r.c, allCats)}"></span>${esc(r.c)}</td><td class="num">${r.n}</td><td class="num">${pctTxt(r.share)}</td><td class="num">${delta(r.share, r.pshare, { text: false })}</td><td class="num">${r.domains}</td></tr>`).join("")}
			</tbody></table></div></div>
		</div></section>
	<section class="sec" id="cat-lists">${catListsHtml()}</section>`;
}

/** Re-render only the domain/page lists under the categories (selection, show-all). */
function refreshLists() {
	const lists = document.getElementById("cat-lists");
	if (!lists) return;
	lists.innerHTML = catListsHtml();
	bindLists(lists);
}
function bindLists(root) {
	root.querySelector("#clear-cat")?.addEventListener("click", () => selectCategory(null));
	root.querySelector("#toggle-domains")?.addEventListener("click", () => { S.allDomains = !S.allDomains; refreshLists(); });
	makeSortable(root);
	addTableExports(root);
}

/** Category selection updates in place: highlight the slice, sync rows, refresh only the lists. */
function selectCategory(cat) {
	S.category = cat && S.category !== cat ? cat : null;
	document.querySelectorAll("tr.cat").forEach((tr) => tr.classList.toggle("sel", tr.dataset.cat === S.category));
	const center = document.getElementById("donut-center");
	if (center) center.innerHTML = donutCenterHtml();
	const side = document.getElementById("cat-side");
	if (side) {
		side.innerHTML = catSideHtml();
		bindCatRows(side);
	}
	const lists = document.getElementById("cat-lists");
	if (lists) {
		refreshLists();
	}
	highlightDonut();
}

function withAlpha(color, a) {
	const c = String(color).trim();
	if (c.startsWith("#") && c.length === 7) return `rgba(${parseInt(c.slice(1, 3), 16)},${parseInt(c.slice(3, 5), 16)},${parseInt(c.slice(5, 7), 16)},${a})`;
	if (c.startsWith("rgb(")) return c.replace("rgb(", "rgba(").replace(")", `,${a})`);
	if (c.startsWith("hsl(")) return c.replace(")", ` / ${a})`);
	return c;
}

function highlightDonut() {
	const chart = charts.cat;
	if (!chart) return;
	const ds = chart.data.datasets[0];
	const base = chart.$baseColors;
	ds.backgroundColor = chart.data.labels.map((l, i) => (!S.category || l === S.category ? base[i] : withAlpha(base[i], 0.18)));
	ds.offset = chart.data.labels.map((l) => (l === S.category ? 12 : 0));
	ds.borderWidth = chart.data.labels.map((l) => (l === S.category ? 0 : 2));
	chart.update();
}

function tabFanout(P, cur) {
	const m = metricsOf(cur);
	if (!m.surfaced) return `<section class="sec"><h2>Fan-out</h2><p class="lead">The web searches Live ChatGPT ran before answering</p><div class="card empty">No fan-out data for this selection. The OpenAI API doesn't expose surfaced results; switch the model to Live ChatGPT or All models.</div></section>`;
	const surfacedNotCited = new Map(), surfacedAll = new Map();
	for (const r of cur) {
		const citedDomains = new Set((CITES_BY_RUN.get(r.id) || []).map((c) => baseDomain(c.domain)));
		for (const f of FANOUT_BY_RUN.get(r.id) || []) {
			const d = baseDomain(f.domain);
			if (!d) continue;
			surfacedAll.set(d, (surfacedAll.get(d) || 0) + 1);
			if (!citedDomains.has(d)) surfacedNotCited.set(d, (surfacedNotCited.get(d) || 0) + 1);
		}
	}
	const youSurfaced = surfacedAll.get(CLIENT_DOMAIN) || 0;
	const top = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
	const row = ([d, n]) => `<tr class="${d === CLIENT_DOMAIN ? "me" : ""}"><td>${esc(d)}</td><td>${catCell(d)}</td><td class="num">${n}</td></tr>`;
	return `<section class="sec"><h2>Fan-out</h2><p class="lead">The pages Live ChatGPT's searches surfaced, and how many it went on to cite</p>
		<div class="grid">
			<div class="card kpi c4"><h3>Results surfaced</h3><div class="val">${m.surfaced}</div></div>
			<div class="card kpi c4"><h3>Fan-out referral</h3><div class="val">${pct(m.referral)}<span class="unit">%</span></div><div class="note">${m.referred} of ${m.surfaced} surfaced results were cited</div></div>
			<div class="card kpi c4"><h3>Your site surfaced</h3><div class="val">${youSurfaced}<span class="unit">×</span></div><div class="note">${youSurfaced ? "Appeared in search results" : "Not surfaced in this period"}</div></div>
		</div></section>
	<section class="sec"><div class="grid">
		<div class="card c6"><h3>Most surfaced domains</h3><div class="scroll"><table><thead><tr><th>Domain</th><th>Category</th><th class="num">Times</th></tr></thead><tbody>${top(surfacedAll).map(row).join("")}</tbody></table></div></div>
		<div class="card c6"><h3>Surfaced but never cited</h3><div class="scroll"><table><thead><tr><th>Domain</th><th>Category</th><th class="num">Times</th></tr></thead><tbody>${top(surfacedNotCited).map(row).join("")}</tbody></table></div>
			<div class="note">Pages the search found but the answer passed over. A stronger page on these topics could win the citation.</div></div>
	</div></section>`;
}

function tabInsights(P) {
	const inPeriod = (DATA.insights || []).filter((i) => P.cur.some((b) => b.id === i.batch_id));
	if (!inPeriod.length) return `<section class="sec"><h2>Insights</h2><p class="lead">Analysis written for each weekly scrape</p><div class="card insight-empty">${icon('<path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>')}
		<div><b>This period's analysis isn't published yet</b>
		<p>After each weekly scrape is reviewed, this tab shows the headline for the week, key findings, priority actions, notes on competitors and the sites worth reaching out to.${(DATA.insights || []).length ? ' Earlier analyses are available under "All time".' : ""}</p>
		<a class="btn" href="#overview">See this period's numbers on Overview</a></div></div></section>`;
	const i = inPeriod[0], c = i.content || {};
	return `<section class="sec"><h2>Insights</h2><p class="lead">Analysis of the scrape on ${fmtDate((DATA.batches.find((b) => b.id === i.batch_id) || {}).started_at || i.created_at)}</p>
		<div class="card" style="margin-bottom:16px"><p class="headline">${esc(i.headline)}</p>${i.summary ? `<p class="summary" style="margin:0">${esc(i.summary)}</p>` : ""}</div>
		<div class="grid">
			${(c.findings || []).length ? `<div class="card c6"><h3>Findings</h3><ul class="plain">${c.findings.map((f) => `<li>${esc(typeof f === "string" ? f : f.text || "")}</li>`).join("")}</ul></div>` : ""}
			${(c.actions || []).length ? `<div class="card c6"><h3>Priority actions</h3><ol class="actions">${c.actions.map((a) => `<li><b>${esc(a.title)}</b><span>${esc(a.detail || "")}</span></li>`).join("")}</ol></div>` : ""}
			${(c.competitors || []).length ? `<div class="card c12"><h3>Competitors</h3><ul class="plain">${c.competitors.map((x) => `<li><b>${esc(x.name)}</b>: ${esc(x.note || "")}</li>`).join("")}</ul></div>` : ""}
			${(c.outreach || []).length ? `<div class="card c12"><h3>Outreach targets</h3><div class="scroll"><table><thead><tr><th>Site</th><th>Tier</th><th>Page cited</th><th>Angle</th></tr></thead><tbody>
				${c.outreach.slice(0, 20).map((o) => `<tr><td>${esc(o.domain)}</td><td>${o.tier ? `<span class="tag ${esc(String(o.tier).toLowerCase())}">${esc(o.tier)}</span>` : ""}</td><td>${o.url ? `<a href="${esc(o.url)}" target="_blank" rel="noopener noreferrer">${esc(o.url.replace(/^https?:\/\//, "").slice(0, 60))}</a>` : ""}</td><td>${muted(esc(o.angle || o.gap || ""))}</td></tr>`).join("")}
			</tbody></table></div></div>` : ""}
		</div></section>`;
}

// ---------- outreach ----------
// The outreach plan (client_outreach): every site the answers cite or the searches surfaced.
// Targets are content publishers our team reviewed; status is set by the team on /admin.
let OUTREACH = null; // null = not loaded, {hidden, sites} or {error}
// The team turns the tab on per client on /admin; hidden until client_outreach says otherwise.
const outreachOn = () => !!OUTREACH && !OUTREACH.error && OUTREACH.hidden === false;
// Fan-out is hidden for Google AI Overview (Google doesn't expose its searches); Prompts reads Keywords there.
const visibleTabs = () => TABS
	.filter(([id]) => (id !== "outreach" || outreachOn()) && !(id === "fanout" && isAio()))
	.map((t) => (t[0] === "prompts" ? [t[0], W().Many, t[2]] : t));
const O_STATUS = { planned: "Planned", sent: "Outreach sent", in_touch: "In touch", published: "Published" };
async function loadOutreach(force = false) {
	if (OUTREACH && !force) return;
	try {
		const res = await rpc("client_outreach", { p_session: SESSION });
		if (res?.error === "session") { store.del(SESSION_KEY); return showLogin("Your session ended. Please sign in again."); }
		const changed = JSON.stringify(res) !== JSON.stringify(OUTREACH);
		const wasOn = outreachOn();
		OUTREACH = res || { hidden: true, sites: [] };
		if (S.tab === "outreach" && !outreachOn()) { S.tab = "overview"; if (location.hash === "#outreach") history.replaceState(null, "", "#overview"); }
		if (changed && (S.tab === "outreach" || wasOn !== outreachOn())) renderApp();
	} catch (e) {
		if (!OUTREACH) { OUTREACH = { error: e.message }; if (S.tab === "outreach") renderApp(); }
	}
}
const oStatus = (s) => s.status
	? `<span class="ostatus ${esc(s.status)}">${esc(O_STATUS[s.status] || s.status)}</span>${s.status_at ? `<br><small class="sitetype">${fmtDate(s.status_at)}</small>` : ""}`
	: muted("-");
function oPages(s) {
	const u = s.urls || [];
	if (!u.length) return muted("-");
	const link = (x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer" title="${esc(x.title || x.url)}">${esc((x.title || x.url.replace(/^https?:\/\//, "")).slice(0, 70))}</a>`;
	return u.length === 1 ? link(u[0])
		: `${link(u[0])}<details class="more"><summary>+${u.length - 1} more</summary><ul class="plain">${u.slice(1).map((x) => `<li>${link(x)}</li>`).join("")}</ul></details>`;
}
function tabOutreach() {
	const head = `<section class="sec"><h2>Outreach</h2><p class="lead">Sites AI answers rely on for your topics, and our outreach to them</p>`;
	const builtNote = () => (built ? `<p class="note" style="margin-top:-6px">Site list based on answers up to ${fmtDate(built)}; statuses are live.</p>` : "");
	if (!OUTREACH) { loadOutreach(); return `${head}<div class="card empty">Loading the outreach plan…</div></section>`; }
	if (OUTREACH.hidden) return `${head}<div class="card empty">Outreach isn't available for this account.</div></section>`;
	if (OUTREACH.error) return `${head}<div class="card err">Couldn't load the outreach plan. ${esc(OUTREACH.error)}</div></section>`;
	const sites = OUTREACH.sites || [];
	if (!sites.length) return `${head}<div class="card empty">The outreach plan is being prepared and will appear here soon.</div></section>`;
	const targets = sites.filter((s) => s.relevant);
	const count = (f) => targets.filter(f).length;
	const built = sites.reduce((m, s) => (s.last_seen && s.last_seen > m ? s.last_seen : m), "");
	const cats = sortCategories([...new Set(sites.map((s) => categoryOf(s.domain)))]);
	if (!(S.oview === "relevance" || S.oview === "all" || cats.includes(S.oview))) S.oview = "relevance";
	const byPriority = (a, b) => (a.priority || 9) - (b.priority || 9) || b.cited - a.cited || b.surfaced - a.surfaced;
	const list = S.oview === "relevance" ? targets.sort(byPriority)
		: (S.oview === "all" ? sites : sites.filter((s) => categoryOf(s.domain) === S.oview))
			.slice().sort((a, b) => (b.relevant - a.relevant) || byPriority(a, b));
	// Search: any domain or page (URL or title), across every view when typing.
	const oq = S.oq.trim().toLowerCase();
	const hit = (s) => s.domain.includes(oq) || (s.urls || []).some((u) => u.url.toLowerCase().includes(oq) || (u.title || "").toLowerCase().includes(oq));
	const shown = oq ? list.filter(hit) : list;
	const showKind = S.oview !== "relevance";
	const seen = (s) => `${s.cited ? `${s.cited} cited` : ""}${s.cited && s.surfaced ? "<br>" : ""}${s.surfaced ? muted(`${s.surfaced} in searches`) : ""}`;
	const row = (s) => `<tr class="${s.relevant ? "" : "dim"}"><td><b>${esc(s.domain)}</b>${showKind ? `<br><small class="sitetype">${s.relevant ? "Outreach target" : esc(s.kind || "Not reviewed yet")}</small>` : ""}</td>
		<td>${catCell(s.domain)}</td>
		<td>${s.priority ? `<span class="tag p${s.priority}" style="margin-left:0">P${s.priority}</span>` : muted("-")}</td>
		<td class="num">${seen(s)}</td><td class="pages">${oPages(s)}</td><td>${oStatus(s)}</td></tr>`;
	const btn = (id, label, n) => `<button type="button" data-oview="${esc(id)}" class="${S.oview === id ? "on" : ""}">${esc(label)} <span class="unit">${n}</span></button>`;
	return `${head}${builtNote()}
		<div class="grid">
			<div class="card kpi c3"><h3>Outreach targets</h3><div class="val">${targets.length}</div><div class="note">${count((s) => s.priority === 1)} top priority (P1)</div></div>
			<div class="card kpi c3"><h3>Outreach sent</h3><div class="val">${count((s) => ["sent", "in_touch", "published"].includes(s.status))}</div><div class="note">of ${targets.length} targets</div></div>
			<div class="card kpi c3"><h3>In touch</h3><div class="val">${count((s) => ["in_touch", "published"].includes(s.status))}</div><div class="note">sites that replied</div></div>
			<div class="card kpi c3"><h3>Published</h3><div class="val">${count((s) => s.status === "published")}</div><div class="note">mentions or links won</div></div>
		</div></section>
	<section class="sec"><div class="sec-head"><div><h2>${S.oview === "relevance" ? "Relevant sites" : S.oview === "all" ? "All sites" : esc(S.oview)}</h2>
		<p class="lead">${S.oview === "relevance" ? "Content publishers that AI answers cite, in priority order. P1: cited in 3+ answers · P2: cited in 1-2 · P3: found in ChatGPT's searches but not cited yet" : "Every site cited in the answers or surfaced in ChatGPT's searches. Government sites, big publishers, platforms and business sites aren't outreach targets"}</p></div></div>
		<div class="osearch"><input type="search" id="o-search" placeholder="Search any domain or page, e.g. freightwaves.com" value="${esc(S.oq)}" aria-label="Search outreach sites">${oq ? `<span class="unit">${shown.length} of ${list.length} in this view${S.oview === "all" ? "" : ` · <a href="#" data-oview-all>search all ${sites.length} sites</a>`}</span>` : ""}</div>
		<div class="seg" role="tablist" aria-label="Outreach view" style="margin-bottom:12px">${btn("relevance", "Relevance", targets.length)}${btn("all", "All", sites.length)}${cats.map((c) => btn(c, c, sites.filter((s) => categoryOf(s.domain) === c).length)).join("")}</div>
		<div class="card"><div class="scroll"><table class="outreach"><thead><tr><th>Site</th><th>Category</th><th>Priority</th><th class="num">Seen in answers</th><th>Pages</th><th>Status</th></tr></thead>
		<tbody>${shown.map(row).join("") || `<tr><td colspan="6" class="empty">${oq ? `No site matches "${esc(S.oq)}" in this view.` : "No sites here yet."}</td></tr>`}</tbody></table></div></div></section>`;
}

// Wording follows the aeo-data-analysis skill's definitions so the dashboard and the
// weekly Excel report describe each number the same way. Client-facing: no tool names.
const DEFINITIONS = [
	["Visibility", "How often AI answers name you (answers naming you ÷ all answers)."],
	["Cited rate", "How often answers cite a page on your website."],
	["Share of voice", "Your mentions vs every competitor's (the client's list plus those found in the answers)."],
	["AI presence", "Average of named, cited and top-3-in-a-list rates: who is winning in AI answers overall."],
	["Client-declared", "A competitor on the list the client gave us. Others were found in the answers themselves."],
	["Citation share", "Your website's share of all citations."],
	["Citation SOV", "Your citations vs every competitor's citations."],
	["Fan-out referral", "Search results the AI found and then cited (Live ChatGPT only)."],
	["Commercial prompts", "Buying questions that don't name you. Branded ones are reported separately."],
	["Live ChatGPT / OpenAI API", "chatgpt.com with web search from your country / the model answering directly."],
	["Net sentiment", "Positive minus negative mentions of you, as a share of answers naming you (−100 to +100)."],
	["List rank", "Your position when an answer ranks options, e.g. #2 of 6. Averages use only lists you're in."],
	["Keyword", "The search keyword a prompt represents. Several prompts can track one keyword; hover \"+N more\" for its related keywords."],
	["Directional", "Fewer than 3 prompts: a signal, not a verdict."],
	["Google AI Overview", "The AI summary Google shows above its search results, checked per keyword from your country. Reported on its own, never inside All models."],
	["Triggers AI Overview", "Whether Google showed an AI Overview for the keyword at that check. A keyword without one counts as not named and not cited."],
	["Google organic rank", "Your best position in Google's normal results (top 10) for the keyword, from the same search."],
];
const foot = () => `<section class="foot"><h3>How these numbers work</h3>
	<dl class="defs">${DEFINITIONS.map(([t, d]) => `<div><dt>${t}</dt><dd>${d}</dd></div>`).join("")}</dl>
<p class="caveat">${isAio() ? "Each keyword is searched once per scrape." : "Each prompt runs once per AI source per scrape."} Answers vary run to run, so read trends across several weeks.</p></section>`;

// ---------- sortable tables ----------
// Every data table gets click-to-sort headers. Sorting moves the existing rows
// (no re-render), and the choice is remembered per table across re-renders.
const SORTS = {};
const tableKey = (t) => [...t.tHead.rows[0].cells].map((c) => c.dataset.label || c.textContent.trim()).join("|");
function cellValue(td) {
	const txt = (td?.textContent || "").trim();
	if (!txt || txt === "-") return null;
	const num = txt.replace(/,/g, "").match(/^[+-]?\d+(\.\d+)?/);
	return num ? Number(num[0]) : txt.toLowerCase();
}
function sortTable(t, col, dir) {
	const body = t.tBodies[0];
	if (!body) return;
	const rows = [...body.rows];
	if (rows.length < 2 || rows.some((r) => r.cells.length === 1 && r.cells[0].colSpan > 1)) return;
	rows.sort((a, b) => {
		const x = cellValue(a.cells[col]), y = cellValue(b.cells[col]);
		if (x === null && y === null) return 0;
		if (x === null) return 1; // blanks always last
		if (y === null) return -1;
		const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
		return dir === "asc" ? c : -c;
	});
	for (const r of rows) body.appendChild(r);
	[...t.tHead.rows[0].cells].forEach((th, i) => {
		if (i === col) th.setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
		else th.removeAttribute("aria-sort");
	});
}
function makeSortable(root = document) {
	root.querySelectorAll("main table").forEach((t) => {
		if (!t.tHead || t.dataset.sortable) return;
		t.dataset.sortable = "1";
		const key = tableKey(t);
		[...t.tHead.rows[0].cells].forEach((th, i) => {
			if (!th.textContent.trim()) return;
			th.classList.add("sortable");
			th.tabIndex = 0;
			th.title = `Sort by ${th.textContent.trim()}`;
			const go = () => {
				const isNum = [...t.tBodies[0].rows].some((r) => typeof cellValue(r.cells[i]) === "number");
				const cur = SORTS[key];
				const dir = cur && cur.col === i ? (cur.dir === "asc" ? "desc" : "asc") : isNum ? "desc" : "asc";
				SORTS[key] = { col: i, dir };
				sortTable(t, i, dir);
			};
			th.addEventListener("click", go);
			th.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
		});
		if (SORTS[key]) sortTable(t, SORTS[key].col, SORTS[key].dir);
	});
}

// ---------- CSV export ----------
// Excel-friendly CSV: BOM, quoted cells, and cells that look like formulas neutralised.
function csvCell(v) {
	let t = v == null ? "" : String(v);
	if (/^[=+\-@\t\r]/.test(t) && !/^[+\-][\d.,]+ ?(?:%|pts?)?$/.test(t)) t = "'" + t; // plain signed numbers ("-24 pts") stay as they are
	return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}
function downloadCsv(name, header, rows) {
	const text = "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
	const a = document.createElement("a");
	a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
	a.download = name;
	document.body.appendChild(a);
	a.click();
	setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
	toast(`Downloaded ${rows.length} row${rows.length === 1 ? "" : "s"}`);
}
const slugPart = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const csvName = (what) => `${slugPart(DATA.client.name)}-${slugPart(what)}-${new Date().toISOString().slice(0, 10)}.csv`;
const isoDay = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const batchDay = (id) => isoDay((DATA.batches.find((b) => b.id === id) || {}).started_at);
const engineName = (p) => MODELS[p] || p;

/** Every table on the page gets a small "CSV" button that downloads exactly what it shows. */
function addTableExports(root = document) {
	root.querySelectorAll("main table").forEach((t) => {
		if (!t.tHead || t.dataset.exportable) return;
		t.dataset.exportable = "1";
		const wrap = t.closest(".scroll") || t;
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "csvbtn";
		btn.textContent = "CSV";
		btn.title = "Download this table as a CSV file";
		btn.addEventListener("click", () => {
			const cols = [...t.tHead.rows[0].cells].map((c, i) => [i, (c.dataset.label || c.textContent).trim()]).filter(([, h]) => h);
			// Each part of a cell (name, tag, sub-line) becomes its own " · "-separated piece.
			const part = (n) => n.nodeType === 3 ? n.textContent.trim()
				: n.matches?.("svg, img, button, input, canvas") ? ""
				: n.matches?.("select") ? (n.selectedOptions[0]?.textContent || "").trim()
				: n.childElementCount ? [...n.childNodes].map(part).filter(Boolean).join(" · ") : n.textContent.trim();
			const text = (td) => (td ? part(td).replace(/\s+/g, " ") : "");
			const rows = [...t.tBodies].flatMap((b) => [...b.rows]).filter((r) => !(r.cells.length === 1 && r.cells[0].colSpan > 1)).map((r) => cols.map(([i]) => text(r.cells[i])));
			const sec = t.closest(".sec")?.querySelector("h2, h3")?.textContent.trim() || "";
			const title = TABS.find(([id]) => id === S.tab)?.[1] || "table";
			downloadCsv(csvName(sec && sec !== title ? `${title} ${sec}` : title), cols.map(([, h]) => h), rows);
		});
		wrap.parentNode.insertBefore(btn, wrap);
	});
}

/** The top-bar Export: the raw rows behind the current tab, for the current period and filters. */
function exportTab(cur) {
	if (S.tab === "outreach") {
		const sites = OUTREACH?.sites || [];
		if (!sites.length) return toast("Nothing to export yet");
		const label = { planned: "Planned", sent: "Outreach sent", in_touch: "In touch", published: "Published" };
		return downloadCsv(csvName("outreach plan"), ["Domain", "Category", "Target", "Priority", "Status", "Status date", "Cited in answers", "In searches", "Last seen", "Pages"],
			sites.map((x) => [x.domain, categoryOf(x.domain), x.relevant ? "Yes" : "No", x.priority ? `P${x.priority}` : "", label[x.status] || x.status || "", isoDay(x.status_at), x.cited, x.surfaced, isoDay(x.last_seen), (x.urls || []).map((u) => u.url).join(" | ")]));
	}
	if (!cur.length) return toast("Nothing to export for this period and filters");
	if (S.tab === "citations" || S.tab === "fanout") {
		const fan = S.tab === "fanout";
		const rows = cur.flatMap((r) => ((fan ? FANOUT_BY_RUN : CITES_BY_RUN).get(r.id) || []).map((c) => ({ r, c })))
			.filter(({ c }) => c.domain && (fan || !S.category || categoryOf(c.domain) === S.category));
		return downloadCsv(csvName(fan ? "fan-out results" : S.category ? `citations ${S.category}` : "citations"),
			["Date", "Engine", W().One, "Position", ...(isAio() ? ["Where"] : []), "Domain", "Category", "Site type", "Competitor", "Title", "URL"],
			rows.map(({ r, c }) => [batchDay(r.batch_id), engineName(r.provider), r.prompt, c.position, ...(isAio() ? [c.kind === "inline" ? "In the answer" : c.kind === "reference" ? "Source card" : ""] : []), baseDomain(c.domain), categoryOf(c.domain), siteTypeOf(c.domain), COMP_DOMAINS.get(baseDomain(c.domain)) || "", c.title || "", c.url || ""]));
	}
	// Every other tab: one row per answer, with visibility, competitors and sentiment.
	return downloadCsv(csvName(`${TABS.find(([id]) => id === S.tab)?.[1] || "answers"} answers`),
		["Date", "Engine", W().One, ...(isAio() ? ["Triggers AI Overview"] : []), "Brand named", "Brand cited", "Tone", "List position", "Competitors named", "Competitors cited", "Citations", ...(isAio() ? ["Google organic rank"] : ["Searches ChatGPT ran"])],
		cur.map((r) => {
			const sn = SENT_BY_RUN.get(r.id);
			const b = sn?.brands?.find((x) => x.is_client);
			const pos = listPos(r, () => false, true);
			return [batchDay(r.batch_id), engineName(r.provider), r.prompt, ...(isAio() ? [r.aio_shown ? "Yes" : "No"] : []), r.brand_mentioned ? "Yes" : "No", r.brand_cited ? "Yes" : "No", b?.tone || "",
				pos == null ? "" : `#${pos}${sn?.list_entries?.length ? ` of ${sn.list_entries.length}` : ""}`,
				r.competitors_mentioned.join("; "), r.competitors_cited.join("; "), (CITES_BY_RUN.get(r.id) || []).length,
				...(isAio() ? [r.organic_rank ?? "Not in top 10"] : [(r.web_queries || []).join(" | ")])];
		}));
}

// ---------- render ----------
function renderApp() {
	for (const k of Object.keys(charts)) { charts[k].destroy(); delete charts[k]; }
	if (isAio() && S.tab === "fanout") S.tab = "overview";
	const P = periods();
	const cur = runsOf(P.cur), prev = runsOf(P.prev);
	const title = visibleTabs().find(([id]) => id === S.tab)?.[1] || "Overview";
	let body;
	if (S.tab === "outreach") body = tabOutreach();
	else if (!cur.length) body = `<div class="card empty">No answers match this period and filters. Try "All time" or another model.</div>`;
	else if (S.tab === "prompts") body = tabPrompts(P, cur, prev);
	else if (S.tab === "visibility") body = tabVisibility(P, cur, prev);
	else if (S.tab === "sentiment") body = tabSentiment(P, cur, prev);
	else if (S.tab === "citations") body = tabCitations(P, cur, prev);
	else if (S.tab === "fanout") body = tabFanout(P, cur);
	else if (S.tab === "insights") body = tabInsights(P);
	else body = tabOverview(P, cur, prev);
	// A first section titled like the page itself ("Citations" under "Citations") only stutters.
	body = body.replace(`<section class="sec"><h2>${title}</h2>`, '<section class="sec">');
	document.getElementById("app").innerHTML = shell(filterBar(title, P) + body + foot());
	bind(P);
	makeSortable();
	addTableExports();
	document.getElementById("export-csv")?.addEventListener("click", () => exportTab(cur));
	if (cur.length) drawCharts(P, cur, prev);
}

// Re-rendering closes menus; filter picks keep the filter menu open (and its scroll
// position) so several filters can be set in one go.
let filterScroll = 0;
function reopenFilter() {
	const m = document.getElementById("menu-filter");
	if (!m) return;
	m.classList.add("open");
	m.scrollTop = filterScroll;
}
function bind(P) {
	const $ = (s) => document.querySelectorAll(s);
	document.getElementById("menu-filter")?.addEventListener("scroll", (e) => { filterScroll = e.target.scrollTop; });
	document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
	document.getElementById("logout")?.addEventListener("click", logout);
	document.getElementById("weekly-set")?.addEventListener("click", (e) => setWeekly(e.currentTarget.dataset.on === "1"));
	$(".fav img").forEach((img) => img.addEventListener("error", () => { img.parentElement.textContent = img.parentElement.dataset.init || ""; }));
	$("[data-range]").forEach((b) => b.addEventListener("click", () => { S.range = b.dataset.range; renderApp(); }));
	$("[data-menu]").forEach((b) => b.addEventListener("click", (e) => {
		e.stopPropagation();
		const menu = document.getElementById(`menu-${b.dataset.menu}`);
		const open = menu.classList.contains("open");
		document.querySelectorAll(".menu.open").forEach((x) => x.classList.remove("open"));
		if (!open) menu.classList.add("open");
	}));
	$(".menu").forEach((m) => m.addEventListener("click", (e) => e.stopPropagation()));
	$("[data-model]").forEach((b) => b.addEventListener("click", () => {
		const wasAio = isAio();
		S.model = b.dataset.model;
		// Prompt filters don't apply to keywords (and back): start the other view unfiltered.
		if (wasAio !== isAio()) Object.assign(S, { intent: "all", offering: "all", location: "all", locPick: [], product: "all", keyword: "all", sentPrompt: null });
		renderApp();
	}));
	$("[data-oview]").forEach((b) => b.addEventListener("click", () => { S.oview = b.dataset.oview; renderApp(); }));
	$("[data-oview-all]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); S.oview = "all"; renderApp(); document.getElementById("o-search")?.focus(); }));
	document.getElementById("o-search")?.addEventListener("input", (e) => {
		S.oq = e.target.value;
		const pos = e.target.selectionStart;
		renderApp();
		const box = document.getElementById("o-search");
		box.focus();
		box.setSelectionRange(pos, pos);
	});
	$("[data-intent]").forEach((b) => b.addEventListener("click", () => { S.intent = b.dataset.intent; renderApp(); reopenFilter(); }));
	$("[data-offering]").forEach((b) => b.addEventListener("click", () => { S.offering = b.dataset.offering; renderApp(); reopenFilter(); }));
	$("[data-location]").forEach((b) => b.addEventListener("click", () => { S.location = b.dataset.location; S.locPick = []; renderApp(); reopenFilter(); }));
	$("[data-loc-pick]").forEach((c) => c.addEventListener("change", () => {
		const picked = [...$("[data-loc-pick]")].filter((x) => x.checked).map((x) => x.dataset.locPick);
		S.locPick = picked;
		S.location = picked.length ? "pick" : "all";
		renderApp(); reopenFilter();
	}));
	document.getElementById("loc-clear")?.addEventListener("click", () => { S.location = "all"; S.locPick = []; renderApp(); reopenFilter(); });
	document.getElementById("loc-q")?.addEventListener("input", (e) => {
		S.locQuery = e.target.value;
		const q = S.locQuery.toLowerCase();
		$(".locpick-list .chk").forEach((l) => { l.hidden = !!q && !l.dataset.name.includes(q); });
	});
	$("[data-product]").forEach((b) => b.addEventListener("click", () => { S.product = b.dataset.product; renderApp(); reopenFilter(); }));
	document.getElementById("f-keyword")?.addEventListener("change", (e) => { S.keyword = e.target.value; renderApp(); reopenFilter(); });
	document.getElementById("apply-custom")?.addEventListener("click", () => {
		const f = document.getElementById("f-from").value, t = document.getElementById("f-to").value;
		if (!f || !t || f > t) return;
		Object.assign(S, { range: "custom", from: f, to: t });
		renderApp();
	});
	document.getElementById("tg-prev")?.addEventListener("change", (e) => { S.prevLine = e.target.checked; renderApp(); });
	document.getElementById("tg-comp")?.addEventListener("change", (e) => { S.compareComps = e.target.checked; renderApp(); });
	$("[data-headline]").forEach((b) => b.addEventListener("click", () => { S.headline = b.dataset.headline; renderApp(); }));
	$("[data-compset]").forEach((b) => b.addEventListener("click", () => { S.compSet = b.dataset.compset; renderApp(); }));
	document.getElementById("toggle-comps")?.addEventListener("click", () => { S.allComps = !S.allComps; renderApp(); });
	bindCatRows();
	document.getElementById("clear-cat")?.addEventListener("click", () => selectCategory(null));
	document.getElementById("toggle-domains")?.addEventListener("click", () => { S.allDomains = !S.allDomains; refreshLists(); });
	document.getElementById("sent-prompt")?.addEventListener("change", (e) => { S.sentPrompt = e.target.value || null; renderApp(); });
	$("[data-ugc]").forEach((b) => b.addEventListener("click", () => { S.sentUgc = b.dataset.ugc; renderApp(); }));
	$("tr.sentrow").forEach((tr) => {
		const open = () => openSentiment(tr.dataset.prompt, runsOf(P.cur));
		tr.addEventListener("click", open);
		tr.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
	});
	$("tr.prompt").forEach((tr) => {
		const open = () => openPrompt(tr.dataset.prompt, runsOf(P.cur));
		tr.addEventListener("click", open);
		tr.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
	});
}
document.addEventListener("click", () => document.querySelectorAll(".menu.open").forEach((m) => m.classList.remove("open")));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.querySelectorAll(".menu.open").forEach((m) => m.classList.remove("open")); });
window.addEventListener("hashchange", () => {
	const t = location.hash.slice(1);
	if (t === "outreach" && OUTREACH && !outreachOn()) return; // hidden for this client
	if (TABS.some(([id]) => id === t)) { S.tab = t; if (DATA) { renderApp(); window.scrollTo(0, 0); } }
});

// ---------- charts ----------
function baseOpts() {
	const grid = css("--line"), mutedC = css("--muted");
	return {
		maintainAspectRatio: false,
		interaction: { mode: "index", intersect: false },
		scales: {
			y: { min: 0, max: 100, border: { display: false }, ticks: { callback: (v) => `${v}%`, color: mutedC, font: { family: "JetBrains Mono" } }, grid: { color: grid } },
			x: { border: { display: false }, ticks: { color: mutedC }, grid: { display: false } },
		},
		plugins: {
			legend: { position: "bottom", labels: { color: mutedC, boxWidth: 12, boxHeight: 2, padding: 16 } },
			tooltip: { backgroundColor: css("--card"), titleColor: css("--ink"), bodyColor: css("--ink"), borderColor: grid, borderWidth: 1, callbacks: { label: (c) => `${c.dataset.label}: ${c.parsed.y ?? "-"}%` } },
		},
	};
}
const rgba = (c, a) => (c.startsWith("rgb(") ? c.replace("rgb(", "rgba(").replace(")", `,${a})`) : c);
function area(color) {
	return (ctx) => {
		const c = ctx.chart;
		if (!c.chartArea) return "transparent";
		const g = c.ctx.createLinearGradient(0, c.chartArea.top, 0, c.chartArea.bottom);
		g.addColorStop(0, rgba(color, 0.35));
		g.addColorStop(1, rgba(color, 0));
		return g;
	};
}
// Draws each dataset's value above its point when there's only one scrape, so a
// single point reads as a reading, not a rendering glitch.
const pointLabels = {
	id: "pointLabels",
	afterDatasetsDraw(chart) {
		if (chart.data.labels.length !== 1) return;
		const { ctx } = chart;
		const items = chart.data.datasets.map((ds, i) => {
			const meta = chart.getDatasetMeta(i);
			if (meta.hidden || ds.data[0] == null) return null;
			const pt = meta.data[0];
			return { x: pt.x + 14, y: pt.y, text: `${ds.label} ${ds.$fmt ? ds.$fmt(ds.data[0]) : `${ds.data[0]}%`}`, color: typeof ds.borderColor === "string" ? ds.borderColor : css("--ink") };
		}).filter(Boolean).sort((p, q) => p.y - q.y);
		// Stack labels that would collide (same or close values) 16px apart.
		for (let i = 1; i < items.length; i++) if (items[i].y - items[i - 1].y < 16) items[i].y = items[i - 1].y + 16;
		ctx.save();
		ctx.font = "600 12px JetBrains Mono, monospace";
		ctx.textAlign = "left";
		ctx.textBaseline = "middle";
		for (const it of items) { ctx.fillStyle = it.color; ctx.fillText(it.text, it.x, it.y); }
		ctx.restore();
	},
};
function singlePoint(opts, datasets, n) {
	if (n !== 1) return opts;
	opts.scales.x.offset = true;
	for (const ds of datasets) ds.pointRadius = Math.max(ds.pointRadius || 0, ds === datasets[0] ? 7 : 5);
	return opts;
}

function drawCharts(P, cur, prev) {
	const brand = css("--brand"), brand2 = css("--brand-2");
	const greys = [css("--comp-1"), css("--comp-2"), css("--comp-3")];
	const trend = P.trend.length ? P.trend : P.cur;
	const labels = trend.map((b) => fmtShort(b.started_at));
	const per = (fn) => trend.map((b) => pct(fn(runsOf([b]))));
	const vis = document.getElementById("ch-vis");
	if (vis) {
		const H = headline(), meB = { me: true, name: DATA.client.name };
		const ds = [{ label: H.label, data: per((rs) => headlineOf(rs, meB)), borderColor: brand, backgroundColor: area(brand), fill: true, borderWidth: 3, tension: 0.35, pointRadius: 4, pointBackgroundColor: brand }];
		if (S.prevLine && P.prev.length) {
			const prevTrend = P.prev.slice(-trend.length);
			ds.push({ label: "Previous period", data: trend.map((_, i) => { const b = prevTrend[i]; return b ? pct(headlineOf(runsOf([b]), meB)) : null; }), borderColor: brand2, borderDash: [6, 4], borderWidth: 2, tension: 0.35, pointRadius: 3 });
		}
		if (S.compareComps) {
			entityRows(cur, prev, { by: H.key }).filter((r) => !r.me && r[H.key]).slice(0, 3).forEach((r, i) => ds.push({ label: r.name, data: per((rs) => headlineOf(rs, r)), borderColor: greys[i], backgroundColor: greys[i], borderDash: [2, 3], borderWidth: 1.5, tension: 0.35, pointRadius: 2, pointStyle: ["rectRot", "triangle", "rect"][i] }));
		}
		charts.vis = new Chart(vis, { type: "line", data: { labels, datasets: ds }, options: singlePoint(baseOpts(), ds, labels.length), plugins: [pointLabels] });
	}
	const vis2 = document.getElementById("ch-vis2");
	if (vis2) {
		const ds2 = [
			{ label: "Visibility", data: per((rs) => metricsOf(rs)?.visibility), borderColor: brand, backgroundColor: area(brand), fill: true, borderWidth: 3, tension: 0.35, pointRadius: 4, pointBackgroundColor: brand },
			{ label: "Cited rate", data: per((rs) => metricsOf(rs)?.citedRate), borderColor: brand2, backgroundColor: brand2, borderWidth: 2, tension: 0.35, pointRadius: 3, pointStyle: "rectRot" },
			{ label: "Citation share", data: per((rs) => metricsOf(rs)?.citationShare), borderColor: css("--amber"), backgroundColor: css("--amber"), borderDash: [6, 4], borderWidth: 2, tension: 0.35, pointRadius: 3, pointStyle: "triangle" },
		];
		charts.vis2 = new Chart(vis2, { type: "line", data: { labels, datasets: ds2 }, options: singlePoint(baseOpts(), ds2, labels.length), plugins: [pointLabels] });
	}
	const sent = document.getElementById("ch-sent");
	if (sent) {
		const onPrompt = (rs) => (S.sentPrompt ? rs.filter((r) => r.prompt === S.sentPrompt) : rs);
		const perS = (name, f) => trend.map((b) => { const sm = sentMetrics(onPrompt(runsOf([b])), name); return sm.scored ? f(sm) : null; });
		const fmtRank = (v) => (v == null ? "-" : `#${v}`);
		const dsS = [
			{ label: "Net sentiment", data: perS(DATA.client.name, (sm) => sm.net), borderColor: brand, backgroundColor: area(brand), fill: "origin", borderWidth: 3, tension: 0.35, pointRadius: 4, pointBackgroundColor: brand, yAxisID: "y", $fmt: fmtNet },
			{ label: "Average list rank", data: perS(DATA.client.name, (sm) => (sm.avgRank == null ? null : Number(sm.avgRank.toFixed(1)))), borderColor: css("--amber"), backgroundColor: css("--amber"), borderDash: [6, 4], borderWidth: 2, tension: 0.35, pointRadius: 3, pointStyle: "triangle", yAxisID: "y1", $fmt: fmtRank },
		];
		if (S.compareComps) {
			DATA.client.competitors.map((c) => ({ name: c.name, n: sentMetrics(onPrompt(cur), c.name).n })).filter((c) => c.n).sort((a, b) => b.n - a.n).slice(0, 3)
				.forEach((c, i) => dsS.push({ label: `${c.name} net`, data: perS(c.name, (sm) => sm.net), borderColor: greys[i], backgroundColor: greys[i], borderDash: [2, 3], borderWidth: 1.5, tension: 0.35, pointRadius: 2, pointStyle: ["rectRot", "triangle", "rect"][i], yAxisID: "y", $fmt: fmtNet }));
		}
		const o = baseOpts();
		o.scales.y = { ...o.scales.y, min: -100, max: 100, ticks: { ...o.scales.y.ticks, callback: (v) => fmtNet(v) } };
		const maxList = Math.max(5, ...dsS[1].data.filter((v) => v != null).map((v) => Math.ceil(v) + 1));
		o.scales.y1 = { position: "right", reverse: true, min: 1, max: maxList, border: { display: false }, grid: { display: false }, ticks: { color: css("--muted"), precision: 0, callback: (v) => `#${v}`, font: { family: "JetBrains Mono" } }, title: { display: true, text: "List rank (1 = top)", color: css("--muted") } };
		o.plugins.tooltip.callbacks.label = (c) => `${c.dataset.label}: ${c.dataset.$fmt(c.parsed.y)}`;
		charts.sent = new Chart(sent, { type: "line", data: { labels, datasets: dsS }, options: singlePoint(o, dsS, labels.length), plugins: [pointLabels] });
	}
	const cat = document.getElementById("ch-cat");
	if (cat) {
		const cites = cur.flatMap((r) => CITES_BY_RUN.get(r.id) || []);
		const counts = cites.reduce((acc, c) => { const k = categoryOf(c.domain); acc.set(k, (acc.get(k) || 0) + 1); return acc; }, new Map());
		const all = sortCategories([...counts.keys()]);
		const baseColors = all.map((c) => categoryColor(c, all));
		charts.cat = new Chart(cat, {
			type: "doughnut",
			data: { labels: all, datasets: [{ data: all.map((c) => counts.get(c)), backgroundColor: baseColors.slice(), borderColor: css("--card"), borderWidth: 2, hoverOffset: 8 }] },
			options: { maintainAspectRatio: false, cutout: "62%", layout: { padding: 12 },
				plugins: { legend: { display: false }, tooltip: { backgroundColor: css("--card"), titleColor: css("--ink"), bodyColor: css("--ink"), borderColor: css("--line"), borderWidth: 1, callbacks: { label: (c) => `${c.label}: ${c.parsed} (${Math.round((c.parsed / cites.length) * 100)}%)` } } },
				onClick: (_e, els) => { if (els[0]) selectCategory(all[els[0].index]); } },
		});
		charts.cat.$baseColors = baseColors;
		if (S.category) highlightDonut();
	}
}

// ---------- answer detail ----------
/** Answers newest scrape first (the tables' Named / Cited come from the newest one), then by source. */
function newestFirst(runs) {
	const when = new Map(DATA.batches.map((b) => [b.id, new Date(b.started_at).getTime()]));
	const t = (r) => when.get(r.batch_id) ?? new Date(r.created_at).getTime();
	return runs.slice().sort((a, b) => t(b) - t(a) || Object.keys(SOURCES).indexOf(a.provider) - Object.keys(SOURCES).indexOf(b.provider));
}
/** "Latest" on the answers from the newest scrape shown, when older ones follow. */
const latestTag = (r, list) => (list.length > 1 && list.some((x) => x.batch_id !== list[0].batch_id) && r.batch_id === list[0].batch_id ? ' <span class="tag me">Latest</span>' : "");
function answerHtml(text) {
	if (!text) return "(no text)";
	const cleaned = String(text)
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\(\[([^\]]+)\]\([^)]*\)\)/g, "($1)")
		.replace(/\[([^\]]+)\]\((https?:[^)]*)\)/g, "$1")
		.replace(/\\([.\-#*_()[\]!:$])/g, "$1")
		.replace(/^-{3,}$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return esc(cleaned).replace(/^#{1,6}\s*(.+)$/gm, "<b>$1</b>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
}
async function openPrompt(prompt, runs) {
	const matches = newestFirst(runs.filter((r) => r.prompt === prompt));
	document.getElementById("d-title").textContent = prompt;
	const body = document.getElementById("d-body");
	body.innerHTML = "Loading…";
	const dlg = document.getElementById("detail");
	if (!dlg.open) dlg.showModal();
	try {
		const parts = await Promise.all(matches.map(async (r) => {
			const d = await rpc("client_run_detail", { p_session: SESSION, p_run_id: r.id });
			const cites = (CITES_BY_RUN.get(r.id) || []).slice().sort((a, b) => a.position - b.position);
			const when = (DATA.batches.find((b) => b.id === r.batch_id) || {}).started_at;
			return `<h4>${esc(SOURCES[r.provider] || r.provider)} ${muted(`${esc(r.model_version || "")}${when ? ` · ${fmtDate(when)}` : ""}`)}${latestTag(r, matches)} ${pill(r)}</h4>
				${r.provider === AIO && !r.aio_shown ? `<p>${muted("Google showed no AI Overview for this keyword in this scrape.")}</p>` : `<pre>${answerHtml(d?.text_content)}</pre>`}
				${r.provider === AIO ? `<p>Your Google organic rank: <b>${r.organic_rank ? `#${r.organic_rank}` : "not in the top 10"}</b>${r.organic_url ? ` ${muted(esc(r.organic_url))}` : ""}</p>` : ""}
				<h4>Sources (${cites.length})</h4>
				<ol>${cites.map((c) => `<li><a href="${esc(c.url)}" target="_blank" rel="noopener noreferrer">${esc(c.title || c.domain)}</a> ${muted(`${esc(c.domain)} · ${esc(categoryOf(c.domain))}`)}${c.kind ? ` <span class="tag">${c.kind === "inline" ? "In the answer" : "Source card"}</span>` : ""}</li>`).join("") || `<li>${muted("None")}</li>`}</ol>
				${d?.web_queries?.length ? `<h4>Searches it ran</h4><ul>${d.web_queries.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}<hr>`;
		}));
		body.innerHTML = parts.join("");
	} catch (e) {
		body.innerHTML = `<div class="err">Couldn't load this answer. ${esc(e.message)}</div>`;
	}
}

// ---------- login + boot ----------
function showLogin(message) {
	DATA = null;
	SESSION = null;
	document.getElementById("favicon").href = "data:,";
	document.title = "AI Visibility";
	for (const v of ["--brand", "--brand-2", "--brand-soft", "--on-brand"]) document.documentElement.style.removeProperty(v);
	document.getElementById("app").innerHTML = `<div class="login-wrap"><div class="login card">
		<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h1>AI visibility dashboard</h1>${themeButton()}</div>
		<p style="color:var(--muted);margin:0">Sign in with the username and password you were given.</p>
		<form id="login-form">
			<input id="user" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="Username" required aria-label="Username">
			<input id="pw" type="password" autocomplete="current-password" placeholder="Password" required aria-label="Password">
			<button type="submit" id="login-btn">Sign in</button>
		</form>
		${message ? `<div class="alert bad" role="alert"><b>${esc(message)}</b></div>` : ""}</div></div>`;
	document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
	document.getElementById("user").focus();
	document.getElementById("login-form").addEventListener("submit", async (e) => {
		e.preventDefault();
		const btn = document.getElementById("login-btn");
		btn.disabled = true;
		btn.textContent = "Signing in…";
		try {
			const res = await rpc("dashboard_login", { p_username: document.getElementById("user").value, p_password: document.getElementById("pw").value });
			if (res?.session) { store.set(SESSION_KEY, res.session); store.set(USER_KEY, res.username || ""); return load(res.session); }
			if (res?.error === "locked") {
				const mins = Math.max(1, Math.ceil((new Date(res.until) - Date.now()) / 60000));
				return showLogin(`Too many wrong attempts. Try again in ${mins} minute${mins > 1 ? "s" : ""}.`);
			}
			showLogin("Username or password isn't right.");
		} catch (err) {
			showLogin(`Couldn't sign in. ${err.message}`);
		}
	});
}
async function logout() {
	try { await rpc("dashboard_logout", { p_session: SESSION }); } catch {}
	store.del(SESSION_KEY);
	store.del(USER_KEY);
	for (const k of Object.keys(charts)) { charts[k].destroy(); delete charts[k]; }
	showLogin();
}
async function load(session) {
	const app = document.getElementById("app");
	if (!session) return showLogin();
	try {
		const data = await rpc("client_dashboard", { p_session: session });
		if (!data || data.error === "session") {
			store.del(SESSION_KEY);
			return showLogin(data ? "Your session ended. Please sign in again." : null);
		}
		SESSION = session;
		DATA = data;
		indexData();
		applyTheme(DATA.client.branding);
		document.title = `${DATA.client.name} · AI Visibility`;
		const ic = DATA.client.branding?.icon_url;
		if (/^https:\/\//.test(ic || "")) document.getElementById("favicon").href = ic;
		if (!modelOptions().includes(S.model)) S.model = modelOptions()[0] || "chatgpt-scraped";
		const t = location.hash.slice(1);
		if (TABS.some(([id]) => id === t)) S.tab = t;
		renderApp();
		loadOutreach();
	} catch (e) {
		app.innerHTML = `<div class="card err">Couldn't load data. ${esc(e.message)}</div>`;
	}
}
// ---------- auto-refresh ----------
// New scrapes land in Supabase without a deploy; an open tab picks them up when it
// regains focus or every 10 minutes while visible, keeping tab, filters and sorting.
const dataSignature = (d) => `${(d.batches || []).map((b) => b.id).join(",")}|${(d.runs || []).length}|${(d.insights || []).length}|${JSON.stringify(d.sentiment || []).length}|${JSON.stringify(d.client?.weekly || {})}`;
let lastRefresh = 0;
async function refreshData() {
	if (!SESSION || !DATA || document.hidden || Date.now() - lastRefresh < 30000) return;
	lastRefresh = Date.now();
	loadOutreach(true);
	try {
		const data = await rpc("client_dashboard", { p_session: SESSION });
		if (!data || data.error === "session") { store.del(SESSION_KEY); return showLogin("Your session ended. Please sign in again."); }
		if (dataSignature(data) === dataSignature(DATA)) return;
		const before = new Set(DATA.batches.map((b) => b.id));
		const fresh = data.batches.filter((b) => !before.has(b.id));
		DATA = data;
		indexData();
		renderApp();
		if (fresh.length) toast(`New scrape loaded: ${fmtDate(fresh[fresh.length - 1].started_at)}`);
	} catch {
		// Offline or a blip: the next focus or interval tries again.
	}
}
function toast(msg) {
	const t = document.createElement("div");
	t.className = "toast";
	t.setAttribute("role", "status");
	t.textContent = msg;
	document.body.appendChild(t);
	setTimeout(() => t.remove(), 5000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshData(); });
setInterval(refreshData, 10 * 60 * 1000);

if (new URLSearchParams(location.search).has("c")) history.replaceState(null, "", location.pathname + location.hash);
load(store.get(SESSION_KEY));
