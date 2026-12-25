import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	KEY_BLEED,
	KEY_CONE_DEG,
	type Key,
	RECONSTRUCTION_EPSILON,
	RECONSTRUCTION_RESIDUAL,
	detectChroma,
	foreground,
	isBg,
	isKeyBleed,
	keyAngle,
	keyColor,
	keyMagenta,
	keyShadow,
	stripKeyRim,
	unmixAgainstKey,
} from "../src/image/key";
import { type Rgba, decodePng, encodePng } from "../src/image/png";

const FIXTURES = join(import.meta.dir, "fixtures", "art-rim");

type Rgb = [number, number, number];

// ---- unmix (v1 art-unmix.test.js) ----

const UKEY: Key = [255, 0, 255];
const upx = (...colours: Rgb[]) => Uint8Array.from(colours.flatMap((c) => [...c, 255]));

test("the constants are the ones rim.js shipped with", () => {
	expect(RECONSTRUCTION_EPSILON).toBe(5134);
	expect(RECONSTRUCTION_RESIDUAL).toBe(0.168833415931);
});

test("an exact 0.6 blend of donor over key unmixes to 0.6", () => {
	const alpha = unmixAgainstKey(upx([102, 24, 102], [0, 40, 0]), 0, 1, UKEY);
	expect(Math.abs((alpha as number) - 0.6)).toBeLessThan(1e-3);
});

test("a pixel equal to the key unmixes to 0, and one equal to the donor to 1", () => {
	expect(unmixAgainstKey(upx(UKEY, [0, 40, 0]), 0, 1, UKEY)).toBe(0);
	expect(unmixAgainstKey(upx([0, 40, 0], [0, 40, 0]), 0, 1, UKEY)).toBe(1);
});

test("a donor indistinguishable from the key refuses", () => {
	expect(unmixAgainstKey(upx([250, 5, 250], [250, 10, 250]), 0, 1, UKEY)).toBeNull();
});

test("a pixel off the donor-key line refuses on residual", () => {
	expect(unmixAgainstKey(upx([250, 250, 0], [0, 40, 0]), 0, 1, UKEY)).toBeNull();
});

// ---- rim (v1 art-rim.test.js) ----

const KEY: Key = [240, 20, 235];

function strip(colours: Rgb[]): Rgba {
	const w = colours.length;
	const buf = new Uint8Array(w * 4);
	colours.forEach(([r, g, b], x) => {
		buf[x * 4] = r;
		buf[x * 4 + 1] = g;
		buf[x * 4 + 2] = b;
		buf[x * 4 + 3] = 255;
	});
	return { w, h: 1, buf };
}
const ART: Rgb = [60, 120, 60];
const BG: Rgb = [240, 20, 235];
const mask = (n: number) => Uint8Array.from([...Array(n).fill(1), 0]);
const unit = (c: Rgb) => c.map((v) => v / 255) as Rgb;

test("a dark key-chromatic rim pixel is removed", () => {
	const image = strip([ART, ART, [88, 17, 80], BG]);
	expect(keyAngle(...unit([88, 17, 80]), KEY)).toBeLessThan(12);
	const { membership } = stripKeyRim(image, mask(3), KEY);
	expect([...membership]).toEqual([1, 1, 0, 0]);
});

test("a nearly black key-aligned coat pixel survives on the boundary", () => {
	const coat: Rgb = [45, 5, 42];
	expect(keyAngle(...unit(coat), KEY)).toBeLessThan(12);
	const { membership } = stripKeyRim(strip([ART, ART, coat, BG]), mask(3), KEY);
	expect([...membership]).toEqual([1, 1, 1, 0]);
});

test("dog-in-disguise's pink nose survives on the boundary", () => {
	const nose: Rgb = [221, 106, 141];
	expect(keyAngle(...unit(nose), KEY)).toBeGreaterThan(20);
	const { membership } = stripKeyRim(strip([ART, ART, nose, BG]), mask(3), KEY);
	expect([...membership]).toEqual([1, 1, 1, 0]);
});

test("a ramp-angle pixel alone on the boundary survives", () => {
	const ramp: Rgb = [148, 39, 82];
	const angle = keyAngle(...unit(ramp), KEY);
	expect(angle).toBeGreaterThan(12);
	expect(angle).toBeLessThan(22);
	const { membership } = stripKeyRim(strip([ART, ART, ramp, BG]), mask(3), KEY);
	expect([...membership]).toEqual([1, 1, 1, 0]);
});

