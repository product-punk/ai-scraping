// Admin: add a client (#new) or edit one (#edit=<slug>). Every field of a client setup
// (the same as clients/<slug>.json for scripts/client.ts upsert), saved with the
// admin_save_client RPC (migration 20261203000000_admin_runs.sql). A prompt-library
// workbook (.xlsx, "Representative AI Search Prompt Library Workbook" template) can fill the
// form: Business Scope, Prompt Library (+ AI Prompt Drafting / Prompting Keywords Used for
// keywords) and Competitors tabs. A plain sheet with a Prompt column works too. A file only ever
// adds to what was typed. Uses globals from admin.js ($, esc, call, toast, ...), sheet.js and upload.js.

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

let F = null; // form state
let KW_RETRY = null; // { slug, text, why } from a client that was added without its AI Overview keywords (used by admin.js)
let LOGO_RETRY = null; // { slug, logo, logoUp, why } from a client that was added without its logo

function blankForm() {
	return { mode: "create", slug: "", slugTouched: false, name: "", domain: "", aliases: "", location_code: 2840, language_code: "en", include_openai: true,
		username: "", active: false, prompts: "", tags: {}, competitors: "", business_type: "services", offerings: "", notes: "", legacy_names: "",
		sentiment_labels: "", categories: "", competitor_categories: [], setColours: false, primary: "#1f4fd1", accent: "#f5a623",
		// The uploaded sheet: its state, tabs and prompt list, and what it put in the form (so a new
		// version replaces that and nothing else).
		up: null, book: null, scan: null, filled: {}, filePrompts: [], fileComps: [], warnings: [], addNew: true, existingPrompts: [], archivedPrompts: [],
		// Google AI Overview (create only): keywords, the Monday switch, and the sheet they came from.
		aio: "", aioActive: false, aioUp: null, aioBook: null, aioScan: null, aioAdded: [],
		icon: "", logo: null, logoUp: null, logoRemoved: false };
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
		found: c.found_competitors || 0, promptCount: c.prompts.length, aioTotal: (c.aio_keywords || []).length, aioActive: !!c.aio_active, existingPrompts: [...c.prompts], archivedPrompts: [...(c.archived_prompts || [])],
		icon: /^https:\/\//.test(p.branding?.icon_url || "") ? p.branding.icon_url : "" };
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
/** A tab's rows by name: exact match first, then a name that contains it. */
function rowsOf(book, ...names) {
	const tab = book.tabs.find((t) => names.some((want) => norm(t.name) === norm(want))) || book.tabs.find((t) => names.some((want) => norm(t.name).includes(norm(want))));
	return tab ? tab.rows : null;
}
/** Rows as objects keyed by normalised header, using the first row that has all `need` headers.
 *  A header matches when it is the wanted name or contains it as a word ("Firm/Name" → "firm name"). */
const headerIs = (c, n) => { const h = norm(c); return h === n || h.split(" ").includes(n); };
function table(rows, need) {
	if (!rows) return null;
	const hi = rows.findIndex((r) => need.every((n) => r.some((c) => headerIs(c, n))));
	if (hi < 0) return null;
	const head = rows[hi].map(norm);
	return rows.slice(hi + 1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] === NO_VALUE ? "" : String(r[i] ?? "").trim()]))).filter((o) => Object.values(o).some(Boolean));
}

/** Tags for a scanned prompt list. The keyword is the prompt row's own keyword column when the sheet
 *  has one; then the prompt's AI Prompt Drafting row, found by its Constraint (Source Evidence IDs can
 *  be stale after prompts are renumbered), else by the Source Evidence input ID; then a "Prompting
 *  Keywords Used" tab (Prompt ID → Keyword). */
