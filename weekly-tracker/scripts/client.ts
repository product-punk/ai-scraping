// Add/update/list tracked clients in Supabase. Client setups live in the DB (not
// git) because the repo is public.
//
//   node weekly-tracker/scripts/client.ts upsert weekly-tracker/clients/acme.json
//   node weekly-tracker/scripts/client.ts list
//   node weekly-tracker/scripts/client.ts weekly acme on|off   # include in the Monday scrape (new clients start off)
//   node weekly-tracker/scripts/client.ts aio acme on|off      # Monday Google AI Overview scrape (off by default)
//   node weekly-tracker/scripts/client.ts keywords acme add <file>   # add AIO keywords (one per line)
//   node weekly-tracker/scripts/client.ts keywords acme list         # active and removed AIO keywords
//   node weekly-tracker/scripts/client.ts user add acme acme-marketing [password]   # dashboard login for a client
//   node weekly-tracker/scripts/client.ts user reset acme-marketing [password]      # new password, signs them out
//   node weekly-tracker/scripts/client.ts user remove acme-marketing  |  user list [acme]
//   node weekly-tracker/scripts/client.ts admin add <username> [password]   # owner login for <DASHBOARD_URL>/admin
//   node weekly-tracker/scripts/client.ts admin reset <username> [password] # new password, signs that admin out
//   node weekly-tracker/scripts/client.ts runner token   # asks for the GitHub token, checks it with GitHub, saves it in Vault
//   node weekly-tracker/scripts/client.ts runner status            # token set? dispatcher on? last requests
//
// Prompts: once a client exists, Supabase is the source of truth (admins add and remove
// prompts on /admin). `upsert` keeps the stored prompts unless --replace-prompts is given.
import { readFileSync } from "node:fs";
import { type Client, type Competitor, env, isDeclared, sb } from "./lib.ts";

const argv = process.argv.slice(2);
const replacePrompts = argv.includes("--replace-prompts");
const [cmd, arg] = argv.filter((a) => a !== "--replace-prompts");

const DASHBOARD = process.env.DASHBOARD_URL?.replace(/\/$/, "") || "<DASHBOARD_URL>";

interface DashUser { id: string; username: string; client_id: string; disabled: boolean; locked_until: string | null; last_login_at: string | null }

function randomPassword(): string {
	const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	// Rejection sampling keeps every character equally likely.
	const out: string[] = [];
	while (out.length < 16) {
		for (const b of crypto.getRandomValues(new Uint8Array(32))) {
			if (b < 220 && out.length < 16) out.push(alphabet[b % 55]);
		}
	}
	return out.join("");
}

/** Create or reset a dashboard login; the password is printed once, only its bcrypt hash is stored. */
async function setUser(clientSlug: string, username: string, given?: string) {
	const password = given ?? randomPassword();
	await sb("POST", "rpc/upsert_dashboard_user", { p_client_slug: clientSlug, p_username: username, p_password: password });
	console.log(`Dashboard login for ${clientSlug}:\n  URL:      ${DASHBOARD}\n  Username: ${username.toLowerCase()}\n  Password: ${password}\n(Shown once; only a hash is stored. Any existing sessions for this user were signed out.)`);
}

/**
 * The file holds the client-declared competitors. Competitors found in the answers
 * (declared=false, added by competitors.ts) and spellings/websites added to declared ones are kept.
 */
async function mergeCompetitors(slug: string, fromFile: Competitor[]): Promise<Competitor[]> {
	const [cur] = await sb<{ competitors: Competitor[] }[]>("GET", `clients?select=competitors&slug=eq.${encodeURIComponent(slug)}`);
	const stored = cur?.competitors ?? [];
	const key = (n: string) => n.trim().toLowerCase();
	const declared = fromFile.map((c) => {
		const old = stored.find((s) => isDeclared(s) && key(s.name) === key(c.name));
		const aliases = [...new Set([...(c.aliases ?? []), ...(old?.aliases ?? [])])];
		const domains = [...new Set([...(c.domains ?? []), ...(old?.domains ?? [])])];
		return { ...c, aliases, domains, declared: true };
	});
	const names = new Set(declared.map((c) => key(c.name)));
	const found = stored.filter((s) => !isDeclared(s) && !names.has(key(s.name)));
	return [...declared, ...found];
}

