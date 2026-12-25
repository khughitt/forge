// A reference sheet composed from a member's own pictures: the six states in the sheet layout on
// opaque magenta, each on the member's shared canvas inside a margined cell, so the sheet reads
// like one the provider drew and cuts back into its cells. Nothing is resampled.
import { SHEET, STATE_ORDER, type State } from "../state";
import { sharedCanvas } from "./canvas";
import type { Rgba } from "./png";

// Magenta on every side of a cell's picture; two neighbours are therefore twice this apart.
export const SHEET_MARGIN = 40;

// A state that is absent leaves its cell blank. Composing no states at all is an error.
export function composeSheet(states: Partial<Record<State, Rgba>>): Rgba {
	const placed = sharedCanvas(states as Record<string, Rgba>, "floor");
	const first = Object.values(placed)[0];
	if (first === undefined) throw new Error("composeSheet: no states to compose");
	const cw = first.w + 2 * SHEET_MARGIN;
	const ch = first.h + 2 * SHEET_MARGIN;
	const w = cw * SHEET.cols;
	const h = ch * SHEET.rows;
	const buf = new Uint8Array(w * h * 4);
	for (let o = 0; o < buf.length; o += 4) {
		buf[o] = 255;
		buf[o + 1] = 0;
		buf[o + 2] = 255;
		buf[o + 3] = 255;
	}
	STATE_ORDER.forEach((state, i) => {
		const img = placed[state];
		if (img === undefined) return;
		const x0 = (i % SHEET.cols) * cw + SHEET_MARGIN;
		const y0 = Math.floor(i / SHEET.cols) * ch + SHEET_MARGIN;
		const sbuf = img.buf;
		for (let y = 0; y < img.h; y++) {
			let src = y * img.w * 4;
			let dst = ((y0 + y) * w + x0) * 4;
			for (let x = 0; x < img.w; x++, src += 4, dst += 4) {
				const a = sbuf[src + 3] as number;
				if (a === 0) continue;
				if (a === 255) {
					buf[dst] = sbuf[src] as number;
					buf[dst + 1] = sbuf[src + 1] as number;
					buf[dst + 2] = sbuf[src + 2] as number;
					continue;
				}
				const alpha = a / 255;
				const inv = 1 - alpha;
				buf[dst] = Math.round(alpha * (sbuf[src] as number) + inv * 255);
				buf[dst + 1] = Math.round(alpha * (sbuf[src + 1] as number));
				buf[dst + 2] = Math.round(alpha * (sbuf[src + 2] as number) + inv * 255);
			}
		}
	});
	return { w, h, buf };
}