function promptTags(book, scan) {
	const drafting = table(rowsOf(book, "AI Prompt Drafting"), ["input id", "raw audience language"]) || [];
	const usedById = new Map();
	for (const r of table(rowsOf(book, "Prompting Keywords Used", "Keywords"), ["prompt", "keyword"]) || [])
		if (r.prompt && r.keyword) usedById.set(r.prompt, uniq([...(usedById.get(r.prompt) || []), r.keyword]));
	const tags = {};
	for (const { text, cells: r } of scan.items) {
		const own = Object.keys(r).filter((h) => HEADS.keywords.some((f) => f(h))).map((h) => r[h])[0];
		const inputId = ((r["source evidence"] || "").match(/^([A-Z]{1,4}-\d+)/) || [])[1];
		const byConstraint = r.constraint ? drafting.filter((d) => norm(d.constraint) === norm(r.constraint)) : [];
		const draft = byConstraint.length === 1 ? byConstraint[0] : inputId && drafting.find((d) => d["input id"] === inputId);
		const id = r["prompt id"] || r.id;
		const keywords = uniq([...keywordsFromRaw(own), ...keywordsFromRaw(draft?.["raw audience language"]), ...(usedById.get(id) || []).map((k) => k.toLowerCase())]);
		tags[text] = Object.fromEntries(Object.entries({
			id, offering: r["product topic"] || r.offering, audience: r.audience, stage: r["journey stage"] || r.stage, prompt_type: r["prompt type"],
			constraint: r.constraint, intent: r.intent, location: r.location, keyword: keywords[0], keywords,
		}).filter(([, v]) => v && v.length));
	}
	return tags;
}

/** Everything in the workbook except the prompts: business details, offerings, competitors. */
function parseWorkbook(book, scan) {
	const out = { warnings: [] };
	// Business Scope: Field | Your input
	const scope = table(rowsOf(book, "Business Scope"), ["field", "your input"]);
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
	} else out.warnings.push('No "Business Scope" tab, so the business details are left for you to fill in.');

	out.offerings = uniq(scan.items.map((x) => x.cells["product topic"]).filter(Boolean));
	if (out.offerings.length > 15) out.offerings = []; // per-prompt topics, not a short offering list

	// Competitors: Firm/Name | Match name | Domain
	const compRows = rowsOf(book, "Competitors");
	const comps = table(compRows, ["firm", "domain"]) || table(compRows, ["name", "domain"]) || table(compRows, ["competitor", "domain"]);
	if (comps) {
		out.competitors = comps.map((r) => {
			// Header spellings seen in workbooks: "Firm", "Name", "Firm/Name", "Competitor", "Competitor name".
			const name = r.firm || r["firm name"] || r.name || r.competitor || r["competitor name"] || "";
			const match = r["match name for test log"] || r["match name"] || r.alias || r.aliases || "";
			const aliases = list(match).filter((a) => a.toLowerCase() !== name.toLowerCase() && a.replace(/[^a-z0-9]/gi, "").length >= 4);
			const domains = String(r.domain || "").split(/[\s,;]+/).map((d) => d.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, "").toLowerCase()).filter((d) => d.includes("."));
			return name ? [name, domains.join(", "), aliases.join(", ")].join(" | ").replace(/( \| )+$/, "") : "";
		}).filter(Boolean);
	} else if (compRows) {
		// Just a list of names under a "Competitors" title, with remarks in brackets.
		const col = Math.min(...compRows.map((r) => r.findIndex((v) => clean(v))).filter((i) => i >= 0));
		out.competitors = uniq(compRows.map((r) => clean(r[col]).replace(/\s*\([^)]*\)/g, "").trim()).filter((v) => v && v.length <= 60 && !/^(competitors?|names?|firms?|brands?)$/i.test(v)));
		if (out.competitors.length) out.warnings.push('The "Competitors" tab has names but no Name and Domain columns; add their websites below.');
	}
	if (!out.competitors?.length) out.warnings.push("No competitors were found in this file; add them by hand.");
	return out;
}

