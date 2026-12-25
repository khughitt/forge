import { expect, test } from "bun:test";
import {
	BAND_IN,
	BAND_OUT,
	DONOR_DEPTH,
	type EdgeInputs,
	chebyshevDepth,
	edgeContext,
	edgeGrades,
	gradeEdgePixel,
	matteEdge,
} from "../src/image/edge";
import { type Key, keyMagenta, planKey } from "../src/image/key";
import type { Rgba } from "../src/image/png";

type Rgb = [number, number, number];

// ---- v1 art-edge-matte.test.js (edgeMatte is edgeGrades here) ----

const KEY: Key = [255, 0, 255];
const ART: Rgb = [0, 40, 0];
const blend = (a: number, colour: Rgb = ART): Rgb => colour.map((c, i) => Math.round(KEY[i] + a * (c - KEY[i]))) as Rgb;

type Paint = (x: number, y: number, rgb: Rgb, member?: boolean) => void;

function build(w: number, h: number, draw: (paint: Paint) => (x: number, y: number) => number) {
	const buf = new Uint8Array(w * h * 4);
	const membership = new Uint8Array(w * h);
	for (let i = 0; i < w * h; i++) buf.set([...KEY, 255], i * 4);
	const paint: Paint = (x, y, rgb, member = true) => {
		buf.set([...rgb, 255], (y * w + x) * 4);
		membership[y * w + x] = member ? 1 : 0;
	};
	const componentOf = draw(paint);
	const componentByPixel = new Int32Array(w * h).fill(-1);
	let count = 0;
	for (let i = 0; i < w * h; i++) {
		if (!membership[i]) continue;
		componentByPixel[i] = componentOf(i % w, Math.floor(i / w));
		count = Math.max(count, componentByPixel[i] + 1);
	}
	const sheet: Rgba = { w, h, buf };
	const inputs: EdgeInputs = {
		membership,
		componentByPixel,
		keptComponents: new Uint8Array(count).fill(1),
		key: KEY,
		rimCoverage: new Float64Array(w * h),
		rimDonor: new Int32Array(w * h).fill(-1),
	};
	return { sheet, inputs, at: (x: number, y: number) => y * w + x };
}

function block(extra: (paint: Paint) => void = () => {}) {
	return build(21, 21, (paint) => {
		for (let y = 6; y <= 14; y++) for (let x = 6; x <= 14; x++) paint(x, y, ART);
		extra(paint);
		return () => 0;
	});
}

test("band widths are one to three pixels and donor depth is one beyond BAND_IN", () => {
	expect(DONOR_DEPTH).toBe(BAND_IN + 1);
	expect(BAND_IN >= 1 && BAND_IN <= 3 && BAND_OUT >= 1 && BAND_OUT <= 3).toBe(true);
});

test("chebyshevDepth measures inward distance and caps it", () => {
	const mask = new Uint8Array(7 * 7).fill(1);
	const depth = chebyshevDepth(mask, 7, 7, 3, { borderIsOutside: true });
	expect([...depth.slice(21, 28)]).toEqual([1, 2, 3, 3, 3, 2, 1]);
	const open = chebyshevDepth(mask, 7, 7, 3, { borderIsOutside: false });
	expect(open.every((d) => d === 3)).toBe(true);
});

test("a known blend outside the block recovers its alpha within one 8-bit step", () => {
	const { sheet, inputs, at } = block((paint) => {
		paint(5, 10, blend(0.6), false);
		paint(5 - BAND_OUT, 10, blend(0.2), false);
	});
	const out = edgeGrades(sheet, inputs);
	expect(out.graded[at(5, 10)]).toBe(1);
	expect(Math.abs(out.coverage[at(5, 10)] - 0.6)).toBeLessThanOrEqual(1 / 255);
	expect(out.owner[at(5, 10)]).toBe(0);
	expect(out.graded[at(5 - BAND_OUT, 10)]).toBe(0);
});

