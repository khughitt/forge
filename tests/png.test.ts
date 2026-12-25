import { expect, test } from "bun:test";
import { STATES } from "familiar-theme";
import { decodePng, encodePng } from "../src/image/png";
import { STATE_ORDER } from "../src/state";

test("decodePng(encodePng(img)) equals img for a 3x2 RGBA image", () => {
	const buf = Uint8Array.from({ length: 3 * 2 * 4 }, (_, i) => (i * 11) % 256);
	const out = decodePng(encodePng({ w: 3, h: 2, buf }));
	expect(out.w).toBe(3);
	expect(out.h).toBe(2);
	expect(Array.from(out.buf)).toEqual(Array.from(buf));
});

test("decodePng rejects bytes that are not a PNG with a message naming why", () => {
	expect(() => decodePng(new Uint8Array([1, 2, 3]))).toThrow("not a PNG");
});

test("STATE_ORDER equals familiar-theme STATES", () => {
	expect([...STATE_ORDER] as string[]).toEqual([...STATES] as string[]);
});
