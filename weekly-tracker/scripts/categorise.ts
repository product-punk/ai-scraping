// Citation-domain categories, assigned by Claude Code (the domain-categorising-agent skill),
// never by an API model. Two levels per domain, judged from domain name + page title only:
//   site_type = one of the skill's FIXED 16 categories (same list for every client)
//   category  = one of the client's own categories (profile.client_categories), each of
//               which sits under one site type. The dashboard charts this level.
// No relevance or priority scoring here: categorisation only.
//
//   node weekly-tracker/scripts/categorise.ts --client <slug> --status           # how many need a category
//   node weekly-tracker/scripts/categorise.ts --client <slug> --export [--force] # write the to-do file
//   node weekly-tracker/scripts/categorise.ts --client <slug> --save <file.json> # store Claude's answers
//   node weekly-tracker/scripts/categorise.ts --pending [--client <slug>]        # slugs with work (CI)
//
// In GitHub Actions the weekly workflow runs headless Claude Code after every scrape, with
// scripts/categorise-instructions.md as its brief (the same rules as the skill).
// Export writes weekly-tracker/exports/<slug>/categories-todo.json. Claude Code fills in a
// file shaped { "<domain>": { "site_type": "...", "category": "..." }, ... } and saves it.
// Domains without a category show as "Other" on the dashboard (never "Unclassified").
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sb } from "./lib.ts";

// The skill's fixed taxonomy (its references/categories.md). Never add to it.
export const SITE_TYPES = [
	"Technology / SaaS",
	"AI / Machine Learning",
	"Marketing / SEO / Growth",
	"Finance / Crypto / Investing",
	"Business / Startups",
	"Health / Fitness / Wellness",
	"Travel / Hospitality",
	"Real Estate / Property",
	"News / Media / Magazine",
	"Gaming / Entertainment",
	"Education / Learning",
	"E-commerce / Shopping",
	"Home / Lifestyle",
	"Local Services",
	"General Blog / Multi-topic",
	"Other",
] as const;
const SITE_TYPE_SET = new Set<string>(SITE_TYPES);

// Same registrable-domain rule as the dashboard's baseDomain(), so keys line up.
const TWO_LEVEL = new Set(["co.uk", "gov.uk", "ac.uk", "org.uk", "com.au", "net.au", "org.au", "gov.au", "edu.au", "com.sg", "gov.sg", "edu.sg", "co.in", "ac.in", "edu.in", "gov.in", "org.in", "net.in", "res.in", "nic.in", "co.nz", "govt.nz", "com.br", "gov.br", "co.jp", "ac.jp", "go.jp"]);
export function baseDomain(d: string): string {
	const parts = String(d || "").toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
	if (parts.length <= 2) return parts.join(".");
	const last2 = parts.slice(-2).join(".");
	return TWO_LEVEL.has(last2) ? parts.slice(-3).join(".") : last2;
}

type ClientRow = {
	id: string;
	slug: string;
	domain: string;
	competitors: { name: string; domains: string[] }[];
	profile: Record<string, unknown> | null;
};
type ClientCategory = { name: string; site_type: string };

const clientCategories = (c: ClientRow): ClientCategory[] =>
	Array.isArray(c.profile?.client_categories) ? (c.profile!.client_categories as ClientCategory[]) : [];

async function domainsFor(clientId: string): Promise<Map<string, string[]>> {
	const runs = await sb<{ id: string }[]>("GET", `runs?select=id&client_id=eq.${clientId}`);
	const titles = new Map<string, Map<string, number>>();
	for (let i = 0; i < runs.length; i += 80) {
		const ids = runs.slice(i, i + 80).map((r) => r.id).join(",");
		for (const table of ["citations", "search_results"]) {
			const rows = await sb<{ domain: string | null; title: string | null }[]>("GET", `${table}?select=domain,title&run_id=in.(${ids})`);
			for (const r of rows) {
				const d = baseDomain(r.domain ?? "");
				if (!d) continue;
				const t = titles.get(d) ?? titles.set(d, new Map()).get(d)!;
				const title = (r.title ?? "").trim();
				if (title) t.set(title, (t.get(title) ?? 0) + 1);
			}
		}
	}
	return new Map([...titles].map(([d, t]) => [d, [...t].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([x]) => x.slice(0, 160))]));
}