test("a bright bleed pixel inside membership is graded down and gets a deep donor", () => {
	const { sheet, inputs, at } = block((paint) => paint(6, 10, blend(0.7), true));
	const out = edgeGrades(sheet, inputs);
	const i = at(6, 10);
	expect(out.graded[i]).toBe(1);
	expect(Math.abs(out.coverage[i] - 0.7)).toBeLessThanOrEqual(1 / 255);
	expect(out.donor[i]).toBeGreaterThanOrEqual(0);
	const ctx = edgeContext(sheet, inputs);
	expect(ctx.inDepth[out.donor[i]]).toBeGreaterThanOrEqual(DONOR_DEPTH);
});

test("an inside pixel that reconstructs to alpha 0 is graded, not left unmarked", () => {
	const { sheet, inputs, at } = block((paint) => paint(6, 10, KEY, true));
	const out = edgeGrades(sheet, inputs);
	expect(out.graded[at(6, 10)]).toBe(1);
	expect(out.coverage[at(6, 10)]).toBe(0);
});

test("a dark outline pixel against key keeps full coverage", () => {
	const { sheet, inputs, at } = build(21, 21, (paint) => {
		for (let y = 6; y <= 14; y++) for (let x = 6; x <= 14; x++) paint(x, y, [20, 20, 20]);
		return () => 0;
	});
	expect(edgeGrades(sheet, inputs).coverage[at(6, 10)]).toBe(1);
});

test("a residual refusal is not graded", () => {
	const { sheet, inputs, at } = block((paint) => paint(6, 10, [250, 250, 0], true));
	expect(edgeGrades(sheet, inputs).graded[at(6, 10)]).toBe(0);
});

test("donors never cross a narrow gap, and an outside pixel between two components is refused", () => {
	const { sheet, inputs, at } = build(31, 21, (paint) => {
		for (let y = 6; y <= 14; y++) {
			for (let x = 6; x <= 14; x++) paint(x, y, ART);
			for (let x = 16; x <= 24; x++) paint(x, y, [0, 0, 120]);
		}
		paint(15, 10, blend(0.5), false);
		return (x) => (x <= 14 ? 0 : 1);
	});
	const out = edgeGrades(sheet, inputs);
	for (let i = 0; i < 31 * 21; i++) {
		if (!out.graded[i] || !inputs.membership[i]) continue;
		expect(inputs.componentByPixel[out.donor[i]]).toBe(inputs.componentByPixel[i]);
	}
	expect(out.graded[at(15, 10)]).toBe(0);
});

test("an outside pixel next to a discarded component is not graded", () => {
	const { sheet, inputs, at } = block((paint) => paint(5, 10, blend(0.5), false));
	inputs.keptComponents[0] = 0;
	expect(edgeGrades(sheet, inputs).graded[at(5, 10)]).toBe(0);
});

test("a part thinner than the donor depth keeps its hard edge", () => {
	const { sheet, inputs, at } = build(41, 21, (paint) => {
		for (let y = 6; y <= 14; y++) for (let x = 6; x <= 14; x++) paint(x, y, ART);
		for (let x = 15; x <= 34; x++) {
			paint(x, 9, ART);
			paint(x, 10, ART);
		}
		paint(34, 11, blend(0.5), false);
		return () => 0;
	});
	const out = edgeGrades(sheet, inputs);
	expect(out.graded[at(30, 9)]).toBe(0);
	expect(out.graded[at(34, 11)]).toBe(0);
});

test("art touching the sheet border grades without reading out of bounds", () => {
	const { sheet, inputs, at } = build(12, 12, (paint) => {
		for (let y = 0; y <= 8; y++) for (let x = 0; x <= 8; x++) paint(x, y, ART);
		paint(0, 0, blend(0.5), true);
		paint(9, 4, blend(0.5), false);
		return () => 0;
	});
	const out = edgeGrades(sheet, inputs);
	expect(out.graded[at(0, 0)]).toBe(1);
	expect(out.graded[at(9, 4)]).toBe(1);
});

