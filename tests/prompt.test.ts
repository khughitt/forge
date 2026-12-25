import { expect, test } from "bun:test";
import {
	gridPrompt,
	profileCellPrompt,
	profileSheetPrompt,
	replacementPrompt,
	stateSheetPrompt,
} from "../src/prompt/compose";
import {
	DISTINCT_LINE,
	FACE_DEFAULT_LINE,
	GUTTER_LINE,
	KEY_LINE,
	PROFILE_CLOSEUP_LINE,
	PROFILE_FRAMING_LINE,
	PROFILE_LIKENESS_LINE,
	PROFILE_REFERENCE_LINE,
	PROFILE_SO_FAR_LINE,
	SAME_SIZE_LINE,
	STATE_CONTRACT,
} from "../src/prompt/contract";
import { STATE_ORDER } from "../src/state";

const idea = { id: "i1", text: "a fox" };
const style = { id: "s1", text: "ink wash" };

test("gridPrompt numbers cells 1..n in reading order and names cols x rows", () => {
	const p = gridPrompt(
		[
			{ idea: { id: "a", text: "IDEA-A" }, style: { id: "x", text: "STYLE-X" } },
			{ idea: { id: "b", text: "IDEA-B" }, style: { id: "y", text: "STYLE-Y" } },
		],
		3,
		2,
	);
	expect(p).toContain("3 columns x 2 rows");
	const a = p.indexOf("IDEA-A");
	const b = p.indexOf("IDEA-B");
	expect(a).toBeGreaterThan(-1);
	expect(b).toBeGreaterThan(a);
	expect(p).toMatch(/Cell 1[^\n]*IDEA-A[^\n]*STYLE-X/);
	expect(p).toMatch(/Cell 2[^\n]*IDEA-B[^\n]*STYLE-Y/);
	expect(p).not.toContain("Cell 3");
	expect(p).toContain("remaining positions stay empty background");
});

test("gridPrompt includes KEY_LINE and GUTTER_LINE", () => {
	const p = gridPrompt([{ idea, style }], 1, 1);
	expect(p).toContain(KEY_LINE);
	expect(p).toContain(GUTTER_LINE);
	expect(p).not.toContain("remaining positions");
});

test("stateSheetPrompt contains every STATE_CONTRACT line verbatim, DISTINCT_LINE, KEY_LINE and GUTTER_LINE", () => {
	const p = stateSheetPrompt(idea, style, null);
	for (const s of STATE_ORDER) expect(p).toContain(STATE_CONTRACT[s]);
	expect(p).toContain(DISTINCT_LINE);
	expect(p).toContain(KEY_LINE);
	expect(p).toContain(GUTTER_LINE);
	expect(p).toContain(FACE_DEFAULT_LINE);
	expect(p).toContain("3 columns x 2 rows");
	const pos = STATE_ORDER.map((s) => p.indexOf(STATE_CONTRACT[s]));
	expect([...pos].sort((x, y) => x - y)).toEqual(pos);
});

test("stateSheetPrompt with a specialization keeps every contract line verbatim", () => {
	const p = stateSheetPrompt(idea, style, "SPECIAL-TEXT");
	for (const s of STATE_ORDER) expect(p).toContain(STATE_CONTRACT[s]);
	for (const l of [DISTINCT_LINE, KEY_LINE, GUTTER_LINE]) expect(p).toContain(l);
	expect(p).toContain("SPECIAL-TEXT");
});

test("stateSheetPrompt with a null specialization omits the Specialization heading", () => {
	expect(stateSheetPrompt(idea, style, null)).not.toContain("Specialization:");
	expect(stateSheetPrompt(idea, style, "SPECIAL-TEXT")).toContain("Specialization:\nSPECIAL-TEXT");
});

test("stateSheetPrompt with faceDefault false omits FACE_DEFAULT_LINE", () => {
	const p = stateSheetPrompt(idea, style, "SPECIAL-TEXT", false);
	expect(p).not.toContain(FACE_DEFAULT_LINE);
	expect(p).toContain("SPECIAL-TEXT");
});

test("replacementPrompt contains SAME_SIZE_LINE and the state's contract line", () => {
	const p = replacementPrompt(idea, style, "error", "TAKE-TEXT");
	expect(p).toContain(SAME_SIZE_LINE);
	expect(p).toContain(STATE_CONTRACT.error);
	expect(p).toContain(KEY_LINE);
	expect(p).toContain("TAKE-TEXT");
	expect(p).not.toContain(STATE_CONTRACT.idle);
	expect(replacementPrompt(idea, style, "error", null)).not.toContain("TAKE-TEXT");
});

