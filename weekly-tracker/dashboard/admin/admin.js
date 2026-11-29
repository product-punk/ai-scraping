// Owner-only admin page: every client's dashboard status, logins, last scrape and both
// weekly switches. Data comes from security-definer RPCs gated by an admin session
// (migration 20261129000000_admin.sql); the browser never sees table rows directly.

const COST = { chatgpt: 0.004, openai: 0.01, sentiment: 0.003 }; // same as scripts/run-weekly.ts
const SOURCES = { "chatgpt-scraped": "Live ChatGPT", "openai-api": "OpenAI API" };
const REGIONS = { 2840: "US", 2826: "UK", 2124: "Canada", 2036: "Australia", 2356: "India", 2276: "Germany", 2250: "France", 2724: "Spain" };
const KEY = "aeo-admin-session";
const S = { q: "", weekly: "all", status: "all" };
let SESSION = null;
let DATA = null;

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
	const b = c.last_batch;
	if (!b) return { key: "never", label: "Never scraped", cls: "off" };
	const stale = !b.finished_at && Date.now() - new Date(b.started_at).getTime() > 3 * 3600000;
	if (b.runs_failed > 0 || stale) return { key: "failed", label: stale ? "Last run incomplete" : "Last run had failures", cls: "bad" };
	if (!c.active) return { key: "off", label: "Weekly off", cls: "off" };
	if (!DATA.global?.enabled) return { key: "paused", label: "Paused by global", cls: "warn" };
	return { key: "active", label: "Active weekly", cls: "good" };
}
const STATUS_OPTS = [["all", "All statuses"], ["active", "Active weekly"], ["paused", "Paused by global"], ["off", "Weekly off"], ["failed", "Last run had problems"], ["never", "Never scraped"]];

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
		<div class="actions"><button class="icon-btn" id="refresh" type="button" title="Reload data">${icon('<path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/>')}<span>Refresh</span></button>${themeBtn()}
		<button class="icon-btn" id="logout" type="button" aria-label="Sign out" title="Sign out">${icon('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>')}</button></div></div>

	<div class="grid">
		<div class="card c12 global">
			<div><h2>Weekly scraping (all clients)</h2>
				<p>${g.enabled ? "On: every Monday 06:00 UTC, clients switched on below are scraped." : "Off: the Monday run stops before any API call. Clients' own switches are kept."}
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
			<thead><tr><th>Client</th><th>Status</th><th>Dashboard logins</th><th>Started</th><th>Last scrape</th><th class="num">Prompts</th><th class="num">Competitors</th><th>Sources</th><th class="num">$/Monday</th><th>Weekly</th></tr></thead>
			<tbody>${rows.map(rowHtml).join("") || `<tr><td colspan="10" class="empty">No clients match these filters.</td></tr>`}</tbody>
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
	return `<tr>
		<td class="name"><b>${esc(c.name)}</b><span class="muted">${esc(c.slug)} · ${esc(c.domain)} · ${esc(REGIONS[c.location_code] || c.location_code)}</span></td>
		<td><span class="pill ${st.cls}">${esc(st.label)}</span>${c.last_toggle ? `<div class="muted">${c.last_toggle.enabled ? "on" : "off"} by ${esc(c.last_toggle.username)}, ${esc(ago(c.last_toggle.created_at))}</div>` : ""}</td>
		<td>${users}</td>
		<td>${esc(fmtDate(c.created_at))}</td>
		<td>${last}</td>
		<td class="num">${c.prompts}</td>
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

SESSION = store.get();
if (SESSION) load();
else renderLogin();
