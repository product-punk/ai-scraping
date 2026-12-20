// Report an admin-requested run (run_requests row, migration 20261203000000_admin_runs.sql)
// back to Supabase so /admin shows its status. Called by the GitHub workflow.
//
//   node weekly-tracker/scripts/run-request.ts start <request-id>
//   node weekly-tracker/scripts/run-request.ts finish <request-id> <success|failure|cancelled>
import { sb } from "./lib.ts";

const [cmd, id, outcome] = process.argv.slice(2);

interface Req { id: string; client_id: string; status: string; kind: string | null; created_at: string; started_at: string | null }

async function main() {
	if (!id || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Usage: run-request.ts start|finish <request-id> [outcome]");
	const [req] = await sb<Req[]>("GET", `run_requests?select=id,client_id,status,kind,created_at,started_at&id=eq.${id}`);
	if (!req) throw new Error(`No run request ${id}`);
	const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
	const runUrl = GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : null;

	if (cmd === "start") {
		await sb("PATCH", `run_requests?id=eq.${id}`, { status: "running", started_at: new Date().toISOString(), gh_run_url: runUrl, message: null }, "return=minimal");
		return console.log(`Run request ${id}: running`);
	}
	if (cmd !== "finish") throw new Error("Usage: run-request.ts start|finish <request-id> [outcome]");

	// The batch this run created: the client's newest batch of this kind since the request was made.
	const since = encodeURIComponent(req.started_at ?? req.created_at);
	const kind = req.kind === "aio" ? "aio" : "chat";
	const [batch] = await sb<{ id: string; runs_expected: number; runs_failed: number }[]>(
		"GET",
		`batches?select=id,runs_expected,runs_failed&client_id=eq.${req.client_id}&kind=eq.${kind}&started_at=gte.${since}&order=started_at.desc&limit=1`,
	);
	let status: string, message: string;
	if (outcome === "success") {
		status = batch ? "done" : "skipped";
		message = batch
			? `${batch.runs_expected - batch.runs_failed} of ${batch.runs_expected} answers saved${batch.runs_failed ? ` (${batch.runs_failed} failed)` : ""}.`
			: kind === "aio"
				? "Nothing scraped: this client has no active AIO keywords."
				: "Nothing scraped: weekly scraping is switched off for this client or globally.";
	} else {
		status = "failed";
		message = `The GitHub run ${outcome === "cancelled" ? "was cancelled" : "failed"}${batch ? " part-way; answers saved so far stay on the dashboard" : ""}. See its log.`;
	}
	await sb("PATCH", `run_requests?id=eq.${id}`, {
		status,
		message,
		batch_id: batch?.id ?? null,
		finished_at: new Date().toISOString(),
		...(runUrl ? { gh_run_url: runUrl } : {}),
	}, "return=minimal");
	console.log(`Run request ${id}: ${status} (${message})`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
