// Competitors found in the answers, beyond the list the client gave us. Claude Code (never an
// API model) reviews two kinds of candidates and keeps the real competitors:
//   1. brands in the answers' ranked lists (run_sentiment.list_entries), and
//   2. cited domains whose client category is a competitor category
//      (profile.competitor_categories, e.g. "Law firms & solicitors").
// Found competitors are stored in clients.competitors with declared=false, next to the
// client-declared ones (declared absent/true), so the scraper, sentiment and dashboard all
// see one full list. After a save every stored answer is re-checked (named / cited), which
// is plain text matching: no API calls.
//
//   node weekly-tracker/scripts/competitors.ts --client <slug> --status            # candidates waiting
//   node weekly-tracker/scripts/competitors.ts --client <slug> --export            # write the to-do file
//   node weekly-tracker/scripts/competitors.ts --client <slug> --save <file.json>  # store Claude's answers
//   node weekly-tracker/scripts/competitors.ts --client <slug> --recompute         # re-check named/cited only
//   node weekly-tracker/scripts/competitors.ts --pending [--client <slug>]         # slugs with work (CI)
//
// Brief: scripts/competitors-instructions.md. The done file is shaped:
//   { "competitors": [{ "name", "domains": [], "aliases": [] }],
//     "declared_aliases": { "<declared name>": ["other spelling", ...] },
//     "declared_domains": { "<declared name>": ["other-site.ie", ...] },
//     "rejected": ["<list entry or domain that is not a competitor>", ...] }
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { baseDomain } from "./categorise.ts";
import { brandNames, type Citation, type Competitor, citedIn, isDeclared, namedBrands, namedIn, proseOf, sb } from "./lib.ts";

type ClientRow = {
	id: string;
	slug: string;
	name: string;
	domain: string;
	aliases: string[];
	competitors: Competitor[];
	profile: Record<string, unknown> | null;
};
type Review = { rejected?: string[] };

