import type { State } from "../state";
// One canvas per member, after v1 tools/art/compile.mjs canonicalise: every state is translated
// (never resampled) onto a canvas spanning the largest extent on each side of a shared anchor
// point, so the pet does not grow, shrink or hop between states.
import { type Rgba, encodePng } from "./png";

export type Anchor = "floor" | "center";

type Point = { x: number; y: number };

function lowestOpaqueRow(img: Rgba): number {
	for (let y = img.h - 1; y >= 0; y--) {
		for (let x = 0; x < img.w; x++) if (img.buf[(y * img.w + x) * 4 + 3] > 0) return y;
	}
	throw new Error("lowestOpaqueRow: image is entirely transparent, so it has no floor to anchor to");
}

const anchorPoint = (img: Rgba, anchor: Anchor): Point =>
	anchor === "floor"
		? { x: Math.floor(img.w / 2), y: lowestOpaqueRow(img) }
		: { x: Math.floor(img.w / 2), y: Math.floor(img.h / 2) };

export function sharedCanvas(states: Record<string, Rgba>, anchor: Anchor): Record<string, Rgba> {
	const names = Object.keys(states);
	if (names.length === 0) return {};
	const points = new Map(names.map((n) => [n, anchorPoint(states[n], anchor)]));
	const at = (n: string) => points.get(n) as Point;
	const left = Math.max(...names.map((n) => at(n).x));
	const right = Math.max(...names.map((n) => states[n].w - 1 - at(n).x));
	const above = Math.max(...names.map((n) => at(n).y));
	const below = Math.max(...names.map((n) => states[n].h - 1 - at(n).y));
	const cw = left + right + 1;
	const ch = above + below + 1;

	const out: Record<string, Rgba> = {};
	for (const n of names) {
		const { w, h, buf } = states[n];
		const canvas = new Uint8Array(cw * ch * 4);
		const ox = left - at(n).x;
		const oy = above - at(n).y;
		for (let y = 0; y < h; y++) {
			const src = y * w * 4;
			canvas.set(buf.subarray(src, src + w * 4), ((y + oy) * cw + ox) * 4);
		}
		out[n] = { w: cw, h: ch, buf: canvas };
	}
	return out;
}

// Shared canvas over the states present, encoded.
export function placeStates(states: Partial<Record<State, Rgba>>, anchor: Anchor): Partial<Record<State, Uint8Array>> {
	const placed = sharedCanvas(states as Record<string, Rgba>, anchor);
	const out: Partial<Record<State, Uint8Array>> = {};
	for (const [name, img] of Object.entries(placed)) out[name as State] = encodePng(img);
	return out;
}

// The floor-anchored shared canvas padded to a square whose side is its larger dimension: extra
// width is split left and right (the odd pixel on the right), extra height is added above, so the
// floor stays at the bottom edge.
export function squareCanvas(states: Record<string, Rgba>): Record<string, Rgba> {
	const out: Record<string, Rgba> = {};
	for (const [name, img] of Object.entries(sharedCanvas(states, "floor"))) {
		const side = Math.max(img.w, img.h);
		const ox = Math.floor((side - img.w) / 2);
		const oy = side - img.h;
		const buf = new Uint8Array(side * side * 4);
		for (let y = 0; y < img.h; y++) {
			const src = y * img.w * 4;
			buf.set(img.buf.subarray(src, src + img.w * 4), ((y + oy) * side + ox) * 4);
		}
		out[name] = { w: side, h: side, buf };
	}
	return out;
}

// Square canvas over the close-ups present, encoded.
export function placeProfile(states: Partial<Record<State, Rgba>>): Partial<Record<State, Uint8Array>> {
	const out: Partial<Record<State, Uint8Array>> = {};
	for (const [name, img] of Object.entries(squareCanvas(states as Record<string, Rgba>))) {
		out[name as State] = encodePng(img);
	}
	return out;
}