test("a ramp-angle pixel behind a removed cone pixel is walked through", () => {
	const image = strip([ART, [148, 39, 82], [88, 17, 80], BG]);
	const result = stripKeyRim(image, mask(3), KEY);
	expect([...result.membership]).toEqual([1, 0, 0, 0]);
	expect(result.donor[1]).toBe(0);
	expect(result.donor[2]).toBe(0);
});

test("a doomed pixel chooses the lowest-flat-index surviving neighbour", () => {
	const w = 3;
	const h = 2;
	const buf = new Uint8Array(w * h * 4);
	const colours: Rgb[] = [[20, 80, 20], [130, 50, 128], ART, BG, BG, BG];
	colours.forEach((color, index) => {
		buf.set([...color, 255], index * 4);
	});
	const result = stripKeyRim({ w, h, buf }, Uint8Array.from([1, 1, 1, 0, 0, 0]), KEY);
	expect([...result.membership]).toEqual([1, 0, 1, 0, 0, 0]);
	expect(result.donor[1]).toBe(0);
});

test("the walk halts at art rather than running to the pass limit", () => {
	const image = strip([ART, ART, ART, [88, 17, 80], BG]);
	const { membership } = stripKeyRim(image, mask(4), KEY, { maxPasses: 24 });
	expect([...membership]).toEqual([1, 1, 1, 0, 0]);
});

test("the input mask is not mutated", () => {
	const original = mask(3);
	stripKeyRim(strip([ART, ART, [88, 17, 80], BG]), original, KEY);
	expect([...original]).toEqual([1, 1, 1, 0]);
});

test("a malformed key or mask is refused rather than guessed at", () => {
	expect(() => stripKeyRim(strip([ART]), Uint8Array.from([1]), null as unknown as Key)).toThrow(/\[r, g, b\] triple/);
	expect(() => stripKeyRim(strip([ART, ART]), Uint8Array.from([1]), KEY)).toThrow(/mask is 1 px/);
});

test("a removed rim pixel keeps encoded-sRGB coverage and its terminal donor", () => {
	const result = stripKeyRim(strip([[20, 80, 20], [130, 50, 128], BG]), mask(2), KEY);
	expect([...result.membership]).toEqual([1, 0, 0]);
	expect(result.coverage[1]).toBe(0.49890557393738866);
	expect(result.donor[1]).toBe(0);
});

test("a pixel whose eight neighbours die together has no final donor", () => {
	const w = 5;
	const h = 5;
	const buf = new Uint8Array(w * h * 4);
	const fg = new Uint8Array(w * h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const index = y * w + x;
			const inside = x > 0 && x < 4 && y > 0 && y < 4;
			buf.set([...(inside ? ([130, 50, 128] as Rgb) : BG), 255], index * 4);
			fg[index] = inside ? 1 : 0;
		}
	}
	const result = stripKeyRim({ w, h, buf }, fg, KEY);
	expect(result.membership[12]).toBe(0);
	expect(result.coverage[12]).toBe(0);
	expect(result.donor[12]).toBe(-1);
});

test("measured epsilon and residual refusals stay deleted and ungraded", () => {
	const residual = stripKeyRim(strip([[60, 120, 60], [88, 17, 80], BG]), mask(2), KEY);
	expect(Math.hypot(88 - 106.435, 17 - 94.201, 80 - 105.137) / 255).toBeGreaterThan(RECONSTRUCTION_RESIDUAL);
	expect(residual.coverage[1]).toBe(0);

	const closeDonor = strip([[239, 20, 235], [130, 50, 128], BG]);
	const epsilon = stripKeyRim(closeDonor, mask(2), KEY, { protectedMask: Uint8Array.from([1, 0, 0]) });
	expect((239 - 240) ** 2).toBeLessThan(RECONSTRUCTION_EPSILON);
	expect(epsilon.coverage[1]).toBe(0);
});

