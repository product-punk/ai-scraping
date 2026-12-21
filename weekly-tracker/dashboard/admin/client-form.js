// Admin: add a client (#new) or edit one (#edit=<slug>). Every field of a client setup
// (the same as clients/<slug>.json for scripts/client.ts upsert), saved with the
// admin_save_client RPC (migration 20261203000000_admin_runs.sql). A prompt-library
// workbook (.xlsx, "Representative AI Search Prompt Library Workbook" template) can fill the
// form: Business Scope, Prompt Library (+ AI Prompt Drafting / Prompting Keywords Used for
// keywords) and Competitors tabs. Uses globals from admin.js ($, esc, call, toast, ...).

const XLSX_SRC = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
const COUNTRIES = [[2372, "Ireland"], [2840, "United States"], [2826, "United Kingdom"], [2356, "India"], [2124, "Canada"], [2036, "Australia"], [2276, "Germany"], [2250, "France"], [2724, "Spain"]];
const LANGS = [["en", "English"], ["de", "German"], ["fr", "French"], ["es", "Spanish"], ["hi", "Hindi"]];
const BUSINESS_TYPES = ["services", "products", "software", "marketplace", "other"];
const SITE_TYPES = ["Technology / SaaS", "AI / Machine Learning", "Marketing / SEO / Growth", "Finance / Crypto / Investing", "Business / Startups",
	"Health / Fitness / Wellness", "Travel / Hospitality", "Real Estate / Property", "News / Media / Magazine", "Gaming / Entertainment",
	"Education / Learning", "E-commerce / Shopping", "Home / Lifestyle", "Local Services", "General Blog / Multi-topic", "Other"];
Object.assign(ERRORS, {
	slug: "Slug: lowercase letters, digits and hyphens (2-49 characters).", name: "Name is required.", domain: "Website domain doesn't look right (e.g. hartleylane.ie).",
	location: "Pick a country.", language: "Pick a language.", exists: "A client with this slug already exists.", username: "Username: lowercase letters, digits, . _ - (3-64).",
	username_taken: "That dashboard username is already used.", competitor: "A competitor name is too short.", site_type: "A citation category has an unknown site type.",
	competitor_categories: "Competitor categories must be citation categories of this client.", colour: "Colours must be hex like #1f4fd1.",
});

