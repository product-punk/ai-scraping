// Reading an uploaded sheet (.xlsx, .xls, .csv, .tsv, .txt) and finding the prompts or keywords
// in it. Nothing here touches the page, so scripts/sheet.test.mjs can run it in Node.
//
// openSheet(file, onStage) → book { name, tabs: [{ name, rows }] }   rows[r][c] = text; r and c match the sheet
// scanList(book, "prompts" | "keywords", pick?) → the list, the rows left out and why, and the
// tab/column it came from. `pick` ({ tab, col }) is the admin's own choice of tab and column.
// Every row that isn't used is reported: an upload must never lose or swap rows silently.

const XLSX_SRC = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
const SHEET_ACCEPT = ".xlsx,.xls,.xlsm,.csv,.tsv,.txt";
const MAX_SHEET = 20 * 1024 * 1024;
const NO_VALUE = "#NOVALUE"; // a formula cell saved without its result
const LIMIT = { prompts: 500, keywords: 200 };

const uniq = (a) => [...new Set(a)];
const clean = (s) => String(s ?? "").replace(/[\s\u00a0\u200b\ufeff]+/g, " ").trim();
const norm = (h) => clean(h).toLowerCase().replace(/\(auto\)/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const colLetter = (i) => (i >= 26 ? colLetter(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + (i % 26));
const words = (s) => clean(s).split(" ").filter(Boolean).length;

// ---------- opening the file ----------
let xlsxLoading = null;
function loadXlsx() {
	if (window.XLSX) return Promise.resolve(window.XLSX);
	xlsxLoading ||= new Promise((resolve, reject) => {
		const s = document.createElement("script");
		const fail = () => { clearTimeout(timer); s.remove(); xlsxLoading = null; reject(new Error("The Excel reader didn't load. Check your internet connection and try again, or save the sheet as .csv and upload that.")); };
		const timer = setTimeout(fail, 20000);
		s.src = XLSX_SRC;
		s.onload = () => { clearTimeout(timer); window.XLSX ? resolve(window.XLSX) : fail(); };
		s.onerror = fail;
		document.head.appendChild(s);
	});
	return xlsxLoading;
}

/** CSV/TSV text → rows. Quoted cells may hold commas, quotes and line breaks. */
function parseDelimited(text, sep) {
	const rows = [];
	let row = [], cur = "", q = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (q) {
			if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
			else if (ch === '"') q = false;
			else cur += ch;
		} else if (ch === '"' && !cur.trim()) { q = true; cur = ""; }
		else if (ch === sep) { row.push(cur); cur = ""; }
		else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && text[i + 1] === "\n") i++;
			row.push(cur); rows.push(row); row = []; cur = "";
		} else cur += ch;
	}
	if (cur || row.length) { row.push(cur); rows.push(row); }
	return rows;
}
function textRows(text, ext) {
	if (ext === "txt" && !text.includes("\t")) return text.split(/\r\n|\r|\n/).map((l) => [l]);
	const first = text.split(/\r|\n/).find((l) => l.trim()) || "";
	const count = (c) => first.split(c).length - 1;
	const sep = ext !== "csv" ? "\t" : count("\t") > count(",") ? "\t" : count(";") > count(",") ? ";" : ",";
	return parseDelimited(text, sep);
}
function decodeText(bytes) {
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
	if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
	// Excel's plain "CSV" is saved in the Windows code page, not UTF-8.
	try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return new TextDecoder("windows-1252").decode(bytes); }
}

/** Cells by their real address. The size a file declares for a tab can be wrong, so it isn't used. */
function tabRows(XLSX, ws) {
	const rows = [];
	for (const [addr, cell] of Object.entries(ws || {})) {
		if (addr[0] === "!") continue;
		const { r, c } = XLSX.utils.decode_cell(addr);
		const v = cell.t === "e" ? cell.w || "#ERROR" : cell.v == null || cell.t === "z" ? (cell.f ? NO_VALUE : "") : cell.v instanceof Date ? cell.w || cell.v.toISOString() : cell.v;
		if (v === "") continue;
		(rows[r] ||= [])[c] = String(v);
	}
	return Array.from(rows, (r) => Array.from(r || [], (v) => v ?? ""));
}
function readBook(XLSX, bytes) {
	const wb = XLSX.read(bytes, { type: "array", sheetStubs: true });
	return wb.SheetNames.map((name) => ({ name, rows: tabRows(XLSX, wb.Sheets[name]) }));
}

