import { SHEET, STATE_ORDER, type State } from "../state";
import {
	DISTINCT_LINE,
	FACE_DEFAULT_LINE,
	GUTTER_LINE,
	KEY_LINE,
	PROFILE_CLOSEUP_LINE,
	PROFILE_DISTINCT_LINE,
	PROFILE_FRAMING_LINE,
	PROFILE_LIKENESS_LINE,
	PROFILE_REFERENCE_LINE,
	PROFILE_SO_FAR_LINE,
	SAME_SIZE_LINE,
	STATE_CONTRACT,
} from "./contract";

export type Idea = { id: string; text: string; translucency?: "violet" };

export type Style = { id: string; text: string };

function character(idea: Idea): string {
	if (!idea.translucency) return idea.text;
	return `${idea.text}. Paint the see-through material as solid, continuous violet shapes. Reserve violet for those surfaces, with neutral dark ink for opaque details and white or neutral gray for highlights. Keep the magenta ground out of the body.`;
}

export function gridPrompt(cells: { idea: Idea; style: Style }[], cols: number, rows: number): string {
	if (cells.length > cols * rows) {
		throw new Error(`gridPrompt: ${cells.length} cells do not fit a ${cols} x ${rows} grid (${cols * rows} cells)`);
	}
	const lines = [
		`Draw a grid of ${cols} columns x ${rows} rows, filled in reading order (left to right, top to bottom). Each cell holds one separate drawing of a single character.`,
		"",
		...cells.map((c, i) => `Cell ${i + 1}: ${character(c.idea)} -- style: ${c.style.text}`),
	];
	if (cells.length < cols * rows) {
		lines.push("", "The remaining positions stay empty background.");
	}
	lines.push("", `Use a ${KEY_LINE}`, GUTTER_LINE);
	return lines.join("\n");
}

export function stateSheetPrompt(idea: Idea, style: Style, specialization: string | null, faceDefault = true): string {
	const lines = [
		`Draw one character in ${SHEET.cols} columns x ${SHEET.rows} rows, six drawings in reading order (left to right, top to bottom), one per state.`,
		"",
		`Character: ${character(idea)}`,
		`Style: ${style.text}`,
		"",
		...STATE_ORDER.map((s, i) => `Cell ${i + 1}, ${s}: ${STATE_CONTRACT[s]}`),
		"",
		DISTINCT_LINE,
	];
	if (faceDefault) lines.push(FACE_DEFAULT_LINE);
	if (specialization !== null) lines.push("", "Specialization:", specialization);
	lines.push("", `Use a ${KEY_LINE}`, GUTTER_LINE);
	return lines.join("\n");
}

// A replacement is drawn in the sheet's own layout, in its state's cell, so it comes back at the
// sheet's cell scale (forge2-d7d15b: a single drawing came back 1.67x the sheet's figures).
export function replacementPrompt(idea: Idea, style: Style, state: State, take: string | null): string {
	const n = STATE_ORDER.indexOf(state) + 1;
	const lines = [
		`The reference images are the accepted six-state sheet for this character: ${SHEET.cols} columns x ${SHEET.rows} rows, one state per cell in reading order (left to right, top to bottom). Redraw only the ${state} state from it, in the same layout: draw it in cell ${n} and leave the other five cells empty background.`,
		"",
		`Character: ${character(idea)}`,
		`Style: ${style.text}`,
		"",
		`Cell ${n}, ${state}: ${STATE_CONTRACT[state]}`,
	];
	if (take !== null) lines.push("", `Take: ${take}`);
	lines.push("", SAME_SIZE_LINE, `Use a ${KEY_LINE}`, GUTTER_LINE);
	return lines.join("\n");
}

// What both profile prompts end with: the face rule, the specialization, the key and the gutters.
function profileTail(specialization: string | null, faceDefault: boolean): string[] {
	const lines: string[] = [];
	if (faceDefault) lines.push(FACE_DEFAULT_LINE);
	if (specialization !== null) lines.push("", "Specialization:", specialization);
	lines.push("", `Use a ${KEY_LINE}`, GUTTER_LINE);
	return lines;
}

// A profile board: six close-ups of one character in the sheet layout, drawn from the reference
// sheet of its accepted full figures.
export function profileSheetPrompt(
	idea: Idea,
	style: Style,
	specialization: string | null,
	faceDefault: boolean,
): string {
	return [
		`Draw six close-up portraits of one character in ${SHEET.cols} columns x ${SHEET.rows} rows, in reading order (left to right, top to bottom), one per state.`,
		PROFILE_REFERENCE_LINE,
		"",
		`Character: ${character(idea)}`,
		`Style: ${style.text}`,
		"",
		...STATE_ORDER.map((s, i) => `Cell ${i + 1}, ${s}: ${STATE_CONTRACT[s]}`),
		"",
		PROFILE_CLOSEUP_LINE,
		PROFILE_LIKENESS_LINE,
		PROFILE_FRAMING_LINE,
		PROFILE_DISTINCT_LINE,
		...profileTail(specialization, faceDefault),
	].join("\n");
}

// One close-up, drawn in the board's layout in its state's cell so it comes back at the board's
// scale, as a state replacement does.
export function profileCellPrompt(
	idea: Idea,
	style: Style,
	state: State,
	take: string | null,
	specialization: string | null,
	faceDefault: boolean,
): string {
	const n = STATE_ORDER.indexOf(state) + 1;
	const lines = [
		`The reference images show one character in ${SHEET.cols} columns x ${SHEET.rows} rows, one state per cell in reading order (left to right, top to bottom). Redraw only the ${state} close-up portrait, in the same layout: draw it in cell ${n} and leave the other five cells empty background.`,
		PROFILE_REFERENCE_LINE,
		PROFILE_SO_FAR_LINE,
		"",
		`Character: ${character(idea)}`,
		`Style: ${style.text}`,
		"",
		`Cell ${n}, ${state}: ${STATE_CONTRACT[state]}`,
	];
	if (take !== null) lines.push("", `Take: ${take}`);
	lines.push("", PROFILE_CLOSEUP_LINE, PROFILE_LIKENESS_LINE, ...profileTail(specialization, faceDefault));
	return lines.join("\n");
}
