// Scrape every active client's prompts once (ChatGPT via DataForSEO, plus the
// OpenAI API when enabled) and store the batch in Supabase. Google AI Overview (AIO) is
// scraped per keyword (aio_keywords) as its own batch (kind 'aio') for clients whose AIO
// switch is on.
//
//   --kind chat | aio | both   which scrape to run. Default: both for the Monday run and for
//                              "all active clients"; chat for named clients (admin "Run now").
//   node weekly-tracker/scripts/run-weekly.ts                    # all active clients
//   node weekly-tracker/scripts/run-weekly.ts --client acme      # one client
//   node weekly-tracker/scripts/run-weekly.ts --dry-run          # show plan + cost, no API calls
//   node weekly-tracker/scripts/run-weekly.ts --client acme --kind aio   # one client's AIO keywords
//   node weekly-tracker/scripts/run-weekly.ts --client acme --resume <batch-id>
//        # finish an interrupted batch: only prompts with no stored answer are scraped
import { parseArgs } from "node:util";
import {
	askOpenAi,
	type Client,
	brandNames,
	citedIn,
	namedBrands,
	organicRankOf,
	proseOf,
	type ScrapeResult,
	sb,
	scrapeChatGpt,
	scrapeGoogleAio,
} from "./lib.ts";
import { uncategorised } from "./categorise.ts";
import { scoreBatch } from "./sentiment.ts";

const { values } = parseArgs({
	options: {
		client: { type: "string", multiple: true },
		trigger: { type: "string", default: "manual" },
		"dry-run": { type: "boolean", default: false },
		resume: { type: "string" },
		kind: { type: "string" },
	},
});

const COST = { "chatgpt-scraped": 0.004, "openai-api": 0.01, "google-aio": 0.004, sentiment: 0.003 };
const AIO = "google-aio";

type Kind = "chat" | "aio";
function kindsToRun(): Kind[] {
	const k = (values.kind || "").trim();
	if (k === "chat" || k === "aio") return [k];
	if (k === "both" || (!k && (values.trigger === "scheduled" || !values.client?.length))) return ["chat", "aio"];
	if (!k) return ["chat"];
	throw new Error(`--kind must be chat, aio or both (got "${k}")`);
}

/** A client's active AIO keywords, in their admin order. */
/** Client and competitor names (with aliases) -> domain: lets the AIO parser put a real site on
 * Google's redirect links, which only carry a site name. */
function knownNames(client: Client): Record<string, string> {
	const out: Record<string, string> = {};
	for (const n of [client.name, ...(client.aliases || [])]) out[n] = client.domain;
	for (const c of client.competitors || []) if (c.domains?.[0]) for (const n of [c.name, ...(c.aliases || [])]) out[n] ??= c.domains[0];
	return out;
}

async function aioKeywords(clientId: string): Promise<string[]> {
	const rows = await sb<{ keyword: string }[]>("GET", `aio_keywords?select=keyword&client_id=eq.${clientId}&archived=eq.false&order=position,created_at`);
	return rows.map((r) => r.keyword);
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		console.warn(`    retrying after: ${err instanceof Error ? err.message : String(err)}`);
		await new Promise((r) => setTimeout(r, 5000));
		return fn();
	}
}

async function storeRun(client: Client, batchId: string, prompt: string, provider: string, result: ScrapeResult) {
	const prose = proseOf(result.text);
	const named = namedBrands(prose, brandNames(client));
	const brandMentioned = named.has(client.name);
	const brandCited = citedIn(result.citations, [client.domain]);
	const competitorsMentioned = client.competitors.filter((c) => named.has(c.name)).map((c) => c.name);
	const competitorsCited = client.competitors.filter((c) => citedIn(result.citations, c.domains)).map((c) => c.name);

	const aio = provider === AIO;
	const organic = aio ? organicRankOf(result.searchResults, client.domain) : null;
	const [run] = await sb<{ id: string }[]>("POST", "runs", {
		batch_id: batchId,
		client_id: client.id,
		prompt,
		provider,
		model_version: result.modelVersion,
		location_code: provider === "openai-api" ? null : client.location_code,
		...(aio ? { aio_shown: !!result.aioShown, organic_rank: organic?.rank ?? null, organic_url: organic?.url ?? null } : {}),
		brand_mentioned: brandMentioned,
		brand_cited: brandCited,
		competitors_mentioned: competitorsMentioned,
		competitors_cited: competitorsCited,
		web_queries: result.webQueries,
		text_content: result.text,
	});
	if (result.citations.length > 0) {
		await sb("POST", "citations", result.citations.map((c) => ({ ...c, run_id: run.id })), "return=minimal");
	}
	if (result.searchResults.length > 0) {
		await sb("POST", "search_results", result.searchResults.map((s) => ({ ...s, run_id: run.id })), "return=minimal");
	}
	if (aio) {
		return `aio=${result.aioShown ? "yes" : "no"} mentioned=${brandMentioned} cited=${brandCited} organic=${organic?.rank ?? "-"} citations=${result.citations.length}`;
	}
	return `mentioned=${brandMentioned} cited=${brandCited} competitors=[${[...new Set([...competitorsMentioned, ...competitorsCited])].join(", ")}] citations=${result.citations.length}`;
}

