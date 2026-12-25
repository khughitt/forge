import { expect, test } from "bun:test";
import { compileGrid, compileStateSheet } from "../src/image/compile";
import { type Rgba, decodePng, encodePng } from "../src/image/png";
import { STATE_ORDER } from "../src/state";

const W = 300;
const H = 200;

function magenta(): Rgba {
	const buf = new Uint8Array(W * H * 4);
	for (let i = 0; i < W * H; i++) buf.set([255, 0, 255, 255], i * 4);
	return { w: W, h: H, buf };
}

function rect(img: Rgba, x0: number, y0: number, x1: number, y1: number, px: number[] = [40, 150, 60, 255]) {
	for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) img.buf.set(px, (y * img.w + x) * 4);
}

// Cell centres of a 3x2 sheet: x in 50/150/250, y in 50/150. figure (cx, cy) of size sw x sh.
function figure(img: Rgba, col: number, row: number, sw = 50, sh = 50) {
	const cx = col * 100 + 50;
	const cy = row * 100 + 50;
	rect(img, cx - sw / 2, cy - sh / 2, cx + sw / 2, cy + sh / 2);
}

function sheet(skip: number[] = []): Rgba {
	const img = magenta();
	for (let i = 0; i < 6; i++) if (!skip.includes(i)) figure(img, i % 3, Math.floor(i / 3), 30 + i * 6, 40 + i * 4);
	return img;
}

const opaqueCount = (img: Rgba) => {
	let n = 0;
	for (let i = 3; i < img.buf.length; i += 4) if (img.buf[i] > 0) n++;
	return n;
};

test("a 5x5 detached sparkle survives compileStateSheet in its state's PNG", () => {
	const img = sheet();
	rect(img, 80, 20, 85, 25, [250, 220, 40, 255]); // sparkle inside cell 0, away from the figure
	const out = compileStateSheet(encodePng(img), "floor");
	const png = decodePng(out.idle.png as Uint8Array);
	let yellow = 0;
	for (let i = 0; i < png.buf.length; i += 4)
		if (png.buf[i + 3] === 255 && png.buf[i] === 250 && png.buf[i + 1] === 220) yellow++;
	expect(yellow).toBe(25);
});

test("compileStateSheet returns the six states keyed by STATES", () => {
	const out = compileStateSheet(encodePng(sheet()), "floor");
	expect(Object.keys(out)).toEqual([...STATE_ORDER]);
	const sizes = new Set<string>();
	for (const s of STATE_ORDER) {
		expect(out[s].cell.status).toBe("ok");
		const png = decodePng(out[s].png as Uint8Array);
		sizes.add(`${png.w}x${png.h}`);
	}
	expect(sizes.size).toBe(1);
});

test("an empty state cell gives png null and the rest still share a canvas", () => {
	const out = compileStateSheet(encodePng(sheet([3])), "floor");
	expect(out["needs-approval"].cell.status).toBe("empty");
	expect(out["needs-approval"].png).toBeNull();
	expect(out.idle.png).not.toBeNull();
});

test("compileGrid keys, edges and cuts a grid into cells", () => {
	const cells = compileGrid(encodePng(sheet([1])), 3, 2);
	expect(cells.map((c) => c.status)).toEqual(["ok", "empty", "ok", "ok", "ok", "ok"]);
	expect(opaqueCount(cells[0].img as Rgba)).toBeGreaterThan(0);
});
