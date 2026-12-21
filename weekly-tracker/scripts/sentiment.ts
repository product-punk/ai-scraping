// Sentiment for each stored answer: how every named brand (client + tracked
// competitors) is described, its rank when the answer is a ranked list, and the
// exact quotes + cited sources behind each judgement. One gpt-5.4-mini call per
// answer; results go to Supabase `run_sentiment`, which the dashboard reads.
//
//   node weekly-tracker/scripts/sentiment.ts --client scaler              # latest batch
//   node weekly-tracker/scripts/sentiment.ts --client scaler --all        # every batch not yet scored
//   node weekly-tracker/scripts/sentiment.ts --batch <uuid> [--force]     # one batch (re-score with --force)
//   add --dry-run to list what would be scored and the estimated cost
//
// run-weekly.ts calls scoreBatch() after each scrape, so Monday runs score themselves.
import { parseArgs } from "node:util";
import { type Client, env, namedBrands, proseOf, sb } from "./lib.ts";

// OpenAI retires models without notice (gpt-5-mini went in Dec 2026): override with the
// SENTIMENT_MODEL env var / repo variable instead of editing code.
export const SENTIMENT_MODEL = process.env.SENTIMENT_MODEL || "gpt-5.4-mini";
const COST_PER_ANSWER = 0.003;
export const CORE_LABELS = [
	"Affordable",
	"Value for money",
	"Premium",
	"Expensive",
	"Cheap / low quality",
	"Trusted",
	"Beginner-friendly",
];
const ASPECTS = ["price", "quality", "outcomes", "support", "trust", "ease of use"];
const TONES = ["positive", "neutral", "negative"];

interface SentClient extends Client {
	profile?: { sentiment_labels?: string[] };
}
interface RunRow {
	id: string;
	batch_id: string;
	prompt: string;
	provider: string;
	text_content: string | null;
}
interface Quote {
	text: string;
	tone: string;
	sources: string[];
}
export interface BrandSentiment {
	name: string;
	is_client: boolean;
	rank: number | null;
	tone: string;
	aspects: { aspect: string; tone: string }[];
	labels: string[];
	quotes: Quote[];
	phrases: { text: string; tone: string }[];
}

// ---------- answer text helpers ----------

