import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePng } from "../src/image/png";
import { readPack } from "../src/pack/read";
import { writePack } from "../src/pack/write";
import { ADOPTED_STYLE, adoptedSession } from "../src/session/adopt";
import { stageOf } from "../src/session/cast";
import { STATE_ORDER, type State } from "../src/state";
import { getBlob } from "../src/store/cas";

let dir: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-adopt-"));
	process.env.FORGE_DATA_DIR = join(dir, "data");
});

afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

const png = (r: number, g: number, b: number) => {
	const buf = new Uint8Array(16 * 16 * 4);
	for (let i = 0; i < 256; i++) buf.set([r, g, b, 255], i * 4);
	return encodePng({ w: 16, h: 16, buf });
};
const record = <T>(f: (s: State, i: number) => T) =>
	Object.fromEntries(STATE_ORDER.map((s, i) => [s, f(s, i)])) as Record<State, T>;

// A two-member pack, a and b, each state a distinct colour.
async function twoMemberPack(): Promise<string> {
	const out = join(dir, "pack");
	await writePack(out, {
		id: "fixture-theme",
		label: "Fixture",
		rows: 4,
		members: ["a", "b"].map((id, m) => ({
			id,
			label: `Member ${id}`,
			persona: `persona of ${id}`,
			roles: m === 0 ? ["default"] : [],
			anchor: "floor" as const,
			poses: record((s) => `pose ${s} of ${id}`),
			states: record((_, i) => png(40 * m + 20, 30 * i + 10, 200)),
			profile: null,
		})),
	});
	return out;
}

test("readPack reads every member's persona, poses and six state pictures", async () => {
	const out = await twoMemberPack();
	const pack = await readPack(out);
	expect([pack.id, pack.label]).toEqual(["fixture-theme", "Fixture"]);
	expect(pack.members.map((m) => m.id)).toEqual(["a", "b"]);
	const a = pack.members[0];
	expect(a?.persona).toBe("persona of a");
	expect(a?.assetRoot).toBe("sprites/a");
	expect(a?.poses.error).toBe("pose error of a");
	for (const s of STATE_ORDER) {
		expect(Buffer.from(a?.states[s] as Uint8Array).equals(readFileSync(join(out, "sprites", "a", `${s}.png`)))).toBe(
			true,
		);
	}
});

test("readPack lets the validator's refusal through", async () => {
	mkdirSync(join(dir, "not-a-pack"));
	await expect(readPack(join(dir, "not-a-pack"))).rejects.toThrow();
});

test("an adopted session holds every member, accepted, at the profiles stage", async () => {
	const pack = await readPack(await twoMemberPack());
	const s = adoptedSession(pack, null, null, []);
	expect(s.members.map((m) => m.idea)).toEqual(["a", "b"]);
	expect(s.members.every((m) => m.accepted && m.sheet === null && m.style === "adopted")).toBe(true);
	expect(stageOf(s)).toBe("profiles");
	expect(s.statesAccepted).toBe(true);
	expect(s.stopped).toBe(true);
	expect(s.workingStyle).toBe("adopted");
	expect(s.target).toBe(2);
	expect(s.idea).toBe("adopt fixture-theme");
	expect(s.adopted).toEqual({ pack: pack.dir, themeId: "fixture-theme", members: ["a", "b"] });
	expect(s.ideas.a).toEqual({ id: "a", text: "persona of a" });
	expect(s.styles.adopted).toEqual(ADOPTED_STYLE);
	const a = s.members[0];
	expect(a?.poses.done).toBe("pose done of a");
	expect(a?.marks).toEqual({});
	expect(a?.profile).toEqual({ states: {}, marks: {} });
	for (const st of STATE_ORDER) {
		expect(
			Buffer.from(getBlob(a?.states[st] as string)).equals(Buffer.from(pack.members[0]?.states[st] as Uint8Array)),
		).toBe(true);
	}
});

test("naming members adopts only those, in pack order", async () => {
	const pack = await readPack(await twoMemberPack());
	const s = adoptedSession(pack, ["b"], null, []);
	expect(s.members.map((m) => m.idea)).toEqual(["b"]);
	expect(s.target).toBe(1);
	expect(s.adopted?.members).toEqual(["b"]);
	expect(adoptedSession(pack, ["b", "a"], null, []).members.map((m) => m.idea)).toEqual(["a", "b"]);
});

test("an unknown or repeated member name is refused, listing the pack's members", async () => {
	const pack = await readPack(await twoMemberPack());
	expect(() => adoptedSession(pack, ["zz"], null, [])).toThrow("a, b");
	expect(() => adoptedSession(pack, ["a", "a"], null, [])).toThrow("a, b");
	expect(() => adoptedSession(pack, [], null, [])).toThrow();
});

test("a style text replaces the adopted style's text", async () => {
	const pack = await readPack(await twoMemberPack());
	const s = adoptedSession(pack, null, "soft watercolour", []);
	expect(s.styles.adopted).toEqual({ id: "adopted", text: "soft watercolour" });
});

test("a pack that already carries a profile set adopts with no close-ups", async () => {
	const out = await twoMemberPack();
	mkdirSync(join(out, "sprites", "a", "profile"));
	for (const s of STATE_ORDER) writeFileSync(join(out, "sprites", "a", "profile", `${s}.png`), png(1, 2, 3));
	const s = adoptedSession(await readPack(out), null, null, []);
	expect(s.members[0]?.profile).toEqual({ states: {}, marks: {} });
});

test("ideas replace the persona as a member's character text, and must name adopted members", async () => {
	const pack = await readPack(await twoMemberPack());
	const s = adoptedSession(pack, null, null, [{ id: "b", text: "a stocky blue-grey cat" }]);
	expect(s.ideas.a).toEqual({ id: "a", text: "persona of a" });
	expect(s.ideas.b).toEqual({ id: "b", text: "a stocky blue-grey cat" });
	expect(() => adoptedSession(pack, ["a"], null, [{ id: "b", text: "x" }])).toThrow("b");
	expect(() =>
		adoptedSession(pack, null, null, [
			{ id: "a", text: "x" },
			{ id: "a", text: "y" },
		]),
	).toThrow("a");
});
