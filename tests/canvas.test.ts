import { expect, test } from "bun:test";
import { placeProfile, placeStates, sharedCanvas, squareCanvas } from "../src/image/canvas";
import { type Rgba, decodePng } from "../src/image/png";

const solid = (w: number, h: number, px: [number, number, number, number]): Rgba => {
	const buf = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) buf.set(px, i * 4);
	return { w, h, buf };
};

const alphaAt = (img: Rgba, x: number, y: number) => img.buf[(y * img.w + x) * 4 + 3];

function lowestOpaqueRow(img: Rgba): number {
	let low = -1;
	for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (alphaAt(img, x, y) > 0) low = y;
	return low;
}

const states = () => ({
	idle: solid(20, 30, [200, 10, 10, 255]),
	working: solid(40, 12, [10, 200, 10, 255]),
	done: solid(8, 8, [10, 10, 200, 255]),
});

test("sharedCanvas gives all six the same size", () => {
	const out = sharedCanvas(states(), "floor");
	const sizes = Object.values(out).map((i) => [i.w, i.h]);
	expect(sizes.length).toBe(3);
	for (const s of sizes) expect(s).toEqual(sizes[0]);
	expect(sizes[0][0]).toBeGreaterThanOrEqual(40);
	expect(sizes[0][1]).toBeGreaterThanOrEqual(30);
});

test("sharedCanvas keeps each pixel's colour (no resampling)", () => {
	const src = solid(5, 5, [1, 2, 3, 255]);
	src.buf.set([9, 8, 7, 128], (2 * 5 + 2) * 4);
	const out = sharedCanvas({ a: src, b: solid(31, 17, [5, 5, 5, 255]) }, "floor").a;
	const seen = new Map<string, number>();
	for (let i = 0; i < out.buf.length; i += 4) {
		if (out.buf[i + 3] === 0) continue;
		const k = Array.from(out.buf.subarray(i, i + 4)).join(",");
		seen.set(k, (seen.get(k) ?? 0) + 1);
	}
	expect(Object.fromEntries(seen)).toEqual({ "1,2,3,255": 24, "9,8,7,128": 1 });
});

test("floor anchor aligns the lowest opaque row", () => {
	const out = sharedCanvas(states(), "floor");
	const rows = Object.values(out).map(lowestOpaqueRow);
	for (const r of rows) expect(r).toBe(rows[0]);
	expect(out.idle.h).toBe(30);
});

test("floor anchor centres each state horizontally", () => {
	const out = sharedCanvas(states(), "floor");
	const midX = (img: Rgba) => {
		const xs: number[] = [];
		for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (alphaAt(img, x, y) > 0) xs.push(x);
		return (Math.min(...xs) + Math.max(...xs)) / 2;
	};
	expect(Math.abs(midX(out.working) - midX(out.idle))).toBeLessThanOrEqual(1);
	expect(Math.abs(midX(out.done) - midX(out.idle))).toBeLessThanOrEqual(1);
});

test("center anchor centres each state on both axes", () => {
	const out = sharedCanvas(states(), "center");
	const mid = (img: Rgba) => {
		const ys: number[] = [];
		for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (alphaAt(img, x, y) > 0) ys.push(y);
		return (Math.min(...ys) + Math.max(...ys)) / 2;
	};
	expect(Math.abs(mid(out.working) - mid(out.idle))).toBeLessThanOrEqual(1);
	expect(Math.abs(mid(out.done) - mid(out.idle))).toBeLessThanOrEqual(1);
});

test("placeStates encodes a shared canvas over only the states present", () => {
	const src = states();
	const out = placeStates({ idle: src.idle, working: src.working }, "floor");
	expect(Object.keys(out).sort()).toEqual(["idle", "working"]);
	const a = decodePng(out.idle as Uint8Array);
	const b = decodePng(out.working as Uint8Array);
	expect([a.w, a.h]).toEqual([b.w, b.h]);
	expect(a.w).toBe(40);
});

test("squareCanvas pads the shared canvas to a square, floor kept, nothing resampled", () => {
	const wide = solid(60, 20, [200, 10, 10, 255]);
	const tall = solid(20, 50, [10, 200, 10, 255]);
	const out = squareCanvas({ wide, tall });
	const opaque = (img: Rgba): number => {
		let n = 0;
		for (let i = 3; i < img.buf.length; i += 4) if (img.buf[i] > 0) n++;
		return n;
	};
	for (const img of Object.values(out)) expect([img.w, img.h]).toEqual([60, 60]);
	expect(lowestOpaqueRow(out.wide as Rgba)).toBe(59);
	expect(lowestOpaqueRow(out.tall as Rgba)).toBe(59);
	expect(opaque(out.wide as Rgba)).toBe(60 * 20);
	expect(opaque(out.tall as Rgba)).toBe(20 * 50);
});

test("squareCanvas splits extra width left and right, the odd pixel on the right", () => {
	const out = squareCanvas({ a: solid(7, 10, [1, 2, 3, 255]) });
	const a = out.a as Rgba;
	expect([a.w, a.h]).toEqual([10, 10]);
	expect(alphaAt(a, 0, 5)).toBe(0);
	expect(alphaAt(a, 1, 5)).toBe(255);
	expect(alphaAt(a, 7, 5)).toBe(255);
	expect(alphaAt(a, 8, 5)).toBe(0);
});

test("placeProfile encodes the square canvases", () => {
	const out = placeProfile({ idle: solid(60, 20, [200, 10, 10, 255]), done: solid(20, 50, [10, 200, 10, 255]) });
	expect(Object.keys(out).sort()).toEqual(["done", "idle"]);
	const idle = decodePng(out.idle as Uint8Array);
	expect([idle.w, idle.h]).toEqual([60, 60]);
});
