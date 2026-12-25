// Magenta keying, ported from v1 tools/art/lib/{keying,rim,unmix}.js. Thresholds are v1's.
//
// No model produces real transparency: asked for it, they paint a picture of it and return an
// opaque PNG. So key on colour: a flat magenta backdrop, flooded in from the border, then the
// enclosed key, the cast shadow and the anti-aliased rim are removed with the tests below.
import type { Rgba } from "./png";

export type Key = [number, number, number];
type Rgb = [number, number, number];

const rgbAt = (buf: Uint8Array, i: number): Rgb => [buf[i * 4] / 255, buf[i * 4 + 1] / 255, buf[i * 4 + 2] / 255];

export const isBg = (r: number, g: number, b: number) => r > 0.55 && b > 0.55 && g < 0.45;

// Looser, and used only on the boundary: the rim where art meets backdrop is a blend of the two.
export const isFringe = (r: number, g: number, b: number) => r > 0.4 && b > 0.4 && g < 0.62 && Math.abs(r - b) < 0.35;

const corners = ({ w, h }: Rgba) => [0, w - 1, (h - 1) * w, h * w - 1];

// A sheet is magenta when at least three of its four corners are key.
export function detectChroma(img: Rgba): "magenta" {
	const keyed = corners(img).filter((i) => isBg(...rgbAt(img.buf, i))).length;
	if (keyed < 3) throw new Error(`keying: not a magenta sheet (${keyed} of 4 corners are key)`);
	return "magenta";
}

// The sheet's own key colour: every sheet is a different magenta. Averaged over the corners that
// are key, since detectChroma admits a sheet on 3 of 4.
export function keyColor(img: Rgba): Key {
	const keyed = corners(img).filter((i) => isBg(...rgbAt(img.buf, i)));
	if (!keyed.length) throw new Error("keying: keyColor on a sheet whose corners are not key");
	const mean = (k: number) => Math.round(keyed.reduce((s, i) => s + img.buf[i * 4 + k], 0) / keyed.length);
	return [mean(0), mean(1), mean(2)];
}

// Distance from the key in RGB, measured in the valley between key (0-40) and art (80+).
export const KEY_BLEED = 70;
export const isKeyBleed = (r: number, g: number, b: number, key: Key) =>
	Math.hypot(r * 255 - key[0], g * 255 - key[1], b * 255 - key[2]) <= KEY_BLEED;

// The drop shadow: a shadow on a magenta backdrop is the key, darkened, so it sits on the key's
// ray (angle ~0) at any distance. Only the cone plus an opening (rims are thin, shadows fat)
// separates it from the art.
export const KEY_CONE_DEG = 12;
export const KEY_SHADOW_ERODE = 3;
export const KEY_SHADOW_GROW = 2;

// Angle between a pixel's colour vector (0..255) and the key's, in degrees, with precomputed kmag.
function pixelKeyAngle(pr: number, pg: number, pb: number, key: Key, kmag: number): number {
	const pmag = Math.hypot(pr, pg, pb);
	if (pmag < 1e-6 || kmag < 1e-6) return 90;
	const dot = (pr * key[0] + pg * key[1] + pb * key[2]) / (pmag * kmag);
	return (Math.acos(Math.min(1, Math.max(-1, dot))) * 180) / Math.PI;
}

// Angle between a pixel's colour vector and the key's, in degrees. Black has no direction (90).
export function keyAngle(r: number, g: number, b: number, key: Key): number {
	return pixelKeyAngle(r * 255, g * 255, b * 255, key, Math.hypot(key[0], key[1], key[2]));
}

function morph(mask: Uint8Array, w: number, h: number, passes: number, grow: boolean): Uint8Array {
	let cur = mask;
	for (let pass = 0; pass < passes; pass++) {
		const next = new Uint8Array(w * h);
		if (grow) {
			for (let y = 0; y < h; y++) {
				const row = y * w;
				const y0 = y > 0 ? y - 1 : 0;
				const y1 = y + 1 < h ? y + 1 : h - 1;
				for (let x = 0; x < w; x++) {
					if (!cur[row + x]) continue;
					const x0 = x > 0 ? x - 1 : 0;
					const x1 = x + 1 < w ? x + 1 : w - 1;
					for (let ny = y0; ny <= y1; ny++) {
						const nrow = ny * w;
						for (let nx = x0; nx <= x1; nx++) next[nrow + nx] = 1;
					}
				}
			}
		} else {
			for (let y = 1; y < h - 1; y++) {
				const row = y * w;
				const up = row - w;
				const dn = row + w;
				for (let x = 1; x < w - 1; x++) {
					if (!cur[row + x]) continue;
					if (
						cur[up + x - 1] &&
						cur[up + x] &&
						cur[up + x + 1] &&
						cur[row + x - 1] &&
						cur[row + x + 1] &&
						cur[dn + x - 1] &&
						cur[dn + x] &&
						cur[dn + x + 1]
					) {
						next[row + x] = 1;
					}
				}
			}
		}
		cur = next;
	}
	return cur;
}

