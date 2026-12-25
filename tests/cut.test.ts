import { expect, test } from "bun:test";
import { cutCells } from "../src/image/cut";
import type { Rgba } from "../src/image/png";

type Px = [number, number, number, number];
const INK: Px = [0, 40, 0, 255];

const blank = (w: number, h: number): Rgba => ({ w, h, buf: new Uint8Array(w * h * 4) });

// Paint the rectangle [x0, x1) x [y0, y1).
function rect(img: Rgba, x0: number, y0: number, x1: number, y1: number, px: Px = INK): void {
	for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) img.buf.set(px, (y * img.w + x) * 4);
}

const pixel = (img: Rgba, x: number, y: number): Px =>
	Array.from(img.buf.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4)) as Px;

function opaque(img: Rgba | null): number {
	if (!img) return 0;
	let n = 0;
	for (let i = 3; i < img.buf.length; i += 4) if (img.buf[i] > 0) n++;
	return n;
}

test("a figure whose wing crosses the nominal boundary stays whole in its own cell", () => {
	const img = blank(300, 200);
	rect(img, 20, 20, 81, 81); // body, cell 0
	rect(img, 81, 40, 121, 51); // wing, 20 px past x = 100
	rect(img, 130, 20, 181, 81);
	rect(img, 220, 20, 281, 81);
	rect(img, 20, 120, 81, 181);
	rect(img, 130, 120, 181, 181);
	rect(img, 220, 120, 281, 181);

	const cells = cutCells(img, 3, 2);
	expect(cells.map((c) => c.status)).toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);
	const first = cells[0].img as Rgba;
	expect([first.w, first.h]).toEqual([101, 61]);
	expect(opaque(first)).toBe(61 * 61 + 40 * 11);
	expect(pixel(first, 100, 25)).toEqual(INK); // wing tip
	const second = cells[1].img as Rgba;
	expect([second.w, second.h]).toEqual([51, 61]);
	expect(opaque(second)).toBe(51 * 61);
});

test("a separate sparkle beside a figure stays in that figure's cell", () => {
	const img = blank(200, 100);
	const sparkle: Px = [250, 230, 90, 128]; // graded alpha still counts as opaque
	rect(img, 20, 20, 81, 81);
	rect(img, 86, 10, 91, 15, sparkle);
	rect(img, 120, 20, 181, 81);

	const [left, right] = cutCells(img, 2, 1);
	expect(left.status).toBe("ok");
	const crop = left.img as Rgba;
	expect([crop.w, crop.h]).toEqual([71, 71]);
	expect(opaque(crop)).toBe(61 * 61 + 25);
	expect(pixel(crop, 66, 0)).toEqual(sparkle);
	expect(pixel(crop, 66, 70)).toEqual([0, 0, 0, 0]);
	expect(right.status).toBe("ok");
	expect(opaque(right.img)).toBe(61 * 61);
});

test("a cell with no figure is empty and does not take a neighbour's figure", () => {
	const img = blank(200, 100);
	rect(img, 85, 20, 186, 81); // starts 15 px left of the nominal boundary

	const [left, right] = cutCells(img, 2, 1);
	expect(left.status).toBe("empty");
	expect(left.img).toBeNull();
	expect(right.status).toBe("ok");
	expect(opaque(right.img)).toBe(101 * 61);
});

test("two similar-sized figures in one cell make it ambiguous", () => {
	const img = blank(200, 100);
	rect(img, 10, 30, 40, 70);
	rect(img, 55, 32, 85, 70);
	rect(img, 120, 20, 181, 81);

	const [left, right] = cutCells(img, 2, 1);
	expect(left.status).toBe("ambiguous");
	const crop = left.img as Rgba;
	expect([crop.w, crop.h]).toEqual([75, 40]);
	expect(opaque(crop)).toBe(30 * 40 + 30 * 38);
	expect(right.status).toBe("ok");
});

