// Outreach list: every site a client's answers cite or ChatGPT's searches surface (fan-out),
// one row per registrable domain in outreach_sites (migration 20261205000000_outreach.sql).
//
//   --refresh: counts, top URLs, first/last seen and auto priority, from stored answers. No AI.
//              Run by hand about once a month (not in the weekly workflow). Never touches
//              status, notes or the team's overrides.
//              Reviews another client already has for the same domain are copied over, so
//              each domain is reviewed once across all clients.
//   review:    Claude Code (never an API model) decides what kind of site each new domain is,
//              following scripts/outreach-instructions.md. Only "Content publisher" sites are
//              outreach targets; the team can override relevance and priority on /admin.
//
//   node weekly-tracker/scripts/outreach.ts --refresh [--client <slug>]    # every client without --client
//   node weekly-tracker/scripts/outreach.ts --client <slug> --status       # how many sites wait for a review
//   node weekly-tracker/scripts/outreach.ts --client <slug> --export       # write the to-do file
//   node weekly-tracker/scripts/outreach.ts --client <slug> --save <file>  # store Claude's answers
//   node weekly-tracker/scripts/outreach.ts --pending [--client <slug>]    # slugs with sites to review (CI)
//
// Done file: { "<domain>": { "kind": "Content publisher", "reason": "one short line" }, ... }
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { baseDomain } from "./categorise.ts";
import { sb } from "./lib.ts";

// Kinds Claude may assign. "Your site" and "Competitor" are set by the refresh itself.
export const KINDS = [
	"Content publisher",
	"Big publisher",
	"Government / public body",
	"Platform / community",
	"Directory / review platform",
	"Business or service site",
	"Other",
] as const;
const KIND_SET = new Set<string>(KINDS);

// Priority from counts (outreach targets only show it): P1 cited in 3+ answers,
// P2 cited in 1-2, P3 only surfaced by the searches.
export const autoPriority = (cited: number, surfaced: number) => (cited >= 3 ? 1 : cited >= 1 ? 2 : surfaced > 0 ? 3 : null);

type ClientRow = {
	id: string;
	slug: string;
	domain: string;
	competitors: { name: string; domains?: string[] }[];
	profile: Record<string, unknown> | null;
};
type Site = { domain: string; kind: string | null };
type UrlStat = { url: string; title: string | null; cited: number; surfaced: number };
type Agg = { cited: Set<string>; surfaced: Set<string>; urls: Map<string, UrlStat>; first: string; last: string };

const SELECT = "id,slug,domain,competitors,profile";
const MAX_URLS = 10;

function normUrl(u: string): string {
	try {
		const x = new URL(u);
		x.hash = "";
		for (const k of [...x.searchParams.keys()]) if (/^utm_|^(gclid|fbclid|srsltid)$/i.test(k)) x.searchParams.delete(k);
		return x.toString().replace(/\/$/, "");
	} catch {
		return u;
	}
}

async function aggregate(clientId: string): Promise<Map<string, Agg>> {
	const runs = await sb<{ id: string; created_at: string }[]>("GET", `runs?select=id,created_at&client_id=eq.${clientId}`);
	const when = new Map(runs.map((r) => [r.id, r.created_at]));
	const sites = new Map<string, Agg>();
	for (let i = 0; i < runs.length; i += 80) {
		const ids = runs.slice(i, i + 80).map((r) => r.id).join(",");
		for (const [table, key] of [["citations", "cited"], ["search_results", "surfaced"]] as const) {
			const rows = await sb<{ run_id: string; url: string | null; domain: string | null; title: string | null }[]>(
				"GET", `${table}?select=run_id,url,domain,title&run_id=in.(${ids})`);
			for (const r of rows) {
				const d = baseDomain(r.domain ?? "");
				if (!d || !r.url) continue;
				const at = when.get(r.run_id) ?? "";
				const a = sites.get(d) ?? sites.set(d, { cited: new Set(), surfaced: new Set(), urls: new Map(), first: at, last: at }).get(d)!;
				a[key].add(r.run_id);
				if (at && at < a.first) a.first = at;
				if (at > a.last) a.last = at;
				const u = normUrl(r.url);
				const s = a.urls.get(u) ?? a.urls.set(u, { url: u, title: null, cited: 0, surfaced: 0 }).get(u)!;
				s[key]++;
				if (!s.title && r.title?.trim()) s.title = r.title.trim().slice(0, 200);
			}
		}
	}
	return sites;
}