test("replacementPrompt asks for the sheet's 3x2 layout with only the target cell drawn", () => {
	const p = replacementPrompt(idea, style, "error", null);
	expect(p).toContain("3 columns x 2 rows");
	expect(p).toContain(`Cell 5, error: ${STATE_CONTRACT.error}`);
	expect(p).toContain(
		"The reference images are the accepted six-state sheet for this character: 3 columns x 2 rows, one state per cell in reading order",
	);
	expect(p).toContain("Redraw only the error state from it, in the same layout: draw it in cell 5");
	expect(p).toContain("leave the other five cells empty background");
	expect(p).toContain(GUTTER_LINE);
	expect(p.match(/^Cell \d+/gm)).toEqual(["Cell 5"]);
	expect(replacementPrompt(idea, style, "idle", null)).toContain(`Cell 1, idle: ${STATE_CONTRACT.idle}`);
});

test("idea text with quotes, newlines and non-ASCII is carried unchanged", () => {
	const text = '  "quoted" <b>\nline two é中  ';
	const i = { id: "z", text };
	const st = { id: "z", text: "  <s>\nü " };
	expect(gridPrompt([{ idea: i, style: st }], 1, 1)).toContain(text);
	expect(gridPrompt([{ idea: i, style: st }], 1, 1)).toContain(st.text);
	expect(stateSheetPrompt(i, st, null)).toContain(text);
	expect(replacementPrompt(i, st, "done", null)).toContain(text);
	expect(replacementPrompt(i, st, "done", null)).toContain(st.text);
});

test("profileSheetPrompt asks for six close-ups in the sheet layout, with every contract line", () => {
	const p = profileSheetPrompt(idea, style, null, true);
	expect(p).toContain("3 columns x 2 rows");
	STATE_ORDER.forEach((s, i) => expect(p).toContain(`Cell ${i + 1}, ${s}: ${STATE_CONTRACT[s]}`));
	expect(p.match(/^Cell \d+/gm)?.length).toBe(6);
	expect(p).toContain(`Character: ${idea.text}`);
	expect(p).toContain(`Style: ${style.text}`);
	for (const line of [PROFILE_REFERENCE_LINE, PROFILE_CLOSEUP_LINE, PROFILE_LIKENESS_LINE, PROFILE_FRAMING_LINE]) {
		expect(p).toContain(line);
	}
	expect(p).toContain(KEY_LINE);
	expect(p).toContain(GUTTER_LINE);
	expect(p).toContain(FACE_DEFAULT_LINE);
	expect(p).not.toContain("Specialization:");
});

test("profileSheetPrompt drops the face line on request and carries a specialization", () => {
	const p = profileSheetPrompt(idea, style, "show state through the leaves", false);
	expect(p).not.toContain(FACE_DEFAULT_LINE);
	expect(p).toContain("Specialization:\nshow state through the leaves");
});

test("profileCellPrompt draws only its state's cell and names the second reference", () => {
	const p = profileCellPrompt(idea, style, "needs-input", null, null, true);
	expect(p).toContain("3 columns x 2 rows");
	expect(p.match(/^Cell \d+.*$/gm)).toEqual([`Cell 3, needs-input: ${STATE_CONTRACT["needs-input"]}`]);
	expect(p).toContain("draw it in cell 3 and leave the other five cells empty background");
	expect(p).toContain(PROFILE_SO_FAR_LINE);
	expect(p).toContain(PROFILE_CLOSEUP_LINE);
	expect(p).toContain(KEY_LINE);
	expect(p).toContain(GUTTER_LINE);
	expect(p).toContain(FACE_DEFAULT_LINE);
	expect(p).not.toContain("Take:");
	expect(p).not.toContain("Specialization:");
});

test("profileCellPrompt carries a take, a specialization and the face rule", () => {
	const p = profileCellPrompt(idea, style, "done", "eyes closed, smiling", "no face; leaves only", false);
	expect(p).toContain("Take: eyes closed, smiling");
	expect(p).toContain("Specialization:\nno face; leaves only");
	expect(p).not.toContain(FACE_DEFAULT_LINE);
	expect(p.match(/^Cell \d+/gm)).toEqual(["Cell 6"]);
});