// ---------- applying a file to the form ----------
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const compName = (l) => l.split("|")[0].trim();
const compLine = (parts) => parts.join(" | ").replace(/( \| )+$/, "");
/** Adds the file's competitors: a name already listed keeps its line and gains websites and spellings. */
function mergeCompetitors(current, incoming) {
	const out = lines(current), added = [];
	for (const l of incoming) {
		const i = out.findIndex((x) => same(compName(x), compName(l)));
		if (i < 0) { out.push(l); added.push(l); continue; }
		const a = out[i].split("|"), b = l.split("|");
		const join = (k) => { const have = list(a[k]); return [...have, ...list(b[k]).filter((v) => !have.some((h) => same(h, v)))].join(", "); };
		out[i] = compLine([compName(out[i]), join(1), join(2)]);
	}
	return { text: out.join("\n"), added };
}
/** Takes back what the previous file put in the form, except anything edited since. */
function undoFile() {
	const blank = blankForm();
	for (const [k, v] of Object.entries(F.filled)) if (F[k] === v) F[k] = blank[k];
	if (F.mode === "create") {
		F.prompts = lines(F.prompts).filter((p) => !F.filePrompts.includes(p)).join("\n");
		if (!F.slugTouched) F.slug = slugify(F.name);
	}
	F.competitors = lines(F.competitors).filter((l) => !F.fileComps.includes(l)).join("\n");
	Object.assign(F, { filled: {}, filePrompts: [], fileComps: [], tags: {}, warnings: [], kept: [] });
}
const KEPT = { name: "brand name", domain: "website", location_code: "country", language_code: "language", business_type: "business type", notes: "notes", aliases: "spellings", offerings: "offerings" };
function applyFile() {
	undoFile();
	const w = parseWorkbook(F.book, F.scan);
	const create = F.mode === "create";
	if (create) {
		const blank = blankForm();
		const values = { name: w.name, domain: w.domain, location_code: w.location_code, language_code: w.language_code, business_type: w.business_type, notes: w.notes,
			aliases: w.aliases?.join(", "), offerings: w.offerings.join("\n") };
		for (const [k, v] of Object.entries(values)) {
			if (!v || F[k] === v) continue;
			if (F[k] === blank[k]) { F[k] = v; F.filled[k] = v; } else F.kept.push(KEPT[k]);
		}
		if (!F.slugTouched) F.slug = slugify(F.name);
		const have = lines(F.prompts);
		F.filePrompts = F.scan.items.map((x) => x.text).filter((t) => !have.some((p) => same(p, t)));
		F.prompts = [...have, ...F.filePrompts].join("\n");
	}
	if (w.competitors?.length) {
		const m = mergeCompetitors(F.competitors, w.competitors);
		F.competitors = m.text;
		F.fileComps = m.added;
	}
	// Tags are keyed by the exact stored wording, which may differ from the sheet's in capitals.
	const stored = create ? lines(F.prompts) : [...F.existingPrompts, ...F.archivedPrompts];
	for (const [text, t] of Object.entries(promptTags(F.book, F.scan))) F.tags[stored.find((p) => same(p, text)) || text] = t;
	F.warnings = w.warnings;
	const n = F.scan.items.length, kw = Object.values(F.tags).filter((t) => t.keyword).length;
	const fresh = F.scan.items.filter((x) => !promptStatus(x.text)).length;
	F.up = { ...F.up, state: "done", warn: !n, summary: `Read ${plural(n, "prompt")} (${kw} with a keyword) and ${plural(w.competitors?.length || 0, "competitor")}. ${create ? "They're in the form below; nothing is saved until you add the client." : `${fresh} new for this client. Nothing is saved until you save.`}` };
}
/** Why a prompt in the file isn't new for this form ("" when it is). */
function promptStatus(text) {
	if (F.mode === "create") return F.filePrompts.includes(text) ? "" : "Already typed";
	if (F.existingPrompts.some((p) => same(p, text))) return "Already tracked";
	if (F.archivedPrompts.some((p) => same(p, text))) return "Removed earlier; restore it on the client page";
	return "";
}