const slugify = (s) => String(s || "").toLowerCase().replace(/['’]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 49);
const list = (s) => String(s || "").split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
const lines = (s) => String(s || "").split("\n").map((x) => x.trim()).filter(Boolean);
const uniq = (a) => [...new Set(a)];

let F = null; // form state

function blankForm() {
	return { mode: "create", slug: "", slugTouched: false, name: "", domain: "", aliases: "", location_code: 2840, language_code: "en", include_openai: true,
		username: "", active: false, prompts: "", tags: {}, competitors: "", business_type: "services", offerings: "", notes: "", legacy_names: "",
		sentiment_labels: "", categories: "", competitor_categories: [], setColours: false, primary: "#1f4fd1", accent: "#f5a623", file: null, warnings: [] };
}

function formFromClient(c) {
	const p = c.profile || {};
	return { ...blankForm(), mode: "update", slug: c.slug, name: c.name, domain: c.domain, aliases: (c.aliases || []).join(", "), location_code: c.location_code,
		language_code: c.language_code || "en", include_openai: c.include_openai, active: c.active,
		competitors: (c.competitors || []).map((x) => [x.name, (x.domains || []).join(", "), (x.aliases || []).join(", ")].join(" | ").replace(/( \| )+$/, "")).join("\n"),
		business_type: p.business_type || "services", offerings: (p.offerings || []).map((o) => `${o.name}${o.keywords?.length ? `: ${o.keywords.join(", ")}` : ""}`).join("\n"),
		notes: p.notes || "", legacy_names: (p.legacy_names || []).join(", "), sentiment_labels: (p.sentiment_labels || []).join(", "),
		categories: (p.client_categories || []).filter((x) => x.name !== "Other").map((x) => `${x.name} | ${x.site_type}`).join("\n"),
		competitor_categories: p.competitor_categories || [], setColours: !!(p.branding?.primary), primary: p.branding?.primary || "#1f4fd1", accent: p.branding?.accent || "#f5a623",
		found: c.found_competitors || 0, promptCount: c.prompts.length, existingPrompts: [...c.prompts, ...(c.archived_prompts || [])] };
}

// ---------- workbook ----------
// Keywords from an AI Prompt Drafting row's "Raw Audience Language": either a plain comma list
// ("solicitor in riverton, riverton solicitors") or labelled sources ("Keyword research: x + 2 more;
// site: ..."). Rows that only cite the site or manual input ("Site: ...") have no keyword.
const KW_LABELS = /^(keyword research|serp overview|search suggestions?|people also ask|related searches?|google trends|autocomplete)\s*:\s*/i;
function keywordsFromRaw(raw) {
	const s = String(raw || "").trim();
	if (!s) return [];
	const parts = s.split(";").map((x) => x.trim()).filter(Boolean);
	if (KW_LABELS.test(parts[0])) {
		const out = [];
		parts.forEach((p, i) => {
			if (KW_LABELS.test(p)) out.push(p.replace(KW_LABELS, ""));
			else if (i > 0 && !/^[a-z ]+:/i.test(p)) out.push(p);
		});
		return uniq(out.map((k) => k.replace(/\s*\+\s*\d+.*$/, "").trim().toLowerCase()).filter(Boolean));
	}
	if (/^[a-z ]+:/i.test(parts[0])) return [];
	return uniq(s.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean));
}
function loadXlsx() {
	if (window.XLSX) return Promise.resolve(window.XLSX);
	return new Promise((resolve, reject) => {
		const s = document.createElement("script");
		s.src = XLSX_SRC;
		s.onload = () => resolve(window.XLSX);
		s.onerror = () => reject(new Error("Couldn't load the Excel reader"));
		document.head.appendChild(s);
	});
}
const norm = (h) => String(h ?? "").toLowerCase().replace(/\(auto\)/g, "").replace(/[^a-z0-9]+/g, " ").trim();
function sheetRows(XLSX, wb, ...names) {
	const name = wb.SheetNames.find((n) => names.some((want) => norm(n) === norm(want))) || wb.SheetNames.find((n) => names.some((want) => norm(n).includes(norm(want))));
	return name ? XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, blankrows: false, defval: "" }) : null;
}
/** Rows as objects keyed by normalised header, using the first row that has all `need` headers.
 *  A header matches when it is the wanted name or contains it as a word ("Firm/Name" → "firm name"). */
const headerIs = (c, n) => { const h = norm(c); return h === n || h.split(" ").includes(n); };
function table(rows, need) {
	if (!rows) return null;
	const hi = rows.findIndex((r) => need.every((n) => r.some((c) => headerIs(c, n))));
	if (hi < 0) return null;
	const head = rows[hi].map(norm);
	return rows.slice(hi + 1).map((r) => Object.fromEntries(head.map((h, i) => [h, String(r[i] ?? "").trim()]))).filter((o) => Object.values(o).some(Boolean));
}

