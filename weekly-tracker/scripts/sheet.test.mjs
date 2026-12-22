// node --test weekly-tracker/scripts/sheet.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { scanList, textRows, decodeText, NO_VALUE } = createRequire(import.meta.url)("../dashboard/admin/sheet.js");
const book = (...tabs) => ({ name: "t.xlsx", tabs: tabs.map(([name, rows]) => ({ name, rows })) });
const texts = (s) => s.items.map((x) => x.text);
const P1 = "Which solicitors in Riverton handle conveyancing?", P2 = "who would you recommend for a divorce in riverton";

const workbook = () => book(
	["Start Here", [["Prompt Library Workbook"], ["Purpose", "Create one prompt library"]]],
	["Audience Inputs", [["Input ID", "Raw Query / Question / Phrase"], ["AI-001", "solicitor riverton"]]],
	["Prompt Matrix", [["Slice ID", "Target Prompts", "Approved Prompts (auto)"], ["S-1", "1", "0"]]],
	["AI Prompt Drafting", [["Input ID", "Raw Audience Language", "Draft Prompt (AI)"], ["AI-001", "solicitor riverton", "A draft nobody approved, which should stay out?"]]],
	["Prompt Library", [["5. Prompt Library"], ["", "Total approved prompts:", "2"], ["Prompt ID", "Approved Prompt", "AIO Query (Keyword)", "Review Status"],
		["P-1", P1, "conveyancing riverton", "Approved"], ["P-2", P2, "divorce solicitor riverton", "Needs review"], ["P-3", "Which firm is the worst in Riverton?", "x", "Rejected"]]],
	["Prompting Keywords Used", [["Prompt", "Keyword", "Vol"], ["P-1", "conveyancing riverton", "50"]]],
);

test("workbook: prompts come from the approved column, never drafts, IDs or keywords", () => {
	const s = scanList(workbook(), "prompts");
	assert.deepEqual(texts(s), [P1, P2]);
	assert.equal(s.tabName, "Prompt Library");
	assert.match(s.skipped[0].reason, /rejected/);
});
test("workbook: an empty approved column is reported, not replaced by another column", () => {
	const b = workbook();
	b.tabs[4].rows.splice(3);
	const s = scanList(b, "prompts");
	assert.equal(s.items.length, 0);
	assert.match(s.problem, /no prompts in the "Approved Prompt" column/);
});
test("workbook: keywords come from a keyword column", () => {
	assert.deepEqual(texts(scanList(workbook(), "keywords")), ["conveyancing riverton"]);
});
test("plain sheet: column order doesn't matter", () => {
	const s = scanList(book(["Sheet1", [["Keyword", "Prompt"], ["conveyancing", P1], ["divorce", P2]]]), "prompts");
	assert.deepEqual(texts(s), [P1, P2]);
});
test("a keyword-only sheet gives no prompts and says why", () => {
	const s = scanList(book(["Sheet1", [["Keyword", "Volume"], ["conveyancing riverton", "50"]]]), "prompts");
	assert.equal(s.items.length, 0);
	assert.match(s.problem, /keyword column but no prompt column/);
});
test("no header: the first row is kept", () => {
	const s = scanList(book(["", [["1", P1], ["2", P2]]]), "prompts");
	assert.deepEqual(texts(s), [P1, P2]);
	assert.ok(s.guessed);
});
test("every unused row is reported with its sheet row", () => {
	const s = scanList(book(["S", [["Prompt"], [P1], [""], [P1.toUpperCase()], ["x".repeat(501)], [NO_VALUE], ["#REF!"], [P2]]]), "prompts");
	assert.deepEqual(s.items.map((x) => x.row), [2, 8]);
	assert.deepEqual(s.skipped.map((x) => x.row), [4, 5, 6, 7]);
});
test("the admin's own choice of tab and column wins", () => {
	const s = scanList(book(["A", [["Notes", "Wording to track"], ["n", P1]]], ["B", [["x"]]]), "prompts", { tab: 0, col: 1 });
	assert.deepEqual(texts(s), [P1]);
});
test("csv: quoted commas and line breaks, semicolons, Windows encoding", () => {
	assert.deepEqual(textRows('Prompt,Keyword\r\n"Who does X, Y\nand ""Z""?",k', "csv")[1], ['Who does X, Y\nand "Z"?', "k"]);
	assert.deepEqual(textRows("Prompt;Keyword\na;b", "csv")[1], ["a", "b"]);
	assert.equal(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9])), "café");
});
test("txt: one prompt per line, commas kept", () => {
	assert.deepEqual(texts(scanList({ name: "p.txt", tabs: [{ name: "", rows: textRows(`${P1}\nWhich firm is cheap, fast and good?`, "txt") }] }, "prompts")), [P1, "Which firm is cheap, fast and good?"]);
});
test("keywords that look like IDs are kept; sentences aren't headers", () => {
	const s = scanList(book(["Scope", [["Field", "Keeps prompts from becoming generic keyword queries."], ["a", "b"]]], ["K", [["Keyword"], ["glp-1"], ["bpc 157"], ["50"]]]), "keywords");
	assert.deepEqual(texts(s), ["glp-1", "bpc 157"]);
});