// The pixels of `fg` that are a shadow cast on the backdrop: key-chromatic and thicker than a rim.
export function keyShadow({ w, h, buf }: Rgba, fg: Uint8Array, key: Key): Uint8Array {
	const n = w * h;
	const cone = new Uint8Array(n);
	const kmag = Math.hypot(key[0], key[1], key[2]);
	for (let i = 0; i < n; i++) {
		if (!fg[i]) continue;
		const o = i * 4;
		if (pixelKeyAngle(buf[o], buf[o + 1], buf[o + 2], key, kmag) < KEY_CONE_DEG) cone[i] = 1;
	}
	const seeds = morph(cone, w, h, KEY_SHADOW_ERODE, false);
	const grown = morph(seeds, w, h, KEY_SHADOW_ERODE + KEY_SHADOW_GROW, true);
	for (let i = 0; i < n; i++) grown[i] &= cone[i];
	return grown;
}

// Border flood, enclosed key, shadow, then two fringe erosion passes. 1 = foreground.
export function foreground(img: Rgba): Uint8Array {
	const { w, h, buf } = img;
	const n = w * h;
	const bg = new Uint8Array(n);
	const stack: number[] = [];
	const seed = (i: number) => {
		if (bg[i]) return;
		const o = i * 4;
		if (isBg(buf[o] / 255, buf[o + 1] / 255, buf[o + 2] / 255)) {
			bg[i] = 1;
			stack.push(i);
		}
	};
	for (let x = 0; x < w; x++) {
		seed(x);
		seed((h - 1) * w + x);
	}
	for (let y = 0; y < h; y++) {
		seed(y * w);
		seed(y * w + w - 1);
	}
	for (let i = stack.pop(); i !== undefined; i = stack.pop()) {
		const x = i % w;
		const y = (i - x) / w;
		const y0 = y > 0 ? y - 1 : 0;
		const y1 = y + 1 < h ? y + 1 : h - 1;
		const x0 = x > 0 ? x - 1 : 0;
		const x1 = x + 1 < w ? x + 1 : w - 1;
		for (let ny = y0; ny <= y1; ny++) {
			const nrow = ny * w;
			for (let nx = x0; nx <= x1; nx++) seed(nrow + nx);
		}
	}

	const fg = new Uint8Array(n);
	for (let i = 0; i < n; i++) fg[i] = bg[i] ? 0 : 1;

	// The flood protects pink art from isBg; a stricter test on what it left behind removes
	// pockets of the actual key walled in by ink, and the painted shadow.
	const key = keyColor(img);
	const kr = key[0];
	const kg = key[1];
	const kb = key[2];
	for (let i = 0; i < n; i++) {
		if (!fg[i]) continue;
		const o = i * 4;
		if (Math.hypot(buf[o] - kr, buf[o + 1] - kg, buf[o + 2] - kb) <= KEY_BLEED) fg[i] = 0;
	}
	const shadow = keyShadow(img, fg, key);
	for (let i = 0; i < n; i++) if (shadow[i]) fg[i] = 0;

	let prevDoomed: number[] | null = null;
	for (let pass = 0; pass < 2; pass++) {
		const doomed: number[] = [];
		if (prevDoomed === null) {
			for (let y = 0; y < h; y++) {
				const row = y * w;
				const y0 = y > 0 ? y - 1 : 0;
				const y1 = y + 1 < h ? y + 1 : h - 1;
				for (let x = 0; x < w; x++) {
					const i = row + x;
					if (!fg[i]) continue;
					const x0 = x > 0 ? x - 1 : 0;
					const x1 = x + 1 < w ? x + 1 : w - 1;
					let edge = false;
					for (let ny = y0; ny <= y1 && !edge; ny++) {
						const nrow = ny * w;
						for (let nx = x0; nx <= x1; nx++) {
							if (!fg[nrow + nx]) {
								edge = true;
								break;
							}
						}
					}
					if (edge) {
						const o = i * 4;
						if (isFringe(buf[o] / 255, buf[o + 1] / 255, buf[o + 2] / 255)) doomed.push(i);
					}
				}
			}
		} else {
			// On pass 2, only 8-neighbours of pixels removed on pass 1 can newly touch background.
			const seen = new Uint8Array(n);
			for (const src of prevDoomed) {
				const sx = src % w;
				const sy = (src - sx) / w;
				const y0 = sy > 0 ? sy - 1 : 0;
				const y1 = sy + 1 < h ? sy + 1 : h - 1;
				const x0 = sx > 0 ? sx - 1 : 0;
				const x1 = sx + 1 < w ? sx + 1 : w - 1;
				for (let ny = y0; ny <= y1; ny++) {
					const nrow = ny * w;
					for (let nx = x0; nx <= x1; nx++) {
						const i = nrow + nx;
						if (!fg[i] || seen[i]) continue;
						seen[i] = 1;
						const o = i * 4;
						if (isFringe(buf[o] / 255, buf[o + 1] / 255, buf[o + 2] / 255)) doomed.push(i);
					}
				}
			}
		}
		if (!doomed.length) break;
		for (const i of doomed) fg[i] = 0;
		prevDoomed = doomed;
	}
	return fg;
}