test("an enclosed key pocket is graded with its surrounding component as owner", () => {
	const { sheet, inputs, at } = build(21, 21, (paint) => {
		for (let y = 4; y <= 16; y++) for (let x = 4; x <= 16; x++) paint(x, y, ART);
		paint(10, 10, blend(0.5), false);
		return () => 0;
	});
	const out = edgeGrades(sheet, inputs);
	expect(out.graded[at(10, 10)]).toBe(1);
	expect(out.owner[at(10, 10)]).toBe(0);
});

test("a donor beyond DONOR_RADIUS is never used, even inside the scanned square", () => {
	const { sheet, inputs, at } = build(35, 35, (paint) => {
		for (let y = 20; y <= 28; y++) for (let x = 20; x <= 28; x++) paint(x, y, ART);
		paint(18, 18, ART);
		paint(19, 19, ART);
		paint(17, 17, blend(0.5), true);
		return () => 0;
	});
	expect(50).toBeGreaterThan((BAND_IN + BAND_OUT + 2) ** 2);
	expect(edgeGrades(sheet, inputs).graded[at(17, 17)]).toBe(0);
});

test("a pixel rim already graded keeps rim and is not graded again", () => {
	const { sheet, inputs, at } = block((paint) => paint(5, 10, blend(0.6), false));
	inputs.rimCoverage[at(5, 10)] = 0.5;
	inputs.rimDonor[at(5, 10)] = at(6, 10);
	expect(edgeGrades(sheet, inputs).graded[at(5, 10)]).toBe(0);
});

test("the pass equals gradeEdgePixel applied in reversed and shuffled order", () => {
	const { sheet, inputs } = block((paint) => {
		paint(5, 10, blend(0.6), false);
		paint(6, 6, blend(0.3), true);
		paint(14, 14, KEY, true);
	});
	const out = edgeGrades(sheet, inputs);
	const ctx = edgeContext(sheet, inputs);
	const order = [...Array(sheet.w * sheet.h).keys()];
	const shuffled = order
		.slice()
		.reverse()
		.sort((a, b) => ((a * 7919) % 101) - ((b * 7919) % 101));
	for (const sequence of [order.slice().reverse(), shuffled]) {
		for (const i of sequence) {
			const graded = gradeEdgePixel(i, ctx);
			expect(out.graded[i]).toBe(graded ? 1 : 0);
			if (graded) {
				expect(out.coverage[i]).toBe(graded.alpha);
				expect(out.donor[i]).toBe(graded.donor);
				expect(out.owner[i]).toBe(graded.owner);
			}
		}
	}
});

test("transposing a tie-free fixture transposes the result", () => {
	const draw = (t: boolean) =>
		build(21, 21, (paint) => {
			const p: Paint = (x, y, c, m) => (t ? paint(y, x, c, m) : paint(x, y, c, m));
			for (let y = 6; y <= 14; y++) for (let x = 6; x <= 12; x++) p(x, y, ART, true);
			p(5, 9, blend(0.4), false);
			return () => 0;
		});
	const a = draw(false);
	const b = draw(true);
	const outA = edgeGrades(a.sheet, a.inputs);
	const outB = edgeGrades(b.sheet, b.inputs);
	for (let y = 0; y < 21; y++) {
		for (let x = 0; x < 21; x++) {
			expect(outA.graded[a.at(x, y)]).toBe(outB.graded[b.at(y, x)]);
			expect(outA.coverage[a.at(x, y)]).toBe(outB.coverage[b.at(y, x)]);
		}
	}
});

// ---- new in forge 2: matteEdge on whole images ----

function sheetWithBlock(): Rgba {
	const w = 21;
	const h = 21;
	const buf = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) buf.set([...KEY, 255], i * 4);
	for (let y = 6; y <= 14; y++) for (let x = 6; x <= 14; x++) buf.set([...ART, 255], (y * w + x) * 4);
	// a half-blend pixel just outside the block and one just inside its left edge
	buf.set([...blend(0.5), 255], (10 * w + 5) * 4);
	buf.set([...blend(0.7), 255], (12 * w + 6) * 4);
	// a dark key-aligned rim pixel (rim-graded path) outside the block's top edge
	buf.set([...blend(0.65), 255], (5 * w + 10) * 4);
	return { w, h, buf };
}