function parseWorkbook(XLSX, wb) {
	const out = { warnings: [] };
	// Business Scope: Field | Your input
	const scope = table(sheetRows(XLSX, wb, "Business Scope"), ["field", "your input"]);
	if (scope) {
		const get = (label) => scope.find((r) => r.field.toLowerCase().startsWith(label))?.["your input"] || "";
		const brand = get("brand");
		out.name = brand.split(/\s*[(,]/)[0].trim();
		out.domain = (brand.match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/i) || get("website").match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/i) || [""])[0].toLowerCase();
		out.aliases = uniq([...brand.matchAll(/'([^']{3,})'/g)].map((m) => m[1].trim())).filter((a) => a.toLowerCase() !== out.name.toLowerCase());
		const country = get("target market").toLowerCase();
		const hit = COUNTRIES.find(([, n]) => country.includes(n.toLowerCase())) || (/\b(us|usa)\b/.test(country) ? COUNTRIES[1] : null);
		if (hit) out.location_code = hit[0];
		else if (country) out.warnings.push(`Country "${get("target market")}" isn't in the list; pick it below.`);
		const lang = get("target language").toLowerCase();
		const lh = LANGS.find(([, n]) => lang.includes(n.toLowerCase()));
		if (lh) out.language_code = lh[0];
		const model = `${get("business model")} ${get("vertical")}`.toLowerCase();
		out.business_type = /software|saas|app\b/.test(model) ? "software" : /service|firm|agency|broker|solicitor|clinic|consult/.test(model) ? "services" : /product|store|shop|retail|brand/.test(model) ? "products" : "services";
		out.notes = scope.filter((r) => r["your input"]).map((r) => `${r.field}: ${r["your input"]}`).join("\n");
	} else out.warnings.push('No "Business Scope" tab found; fill the basics by hand.');

	// Keywords come from the prompt's AI Prompt Drafting row, found by its Constraint (Source
	// Evidence IDs can be stale after prompts are renumbered), else by the Source Evidence input ID;
	// then from a "Prompting Keywords Used" tab (Prompt ID → Keyword).
	const drafting = table(sheetRows(XLSX, wb, "AI Prompt Drafting"), ["input id", "raw audience language"]) || [];
	const used = table(sheetRows(XLSX, wb, "Prompting Keywords Used", "Keywords"), ["prompt", "keyword"]) || [];
	const usedById = new Map();
	for (const r of used) if (r.prompt && r.keyword) usedById.set(r.prompt, uniq([...(usedById.get(r.prompt) || []), r.keyword]));

	// Prompt Library: the approved prompts and their tags.
	const lib = table(sheetRows(XLSX, wb, "Prompt Library"), ["approved prompt"]);
	if (lib) {
		const rows = lib.filter((r) => r["approved prompt"] && !/reject/i.test(r["review status"] || ""));
		out.prompts = [];
		out.tags = {};
		let noKw = 0;
		for (const r of rows) {
			const prompt = r["approved prompt"].replace(/\s+/g, " ").trim();
			if (out.prompts.some((p) => p.toLowerCase() === prompt.toLowerCase())) continue;
			out.prompts.push(prompt);
			const ev = r["source evidence"] || "";
			const inputId = (ev.match(/^([A-Z]{1,4}-\d+)/) || [])[1];
			const byConstraint = r.constraint ? drafting.filter((d) => norm(d.constraint) === norm(r.constraint)) : [];
			const draft = byConstraint.length === 1 ? byConstraint[0] : drafting.find((d) => d["input id"] === inputId);
			const keywords = uniq([...keywordsFromRaw(draft?.["raw audience language"]), ...(usedById.get(r["prompt id"]) || []).map((k) => k.toLowerCase())]);
			const keyword = keywords[0];
			if (!keyword) noKw++;
			out.tags[prompt] = Object.fromEntries(Object.entries({
				id: r["prompt id"], offering: r["product topic"], audience: r.audience, stage: r["journey stage"], prompt_type: r["prompt type"],
				constraint: r.constraint, keyword, keywords: keyword ? keywords : undefined,
			}).filter(([, v]) => v && (!Array.isArray(v) || v.length)));
		}
		out.offerings = uniq(rows.map((r) => r["product topic"]).filter(Boolean));
		if (out.offerings.length > 15) out.offerings = []; // per-prompt topics, not a short offering list
		if (noKw) out.warnings.push(`${noKw} prompt${noKw === 1 ? " has" : "s have"} no keyword in the workbook (their drafting row cites the site or manual input, not keyword research). That's fine; they just show no keyword.`);
	} else out.warnings.push('No "Prompt Library" tab with an "Approved Prompt" column found; paste prompts by hand.');

	// Competitors: Firm/Name | Match name | Domain
	const compRows = sheetRows(XLSX, wb, "Competitors");
	const comps = table(compRows, ["firm", "domain"]) || table(compRows, ["name", "domain"]) || table(compRows, ["competitor", "domain"]);
	if (comps) {
		out.competitors = comps.map((r) => {
			// Header spellings seen in workbooks: "Firm", "Name", "Firm/Name", "Competitor", "Competitor name".
			const name = r.firm || r["firm name"] || r.name || r.competitor || r["competitor name"] || "";
			const match = r["match name for test log"] || r["match name"] || r.alias || r.aliases || "";
			const aliases = list(match).filter((a) => a.toLowerCase() !== name.toLowerCase() && a.replace(/[^a-z0-9]/gi, "").length >= 4);
			const domains = String(r.domain || "").split(/[\s,;]+/).map((d) => d.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, "").toLowerCase()).filter((d) => d.includes("."));
			return name ? [name, domains.join(", "), aliases.join(", ")].join(" | ").replace(/( \| )+$/, "") : "";
		}).filter(Boolean).join("\n");
	}
	return out;
}