test("the reported sheets compile without opaque magenta", () => {
	for (const member of ["meerkat", "chartreux"]) {
		const image = decodePng(readFileSync(join(FIXTURES, `${member}.png`)));
		expect(detectChroma(image)).toBe("magenta");
		const { membership } = stripKeyRim(image, foreground(image), keyColor(image));
		let magenta = 0;
		for (let i = 0; i < membership.length; i++) {
			if (membership[i]) {
				const r = image.buf[i * 4];
				const g = image.buf[i * 4 + 1];
				const b = image.buf[i * 4 + 2];
				if (Math.min(r - g, b - g) > 60) magenta++;
			}
		}
		expect(magenta).toBeLessThan(150);
	}
});

// ---- keying (v1 art-keying.test.js, magenta cases) ----

const DKEY: Key = [240, 19, 205];
const px = (r: number, g: number, b: number): Rgb => [r / 255, g / 255, b / 255];

test("keyColor reads the sheet it is given, not a constant", () => {
	const sheet = (rgb: Rgb): Rgba => {
		const buf = new Uint8Array(4 * 4 * 4);
		for (let i = 0; i < 16; i++) {
			buf.set([...rgb, 255], i * 4);
		}
		return { w: 4, h: 4, buf };
	};
	expect(keyColor(sheet([237, 20, 215]))).toEqual([237, 20, 215]);
	expect(keyColor(sheet([237, 25, 236]))).toEqual([237, 25, 236]);
});

test("keyColor refuses a sheet that has no key rather than averaging its art", () => {
	const buf = new Uint8Array(4 * 4 * 4).fill(255);
	expect(() => keyColor({ w: 4, h: 4, buf })).toThrow(/not key/);
});

test("THE KEY IS BLEED", () => {
	expect(isKeyBleed(...px(240, 19, 205), DKEY)).toBe(true);
	expect(isKeyBleed(...px(247, 80, 209), DKEY)).toBe(true);
	expect(isKeyBleed(...px(212, 16, 186), DKEY)).toBe(true);
});

test("THE DOG'S NOSE IS NOT BLEED — and this is the test that matters", () => {
	expect(isKeyBleed(...px(221, 106, 141), DKEY)).toBe(false);
	expect(isBg(...px(221, 106, 141))).toBe(true);
	expect(isKeyBleed(...px(145, 105, 195), [240, 22, 238])).toBe(false);
});

test("the threshold sits in the measured valley, and both edges of it are real", () => {
	expect(KEY_BLEED).toBe(70);
});

test("A SHADOW IS THE KEY, DARKENED — which is an ANGLE from the key, not a DISTANCE to it", () => {
	expect(keyAngle(...px(150, 12, 128), DKEY)).toBeLessThan(3);
	expect(keyAngle(...px(73, 1, 63), DKEY)).toBeLessThan(5);
	expect(isKeyBleed(...px(150, 12, 128), DKEY)).toBe(false);
	expect(keyAngle(...px(221, 106, 141), DKEY)).toBeGreaterThan(KEY_CONE_DEG);
	expect(keyAngle(...px(145, 105, 195), [240, 22, 238])).toBeGreaterThan(KEY_CONE_DEG);
	expect(keyAngle(...px(30, 30, 30), DKEY)).toBeGreaterThan(KEY_CONE_DEG);
});

test("the cone is pinned BELOW the measured art floor", () => {
	expect(KEY_CONE_DEG).toBe(12);
});

test("THE OPENING IS WHAT SPARES EVERY CAT ITS RIM — the cone alone is a gun pointed at the art", () => {
	const W = 40;
	const H = 32;
	const buf = new Uint8Array(W * H * 4);
	const set = (x: number, y: number, rgb: Rgb) => buf.set([...rgb, 255], (y * W + x) * 4);
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, DKEY);
	for (let y = 4; y < 16; y++) for (let x = 4; x < 20; x++) set(x, y, [200, 170, 110]);
	for (let y = 3; y < 17; y++) {
		set(3, y, [170, 14, 145]);
		set(20, y, [170, 14, 145]);
	}
	for (let y = 20; y < 31; y++) for (let x = 6; x < 30; x++) set(x, y, [150, 12, 128]);

	expect(keyAngle(...px(170, 14, 145), DKEY)).toBeLessThan(KEY_CONE_DEG);
	expect(keyAngle(...px(150, 12, 128), DKEY)).toBeLessThan(KEY_CONE_DEG);

	const fg = new Uint8Array(W * H);
	for (let i = 0; i < W * H; i++) {
		fg[i] = buf[i * 4] === DKEY[0] && buf[i * 4 + 1] === DKEY[1] && buf[i * 4 + 2] === DKEY[2] ? 0 : 1;
	}
	const shadow = keyShadow({ w: W, h: H, buf }, fg, DKEY);
	const at = (x: number, y: number) => shadow[y * W + x];
	expect(at(15, 25)).toBe(1);
	expect(at(3, 10)).toBe(0);
	expect(at(20, 10)).toBe(0);
	expect(at(10, 8)).toBe(0);
});

