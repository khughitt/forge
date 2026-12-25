import { expect, test } from "bun:test";
import { compileGrid, compileStateSheet } from "../src/image/compile";
import { type Rgba, decodePng, encodePng } from "../src/image/png";
import { gridPrompt, replacementPrompt, stateSheetPrompt } from "../src/prompt/compose";
import { newSession, registerIdeas } from "../src/session/model";

const violet = { id: "shard", text: "a crystal", translucency: "violet" } as const;
const style = { id: "ink", text: "ink" };

// Each drawing has a saturated violet body and dark ink eyes against the flat key.
function crystals(cols: number, rows: number) {
	const w = cols * 40;
	const h = rows * 40;
	const buf = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const u = x % 40;
			const v = y % 40;
			const body = u >= 8 && u < 32 && v >= 5 && v < 35;
			const eye = body && u >= 12 && u < 15 && v >= 19 && v < 22;
			buf.set(eye ? [30, 16, 39, 255] : body ? [162, 73, 215, 255] : [255, 0, 255, 255], 4 * (y * w + x));
		}
	}
	return encodePng({ w, h, buf });
}

function expectCrystal(img: Rgba | null) {
	expect(img).not.toBeNull();
	if (!img) return;
	expect(img.w).toBe(24);
	expect(img.h).toBe(30);
	expect(Array.from(img.buf.slice(0, 4))).toEqual([162, 73, 215, 97]);
	const eye = 4 * (14 * img.w + 4);
	expect(Array.from(img.buf.slice(eye, eye + 4))).toEqual([30, 16, 39, 255]);
}

test("only a marked grid cell keeps and grades its violet facets", () => {
	const png = crystals(2, 1);
	const cells = compileGrid(png, 2, 1, [false, true]);
	expect(cells[0]).toEqual(compileGrid(png, 2, 1)[0]);
	expectCrystal(cells[1]?.img ?? null);
});

test("all six packed state canvases retain the violet body and opaque eyes", () => {
	const states = compileStateSheet(crystals(3, 2), "floor", true);
	for (const state of Object.values(states)) {
		expect(state.cell.status).toBe("ok");
		expectCrystal(decodePng(state.png as Uint8Array));
	}
});

test("draw instructions reserve violet pigment for the marked material on every redraw", () => {
	for (const prompt of [
		gridPrompt([{ idea: violet, style }], 1, 1),
		stateSheetPrompt(violet, style, null),
		replacementPrompt(violet, style, "idle", null),
	]) {
		expect(prompt).toMatch(/violet/i);
		expect(prompt).toMatch(/neutral dark ink/i);
		expect(prompt).toMatch(/white.*highlights/i);
	}
});

test("one idea cannot change its translucency after registration", () => {
	const s = registerIdeas(newSession("gems"), [violet]);
	expect(() => registerIdeas(s, [{ id: violet.id, text: violet.text }])).toThrow(/translucency/);
});