async function openSheet(file, onStage = () => {}) {
	const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
	if (["gsheet", "numbers", "ods", "pdf", "doc", "docx"].includes(ext) || !SHEET_ACCEPT.split(",").includes(`.${ext}`))
		throw new Error(`${ext ? `.${ext} files` : "Files without an extension"} can't be read here. Save the sheet as Excel (.xlsx) or .csv and upload that.`);
	if (!file.size) throw new Error("This file is empty (0 bytes). If it's still syncing from a cloud folder, wait for it to finish and try again.");
	if (file.size > MAX_SHEET) throw new Error("This file is over 20 MB. Keep only the tabs you need and upload it again.");
	onStage("Reading the file");
	let bytes;
	try { bytes = new Uint8Array(await file.arrayBuffer()); }
	catch { throw new Error("The browser couldn't read this file. If it was changed or moved since you picked it, choose it again."); }
	const zip = bytes[0] === 0x50 && bytes[1] === 0x4b, ole = bytes[0] === 0xd0 && bytes[1] === 0xcf;
	let tabs;
	if (["csv", "tsv", "txt"].includes(ext) && !zip && !ole) tabs = [{ name: "", rows: textRows(decodeText(bytes), ext) }];
	else {
		if (ext !== "xls" && !zip && !ole) throw new Error("This isn't a real Excel file (it may only have been renamed). Open it, use Save As → Excel Workbook, and upload that.");
		onStage("Loading the Excel reader");
		const XLSX = await loadXlsx();
		onStage("Opening the tabs");
		try { tabs = readBook(XLSX, bytes); }
		catch (err) {
			throw new Error(/password|encrypt/i.test(err.message) ? "This workbook is password-protected. Remove the password and upload it again." : `This Excel file looks damaged and can't be opened (${err.message}). Open it in Excel, save a new copy and upload that.`);
		}
	}
	tabs = tabs.filter((t) => t.rows.some((r) => r.some((v) => clean(v))));
	if (!tabs.length) throw new Error("There's nothing in this file: every tab is empty.");
	return { name: file.name, size: file.size, tabs };
}

