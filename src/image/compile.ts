import { SHEET, STATE_ORDER, type State } from "../state";
import { type Anchor, placeStates } from "./canvas";
import { type Cell, cutCells } from "./cut";
import { matteEdge } from "./edge";
import { keyMagenta } from "./key";
import { type Rgba, decodePng } from "./png";
import { keyViolet } from "./violet";

export function compileGrid(
	png: Uint8Array,
	cols: number,
	rows: number,
	violet: boolean | readonly boolean[] = false,
): Cell[] {
	const sheet = decodePng(png);
	if (violet === true || (Array.isArray(violet) && violet.length === cols * rows && violet.every(Boolean))) {
		return cutCells(keyViolet(sheet), cols, rows);
	}
	const opaque = matteEdge(sheet, keyMagenta(sheet));
	if (typeof violet !== "boolean" && violet.some(Boolean)) {
		return cutCells(opaque, cols, rows, { sheet: keyViolet(sheet), selected: violet });
	}
	return cutCells(opaque, cols, rows);
}

// Six states in reading order on one shared canvas; png is null for an empty cell, and an
// ambiguous cell still gets its png.
export function compileStateSheet(
	sheetPng: Uint8Array,
	anchor: Anchor,
	violet = false,
): Record<State, { cell: Cell; png: Uint8Array | null }> {
	const cells = compileGrid(sheetPng, SHEET.cols, SHEET.rows, violet);
	const present: Partial<Record<State, Rgba>> = {};
	for (const state of STATE_ORDER) {
		const img = cells[STATE_ORDER.indexOf(state)].img;
		if (img) present[state] = img;
	}
	const pngs = placeStates(present, anchor);
	const out = {} as Record<State, { cell: Cell; png: Uint8Array | null }>;
	for (const state of STATE_ORDER) out[state] = { cell: cells[STATE_ORDER.indexOf(state)], png: pngs[state] ?? null };
	return out;
}
