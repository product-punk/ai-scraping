// Upload controls shared by the client page (admin.js) and the client form (client-form.js):
// a drop zone that always shows what state the file is in (reading, done, failed and why), the
// review of a prompt or keyword list before it is saved, and the client logo.

const UP_ICON = {
	file: icon('<path d="M12 16V4M7 9l5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>'),
	ok: icon('<path d="M20 6L9 17l-5-5"/>'),
	bad: icon('<path d="M12 8v5M12 16.5v.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z"/>'),
};
const fileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** up: { state: "idle" | "busy" | "done" | "error", name, size, stage, pct, message, summary } */
function uploadHtml(id, up, { label, hint, accept, again = "Upload a new version" }) {
	const st = up?.state || "idle";
	const pick = (text, cls) => `<label class="${cls}"><input type="file" data-upfile="${id}" accept="${accept}"><span>${text}</span></label>`;
	if (st === "idle") return `<label class="drop" data-drop="${id}"><input type="file" data-upfile="${id}" accept="${accept}">
		<span class="up-ic">${UP_ICON.file}</span><span><b>${esc(label)}</b><span class="muted">${esc(hint)}</span></span></label>`;
	const meta = `<b class="up-name">${esc(up.name)}</b>${up.size ? ` <span class="muted">${fileSize(up.size)}</span>` : ""}`;
	if (st === "busy") return `<div class="upbox busy" role="status"><span class="up-ic"><span class="spin"></span></span><div class="up-main"><div>${meta}</div>
		<div class="muted">${esc(up.stage || "Reading the file")}…</div>
		<div class="bar ${up.pct == null ? "loop" : ""}"><i style="${up.pct == null ? "" : `width:${Math.round(up.pct)}%`}"></i></div></div></div>`;
	return `<div class="upbox ${up.warn ? "warn" : st}" data-drop="${id}" role="${st === "error" ? "alert" : "status"}"><span class="up-ic">${st === "error" || up.warn ? UP_ICON.bad : UP_ICON.ok}</span>
		<div class="up-main"><div>${meta}</div><div class="${st === "error" ? "up-err" : "muted"}">${esc(st === "error" ? up.message : up.summary)}</div></div>
		<div class="up-acts">${pick(st === "error" ? "Try again" : again, "upload sm")}<button class="linkbtn" type="button" data-upclear="${id}">Remove</button></div></div>`;
}
/** Binds the drop zone `id` inside `root`. */
function bindUpload(root, id, onFile, onClear) {
	root.querySelectorAll(`[data-upfile="${id}"]`).forEach((el) => el.addEventListener("change", () => {
		const file = el.files?.[0];
		el.value = ""; // so choosing the same (corrected) file again still counts as a change
		if (file) onFile(file);
	}));
	root.querySelectorAll(`[data-drop="${id}"]`).forEach((el) => {
		el.addEventListener("dragover", (e) => { e.preventDefault(); el.classList.add("over"); });
		el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("over"); });
		el.addEventListener("drop", (e) => {
			e.preventDefault();
			el.classList.remove("over");
			const file = e.dataTransfer?.files?.[0];
			if (file) onFile(file);
		});
	});
	root.querySelector(`[data-upclear="${id}"]`)?.addEventListener("click", onClear);
}
// A file dropped beside the zone would otherwise replace the page and lose the form.
for (const ev of ["dragover", "drop"]) window.addEventListener(ev, (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });

/** Opens a sheet, reporting each stage. Shown for at least a moment so the state change is visible. */
async function openWithProgress(file, onState) {
	const base = { name: file.name, size: file.size };
	onState({ ...base, state: "busy", stage: "Reading the file" });
	const seen = new Promise((r) => setTimeout(r, 450));
	try {
		const book = await openSheet(file, (stage) => onState({ ...base, state: "busy", stage }));
		await seen;
		return book;
	} catch (err) {
		await seen;
		onState({ ...base, state: "error", message: err.message });
		return null;
	}
}