/** Readable text from a markdown fragment: no bullets, numbering, emphasis or escapes. */
export function cleanText(t: string): string {
	return t
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\\([.:\-()[\]!*_#+])/g, "$1")
		.replace(/\*\*|__|`/g, "")
		.replace(/^\s*(?:[-*•]\s+|#{1,6}\s+|\d+[.)]\s+)+/, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Drop images (they carry long CDN URLs and no meaning). */
const stripImages = (t: string) => t.replace(/!\[[^\]]*\]\([^)]*\)/g, "");

/** Plain, comparable text: no link targets, citation chips, markdown or escapes. */
function plain(t: string): string {
	return t
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}\]\([^)]*\)/gi, " ") // [www.site.com](url) citation chips
		.replace(/\(\[[^\]]*\]\([^)]*\)\)/g, " ") // ([site.com](url)) OpenAI-style chips
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/\\([.:\-()[\]!*_#+])/g, "$1")
		.replace(/[*_`#>|]/g, " ")
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}
const words = (s: string) => s.split(/[^a-z0-9₹$%.]+/).filter((w) => w.length > 1);

function linksIn(line: string): string[] {
	const out: string[] = [];
	for (const m of line.matchAll(/(!?)\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) {
		if (m[1] === "!") continue;
		const url = m[2].replace(/[?&]utm_source=(openai|chatgpt\.com)$/, "");
		if (!out.includes(url)) out.push(url);
	}
	return out;
}

/**
 * Find the paragraph/line a quote came from and return the links cited in it
 * (answers put the source chip right after the claim). Null = quote not in the
 * answer, so it's dropped rather than shown.
 */
function locateQuote(quote: string, lines: string[]): string[] | null {
	const q = words(plain(quote));
	if (q.length === 0) return null;
	let best = -1;
	let bestScore = 0;
	lines.forEach((line, i) => {
		const w = new Set(words(plain(line)));
		if (w.size === 0) return;
		const hit = q.filter((x) => w.has(x)).length / q.length;
		if (hit > bestScore) {
			bestScore = hit;
			best = i;
		}
	});
	if (best < 0 || bestScore < 0.7) return null;
	// Chips on the claim's own line (inline citation).
	const own = linksIn(lines[best]).filter((u) => !/images\.openai\.com/.test(u));
	if (own.length) return own;
	// Otherwise ChatGPT puts a line of source chips at the end of the claim's block
	// (an entry, section or table): take the first one before the next entry/heading/rule.
	for (let i = best + 1; i < Math.min(lines.length, best + 25); i++) {
		if (isBoundary(lines[i])) break;
		if (isChipLine(lines[i])) return linksIn(lines[i]);
	}
	return [];
}

/** A line made only of source chips, e.g. "[scaler.com](…)[www.interviewbit.com](…)". */
const isChipLine = (line: string) => linksIn(line).length > 0 && plain(line).length < 3;
/** Start of the next block: heading, horizontal rule, or a new numbered entry title. */
const isBoundary = (line: string) => /^\s*(#{1,6}\s|-{3,}\s*$|\*\*\d+\\?[.)]|\d+\\?[.)]\s+\*\*)/.test(line);

// ---------- model call ----------

function schemaFor(names: string[], labels: string[]) {
	const tone = { type: "string", enum: TONES };
	return {
		type: "object",
		additionalProperties: false,
		required: ["list", "brands"],
		properties: {
			list: {
				type: "object",
				additionalProperties: false,
				required: ["is_ranked_list", "entries"],
				properties: {
					is_ranked_list: { type: "boolean" },
					entries: { type: "array", items: { type: "string" } },
				},
			},
			brands: {
				type: "array",
				items: {
					type: "object",
					additionalProperties: false,
					required: ["name", "tone", "aspects", "labels", "quotes", "phrases"],
					properties: {
						name: { type: "string", enum: names },
						tone,
						aspects: {
							type: "array",
							items: {
								type: "object",
								additionalProperties: false,
								required: ["aspect", "tone"],
								properties: { aspect: { type: "string", enum: ASPECTS }, tone },
							},
						},
						labels: { type: "array", items: { type: "string", enum: labels } },
						quotes: {
							type: "array",
							items: {
								type: "object",
								additionalProperties: false,
								required: ["text", "tone"],
								properties: { text: { type: "string" }, tone },
							},
						},
						phrases: {
							type: "array",
							items: {
								type: "object",
								additionalProperties: false,
								required: ["text", "tone"],
								properties: { text: { type: "string" }, tone },
							},
						},
					},
				},
			},
		},
	};
}

const INSTRUCTIONS = `You analyse how an AI assistant's answer portrays brands. Return JSON only, following the schema.

list:
- is_ranked_list = true only when the answer's main content is a numbered list, or a sequence of headed/bulleted entries, where each entry is a different brand, company, product, course or provider (a recommendation/comparison list). Step-by-step instructions, feature lists and FAQ sections are NOT ranked lists.
- entries = the names of that list's entries in the order they appear, written as in the answer but without numbering or markdown (every entry, not only the tracked brands). Empty when is_ranked_list is false.

brands: one item per TRACKED brand that the answer actually names (use the canonical name given). Skip tracked brands that are not named. For each:
- tone: how the answer presents the brand overall. positive = recommended, praised, or strengths emphasised; negative = criticised, warned against, weaknesses emphasised; neutral = factual or merely listed.
- aspects: only aspects the answer actually comments on for this brand (price, quality, outcomes, support, trust, ease of use), each with its tone. A high price stated as a plain fact is neutral; "expensive" or "costly" as a drawback is negative; "affordable" or "good value" is positive.
- labels: positioning labels the answer clearly supports for this brand (may be empty). "Cheap / low quality" only when the answer implies low quality, not just a low price.
- quotes: 1-3 sentences copied VERBATIM from the answer that carry a judgement about the brand (praise, criticism, a recommendation, a caveat, or a price/value comment). Never a heading, list title, product name or bare spec such as a duration. Copy the words exactly, but leave out markdown, bullet markers and numbering. Fewer quotes is better than weak ones; return none if nothing judges the brand.
- phrases: 2-6 short descriptive phrases (2-4 words, lowercase) the answer uses about the brand, e.g. "strong placement support", "high fees", each with its tone.
Judge only what the answer says. Do not use outside knowledge.`;

async function judge(text: string, prompt: string, client: SentClient, labels: string[]) {
	const tracked = [
		`${client.name} (the client)${client.aliases.length ? `, also written as: ${client.aliases.join(", ")}` : ""}`,
		...client.competitors.map((c) => `${c.name}${c.aliases?.length ? `, also written as: ${c.aliases.join(", ")}` : ""}`),
	];
	const names = [client.name, ...client.competitors.map((c) => c.name)];
	const key = process.env.OPENAI_SENTIMENT_API_KEY || env("OPENAI_API_KEY");
	const res = await fetch("https://api.openai.com/v1/responses", {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			model: SENTIMENT_MODEL,
			reasoning: { effort: "low" },
			instructions: INSTRUCTIONS,
			input: `Tracked brands:\n- ${tracked.join("\n- ")}\n\nUser's question: ${prompt}\n\nAnswer:\n"""\n${stripImages(text).slice(0, 24000)}\n"""`,
			text: { format: { type: "json_schema", name: "brand_sentiment", strict: true, schema: schemaFor(names, labels) } },
			max_output_tokens: 6000,
		}),
		signal: AbortSignal.timeout(180_000),
	});
	const json = (await res.json()) as any;
	if (!res.ok) throw new Error(`OpenAI error: ${json?.error?.message ?? res.status}`);
	const out = (json.output ?? [])
		.filter((o: any) => o?.type === "message")
		.flatMap((o: any) => o.content ?? [])
		.find((c: any) => c?.type === "output_text")?.text;
	if (!out) throw new Error(`OpenAI returned no text (status ${json.status}${json.incomplete_details ? `: ${json.incomplete_details.reason}` : ""})`);
	return JSON.parse(out) as {
		list: { is_ranked_list: boolean; entries: string[] };
		brands: Omit<BrandSentiment, "is_client" | "rank" | "quotes"> & { quotes: { text: string; tone: string }[] }[];
	};
}

// ---------- scoring ----------

export async function scoreRun(run: RunRow, client: SentClient) {
	const text = run.text_content ?? "";
	// Deduplicated: the list becomes a strict-schema enum, which rejects repeats.
	const labels = [...new Set([...CORE_LABELS, ...(client.profile?.sentiment_labels ?? [])])];
	const empty = { is_list: false, list_entries: [] as string[], brands: [] as BrandSentiment[] };
	if (!text.trim()) return empty;

	const raw = await judge(text, run.prompt, client, labels);
	const lines = stripImages(text).split(/\n/).filter((l) => l.trim());
	const prose = plain(text);

	// Keep every entry so positions stay true; trust the list only when at least two
	// entries really appear in the answer (guards against an invented list).
	const listed = raw.list.is_ranked_list ? raw.list.entries.map(cleanText).filter(Boolean) : [];
	const isList = listed.filter((e) => prose.includes(plain(e))).length >= 2;
	const entries = isList ? listed : [];

	const aliasesOf = new Map<string, string[]>([
		[client.name, [client.name, ...client.aliases]],
		...client.competitors.map((c) => [c.name, [c.name, ...(c.aliases ?? [])]] as [string, string[]]),
	]);
	// Rank: position of the first entry that names the brand (worked out here, not by the model).
	const rankOf = (name: string) => {
		if (!isList) return null;
		const i = entries.findIndex((e) => namedBrands(proseOf(e), aliasesOf).has(name));
		return i < 0 ? null : i + 1;
	};

	const named = namedBrands(proseOf(text), aliasesOf);
	const seen = new Set<string>();
	const brands: BrandSentiment[] = [];
	for (const b of raw.brands) {
		if (seen.has(b.name) || !aliasesOf.has(b.name)) continue;
		// Only brands the answer really names (same rule as the scraper's "named").
		if (!named.has(b.name)) continue;
		seen.add(b.name);
		const quotes: Quote[] = [];
		for (const q of b.quotes) {
			const sources = locateQuote(q.text, lines);
			const text = cleanText(q.text);
			// A quote that is only a list entry's title ("Scaler – AI FDE Program") judges nothing.
			const isTitle = entries.some((e) => plain(e) === plain(text));
			if (sources && !isTitle && text.split(/\s+/).length >= 4) quotes.push({ text, tone: q.tone, sources });
		}
		const aspectSeen = new Set<string>();
		brands.push({
			name: b.name,
			is_client: b.name === client.name,
			rank: rankOf(b.name),
			tone: b.tone,
			aspects: b.aspects.filter((a) => !aspectSeen.has(a.aspect) && aspectSeen.add(a.aspect)),
			labels: [...new Set(b.labels)],
			quotes,
			phrases: b.phrases
				.map((p) => ({ text: p.text.trim().toLowerCase(), tone: p.tone }))
				.filter((p) => p.text && p.text.split(/\s+/).length <= 6),
		});
	}
	return { is_list: isList, list_entries: entries, brands };
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
	let i = 0;
	await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
		while (i < items.length) await fn(items[i++]);
	}));
}