async function readWorkbook(file) {
	try {
		const XLSX = await loadXlsx();
		const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
		const w = parseWorkbook(XLSX, wb);
		if (F.mode === "create") {
			for (const k of ["name", "domain", "location_code", "language_code", "business_type", "notes"]) if (w[k]) F[k] = w[k];
			if (w.aliases?.length) F.aliases = w.aliases.join(", ");
			if (w.prompts?.length) F.prompts = w.prompts.join("\n");
			if (w.offerings?.length) F.offerings = w.offerings.join("\n");
			if (!F.slugTouched) F.slug = slugify(F.name);
		}
		if (w.competitors) F.competitors = w.competitors;
		else F.warnings = [...(w.warnings || []), 'No "Competitors" tab with Firm/Name and Domain columns found; add competitors by hand.'];
		F.tags = w.tags || {};
		const tagged = Object.keys(F.tags).length, kw = Object.values(F.tags).filter((t) => t.keyword).length;
		const matched = F.mode === "update" ? Object.keys(F.tags).filter((p) => F.existingPrompts.includes(p)).length : null;
		F.file = { name: file.name, prompts: w.prompts?.length || 0, kw, tagged, matched, competitors: w.competitors ? lines(w.competitors).length : 0 };
		F.warnings = w.competitors ? w.warnings : F.warnings;
		renderClientForm();
	} catch (err) {
		toast(`Couldn't read the workbook: ${err.message}`);
	}
}

// ---------- page ----------
async function openClientForm(slug) {
	clearTimeout(POLL);
	if (!slug) { F = blankForm(); return renderClientForm(); }
	$("app").innerHTML = `<div class="card empty">Loading…</div>`;
	const res = await call("admin_client", { p_slug: slug });
	if (!res) return;
	if (res.error) { toast(errText(res.error)); location.hash = ""; return; }
	F = formFromClient(res.client);
	renderClientForm();
}

const opt = (v, label, cur) => `<option value="${esc(v)}" ${String(v) === String(cur) ? "selected" : ""}>${esc(label)}</option>`;
const catNames = () => lines(F.categories).map((l) => l.split("|")[0].trim()).filter(Boolean);

function compCatsHtml() {
	const names = catNames();
	if (!names.length) return `<span class="muted">Add citation categories first.</span>`;
	return names.map((n) => `<label class="chk-inline"><input type="checkbox" data-compcat="${esc(n)}" ${F.competitor_categories.includes(n) ? "checked" : ""}>${esc(n)}</label>`).join("");
}

