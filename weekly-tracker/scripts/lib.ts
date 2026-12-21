// Shared helpers for the weekly tracker. Zero dependencies: Node 24 runs this
// TypeScript directly (type stripping), so CI needs no install step.
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const TRACKER_ROOT = path.resolve(here, "..");

// Locally, read weekly-tracker/.env; in CI the variables come from secrets.
try {
	process.loadEnvFile(path.join(TRACKER_ROOT, ".env"));
} catch {
	// no local .env — fine in CI
}

export function env(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`Missing environment variable ${name}`);
	return value;
}

// ---------- Types ----------

export interface Competitor {
	name: string;
	domains: string[];
	aliases?: string[];
	/** false = found in the answers by scripts/competitors.ts; absent/true = the client gave it to us. */
	declared?: boolean;
	/** For found competitors: the date they were added. */
	since?: string;
}

/** Competitors the client named themselves (older rows have no flag and count as declared). */
export const isDeclared = (c: Competitor) => c.declared !== false;

export interface Client {
	id: string;
	slug: string;
	name: string;
	domain: string;
	aliases: string[];
	competitors: Competitor[];
	prompts: string[];
	location_code: number;
	language_code: string;
	include_openai: boolean;
	active: boolean;
	/** Monday Google AI Overview scrape for this client (off by default). */
	aio_active?: boolean;
}

export interface Citation {
	position: number;
	url: string;
	domain: string;
	title: string | null;
	/** Google AI Overview only: a link inside the answer text, or a source card beside it. */
	kind?: "inline" | "reference";
}

export interface SearchResult {
	position: number;
	url: string | null;
	domain: string | null;
	title: string | null;
	description: string | null;
}

export interface ScrapeResult {
	text: string;
	citations: Citation[];
	searchResults: SearchResult[];
	webQueries: string[];
	modelVersion: string;
	/** Google AI Overview only: whether Google showed an AI Overview for the keyword. */
	aioShown?: boolean;
}

// ---------- Supabase (PostgREST over fetch) ----------

function supabaseHeaders(): Record<string, string> {
	const key = env("SUPABASE_SERVICE_ROLE_KEY");
	const headers: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
	// Legacy service_role keys are JWTs and go in Authorization too; new sb_secret_ keys must not.
	if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
	return headers;
}