const ownDomains = (c: ClientRow) => new Set([baseDomain(c.domain)]);
const competitorDomains = (c: ClientRow) => new Set(c.competitors.flatMap((x) => (x.domains ?? []).map(baseDomain)));

async function refresh(c: ClientRow) {
	const sites = await aggregate(c.id);
	const own = ownDomains(c), comp = competitorDomains(c);
	const rows = [...sites].map(([domain, a]) => ({
		client_id: c.id,
		domain,
		cited_answers: a.cited.size,
		fanout_answers: a.surfaced.size,
		auto_priority: autoPriority(a.cited.size, a.surfaced.size),
		urls: [...a.urls.values()].sort((x, y) => y.cited - x.cited || y.surfaced - x.surfaced).slice(0, MAX_URLS),
		first_seen: a.first || null,
		last_seen: a.last || null,
	}));
	for (let i = 0; i < rows.length; i += 200) {
		await sb("POST", "outreach_sites?on_conflict=client_id,domain", rows.slice(i, i + 200), "return=minimal,resolution=merge-duplicates");
	}
	// The client's own site and tracked competitors need no review.
	const fixed = rows.filter((r) => own.has(r.domain) || comp.has(r.domain))
		.map((r) => ({ client_id: c.id, domain: r.domain, kind: own.has(r.domain) ? "Your site" : "Competitor", reason: null }));
	if (fixed.length) await sb("POST", "outreach_sites?on_conflict=client_id,domain", fixed, "return=minimal,resolution=merge-duplicates");
	const targets = rows.filter((r) => !own.has(r.domain) && !comp.has(r.domain));
	const reused = await reuseReviews(c);
	const left = (await unreviewed(c)).length;
	console.log(`${c.slug}: ${rows.length} sites (${targets.filter((r) => r.cited_answers).length} cited, ${targets.filter((r) => !r.cited_answers).length} fan-out only, ${fixed.length} own/competitor). ${reused} reviews reused from other clients; ${left} left for Claude Code.`);
}

// What kind of site a domain is doesn't depend on the client, so a review done for one client
// is reused for the others: only domains no client has reviewed go to Claude Code. "Your site"
// and "Competitor" are per client and never copied; neither are the team's overrides.
async function reuseReviews(c: ClientRow): Promise<number> {
	const todo = (await unreviewed(c)).map((s) => s.domain);
	let reused = 0;
	for (let i = 0; i < todo.length; i += 100) {
		const list = todo.slice(i, i + 100).map((d) => `"${d.replace(/"/g, "")}"`).join(",");
		const known = await sb<{ domain: string; kind: string; reason: string | null; updated_at: string }[]>("GET",
			`outreach_sites?select=domain,kind,reason,updated_at&client_id=neq.${c.id}&domain=in.(${encodeURIComponent(list)})&kind=not.is.null&kind=not.in.("Your site","Competitor")&order=updated_at.desc`);
		const best = new Map<string, { kind: string; reason: string | null }>();
		for (const k of known) if (!best.has(k.domain)) best.set(k.domain, k);
		const rows = [...best].map(([domain, k]) => ({ client_id: c.id, domain, kind: k.kind, reason: k.reason }));
		if (rows.length) await sb("POST", "outreach_sites?on_conflict=client_id,domain", rows, "return=minimal,resolution=merge-duplicates");
		reused += rows.length;
	}
	return reused;
}

async function unreviewed(c: ClientRow): Promise<Site[]> {
	return sb<Site[]>("GET", `outreach_sites?select=domain,kind&client_id=eq.${c.id}&kind=is.null`);
}