test("a member with no shadow loses NOTHING — by construction, not by luck", () => {
	const W = 20;
	const H = 12;
	const buf = new Uint8Array(W * H * 4);
	const set = (x: number, y: number, rgb: Rgb) => buf.set([...rgb, 255], (y * W + x) * 4);
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, DKEY);
	for (let y = 3; y < 9; y++) for (let x = 3; x < 17; x++) set(x, y, [200, 170, 110]);
	for (let y = 2; y < 10; y++) {
		set(2, y, [190, 90, 150]);
		set(17, y, [190, 90, 150]);
	}
	const shadow = keyShadow({ w: W, h: H, buf }, new Uint8Array(W * H).fill(1), DKEY);
	expect(shadow.reduce((a, b) => a + b, 0)).toBe(0);
});

// ---- new in forge 2: the public surface ----

test("detectChroma names magenta for a magenta-cornered sheet and throws otherwise", () => {
	const image = decodePng(readFileSync(join(FIXTURES, "meerkat.png")));
	expect(detectChroma(image)).toBe("magenta");
	const grey = { w: 4, h: 4, buf: new Uint8Array(64).fill(128) };
	expect(() => detectChroma(grey)).toThrow(/magenta/);
});

test("keyMagenta clears the key to alpha 0 and keeps the art opaque", () => {
	const w = 8;
	const h = 8;
	const buf = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const art = x >= 2 && x < 6 && y >= 2 && y < 6;
			buf.set([...(art ? ([60, 120, 60] as Rgb) : BG), 255], (y * w + x) * 4);
		}
	}
	const out = keyMagenta({ w, h, buf });
	expect(out.w).toBe(w);
	expect(out.buf[(3 * w + 3) * 4 + 3]).toBe(255);
	expect([...out.buf.slice((3 * w + 3) * 4, (3 * w + 3) * 4 + 3)]).toEqual([60, 120, 60]);
	expect(out.buf[0 * 4 + 3]).toBe(0);
	expect(encodePng(out).length).toBeGreaterThan(0);
});

test("keyMagenta leaves fewer than 150 opaque magenta pixels in a real sheet", () => {
	const image = decodePng(readFileSync(join(FIXTURES, "meerkat.png")));
	const out = keyMagenta(image);
	let magenta = 0;
	for (let i = 0; i < image.w * image.h; i++) {
		if (out.buf[i * 4 + 3] === 0) continue;
		const r = out.buf[i * 4];
		const g = out.buf[i * 4 + 1];
		const b = out.buf[i * 4 + 2];
		if (Math.min(r - g, b - g) > 60) magenta++;
	}
	expect(magenta).toBeLessThan(150);
});

test("stripKeyRim handles custom coneDeg > rampDeg, borders, and protectedMask across passes", () => {
	// Pixels at [0, 1, 2] have angle ~15.8 deg: strictly between rampDeg (8) and coneDeg (18),
	// so pass 1 removes [2] and pass 2 must still remove [1] while stopping at protected [0].
	const mid: Rgb = [148, 39, 82];
	const angle = keyAngle(...unit(mid), KEY);
	expect(angle).toBeGreaterThan(8);
	expect(angle).toBeLessThan(18);
	const image = strip([mid, mid, mid, BG]);
	const res = stripKeyRim(image, mask(3), KEY, {
		coneDeg: 18,
		rampDeg: 8,
		protectedMask: Uint8Array.from([1, 0, 0, 0]),
	});
	expect([...res.membership]).toEqual([1, 0, 0, 0]);
	expect(res.donor[1]).toBe(0);
	expect(res.donor[2]).toBe(0);
});