// ---- unmix: C = K + a(A - K), least-squares a, with two refusals ----

export const RECONSTRUCTION_EPSILON = 5134;
export const RECONSTRUCTION_RESIDUAL = 0.168833415931;

export function unmixAgainstKey(buf: Uint8Array, pixel: number, donor: number, key: Key): number | null {
	const colorOffset = pixel * 4;
	const donorOffset = donor * 4;
	let numerator = 0;
	let denominator = 0;
	for (let channel = 0; channel < 3; channel++) {
		const delta = buf[donorOffset + channel] - key[channel];
		numerator += (buf[colorOffset + channel] - key[channel]) * delta;
		denominator += delta * delta;
	}
	if (denominator < RECONSTRUCTION_EPSILON) return null;
	const alpha = Math.max(0, Math.min(1, numerator / denominator));
	let residualSquared = 0;
	for (let channel = 0; channel < 3; channel++) {
		const reconstructed = key[channel] + alpha * (buf[donorOffset + channel] - key[channel]);
		residualSquared += ((buf[colorOffset + channel] - reconstructed) / 255) ** 2;
	}
	return Math.sqrt(residualSquared) <= RECONSTRUCTION_RESIDUAL ? alpha : null;
}

// ---- rim: the dark-outline rim, stripped as a pass on top of foreground() ----

export const KEY_RAMP_DEG = 22;
export const RIM_MAX_PASSES = 24;
const KEY_DIRECTION_MIN_VALUE = 64; // below this, quantized near-black hue is not evidence

export type RimOptions = { coneDeg?: number; rampDeg?: number; maxPasses?: number; protectedMask?: Uint8Array };
export type Rim = { membership: Uint8Array; coverage: Float64Array; donor: Int32Array };