// ---------- review of a list ----------
/** scan from scanList; status(text) → "" for new rows, or why the row won't be added. */
function reviewHtml(scan, status) {
	const one = scan.kind === "prompts" ? "prompt" : "keyword";
	const rows = scan.items.map((x) => ({ ...x, why: status(x.text) }));
	const fresh = rows.filter((x) => !x.why).length, known = rows.length - fresh, left = scan.skipped.length;
	const o = scan.options;
	const sel = (attr, opts, cur, name) => `<label class="fld">${name}<select ${attr}>${opts}</select></label>`;
	return `<div class="review">
		<div class="chips">${rows.length ? `<span class="pill info">${plural(rows.length, one)} found</span><span class="pill good">${fresh} new</span>` : ""}${known ? `<span class="pill off">${known} already here</span>` : ""}${left ? `<span class="pill warn">${plural(left, "row")} left out</span>` : ""}</div>
		${scan.problem ? `<div class="up-err" role="alert">${esc(scan.problem)}</div>` : ""}
		${scan.warnings.map((w) => `<div class="up-warn">${esc(w)}</div>`).join("")}
		<div class="from">
			${o.tabs.length > 1 ? sel("data-pick-tab", o.tabs.map((t) => `<option value="${t.i}" ${t.i === scan.tab ? "selected" : ""}>${esc(t.name)}</option>`).join(""), scan.tab, "Taken from tab") : ""}
			${sel("data-pick-col", `${scan.col == null ? `<option value="">Pick a column</option>` : ""}${o.cols.map((c) => `<option value="${c.i}" ${c.i === scan.col ? "selected" : ""}>${esc(c.label)} (${c.n})</option>`).join("")}`, scan.col, "Column")}
		</div>
		${rows.length ? `<div class="scroll tall"><table><thead><tr><th>Row</th><th>${one === "prompt" ? "Prompt" : "Keyword"}</th><th></th></tr></thead><tbody>
			${rows.map((x) => `<tr class="${x.why ? "dim" : ""}"><td class="num muted">${x.row}</td><td>${esc(x.text)}</td><td>${x.why ? `<span class="muted">${esc(x.why)}</span>` : `<span class="pill good">New</span>`}</td></tr>`).join("")}</tbody></table></div>` : ""}
		${left ? `<details class="preview" ${rows.length ? "" : "open"}><summary>Rows left out (${left}) and why</summary><div class="scroll tall"><table><tbody>
			${scan.skipped.map((x) => `<tr><td class="num muted">${x.row}</td><td>${esc(x.text.slice(0, 160))}</td><td class="muted">${esc(x.reason)}</td></tr>`).join("")}</tbody></table></div></details>` : ""}
	</div>`;
}
/** onPick(scan) with the list read again from the chosen tab/column. */
function bindReview(root, book, scan, onPick) {
	root.querySelector("[data-pick-tab]")?.addEventListener("change", (e) => onPick(scanList(book, scan.kind, { tab: Number(e.target.value) })));
	root.querySelector("[data-pick-col]")?.addEventListener("change", (e) => { if (e.target.value !== "") onPick(scanList(book, scan.kind, { tab: scan.tab, col: Number(e.target.value) })); });
}

// ---------- client logo ----------
const LOGO_ACCEPT = ".png,.jpg,.jpeg,.webp,.svg,.gif,.ico";
const LOGO_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", gif: "image/gif", ico: "image/x-icon" };
const LOGO_PX = 512;

