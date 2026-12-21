// Re-check "named" for every stored answer (client and competitors) with the current
// name-matching rules, so history stays comparable with new runs after the rules change.
//
//   node weekly-tracker/scripts/rescore.ts --dry-run          # every client: what would change
//   node weekly-tracker/scripts/rescore.ts --client acme      # write the changes for one client
//
// Answers whose client "named" flips are printed by id: their sentiment was scored under the
// old rule, so re-score those with sentiment.ts.
import { parseArgs } from "node:util";
import { brandNames, type Client, namedBrands, namedIn, proseOf, sb } from "./lib.ts";

interface Run {
	id: string;
	batch_id: string;
	provider: string;
	prompt: string;
	brand_mentioned: boolean;
	competitors_mentioned: string[];
	text_content: string | null;
}

const PAGE = 500;

async function allRuns(clientId: string): Promise<Run[]> {
	const out: Run[] = [];
	for (let from = 0; ; from += PAGE) {
		const page = await sb<Run[]>(
			"GET",
			`runs?select=id,batch_id,provider,prompt,brand_mentioned,competitors_mentioned,text_content&client_id=eq.${clientId}&order=id&limit=${PAGE}&offset=${from}`,
		);
		out.push(...page);
		if (page.length < PAGE) return out;
	}
}

/** The few words around the first place a name now matches, for eyeballing the change. */
function around(text: string, names: string[]): string {
	const words = text.replace(/\s+/g, " ").split(" ");
	for (let i = 0; i < words.length; i++) {
		const win = words.slice(i, i + 4).join(" ");
		if (namedIn(proseOf(win), names)) return words.slice(Math.max(0, i - 4), i + 8).join(" ");
	}
	return "";
}

const { values } = parseArgs({ options: { client: { type: "string" }, "dry-run": { type: "boolean" } } });
const dry = !!values["dry-run"];
const clients = await sb<Client[]>(
	"GET",
	`clients?select=id,slug,name,aliases,competitors${values.client ? `&slug=eq.${encodeURIComponent(values.client)}` : ""}`,
);
if (!clients.length) throw new Error(`No client ${values.client}`);

for (const client of clients) {
	const runs = await allRuns(client.id);
	const all = brandNames(client);
	const ownNames = all.get(client.name)!;
	const tally = new Map<string, { before: number; after: number; gained: string[]; lost: string[] }>();
	const count = (name: string) => tally.get(name) ?? tally.set(name, { before: 0, after: 0, gained: [], lost: [] }).get(name)!;
	const flipped: Run[] = [];
	let changed = 0;

	for (const r of runs) {
		const text = r.text_content ?? "";
		const prose = proseOf(text);
		const named = namedBrands(prose, all);
		const brand = named.has(client.name);
		const comps = (client.competitors ?? []).filter((c) => named.has(c.name)).map((c) => c.name);

		const entries: [string, boolean, boolean, string[]][] = [
			[client.name, r.brand_mentioned, brand, ownNames],
			...(client.competitors ?? []).map((c) => [c.name, r.competitors_mentioned.includes(c.name), comps.includes(c.name), [c.name, ...(c.aliases ?? [])]] as [string, boolean, boolean, string[]]),
		];
		for (const [name, was, now, names] of entries) {
			const t = count(name);
			t.before += Number(was);
			t.after += Number(now);
			if (now && !was) t.gained.push(around(text, names));
			if (was && !now) t.lost.push(r.prompt);
		}

		const same = comps.length === r.competitors_mentioned.length && comps.every((c) => r.competitors_mentioned.includes(c));
		if (brand === r.brand_mentioned && same) continue;
		changed++;
		if (brand !== r.brand_mentioned) flipped.push(r);
		if (!dry) await sb("PATCH", `runs?id=eq.${r.id}`, { brand_mentioned: brand, competitors_mentioned: comps }, "return=minimal");
	}

	console.log(`\n${client.slug}: ${runs.length} answers, ${changed} ${dry ? "would change" : "updated"}`);
	for (const [name, t] of tally) {
		if (t.before === t.after && !t.gained.length && !t.lost.length) continue;
		console.log(`  ${name}: named ${t.before} -> ${t.after}`);
		for (const g of t.gained.slice(0, 4)) console.log(`    + "${g}"`);
		for (const l of t.lost.slice(0, 4)) console.log(`    - lost on: ${l}`);
	}
	if (flipped.length) console.log(`  client "named" flipped on ${flipped.length} answers in batches: ${[...new Set(flipped.map((r) => r.batch_id))].join(", ")}`);
}