const SELECT = "id,slug,name,domain,aliases,competitors,profile";
const norm = (s: string) => s.trim().toLowerCase().replace(/[‘’ʼ`]/g, "'").replace(/\s+/g, " ");
const namesOf = (c: { name: string; aliases?: string[] }) => [c.name, ...(c.aliases ?? [])];
const competitorCategories = (c: ClientRow): string[] =>
	Array.isArray(c.profile?.competitor_categories) ? (c.profile!.competitor_categories as string[]) : [];
const reviewOf = (c: ClientRow): Review => (c.profile?.competitor_review ?? {}) as Review;

async function runIds(clientId: string): Promise<string[]> {
	return (await sb<{ id: string }[]>("GET", `runs?select=id&client_id=eq.${clientId}`)).map((r) => r.id);
}

async function inChunks<T>(ids: string[], fn: (ids: string) => Promise<T[]>): Promise<T[]> {
	const out: T[] = [];
	for (let i = 0; i < ids.length; i += 60) out.push(...(await fn(ids.slice(i, i + 60).join(","))));
	return out;
}

/** Brand-like things the answers mention that aren't the client or a known competitor yet. */
export async function candidates(client: ClientRow) {
	const ids = await runIds(client.id);
	const known = [namesOf(client), ...client.competitors.map(namesOf)];
	const knownDomains = new Set([baseDomain(client.domain), ...client.competitors.flatMap((c) => c.domains.map(baseDomain))]);
	const rejected = new Set((reviewOf(client).rejected ?? []).map(norm));
	const isKnown = (entry: string) => known.some((names) => namedIn(proseOf(entry), names));

	// 1. Ranked-list entries, counted once per answer.
	const sent = await inChunks(ids, (q) => sb<{ run_id: string; list_entries: string[] }[]>("GET", `run_sentiment?select=run_id,list_entries&run_id=in.(${q})`));
	const entries = new Map<string, { entry: string; answers: number }>();
	for (const s of sent) {
		for (const e of new Set((s.list_entries ?? []).map((x) => x.trim()).filter(Boolean))) {
			const k = norm(e);
			if (rejected.has(k) || isKnown(e)) continue;
			const cur = entries.get(k) ?? entries.set(k, { entry: e, answers: 0 }).get(k)!;
			cur.answers++;
		}
	}

	// 2. Domains in the client's competitor categories (cited, or surfaced in fan-out searches).
	const cats = new Set(competitorCategories(client));
	const domCats = (client.profile?.domain_categories ?? {}) as Record<string, string>;
	const domains = new Map<string, { domain: string; category: string; cited_in: number; fanout_in: number; titles: Map<string, number> }>();
	if (cats.size) {
		for (const [table, field] of [["citations", "cited_in"], ["search_results", "fanout_in"]] as const) {
			const rows = await inChunks(ids, (q) => sb<{ run_id: string; domain: string | null; title: string | null }[]>("GET", `${table}?select=run_id,domain,title&run_id=in.(${q})`));
			const seen = new Set<string>();
			for (const r of rows) {
				const d = baseDomain(r.domain ?? "");
				if (!d || knownDomains.has(d) || rejected.has(d) || !cats.has(domCats[d] ?? "")) continue;
				const cur = domains.get(d) ?? domains.set(d, { domain: d, category: domCats[d], cited_in: 0, fanout_in: 0, titles: new Map() }).get(d)!;
				if (!seen.has(`${r.run_id}|${d}`)) { seen.add(`${r.run_id}|${d}`); cur[field]++; }
				const t = (r.title ?? "").trim();
				if (t) cur.titles.set(t, (cur.titles.get(t) ?? 0) + 1);
			}
		}
	}
	return {
		answers: ids.length,
		entries: [...entries.values()].sort((a, b) => b.answers - a.answers),
		// Only domains an answer cites: surfacing in a background search alone isn't competing.
		domains: [...domains.values()]
			.filter((d) => d.cited_in > 0)
			.sort((a, b) => b.cited_in - a.cited_in || b.fanout_in - a.fanout_in)
			.map(({ titles, ...d }) => ({ ...d, titles: [...titles].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t.slice(0, 160)) })),
	};
}

/** Re-check named / cited for every stored answer against the full competitor list. */
export async function recompute(client: ClientRow): Promise<number> {
	const ids = await runIds(client.id);
	const runs = await inChunks(ids, (q) => sb<{ id: string; text_content: string | null; competitors_mentioned: string[]; competitors_cited: string[] }[]>(
		"GET", `runs?select=id,text_content,competitors_mentioned,competitors_cited&id=in.(${q})`));
	const cites = await inChunks(ids, (q) => sb<(Citation & { run_id: string })[]>("GET", `citations?select=run_id,domain,url,position,title&run_id=in.(${q})`));
	const byRun = new Map<string, Citation[]>();
	for (const c of cites) (byRun.get(c.run_id) ?? byRun.set(c.run_id, []).get(c.run_id)!).push(c);
	const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
	let changed = 0;
	for (const r of runs) {
		const prose = proseOf(r.text_content ?? "");
		const named = namedBrands(prose, brandNames(client));
		const mentioned = client.competitors.filter((c) => named.has(c.name)).map((c) => c.name);
		const cited = client.competitors.filter((c) => citedIn(byRun.get(r.id) ?? [], c.domains)).map((c) => c.name);
		if (same(mentioned, r.competitors_mentioned ?? []) && same(cited, r.competitors_cited ?? [])) continue;
		await sb("PATCH", `runs?id=eq.${r.id}`, { competitors_mentioned: mentioned, competitors_cited: cited }, "return=minimal");
		changed++;
	}
	return changed;
}

async function loadClient(slug: string): Promise<ClientRow> {
	const [c] = await sb<ClientRow[]>("GET", `clients?select=${SELECT}&slug=eq.${encodeURIComponent(slug)}`);
	if (!c) throw new Error(`No client ${slug}`);
	return c;
}

async function save(client: ClientRow, file: string) {
	const input = JSON.parse(readFileSync(file, "utf8")) as {
		competitors?: { name: string; domains?: string[]; aliases?: string[] }[];
		declared_aliases?: Record<string, string[]>;
		declared_domains?: Record<string, string[]>;
		rejected?: string[];
	};
	const { entries, domains } = await candidates(client);
	const problems: string[] = [];
	const today = new Date().toISOString().slice(0, 10);
	const clean = (xs: string[] | undefined) => [...new Set((xs ?? []).map((x) => x.trim()).filter(Boolean))];

	// Declared competitors keep their place; they may only gain spellings.
	const list: Competitor[] = client.competitors.map((c) => ({ ...c }));
	const byName = new Map(list.map((c) => [norm(c.name), c]));
	for (const [name, aliases] of Object.entries(input.declared_aliases ?? {})) {
		const c = byName.get(norm(name));
		if (!c || !isDeclared(c)) { problems.push(`declared_aliases: "${name}" is not a client-declared competitor`); continue; }
		c.aliases = clean([...(c.aliases ?? []), ...aliases]).filter((a) => norm(a) !== norm(c.name));
	}
	for (const [name, ds] of Object.entries(input.declared_domains ?? {})) {
		const c = byName.get(norm(name));
		if (!c || !isDeclared(c)) { problems.push(`declared_domains: "${name}" is not a client-declared competitor`); continue; }
		c.domains = clean([...c.domains, ...clean(ds).map(baseDomain)]);
	}
	for (const f of input.competitors ?? []) {
		if (!f.name?.trim()) { problems.push("a competitor has no name"); continue; }
		const ds = clean(f.domains).map(baseDomain).filter(Boolean);
		const al = clean(f.aliases).filter((a) => norm(a) !== norm(f.name));
		// Short aliases match ordinary words ("Progressive", "Smith"): refuse them.
		for (const a of [f.name, ...al]) if (a.replace(/[^a-z0-9]/gi, "").length < 4) problems.push(`"${a}" is too short to match safely`);
		const cur = byName.get(norm(f.name));
		if (cur && isDeclared(cur)) { problems.push(`"${f.name}" is client-declared: put its spellings in declared_aliases`); continue; }
		if (cur) {
			cur.domains = clean([...cur.domains, ...ds]);
			cur.aliases = clean([...(cur.aliases ?? []), ...al]);
		} else {
			const c: Competitor = { name: f.name.trim(), domains: ds, aliases: al, declared: false, since: today };
			list.push(c);
			byName.set(norm(c.name), c);
		}
	}
	// A domain may belong to one competitor only.
	const owner = new Map<string, string>();
	for (const c of list) for (const d of c.domains.map(baseDomain)) {
		if (owner.has(d) && owner.get(d) !== c.name) problems.push(`${d} is listed for both "${owner.get(d)}" and "${c.name}"`);
		owner.set(d, c.name);
	}

	// Every candidate must be placed: matched by a competitor's name/alias/domain, or rejected.
	const rejected = new Set(clean(input.rejected).map(norm));
	const missing = [
		...entries.filter((e) => !rejected.has(norm(e.entry)) && !list.some((c) => namedIn(proseOf(e.entry), namesOf(c)))).map((e) => `entry "${e.entry}"`),
		...domains.filter((d) => !rejected.has(d.domain) && !owner.has(d.domain)).map((d) => `domain ${d.domain}`),
	];
	if (missing.length) problems.push(`not placed (add to a competitor or to rejected):\n    ${missing.join("\n    ")}`);
	if (problems.length) throw new Error(`Nothing saved. Fix these first:\n  ${problems.join("\n  ")}`);

	const [cur] = await sb<{ profile: Record<string, unknown> | null }[]>("GET", `clients?select=profile&id=eq.${client.id}`);
	const profile = { ...(cur?.profile ?? {}) };
	const review = (profile.competitor_review ?? {}) as Review;
	profile.competitor_review = { ...review, rejected: [...new Set([...(review.rejected ?? []), ...rejected])].sort(), reviewed_at: today };
	await sb("PATCH", `clients?id=eq.${client.id}`, { competitors: list, profile }, "return=minimal");

	const found = list.filter((c) => !isDeclared(c));
	const added = found.filter((c) => c.since === today && !client.competitors.some((x) => norm(x.name) === norm(c.name)));
	console.log(`Saved: ${list.length - found.length} client-declared + ${found.length} found competitors (${added.length} new: ${added.map((c) => c.name).join(", ") || "none"}); ${rejected.size} candidates rejected.`);
	const changed = await recompute({ ...client, competitors: list });
	console.log(`Re-checked every stored answer: ${changed} updated.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const { values } = parseArgs({
		options: {
			client: { type: "string" },
			status: { type: "boolean", default: false },
			export: { type: "boolean", default: false },
			save: { type: "string" },
			recompute: { type: "boolean", default: false },
			pending: { type: "boolean", default: false },
		},
	});
	if (values.pending) {
		const q = values.client ? `&slug=eq.${encodeURIComponent(values.client)}` : "&active=eq.true";
		for (const c of await sb<ClientRow[]>("GET", `clients?select=${SELECT}${q}`)) {
			const { entries, domains } = await candidates(c);
			if (entries.length + domains.length) console.log(c.slug);
		}
		process.exit(0);
	}
	if (!values.client || (!values.status && !values.export && !values.save && !values.recompute)) {
		console.error("Usage: competitors.ts --client <slug> (--status | --export | --save <file.json> | --recompute)");
		process.exit(1);
	}
	const client = await loadClient(values.client);
	if (values.save) await save(client, values.save);
	else if (values.recompute) console.log(`${await recompute(client)} answers updated.`);
	else {
		const c = await candidates(client);
		const declared = client.competitors.filter(isDeclared).length;
		console.log(`${client.slug}: ${declared} client-declared + ${client.competitors.length - declared} found competitors; ${c.entries.length} list entries and ${c.domains.length} domains waiting for review (competitor categories: ${competitorCategories(client).join(", ") || "none set"}).`);
		if (values.export) {
			const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "exports", client.slug);
			mkdirSync(dir, { recursive: true });
			const out = path.join(dir, "competitors-todo.json");
			writeFileSync(out, JSON.stringify({
				client: { name: client.name, domain: client.domain, business_type: client.profile?.business_type ?? null, offerings: client.profile?.offerings ?? [] },
				answers: c.answers,
				competitors: client.competitors.map((x) => ({ name: x.name, declared: isDeclared(x), domains: x.domains, aliases: x.aliases ?? [] })),
				list_entries: c.entries,
				domains: c.domains,
			}, null, 2));
			console.log(`Wrote ${out}`);
		}
	}
}