/** Checks a logo by drawing it, and shrinks big pictures. → { blob, type, url (preview), summary } */
async function prepareLogo(file) {
	const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
	const type = LOGO_TYPES[ext];
	if (!type) throw new Error("Use a PNG, JPG, WebP, SVG, GIF or ICO image.");
	if (!file.size) throw new Error("This file is empty (0 bytes).");
	if (file.size > 15 * 1048576) throw new Error("This image is over 15 MB. Save a smaller version and try again.");
	const src = new Blob([await file.arrayBuffer()], { type });
	const url = URL.createObjectURL(src);
	const img = new Image();
	img.src = url;
	try { await img.decode(); } catch { URL.revokeObjectURL(url); throw new Error("This image can't be opened. It may be damaged, or a different type renamed to ." + ext + "."); }
	const w = img.naturalWidth, h = img.naturalHeight;
	const notes = [];
	if (type !== "image/svg+xml" && Math.max(w, h) < 128) notes.push(`only ${w}×${h} px, so it may look soft`);
	if (w && h && Math.max(w / h, h / w) > 2.2) notes.push("long and thin, so it will look small in the square tile; a square mark works better");
	const summary = (extra) => `Ready. It's uploaded when you save.${extra.length ? ` Note: it is ${extra.join(", and ")}.` : ""}`;
	if (type === "image/svg+xml" || (Math.max(w, h) <= LOGO_PX && src.size <= 1048576)) {
		if (src.size > 2097152) { URL.revokeObjectURL(url); throw new Error("This SVG is over 2 MB. Export a simpler one, or use a PNG."); }
		return { blob: src, type, url, summary: summary(notes) };
	}
	const k = Math.min(1, LOGO_PX / Math.max(w, h));
	const cv = document.createElement("canvas");
	cv.width = Math.max(1, Math.round(w * k)); cv.height = Math.max(1, Math.round(h * k));
	const g = cv.getContext("2d");
	g.imageSmoothingQuality = "high";
	g.drawImage(img, 0, 0, cv.width, cv.height);
	const blob = await new Promise((r) => cv.toBlob(r, "image/png"));
	URL.revokeObjectURL(url);
	if (!blob) throw new Error("The browser couldn't resize this image. Try a smaller one.");
	return { blob, type: "image/png", url: URL.createObjectURL(blob), summary: summary(notes) };
}

/** Uploads a prepared logo for a client: one-time ticket → Storage → save the address. Throws with a readable reason. */
async function saveLogo(slug, logo, onPct = () => {}) {
	const ask = async (fn, body) => {
		const res = await call(fn, { p_slug: slug, ...body });
		if (!res) throw new Error(ERRORS.session);
		if (res.error) throw new Error(/PGRST202|Could not find the function/.test(res.error) ? "the database isn't ready for logos yet (migration 20261222000000_admin_uploads.sql)." : errText(res.error));
		return res;
	};
	if (!logo) return ask("admin_set_logo", { p_path: null, p_url: null });
	const { path } = await ask("admin_logo_ticket", { p_type: logo.type });
	const cfg = window.TRACKER_CONFIG || {};
	await new Promise((resolve, reject) => {
		const x = new XMLHttpRequest();
		x.open("POST", `${cfg.url}/storage/v1/object/client-assets/${path}`);
		x.setRequestHeader("apikey", cfg.key);
		if (cfg.key.startsWith("eyJ")) x.setRequestHeader("Authorization", `Bearer ${cfg.key}`);
		x.setRequestHeader("Content-Type", logo.type);
		x.setRequestHeader("cache-control", "3600");
		x.timeout = 60000;
		x.upload.onprogress = (e) => { if (e.lengthComputable) onPct((e.loaded / e.total) * 100); };
		x.onload = () => {
			if (x.status < 300) return resolve();
			let why = "";
			try { why = JSON.parse(x.responseText).message || ""; } catch {}
			reject(new Error(`storage refused the file (${x.status}${why ? `: ${why}` : ""}).`));
		};
		x.onerror = () => reject(new Error("the connection dropped during the upload."));
		x.ontimeout = () => reject(new Error("the upload took too long."));
		x.send(logo.blob);
	});
	return ask("admin_set_logo", { p_path: path, p_url: `${cfg.url}/storage/v1/object/public/client-assets/${path}` });
}
