// Cut a keyed multi-candidate sheet into grid cells at the gutters the model drew, after v1
// tools/art/board/compile.js (gutter-resolved partition). Two departures: a boundary with no
// gutter falls back to its proportional position, and a component crossing a boundary goes whole
// to the cell holding its centroid. Every component is kept, however small.
import type { Rgba } from "./png";

export type Cell = { index: number; img: Rgba | null; status: "ok" | "empty" | "ambiguous" };

// A second component at least this share of the cell's largest makes the cell ambiguous.
export const MAJOR_SHARE = 0.25;

type Run = { start: number; end: number };
type Component = { px: number[]; cx: number; cy: number };

const proportionalBounds = (size: number, count: number): number[] =>
	Array.from({ length: count + 1 }, (_, i) => Math.round((i * size) / count));

// Maximal runs of lines (columns or rows) with no opaque pixel across the whole image.
function emptyRuns(mask: Uint8Array, w: number, h: number, axis: "column" | "row"): Run[] {
	const size = axis === "column" ? w : h;
	const cross = axis === "column" ? h : w;
	const empty = new Uint8Array(size).fill(1);
	for (let line = 0; line < size; line++) {
		for (let c = 0; c < cross; c++) {
			if (mask[axis === "column" ? c * w + line : line * w + c]) {
				empty[line] = 0;
				break;
			}
		}
	}
	const runs: Run[] = [];
	for (let start = 0; start < size; ) {
		if (!empty[start]) {
			start++;
			continue;
		}
		let end = start + 1;
		while (end < size && empty[end]) end++;
		runs.push({ start, end });
		start = end;
	}
	return runs;
}

// Each inner boundary moves to the middle of the widest empty run overlapping the window
// between the midpoints to the neighbouring proportional bounds: the model is asked for a wide
// gutter, so the widest nearby run is the one it drew, and a narrow gap between a figure and its
// sparkle loses. Width is the run's full width, so a gutter running past the
// window still counts, and so does an edge margin, which overlaps an inner window only when the
// cell beside it is at least half empty, so the boundary follows the last figure. Ties go to the
// run nearest the proportional position, then the lower run.
// A boundary stays proportional when no run overlaps its window, or when the run's middle is not
// strictly between the previous boundary and the next proportional one; that also refuses a run
// reused from the previous boundary (same middle) and keeps the next boundary's fallback increasing.
function resolveBounds(size: number, count: number, runs: Run[]): number[] {
	const nominal = proportionalBounds(size, count);
	const bounds = [...nominal];
	for (let i = 1; i < count; i++) {
		const n = nominal[i];
		const low = (nominal[i - 1] + n) / 2;
		const high = (n + nominal[i + 1]) / 2;
		let best: Run | null = null;
		let bestWidth = 0;
		let bestDistance = Number.POSITIVE_INFINITY;
		for (const run of runs) {
			if (run.end <= low || run.start >= high) continue;
			const width = run.end - run.start;
			const distance = n < run.start ? run.start - n : n >= run.end ? n - run.end + 1 : 0;
			if (width > bestWidth || (width === bestWidth && distance < bestDistance)) {
				best = run;
				bestWidth = width;
				bestDistance = distance;
			}
		}
		const middle = best ? Math.floor((best.start + best.end) / 2) : n;
		bounds[i] = best && middle > bounds[i - 1] && middle < nominal[i + 1] ? middle : n;
	}
	return bounds;
}

// 8-connected components in raster order, with pixel-centre centroids.
function components(mask: Uint8Array, w: number, h: number): Component[] {
	const seen = new Uint8Array(w * h);
	const out: Component[] = [];
	for (let start = 0; start < w * h; start++) {
		if (!mask[start] || seen[start]) continue;
		seen[start] = 1;
		const px: number[] = [];
		let sx = 0;
		let sy = 0;
		const stack = [start];
		for (let i = stack.pop(); i !== undefined; i = stack.pop()) {
			const x = i % w;
			const y = (i - x) / w;
			px.push(i);
			sx += x;
			sy += y;
			for (let dy = -1; dy <= 1; dy++) {
				for (let dx = -1; dx <= 1; dx++) {
					const nx = x + dx;
					const ny = y + dy;
					if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
					const j = ny * w + nx;
					if (mask[j] && !seen[j]) {
						seen[j] = 1;
						stack.push(j);
					}
				}
			}
		}
		out.push({ px, cx: sx / px.length + 0.5, cy: sy / px.length + 0.5 });
	}
	return out;
}