// Domains that still need a category: not the client's own site or a tracked competitor
// (the dashboard labels those itself), and without a valid two-level entry.
export async function uncategorised(client: ClientRow, force = false) {
	const own = new Set([baseDomain(client.domain), ...client.competitors.flatMap((c) => c.domains.map(baseDomain))]);
	const cats = new Set(clientCategories(client).map((c) => c.name));
	const have = (client.profile?.domain_categories ?? {}) as Record<string, string>;
	const types = (client.profile?.domain_site_types ?? {}) as Record<string, string>;
	const all = await domainsFor(client.id);
	const todo = [...all.keys()].filter((d) => !own.has(d) && (force || !cats.has(have[d] ?? "") || !SITE_TYPE_SET.has(types[d] ?? "")));
	return { all, todo };
}

async function loadClient(slug: string): Promise<ClientRow> {
	const [c] = await sb<ClientRow[]>("GET", `clients?select=id,slug,domain,competitors,profile&slug=eq.${encodeURIComponent(slug)}`);
	if (!c) throw new Error(`No client ${slug}`);
	return c;
}

async function save(client: ClientRow, file: string) {
	const cats = clientCategories(client);
	if (!cats.length) throw new Error("profile.client_categories is empty: set the client's categories first (client JSON + client.ts upsert).");
	const catSet = new Set(cats.map((c) => c.name));
	const input = JSON.parse(readFileSync(file, "utf8")) as Record<string, { site_type: string; category: string }>;
	const categories: Record<string, string> = {}, siteTypes: Record<string, string> = {};
	const problems: string[] = [];
	for (const [raw, v] of Object.entries(input)) {
		const d = baseDomain(raw);
		if (!SITE_TYPE_SET.has(v.site_type)) problems.push(`${d}: site_type "${v.site_type}" is not one of the 16`);
		else if (!catSet.has(v.category)) problems.push(`${d}: category "${v.category}" is not in profile.client_categories`);
		else { categories[d] = v.category; siteTypes[d] = v.site_type; }
	}
	if (problems.length) throw new Error(`Nothing saved. Fix these first:\n  ${problems.join("\n  ")}`);
	const [cur] = await sb<{ profile: Record<string, unknown> | null }[]>("GET", `clients?select=profile&id=eq.${client.id}`);
	const profile = { ...(cur?.profile ?? {}) };
	// Drop entries whose label isn't a current client category (older per-client labels).
	const keep = (m: unknown, ok: (v: string) => boolean) => Object.fromEntries(Object.entries((m ?? {}) as Record<string, string>).filter(([, v]) => ok(v)));
	profile.domain_categories = { ...keep(profile.domain_categories, (v) => catSet.has(v)), ...categories };
	profile.domain_site_types = { ...keep(profile.domain_site_types, (v) => SITE_TYPE_SET.has(v)), ...siteTypes };
	profile.category_order = cats.map((c) => c.name);
	await sb("PATCH", `clients?id=eq.${client.id}`, { profile }, "return=minimal");
	const counts = Object.values(categories).reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map<string, number>());
	console.log(`Saved ${Object.keys(categories).length} domains: ${[...counts].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(", ")}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const { values } = parseArgs({
		options: {
			client: { type: "string" },
			status: { type: "boolean", default: false },
			export: { type: "boolean", default: false },
			save: { type: "string" },
			force: { type: "boolean", default: false },
			pending: { type: "boolean", default: false },
		},
	});
	if (values.pending) {
		// One slug per line for clients with domains waiting; clients without their own
		// categories are skipped with a warning (their list needs a human to approve it).
		const q = values.client ? `&slug=eq.${encodeURIComponent(values.client)}` : "&active=eq.true";
		const rows = await sb<ClientRow[]>("GET", `clients?select=id,slug,domain,competitors,profile${q}`);
		for (const c of rows) {
			const { todo } = await uncategorised(c);
			if (!todo.length) continue;
			if (!clientCategories(c).length) console.error(`::warning::${c.slug}: ${todo.length} domains wait, but no client categories are set`);
			else console.log(c.slug);
		}
		process.exit(0);
	}
	if (!values.client || (!values.status && !values.export && !values.save)) {
		console.error("Usage: categorise.ts --client <slug> (--status | --export [--force] | --save <file.json>)");
		process.exit(1);
	}
	const client = await loadClient(values.client);
	if (values.save) {
		await save(client, values.save);
	} else {
		const { all, todo } = await uncategorised(client, values.force);
		console.log(`${client.slug}: ${todo.length} of ${all.size} domains need a category (${clientCategories(client).length} client categories set).`);
		if (values.export) {
			const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "exports", client.slug);
			mkdirSync(dir, { recursive: true });
			const out = path.join(dir, "categories-todo.json");
			writeFileSync(out, JSON.stringify({
				site_types: SITE_TYPES,
				client_categories: clientCategories(client),
				domains: todo.map((d) => ({ domain: d, titles: all.get(d) ?? [] })),
			}, null, 2));
			console.log(`Wrote ${out}`);
		}
	}
}