async function readWorkbook(file) {
	const form = F, token = (F.token = {});
	const current = () => F === form && F.token === token && $("cf");
	const book = await openWithProgress(file, (up) => { if (current()) { F.up = up; paintUpload(); } });
	if (!book || !current()) return;
	try {
		collect(); // what was typed while the file was opening
		const scan = scanList(book, "prompts");
		Object.assign(F, { book, scan });
		F.up = { name: file.name, size: file.size };
		applyFile();
		renderClientForm();
	} catch (err) {
		F.up = { state: "error", name: file.name, size: file.size, message: `Something in this file couldn't be understood (${err.message}). Your form is unchanged where possible; check it before saving.` };
		renderClientForm();
	}
}
function uploadCard() {
	return `${uploadHtml("cf-file", F.up, { label: "Choose a file or drop it here", hint: "Prompt library workbook, or any sheet with a Prompt column (.xlsx, .xls, .csv, .txt)", accept: SHEET_ACCEPT })}
		${F.scan && F.up?.state !== "busy" ? `${F.up?.state === "error" ? `<div class="up-warn">The earlier file is still in the form:</div>` : ""}${reviewHtml(F.scan, promptStatus)}
			${F.mode === "update" && F.scan.items.some((x) => !promptStatus(x.text)) ? `<label class="chk-inline"><input type="checkbox" id="f-addnew" ${F.addNew ? "checked" : ""}>Add the ${plural(F.scan.items.filter((x) => !promptStatus(x.text)).length, "new prompt")} to this client when I save (scraped from the next run)</label>` : ""}
			${F.kept?.length ? `<div class="up-warn">Kept what you had typed for: ${esc(F.kept.join(", "))}.</div>` : ""}
			${F.warnings.map((w) => `<div class="up-warn">${esc(w)}</div>`).join("")}` : ""}`;
}
function paintUpload() {
	const box = $("cf-upload");
	if (!box) return;
	box.innerHTML = uploadCard();
	bindUpload(box, "cf-file", readWorkbook, () => { collect(); undoFile(); Object.assign(F, { up: null, book: null, scan: null, token: null }); renderClientForm(); });
	if (F.scan) bindReview(box, F.book, F.scan, (scan) => { collect(); F.scan = scan; applyFile(); renderClientForm(); });
	$("f-addnew")?.addEventListener("change", (e) => { F.addNew = e.target.checked; });
}