// Takes the foreground mask and returns a new membership with the rim removed, plus the unmixed
// coverage and terminal donor of every removed pixel. Pure: the input mask is not mutated.
export function stripKeyRim({ w, h, buf }: Rgba, foregroundMask: Uint8Array, key: Key, options: RimOptions = {}): Rim {
	const coneDeg = options.coneDeg ?? KEY_CONE_DEG;
	const rampDeg = options.rampDeg ?? KEY_RAMP_DEG;
	const maxPasses = options.maxPasses ?? RIM_MAX_PASSES;
	const protectedMask = options.protectedMask ?? new Uint8Array(w * h);
	if (!Array.isArray(key) || key.length !== 3) {
		throw new Error("rim: key must be an [r, g, b] triple — call this only on a chroma sheet");
	}
	if (foregroundMask.length !== w * h) {
		throw new Error(`rim: mask is ${foregroundMask.length} px for a ${w}x${h} image`);
	}
	if (protectedMask.length !== w * h) {
		throw new Error(`rim: protected mask is ${protectedMask.length} px for a ${w}x${h} image`);
	}
	const n = w * h;
	const membership = Uint8Array.from(foregroundMask);
	const parent = new Int32Array(n).fill(-1);
	const doomedMask = new Uint8Array(n);
	const seen = new Int32Array(n);
	const kmag = Math.hypot(key[0], key[1], key[2]);
	const walkAngle = Math.max(coneDeg, rampDeg);
	let prevDoomed: number[] | null = null;

	for (let pass = 0; pass < maxPasses; pass++) {
		const doomed: number[] = [];
		if (prevDoomed === null) {
			for (let y = 0; y < h; y++) {
				const row = y * w;
				const y0 = y > 0 ? y - 1 : 0;
				const y1 = y + 1 < h ? y + 1 : h - 1;
				for (let x = 0; x < w; x++) {
					const i = row + x;
					if (!membership[i] || protectedMask[i]) continue;
					const x0 = x > 0 ? x - 1 : 0;
					const x1 = x + 1 < w ? x + 1 : w - 1;
					let edge = false;
					for (let ny = y0; ny <= y1 && !edge; ny++) {
						const nrow = ny * w;
						for (let nx = x0; nx <= x1; nx++) {
							if (!membership[nrow + nx]) {
								edge = true;
								break;
							}
						}
					}
					if (!edge) continue;
					const offset = i * 4;
					const r = buf[offset];
					const g = buf[offset + 1];
					const b = buf[offset + 2];
					if (Math.max(r, g, b) < KEY_DIRECTION_MIN_VALUE) continue;
					if (pixelKeyAngle(r, g, b, key, kmag) < coneDeg) doomed.push(i);
				}
			}
		} else {
			// After pass 0, only unprotected 8-neighbours of the previous pass's removed pixels can
			// newly become doomed (every such pixel already touches the newly cleared front).
			const stamp = pass + 1;
			for (const src of prevDoomed) {
				const sx = src % w;
				const sy = (src - sx) / w;
				const y0 = sy > 0 ? sy - 1 : 0;
				const y1 = sy + 1 < h ? sy + 1 : h - 1;
				const x0 = sx > 0 ? sx - 1 : 0;
				const x1 = sx + 1 < w ? sx + 1 : w - 1;
				for (let ny = y0; ny <= y1; ny++) {
					const nrow = ny * w;
					for (let nx = x0; nx <= x1; nx++) {
						const i = nrow + nx;
						if (!membership[i] || protectedMask[i] || seen[i] === stamp) continue;
						seen[i] = stamp;
						const offset = i * 4;
						const r = buf[offset];
						const g = buf[offset + 1];
						const b = buf[offset + 2];
						if (Math.max(r, g, b) < KEY_DIRECTION_MIN_VALUE) continue;
						if (pixelKeyAngle(r, g, b, key, kmag) < walkAngle) doomed.push(i);
					}
				}
			}
		}
		if (!doomed.length) break;
		for (const i of doomed) doomedMask[i] = 1;
		for (const i of doomed) {
			const x = i % w;
			const y = (i - x) / w;
			const y0 = y > 0 ? y - 1 : 0;
			const y1 = y + 1 < h ? y + 1 : h - 1;
			const x0 = x > 0 ? x - 1 : 0;
			const x1 = x + 1 < w ? x + 1 : w - 1;
			for (let ny = y0; ny <= y1 && parent[i] === -1; ny++) {
				const nrow = ny * w;
				for (let nx = x0; nx <= x1; nx++) {
					const neighbour = nrow + nx;
					if (neighbour === i) continue;
					if (membership[neighbour] && !doomedMask[neighbour]) {
						parent[i] = neighbour;
						break;
					}
				}
			}
		}
		for (const i of doomed) {
			doomedMask[i] = 0;
			membership[i] = 0;
		}
		prevDoomed = doomed;
	}

	const coverage = new Float64Array(w * h);
	const donor = new Int32Array(w * h).fill(-1);
	for (let i = 0; i < w * h; i++) {
		if (!foregroundMask[i] || membership[i]) continue;
		let terminal = parent[i];
		while (terminal !== -1 && !membership[terminal]) terminal = parent[terminal];
		if (terminal === -1) continue;
		donor[i] = terminal;
		const alpha = unmixAgainstKey(buf, i, terminal, key);
		if (alpha !== null) coverage[i] = alpha;
	}
	return { membership, coverage, donor };
}

// ---- the public surface ----

export type KeyPlan = { key: Key; rim: Rim };

// Everything keyMagenta and matteEdge share: the sheet's key and its rim-cleaned membership.
export function planKey(sheet: Rgba): KeyPlan {
	detectChroma(sheet);
	const key = keyColor(sheet);
	return { key, rim: stripKeyRim(sheet, foreground(sheet), key) };
}

// Binary key plus rim cleanup: the sheet's own colours where opaque, all zero where keyed out.
export function keyMagenta(sheet: Rgba): Rgba {
	const { rim } = planKey(sheet);
	const buf = new Uint8Array(sheet.buf.length);
	for (let i = 0; i < sheet.w * sheet.h; i++) {
		if (!rim.membership[i]) continue;
		buf.set(sheet.buf.subarray(i * 4, i * 4 + 3), i * 4);
		buf[i * 4 + 3] = 255;
	}
	return { w: sheet.w, h: sheet.h, buf };
}
