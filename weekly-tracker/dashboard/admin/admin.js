// Admin page: every client's dashboard status, logins, last scrape and both weekly
// switches, plus a per-client view (#client=<slug>) to add/remove prompts and start an
// extra run (now or at a set time) when a client asks. The Monday scrape is unchanged. Data comes from security-definer RPCs gated by an admin
// session (migrations 20261129000000_admin.sql and 20261203000000_admin_runs.sql); the
// browser never sees table rows directly. Runs are started by Supabase, which calls the
// GitHub workflow; this page only creates the request and shows its status.

const COST = { chatgpt: 0.004, openai: 0.01, aio: 0.004, sentiment: 0.003 }; // same as scripts/run-weekly.ts
const SOURCES = { "chatgpt-scraped": "Live ChatGPT", "openai-api": "OpenAI API", "google-aio": "Google AI Overview" };
const aioCost = (n) => n * (COST.aio + COST.sentiment);
const REGIONS = { 2840: "US", 2826: "UK", 2124: "Canada", 2036: "Australia", 2356: "India", 2276: "Germany", 2250: "France", 2724: "Spain", 2372: "Ireland" };
const KEY = "aeo-admin-session";
const S = { q: "", weekly: "all", status: "all" };
let SESSION = null;
let DATA = null;
let CLIENT = null; // admin_client payload for the open client view
let POLL = null;

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const icon = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "-");
const fmtDateTime = (d) => (d ? new Date(d).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never");
const ago = (d) => {
	if (!d) return "";
	const days = Math.floor((Date.now() - new Date(d).getTime()) / 86400000);
	return days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
};
const store = {
	get: () => { try { return sessionStorage.getItem(KEY); } catch { return null; } },
	set: (v) => { try { v ? sessionStorage.setItem(KEY, v) : sessionStorage.removeItem(KEY); } catch {} },
};
const currentTheme = () => document.documentElement.dataset.theme || "dark";

async function rpc(fn, body) {
	const cfg = window.TRACKER_CONFIG || {};
	const res = await fetch(`${cfg.url}/rest/v1/rpc/${fn}`, {
		method: "POST",
		headers: { apikey: cfg.key, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
	const text = await res.text();
	return text ? JSON.parse(text) : null;
}

function toast(msg) {
	document.querySelector(".toast")?.remove();
	const t = document.createElement("div");
	t.className = "toast";
	t.setAttribute("role", "status");
	t.textContent = msg;
	document.body.appendChild(t);
	setTimeout(() => t.remove(), 2600);
}

// ---------- derived fields ----------
const costOf = (c) => {
	const answers = c.prompts * (c.include_openai ? 2 : 1);
	return c.prompts * (COST.chatgpt + (c.include_openai ? COST.openai : 0)) + answers * COST.sentiment;
};
function statusOf(c) {
	if (c.run && ACTIVE_RUN.has(c.run.status)) return { key: "running", label: RUN_LABEL[c.run.status], cls: "info" };
	const b = c.last_batch;
	if (!b) return { key: "never", label: "Never scraped", cls: "off" };
	const stale = !b.finished_at && Date.now() - new Date(b.started_at).getTime() > 3 * 3600000;
	if (b.runs_failed > 0 || stale) return { key: "failed", label: stale ? "Last run incomplete" : "Last run had failures", cls: "bad" };
	if (!c.active) return { key: "off", label: "Weekly off", cls: "off" };
	if (!DATA.global?.enabled) return { key: "paused", label: "Paused by global", cls: "warn" };
	return { key: "active", label: "Active weekly", cls: "good" };
}
const STATUS_OPTS = [["all", "All statuses"], ["running", "Run in progress"], ["active", "Active weekly"], ["paused", "Paused by global"], ["off", "Weekly off"], ["failed", "Last run had problems"], ["never", "Never scraped"]];

// ---------- runs and schedules ----------
const ACTIVE_RUN = new Set(["queued", "dispatched", "running"]);
const RUN_LABEL = { queued: "Queued", dispatched: "Sent to GitHub", running: "Running", done: "Done", failed: "Failed", skipped: "Skipped" };
const RUN_CLS = { queued: "info", dispatched: "info", running: "info", done: "good", failed: "bad", skipped: "off" };
const SOURCE_LABEL = { manual: "Run now", once: "Scheduled run" };
const KIND_LABEL = { chat: "ChatGPT", aio: "Google AI Overview" };
const myTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };
function nextMonday() {
	const d = new Date();
	const add = (8 - d.getUTCDay()) % 7 || 7;
	const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 6));
	if (d.getUTCDay() === 1 && d.getUTCHours() < 6) next.setUTCDate(next.getUTCDate() - 7);
	return next;
}
/** Next run for this client: the Monday scrape (when both switches are on) or an extra scheduled run. */
function nextRunText(c) {
	const monday = c.active && DATA.global?.enabled ? nextMonday().toISOString() : null;
	const times = [c.next_once, monday].filter(Boolean).sort();
	if (times.length) return { text: fmtDateTime(times[0]), sub: times[0] === c.next_once ? "extra run" : "Monday scrape" };
	return { text: "-", sub: c.active ? "Monday paused by global" : "weekly switched off" };
}
const ERRORS = {
	session: "Your session ended. Sign in again.", confirm: "Type the client's slug exactly to confirm.", status: "Unknown outreach status.", priority: "Priority must be P1, P2, P3 or auto.", relevant: "Target must be yes, no or auto.", note: "Notes can be at most 1000 characters.", client: "That client no longer exists.", busy: "A run for this client is already in progress.",
	no_prompts: "This client has no prompts to run.", empty: "Nothing to save: no prompts given.", too_long: "Prompts can be at most 500 characters.",
	too_many: "A client can have at most 500 active prompts.", last_prompt: "A client needs at least one active prompt.", keyword: "Keyword is too long.",
	run_at: "Pick a date and time.", past: "That time is in the past.", note: "Note is too long (300 characters max).",
	schedule: "That scheduled run has already started or was removed.", action: "Unknown action.",
	no_keywords: "This client has no AI Overview keywords to run.", logo_type: "Use a PNG, JPG, WebP, SVG, GIF or ICO image.", logo_missing: "The logo didn't reach storage. Try again.", logo_url: "The logo address isn't valid.",
	kw_too_long: "Keywords can be at most 200 characters.",
	kw_too_many: "A client can have at most 500 active keywords.",
};
const errText = (e) => ERRORS[e] || e;

// ---------- login ----------
function renderLogin(msg = "") {
	$("app").innerHTML = `<form class="card login" id="login" autocomplete="on">
		<h1>Tracker admin</h1><p>Owner access only. Client logins don't work here.</p>
		<label for="user">Username</label><input id="user" name="username" autocomplete="username" required autofocus>
		<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required>
		<button class="primary" type="submit" id="go">Sign in</button>
		<div class="err" id="err" role="alert">${esc(msg)}</div></form>`;
	$("login").addEventListener("submit", async (e) => {
		e.preventDefault();
		$("go").disabled = true;
		$("err").textContent = "";
		try {
			const res = await rpc("admin_login", { p_username: $("user").value, p_password: $("pw").value });
			if (res?.session) {
				SESSION = res.session;
				store.set(SESSION);
				return load();
			}
			$("err").textContent = res?.error === "locked" ? `Too many attempts. Try again after ${new Date(res.until).toLocaleTimeString()}.` : "Wrong username or password.";
		} catch (err) {
			$("err").textContent = `Couldn't sign in: ${err.message}`;
		}
		$("go").disabled = false;
	});
}

async function load() {
	try {
		const data = await rpc("admin_overview", { p_session: SESSION });
		if (!data || data.error) {
			SESSION = null;
			store.set(null);
			return renderLogin(data?.error === "session" ? "Your session ended. Sign in again." : "");
		}
		DATA = data;
		if (route()) return;
		render();
	} catch (err) {
		$("app").innerHTML = `<div class="card empty">Couldn't load: ${esc(err.message)}</div>`;
	}
}

// ---------- page ----------
function themeBtn() {
	const next = currentTheme() === "dark" ? "light" : "dark";
	const svg = next === "light"
		? icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>')
		: icon('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>');
	return `<button class="icon-btn" id="theme" type="button" aria-label="Switch to ${next} mode" title="Switch to ${next} mode">${svg}</button>`;
}

function render() {
	const clients = DATA.clients || [];
	const g = DATA.global || { enabled: false };
	const on = clients.filter((c) => c.active);
	const weeklyCost = on.reduce((a, c) => a + costOf(c), 0);
	const recent = clients.filter((c) => c.last_batch && Date.now() - new Date(c.last_batch.started_at).getTime() < 7 * 86400000).length;
	const problems = clients.filter((c) => statusOf(c).key === "failed").length;
	const q = S.q.trim().toLowerCase();
	const rows = clients.filter((c) =>
		(!q || [c.name, c.slug, c.domain, ...c.users.map((u) => u.username)].some((v) => String(v).toLowerCase().includes(q))) &&
		(S.weekly === "all" || (S.weekly === "on") === c.active) &&
		(S.status === "all" || statusOf(c).key === S.status));

	$("app").innerHTML = `
	<div class="topline"><h1>Tracker admin<small>signed in as ${esc(DATA.admin)}</small></h1>
		<div class="actions"><a class="btn solid add-client" href="#new">+ Add client</a><button class="icon-btn" id="refresh" type="button" title="Reload data">${icon('<path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/>')}<span>Refresh</span></button>${themeBtn()}
		<button class="icon-btn" id="logout" type="button" aria-label="Sign out" title="Sign out">${icon('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>')}</button></div></div>

	<div class="grid">
		<div class="card c12 global">
			<div><h2>Weekly scraping (all clients)</h2>
				<p>${g.enabled ? "On: every Monday 06:00 UTC, clients switched on below are scraped." : "Off: the Monday run stops before any API call. Clients' own switches are kept. Extra runs from a client's page still work."}
				${g.updated_at ? ` Last changed ${esc(fmtDateTime(g.updated_at))} by ${esc(g.updated_by || "?")}.` : ""}</p>
				<p>${on.length} client${on.length === 1 ? "" : "s"} switched on · about <b>$${weeklyCost.toFixed(2)}</b> per Monday${g.enabled ? "" : " once this is on"}.</p></div>
			<label class="switch big"><input type="checkbox" id="global" ${g.enabled ? "checked" : ""} aria-label="Weekly scraping for all clients"><span class="track"></span><b>${g.enabled ? "On" : "Off"}</b></label>
		</div>
		<div class="card kpi c3"><h3>Clients</h3><div class="val">${clients.length}</div><div class="sub">${clients.reduce((a, c) => a + c.users.length, 0)} dashboard logins</div></div>
		<div class="card kpi c3"><h3>Weekly switched on</h3><div class="val">${on.length}</div><div class="sub">${g.enabled ? "running on Mondays" : "waiting for the global switch"}</div></div>
		<div class="card kpi c3"><h3>Scraped in last 7 days</h3><div class="val">${recent}</div><div class="sub">of ${clients.length} clients</div></div>
		<div class="card kpi c3"><h3>Needs attention</h3><div class="val">${problems}</div><div class="sub">last run failed or incomplete</div></div>
	</div>

	<div class="card">
		<div class="filters">
			<input type="search" id="q" placeholder="Search client, domain or username" value="${esc(S.q)}" aria-label="Search">
			<select id="f-weekly" aria-label="Weekly switch">${[["all", "Weekly: all"], ["on", "Weekly: on"], ["off", "Weekly: off"]].map(([k, v]) => `<option value="${k}" ${S.weekly === k ? "selected" : ""}>${v}</option>`).join("")}</select>
			<select id="f-status" aria-label="Status">${STATUS_OPTS.map(([k, v]) => `<option value="${k}" ${S.status === k ? "selected" : ""}>${v}</option>`).join("")}</select>
			<span class="count">${rows.length} of ${clients.length}</span>
		</div>
		<div class="scroll"><table>
			<thead><tr><th>Client</th><th>Status</th><th>Dashboard logins</th><th>Last scrape</th><th>Next run</th><th class="num">Prompts</th><th class="num">AIO keywords</th><th class="num">Competitors</th><th>Sources</th><th class="num">$/run</th><th>Weekly</th></tr></thead>
			<tbody>${rows.map(rowHtml).join("") || `<tr><td colspan="11" class="empty">No clients match these filters.</td></tr>`}</tbody>
		</table></div>
		<div class="note">Passwords can't be shown: only a one-way hash of each password is stored. Use "Reset" to issue a new password; it is shown once and signs that user out everywhere.</div>
	</div>

	<div class="grid" style="margin-top:16px"><div class="card c12"><h3 style="margin:0 0 8px;font-size:14px">Recent weekly switch changes</h3>
		${(DATA.toggles || []).length ? `<ul class="log">${DATA.toggles.map((t) => `<li><time>${esc(fmtDateTime(t.created_at))}</time><span><b>${esc(t.name)}</b> switched ${t.enabled ? "on" : "off"} by ${esc(t.username)}</span></li>`).join("")}</ul>` : `<div class="muted">No changes yet.</div>`}
	</div></div>`;
	bind();
}

function rowHtml(c) {
	const st = statusOf(c);
	const b = c.last_batch;
	const users = c.users.length
		? c.users.map((u) => {
			const locked = u.locked_until && new Date(u.locked_until) > new Date();
			return `<div class="user"><code>${esc(u.username)}</code>${u.disabled ? '<span class="pill off">Disabled</span>' : ""}${locked ? '<span class="pill warn">Locked</span>' : ""}
				<span class="muted">last sign-in ${esc(fmtDateTime(u.last_login_at))}</span>
				<button class="linkbtn" type="button" data-reset="${esc(u.username)}">Reset</button></div>`;
		}).join("")
		: `<span class="muted">No login</span>`;
	const last = b
		? `${esc(fmtDate(b.started_at))}<div class="muted">${esc(ago(b.started_at))} · ${b.runs_saved}/${b.runs_expected} answers${b.runs_failed ? ` · <span style="color:var(--bad)">${b.runs_failed} failed</span>` : ""} · ${esc(b.trigger)}</div>`
		: `<span class="muted">-</span>`;
	const sources = (c.sources || []).map((s) => SOURCES[s] || s).join(", ") || "-";
	const nx = nextRunText(c);
	return `<tr>
		<td class="name"><a class="client-link" href="#client=${encodeURIComponent(c.slug)}"><b>${esc(c.name)}</b></a><span class="muted">${esc(c.slug)} · ${esc(c.domain)} · ${esc(REGIONS[c.location_code] || c.location_code)} · since ${esc(fmtDate(c.created_at))}</span>
			<a class="btn sm" href="#client=${encodeURIComponent(c.slug)}">Prompts and extra runs</a></td>
		<td><span class="pill ${st.cls}">${esc(st.label)}</span>${c.last_toggle ? `<div class="muted">${c.last_toggle.enabled ? "on" : "off"} by ${esc(c.last_toggle.username)}, ${esc(ago(c.last_toggle.created_at))}</div>` : ""}</td>
		<td>${users}</td>
		<td>${last}</td>
		<td>${esc(nx.text)}<div class="muted">${esc(nx.sub)}</div></td>
		<td class="num">${c.prompts}${c.archived ? `<div class="muted">${c.archived} removed</div>` : ""}</td>
		<td class="num">${c.aio_keywords ?? 0}<div class="muted">Monday ${c.aio_active ? "on" : "off"}</div></td>
		<td class="num">${c.competitors}</td>
		<td>${esc(sources)}</td>
		<td class="num">${costOf(c).toFixed(2)}</td>
		<td><label class="switch"><input type="checkbox" data-weekly="${esc(c.slug)}" ${c.active ? "checked" : ""} aria-label="Weekly scraping for ${esc(c.name)}"><span class="track"></span></label></td>
	</tr>`;
}

function showPassword(username, password) {
	const m = document.createElement("div");
	m.className = "modal";
	m.innerHTML = `<div class="card" role="dialog" aria-modal="true" aria-labelledby="pw-title">
		<h2 id="pw-title">New password for ${esc(username)}</h2>
		<div class="muted">Shown once. Send it separately from the username. Their old sessions were signed out.</div>
		<div class="pwbox"><input id="newpw" readonly value="${esc(password)}" aria-label="New password"><button class="btn" type="button" id="copy">Copy</button></div>
		<div class="row-end"><button class="btn solid" type="button" id="done">Done</button></div></div>`;
	document.body.appendChild(m);
	const close = () => m.remove();
	m.querySelector("#copy").addEventListener("click", async () => {
		try { await navigator.clipboard.writeText(password); toast("Password copied"); }
		catch { m.querySelector("#newpw").select(); toast("Select and copy the password"); }
	});
	m.querySelector("#done").addEventListener("click", close);
	m.addEventListener("click", (e) => { if (e.target === m) close(); });
	m.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
	m.querySelector("#done").focus();
}

function confirmBox(text, okLabel) {
	return new Promise((resolve) => {
		const m = document.createElement("div");
		m.className = "modal";
		m.innerHTML = `<div class="card" role="dialog" aria-modal="true"><h2>${esc(text)}</h2>
			<div class="row-end"><button class="btn" type="button" id="no">Cancel</button><button class="btn solid" type="button" id="yes">${esc(okLabel)}</button></div></div>`;
		document.body.appendChild(m);
		const done = (v) => { m.remove(); resolve(v); };
		m.querySelector("#no").addEventListener("click", () => done(false));
		m.querySelector("#yes").addEventListener("click", () => done(true));
		m.addEventListener("keydown", (e) => { if (e.key === "Escape") done(false); });
		m.querySelector("#yes").focus();
	});
}

function bind() {
	$("theme").addEventListener("click", () => {
		const next = currentTheme() === "dark" ? "light" : "dark";
		document.documentElement.dataset.theme = next;
		try { localStorage.setItem("aeo-dash-theme", next); } catch {}
		render();
	});
	$("refresh").addEventListener("click", load);
	$("logout").addEventListener("click", async () => {
		try { await rpc("admin_logout", { p_session: SESSION }); } catch {}
		SESSION = null;
		store.set(null);
		renderLogin();
	});
	$("q").addEventListener("input", (e) => {
		S.q = e.target.value;
		const pos = e.target.selectionStart;
		render();
		$("q").focus();
		$("q").setSelectionRange(pos, pos);
	});
	$("f-weekly").addEventListener("change", (e) => { S.weekly = e.target.value; render(); });
	$("f-status").addEventListener("change", (e) => { S.status = e.target.value; render(); });

	$("global").addEventListener("change", async (e) => {
		const want = e.target.checked;
		e.target.checked = !want;
		const on = DATA.clients.filter((c) => c.active);
		const cost = on.reduce((a, c) => a + costOf(c), 0);
		const ok = await confirmBox(want
			? `Turn weekly scraping ON? ${on.length} client${on.length === 1 ? "" : "s"} will be scraped every Monday (about $${cost.toFixed(2)} each week).`
			: "Turn weekly scraping OFF for everyone? Clients' own switches are kept.", want ? "Turn on" : "Turn off");
		if (!ok) return;
		const res = await rpc("admin_set_global", { p_session: SESSION, p_enabled: want }).catch((err) => ({ error: err.message }));
		if (res?.error) return res.error === "session" ? renderLogin("Your session ended. Sign in again.") : toast(`Couldn't change it: ${res.error}`);
		toast(`Weekly scraping ${want ? "on" : "off"} for all clients`);
		load();
	});
	document.querySelectorAll("[data-weekly]").forEach((el) => el.addEventListener("change", async () => {
		const slug = el.dataset.weekly, want = el.checked;
		el.disabled = true;
		const res = await rpc("admin_set_client_weekly", { p_session: SESSION, p_slug: slug, p_enabled: want }).catch((err) => ({ error: err.message }));
		if (res?.error) {
			el.checked = !want;
			el.disabled = false;
			return res.error === "session" ? renderLogin("Your session ended. Sign in again.") : toast(`Couldn't change it: ${res.error}`);
		}
		toast(`${slug}: weekly ${want ? "on" : "off"}`);
		load();
	}));
	document.querySelectorAll("[data-reset]").forEach((el) => el.addEventListener("click", async () => {
		const username = el.dataset.reset;
		const ok = await confirmBox(`Reset the password for ${username}? Their current password stops working and they are signed out.`, "Reset password");
		if (!ok) return;
		const res = await rpc("admin_reset_password", { p_session: SESSION, p_username: username }).catch((err) => ({ error: err.message }));
		if (res?.error) return res.error === "session" ? renderLogin("Your session ended. Sign in again.") : toast(`Couldn't reset: ${res.error}`);
		showPassword(res.username, res.password);
		load();
	}));
}

// ---------- client view (#client=<slug>): prompts, Run now, schedules ----------
const routeSlug = () => { const m = location.hash.match(/^#client=([^&]+)/); return m ? decodeURIComponent(m[1]) : null; };
/** #client=<slug> → client page, #new → add a client, #edit=<slug> → edit details (client-form.js). */
function route() {
	const slug = routeSlug();
	if (slug) { openClient(slug); return true; }
	if (location.hash === "#new") { openClientForm(null); return true; }
	const m = location.hash.match(/^#edit=([^&]+)/);
	if (m) { openClientForm(decodeURIComponent(m[1])); return true; }
	return false;
}
const CV = { q: "", sel: new Set(), edit: null, showRemoved: false };
// Google AI Overview keywords section: search, selection, removed list.
const KV = { q: "", sel: new Set(), showRemoved: false };
// Sheets being added on the client page, per list: { up, book, scan } (upload.js, sheet.js).
const SHEETS = { prompts: null, keywords: null };
// Outreach section state: view = "relevance" | "all" | a category name.
const OV = { view: "relevance", q: "", sel: new Set() };
// Citations export: which batches, which category, cited only or also search results.
const XV = { scope: "latest", cat: "", source: "cited", busy: false };

// CSV download helpers (Excel-friendly: BOM, quoted cells, formula-like cells neutralised).
const TWO_LEVEL = new Set(["co.uk", "gov.uk", "ac.uk", "org.uk", "com.au", "net.au", "org.au", "gov.au", "edu.au", "com.sg", "gov.sg", "edu.sg", "co.in", "ac.in", "edu.in", "gov.in", "org.in", "net.in", "res.in", "nic.in", "co.nz", "govt.nz", "com.br", "gov.br", "co.jp", "ac.jp", "go.jp"]);
function baseDomain(d) {
	const parts = String(d || "").toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
	if (parts.length <= 2) return parts.join(".");
	const last2 = parts.slice(-2).join(".");
	return TWO_LEVEL.has(last2) ? parts.slice(-3).join(".") : last2;
}
function csvCell(v) {
	let t = v == null ? "" : String(v);
	if (/^[=+\-@\t\r]/.test(t) && !/^[+\-][\d.,]+ ?(?:%|pts?)?$/.test(t)) t = "'" + t; // plain signed numbers ("-24 pts") stay as they are
	return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}
function downloadCsv(name, header, rows) {
	const text = "\ufeff" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
	const a = document.createElement("a");
	a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
	a.download = name;
	document.body.appendChild(a);
	a.click();
	setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const fileDate = () => new Date().toISOString().slice(0, 10);
const slugPart = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

async function call(fn, body) {
	const res = await rpc(fn, { p_session: SESSION, ...body }).catch((err) => ({ error: err.message }));
	if (res?.error === "session") { SESSION = null; store.set(null); renderLogin(ERRORS.session); return null; }
	return res;
}

async function openClient(slug, { quiet = false } = {}) {
	if (!quiet) $("app").innerHTML = `<div class="card empty">Loading…</div>`;
	const [res, out] = await Promise.all([call("admin_client", { p_slug: slug }), call("admin_outreach", { p_slug: slug })]);
	if (!res) return;
	if (res.error) { toast(errText(res.error)); location.hash = ""; return; }
	if (CLIENT?.client.slug !== slug) {
		Object.assign(CV, { q: "", sel: new Set(), edit: null, showRemoved: false });
		Object.assign(KV, { q: "", sel: new Set(), showRemoved: false, note: "" });
		Object.assign(SHEETS, { prompts: null, keywords: null });
		Object.assign(OV, { view: "relevance", q: "", sel: new Set() });
		Object.assign(XV, { scope: "latest", cat: "", source: "cited", busy: false });
	}
	CLIENT = res;
	// Older databases without the outreach migration answer with an error: the section just hides.
	CLIENT.outreach = out && !out.error ? out.sites || [] : null;
	CLIENT.outreachVisible = !!out?.visible;
	renderClient();
	// Refresh while a run is in progress so its status moves on by itself.
	clearTimeout(POLL);
	if (CLIENT.requests.some((r) => ACTIVE_RUN.has(r.status))) POLL = setTimeout(() => routeSlug() === slug && openClient(slug, { quiet: true }), 15000);
}

function scheduleForm() {
	const e = CV.edit || {};
	const local = (iso) => { if (!iso) return ""; const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
	return `<form id="sched-form" class="sched-form">
		<label class="fld">Date and time (your time, ${esc(myTz())})<input type="datetime-local" id="s-at" value="${esc(local(e.run_at))}" required></label>
		<label class="fld grow">Note (optional)<input id="s-note" maxlength="300" value="${esc(e.note || "")}" placeholder="e.g. client wants fresh numbers before their board meeting"></label>
		<div class="form-actions">${e.id ? `<button type="button" class="btn" id="s-cancel">Cancel</button>` : ""}<button type="submit" class="btn">${e.id ? "Save time" : "Schedule run"}</button></div>
	</form>`;
}

function renderClient() {
	const { client: c, schedules, requests, log } = CLIENT;
	const ov = (DATA.clients || []).find((x) => x.slug === c.slug) || {};
	const cost = costOf({ prompts: c.prompts.length, include_openai: c.include_openai });
	const active = requests.find((r) => ACTIVE_RUN.has(r.status));
	const q = CV.q.trim().toLowerCase();
	const shown = c.prompts.filter((p) => !q || p.toLowerCase().includes(q) || String(c.keywords[p] || "").toLowerCase().includes(q));
	const weeklyNote = !c.active ? "This client's weekly switch is off, so the Monday scrape skips them." : !CLIENT.global ? "The Monday scrape is paused for all clients (global switch)." : `Included in the Monday scrape (next ${fmtDateTime(nextMonday())}).`;

	// The page is rebuilt on every change and while a run is polled: keep text that isn't added yet.
	const drafts = ["add-text", "add-kw", "k-text"].map((id) => [id, $(id)?.value || ""]);
	if (KW_RETRY?.slug === c.slug) { KV.note = KW_RETRY.why; drafts[2][1] ||= KW_RETRY.text; KW_RETRY = null; }
	$("app").innerHTML = `
	<div class="topline"><h1><a href="#" class="back" aria-label="Back to all clients">${icon('<path d="M15 18l-6-6 6-6"/>')}</a>${esc(c.name)}<small>${esc(c.domain)}</small></h1>
		<div class="actions"><a class="btn" href="#edit=${encodeURIComponent(c.slug)}">Edit details</a><button class="icon-btn" id="refresh" type="button" title="Reload">${icon('<path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/>')}<span>Refresh</span></button>${themeBtn()}</div></div>

	<div class="grid">
		<div class="card c12 global">
<div><h2>Extra run · ChatGPT</h2>
				<p>For a client's request, on top of the Monday scrape. Scrapes all ${c.prompts.length} active prompts${c.include_openai ? " in live ChatGPT and the OpenAI API" : " in live ChatGPT"}, scores sentiment and updates the client's dashboard as a normal scrape. Runs even when weekly scraping is off. About <b>$${cost.toFixed(2)}</b> per run.</p>
				${active ? `<p class="live"><span class="pill ${RUN_CLS[active.status]}">${RUN_LABEL[active.status]}</span> requested ${esc(fmtDateTime(active.created_at))} by ${esc(active.requested_by)}${active.gh_run_url ? ` · <a href="${esc(active.gh_run_url)}" target="_blank" rel="noopener">GitHub log</a>` : ""}. This page refreshes by itself.</p>` : ""}</div>
			<button class="btn solid big" id="run-now" type="button" ${active ? "disabled" : ""}>${active ? "Run in progress" : "Run now"}</button>
		</div>
	</div>

	<div class="grid">
		<div class="card c12">
			<div class="sec-title"><h2>Schedule an extra run</h2>
				<label class="switch"><input type="checkbox" id="c-weekly" ${c.active ? "checked" : ""} aria-label="Monday scrape for ${esc(c.name)}"><span class="track"></span><span>Monday scrape</span></label></div>
			<p class="muted">${esc(weeklyNote)} Need a run at a set time instead of now? Pick it here; it starts within 5 minutes of that time.</p>
			${schedules.length ? `<div class="scroll"><table>
				<thead><tr><th>Runs at (your time)</th><th>Note</th><th>Added by</th><th></th></tr></thead>
				<tbody>${schedules.map((s) => `<tr>
					<td>${esc(fmtDateTime(s.run_at))}</td>
					<td>${esc(s.note || "")}</td>
					<td class="muted">${esc(s.created_by)}</td>
					<td class="row-btns"><button class="linkbtn" type="button" data-sched-edit="${esc(s.id)}">Change time</button><button class="linkbtn danger" type="button" data-sched-del="${esc(s.id)}">Cancel run</button></td>
				</tr>`).join("")}</tbody>
			</table></div>` : ""}
			${scheduleForm()}
		</div>
	</div>

	<div class="grid">
		<div class="card c12">
			<div class="sec-title"><h2>Prompts <span class="muted">${c.prompts.length} active${c.archived_prompts.length ? ` · ${c.archived_prompts.length} removed` : ""}</span></h2></div>
			<p class="muted">Changes apply from the next run. Removing a prompt stops it being scraped; its past answers stay on the dashboard and you can restore it. A prompt's wording is how answers are matched, so to reword one, remove it and add the new wording.</p>
			<form id="add-form" class="add-form">
				<label class="fld grow">Add prompts (one per line)<textarea id="add-text" rows="3" placeholder="Which solicitors in Riverton handle conveyancing?"></textarea></label>
				<label class="fld">Keyword (optional)<input id="add-kw" maxlength="120" placeholder="e.g. conveyancing solicitor riverton"></label>
				<div class="form-actions"><button type="submit" class="btn solid">Add prompts</button></div>
			</form>
			<div id="sheet-prompts" class="sheet-zone"></div>
			<div class="filters">
				<input type="search" id="p-q" placeholder="Search prompts or keywords" value="${esc(CV.q)}" aria-label="Search prompts">
				<span class="count">${shown.length} of ${c.prompts.length}</span>
				<button class="btn" type="button" id="p-remove" ${CV.sel.size ? "" : "disabled"}>Remove selected (${CV.sel.size})</button>
			</div>
			<div class="scroll"><table class="prompts">
				<thead><tr><th class="chk"><input type="checkbox" id="p-all" aria-label="Select all shown" ${shown.length && shown.every((p) => CV.sel.has(p)) ? "checked" : ""}></th><th>#</th><th>Prompt</th><th>Keyword</th><th></th></tr></thead>
				<tbody>${shown.map((p) => `<tr>
					<td class="chk"><input type="checkbox" data-sel="${esc(p)}" ${CV.sel.has(p) ? "checked" : ""} aria-label="Select prompt"></td>
					<td class="num muted">${c.prompts.indexOf(p) + 1}</td>
					<td>${esc(p)}</td>
					<td class="muted">${esc(c.keywords[p] || "")}</td>
					<td><button class="linkbtn danger" type="button" data-remove="${esc(p)}">Remove</button></td></tr>`).join("") || `<tr><td colspan="5" class="empty">No prompts match.</td></tr>`}</tbody>
			</table></div>
			${c.archived_prompts.length ? `<button class="linkbtn" type="button" id="toggle-removed" aria-expanded="${CV.showRemoved}">${CV.showRemoved ? "Hide" : "Show"} removed prompts (${c.archived_prompts.length})</button>
				${CV.showRemoved ? `<div class="scroll"><table class="prompts removed"><tbody>${c.archived_prompts.map((p) => `<tr><td>${esc(p)}</td><td class="muted">${esc(c.keywords[p] || "")}</td>
					<td class="row-btns"><button class="linkbtn" type="button" data-restore="${esc(p)}">Restore</button><button class="linkbtn danger" type="button" data-forget="${esc(p)}">Delete for good</button></td></tr>`).join("")}</tbody></table></div>` : ""}` : ""}
		</div>
	</div>

	${keywordsCard(active)}
	${outreachCard()}
	${exportCard()}

	<div class="grid">
		<div class="card c8">
			<h2 class="card-h">Recent runs</h2>
			<div class="scroll"><table>
				<thead><tr><th>Requested</th><th>How</th><th>Status</th><th>Result</th></tr></thead>
				<tbody>${requests.map((r) => `<tr>
					<td>${esc(fmtDateTime(r.created_at))}<div class="muted">${esc(r.requested_by)}</div></td>
						<td>${esc(SOURCE_LABEL[r.source] || r.source)}<div class="muted">${esc(KIND_LABEL[r.kind || "chat"])}</div></td>
					<td><span class="pill ${RUN_CLS[r.status]}">${RUN_LABEL[r.status] || esc(r.status)}</span></td>
					<td>${esc(r.message || (r.runs_expected ? `${r.runs_saved} of ${r.runs_expected} answers` : ""))}${r.gh_run_url ? ` <a href="${esc(r.gh_run_url)}" target="_blank" rel="noopener">GitHub log</a>` : ""}</td></tr>`).join("") || `<tr><td colspan="4" class="empty">No runs requested from here yet. Last scrape: ${esc(ov.last_batch ? fmtDateTime(ov.last_batch.started_at) : "never")}.</td></tr>`}</tbody>
			</table></div>
		</div>
		<div class="card c4">
			<h2 class="card-h">Changes</h2>
			${log.length ? `<ul class="log">${log.map((l) => `<li><time>${esc(fmtDateTime(l.created_at))}</time><span><b>${esc(l.admin)}</b> ${esc(logText(l))}</span></li>`).join("")}</ul>` : `<div class="muted">No changes yet.</div>`}
		</div>
	</div>`;
	for (const [id, v] of drafts) $(id).value = v;
	bindClient();
}

// ---------- Google AI Overview keywords (admin_keywords / admin_set_client_aio) ----------
const kwText = (k) => (typeof k === "string" ? k : k.keyword);
function keywordsShown() {
	const q = KV.q.trim().toLowerCase();
	return (CLIENT.client.aio_keywords || []).filter((k) => !q || kwText(k).toLowerCase().includes(q));
}
// Whether Google showed an AI Overview for the keyword on its latest check.
function triggersCell(k) {
	if (k.aio_shown == null) return `<span class="muted">Not checked yet</span>`;
	return `<span class="pill ${k.aio_shown ? "good" : "off"}">${k.aio_shown ? "Yes" : "No"}</span><div class="muted small">${esc(fmtDateTime(k.checked_at))}</div>`;
}
function keywordsCard(active) {
	const c = CLIENT.client;
	const all = c.aio_keywords || [], removed = c.archived_aio_keywords || [];
	const shown = keywordsShown();
	const checked = all.filter((k) => k.aio_shown != null), triggering = checked.filter((k) => k.aio_shown).length;
	const mondayNote = !c.aio_active ? "Monday AI Overview scrape is off for this client." : !CLIENT.global ? "Monday scrape is paused for all clients (global switch)." : `Included in the Monday scrape (next ${fmtDateTime(nextMonday())}).`;
	return `<div class="grid"><div class="card c12">
		<div class="sec-title"><h2>Google AI Overview keywords <span class="muted">${all.length} active${removed.length ? ` · ${removed.length} removed` : ""}${checked.length ? ` · ${triggering} of ${checked.length} trigger an AI Overview` : ""}</span></h2>
			<label class="switch"><input type="checkbox" id="k-aio" ${c.aio_active ? "checked" : ""} aria-label="Monday AI Overview scrape for ${esc(c.name)}"><span class="track"></span><span>Monday AI Overview</span></label></div>
		<p class="muted">Keywords as people type them into Google. Each run checks every keyword in ${esc(REGIONS[c.location_code] || c.location_code)}: whether Google shows an AI Overview, whether ${esc(c.name)} is named or cited in it, and ${esc(c.name)}'s organic rank. ${esc(mondayNote)}</p>
		<div class="kw-run"><button class="btn solid" id="k-run" type="button" ${active || !all.length ? "disabled" : ""}>${active ? "Run in progress" : "Run AI Overview now"}</button>
			<span class="muted">All ${all.length} keywords, about <b>$${aioCost(all.length).toFixed(2)}</b>. Runs even when the Monday switches are off.</span></div>
		${KV.note ? `<div class="up-err" role="alert" id="k-note">${esc(KV.note)}</div>` : ""}
		<form id="k-form" class="add-form">
			<label class="fld grow">Add keywords (one per line)<textarea id="k-text" rows="3" placeholder="conveyancing solicitor riverton"></textarea></label>
			<div class="form-actions"><button type="submit" class="btn solid">Add keywords</button></div>
		</form>
		<div id="sheet-keywords" class="sheet-zone"></div>
		<div class="filters">
			<input type="search" id="k-q" placeholder="Search keywords" value="${esc(KV.q)}" aria-label="Search keywords">
			<span class="count">${shown.length} of ${all.length}</span>
			<button class="btn" type="button" id="k-remove" ${KV.sel.size ? "" : "disabled"}>Remove selected (${KV.sel.size})</button>
		</div>
		<div class="scroll"><table class="prompts">
			<thead><tr><th class="chk"><input type="checkbox" id="k-all" aria-label="Select all shown" ${shown.length && shown.every((k) => KV.sel.has(kwText(k))) ? "checked" : ""}></th><th>#</th><th>Keyword</th><th title="Whether Google showed an AI Overview for this keyword on its latest check">Triggers AI Overview</th><th></th></tr></thead>
			<tbody>${shown.map((k) => `<tr>
				<td class="chk"><input type="checkbox" data-ksel="${esc(kwText(k))}" ${KV.sel.has(kwText(k)) ? "checked" : ""} aria-label="Select keyword"></td>
				<td class="num muted">${all.indexOf(k) + 1}</td>
				<td>${esc(kwText(k))}</td>
				<td>${triggersCell(k)}</td>
				<td><button class="linkbtn danger" type="button" data-kremove="${esc(kwText(k))}">Remove</button></td></tr>`).join("") || `<tr><td colspan="5" class="empty">${all.length ? "No keywords match." : "No keywords yet. Add them above or upload a sheet."}</td></tr>`}</tbody>
		</table></div>
		${removed.length ? `<button class="linkbtn" type="button" id="k-toggle-removed" aria-expanded="${KV.showRemoved}">${KV.showRemoved ? "Hide" : "Show"} removed keywords (${removed.length})</button>
			${KV.showRemoved ? `<div class="scroll"><table class="prompts removed"><tbody>${removed.map((k) => `<tr><td>${esc(k)}</td>
				<td class="row-btns"><button class="linkbtn" type="button" data-krestore="${esc(k)}">Restore</button><button class="linkbtn danger" type="button" data-kforget="${esc(k)}">Delete for good</button></td></tr>`).join("")}</tbody></table></div>` : ""}` : ""}
	</div></div>`;
}

// ---------- adding prompts or keywords from a sheet ----------
/** Why a row of the sheet isn't new for this client ("" when it is). */
function sheetStatus(kind, text) {
	const c = CLIENT.client, k = text.toLowerCase();
	const [now, removed] = kind === "prompts" ? [c.prompts, c.archived_prompts] : [(c.aio_keywords || []).map(kwText), c.archived_aio_keywords || []];
	if (now.some((x) => x.toLowerCase() === k)) return "Already tracked";
	return removed.some((x) => x.toLowerCase() === k) ? "Removed earlier; restore it below" : "";
}
function paintSheet(kind) {
	const box = $(`sheet-${kind}`), s = SHEETS[kind], id = `sheet-${kind}`;
	if (!box) return;
	const fresh = s?.scan ? s.scan.items.filter((x) => !sheetStatus(kind, x.text)) : [];
	const one = kind === "prompts" ? "prompt" : "keyword";
	box.innerHTML = `${uploadHtml(id, s?.up, { label: `Or upload a sheet of ${kind}`, hint: kind === "prompts" ? "The prompt workbook, or any sheet with a Prompt column (.xlsx, .xls, .csv, .txt)" : "Any sheet with a Keyword column (.xlsx, .xls, .csv, .txt)", accept: SHEET_ACCEPT })}
		${s?.scan && s.up.state !== "busy" ? `${reviewHtml(s.scan, (t) => sheetStatus(kind, t))}
			${s.error ? `<div class="up-err" role="alert">${esc(s.error)}</div>` : ""}
			<div class="row-end"><button class="btn" type="button" data-sheet-cancel>Cancel</button><button class="btn solid" type="button" data-sheet-add ${fresh.length && !s.saving ? "" : "disabled"}>${s.saving ? `<span class="spin"></span>Adding ${plural(fresh.length, one)}…` : s.error ? "Try again" : fresh.length ? `Add ${plural(fresh.length, one)}` : "Nothing new to add"}</button></div>` : ""}`;
	const clear = () => { SHEETS[kind] = null; paintSheet(kind); };
	bindUpload(box, id, (file) => readSheet(kind, file), clear);
	if (s?.scan) bindReview(box, s.book, s.scan, (scan) => { Object.assign(s, { scan, error: "" }); Object.assign(s.up, { summary: sheetSummary(kind, scan), warn: !scan.items.length }); paintSheet(kind); });
	box.querySelector("[data-sheet-cancel]")?.addEventListener("click", clear);
	box.querySelector("[data-sheet-add]")?.addEventListener("click", () => addFromSheet(kind, fresh));
}
const sheetSummary = (kind, scan) => (scan.items.length ? `Read. Check the list, then add the new ${kind}; nothing is saved yet.` : "Read, but nothing could be taken from it.");
async function readSheet(kind, file) {
	const s = (SHEETS[kind] = { up: null, book: null, scan: null });
	const book = await openWithProgress(file, (up) => { s.up = up; if (SHEETS[kind] === s) paintSheet(kind); });
	if (!book || SHEETS[kind] !== s) return;
	const scan = scanList(book, kind);
	Object.assign(s, { book, scan, up: { state: "done", warn: !scan.items.length, name: file.name, size: file.size, summary: sheetSummary(kind, scan) } });
	paintSheet(kind);
}
async function addFromSheet(kind, fresh) {
	const s = SHEETS[kind], slug = CLIENT.client.slug, texts = fresh.map((x) => x.text);
	Object.assign(s, { saving: true, error: "" });
	paintSheet(kind);
	let res;
	if (kind === "prompts") {
		const tags = promptTags(s.book, { items: fresh });
		res = await call("admin_prompts", { p_slug: slug, p_action: "add", p_prompts: texts, p_keyword: null, p_tags: tags });
	} else res = await call("admin_keywords", { p_slug: slug, p_action: "add", p_keywords: texts });
	if (!res) return;
	s.saving = false;
	if (res.error) {
		s.error = `Nothing was added: ${/PGRST202|Could not find the function/.test(res.error) ? "the database isn't ready for sheets of prompts yet (migration 20261222000000_admin_uploads.sql)." : errText(res.error)}`;
		if (SHEETS[kind] === s) paintSheet(kind);
		return;
	}
	const done = (res.added?.length || 0) + (res.restored?.length || 0);
	toast(`${plural(done, kind === "prompts" ? "prompt" : "keyword")} added${res.skipped?.length ? `, ${res.skipped.length} already there` : ""}`);
	if (SHEETS[kind] === s) SHEETS[kind] = null;
	if (routeSlug() === slug) openClient(slug, { quiet: true });
}

async function keywordAction(action, keywords) {
	const res = await call("admin_keywords", { p_slug: CLIENT.client.slug, p_action: action, p_keywords: keywords });
	if (!res) return;
	if (res.error) return toast(errText(res.error));
	const parts = [];
	if (res.added?.length) parts.push(`${res.added.length} added`);
	if (res.restored?.length) parts.push(`${res.restored.length} restored`);
	if (res.changed?.length) parts.push(`${res.changed.length} ${{ archive: "removed", restore: "restored", forget: "deleted" }[action] || "changed"}`);
	if (res.skipped?.length) parts.push(`${res.skipped.length} already there`);
	toast(parts.join(", ") || "No change");
	KV.sel.clear();
	if (action === "add") { $("k-text").value = ""; KV.note = ""; }
	openClient(CLIENT.client.slug, { quiet: true });
}

function bindKeywords() {
	const slug = CLIENT.client.slug;
	const all = document.querySelectorAll.bind(document);
	$("k-aio").addEventListener("change", async (e) => {
		const want = e.target.checked, n = (CLIENT.client.aio_keywords || []).length;
		if (want && !(await confirmBox(`Include ${CLIENT.client.name}'s ${n} keywords in the Monday AI Overview scrape? About $${aioCost(n).toFixed(2)} each week.`, "Turn on"))) { e.target.checked = false; return; }
		e.target.disabled = true;
		const res = await call("admin_set_client_aio", { p_slug: slug, p_enabled: want });
		if (!res) return;
		if (res.error) toast(errText(res.error));
		else { KV.note = ""; toast(`${slug}: Monday AI Overview ${want ? "on" : "off"}`); }
		const c = (DATA.clients || []).find((x) => x.slug === slug);
		if (c && !res.error) c.aio_active = want;
		openClient(slug, { quiet: true });
	});
	$("k-run").addEventListener("click", async () => {
		const c = CLIENT.client, n = (c.aio_keywords || []).length;
		if (!(await confirmBox(`Check all ${n} keywords in Google AI Overview for ${c.name} now? About $${aioCost(n).toFixed(2)}. The dashboard updates when it finishes.`, "Run now"))) return;
		$("k-run").disabled = true;
		const res = await call("admin_request_run", { p_slug: slug, p_kind: "aio" });
		if (!res) return;
		if (res.error) { toast(errText(res.error)); return openClient(slug, { quiet: true }); }
		toast(res.status === "failed" ? `Couldn't start: ${res.message}` : "AI Overview run requested. GitHub picks it up in a few seconds.");
		openClient(slug, { quiet: true });
	});
	$("k-form").addEventListener("submit", (e) => {
		e.preventDefault();
		const lines = $("k-text").value.split("\n").map((l) => l.trim()).filter(Boolean);
		if (!lines.length) return toast("Nothing to add: no keywords given.");
		keywordAction("add", lines);
	});
	paintSheet("keywords");
	$("k-q").addEventListener("input", (e) => {
		KV.q = e.target.value;
		const pos = e.target.selectionStart;
		renderClient();
		$("k-q").focus();
		$("k-q").setSelectionRange(pos, pos);
	});
	$("k-all").addEventListener("change", (e) => { for (const k of keywordsShown()) e.target.checked ? KV.sel.add(kwText(k)) : KV.sel.delete(kwText(k)); renderClient(); });
	all("[data-ksel]").forEach((el) => el.addEventListener("change", () => {
		el.checked ? KV.sel.add(el.dataset.ksel) : KV.sel.delete(el.dataset.ksel);
		$("k-remove").disabled = !KV.sel.size;
		$("k-remove").textContent = `Remove selected (${KV.sel.size})`;
	}));
	$("k-remove").addEventListener("click", async () => {
		const list = [...KV.sel];
		if (!(await confirmBox(`Remove ${list.length} keyword${list.length === 1 ? "" : "s"}? They stop being checked from the next run. Past results stay, and you can restore them.`, "Remove"))) return;
		keywordAction("archive", list);
	});
	all("[data-kremove]").forEach((b) => b.addEventListener("click", async () => {
		if (!(await confirmBox(`Remove this keyword? It stops being checked from the next run. Past results stay, and you can restore it.\n\n"${b.dataset.kremove}"`, "Remove"))) return;
		keywordAction("archive", [b.dataset.kremove]);
	}));
	$("k-toggle-removed")?.addEventListener("click", () => { KV.showRemoved = !KV.showRemoved; renderClient(); });
	all("[data-krestore]").forEach((b) => b.addEventListener("click", () => keywordAction("restore", [b.dataset.krestore])));
	all("[data-kforget]").forEach((b) => b.addEventListener("click", async () => {
		if (!(await confirmBox(`Delete this keyword for good? It leaves the removed list. Results already collected stay on the dashboard.\n\n"${b.dataset.kforget}"`, "Delete for good"))) return;
		keywordAction("forget", [b.dataset.kforget]);
	}));
}

// ---------- outreach (admin_outreach / admin_outreach_update) ----------
const O_STATUS = { planned: "Planned", sent: "Outreach sent", in_touch: "In touch", published: "Published", declined: "Declined" };
const oCat = (s) => (s.kind === "Your site" || s.kind === "Competitor" ? s.kind : s.category || "Other");
function outreachList() {
	const sites = CLIENT.outreach || [];
	const q = OV.q.trim().toLowerCase();
	const byPriority = (a, b) => (a.priority || 9) - (b.priority || 9) || b.cited - a.cited || b.surfaced - a.surfaced;
	const base = OV.view === "relevance" ? sites.filter((s) => s.relevant)
		: OV.view === "all" ? sites : sites.filter((s) => oCat(s) === OV.view);
	return base.filter((s) => !q || s.domain.includes(q) || (s.note || "").toLowerCase().includes(q))
		.slice().sort((a, b) => (b.relevant - a.relevant) || byPriority(a, b));
}
function outreachCard() {
	const sites = CLIENT.outreach;
	if (sites == null) return "";
	const cats = [...new Set(sites.map(oCat))].sort((a, b) => (a === "Other") - (b === "Other") || a.localeCompare(b));
	if (!(OV.view === "relevance" || OV.view === "all" || cats.includes(OV.view))) OV.view = "relevance";
	const targets = sites.filter((s) => s.relevant);
	const n = (st) => targets.filter((s) => s.status === st).length;
	const unreviewed = sites.filter((s) => !s.kind).length;
	const built = sites.reduce((m, s) => (s.last_seen && s.last_seen > m ? s.last_seen : m), "");
	const list = outreachList();
	const tab = (id, label, k) => `<button type="button" data-oview="${esc(id)}" class="${OV.view === id ? "on" : ""}">${esc(label)} <span class="muted">${k}</span></button>`;
	const opt = (v, label, cur) => `<option value="${esc(v)}" ${String(cur) === String(v) ? "selected" : ""}>${esc(label)}</option>`;
	const pages = (s) => {
		const u = s.urls || [];
		if (!u.length) return "";
		const a = (x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener" title="${esc(x.url)}">${esc((x.title || x.url.replace(/^https?:\/\//, "")).slice(0, 60))}</a>`;
		return u.length === 1 ? a(u[0]) : `${a(u[0])}<details class="more"><summary>+${u.length - 1} more</summary>${u.slice(1).map((x) => `<div>${a(x)}</div>`).join("")}</details>`;
	};
	const row = (s) => `<tr class="${s.relevant ? "" : "dim"}">
		<td class="chk"><input type="checkbox" data-osel="${esc(s.domain)}" ${OV.sel.has(s.domain) ? "checked" : ""} aria-label="Select ${esc(s.domain)}"></td>
		<td><b>${esc(s.domain)}</b><div class="muted small" title="${esc(s.reason || "")}">${esc(s.kind || "Not reviewed yet")}${s.reason ? ` · ${esc(s.reason)}` : ""}</div></td>
		<td class="muted">${esc(oCat(s))}</td>
		<td><select data-orel="${esc(s.domain)}" aria-label="Outreach target">${opt("auto", `Auto (${s.kind === "Content publisher" ? "yes" : "no"})`, s.relevant_override == null ? "auto" : "")}${opt("true", "Yes", s.relevant_override === true ? "true" : "")}${opt("false", "No", s.relevant_override === false ? "false" : "")}</select></td>
		<td><select data-opri="${esc(s.domain)}" aria-label="Priority">${opt("auto", `Auto (${s.auto_priority ? `P${s.auto_priority}` : "-"})`, s.priority_override == null ? "auto" : "")}${[1, 2, 3].map((p) => opt(p, `P${p}`, s.priority_override === p ? p : "")).join("")}</select></td>
		<td class="num">${s.cited} cited<div class="muted small">${s.surfaced} in searches</div></td>
		<td class="pages">${pages(s)}</td>
		<td><select data-ostatus="${esc(s.domain)}" aria-label="Status">${Object.entries(O_STATUS).map(([v, l]) => opt(v, l, s.status)).join("")}</select>${s.status_at ? `<div class="muted small">${esc(fmtDateTime(s.status_at))}${s.updated_by ? ` · ${esc(s.updated_by)}` : ""}</div>` : ""}</td>
		<td><input class="onote" data-onote="${esc(s.domain)}" value="${esc(s.note || "")}" maxlength="1000" placeholder="Note (team only)" aria-label="Note"></td></tr>`;
	return `<div class="grid"><div class="card c12">
		<div class="sec-title"><h2>Outreach <span class="muted">${targets.length} targets · ${n("sent")} sent · ${n("in_touch")} in touch · ${n("published")} published</span></h2>
			<label class="switch" title="Show or hide the Outreach tab on this client's dashboard"><input type="checkbox" id="o-visible" ${CLIENT.outreachVisible ? "checked" : ""} aria-label="Show the Outreach tab to ${esc(CLIENT.client.name)}"><span class="track"></span><span>${CLIENT.outreachVisible ? "Visible to client" : "Hidden from client"}</span></label></div>
		<p class="muted">Every site the answers cite or ChatGPT's searches surfaced. Updated by hand about once a month (/weekly-tracker outreach)${built ? `; built from answers up to ${esc(fmtDateTime(built))}` : ""}. Targets are content publishers (blogs, niche and informational sites); government sites, big publishers, platforms and business sites are not. Priority: P1 cited in 3+ answers, P2 cited in 1-2, P3 only in searches. Status changes show on the client's dashboard straight away; notes and "Declined" stay internal.${unreviewed ? ` <b>${unreviewed} sites wait for review</b> (next monthly /weekly-tracker outreach).` : ""}</p>
		<div class="seg">${tab("relevance", "Relevance", targets.length)}${tab("all", "All", sites.length)}${cats.map((c) => tab(c, c, sites.filter((s) => oCat(s) === c).length)).join("")}</div>
		<div class="filters">
			<input type="search" id="o-q" placeholder="Search sites or notes" value="${esc(OV.q)}" aria-label="Search outreach sites">
			<span class="count">${list.length} shown</span>
			<button class="btn" type="button" id="o-csv" ${list.length ? "" : "disabled"} title="Download the sites shown (this tab and search) as a CSV file">Download CSV</button>
			<label class="fld inline">Mark selected (${OV.sel.size}) as <select id="o-bulk" ${OV.sel.size ? "" : "disabled"}><option value="">Choose…</option>${Object.entries(O_STATUS).map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select></label>
		</div>
		<div class="scroll"><table class="outreach">
			<thead><tr><th class="chk"><input type="checkbox" id="o-all" aria-label="Select all shown" ${list.length && list.every((s) => OV.sel.has(s.domain)) ? "checked" : ""}></th><th>Site</th><th>Category</th><th>Target</th><th>Priority</th><th class="num">Seen</th><th>Pages</th><th>Status</th><th>Note</th></tr></thead>
			<tbody>${list.map(row).join("") || `<tr><td colspan="9" class="empty">${sites.length ? "No sites here." : "No outreach list yet. It's built with the monthly /weekly-tracker outreach run."}</td></tr>`}</tbody>
		</table></div>
	</div></div>`;
}

async function outreachUpdate(domains, patch, msg) {
	const res = await call("admin_outreach_update", { p_slug: CLIENT.client.slug, p_domains: domains, p_patch: patch });
	if (!res) return;
	if (res.error) return toast(errText(res.error));
	toast(msg || `Saved (${res.updated} site${res.updated === 1 ? "" : "s"})`);
	const out = await call("admin_outreach", { p_slug: CLIENT.client.slug });
	if (out && !out.error) { CLIENT.outreach = out.sites || []; CLIENT.outreachVisible = !!out.visible; }
	const log = await call("admin_client", { p_slug: CLIENT.client.slug });
	if (log && !log.error) CLIENT.log = log.log;
	renderClient();
}

function exportOutreach() {
	const list = outreachList();
	const view = OV.view === "relevance" ? "targets" : OV.view === "all" ? "all" : slugPart(OV.view);
	downloadCsv(`${CLIENT.client.slug}-outreach-${view}-${fileDate()}.csv`,
		["Domain", "Category", "Kind", "What the site is", "Target", "Priority", "Cited in answers", "In searches", "Status", "Status date", "Updated by", "Note", "First seen", "Last seen", "Pages"],
		list.map((s) => [s.domain, oCat(s), s.kind || "Not reviewed yet", s.reason || "", s.relevant ? "Yes" : "No", s.priority ? `P${s.priority}` : "",
			s.cited, s.surfaced, O_STATUS[s.status] || s.status || "", s.status_at ? String(s.status_at).slice(0, 10) : "", s.updated_by || "", s.note || "",
			s.first_seen ? String(s.first_seen).slice(0, 10) : "", s.last_seen ? String(s.last_seen).slice(0, 10) : "", (s.urls || []).map((u) => u.url).join(" | ")]));
	toast(`Downloaded ${list.length} site${list.length === 1 ? "" : "s"}`);
}

function exportCard() {
	const cats = [...new Set((CLIENT.outreach || []).map((s) => s.category).filter(Boolean))].sort((a, b) => (a === "Other") - (b === "Other") || a.localeCompare(b));
	const opt = (v, label, cur) => `<option value="${esc(v)}" ${cur === v ? "selected" : ""}>${esc(label)}</option>`;
	return `<div class="grid"><div class="card c12">
		<h2 class="card-h">Export citations</h2>
		<p class="muted">Every source the answers cited (and, if you choose, every page ChatGPT's searches surfaced), one row per source per answer, with the prompt, date and the site's category. Opens in Excel or Google Sheets.</p>
		<div class="filters">
			<label class="fld inline">Runs <select id="x-scope">${opt("latest", "Latest run", XV.scope)}${opt("all", "All runs", XV.scope)}</select></label>
			<label class="fld inline">Category <select id="x-cat">${opt("", "All categories", XV.cat)}${opt("__own", "Client's own site", XV.cat)}${opt("__comp", "Competitors' sites", XV.cat)}${cats.map((c) => opt(c, c, XV.cat)).join("")}</select></label>
			<label class="fld inline">Sources <select id="x-source">${opt("cited", "Cited only", XV.source)}${opt("both", "Cited + searches", XV.source)}</select></label>
			<button class="btn solid" type="button" id="x-csv" ${XV.busy ? "disabled" : ""}>${XV.busy ? "Preparing…" : "Download CSV"}</button>
		</div>
	</div></div>`;
}

async function exportCitations() {
	XV.busy = true; renderClient();
	const res = await call("admin_citations", { p_slug: CLIENT.client.slug, p_scope: XV.scope });
	XV.busy = false; renderClient();
	if (!res) return;
	if (res.error) return toast(errText(res.error));
	const c = CLIENT.client;
	const own = baseDomain(c.domain);
	const compOf = new Map();
	for (const k of res.competitors || []) for (const d of k.domains || []) compOf.set(baseDomain(d), k.name);
	const rows = (res.rows || []).filter((r) => XV.source === "both" || r.source === "cited").map((r) => {
		const d = baseDomain(r.domain);
		return { ...r, base: d, category: res.categories[d] || "Other", site_type: res.site_types[d] || "", comp: compOf.get(d) || "", own: d === own };
	}).filter((r) => !XV.cat || (XV.cat === "__own" ? r.own : XV.cat === "__comp" ? !!r.comp : r.category === XV.cat));
	if (!rows.length) return toast("Nothing to export for that choice");
	const catPart = !XV.cat ? "all" : XV.cat === "__own" ? "own-site" : XV.cat === "__comp" ? "competitors" : slugPart(XV.cat);
	downloadCsv(`${c.slug}-citations-${catPart}-${XV.scope}-${fileDate()}.csv`,
		["Run date", "Engine", "Prompt", "Source", "Position", "Domain", "Category", "Site type", "Client's site", "Competitor", "Title", "URL"],
		rows.map((r) => [String(r.run_date).slice(0, 10), r.provider === "openai-api" ? "OpenAI API" : r.provider === "google-aio" ? "Google AI Overview" : "ChatGPT", r.prompt, r.source === "cited" ? "Cited" : "Search result",
			r.position, r.base, r.category, r.site_type, r.own ? "Yes" : "", r.comp, r.title || "", r.url || ""]));
	toast(`Downloaded ${rows.length} row${rows.length === 1 ? "" : "s"}`);
}

function bindExport() {
	$("x-scope").addEventListener("change", (e) => { XV.scope = e.target.value; });
	$("x-cat").addEventListener("change", (e) => { XV.cat = e.target.value; });
	$("x-source").addEventListener("change", (e) => { XV.source = e.target.value; });
	$("x-csv").addEventListener("click", exportCitations);
}

function bindOutreach() {
	if (CLIENT.outreach == null) return;
	const all = document.querySelectorAll.bind(document);
	$("o-visible").addEventListener("change", async (e) => {
		const want = e.target.checked;
		const name = CLIENT.client.name;
		if (!(await confirmBox(want ? `Show the Outreach tab on ${name}'s dashboard? They'll see the targets, priorities and statuses (never notes or Declined).` : `Hide the Outreach tab from ${name}'s dashboard? Your list and statuses are kept.`, want ? "Show" : "Hide"))) { e.target.checked = !want; return; }
		const res = await call("admin_set_outreach_visible", { p_slug: CLIENT.client.slug, p_visible: want });
		if (!res) return;
		if (res.error) { toast(errText(res.error)); e.target.checked = !want; return; }
		toast(want ? "Outreach tab is now visible to the client" : "Outreach tab hidden from the client");
		CLIENT.outreachVisible = !!res.visible;
		const log = await call("admin_client", { p_slug: CLIENT.client.slug });
		if (log && !log.error) CLIENT.log = log.log;
		renderClient();
	});
	all("[data-oview]").forEach((b) => b.addEventListener("click", () => { OV.view = b.dataset.oview; OV.sel.clear(); renderClient(); }));
	$("o-q").addEventListener("input", (e) => {
		OV.q = e.target.value;
		const pos = e.target.selectionStart;
		renderClient();
		$("o-q").focus();
		$("o-q").setSelectionRange(pos, pos);
	});
	$("o-csv").addEventListener("click", exportOutreach);
	$("o-all").addEventListener("change", (e) => { for (const s of outreachList()) e.target.checked ? OV.sel.add(s.domain) : OV.sel.delete(s.domain); renderClient(); });
	all("[data-osel]").forEach((el) => el.addEventListener("change", () => { el.checked ? OV.sel.add(el.dataset.osel) : OV.sel.delete(el.dataset.osel); renderClient(); }));
	$("o-bulk").addEventListener("change", async (e) => {
		const st = e.target.value;
		if (!st) return;
		const list = [...OV.sel];
		if (!(await confirmBox(`Mark ${list.length} site${list.length === 1 ? "" : "s"} as "${O_STATUS[st]}"?${st === "declined" ? "" : " The client sees this on their dashboard."}`, "Update"))) { e.target.value = ""; return; }
		OV.sel.clear();
		outreachUpdate(list, { status: st }, `${list.length} marked ${O_STATUS[st]}`);
	});
	all("[data-ostatus]").forEach((el) => el.addEventListener("change", () => outreachUpdate([el.dataset.ostatus], { status: el.value }, `${el.dataset.ostatus}: ${O_STATUS[el.value]}`)));
	all("[data-opri]").forEach((el) => el.addEventListener("change", () => outreachUpdate([el.dataset.opri], { priority: el.value === "auto" ? "auto" : Number(el.value) })));
	all("[data-orel]").forEach((el) => el.addEventListener("change", () => outreachUpdate([el.dataset.orel], { relevant: el.value === "auto" ? "auto" : el.value === "true" })));
	all("[data-onote]").forEach((el) => el.addEventListener("change", () => outreachUpdate([el.dataset.onote], { note: el.value }, "Note saved")));
}

function logText(l) {
	const d = l.detail || {};
	const n = (d.prompts || []).length;
	const pl = `${n} prompt${n === 1 ? "" : "s"}`;
	switch (l.action) {
		case "prompts.add": return `added ${pl}${d.keyword ? ` (keyword "${d.keyword}")` : ""}`;
		case "prompts.archive": return `removed ${pl}`;
		case "prompts.restore": return `restored ${pl}`;
		case "prompts.forget": return `deleted ${pl} for good`;
		case "run.manual": return d.kind === "aio" ? "started a Google AI Overview run" : "started a run";
		case "keywords.add": return `added ${(d.keywords || []).length} AI Overview keyword${(d.keywords || []).length === 1 ? "" : "s"}`;
		case "keywords.archive": return `removed ${(d.keywords || []).length} AI Overview keyword${(d.keywords || []).length === 1 ? "" : "s"}`;
		case "keywords.restore": return `restored ${(d.keywords || []).length} AI Overview keyword${(d.keywords || []).length === 1 ? "" : "s"}`;
		case "keywords.forget": return `deleted ${(d.keywords || []).length} AI Overview keyword${(d.keywords || []).length === 1 ? "" : "s"} for good`;
		case "aio.weekly": return `switched the Monday AI Overview scrape ${d.enabled ? "on" : "off"}`;
		case "client.create": return `added this client (${d.prompts} prompts, ${d.competitors} competitors, login ${d.username})`;
		case "client.update": return "edited the client details";
		case "client.logo": return d.removed ? "removed the logo" : "changed the logo";
		case "schedule.save": return `scheduled a run for ${fmtDateTime(d.run_at)}${d.note ? ` (${d.note})` : ""}`;
		case "schedule.delete": return `cancelled the run scheduled for ${fmtDateTime(d.run_at)}`;
		case "outreach.visibility": return d.visible ? "showed the Outreach tab to the client" : "hid the Outreach tab from the client";
		case "outreach.update": {
			const p = d.patch || {};
			const what = [p.status && `status → ${O_STATUS[p.status] || p.status}`, p.priority && `priority → ${p.priority === "auto" ? "auto" : `P${p.priority}`}`,
				p.relevant && `target → ${p.relevant === "auto" ? "auto" : p.relevant === "true" || p.relevant === true ? "yes" : "no"}`, "note" in p && "note"].filter(Boolean).join(", ");
			const sites = (d.domains || []).length === 1 ? d.domains[0] : `${d.count} sites`;
			return `outreach for ${sites}: ${what}`;
		}
		default: return l.action;
	}
}

async function promptAction(action, prompts, keyword) {
	const res = await call("admin_prompts", { p_slug: CLIENT.client.slug, p_action: action, p_prompts: prompts, p_keyword: keyword ?? null });
	if (!res) return;
	if (res.error) return toast(errText(res.error));
	const parts = [];
	if (res.added?.length) parts.push(`${res.added.length} added`);
	if (res.restored?.length) parts.push(`${res.restored.length} restored`);
	if (res.changed?.length) parts.push(`${res.changed.length} ${{ archive: "removed", restore: "restored", forget: "deleted" }[action] || "changed"}`);
	if (res.skipped?.length) parts.push(`${res.skipped.length} already there`);
	toast(parts.join(", ") || "No change");
	CV.sel.clear();
	if (action === "add") { $("add-text").value = ""; $("add-kw").value = ""; }
	openClient(CLIENT.client.slug, { quiet: true });
}

async function saveSchedule(body) {
	const res = await call("admin_save_schedule", { p_slug: CLIENT.client.slug, p_schedule: body });
	if (!res) return false;
	if (res.error) { toast(errText(res.error)); return false; }
	toast(`Run scheduled for ${fmtDateTime(res.run_at)}`);
	return true;
}

function bindClient() {
	const slug = CLIENT.client.slug;
	const reload = () => openClient(slug, { quiet: true });
	document.querySelector(".back").addEventListener("click", (e) => { e.preventDefault(); location.hash = ""; });
	$("refresh").addEventListener("click", reload);
	$("theme").addEventListener("click", () => {
		const next = currentTheme() === "dark" ? "light" : "dark";
		document.documentElement.dataset.theme = next;
		try { localStorage.setItem("aeo-dash-theme", next); } catch {}
		renderClient();
	});

	$("run-now").addEventListener("click", async () => {
		const c = CLIENT.client;
		const cost = costOf({ prompts: c.prompts.length, include_openai: c.include_openai });
		const ok = await confirmBox(`Run all ${c.prompts.length} prompts for ${c.name} now? About $${cost.toFixed(2)}. The dashboard updates when it finishes.`, "Run now");
		if (!ok) return;
		$("run-now").disabled = true;
		const res = await call("admin_request_run", { p_slug: slug });
		if (!res) return;
		if (res.error) { toast(errText(res.error)); return reload(); }
		toast(res.status === "failed" ? `Couldn't start: ${res.message}` : "Run requested. GitHub picks it up in a few seconds.");
		reload();
	});

	$("c-weekly").addEventListener("change", async (e) => {
		const want = e.target.checked;
		e.target.disabled = true;
		const res = await call("admin_set_client_weekly", { p_slug: slug, p_enabled: want });
		if (!res) return;
		if (res.error) toast(errText(res.error));
		else toast(`${slug}: Monday scrape ${want ? "on" : "off"}`);
		const c = (DATA.clients || []).find((x) => x.slug === slug);
		if (c && !res.error) c.active = want;
		reload();
	});

	// scheduled extra runs
	$("s-cancel")?.addEventListener("click", () => { CV.edit = null; renderClient(); });
	$("sched-form").addEventListener("submit", async (e) => {
		e.preventDefault();
		const v = $("s-at").value;
		if (!v) return toast(ERRORS.run_at);
		const c = CLIENT.client;
		const when = new Date(v);
		if (!CV.edit?.id) {
			const cost = costOf({ prompts: c.prompts.length, include_openai: c.include_openai });
			if (!(await confirmBox(`Schedule a run of all ${c.prompts.length} prompts for ${c.name} at ${fmtDateTime(when)}? About $${cost.toFixed(2)}.`, "Schedule run"))) return;
		}
		if (await saveSchedule({ id: CV.edit?.id || null, run_at: when.toISOString(), note: $("s-note").value.trim() || null })) { CV.edit = null; reload(); }
	});
	document.querySelectorAll("[data-sched-edit]").forEach((b) => b.addEventListener("click", () => {
		CV.edit = { ...CLIENT.schedules.find((s) => s.id === b.dataset.schedEdit) };
		renderClient();
		$("s-at").focus();
	}));
	document.querySelectorAll("[data-sched-del]").forEach((b) => b.addEventListener("click", async () => {
		const s = CLIENT.schedules.find((x) => x.id === b.dataset.schedDel);
		if (!(await confirmBox(`Cancel the run scheduled for ${fmtDateTime(s.run_at)}?`, "Cancel run"))) return;
		const res = await call("admin_delete_schedule", { p_id: s.id });
		if (res?.error) toast(errText(res.error));
		else if (res) toast("Scheduled run cancelled");
		reload();
	}));

	// prompts
	paintSheet("prompts");
	$("add-form").addEventListener("submit", (e) => {
		e.preventDefault();
		const lines = $("add-text").value.split("\n").map((l) => l.trim()).filter(Boolean);
		if (!lines.length) return toast(ERRORS.empty);
		promptAction("add", lines, $("add-kw").value.trim() || null);
	});
	$("p-q").addEventListener("input", (e) => {
		CV.q = e.target.value;
		const pos = e.target.selectionStart;
		renderClient();
		$("p-q").focus();
		$("p-q").setSelectionRange(pos, pos);
	});
	$("p-all").addEventListener("change", (e) => {
		const q = CV.q.trim().toLowerCase();
		const c = CLIENT.client;
		for (const p of c.prompts.filter((p) => !q || p.toLowerCase().includes(q) || String(c.keywords[p] || "").toLowerCase().includes(q))) e.target.checked ? CV.sel.add(p) : CV.sel.delete(p);
		renderClient();
	});
	document.querySelectorAll("[data-sel]").forEach((el) => el.addEventListener("change", () => {
		el.checked ? CV.sel.add(el.dataset.sel) : CV.sel.delete(el.dataset.sel);
		$("p-remove").disabled = !CV.sel.size;
		$("p-remove").textContent = `Remove selected (${CV.sel.size})`;
	}));
	$("p-remove").addEventListener("click", async () => {
		const list = [...CV.sel];
		if (!(await confirmBox(`Remove ${list.length} prompt${list.length === 1 ? "" : "s"}? They stop being scraped from the next run. Past answers stay, and you can restore them.`, "Remove"))) return;
		promptAction("archive", list);
	});
	document.querySelectorAll("[data-remove]").forEach((b) => b.addEventListener("click", async () => {
		if (!(await confirmBox(`Remove this prompt? It stops being scraped from the next run. Past answers stay, and you can restore it.\n\n"${b.dataset.remove}"`, "Remove"))) return;
		promptAction("archive", [b.dataset.remove]);
	}));
	$("toggle-removed")?.addEventListener("click", () => { CV.showRemoved = !CV.showRemoved; renderClient(); });
	bindKeywords();
	bindOutreach();
	bindExport();
	document.querySelectorAll("[data-restore]").forEach((b) => b.addEventListener("click", () => promptAction("restore", [b.dataset.restore])));
	document.querySelectorAll("[data-forget]").forEach((b) => b.addEventListener("click", async () => {
		if (!(await confirmBox(`Delete this prompt for good? It leaves the removed list. Answers already collected stay on the dashboard.\n\n"${b.dataset.forget}"`, "Delete for good"))) return;
		promptAction("forget", [b.dataset.forget]);
	}));
}

window.addEventListener("hashchange", () => {
	if (!SESSION) return;
	clearTimeout(POLL);
	if (route()) return;
	CLIENT = null;
	load();
});

SESSION = store.get();
if (SESSION) load();
else renderLogin();