// ---------- finding the list ----------
// Header names, best first. Draft and count columns of the workbook are never taken as prompts.
const HEADS = {
	prompts: [
		(h) => /^((final|client) )?approved prompts?$/.test(h),
		(h) => /^((final|ai|chatgpt|tracked|search|ai search) )?prompts?( (text|wording))?$/.test(h),
		(h) => /^((search|ai) )?questions?$|^prompts? (or )?questions?$/.test(h),
		(h) => /^prompts?\b|\bprompts?$/.test(h) && !/\b(id|ids|no|number|type|opportunity|count|stage|volume|category|theme|topic|draft|total|core|target|trend|tier|keyword|keywords|status|notes?)\b/.test(h),
	],
	keywords: [
		(h) => /^((aio|target|primary|main|seo|google|focus) )*(keywords?|key ?phrases?|search terms?|search quer(y|ies)|quer(y|ies))$/.test(h),
		(h) => /\b(keywords?|key ?phrases?|search terms?)\b/.test(h) && !/\b(id|ids|volume|vol|difficulty|kd|count|intent|type|research|position|rank|used|notes?|raw)\b/.test(h),
	],
};
const isNumber = (s) => /^[\d.,%#\s/-]+$/.test(s);
const isId = (s) => isNumber(s) || /^[a-z]{1,5}[-_ ]?\d+$/i.test(s);
const looksLikeKeyword = (s) => words(s) <= 5 && !/\?\s*$/.test(s);
const looksLikePrompt = (s) => /\?\s*$/.test(s) || words(s) >= 9;
const HEAD_ROWS = 30; // workbook tabs have a title and totals above the header

function valuesBelow(tab, head, col) {
	return tab.rows.slice(head + 1).map((r) => clean(r[col])).filter((v) => v && v !== NO_VALUE);
}
/** Columns whose header names this kind of list, best first. */
function headerMatches(book, kind) {
	const out = [];
	book.tabs.forEach((tab, t) => tab.rows.slice(0, HEAD_ROWS).forEach((r, head) => r.forEach((cell, col) => {
		const h = norm(cell);
		const rank = h && words(h) <= 4 ? HEADS[kind].findIndex((f) => f(h)) : -1;
		if (rank < 0) return;
		const vals = valuesBelow(tab, head, col);
		// "Prompt" can also head a column of prompt IDs, and "Target prompts" one of counts.
		if (vals.length && vals.filter(kind === "prompts" ? isId : isNumber).length > vals.length / 2) return;
		const named = kind === "prompts" ? /prompt/i.test(tab.name) : /keyword/i.test(tab.name);
		out.push({ t, head, col, rank, named, n: vals.length, waiting: tab.rows.slice(head + 1).some((r2) => r2[col] === NO_VALUE) });
	})));
	return out.sort((a, b) => a.rank - b.rank || b.named - a.named || (b.n > 0) - (a.n > 0) || a.t - b.t || a.head - b.head);
}
/** The row that names a tab's columns when no known header is there: the first full row of short labels. */
function guessHead(tab) {
	const filled = (r) => r.filter((v) => clean(v)).length;
	const top = tab.rows.slice(0, HEAD_ROWS);
	const most = Math.max(0, ...top.map(filled));
	if (most < 2) return -1;
	const i = top.findIndex((r) => filled(r) === most);
	return top[i].every((v) => clean(v).length <= 60 && !/\?\s*$/.test(clean(v)) && !/^\d+$/.test(clean(v))) ? i : -1;
}
/** No header at all: a plain list. Prompts need a column that reads like prompts. */
function headless(book, kind) {
	// A workbook of several tabs is not a plain list: ask instead of guessing.
	if (book.tabs.length > 1) return null;
	const found = [];
	book.tabs.forEach((tab, t) => {
		const width = Math.max(...tab.rows.map((r) => r.length));
		for (let col = 0; col < width; col++) {
			const vals = valuesBelow(tab, -1, col).filter((v) => !isId(v));
			if (!vals.length) continue;
			const share = vals.filter(kind === "prompts" ? (v) => !looksLikeKeyword(v) : (v) => !looksLikePrompt(v)).length / vals.length;
			if (share >= 0.6) found.push({ t, col, n: vals.length });
		}
	});
	const best = kind === "prompts" ? found.sort((a, b) => b.n - a.n || a.col - b.col)[0] : found[0];
	return best ? { ...best, head: -1, guessed: true } : null;
}

/** Tabs and columns for the "Taken from" pickers. */
function sheetOptions(book, tabIndex, head) {
	const tab = book.tabs[tabIndex];
	const width = Math.max(0, ...tab.rows.map((r) => r.length));
	const cols = [];
	for (let i = 0; i < width; i++) {
		const vals = valuesBelow(tab, head, i);
		if (vals.length || clean(tab.rows[head]?.[i])) cols.push({ i, label: `${colLetter(i)}${head >= 0 && clean(tab.rows[head][i]) ? ` · ${clean(tab.rows[head][i]).slice(0, 50)}` : ""}`, n: vals.length });
	}
	return { tabs: book.tabs.map((t, i) => ({ i, name: t.name || book.name })), cols };
}

function scanList(book, kind, pick = null) {
	const matches = headerMatches(book, kind);
	let src;
	if (pick) {
		const own = matches.find((m) => m.t === pick.tab && (pick.col == null || m.col === pick.col));
		const near = headerMatches(book, "prompts").concat(headerMatches(book, "keywords")).find((m) => m.t === pick.tab);
		src = own || { t: pick.tab, col: pick.col ?? null, head: near ? near.head : guessHead(book.tabs[pick.tab]) };
	} else src = matches[0] || headless(book, kind);

	const out = { kind, tab: src?.t ?? 0, col: src?.col ?? null, tabName: "", column: "", guessed: !!src?.guessed, items: [], skipped: [], warnings: [], problem: "" };
	const tab = book.tabs[out.tab];
	const head = src ? src.head : guessHead(tab);
	out.tabName = tab.name;
	out.head = head;
	out.options = sheetOptions(book, out.tab, head);
	const one = kind === "prompts" ? "prompt" : "keyword";
	if (out.col == null) {
		out.problem = `No ${one} column was found. Name the column "${kind === "prompts" ? "Prompt" : "Keyword"}" and upload again, or pick the tab and column here.`;
		if (kind === "prompts" && headerMatches(book, "keywords").length) out.problem = `This file has a keyword column but no prompt column, so nothing was taken. ${out.problem.replace(/^No prompt column was found\. /, "")}`;
		return out;
	}
	out.column = head >= 0 ? clean(tab.rows[head][out.col]) : "";

	const heads = (tab.rows[head] || []).map(norm);
	const statusCol = heads.findIndex((h) => /^(review |approval )?status$/.test(h));
	const seen = new Map();
	tab.rows.slice(head + 1).forEach((r, i) => {
		const row = head + 2 + i, raw = r[out.col], text = clean(raw);
		const skip = (reason) => out.skipped.push({ row, text: raw === NO_VALUE ? "" : text, reason });
		if (!text) return;
		if (raw === NO_VALUE) return skip("Formula with no saved result. Open the file in Excel, save it, and upload it again.");
		if (/^#(REF|NAME|VALUE|N\/A|DIV\/0|NULL|NUM|ERROR|SPILL|CALC)/i.test(text)) return skip(`The cell shows an error (${text}).`);
		if (norm(text) === norm(out.column) && out.column) return skip("Repeated header row.");
		if ((kind === "prompts" ? isId : isNumber)(text)) return skip(`${kind === "prompts" ? "An ID or number" : "A number"}, not a ${one}.`); // "glp-1" is a real keyword
		if (kind === "prompts" && statusCol >= 0 && /reject/i.test(r[statusCol] || "")) return skip("Marked as rejected in the sheet.");
		if (text.length > LIMIT[kind]) return skip(`${text.length} characters long; the most allowed is ${LIMIT[kind]}.`);
		const k = text.toLowerCase();
		if (seen.has(k)) return skip(`Same as row ${seen.get(k)}.`);
		seen.set(k, row);
		out.items.push({ text, row, cells: Object.fromEntries(heads.map((h, c) => [h, r[c] === NO_VALUE ? "" : clean(r[c])]).filter(([h, v]) => h && v)) });
	});

	const n = out.items.length;
	const where = `${out.column ? `the "${out.column}" column` : `column ${colLetter(out.col)}`}${tab.name ? ` of the "${tab.name}" tab` : ""}`;
	if (!n) out.problem = out.skipped.length ? `No ${kind} could be used from ${where}: every row was left out (reasons below).` : `There are no ${kind} in ${where}. Fill it in and upload again, or pick another column.`;
	else {
		const odd = out.items.filter((x) => (kind === "prompts" ? looksLikeKeyword : looksLikePrompt)(x.text)).length;
		if (odd > n / 2) out.warnings.push(kind === "prompts" ? `Most of these look like keywords, not full prompts. Check that ${where} is the right one.` : `Most of these look like full prompts, not keywords. Check that ${where} is the right one.`);
		else if (odd && kind === "prompts") out.warnings.push(`${odd} of these ${odd === 1 ? "is" : "are"} very short and may be ${odd === 1 ? "a keyword" : "keywords"}.`);
		if (out.guessed) out.warnings.push(`The file has no header row, so ${where} was used. Check the list before adding it.`);
		if (n > 500) out.warnings.push(`A client can have at most 500 active ${kind}; this file has ${n}.`);
	}
	return out;
}

if (typeof module !== "undefined") module.exports = { readBook, textRows, decodeText, scanList, openSheet, NO_VALUE };
