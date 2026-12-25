// The matte-v1 edge, ported from v1 tools/art/lib/edge-matte.js: soft silhouette edges without
// key bleed. A one-pixel band on each side of the keyed boundary is graded by unmixing against
// the key, and each graded pixel takes its donor's colour, so no magenta survives on a graded
// pixel. A band pixel that cannot be graded (no donor, or no unmixing solution) keeps its sheet
// colour at alpha 255 inside the membership, so a magenta-tinted edge pixel can survive there.
// Every component of the membership is kept and graded: there is no small-part filtering here.
import { type Key, planKey, unmixAgainstKey } from "./key";
import type { Rgba } from "./png";

export const BAND_IN = 1;
export const BAND_OUT = 1;
export const DONOR_DEPTH = BAND_IN + 1;
export const DONOR_RADIUS = BAND_IN + BAND_OUT + 2;

export function chebyshevDepth(
	mask: Uint8Array,
	w: number,
	h: number,
	cap: number,
	{ borderIsOutside }: { borderIsOutside: boolean },
): Uint8Array {
	if (typeof borderIsOutside !== "boolean") {
		throw new Error("edge matte: chebyshevDepth needs an explicit borderIsOutside");
	}
	const UNSET = 255;
	const n = w * h;
	const depth = new Uint8Array(n);
	let frontier: number[] = [];
	for (let y = 0; y < h; y++) {
		const row = y * w;
		const yBorder = borderIsOutside && (y === 0 || y === h - 1);
		const y0 = y > 0 ? y - 1 : 0;
		const y1 = y + 1 < h ? y + 1 : h - 1;
		for (let x = 0; x < w; x++) {
			const i = row + x;
			if (!mask[i]) continue;
			let touches = yBorder || (borderIsOutside && (x === 0 || x === w - 1));
			if (!touches) {
				const x0 = x > 0 ? x - 1 : 0;
				const x1 = x + 1 < w ? x + 1 : w - 1;
				for (let ny = y0; ny <= y1 && !touches; ny++) {
					const nrow = ny * w;
					for (let nx = x0; nx <= x1; nx++) {
						if (!mask[nrow + nx]) {
							touches = true;
							break;
						}
					}
				}
			}
			depth[i] = touches ? 1 : UNSET;
			if (touches) frontier.push(i);
		}
	}
	for (let d = 2; d < cap && frontier.length; d++) {
		const next: number[] = [];
		for (const i of frontier) {
			const x = i % w;
			const y = (i - x) / w;
			const y0 = y > 0 ? y - 1 : 0;
			const y1 = y + 1 < h ? y + 1 : h - 1;
			const x0 = x > 0 ? x - 1 : 0;
			const x1 = x + 1 < w ? x + 1 : w - 1;
			for (let ny = y0; ny <= y1; ny++) {
				const nrow = ny * w;
				for (let nx = x0; nx <= x1; nx++) {
					const j = nrow + nx;
					if (depth[j] === UNSET) {
						depth[j] = d;
						next.push(j);
					}
				}
			}
		}
		frontier = next;
	}
	for (let i = 0; i < n; i++) if (depth[i] === UNSET) depth[i] = cap;
	return depth;
}

export type EdgeInputs = {
	membership: Uint8Array;
	componentByPixel: Int32Array;
	keptComponents: Uint8Array;
	key: Key;
	rimCoverage: Float64Array;
	rimDonor: Int32Array;
};

export type EdgeContext = {
	w: number;
	h: number;
	buf: Uint8Array;
	key: Key;
	membership: Uint8Array;
	componentByPixel: Int32Array;
	keptComponents: Uint8Array;
	rimGraded: Uint8Array;
	inDepth: Uint8Array;
	outDepth: Uint8Array;
};

