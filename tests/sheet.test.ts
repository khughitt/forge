import { expect, test } from "bun:test";
import { compileGrid } from "../src/image/compile";
import { type Rgba, encodePng } from "../src/image/png";
import { SHEET_MARGIN, composeSheet } from "../src/image/sheet";
import { STATE_ORDER, type State } from "../src/state";

const solid = (w: number, h: number, px: [number, number, number, number]): Rgba => {
	const buf = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) buf.set(px, i * 4);
	return { w, h, buf };
};

const at = (img: Rgba, x: number, y: number): number[] => [
	...img.buf.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4),
];

const MAGENTA = [255, 0, 255, 255];

// idle 30x40 and working 50x20 share a floor-anchored canvas of 50x40.
const two = (): Partial<Record<State, Rgba>> => ({
	idle: solid(30, 40, [20, 120, 40, 255]),
	working: solid(50, 20, [40, 60, 200, 255]),
});

test("composeSheet lays the states out 3 by 2 on opaque magenta, one margined cell each", () => {
	const sheet = composeSheet(two());
	expect(SHEET_MARGIN).toBe(40);
	expect([sheet.w, sheet.h]).toEqual([3 * (50 + 80), 2 * (40 + 80)]);
	expect(at(sheet, 0, 0)).toEqual(MAGENTA);
	// idle is centred in the 50 px canvas (10 px each side) and fills its height.
	expect(at(sheet, 40 + 10, 40)).toEqual([20, 120, 40, 255]);
	expect(at(sheet, 40 + 9, 40)).toEqual(MAGENTA);
	// working sits on the floor of cell 2: its 20 rows are the canvas's last 20.
	expect(at(sheet, 130 + 40, 40 + 20)).toEqual([40, 60, 200, 255]);
	expect(at(sheet, 130 + 40, 40 + 19)).toEqual(MAGENTA);
});

test("composeSheet blends a translucent pixel over the magenta", () => {
	const idle = solid(4, 4, [0, 0, 0, 255]);
	idle.buf.set([0, 0, 0, 128], 0);
	const sheet = composeSheet({ idle });
	const px = at(sheet, 40, 40);
	expect(Math.abs(px[0] - 127)).toBeLessThanOrEqual(1);
	expect(px[1]).toBe(0);
	expect(Math.abs(px[2] - 127)).toBeLessThanOrEqual(1);
	expect(px[3]).toBe(255);
});

test("composeSheet leaves an absent state's cell entirely magenta", () => {
	const sheet = composeSheet(two());
	const cw = 130;
	const ch = 120;
	for (const st of STATE_ORDER.slice(2)) {
		const i = STATE_ORDER.indexOf(st);
		const x0 = (i % 3) * cw;
		const y0 = Math.floor(i / 3) * ch;
		for (let y = y0; y < y0 + ch; y += 7)
			for (let x = x0; x < x0 + cw; x += 7) expect(at(sheet, x, y)).toEqual(MAGENTA);
	}
});

test("a composed sheet cuts back into its cells: present ok, absent empty", () => {
	const cells = compileGrid(encodePng(composeSheet(two())), 3, 2);
	expect(cells.map((c) => c.status)).toEqual(["ok", "ok", "empty", "empty", "empty", "empty"]);
	expect([cells[0]?.img?.w, cells[0]?.img?.h]).toEqual([30, 40]);
});

test("six states of six different sizes still cut back into six cells", () => {
	const sizes: [number, number][] = [
		[30, 40],
		[90, 20],
		[12, 70],
		[64, 64],
		[45, 33],
		[20, 21],
	];
	const states: Partial<Record<State, Rgba>> = {};
	STATE_ORDER.forEach((st, i) => {
		states[st] = solid(sizes[i]?.[0] as number, sizes[i]?.[1] as number, [30 + i * 20, 140, 60, 255]);
	});
	const cells = compileGrid(encodePng(composeSheet(states)), 3, 2);
	expect(cells.map((c) => c.status)).toEqual(Array(6).fill("ok"));
	expect(cells.map((c) => [c.img?.w, c.img?.h])).toEqual(sizes);
});

test("composeSheet refuses to compose nothing", () => {
	expect(() => composeSheet({})).toThrow();
});