async function exportTodo(c: ClientRow) {
	const todo = await sb<{ domain: string; cited_answers: number; fanout_answers: number; urls: UrlStat[] }[]>(
		"GET", `outreach_sites?select=domain,cited_answers,fanout_answers,urls&client_id=eq.${c.id}&kind=is.null&order=cited_answers.desc`);
	const cats = (c.profile?.domain_categories ?? {}) as Record<string, string>;
	const types = (c.profile?.domain_site_types ?? {}) as Record<string, string>;
	const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "exports", c.slug);
	mkdirSync(dir, { recursive: true });
	const out = path.join(dir, "outreach-todo.json");
	writeFileSync(out, JSON.stringify({
		kinds: KINDS,
		client: { domain: c.domain, business_type: c.profile?.business_type ?? null, notes: c.profile?.notes ?? null },
		sites: todo.map((s) => ({
			domain: s.domain,
			category: cats[s.domain] ?? null,
			site_type: types[s.domain] ?? null,
			cited_answers: s.cited_answers,
			surfaced_answers: s.fanout_answers,
			pages: s.urls.slice(0, 3).map((u) => ({ url: u.url, title: u.title })),
		})),
	}, null, 2));
	console.log(`${c.slug}: ${todo.length} sites to review. Wrote ${out}`);
}

async function save(c: ClientRow, file: string) {
	const input = JSON.parse(readFileSync(file, "utf8")) as Record<string, { kind: string; reason?: string }>;
	const problems: string[] = [];
	const rows: { client_id: string; domain: string; kind: string; reason: string | null }[] = [];
	for (const [raw, v] of Object.entries(input)) {
		const domain = baseDomain(raw);
		if (!KIND_SET.has(v?.kind)) problems.push(`${domain}: kind "${v?.kind}" is not one of: ${KINDS.join(", ")}`);
		else rows.push({ client_id: c.id, domain, kind: v.kind, reason: (v.reason ?? "").trim().slice(0, 300) || null });
	}
	if (problems.length) throw new Error(`Nothing saved. Fix these first:\n  ${problems.join("\n  ")}`);
	// Only sites already in the list (from --refresh); never create rows here.
	const known = new Set((await sb<Site[]>("GET", `outreach_sites?select=domain&client_id=eq.${c.id}`)).map((s) => s.domain));
	const keep = rows.filter((r) => known.has(r.domain));
	for (let i = 0; i < keep.length; i += 200) {
		await sb("POST", "outreach_sites?on_conflict=client_id,domain", keep.slice(i, i + 200), "return=minimal,resolution=merge-duplicates");
	}
	const counts = keep.reduce((m, r) => m.set(r.kind, (m.get(r.kind) ?? 0) + 1), new Map<string, number>());
	console.log(`Saved ${keep.length} reviews${rows.length > keep.length ? ` (${rows.length - keep.length} unknown domains skipped)` : ""}: ${[...counts].map(([k, n]) => `${k} ${n}`).join(", ")}`);
}

async function loadClients(slug?: string): Promise<ClientRow[]> {
	// Without --client: every client (outreach is a monthly manual job, independent of the weekly switch).
	const q = slug ? `&slug=eq.${encodeURIComponent(slug)}` : "";
	const rows = await sb<ClientRow[]>("GET", `clients?select=${SELECT}${q}`);
	if (slug && !rows.length) throw new Error(`No client ${slug}`);
	return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const { values } = parseArgs({
		options: {
			client: { type: "string" },
			refresh: { type: "boolean", default: false },
			status: { type: "boolean", default: false },
			export: { type: "boolean", default: false },
			save: { type: "string" },
			pending: { type: "boolean", default: false },
		},
	});
	if (values.refresh) {
		for (const c of await loadClients(values.client)) await refresh(c);
	} else if (values.pending) {
		for (const c of await loadClients(values.client)) if ((await unreviewed(c)).length) console.log(c.slug);
	} else if (values.client && (values.status || values.export || values.save)) {
		const [c] = await loadClients(values.client);
		if (values.save) await save(c, values.save);
		else if (values.export) await exportTodo(c);
		else console.log(`${c.slug}: ${(await unreviewed(c)).length} sites wait for a review.`);
	} else {
		console.error("Usage: outreach.ts --refresh [--client <slug>] | --pending [--client <slug>] | --client <slug> (--status | --export | --save <file.json>)");
		process.exit(1);
	}
}