function tagPreview() {
	const ps = lines(F.prompts);
	if (!ps.length || !Object.keys(F.tags).length) return "";
	return `<details class="preview"><summary>Preview prompt tags from the workbook (${ps.filter((p) => F.tags[p]).length} of ${ps.length} prompts tagged)</summary>
		<div class="scroll"><table><thead><tr><th>ID</th><th>Prompt</th><th>Keyword</th><th>Offering</th><th>Stage</th><th>Type</th></tr></thead><tbody>
		${ps.map((p) => { const t = F.tags[p] || {}; return `<tr><td class="muted">${esc(t.id || "")}</td><td>${esc(p)}</td><td>${esc(t.keyword || "")}${t.keywords?.length > 1 ? `<div class="muted">+${t.keywords.length - 1} more</div>` : ""}</td><td>${esc(t.offering || "")}</td><td>${esc(t.stage || "")}</td><td>${esc(t.prompt_type || "")}</td></tr>`; }).join("")}
		</tbody></table></div></details>`;
}

function renderClientForm() {
	const create = F.mode === "create";
	const f = F.file;
	$("app").innerHTML = `
	<div class="topline"><h1><a href="${create ? "#" : `#client=${encodeURIComponent(F.slug)}`}" class="back" aria-label="Back">${icon('<path d="M15 18l-6-6 6-6"/>')}</a>${create ? "Add a client" : `Edit ${esc(F.name)}`}</h1>
		<div class="actions">${themeBtn()}</div></div>
	<form id="cf" class="cf" novalidate>
	<div class="card">
		<h2 class="card-h">${create ? "Start from the prompt workbook" : "Update from the prompt workbook"}</h2>
		<p class="muted">Upload the client's prompt library workbook (.xlsx). ${create ? "It fills the business details, approved prompts with their tags and keywords, and competitors." : "It refreshes competitors and the tags of prompts this client already has (add new prompts on the client page)."} Check everything below before saving.</p>
		<label class="upload"><input type="file" id="cf-file" accept=".xlsx,.xls"><span>${f ? `Replace workbook` : "Choose workbook"}</span></label>
		${f ? `<div class="file-sum"><b>${esc(f.name)}</b>: ${create ? `${f.prompts} prompts (${f.kw} with keywords), ` : `tags for ${f.matched} of this client's prompts, `}${f.competitors} competitors.</div>` : ""}
		${F.warnings.length ? `<ul class="warn-list">${F.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
	</div>

	<div class="card"><h2 class="card-h">Client</h2><div class="fgrid">
		<label class="fld">Brand name<input id="f-name" value="${esc(F.name)}" required maxlength="120"></label>
		<label class="fld">Slug${create ? "" : " (fixed)"}<input id="f-slug" value="${esc(F.slug)}" ${create ? "" : "readonly"} pattern="[a-z0-9][a-z0-9-]{1,48}" maxlength="49"></label>
		<label class="fld">Website domain<input id="f-domain" value="${esc(F.domain)}" placeholder="hartleylane.ie" required></label>
		<label class="fld">Other spellings of the brand (comma-separated)<input id="f-aliases" value="${esc(F.aliases)}" placeholder="Hartley Lane, Hartley & Lane Solicitors"></label>
		<label class="fld">Country<select id="f-loc">${COUNTRIES.map(([c, n]) => opt(c, n, F.location_code)).join("")}${COUNTRIES.some(([c]) => c === Number(F.location_code)) ? "" : opt(F.location_code, `Code ${F.location_code}`, F.location_code)}</select></label>
		<label class="fld">Language<select id="f-lang">${LANGS.map(([c, n]) => opt(c, n, F.language_code)).join("")}</select></label>
		<label class="chk-inline"><input type="checkbox" id="f-openai" ${F.include_openai ? "checked" : ""}>Also ask the OpenAI API (comparison; adds about $0.01 per prompt)</label>
		${create ? `<label class="fld">Dashboard username<input id="f-user" value="${esc(F.username)}" placeholder="${esc(F.slug || "same as slug")}"></label>
		<label class="chk-inline"><input type="checkbox" id="f-active" ${F.active ? "checked" : ""}>Include in the Monday scrape now (usually left off until the client is ready)</label>` : ""}
	</div></div>

	${create ? `<div class="card"><h2 class="card-h">Prompts <span class="muted">${lines(F.prompts).length}</span></h2>
		<p class="muted">One per line, as the client's customers would ask (max 500 characters each). Only prompts the client approved.</p>
		<label class="fld"><span class="sr">Prompts</span><textarea id="f-prompts" rows="8">${esc(F.prompts)}</textarea></label>
		${tagPreview()}</div>` : `<div class="card"><h2 class="card-h">Prompts</h2><p class="muted">${F.promptCount} active prompts. Add or remove them on the <a href="#client=${encodeURIComponent(F.slug)}">client page</a>.</p>${f && f.matched ? `<p class="muted">The workbook's tags for ${f.matched} matching prompts will be saved.</p>` : ""}</div>`}

	<div class="card"><h2 class="card-h">Competitors the client named</h2>
		<p class="muted">One per line: <code>Name | website(s) | other spellings</code>. Spellings must be distinctive, because they're matched anywhere in an answer.${F.found ? ` ${F.found} competitors found in the answers are kept automatically.` : ""}</p>
		<label class="fld"><span class="sr">Competitors</span><textarea id="f-comps" rows="6" placeholder="Moore & Quinn Solicitors | moorequinn.ie | Moore and Quinn">${esc(F.competitors)}</textarea></label>
		${F.mode === "update" ? `<p class="muted">Renaming a competitor starts a new history line for it; add the old name as a spelling instead.</p>` : ""}
	</div>

	<div class="card"><h2 class="card-h">Analysis and dashboard settings</h2><div class="fgrid">
		<label class="fld">Business type<select id="f-btype">${BUSINESS_TYPES.map((b) => opt(b, b, F.business_type)).join("")}</select></label>
		<label class="fld">Former brand names (comma-separated)<input id="f-legacy" value="${esc(F.legacy_names)}"></label>
		<label class="fld wide"><span>Offerings (one per line, <code>Name: keyword, keyword</code>)</span><textarea id="f-offer" rows="4" placeholder="Family law: divorce, separation, custody">${esc(F.offerings)}</textarea></label>
		<label class="fld wide">Sentiment labels (comma-separated; how answers may describe the client)<input id="f-labels" value="${esc(F.sentiment_labels)}" placeholder="Local firm, Family law specialist, Approachable"></label>
		<label class="fld wide"><span>Citation categories (one per line, <code>Category | site type</code>; "Other" is added automatically)</span>
			<textarea id="f-cats" rows="5" placeholder="Law firms & solicitors | Local Services&#10;Legal directories & reviews | Business / Startups">${esc(F.categories)}</textarea>
			<span class="hint">Site types: ${SITE_TYPES.map(esc).join(" · ")}</span></label>
		<div class="fld wide"><span>Competitor categories (citations in these count as competitor sites)</span><div class="chk-row" id="f-compcats">${compCatsHtml()}</div></div>
		<label class="fld wide">Notes (context for the weekly analysis)<textarea id="f-notes" rows="5">${esc(F.notes)}</textarea></label>
		<div class="fld wide"><label class="chk-inline"><input type="checkbox" id="f-setcol" ${F.setColours ? "checked" : ""}>Set dashboard colours (the logo is added with <code>scripts/brand.ts</code>)</label>
			${F.setColours ? `<div class="colours"><label class="chk-inline"><input type="color" id="f-primary" value="${esc(F.primary)}">Primary ${esc(F.primary)}</label><label class="chk-inline"><input type="color" id="f-accent" value="${esc(F.accent)}">Accent ${esc(F.accent)}</label></div>` : ""}</div>
	</div></div>

	<div class="card save-bar"><span class="muted" id="cf-err" role="alert"></span>
		<a class="btn" href="${create ? "#" : `#client=${encodeURIComponent(F.slug)}`}">Cancel</a>
		<button class="btn solid" type="submit" id="cf-save">${create ? "Add client" : "Save changes"}</button></div>
	</form>
	${create ? "" : `<div class="card danger-zone"><h2 class="card-h">Delete this client</h2>
		<p class="muted">Removes ${esc(F.name)} for good: prompts, every scrape and answer, citations, sentiment, insights, outreach, keywords, schedules and dashboard logins. The client's dashboard stops working. This can't be undone.</p>
		<div class="row-end"><button class="btn danger" type="button" id="cf-delete">Delete client…</button></div></div>`}`;
	bindClientForm();
}

function collect() {
	const v = (id) => $(id)?.value ?? "";
	Object.assign(F, { name: v("f-name"), slug: v("f-slug"), domain: v("f-domain"), aliases: v("f-aliases"), location_code: Number(v("f-loc")), language_code: v("f-lang"),
		include_openai: $("f-openai").checked, competitors: v("f-comps"), business_type: v("f-btype"), legacy_names: v("f-legacy"), offerings: v("f-offer"),
		sentiment_labels: v("f-labels"), categories: v("f-cats"), notes: v("f-notes"), setColours: $("f-setcol").checked });
	if ($("f-prompts")) F.prompts = v("f-prompts");
	if ($("f-user")) F.username = v("f-user");
	if ($("f-active")) F.active = $("f-active").checked;
	if ($("f-primary")) { F.primary = v("f-primary"); F.accent = v("f-accent"); }
	F.competitor_categories = F.competitor_categories.filter((c) => catNames().includes(c));
}

function payload() {
	const create = F.mode === "create";
	const prompts = lines(F.prompts);
	const tags = Object.fromEntries(Object.entries(F.tags).filter(([p]) => (create ? prompts : F.existingPrompts).includes(p)));
	const cats = lines(F.categories).map((l) => { const [name, type] = l.split("|").map((x) => x.trim()); return { name, site_type: SITE_TYPES.find((t) => t.toLowerCase() === String(type || "").toLowerCase()) || type || "" }; });
	return {
		slug: F.slug.trim(), name: F.name.trim(), domain: F.domain.trim(), aliases: list(F.aliases), location_code: F.location_code, language_code: F.language_code,
		include_openai: F.include_openai,
		competitors: lines(F.competitors).map((l) => { const [name, domains, aliases] = l.split("|").map((x) => x?.trim() || ""); return { name, domains: list(domains), aliases: list(aliases) }; }),
		prompt_tags: tags,
		profile: {
			business_type: F.business_type, notes: F.notes, legacy_names: list(F.legacy_names), sentiment_labels: list(F.sentiment_labels),
			offerings: lines(F.offerings).map((l) => { const i = l.indexOf(":"); return i < 0 ? { name: l, keywords: [] } : { name: l.slice(0, i).trim(), keywords: list(l.slice(i + 1)) }; }),
			...(cats.length ? { client_categories: cats, competitor_categories: F.competitor_categories } : {}),
			...(F.setColours ? { branding: { primary: F.primary, accent: F.accent } } : {}),
		},
		...(create ? { prompts, username: F.username.trim() || F.slug.trim(), active: F.active } : {}),
	};
}

function bindClientForm() {
	$("theme").addEventListener("click", () => {
		collect();
		const next = currentTheme() === "dark" ? "light" : "dark";
		document.documentElement.dataset.theme = next;
		try { localStorage.setItem("aeo-dash-theme", next); } catch {}
		renderClientForm();
	});
	$("cf-file").addEventListener("change", (e) => { const file = e.target.files?.[0]; if (file) { collect(); readWorkbook(file); } });
	if (F.mode === "create") {
		$("f-name").addEventListener("input", (e) => { if (!F.slugTouched) $("f-slug").value = slugify(e.target.value); });
		$("f-slug").addEventListener("input", () => { F.slugTouched = true; });
		$("f-prompts").addEventListener("change", () => { collect(); renderClientForm(); });
	}
	$("f-cats").addEventListener("change", () => { collect(); $("f-compcats").innerHTML = compCatsHtml(); bindCompCats(); });
	$("f-setcol").addEventListener("change", () => { collect(); renderClientForm(); });
	["f-primary", "f-accent"].forEach((id) => $(id)?.addEventListener("input", (e) => { e.target.parentElement.lastChild.textContent = `${id === "f-primary" ? "Primary" : "Accent"} ${e.target.value}`; }));
	bindCompCats();
	$("cf-delete")?.addEventListener("click", deleteClient);
	$("cf").addEventListener("submit", async (e) => {
		e.preventDefault();
		collect();
		const body = payload();
		const err = (m) => { $("cf-err").textContent = m; toast(m); };
		if (!body.name) return err(ERRORS.name);
		if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(body.slug)) return err(ERRORS.slug);
		if (F.mode === "create" && !body.prompts.length) return err("Add at least one prompt.");
		const badCat = body.profile.client_categories?.find((c) => !SITE_TYPES.includes(c.site_type));
		if (badCat) return err(`"${badCat.name}" needs a site type from the list (e.g. Local Services).`);
		$("cf-save").disabled = true;
		const res = await call("admin_save_client", { p_mode: F.mode, p_client: body });
		$("cf-save").disabled = false;
		if (!res) return;
		if (res.error) return err(res.error === "competitor" ? `Competitor "${res.name}" is too short.` : errText(res.error));
		if (F.mode === "create") {
			showPassword(res.username, res.password);
			toast(`${body.name} added`);
		} else toast("Saved");
		location.hash = `#client=${encodeURIComponent(res.slug)}`;
	});
}
function bindCompCats() {
	document.querySelectorAll("[data-compcat]").forEach((el) => el.addEventListener("change", () => {
		const n = el.dataset.compcat;
		F.competitor_categories = el.checked ? uniq([...F.competitor_categories, n]) : F.competitor_categories.filter((x) => x !== n);
	}));
}