test("a two-stroke rune is ambiguous, and stays a single cell with both strokes", () => {
	const img = blank(200, 100);
	rect(img, 30, 15, 40, 85); // upright stroke
	rect(img, 48, 40, 75, 48); // cross stroke, detached
	rect(img, 120, 20, 181, 81);

	const cells = cutCells(img, 2, 1);
	expect(cells).toHaveLength(2);
	expect(cells[0].status).toBe("ambiguous");
	const crop = cells[0].img as Rgba;
	expect([crop.w, crop.h]).toEqual([45, 70]);
	expect(opaque(crop)).toBe(10 * 70 + 27 * 8);
	expect(pixel(crop, 0, 0)).toEqual(INK);
	expect(pixel(crop, 44, 25)).toEqual(INK);
	expect(pixel(crop, 14, 25)).toEqual([0, 0, 0, 0]); // the gap between strokes stays clear
	expect(cells[1].status).toBe("ok");
	expect(opaque(cells[1].img)).toBe(61 * 61);
});

test("a figure with a small detached prop stays ok", () => {
	const img = blank(200, 100);
	rect(img, 20, 20, 70, 70); // 2500 px
	rect(img, 75, 60, 85, 70); // 100 px prop, 4% of the figure
	rect(img, 120, 20, 181, 81);

	const [left] = cutCells(img, 2, 1);
	expect(left.status).toBe("ok");
	expect(opaque(left.img)).toBe(2500 + 100);
	expect((left.img as Rgba).w).toBe(65);
});

test("a 5x5 detached sparkle is kept in its cell", () => {
	const img = blank(200, 100);
	rect(img, 20, 30, 70, 80);
	rect(img, 40, 10, 45, 15); // 5x5, well clear of the figure
	rect(img, 120, 20, 181, 81);

	const [left] = cutCells(img, 2, 1);
	expect(left.status).toBe("ok");
	const crop = left.img as Rgba;
	expect([crop.w, crop.h]).toEqual([50, 70]);
	expect(opaque(crop)).toBe(2500 + 25);
	expect(pixel(crop, 20, 0)).toEqual(INK);
	expect(pixel(crop, 24, 4)).toEqual(INK);
});

test("4x4 sheet yields 16 cells in reading order", () => {
	const img = blank(400, 400);
	for (let row = 0; row < 4; row++) {
		for (let col = 0; col < 4; col++) {
			rect(img, col * 100 + 25, row * 100 + 25, col * 100 + 75, row * 100 + 75, [row * 4 + col, 0, 0, 255]);
		}
	}

	const cells = cutCells(img, 4, 4);
	expect(cells).toHaveLength(16);
	expect(cells.map((c) => c.index)).toEqual([...Array(16).keys()]);
	for (const cell of cells) {
		expect(cell.status).toBe("ok");
		expect(pixel(cell.img as Rgba, 25, 25)).toEqual([cell.index, 0, 0, 255]);
	}
});

test("a detached piece under a wing that crosses the boundary stays with its figure at the drawn gutter", () => {
	const img = blank(200, 100);
	rect(img, 20, 20, 81, 81); // body
	rect(img, 81, 30, 121, 41); // wing, crossing x = 100
	rect(img, 108, 45, 114, 51); // detached feather, centroid past the nominal boundary
	rect(img, 140, 20, 191, 81);

	const [left, right] = cutCells(img, 2, 1);
	expect(left.status).toBe("ok");
	expect(opaque(left.img)).toBe(61 * 61 + 40 * 11 + 36);
	expect(opaque(right.img)).toBe(51 * 61);
});

test("a neighbour's pixels inside a cell's box stay out of its crop", () => {
	const img = blank(200, 100);
	const other: Px = [200, 0, 0, 255];
	rect(img, 20, 20, 81, 81); // body
	rect(img, 81, 20, 130, 30); // arm reaching past x = 100, no gutter
	rect(img, 125, 40, 190, 90, other); // the neighbour, under the arm and inside the left box

	const [left, right] = cutCells(img, 2, 1);
	const crop = left.img as Rgba;
	expect([crop.w, crop.h]).toEqual([110, 61]);
	expect(opaque(crop)).toBe(61 * 61 + 49 * 10);
	expect(pixel(crop, 107, 40)).toEqual([0, 0, 0, 0]);
	expect(opaque(right.img)).toBe(65 * 50);
	expect(pixel(right.img as Rgba, 0, 0)).toEqual(other);
});