/** Score every answer in a batch that isn't scored yet (all of them with force). Returns failures. */
export async function scoreBatch(client: SentClient, batchId: string, { force = false } = {}): Promise<number> {
	const runs = await sb<RunRow[]>("GET", `runs?select=id,batch_id,prompt,provider,text_content&batch_id=eq.${batchId}&order=created_at`);
	const done = force
		? new Set<string>()
		: new Set((await sb<{ run_id: string }[]>("GET", `run_sentiment?select=run_id&batch_id=eq.${batchId}`)).map((r) => r.run_id));
	const todo = runs.filter((r) => !done.has(r.id));
	console.log(`  sentiment: ${todo.length} of ${runs.length} answers to score (batch ${batchId})`);
	let failed = 0;
	await pool(todo, 4, async (run) => {
		try {
			let s;
			try {
				s = await scoreRun(run, client);
			} catch (err) {
				await new Promise((r) => setTimeout(r, 4000));
				s = await scoreRun(run, client);
			}
			await sb(
				"POST",
				"run_sentiment?on_conflict=run_id",
				{ run_id: run.id, client_id: client.id, batch_id: batchId, model: SENTIMENT_MODEL, ...s, created_at: new Date().toISOString() },
				"return=minimal,resolution=merge-duplicates",
			);
			const me = s.brands.find((b) => b.is_client);
			console.log(`    [${run.provider}] ${run.prompt.slice(0, 60)}… list=${s.is_list ? s.list_entries.length : "-"} client=${me ? `${me.tone}${me.rank ? ` #${me.rank}` : ""}` : "not named"} brands=${s.brands.length}`);
		} catch (err) {
			failed++;
			console.log(`    FAILED ${run.prompt.slice(0, 60)}…: ${err instanceof Error ? err.message : String(err)}`);
		}
	});
	return failed;
}