async function upsert(file: string) {
	const cfg = JSON.parse(readFileSync(file, "utf8"));
	for (const k of ["slug", "name", "domain", "prompts"]) {
		if (!cfg[k] || (Array.isArray(cfg[k]) && cfg[k].length === 0)) throw new Error(`${file}: "${k}" is required`);
	}
	const tooLong = (cfg.prompts as string[]).filter((p) => p.length > 500);
	if (tooLong.length) throw new Error(`Prompts over 500 chars: ${tooLong.map((p) => p.slice(0, 40)).join(" | ")}`);

	const [existing] = await sb<{ prompts: string[]; prompt_tags: Record<string, unknown> }[]>(
		"GET",
		`clients?select=prompts,prompt_tags&slug=eq.${encodeURIComponent(cfg.slug)}`,
	);
	const keepPrompts = existing && !replacePrompts;
	const row: Record<string, unknown> = {
		slug: cfg.slug,
		name: cfg.name,
		domain: cfg.domain.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""),
		aliases: cfg.aliases ?? [],
		competitors: await mergeCompetitors(cfg.slug, cfg.competitors ?? []),
		prompts: keepPrompts ? existing.prompts : cfg.prompts,
		location_code: cfg.location_code ?? 2840,
		language_code: cfg.language_code ?? "en",
		include_openai: cfg.include_openai ?? true,
		updated_at: new Date().toISOString(),
	};
	// Weekly on/off is managed with `client.ts weekly <slug> on|off`; only set it here when the file says so.
	if (typeof cfg.active === "boolean") row.active = cfg.active;
	// Analysis context for aeo-data-analysis; omitted keys keep what's already stored.
	// Merge so scraped branding (written by brand.ts) survives a re-upsert.
	if (cfg.profile) {
		const [current] = await sb<{ profile: Record<string, unknown> }[]>(
			"GET",
			`clients?select=profile&slug=eq.${encodeURIComponent(cfg.slug)}`,
		);
		row.profile = { ...(current?.profile ?? {}), ...cfg.profile };
	}
	// Tags merge per prompt, so keywords added on /admin survive a re-upsert.
	if (cfg.prompt_tags) row.prompt_tags = { ...(existing?.prompt_tags ?? {}), ...cfg.prompt_tags };
	if (keepPrompts) {
		const fileOnly = (cfg.prompts as string[]).filter((p) => !existing.prompts.includes(p)).length;
		console.log(`Prompts kept from Supabase (${existing.prompts.length}; managed on /admin).${fileOnly ? ` ${fileOnly} prompt(s) in the file aren't stored;` : ""} Pass --replace-prompts to overwrite them with the file's ${cfg.prompts.length}.`);
	}
	const [saved] = await sb<Client[]>("POST", "clients?on_conflict=slug", row, "return=representation,resolution=merge-duplicates");
	console.log(`Saved ${saved.name} (${saved.slug}): ${saved.prompts.length} prompts, ${saved.competitors.length} competitors, weekly scrape ${saved.active ? "ON" : "off"}`);
	const users = await sb<DashUser[]>("GET", `dashboard_users?select=username&client_id=eq.${saved.id}`);
	if (users.length === 0) await setUser(saved.slug, saved.slug);
	else console.log(`Dashboard logins: ${users.map((u) => u.username).join(", ")} (${DASHBOARD})`);
}

async function list() {
	const clients = await sb<(Client & { dashboard_users: { username: string }[] })[]>("GET", "clients?select=*,dashboard_users(username)&order=name");
	for (const c of clients) {
		const logins = c.dashboard_users.map((u) => u.username).join(",") || "NONE";
		console.log(
			`weekly=${c.active ? "ON " : "off"} ${c.slug.padEnd(28)} ${String(c.prompts.length).padStart(3)} prompts  geo=${c.location_code}  openai=${c.include_openai}  logins=${logins}`,
		);
	}
	console.log(`Dashboard: ${DASHBOARD}`);
	if (clients.length === 0) console.log("No clients yet.");
}

async function setActive(slug: string, active: boolean) {
	const rows = await sb<Client[]>("PATCH", `clients?slug=eq.${encodeURIComponent(slug)}`, { active });
	console.log(rows.length ? `${slug}: weekly scrape ${active ? "ON (included on Mondays)" : "OFF (skipped on Mondays; dashboard still works)"}` : `No client "${slug}"`);
}

/** Owner-only master switch for scheduled weekly runs (clients can't change it). */
async function globalCmd(state?: string) {
	if (state === "on" || state === "off") {
		await sb("PATCH", "settings?key=eq.weekly_scrape_enabled", { value: state === "on", updated_at: new Date().toISOString(), updated_by: "client.ts" }, "return=minimal");
	} else if (state && state !== "status") {
		throw new Error("Usage: global on|off|status");
	}
	const [g] = await sb<{ value: boolean; updated_at: string; updated_by: string }[]>("GET", "settings?select=*&key=eq.weekly_scrape_enabled");
	const on = await sb<{ slug: string; prompts: string[]; include_openai: boolean }[]>("GET", "clients?select=slug,prompts,include_openai&active=eq.true&order=slug");
	const cost = on.reduce((a, c) => a + c.prompts.length * (0.004 + (c.include_openai ? 0.01 : 0)), 0);
	console.log(`Global weekly scraping: ${g?.value ? "ON" : "OFF"} (changed ${g?.updated_at ?? "?"} by ${g?.updated_by ?? "?"})`);
	console.log(`Clients switched on: ${on.map((c) => c.slug).join(", ") || "none"}, about $${cost.toFixed(2)} per Monday${g?.value ? "" : " once the global switch is on"}.`);
	const log = await sb<{ username: string; enabled: boolean; created_at: string; clients: { slug: string } }[]>("GET", "weekly_toggle_log?select=username,enabled,created_at,clients(slug)&order=created_at.desc&limit=5");
	for (const l of log) console.log(`  ${l.created_at.slice(0, 16)}  ${l.clients.slug}: ${l.enabled ? "on" : "off"} by ${l.username}`);
}

/** This client's Monday Google AI Overview scrape (clients.aio_active; off by default). */
async function setAio(slug: string, on: boolean) {
	const rows = await sb<Client[]>("PATCH", `clients?slug=eq.${encodeURIComponent(slug)}`, { aio_active: on });
	console.log(rows.length ? `${slug}: Monday Google AI Overview scrape ${on ? "ON" : "OFF"}` : `No client "${slug}"`);
}

/** AIO keywords (aio_keywords table): add from a file, one per line, or list. Removing is on /admin. */
async function keywordsCmd([slug, sub, file]: string[]) {
	const [c] = await sb<{ id: string }[]>("GET", `clients?select=id&slug=eq.${encodeURIComponent(slug ?? "")}`);
	if (!c) throw new Error(`No client "${slug}"`);
	const stored = await sb<{ keyword: string; archived: boolean; position: number }[]>("GET", `aio_keywords?select=keyword,archived,position&client_id=eq.${c.id}&order=position,created_at`);
	if (sub === "list") {
		const active = stored.filter((k) => !k.archived), removed = stored.filter((k) => k.archived);
		active.forEach((k, i) => console.log(`${String(i + 1).padStart(3)}. ${k.keyword}`));
		console.log(`${active.length} active${removed.length ? `, ${removed.length} removed: ${removed.map((k) => k.keyword).join(", ")}` : ""}`);
		return;
	}
	if (sub !== "add" || !file) throw new Error("Usage: keywords <slug> add <file> | keywords <slug> list");
	const have = new Set(stored.map((k) => k.keyword.toLowerCase()));
	const seen = new Set<string>();
	const fresh: string[] = [];
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		const k = line.trim().replace(/\s+/g, " ");
		if (!k || seen.has(k.toLowerCase())) continue;
		seen.add(k.toLowerCase());
		if (k.length > 200) throw new Error(`Keyword longer than 200 characters: ${k}`);
		if (!have.has(k.toLowerCase())) fresh.push(k);
	}
	let pos = stored.reduce((m, k) => Math.max(m, k.position), 0);
	if (fresh.length) await sb("POST", "aio_keywords", fresh.map((keyword) => ({ client_id: c.id, keyword, position: ++pos, created_by: "client.ts" })), "return=minimal");
	console.log(`${slug}: ${fresh.length} keyword(s) added, ${seen.size - fresh.length} already there. Removed ones are restored on /admin.`);
}

async function userCmd([sub, a, b, c]: string[]) {
	if (sub === "add" && a && b) return setUser(a, b, c);
	if (sub === "reset" && a) {
		const [u] = await sb<(DashUser & { clients: { slug: string } })[]>("GET", `dashboard_users?select=*,clients(slug)&username=eq.${encodeURIComponent(a.toLowerCase())}`);
		if (!u) throw new Error(`No user "${a}"`);
		return setUser(u.clients.slug, u.username, b);
	}
	if (sub === "remove" && a) {
		const rows = await sb<DashUser[]>("DELETE", `dashboard_users?username=eq.${encodeURIComponent(a.toLowerCase())}`);
		return console.log(rows.length ? `Removed ${a} (signed out everywhere).` : `No user "${a}"`);
	}
	if (sub === "list") {
		const users = await sb<(DashUser & { clients: { slug: string } })[]>("GET", `dashboard_users?select=*,clients!inner(slug)${a ? `&clients.slug=eq.${encodeURIComponent(a)}` : ""}&order=username`);
		for (const u of users) {
			const locked = u.locked_until && new Date(u.locked_until) > new Date() ? `  LOCKED until ${u.locked_until}` : "";
			console.log(`${u.username.padEnd(28)} client=${u.clients.slug.padEnd(24)} last_login=${u.last_login_at ?? "never"}${u.disabled ? "  DISABLED" : ""}${locked}`);
		}
		return users.length ? undefined : console.log("No users.");
	}
	throw new Error("Usage: user add <client> <username> [pw] | user reset <username> [pw] | user remove <username> | user list [client]");
}

/** Owner login for /admin; the password is printed once, only its bcrypt hash is stored. */
async function adminCmd([sub, a, b]: string[]) {
	if ((sub === "add" || sub === "reset") && a) {
		if (sub === "reset") {
			const [u] = await sb<{ username: string }[]>("GET", `admin_users?select=username&username=eq.${encodeURIComponent(a.toLowerCase())}`);
			if (!u) throw new Error(`No admin "${a}"`);
		}
		const password = b ?? randomPassword();
		await sb("POST", "rpc/upsert_admin_user", { p_username: a, p_password: password });
		return console.log(`Admin login:\n  URL:      ${DASHBOARD}/admin/\n  Username: ${a.toLowerCase()}\n  Password: ${password}\n(Shown once; only a hash is stored. Any existing admin sessions for this user were signed out.)`);
	}
	throw new Error("Usage: admin add <username> [pw] | admin reset <username> [pw]");
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of process.stdin) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

/** Read one line from the terminal without echoing it. */
function askHidden(question: string): Promise<string> {
	return new Promise((resolve) => {
		process.stdout.write(question);
		const stdin = process.stdin;
		let input = "";
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		const onData = (ch: string) => {
			for (const c of ch) {
				if (c === "\r" || c === "\n") {
					stdin.setRawMode(false);
					stdin.pause();
					stdin.off("data", onData);
					process.stdout.write("\n");
					return resolve(input);
				}
				if (c === "\u0003") { process.stdout.write("\n"); process.exit(130); }
				if (c === "\u007f") input = input.slice(0, -1);
				else input += c;
			}
		};
		stdin.on("data", onData);
	});
}

/** GitHub token Supabase uses to start workflow runs (stored in Supabase Vault, never in git). */
async function runnerCmd([sub]: string[]) {
	if (sub === "token") {
		// Asks for the token (hidden) instead of reading the clipboard, so a copied command
		// can't be saved by mistake; also accepts a piped token for scripts.
		const token = (process.stdin.isTTY ? await askHidden("Paste the GitHub token (input hidden), then press Enter: ") : await readStdin()).trim();
		if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(token)) {
			throw new Error(`That isn't a GitHub token (expected one line starting github_pat_; got ${token.length} characters${/\s/.test(token) ? " with spaces or line breaks" : ""}). Nothing was saved.`);
		}
		// Check it with GitHub before saving: it must see the workflow (repo access + Actions permission).
		const [cfg] = await sb<{ value: { repo: string; workflow: string } }[]>("GET", "settings?select=value&key=eq.github_dispatch");
		const repo = cfg?.value.repo ?? "product-punk/ai-scraping", wf = cfg?.value.workflow ?? "weekly-ai-visibility.yml";
		const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "ai-visibility-tracker" },
		});
		if (!res.ok) {
			const why = res.status === 401 ? "GitHub doesn't accept this token (expired or mistyped)"
				: res.status === 404 ? `the token can't see ${repo} (pick resource owner ${repo.split("/")[0]} and that repository)`
				: `GitHub answered HTTP ${res.status}`;
			throw new Error(`Not saved: ${why}.`);
		}
		await sb("POST", "rpc/set_github_dispatch_token", { p_token: token });
		return console.log(`Token checked with GitHub (it can see ${repo}) and saved in Supabase Vault.\nMake sure it has Actions: Read and write, or GitHub will refuse to start runs (HTTP 403).`);
	}
	if (sub === "status") {
		const s = await sb<{ token_set: boolean; dispatch: Record<string, string>; cron: { schedule: string; active: boolean } | null; recent: { slug: string; source: string; status: string; message: string | null; created_at: string }[] }>("POST", "rpc/runner_status", {});
		console.log(`GitHub token: ${s.token_set ? "set" : "NOT SET (node weekly-tracker/scripts/client.ts runner token)"}`);
		console.log(`Workflow: ${s.dispatch?.repo}/${s.dispatch?.workflow} @ ${s.dispatch?.ref}`);
		console.log(`Dispatcher (pg_cron): ${s.cron ? `${s.cron.schedule}${s.cron.active ? "" : " (inactive)"}` : "NOT FOUND"}`);
		for (const r of s.recent) console.log(`  ${r.created_at.slice(0, 16)}  ${r.slug.padEnd(24)} ${r.source.padEnd(7)} ${r.status}${r.message ? `: ${r.message}` : ""}`);
		return;
	}
	throw new Error("Usage: runner token (token on stdin) | runner status");
}

async function main() {
	env("SUPABASE_URL");
	if (cmd === "upsert" && arg) return upsert(arg);
	if (cmd === "list") return list();
	if ((cmd === "pause" || cmd === "resume") && arg) return setActive(arg, cmd === "resume");
	if (cmd === "weekly" && arg && ["on", "off"].includes(process.argv[4] ?? "")) return setActive(arg, process.argv[4] === "on");
	if (cmd === "aio" && arg && ["on", "off"].includes(process.argv[4] ?? "")) return setAio(arg, process.argv[4] === "on");
	if (cmd === "keywords") return keywordsCmd(process.argv.slice(3));
	if (cmd === "user") return userCmd(process.argv.slice(3));
	if (cmd === "global") return globalCmd(arg);
	if (cmd === "admin") return adminCmd(process.argv.slice(3));
	if (cmd === "runner") return runnerCmd(process.argv.slice(3));
	console.error("Usage: client.ts upsert <file.json> [--replace-prompts] | list | weekly <slug> on|off | aio <slug> on|off | keywords <slug> add <file>|list | user add <client> <username> [pw] | user reset <username> [pw] | user remove <username> | user list [client] | global on|off|status | admin add|reset <username> [pw] | runner token|status");
	process.exit(1);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