// The interval [bounds[k], bounds[k + 1]) holding v.
function intervalOf(bounds: number[], v: number): number {
	let k = 0;
	while (k < bounds.length - 2 && v >= bounds[k + 1]) k++;
	return k;
}

// The union's bounding box, with only the union's own pixels copied in.
function crop(src: Rgba, parts: Component[]): Rgba {
	let x0 = src.w;
	let y0 = src.h;
	let x1 = -1;
	let y1 = -1;
	for (const { px } of parts) {
		for (const i of px) {
			const x = i % src.w;
			const y = (i - x) / src.w;
			if (x < x0) x0 = x;
			if (x > x1) x1 = x;
			if (y < y0) y0 = y;
			if (y > y1) y1 = y;
		}
	}
	const w = x1 - x0 + 1;
	const h = y1 - y0 + 1;
	const buf = new Uint8Array(w * h * 4);
	for (const { px } of parts) {
		for (const i of px) {
			const x = i % src.w;
			const y = (i - x) / src.w;
			buf.set(src.buf.subarray(i * 4, i * 4 + 4), ((y - y0) * w + x - x0) * 4);
		}
	}
	return { w, h, buf };
}

function visibleMask(img: Rgba): Uint8Array {
	const mask = new Uint8Array(img.w * img.h);
	for (let i = 0; i < mask.length; i++) mask[i] = img.buf[i * 4 + 3] > 0 ? 1 : 0;
	return mask;
}

function cellFromParts(sheet: Rgba, parts: Component[], index: number): Cell {
	if (!parts.length) return { index, img: null, status: "empty" };
	const largest = parts.reduce((m, p) => Math.max(m, p.px.length), 0);
	const majors = parts.filter((p) => p.px.length >= MAJOR_SHARE * largest).length;
	return { index, img: crop(sheet, parts), status: majors >= 2 ? "ambiguous" : "ok" };
}

// Cells in reading order (row-major, 0-based). Alpha > 0 is opaque, so matted sheets cut the
// same as binary-keyed ones.
export function cutCells(
	keyed: Rgba,
	cols: number,
	rows: number,
	alternate?: { sheet: Rgba; selected: readonly boolean[] },
): Cell[] {
	const { w, h, buf } = keyed;
	if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
		throw new Error(`cutCells: grid ${cols}x${rows} must be positive integers`);
	}
	if (buf.length !== w * h * 4) throw new Error(`cutCells: buffer is ${buf.length} bytes for a ${w}x${h} image`);
	if (w < cols || h < rows) throw new Error(`cutCells: a ${w}x${h} image is too small for a ${cols}x${rows} grid`);

	// On a mixed grid, decide ownership once using all visible pixels. A facet restored by
	// the alternate key can cross a nominal boundary and still belongs to its whole figure.
	const mask = visibleMask(keyed);
	if (alternate) {
		for (let i = 0; i < mask.length; i++) if (alternate.sheet.buf[i * 4 + 3] > 0) mask[i] = 1;
	}
	const colBounds = resolveBounds(w, cols, emptyRuns(mask, w, h, "column"));
	const rowBounds = resolveBounds(h, rows, emptyRuns(mask, w, h, "row"));

	const assigned: Component[][] = Array.from({ length: cols * rows }, () => []);
	for (const c of components(mask, w, h)) {
		assigned[intervalOf(rowBounds, c.cy) * cols + intervalOf(colBounds, c.cx)].push(c);
	}

	return assigned.map((parts, index) => {
		if (!alternate || parts.length === 0) return cellFromParts(keyed, parts, index);
		const local = crop(alternate.selected[index] ? alternate.sheet : keyed, parts);
		return cellFromParts(local, components(visibleMask(local), local.w, local.h), index);
	});
}