// ---------- CLI ----------

async function main() {
	const { values } = parseArgs({
		options: {
			client: { type: "string", multiple: true },
			batch: { type: "string" },
			all: { type: "boolean", default: false },
			force: { type: "boolean", default: false },
			"dry-run": { type: "boolean", default: false },
		},
	});
	let targets: { client: SentClient; batchId: string }[] = [];
	if (values.batch) {
		const [b] = await sb<{ client_id: string }[]>("GET", `batches?select=client_id&id=eq.${values.batch}`);
		if (!b) throw new Error(`No batch ${values.batch}`);
		const [c] = await sb<SentClient[]>("GET", `clients?select=*&id=eq.${b.client_id}`);
		targets = [{ client: c, batchId: values.batch }];
	} else {
		if (!values.client?.length) throw new Error("Pass --client <slug> (repeatable) or --batch <uuid>");
		for (const slug of values.client) {
			const [c] = await sb<SentClient[]>("GET", `clients?select=*&slug=eq.${encodeURIComponent(slug)}`);
			if (!c) throw new Error(`No client "${slug}"`);
			const batches = await sb<{ id: string }[]>("GET", `batches?select=id&client_id=eq.${c.id}&order=started_at.desc${values.all ? "" : "&limit=1"}`);
			for (const b of batches) targets.push({ client: c, batchId: b.id });
		}
	}
	if (values["dry-run"]) {
		let n = 0;
		for (const t of targets) {
			const runs = await sb<{ id: string }[]>("GET", `runs?select=id&batch_id=eq.${t.batchId}`);
			const done = values.force ? 0 : (await sb<unknown[]>("GET", `run_sentiment?select=run_id&batch_id=eq.${t.batchId}`)).length;
			console.log(`${t.client.slug} batch ${t.batchId}: ${runs.length - done} to score`);
			n += runs.length - done;
		}
		console.log(`${n} answers, estimated ~$${(n * COST_PER_ANSWER).toFixed(2)}`);
		return;
	}
	let failed = 0;
	for (const t of targets) {
		console.log(`\n== ${t.client.name}`);
		failed += await scoreBatch(t.client, t.batchId, { force: values.force });
	}
	if (failed) {
		console.log(`\n${failed} answer(s) failed; re-run the same command to retry just those.`);
		process.exitCode = 1;
	} else console.log("\nAll answers scored.");
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