test("matteEdge grades one pixel band, keeps the interior opaque and the background clear", () => {
	const sheet = sheetWithBlock();
	const keyed = keyMagenta(sheet);
	const out = matteEdge(sheet, keyed);
	const a = (x: number, y: number) => out.buf[(y * 21 + x) * 4 + 3];
	expect(a(10, 10)).toBe(255);
	expect(a(0, 0)).toBe(0);
	expect(a(2, 10)).toBe(0);
	// graded band: 0.5 blend outside (5,10), 0.7 blend inside (6,12), within one 8-bit step
	expect(Math.abs(a(5, 10) - 128)).toBeLessThanOrEqual(1);
	expect(Math.abs(a(6, 12) - 179)).toBeLessThanOrEqual(1);
	// the dark rim pixel is removed from the mask by the rim pass and graded from its coverage
	const { rim } = planKey(sheet);
	expect(keyed.buf[(5 * 21 + 10) * 4 + 3]).toBe(0);
	expect(rim.coverage[5 * 21 + 10]).toBeGreaterThan(0);
	expect(Math.abs(a(10, 5) - 166)).toBeLessThanOrEqual(1);
	// band width is one pixel: nothing two or more away from the block is touched
	for (let y = 0; y < 21; y++) {
		for (let x = 0; x < 21; x++) {
			if (x < 4 || x > 16 || y < 4 || y > 16) expect(a(x, y)).toBe(0);
		}
	}
	// no magenta survives at any alpha: graded pixels carry the donor colour
	for (let i = 0; i < 21 * 21; i++) {
		if (out.buf[i * 4 + 3] > 0) expect([...out.buf.slice(i * 4, i * 4 + 3)]).toEqual([...ART]);
	}
});

test("matteEdge refuses a keyed image that does not come from keyMagenta of the sheet", () => {
	const sheet = sheetWithBlock();
	const keyed = keyMagenta(sheet);
	keyed.buf[(10 * 21 + 10) * 4 + 3] = 0;
	expect(() => matteEdge(sheet, keyed)).toThrow(/keyed/);
	expect(() => matteEdge(sheet, { w: 3, h: 3, buf: new Uint8Array(36) })).toThrow(/size/);
});

// A key sheet with ink painted on `art` pixels and a half blend on `blends` pixels.
function inkSheet(w: number, h: number, art: (x: number, y: number) => boolean, blends: [number, number][]): Rgba {
	const buf = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) buf.set([...(art(x, y) ? ART : KEY), 255], (y * w + x) * 4);
	for (const [x, y] of blends) buf.set([...blend(0.5), 255], (y * w + x) * 4);
	return { w, h, buf };
}

test("matteEdge joins parts touching only at a corner into one component", () => {
	// Two blocks meet diagonally at (10, 10)-(11, 11); (11, 10) borders both, so it is graded
	// only when the corner joins them.
	const sheet = inkSheet(
		22,
		22,
		(x, y) => (x >= 4 && x <= 10 && y >= 4 && y <= 10) || (x >= 11 && x <= 17 && y >= 11 && y <= 17),
		[[11, 10]],
	);
	const out = matteEdge(sheet, keyMagenta(sheet));
	expect(Math.abs(out.buf[(10 * 22 + 11) * 4 + 3] - 128)).toBeLessThanOrEqual(1);
});

test("matteEdge does not join a part on the right edge to one on the left edge of the next row", () => {
	// A thin part at the right edge has no deep donor; the part at the left edge is four
	// pixels from (4, 8). A row wrap would join them and lend the left part's donor.
	const sheet = inkSheet(8, 16, (x, y) => y >= 3 && y <= 12 && (x <= 2 || x >= 6), [[5, 8]]);
	const out = matteEdge(sheet, keyMagenta(sheet));
	expect(out.buf[(8 * 8 + 5) * 4 + 3]).toBe(0);
});
