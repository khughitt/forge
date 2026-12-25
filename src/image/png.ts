import { decodeRgba, encodeRgba } from "familiar-theme";

export type Rgba = { w: number; h: number; buf: Uint8Array };

export function decodePng(bytes: Uint8Array): Rgba {
	const out: unknown = decodeRgba(bytes);
	const r = out as Partial<Rgba> | null;
	if (
		!r ||
		!Number.isInteger(r.w) ||
		!Number.isInteger(r.h) ||
		(r.w as number) <= 0 ||
		(r.h as number) <= 0 ||
		!(r.buf instanceof Uint8Array) ||
		r.buf.length !== (r.w as number) * (r.h as number) * 4
	) {
		throw new Error("decodePng: decoder returned a malformed image");
	}
	return { w: r.w as number, h: r.h as number, buf: new Uint8Array(r.buf) };
}

export function encodePng(img: Rgba): Uint8Array {
	return new Uint8Array(encodeRgba(img));
}