export function edgeContext({ w, h, buf }: Rgba, inputs: EdgeInputs): EdgeContext {
	const { membership, componentByPixel, keptComponents, key, rimCoverage, rimDonor } = inputs;
	if (!Array.isArray(key) || key.length !== 3) {
		throw new Error("edge matte: key must be an [r, g, b] triple — call this only on a chroma sheet");
	}
	for (const [name, map] of Object.entries({ membership, componentByPixel, rimCoverage, rimDonor })) {
		if (map.length !== w * h) throw new Error(`edge matte: ${name} is ${map.length} px for a ${w}x${h} image`);
	}
	const n = w * h;
	const outside = new Uint8Array(n);
	const rimGraded = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		outside[i] = membership[i] ? 0 : 1;
		rimGraded[i] = rimCoverage[i] > 0 && rimDonor[i] >= 0 ? 1 : 0;
	}
	return {
		w,
		h,
		buf,
		key,
		membership,
		componentByPixel,
		keptComponents,
		rimGraded,
		inDepth: chebyshevDepth(membership, w, h, DONOR_DEPTH, { borderIsOutside: true }),
		outDepth: chebyshevDepth(outside, w, h, BAND_OUT + 1, { borderIsOutside: false }),
	};
}

// The one component every member within BAND_OUT belongs to, or -1 when there are none or more
// than one (a narrow gap between two parts is nobody's edge).
function soleNeighbourComponent(i: number, { w, h, membership, componentByPixel }: EdgeContext): number {
	const x = i % w;
	const y = Math.floor(i / w);
	let owner = -1;
	for (let dy = -BAND_OUT; dy <= BAND_OUT; dy++) {
		for (let dx = -BAND_OUT; dx <= BAND_OUT; dx++) {
			const nx = x + dx;
			const ny = y + dy;
			if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
			const j = ny * w + nx;
			if (!membership[j]) continue;
			if (owner === -1) owner = componentByPixel[j];
			else if (componentByPixel[j] !== owner) return -1;
		}
	}
	return owner;
}

// Nearest deep member of `owner` by squared distance; raster order plus a strict comparison
// makes ties go to the lowest flat index.
function nearestDonor(i: number, owner: number, { w, h, membership, componentByPixel, inDepth }: EdgeContext): number {
	const x = i % w;
	const y = Math.floor(i / w);
	let best = -1;
	let bestD2 = Number.POSITIVE_INFINITY;
	for (let dy = -DONOR_RADIUS; dy <= DONOR_RADIUS; dy++) {
		for (let dx = -DONOR_RADIUS; dx <= DONOR_RADIUS; dx++) {
			const nx = x + dx;
			const ny = y + dy;
			if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
			const j = ny * w + nx;
			if (!membership[j] || componentByPixel[j] !== owner || inDepth[j] < DONOR_DEPTH) continue;
			const d2 = dx * dx + dy * dy;
			if (d2 > DONOR_RADIUS * DONOR_RADIUS) continue;
			if (d2 < bestD2) {
				bestD2 = d2;
				best = j;
			}
		}
	}
	return best;
}

export type EdgeGrade = { alpha: number; donor: number; owner: number };

export function gradeEdgePixel(i: number, ctx: EdgeContext): EdgeGrade | null {
	if (ctx.rimGraded[i]) return null;
	let owner: number;
	if (ctx.membership[i]) {
		if (ctx.inDepth[i] > BAND_IN) return null;
		owner = ctx.componentByPixel[i];
	} else {
		if (ctx.outDepth[i] > BAND_OUT) return null;
		owner = soleNeighbourComponent(i, ctx);
		if (owner < 0) return null;
	}
	if (!ctx.keptComponents[owner]) return null;
	const donor = nearestDonor(i, owner, ctx);
	if (donor < 0) return null;
	const alpha = unmixAgainstKey(ctx.buf, i, donor, ctx.key);
	if (alpha === null) return null;
	return { alpha, donor, owner };
}

export type EdgeGrades = { graded: Uint8Array; coverage: Float64Array; donor: Int32Array; owner: Int32Array };