async function runClient(client: Client, trigger: string, kind: Kind, items: string[], resume?: string): Promise<number> {
	const providers = kind === "aio" ? [AIO] : client.include_openai ? ["chatgpt-scraped", "openai-api"] : ["chatgpt-scraped"];
	const expected = items.length * providers.length;
	let batch: { id: string };
	const done = new Set<string>();
	if (resume) {
		// Finish an interrupted batch: keep what's stored, scrape only the missing answers.
		const [b] = await sb<{ id: string }[]>("GET", `batches?select=id&id=eq.${resume}&client_id=eq.${client.id}`);
		if (!b) throw new Error(`Batch ${resume} doesn't belong to ${client.slug}`);
		batch = b;
		for (const r of await sb<{ prompt: string; provider: string }[]>("GET", `runs?select=prompt,provider&batch_id=eq.${b.id}`)) done.add(`${r.prompt}|${r.provider}`);
		await sb("PATCH", `batches?id=eq.${b.id}`, { runs_expected: expected }, "return=minimal");
	} else {
		[batch] = await sb<{ id: string }[]>("POST", "batches", { client_id: client.id, trigger, runs_expected: expected, kind });
	}
	console.log(`\n== ${client.name} (${client.slug}) — ${kind === "aio" ? "Google AI Overview" : "ChatGPT"} batch ${batch.id}, ${expected} runs${resume ? ` (resuming: ${done.size} already stored)` : ""}`);

	let failed = 0;
	for (const prompt of items) {
		for (const provider of providers) {
			if (done.has(`${prompt}|${provider}`)) continue;
			process.stdout.write(`  [${provider}] ${prompt.slice(0, 70)}… `);
			try {
				const result = await withRetry(() =>
					provider === "openai-api"
						? askOpenAi(prompt)
						: provider === AIO
							? scrapeGoogleAio(prompt, client.location_code, client.language_code, knownNames(client))
							: scrapeChatGpt(prompt, client.location_code, client.language_code),
				);
				console.log(await storeRun(client, batch.id, prompt, provider, result));
			} catch (err) {
				failed++;
				console.log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}
	await sb(
		"PATCH",
		`batches?id=eq.${batch.id}`,
		{ finished_at: new Date().toISOString(), runs_failed: failed },
		"return=minimal",
	);
	// Sentiment for the new answers (gpt-5.4-mini). A failure here keeps the scrape;
	// re-run with: node weekly-tracker/scripts/sentiment.ts --batch <id>
	try {
		const sentFailed = await scoreBatch(client, batch.id);
		if (sentFailed) console.warn(`  sentiment: ${sentFailed} answer(s) not scored; retry with sentiment.ts --batch ${batch.id}`);
	} catch (err) {
		console.warn(`  sentiment skipped: ${err instanceof Error ? err.message : String(err)} (retry with sentiment.ts --batch ${batch.id})`);
	}
	// New citation domains are categorised by Claude Code (domain-categorising-agent skill),
	// not here: just report how many are waiting. Until then they show as "Other".
	try {
		const { todo } = await uncategorised(client as never);
		if (todo.length) console.log(`  categories: ${todo.length} new domain(s) need a category; run /weekly-tracker categorise ${client.slug} in Claude Code`);
	} catch (err) {
		console.warn(`  categories check skipped: ${err instanceof Error ? err.message : String(err)}`);
	}
	return failed;
}

async function main() {
	const kinds = kindsToRun();
	// Scheduled runs obey the global switch (settings.weekly_scrape_enabled, owner-only).
	// Off → exit before any API call; clients' own switches stay saved for when it's on.
	if (values.trigger === "scheduled") {
		const [g] = await sb<{ value: boolean }[]>("GET", "settings?select=value&key=eq.weekly_scrape_enabled");
		if (g?.value !== true) {
			const waiting = await sb<{ slug: string }[]>("GET", "clients?select=slug&or=(active.eq.true,aio_active.eq.true)");
			console.log(`Weekly scraping is switched off globally; nothing scraped.${waiting.length ? ` Waiting for it to be switched on: ${waiting.map((c) => c.slug).join(", ")}.` : ""}`);
			return;
		}
	}
	// No --client: the Monday set (ChatGPT: clients switched on; AIO: clients whose AIO switch
	// is on). Named clients run regardless of their switches, so a one-off manual scrape works.
	const named = values.client?.length ? `&slug=in.(${values.client.map(encodeURIComponent).join(",")})` : "";
	const plan: { client: Client; kind: Kind; items: string[] }[] = [];
	for (const kind of kinds) {
		const filter = named || (kind === "aio" ? "&aio_active=eq.true" : "&active=eq.true");
		for (const c of await sb<Client[]>("GET", `clients?select=*&order=name${filter}`)) {
			const items = kind === "aio" ? await aioKeywords(c.id) : c.prompts;
			if (!items.length) {
				console.log(`${c.slug}: no ${kind === "aio" ? "AIO keywords" : "prompts"}; skipped.`);
				continue;
			}
			plan.push({ client: c, kind, items });
		}
	}
	if (plan.length === 0) {
		console.log("No matching active clients.");
		return;
	}

	let cost = 0;
	for (const { client: c, kind, items } of plan) {
		if (kind === "aio") cost += items.length * (COST[AIO] + COST.sentiment);
		else {
			const answers = items.length * (c.include_openai ? 2 : 1);
			cost += items.length * (COST["chatgpt-scraped"] + (c.include_openai ? COST["openai-api"] : 0)) + answers * COST.sentiment;
		}
	}
	console.log(`Plan: ${plan.map(({ client, kind, items }) => `${client.slug} ${kind === "aio" ? `AIO (${items.length} keywords)` : `ChatGPT (${items.length} prompts)`}`).join(", ")}`);
	console.log(`Estimated cost: ~$${cost.toFixed(2)}`);
	if (values["dry-run"]) return;

	let failures = 0;
	if (values.resume && plan.length !== 1) throw new Error("--resume needs exactly one --client and one --kind");
	for (const { client, kind, items } of plan) failures += await runClient(client, values.trigger as string, kind, items, values.resume);
	console.log(failures ? `\n${failures} run(s) failed.` : "\nAll runs succeeded.");
	if (failures) process.exitCode = 1;
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