// ---------- Google AI Overview keywords (adding a client) ----------
const aioLines = () => lines(F.aio).map(clean).filter((k, i, a) => k && a.findIndex((x) => same(x, k)) === i);
/** Puts a sheet's keywords in the box, replacing only what the previous sheet put there. */
function applyAioScan(scan) {
	const typed = lines($("f-aio").value).filter((k) => !F.aioAdded.includes(k));
	F.aioScan = scan;
	F.aioAdded = (scan?.items || []).map((x) => x.text).filter((t) => !typed.some((k) => same(k, t)));
	F.aio = $("f-aio").value = [...typed, ...F.aioAdded].join("\n");
}
/** Keywords in the client's own sheet that aren't in the box. Offered, never added unasked. */
function workbookKeywords() {
	const scan = F.book && scanList(F.book, "keywords");
	const have = aioLines();
	return scan && !scan.guessed ? { scan, fresh: scan.items.map((x) => x.text).filter((t) => !have.some((k) => same(k, t))) } : null;
}
function paintAio() {
	const box = $("aio-upload");
	if (!box) return;
	const wk = workbookKeywords(), s = F.aioScan, n = aioLines().length;
	box.innerHTML = `${wk?.fresh.length ? `<div class="aio-copy"><button class="btn" type="button" id="aio-copy">Copy ${plural(wk.fresh.length, "keyword")} from ${esc(F.book.name)}</button><span class="muted">From ${wk.scan.column ? `the "${esc(wk.scan.column)}" column` : "the sheet"}${wk.scan.tabName ? ` of the "${esc(wk.scan.tabName)}" tab` : ""}.</span></div>` : ""}
		${uploadHtml("cf-aio", F.aioUp, { label: "Upload a sheet of keywords", hint: "Any sheet with a Keyword column (.xlsx, .xls, .csv, .txt)", accept: SHEET_ACCEPT })}
		${s && F.aioUp?.state !== "busy" ? `${F.aioUp?.state === "error" ? `<div class="up-warn">The earlier sheet is still in the box:</div>` : ""}${reviewHtml(s, (t) => (F.aioAdded.includes(t) ? "" : "Already typed"))}` : ""}`;
	$("aio-count").textContent = n;
	$("aio-cost").textContent = n ? `About $${aioCost(n).toFixed(2)} each Monday for ${plural(n, "keyword")}.` : "Add keywords first.";
	const done = (scan) => { applyAioScan(scan); Object.assign(F.aioUp, { state: "done", warn: !scan.items.length, summary: scan.items.length ? "The keywords are in the box above; nothing is saved until you add the client." : "Read, but nothing could be taken from it." }); paintAio(); };
	bindUpload(box, "cf-aio", async (file) => {
		const form = F, token = (F.aioToken = {}), current = () => F === form && F.aioToken === token && $("aio-upload");
		const book = await openWithProgress(file, (up) => { if (current()) { F.aioUp = up; paintAio(); } });
		if (!book || !current()) return;
		F.aioBook = book;
		F.aioUp = { name: file.name, size: file.size };
		done(scanList(book, "keywords"));
	}, () => { applyAioScan(null); Object.assign(F, { aioToken: null, aioUp: null, aioBook: null }); paintAio(); });
	if (s) bindReview(box, F.aioBook, s, (scan) => { F.aioUp = { name: F.aioBook.name, size: F.aioBook.size }; done(scan); });
	$("aio-copy")?.addEventListener("click", () => { F.aio = $("f-aio").value = [...lines(F.aio), ...wk.fresh].join("\n"); paintAio(); });
}
/** Saves the keywords, then the Monday switch, for a client that was just added. → "" or what failed. */
async function storeAio(slug, keywords, monday) {
	if (!keywords.length) return "";
	const res = await call("admin_keywords", { p_slug: slug, p_action: "add", p_keywords: keywords });
	if (!res || res.error) {
		const why = errText(res?.error || "session");
		KW_RETRY = { slug, text: keywords.join("\n"), why: `The client was added, but these keywords weren't saved${monday ? " and the Monday AI Overview switch is still off" : ""}: ${why} Press "Add keywords" to try again.` };
		return "the AI Overview keywords weren't saved";
	}
	if (!monday) return "";
	const on = await call("admin_set_client_aio", { p_slug: slug, p_enabled: true });
	if (on && !on.error) return "";
	KW_RETRY = { slug, text: "", why: `The keywords are saved, but the Monday AI Overview switch couldn't be turned on: ${errText(on?.error || "session")} Turn it on here.` };
	return "the Monday AI Overview switch wasn't turned on";
}

