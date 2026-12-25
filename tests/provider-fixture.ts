// A fake image provider for round tests: fixture sheets drawn from the prompt, a fetch that records
// request bodies, a credit reader, and round Deps with an approved limit.
import { type Rgba, encodePng } from "../src/image/png";
import { Ledger } from "../src/money/ledger";
import { appendRenewal } from "../src/money/receipts";
import type { Credit } from "../src/provider/credit";
import type { Session } from "../src/session/model";

// Fixture sheets: magenta background, one distinct figure per drawn cell of 100 px, so neighbouring
// figures sit at least 40 px apart. The grid shape and the cells drawn ("Cell N" lines) are read
// from the prompt; "[cell N]" in it moves a single figure to cell N instead, and "[also N]" adds
// a figure in cell N.
export const CELL = 100;

function hash(text: string): number {
	let h = 7;
	for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 9973;
	return h;
}

export function sheetFor(prompt: string): Uint8Array {
	const shape = /(\d+) columns x (\d+) rows/.exec(prompt);
	const cols = shape ? Number(shape[1]) : 1;
	const rows = shape ? Number(shape[2]) : 1;
	const moved = /\[cell (\d+)\]/.exec(prompt);
	const numbered = [...prompt.matchAll(/^Cell (\d+)/gm)].map((m) => Number(m[1]) - 1);
	const also = [...prompt.matchAll(/\[also (\d+)\]/g)].map((m) => Number(m[1]) - 1);
	const drawnCells = [...(moved ? [Number(moved[1]) - 1] : shape ? numbered : [0]), ...also];
	const w = cols * CELL;
	const h = rows * CELL;
	const img: Rgba = { w, h, buf: new Uint8Array(w * h * 4) };
	for (let i = 0; i < w * h; i++) img.buf.set([255, 0, 255, 255], i * 4);
	const seed = hash(prompt);
	// A replacement prompt repeats the character's text, so only its take can mark a split.
	const marks = prompt.includes("Redraw only") ? (/^Take: .*$/m.exec(prompt)?.[0] ?? "") : prompt;
	for (const i of drawnCells) {
		const fw = 30 + (i % 4) * 6;
		const fh = 34 + (i % 3) * 8;
		const cx = (i % cols) * CELL + CELL / 2;
		const cy = Math.floor(i / cols) * CELL + CELL / 2;
		const px = [20 + ((seed + i * 37) % 120), 100 + ((seed * 3 + i * 17) % 100), 40, 255];
		// "[split N]" in the prompt draws the figure in cell N as two equal halves 10 px apart: an ambiguous cell.
		const split = marks.includes(`[split ${i + 1}]`);
		for (let y = cy - fh / 2; y < cy + fh / 2; y++)
			for (let x = cx - fw / 2; x < cx + fw / 2; x++) {
				if (split && Math.abs(x - cx) < 5) continue;
				img.buf.set(px, (y * w + x) * 4);
			}
	}
	return encodePng(img);
}

export type Body = { prompt: string; aspect_ratio: string; input_references?: { image_url: { url: string } }[] };

export const ok = (prompt: string, cost: number | null = 0.05): Response =>
	Response.json({
		data: [{ b64_json: Buffer.from(sheetFor(prompt)).toString("base64") }],
		...(cost === null ? {} : { usage: { cost } }),
	});

export function fakeFetch(override: (body: Body) => Response | null = () => null) {
	const bodies: Body[] = [];
	const f = (async (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as Body;
		bodies.push(body);
		return override(body) ?? ok(body.prompt);
	}) as unknown as typeof fetch;
	return { f, bodies };
}

// A provider credit reader that returns each reading in turn, repeating the last.
export const creditOf =
	(...available: number[]) =>
	async (): Promise<Credit> => {
		const usd = (available.length > 1 ? available.shift() : available[0]) as number;
		return { availableUsd: usd, accountUsd: usd, keyUsd: null };
	};

export function deps(s: Session, f: typeof fetch, limitUsd = 5, credit = creditOf(100)) {
	appendRenewal(s.id, { at: new Date().toISOString(), limitUsd, clears: [] });
	return { fetch: f, apiKey: "test-key", ledger: Ledger.load(s.id), credit };
}