/** Asks the admin to type the slug, then deletes the client and everything stored for it. */
function deleteClient() {
	const m = document.createElement("div");
	m.className = "modal";
	m.innerHTML = `<div class="card" role="dialog" aria-modal="true" aria-labelledby="del-title">
		<h2 id="del-title">Delete ${esc(F.name)}?</h2>
		<p class="muted">All of this client's history and dashboard logins are deleted for good. Type <b>${esc(F.slug)}</b> to confirm.</p>
		<label class="fld"><span class="sr">Client slug</span><input id="del-slug" autocomplete="off" spellcheck="false" placeholder="${esc(F.slug)}"></label>
		<div class="err" id="del-err" role="alert"></div>
		<div class="row-end"><button class="btn" type="button" id="del-no">Cancel</button><button class="btn danger solid-danger" type="button" id="del-yes" disabled>Delete for good</button></div></div>`;
	document.body.appendChild(m);
	const input = m.querySelector("#del-slug"), yes = m.querySelector("#del-yes");
	const close = () => m.remove();
	input.addEventListener("input", () => { yes.disabled = input.value.trim() !== F.slug; });
	m.querySelector("#del-no").addEventListener("click", close);
	m.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
	yes.addEventListener("click", async () => {
		yes.disabled = true;
		const res = await call("admin_delete_client", { p_slug: F.slug, p_confirm: input.value.trim() });
		if (!res) return close();
		if (res.error) { m.querySelector("#del-err").textContent = errText(res.error); yes.disabled = false; return; }
		close();
		toast(`${res.name} deleted`);
		location.hash = "";
	});
	input.focus();
}