test("a sparkle whose gap to its figure is nearer the boundary than the drawn gutter stays with its figure", () => {
	const img = blank(200, 100);
	rect(img, 20, 20, 96, 81); // figure, ending 4 px short of x = 100
	rect(img, 99, 10, 104, 15); // its sparkle, 3 px gap, centroid past x = 100
	rect(img, 144, 20, 191, 81); // neighbour, after a 40 px drawn gutter

	const [left, right] = cutCells(img, 2, 1);
	expect(left.status).toBe("ok");
	expect(opaque(left.img)).toBe(76 * 61 + 25);
	expect(right.status).toBe("ok");
	expect(opaque(right.img)).toBe(47 * 61);
});

test("a drawn gutter running past the search window still beats a narrow sparkle gap inside it", () => {
	const img = blank(200, 100);
	rect(img, 30, 20, 70, 80); // figure
	rect(img, 74, 10, 78, 14); // its sparkle, 4 px gap inside the window
	rect(img, 165, 20, 191, 80); // a far neighbour: the gutter runs from 78 to past the window edge at 150

	const [left, right] = cutCells(img, 2, 1);
	expect(left.status).toBe("ok");
	expect(opaque(left.img)).toBe(40 * 60 + 16);
	expect(right.status).toBe("ok");
	expect(opaque(right.img)).toBe(26 * 60);
});

test("a sparkle beside the last figure does not fill the empty cell after it", () => {
	const img = blank(300, 100);
	rect(img, 20, 20, 80, 80);
	rect(img, 130, 20, 185, 80);
	rect(img, 189, 10, 194, 15); // the second figure's sparkle, 4 px gap, then an empty cell to the edge

	const [first, second, third] = cutCells(img, 3, 1);
	expect(first.status).toBe("ok");
	expect(second.status).toBe("ok");
	expect(opaque(second.img)).toBe(55 * 60 + 25);
	expect(third.status).toBe("empty");
	expect(third.img).toBeNull();
});

test("an empty bottom row stays empty when the row above has a sparkle near its figure", () => {
	const img = blank(100, 300);
	rect(img, 20, 20, 80, 80);
	rect(img, 20, 130, 80, 185);
	rect(img, 10, 189, 15, 194); // sparkle below the second figure, 4 px gap

	const [top, middle, bottom] = cutCells(img, 1, 3);
	expect(top.status).toBe("ok");
	expect(middle.status).toBe("ok");
	expect(opaque(middle.img)).toBe(60 * 55 + 25);
	expect(bottom.status).toBe("empty");
	expect(bottom.img).toBeNull();
});

test("a gutter overlapping two windows sets only the first boundary", () => {
	const img = blank(300, 100);
	rect(img, 20, 20, 60, 80); // cell 0
	rect(img, 172, 30, 192, 80); // a small cell-1 figure right of centre, after a run [60, 172) reaching window 2
	rect(img, 196, 20, 281, 80); // cell 2, 4 px after it

	const cells = cutCells(img, 3, 1);
	expect(cells.map((c) => c.status)).toEqual(["ok", "ok", "ok"]);
	expect(opaque(cells[1].img)).toBe(20 * 50);
	expect(opaque(cells[2].img)).toBe(85 * 60);
});

test("a margin reaching past the next nominal boundary leaves the boundary proportional", () => {
	const img = blank(300, 100);
	rect(img, 20, 20, 60, 80); // cell 0
	rect(img, 105, 20, 140, 80); // cell 1; the margin [140, 300) has its middle at 220, past x = 200
	const cells = cutCells(img, 3, 1);
	expect(cells.map((c) => c.status)).toEqual(["ok", "ok", "empty"]);
	expect(opaque(cells[1].img)).toBe(35 * 60);
});

test("cutCells refuses a grid that is not positive integers", () => {
	for (const [cols, rows] of [
		[0, 2],
		[2, -1],
		[1.5, 2],
		[2, Number.NaN],
	]) {
		expect(() => cutCells(blank(10, 10), cols, rows)).toThrow("must be positive integers");
	}
});

test("cutCells refuses a buffer whose length does not match its size", () => {
	expect(() => cutCells({ w: 4, h: 4, buf: new Uint8Array(4 * 4 * 4 - 1) }, 1, 1)).toThrow("63 bytes for a 4x4 image");
});

test("cutCells refuses an image smaller than its grid", () => {
	expect(() => cutCells(blank(3, 10), 4, 1)).toThrow("too small for a 4x1 grid");
	expect(() => cutCells(blank(10, 3), 1, 4)).toThrow("too small for a 1x4 grid");
});