export async function sb<T = unknown>(
	method: "GET" | "POST" | "PATCH" | "DELETE",
	pathAndQuery: string,
	body?: unknown,
	prefer = "return=representation",
): Promise<T> {
	const url = `${env("SUPABASE_URL").replace(/\/$/, "")}/rest/v1/${pathAndQuery}`;
	const res = await fetch(url, {
		method,
		headers: { ...supabaseHeaders(), Prefer: prefer },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`Supabase ${method} ${pathAndQuery} → ${res.status}: ${text}`);
	return (text ? JSON.parse(text) : null) as T;
}

// ---------- Citations ----------

export function toCitation(url: unknown, title: unknown, position: number): Citation | null {
	if (typeof url !== "string" || !url.startsWith("http")) return null;
	try {
		const domain = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
		return { position, url, domain, title: typeof title === "string" && title.trim() ? title.trim() : null };
	} catch {
		return null;
	}
}

function dedupeCitations(raw: { url: unknown; title: unknown }[]): Citation[] {
	const seen = new Set<string>();
	const out: Citation[] = [];
	for (const { url, title } of raw) {
		if (typeof url !== "string" || seen.has(url)) continue;
		const c = toCitation(url, title, out.length);
		if (c) {
			seen.add(url);
			out.push(c);
		}
	}
	return out;
}

// ---------- DataForSEO: scraped ChatGPT (what a real user sees) ----------

export async function scrapeChatGpt(prompt: string, locationCode: number, languageCode: string): Promise<ScrapeResult> {
	if (prompt.length > 500) throw new Error("Prompt longer than 500 characters (DataForSEO limit)");
	const auth = Buffer.from(`${env("DATAFORSEO_LOGIN")}:${env("DATAFORSEO_PASSWORD")}`).toString("base64");
	const res = await fetch("https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced", {
		method: "POST",
		headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
		body: JSON.stringify([
			{ keyword: prompt, location_code: locationCode, language_code: languageCode, force_web_search: true },
		]),
		signal: AbortSignal.timeout(300_000),
	});
	const json = (await res.json()) as any;
	const task = json?.tasks?.[0];
	if (!res.ok || json?.status_code !== 20000 || task?.status_code !== 20000) {
		throw new Error(`DataForSEO error: ${task?.status_message ?? json?.status_message ?? res.status}`);
	}
	const result = task?.result?.[0];
	if (!result) throw new Error("DataForSEO returned no result");

	let text: string = typeof result.markdown === "string" ? result.markdown : "";
	if (!text.trim()) {
		text = (result.items ?? [])
			.map((i: any) => (typeof i?.markdown === "string" ? i.markdown.trim() : ""))
			.filter(Boolean)
			.join("\n\n");
	}
	const sources = [
		...(Array.isArray(result.sources) ? result.sources : []),
		...(Array.isArray(result.items) ? result.items : []).flatMap((i: any) => (Array.isArray(i?.sources) ? i.sources : [])),
	];
	const searchResults: SearchResult[] = (Array.isArray(result.search_results) ? result.search_results : []).map(
		(s: any, i: number) => ({
			position: i,
			url: s?.url ?? null,
			domain: s?.domain ? String(s.domain).replace(/^www\./, "") : null,
			title: s?.title ?? null,
			description: s?.description ?? null,
		}),
	);
	return {
		text,
		citations: dedupeCitations(sources.map((s: any) => ({ url: s?.url, title: s?.title }))),
		searchResults,
		webQueries: [], // ChatGPT's scraper doesn't expose the fan-out query strings
		modelVersion: result.model ?? "chatgpt",
	};
}

// ---------- DataForSEO: Google AI Overview (per keyword) ----------

// The AI Overview comes on a normal Google results page (Organic SERP endpoint). Asked with
// load_async_ai_overview, DataForSEO waits for Google to generate it; without that most
// keywords come back with only a cached Overview or none. The same page gives the organic
// top 10, stored as search results (the client's organic rank comes from them).
// Google now hands DataForSEO its own redirect links (google.com/goto?url=<encrypted>,
// google.com/searchviewer for business cards) in place of the real page URLs, and the redirect
// can't be decoded. So the real site is recovered from what else the response says:
//   organic results: the breadcrumb ("https://www.ashbylaw.example › conveyancing").
//   AI Overview links / source cards: only a site name ("Ashby & Co Solicitors Riverton"),
//     matched against the organic results' site names, then the client's and competitors'
//     names (`known`), then a domain written in the title ("ashbylaw.example - Conveyancing").
// What can't be matched is kept under its site name so the count stays honest.
const isGoogleLink = (u: unknown) => typeof u === "string" && /^https?:\/\/(www\.)?google\.[a-z.]+\/(goto|url|searchviewer|search)\b/i.test(u);
const normName = (v: unknown) => String(v ?? "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "");
const bareHost = (h: string) => h.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[\/:?#].*$/, "").toLowerCase();
function hostOfBreadcrumb(b: unknown): string | null {
	const m = typeof b === "string" ? b.match(/^\s*(https?:\/\/)?([^\s›/]+\.[a-z]{2,})/i) : null;
	return m ? bareHost(m[2]) : null;
}
function domainInText(...texts: unknown[]): string | null {
	for (const t of texts) {
		const m = typeof t === "string" ? t.toLowerCase().match(/\b((?:[a-z0-9-]+\.)+(?:ie|com|co\.uk|uk|org|net|io|eu|in|au|ca|us|info|biz|law|legal))\b/) : null;
		if (m) return bareHost(m[1]);
	}
	return null;
}

// Platforms Google's source cards name without a domain ("Reddit", "Facebook").
const PLATFORMS: Record<string, string> = {
	reddit: "reddit.com", facebook: "facebook.com", youtube: "youtube.com", linkedin: "linkedin.com", instagram: "instagram.com",
	quora: "quora.com", tiktok: "tiktok.com", wikipedia: "wikipedia.org", x: "x.com", twitter: "x.com", medium: "medium.com",
	yelp: "yelp.com", tripadvisor: "tripadvisor.com", trustpilot: "trustpilot.com", bark: "bark.com", boardsie: "boards.ie",
};
/** `known`: names (client, competitors and their aliases) mapped to their domain. */
export async function scrapeGoogleAio(keyword: string, locationCode: number, languageCode: string, known: Record<string, string> = {}): Promise<ScrapeResult> {
	if (keyword.length > 700) throw new Error("Keyword longer than 700 characters (Google SERP limit)");
	const auth = Buffer.from(`${env("DATAFORSEO_LOGIN")}:${env("DATAFORSEO_PASSWORD")}`).toString("base64");
	const res = await fetch("https://api.dataforseo.com/v3/serp/google/organic/live/advanced", {
		method: "POST",
		headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
		body: JSON.stringify([
			{ keyword, location_code: locationCode, language_code: languageCode, depth: 10, load_async_ai_overview: true },
		]),
		signal: AbortSignal.timeout(300_000),
	});
	const json = (await res.json()) as any;
	const task = json?.tasks?.[0];
	if (!res.ok || json?.status_code !== 20000 || task?.status_code !== 20000) {
		throw new Error(`DataForSEO error: ${task?.status_message ?? json?.status_message ?? res.status}`);
	}
	const result = task?.result?.[0];
	if (!result) throw new Error("DataForSEO returned no result");
	const items: any[] = Array.isArray(result.items) ? result.items : [];
	const aio = items.find((i) => i?.type === "ai_overview");

	// Organic top 10, each with its real site.
	const searchResults: SearchResult[] = items
		.filter((i) => i?.type === "organic")
		.map((o) => {
			const direct = typeof o?.url === "string" && !isGoogleLink(o.url) ? o.url : null;
			const host = direct ? bareHost(new URL(direct).hostname) : hostOfBreadcrumb(o?.breadcrumb) ?? (o?.domain && !/google\./.test(o.domain) ? bareHost(String(o.domain)) : null);
			return {
				position: Number(o.rank_group) || 0,
				url: direct ?? (host ? `https://${host}` : null),
				domain: host,
				title: o?.title ?? null,
				description: o?.description ?? null,
			};
		});

	// Site name -> domain, from this page's organic results, then the known names.
	const byName = new Map<string, string>();
	items.filter((i) => i?.type === "organic").forEach((o, i) => {
		const d = searchResults[i]?.domain;
		if (d) for (const n of [o?.website_name, o?.title]) if (normName(n) && !byName.has(normName(n))) byName.set(normName(n), d);
	});
	for (const [n, d] of Object.entries(known)) if (normName(n) && d && !byName.has(normName(n))) byName.set(normName(n), bareHost(d));
	const resolve = (url: unknown, source: unknown, title: unknown): { url: string; domain: string } | null => {
		if (typeof url === "string" && url.startsWith("http") && !isGoogleLink(url)) {
			try { return { url, domain: bareHost(new URL(url).hostname) }; } catch { /* fall through */ }
		}
		// Google business-profile cards name "Google" as the source; the business is in the title.
		if (/^google( maps)?$/i.test(String(source ?? "").trim())) source = null;
		const ns = normName(source), nt = normName(title);
		let d = (ns && byName.get(ns)) || (nt && byName.get(nt)) || (ns && PLATFORMS[ns]) || null;
		// A known name inside the source or title ("Ashby & Company Solicitors - Riverton").
		if (!d) for (const [n, dom] of byName) if (n.length >= 5 && ((ns && ns.includes(n)) || (nt && nt.includes(n)))) { d = dom; break; }
		d ??= domainInText(source, title);
		if (d) return { url: `https://${d}`, domain: d };
		const label = String(source || title || "").trim();
		return label ? { url: typeof url === "string" ? url : "", domain: label.toLowerCase() } : null;
	};

	let text = "";
	const raw: { url: unknown; source: unknown; title: unknown; kind: "inline" | "reference" }[] = [];
	if (aio) {
		const parts: any[] = Array.isArray(aio.items) ? aio.items : [];
		text = typeof aio.markdown === "string" && aio.markdown.trim()
			? aio.markdown
			: parts.map((p) => (typeof p?.markdown === "string" ? p.markdown : typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n\n");
		// Links inside the answer first (in reading order), then the source cards.
		for (const p of parts) for (const l of Array.isArray(p?.links) ? p.links : []) raw.push({ url: l?.url, source: l?.source, title: l?.title, kind: "inline" });
		const refs = [...(Array.isArray(aio.references) ? aio.references : []), ...parts.flatMap((p) => (Array.isArray(p?.references) ? p.references : []))];
		for (const r of refs) raw.push({ url: r?.url, source: r?.source, title: r?.title, kind: "reference" });
	}
	const seen = new Set<string>();
	const citations: Citation[] = [];
	for (const r of raw) {
		const hit = resolve(r.url, r.source, r.title);
		if (!hit) continue;
		const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : typeof r.source === "string" ? r.source : null;
		const key = `${hit.domain}|${title}`;
		if (seen.has(key)) continue;
		seen.add(key);
		citations.push({ position: citations.length, url: hit.url, domain: hit.domain, title, kind: r.kind });
	}
	return { text, citations, searchResults, webQueries: [], modelVersion: "google-aio", aioShown: !!aio };
}

/** The client's best organic position (1-10) among a SERP's results, with its URL. */
export function organicRankOf(results: SearchResult[], domain: string): { rank: number | null; url: string | null } {
	const d = domain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase();
	const hit = results
		.filter((r) => r.domain && (r.domain === d || r.domain.endsWith(`.${d}`)))
		.sort((a, b) => a.position - b.position)[0];
	return { rank: hit ? hit.position : null, url: hit?.url ?? null };
}

// ---------- OpenAI API directly (the raw model, with web search) ----------

// Model for the OpenAI API comparison; override with OPENAI_COMPARE_MODEL when OpenAI retires it.
export async function askOpenAi(prompt: string, model = process.env.OPENAI_COMPARE_MODEL || "gpt-5.4-mini"): Promise<ScrapeResult> {
	const res = await fetch("https://api.openai.com/v1/responses", {
		method: "POST",
		headers: { Authorization: `Bearer ${env("OPENAI_API_KEY")}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			model,
			input: prompt,
			tools: [{ type: "web_search", search_context_size: "low" }],
			tool_choice: "auto",
			max_tool_calls: 2,
			max_output_tokens: 8000,
		}),
		signal: AbortSignal.timeout(300_000),
	});
	const json = (await res.json()) as any;
	if (!res.ok) throw new Error(`OpenAI error: ${json?.error?.message ?? res.status}`);

	const output: any[] = Array.isArray(json.output) ? json.output : [];
	const texts: string[] = [];
	const annotations: { url: unknown; title: unknown }[] = [];
	const webQueries: string[] = [];
	for (const item of output) {
		if (item?.type === "message") {
			for (const part of item.content ?? []) {
				if (part?.type === "output_text") {
					texts.push(part.text ?? "");
					for (const a of part.annotations ?? []) {
						if (a?.type === "url_citation") annotations.push({ url: a.url, title: a.title });
					}
				}
			}
		} else if (item?.type === "web_search_call" && item.action?.type === "search") {
			for (const q of [item.action.query, ...(item.action.queries ?? [])]) {
				if (typeof q === "string" && q.trim() && !webQueries.includes(q)) webQueries.push(q);
			}
		}
	}
	return {
		text: texts.join("\n"),
		citations: dedupeCitations(annotations),
		searchResults: [],
		webQueries,
		modelVersion: json.model ?? model,
	};
}

// ---------- Mention / citation detection ----------

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Answer prose with markdown link targets and bare URLs removed. Case is kept: a shortened name only counts when capitalised. */
export function proseOf(text: string): string {
	return text
		.replace(/\]\([^)]*\)/g, "]")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[‘’ʼ`]/g, "'")
		.replace(/&amp;/g, "&");
}

// Trailing words that describe the kind of business rather than name it: answers often drop
// them ("Hartley Lane" for "Hartley Lane Solicitors").
const DESCRIPTOR = /[\s,]+(?:solicitors?|law\s+firm|legal|insurance(?:\s+agency)?|academy|inc|ltd|llc|llp|plc|limited|corp|corporation|company|group|(?:&|and)\s+(?:co|company|associates|partners|sons))\.?$/i;

interface Form {
	text: string;
	/** A form with the descriptor dropped: only counts when written as a name (capitalised). */
	short: boolean;
}

/**
 * A name plus the shorter forms an answer may use for it. A shortened form must still be at
 * least two words, so "Keane Law" never becomes a bare surname.
 */
export function nameForms(name: string): string[] {
	return forms(name).map((f) => f.text);
}

function forms(name: string): Form[] {
	const out: Form[] = [{ text: name.trim(), short: false }];
	let cur = name.trim();
	for (let m = cur.match(DESCRIPTOR); m; m = cur.match(DESCRIPTOR)) {
		cur = cur.slice(0, m.index).trim();
		if (cur.split(/[\s,]+/).filter((w) => /[A-Za-z0-9]/.test(w)).length < 2) break;
		out.push({ text: cur, short: true });
	}
	return out;
}

/**
 * Regex for one name, tolerant of how answers space and punctuate it: "Harbor Point",
 * "HarborPoint" and "Harbor-Point" match each other, and "&" matches "and". A camel-case join
 * ("upLevel") allows only a hyphen, not a space, so "level up level two" isn't upLevel.
 * A multi-word name run together and followed by ".com" is a domain (a citation, not a name).
 */
function formRegex(name: string): RegExp {
	const words = name.replace(/[‘’ʼ`]/g, "'").split(/[\s.\-_/,]+/).filter(Boolean);
	const body = words
		.map((w) => (w === "&" || /^and$/i.test(w) ? "(?:&|and)" : w.split(/(?<=[a-z])(?=[A-Z])/).map(escapeRegex).join("-?")))
		.join("[\\s.\\-_/,]*");
	const notDomain = words.length > 1 ? "(?!\\.[a-z]{2,})" : "";
	return new RegExp(`(?<![a-z0-9])${body}(?![a-z0-9])${notDomain}`, "gi");
}

/** Optimal-string-alignment distance, capped: true when a and b differ by at most one edit. */
function withinOneEdit(a: string, b: string): boolean {
	if (Math.abs(a.length - b.length) > 1) return false;
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	if (i === a.length && i === b.length) return true;
	const tail = (x: number, y: number) => a.slice(x) === b.slice(y);
	return tail(i + 1, i + 1) || tail(i + 1, i) || tail(i, i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && tail(i + 2, i + 2));
}

// One-letter slips are only safe on long one-word names, compared word for word: across
// several words they hit unrelated firms ("JB Solicitors" vs "Jo Solicitors").
const FUZZY_MIN = 10;

type Span = [number, number];

/** Where the answer names one entity: exact-but-tolerant forms, then one-letter slips. */
function spansOf(text: string, names: string[]): Span[] {
	const out: Span[] = [];
	const seen = new Set<string>();
	for (const n of names) {
		for (const f of forms(n ?? "")) {
			if (!f.text || seen.has(f.text.toLowerCase())) continue;
			seen.add(f.text.toLowerCase());
			for (const m of text.matchAll(formRegex(f.text))) {
				if (f.short && !/^[A-Z0-9]/.test(m[0])) continue;
				out.push([m.index, m.index + m[0].length]);
			}
			const target = f.text.toLowerCase();
			if (target.length < FUZZY_MIN || !/^[a-z0-9]+$/.test(target)) continue;
			for (const m of text.matchAll(/[A-Za-z0-9]+/g)) {
				const w = m[0].toLowerCase();
				if (w !== target && withinOneEdit(w, target)) out.push([m.index, m.index + w.length]);
			}
		}
	}
	return out;
}

/**
 * Whether the answer names the brand under any of `names`: case-insensitive and word-bounded
 * ("HUB International" won't match "hubinternational.com"), tolerant of spacing and
 * punctuation, of a dropped business descriptor, and of a one-letter slip in a long one-word
 * name. `others` are the other tracked brands: a mention that is part of one of their names
 * ("Byrne & Co" in "Clara Byrne & Co") is theirs, not this brand's.
 */
export function namedIn(prose: string, names: string[], others: string[][] = []): boolean {
	const mine = spansOf(prose, names);
	return mine.length > 0 && ownsOne(mine, others.flatMap((o) => spansOf(prose, o)));
}

// A match is another brand's when it starts partway into that brand's name, or shares its start inside a longer one.
const ownsOne = (mine: Span[], theirs: Span[]) =>
	mine.some(([s, e]) => !theirs.some(([ts, te]) => ts < e && te > s && (ts < s || (ts === s && te > e))));

/** Every tracked brand's names, so each match can be checked against the others. */
export function brandNames(client: Pick<Client, "name" | "aliases" | "competitors">): Map<string, string[]> {
	return new Map([
		[client.name, [client.name, ...(client.aliases ?? [])]],
		...(client.competitors ?? []).map((c) => [c.name, [c.name, ...(c.aliases ?? [])]] as [string, string[]]),
	]);
}

/** Which tracked brands (by name) the answer names. */
export function namedBrands(prose: string, all: Map<string, string[]>): Set<string> {
	const spans = new Map([...all].map(([name, names]) => [name, spansOf(prose, names)]));
	const out = new Set<string>();
	for (const [name, mine] of spans) {
		if (mine.length && ownsOne(mine, [...spans].filter(([n]) => n !== name).flatMap(([, s]) => s))) out.add(name);
	}
	return out;
}

export function citedIn(citations: Citation[], domains: string[]): boolean {
	const wanted = domains.map((d) => d.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").toLowerCase());
	return citations.some((c) => wanted.some((d) => d && (c.domain === d || c.domain.endsWith(`.${d}`))));
}
