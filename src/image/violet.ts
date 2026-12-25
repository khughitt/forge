// Painted violet is the material channel for a translucent body. Keep the facets distinct from
// the sampled magenta ground, then reduce their opacity while preserving dark ink and pale glints.
import { detectChroma, keyColor } from "./key";
import type { Rgba } from "./png";

const unit = (value: number) => Math.max(0, Math.min(1, value));

function unmix(channel: number, backdrop: number, coverage: number): number {
	return Math.max(0, Math.min(255, Math.round((channel - (1 - coverage) * backdrop) / coverage)));
}

export function keyViolet(sheet: Rgba): Rgba {
	detectChroma(sheet);
	const [kr, kg, kb] = keyColor(sheet);
	const out = new Uint8Array(sheet.buf.length);
	for (let i = 0; i < out.length; i += 4) {
		const r = sheet.buf[i] as number;
		const g = sheet.buf[i + 1] as number;
		const b = sheet.buf[i + 2] as number;
		const distance = Math.hypot(r - kr, g - kg, b - kb);
		// The reviewed amethyst sheets have a flat ground within 40 RGB units of the key.
		const coverage = unit((distance - 40) / 8);
		if (coverage === 0) continue;
		const red = unmix(r, kr, coverage);
		const green = unmix(g, kg, coverage);
		const blue = unmix(b, kb, coverage);
		const violet = unit((blue - green - 15) / 45) * unit((red - green - 4) / 25);
		const material = violet * unit((Math.max(red, green, blue) - 65) / 80) * unit((245 - green) / 70);
		out[i] = red;
		out[i + 1] = green;
		out[i + 2] = blue;
		out[i + 3] = Math.round(255 * coverage * (1 - 0.62 * material));
	}
	return { w: sheet.w, h: sheet.h, buf: out };
}