// v1's edgeMatte: the band grades as arrays. Never writes membership.
export function edgeGrades(sheet: Rgba, inputs: EdgeInputs): EdgeGrades {
	const ctx = edgeContext(sheet, inputs);
	const n = sheet.w * sheet.h;
	const graded = new Uint8Array(n);
	const coverage = new Float64Array(n);
	const donor = new Int32Array(n).fill(-1);
	const owner = new Int32Array(n).fill(-1);
	for (let i = 0; i < n; i++) {
		if (ctx.rimGraded[i]) continue;
		if (ctx.membership[i] ? ctx.inDepth[i] > BAND_IN : ctx.outDepth[i] > BAND_OUT) continue;
		const result = gradeEdgePixel(i, ctx);
		if (!result) continue;
		graded[i] = 1;
		coverage[i] = result.alpha;
		donor[i] = result.donor;
		owner[i] = result.owner;
	}
	return { graded, coverage, donor, owner };
}

// 8-connected components of the membership, labelled in raster order.
function label(membership: Uint8Array, w: number, h: number): { byPixel: Int32Array; count: number } {
	const n = w * h;
	const byPixel = new Int32Array(n).fill(-1);
	let count = 0;
	for (let start = 0; start < n; start++) {
		if (!membership[start] || byPixel[start] !== -1) continue;
		byPixel[start] = count;
		const stack = [start];
		for (let i = stack.pop(); i !== undefined; i = stack.pop()) {
			const x = i % w;
			const y = (i - x) / w;
			const y0 = y > 0 ? y - 1 : 0;
			const y1 = y + 1 < h ? y + 1 : h - 1;
			const x0 = x > 0 ? x - 1 : 0;
			const x1 = x + 1 < w ? x + 1 : w - 1;
			for (let ny = y0; ny <= y1; ny++) {
				const nrow = ny * w;
				for (let nx = x0; nx <= x1; nx++) {
					const j = nrow + nx;
					if (membership[j] && byPixel[j] === -1) {
						byPixel[j] = count;
						stack.push(j);
					}
				}
			}
		}
		count++;
	}
	return { byPixel, count };
}

// The matted sheet: alpha 0 for background, graded on the one-pixel bands (rim-removed pixels and
// the edge band), 255 inside. Graded pixels carry their donor's colour. `keyed` must be
// keyMagenta(sheet); anything else is refused rather than matted against a mismatched mask. keyed
// is only checked: the sheet is keyed again here on purpose (planKey), since the matte needs the
// key colour and rim plan that keyMagenta does not return.
export function matteEdge(sheet: Rgba, keyed: Rgba): Rgba {
	const { w, h, buf } = sheet;
	if (keyed.w !== w || keyed.h !== h) throw new Error("matteEdge: keyed size differs from the sheet size");
	const { key, rim } = planKey(sheet);
	const n = w * h;
	const membership = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		membership[i] = keyed.buf[i * 4 + 3] > 0 ? 1 : 0;
		if (membership[i] !== rim.membership[i]) throw new Error("matteEdge: keyed is not keyMagenta(sheet)");
	}
	const { byPixel, count } = label(membership, w, h);
	const grades = edgeGrades(sheet, {
		membership,
		componentByPixel: byPixel,
		// Every component, however small: the cut, not the matte, decides about stray parts.
		keptComponents: new Uint8Array(count).fill(1),
		key,
		rimCoverage: rim.coverage,
		rimDonor: rim.donor,
	});

	const out = new Uint8Array(n * 4);
	for (let i = 0; i < n; i++) {
		let from = -1;
		let alpha = 0;
		if (rim.coverage[i] > 0 && rim.donor[i] >= 0) {
			from = rim.donor[i];
			alpha = rim.coverage[i];
		} else if (grades.graded[i]) {
			from = grades.donor[i];
			alpha = grades.coverage[i];
		} else if (membership[i]) {
			from = i;
			alpha = 1;
		}
		if (from < 0 || alpha <= 0) continue;
		const dst = i * 4;
		const src = from * 4;
		out[dst] = buf[src];
		out[dst + 1] = buf[src + 1];
		out[dst + 2] = buf[src + 2];
		out[dst + 3] = Math.round(alpha * 255);
	}
	return { w, h, buf: out };
}