// ---------- logo ----------
function logoHtml() {
	const src = F.logo?.url || (F.logoRemoved ? "" : F.icon);
	const initials = (F.name || "?").split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
	return `<div class="logo-row"><div class="logo-tile ${src ? "" : "initials"}">${src ? `<img src="${esc(src)}" alt="Client logo">` : esc(initials)}</div>
		<div class="logo-up">${uploadHtml("cf-logo", F.logoUp, { label: src ? "Replace the logo" : "Choose a logo or drop it here", hint: "Square works best. PNG, SVG, JPG or WebP, at least 128 px", accept: LOGO_ACCEPT, again: "Choose another" })}
		${F.icon && !F.logoUp ? (F.logoRemoved ? `<p class="muted">The logo is removed when you save. <button class="linkbtn" type="button" id="logo-undo">Keep it</button></p>` : `<button class="linkbtn danger" type="button" id="logo-remove">Remove the current logo</button>`) : ""}</div></div>`;
}
function paintLogo() {
	const box = $("cf-logobox");
	if (!box) return;
	box.innerHTML = logoHtml();
	bindUpload(box, "cf-logo", pickLogo, () => { F.logoToken = null; F.logo = null; F.logoUp = null; paintLogo(); });
	$("logo-remove")?.addEventListener("click", () => { F.logoRemoved = true; paintLogo(); });
	$("logo-undo")?.addEventListener("click", () => { F.logoRemoved = false; paintLogo(); });
}
async function pickLogo(file) {
	const form = F, token = (F.logoToken = {}), base = { name: file.name, size: file.size };
	F.logo = null;
	F.logoUp = { ...base, state: "busy", stage: "Checking the image" };
	paintLogo();
	const [r] = await Promise.all([prepareLogo(file).catch((err) => ({ error: err.message })), new Promise((done) => setTimeout(done, 350))]);
	if (F !== form || F.logoToken !== token) return;
	F.logo = r.error ? null : r;
	F.logoRemoved = false;
	F.logoUp = r.error ? { ...base, state: "error", message: r.error } : { ...base, state: "done", summary: r.summary };
	paintLogo();
}
/** Uploads or removes the logo for a saved client. → "" or why it failed (the form then offers a retry). */
async function storeLogo(slug) {
	if (!F.logo && !(F.logoRemoved && F.icon)) return "";
	const base = { name: F.logoUp?.name || "Logo", size: F.logoUp?.size };
	const show = (up) => { F.logoUp = up; paintLogo(); };
	try {
		if (F.logo) show({ ...base, state: "busy", stage: "Uploading the logo", pct: 0 });
		const res = await saveLogo(slug, F.logo, (pct) => show({ ...base, state: "busy", stage: "Uploading the logo", pct }));
		F.icon = res.icon_url || "";
		Object.assign(F, { logo: null, logoUp: null, logoRemoved: false });
		return "";
	} catch (err) {
		if (F.logo) show({ ...base, state: "done", summary: "Not uploaded yet. Save again to retry, or choose another image." });
		return err.message;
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
	// A logo that didn't upload while the client was being added is still here to retry.
	if (LOGO_RETRY?.slug === slug) Object.assign(F, { logo: LOGO_RETRY.logo, logoUp: LOGO_RETRY.logoUp });
	const retry = LOGO_RETRY?.slug === slug && LOGO_RETRY.why;
	LOGO_RETRY = null;
	renderClientForm();
	if (retry) $("cf-err").textContent = `The client was added, but the logo wasn't saved: ${retry}`;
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
	return `<details class="preview"><summary>Preview keywords and tags from the sheet (${ps.filter((p) => F.tags[p]).length} of ${ps.length} prompts tagged)</summary>
		<div class="scroll"><table><thead><tr><th>ID</th><th>Prompt</th><th>Keyword</th><th>Offering</th><th>Stage</th><th>Type</th></tr></thead><tbody>
		${ps.map((p) => { const t = F.tags[p] || {}; return `<tr><td class="muted">${esc(t.id || "")}</td><td>${esc(p)}</td><td>${esc(t.keyword || "")}${t.keywords?.length > 1 ? `<div class="muted">+${t.keywords.length - 1} more</div>` : ""}</td><td>${esc(t.offering || "")}</td><td>${esc(t.stage || "")}</td><td>${esc(t.prompt_type || "")}</td></tr>`; }).join("")}
		</tbody></table></div></details>`;
}

function renderClientForm() {
	const create = F.mode === "create";
	$("app").innerHTML = `
	<div class="topline"><h1><a href="${create ? "#" : `#client=${encodeURIComponent(F.slug)}`}" class="back" aria-label="Back">${icon('<path d="M15 18l-6-6 6-6"/>')}</a>${create ? "Add a client" : `Edit ${esc(F.name)}`}</h1>
		<div class="actions">${themeBtn()}</div></div>
	<form id="cf" class="cf" novalidate>
	<div class="card">
		<h2 class="card-h">${create ? "Start from the client's sheet" : "Update from the client's sheet"}</h2>
		<p class="muted">${create ? "The prompt library workbook fills the business details, prompts with their keywords, and competitors. A plain list of prompts works too." : "New prompts are added, prompts already tracked get the sheet's keywords and tags, and competitors are added."} What you typed yourself is never replaced.</p>
		<div id="cf-upload"></div>
	</div>

	<div class="card"><h2 class="card-h">Logo</h2>
		<p class="muted">Shown at the top left of the client's dashboard, on a white tile.</p>
		<div id="cf-logobox"></div>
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

	${create ? `<div class="card"><h2 class="card-h">Prompts <span class="muted" id="p-count">${lines(F.prompts).length}</span></h2>
		<p class="muted">One per line, as the client's customers would ask (max 500 characters each). Only prompts the client approved.</p>
		<label class="fld"><span class="sr">Prompts</span><textarea id="f-prompts" rows="8">${esc(F.prompts)}</textarea></label>
		<div id="tag-preview">${tagPreview()}</div></div>` : `<div class="card"><h2 class="card-h">Prompts</h2><p class="muted">${F.promptCount} active prompts. Add or remove them on the <a href="#client=${encodeURIComponent(F.slug)}">client page</a>, or add new ones from a sheet above.</p></div>`}

	${create ? `<div class="card"><div class="sec-title"><h2 class="card-h">Google AI Overview keywords <span class="muted" id="aio-count">0</span></h2>
			<label class="switch"><input type="checkbox" id="f-aio-on" ${F.aioActive ? "checked" : ""}><span class="track"></span><span>Monday AI Overview</span></label></div>
		<p class="muted">Optional. Keywords as people type them into Google, one per line. They're tracked separately from the prompts. The Monday switch also needs weekly scraping to be on for all clients. <span id="aio-cost"></span></p>
		<label class="fld"><span class="sr">Google AI Overview keywords</span><textarea id="f-aio" rows="5" placeholder="conveyancing solicitor riverton">${esc(F.aio)}</textarea></label>
		<div id="aio-upload"></div></div>` : `<div class="card"><h2 class="card-h">Google AI Overview keywords</h2><p class="muted">${plural(F.aioTotal, "active keyword")}, Monday AI Overview ${F.aioActive ? "on" : "off"}. Manage them on the <a href="#client=${encodeURIComponent(F.slug)}">client page</a>.</p></div>`}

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
		<div class="fld wide"><label class="chk-inline"><input type="checkbox" id="f-setcol" ${F.setColours ? "checked" : ""}>Set dashboard colours</label>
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
	if ($("f-aio")) { F.aio = v("f-aio"); F.aioActive = $("f-aio-on").checked; }
	if ($("f-user")) F.username = v("f-user");
	if ($("f-active")) F.active = $("f-active").checked;
	if ($("f-primary")) { F.primary = v("f-primary"); F.accent = v("f-accent"); }
	F.competitor_categories = F.competitor_categories.filter((c) => catNames().includes(c));
}

function payload() {
	const create = F.mode === "create";
	const prompts = lines(F.prompts);
	const tags = Object.fromEntries(Object.entries(F.tags).filter(([p]) => (create ? prompts : [...F.existingPrompts, ...F.archivedPrompts]).includes(p)));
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
	paintUpload();
	paintLogo();
	paintAio();
	if (F.mode === "create") {
		$("f-name").addEventListener("input", (e) => { if (!F.slugTouched) $("f-slug").value = slugify(e.target.value); });
		$("f-slug").addEventListener("input", () => { F.slugTouched = true; });
		// Only the count and preview: rebuilding the page here would swallow the click that left the box
		// (such as one on "Choose a file").
		$("f-prompts").addEventListener("input", (e) => { F.prompts = e.target.value; $("p-count").textContent = lines(F.prompts).length; });
		$("f-aio").addEventListener("input", (e) => { F.aio = e.target.value; $("aio-count").textContent = aioLines().length; });
		$("f-aio").addEventListener("change", () => setTimeout(paintAio, 250)); // after the click that left the box
		$("f-prompts").addEventListener("change", () => { $("tag-preview").innerHTML = tagPreview(); });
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
		const keywords = F.mode === "create" ? aioLines() : [];
		if (keywords.some((k) => k.length > LIMIT.keywords)) return err(`AI Overview: ${ERRORS.kw_too_long}`);
		if (keywords.length > 500) return err(`AI Overview: ${ERRORS.kw_too_many} This list has ${keywords.length}.`);
		if (F.mode === "create" && F.aioActive && !keywords.length) return err("Add at least one AI Overview keyword, or turn the Monday AI Overview switch off.");
		if (F.up?.state === "busy" || F.aioUp?.state === "busy" || F.logoUp?.state === "busy") return err("Wait for the file to finish loading, then save.");
		const btn = $("cf-save"), label = btn.textContent;
		const step = (t) => { btn.innerHTML = `<span class="spin"></span>${esc(t)}`; };
		const stop = (m) => { btn.disabled = false; btn.textContent = label; if (m) err(m); };
		$("cf-err").textContent = "";
		btn.disabled = true;

		const fresh = F.mode === "update" && F.addNew && F.scan ? F.scan.items.map((x) => x.text).filter((t) => !promptStatus(t)) : [];
		if (fresh.length) {
			step(`Adding ${plural(fresh.length, "prompt")}…`);
			const r = await call("admin_prompts", { p_slug: F.slug, p_action: "add", p_prompts: fresh });
			if (!r) return;
			if (r.error) return stop(`The new prompts weren't added and nothing was saved: ${errText(r.error)}`);
			F.existingPrompts.push(...fresh);
			F.promptCount = r.prompts ?? F.existingPrompts.length;
			body.prompt_tags = payload().prompt_tags;
		}
		step(F.mode === "create" ? "Adding the client…" : "Saving…");
		const res = await call("admin_save_client", { p_mode: F.mode, p_client: body });
		if (!res) return;
		if (res.error) return stop(`${fresh.length ? `${plural(fresh.length, "prompt")} added, but the other details weren't saved: ` : ""}${res.error === "competitor" ? `Competitor "${res.name}" is too short.` : errText(res.error)}`);
		if (keywords.length) step(`Adding ${plural(keywords.length, "keyword")}…`);
		const aioErr = await storeAio(res.slug, keywords, F.aioActive);
		if (F.logo) step("Uploading the logo…");
		const logoErr = await storeLogo(res.slug);
		if (F.mode === "create") {
			showPassword(res.username, res.password);
			const failed = [aioErr, logoErr && "the logo wasn't saved"].filter(Boolean);
			toast(failed.length ? `${body.name} added, but ${failed.join(" and ")}` : `${body.name} added with ${plural(body.prompts.length, "prompt")}${keywords.length ? ` and ${plural(keywords.length, "AI Overview keyword")}` : ""}`);
			if (logoErr) {
				LOGO_RETRY = { slug: res.slug, logo: F.logo, logoUp: F.logoUp, why: logoErr };
				location.hash = `#edit=${encodeURIComponent(res.slug)}`;
				return;
			}
		} else {
			if (logoErr) return stop(`Everything else is saved, but the logo wasn't: ${logoErr}`);
			toast(fresh.length ? `Saved, ${plural(fresh.length, "prompt")} added` : "Saved");
		}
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
