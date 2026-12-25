import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMember, validateThemePack } from "familiar-theme";
import { parse } from "yaml";
import { encodePng } from "../src/image/png";
import { readPack } from "../src/pack/read";
import { writeAdoptedPack, writePack } from "../src/pack/write";
import { STATE_ORDER, type State } from "../src/state";

const dirs: string[] = [];
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "forge-pack-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const png = (r: number, g: number, b: number) => {
	const buf = new Uint8Array(16 * 16 * 4);
	for (let i = 0; i < 256; i++) buf.set([r, g, b, 255], i * 4);
	return encodePng({ w: 16, h: 16, buf });
};
const record = <T>(f: (s: State) => T) => Object.fromEntries(STATE_ORDER.map((s) => [s, f(s)])) as Record<State, T>;

const members = (n = 5) =>
	Array.from({ length: n }, (_, i) => ({
		id: `m${i}`,
		label: `Member ${i}`,
		persona: `persona ${i}`,
		roles: i === 0 ? ["default"] : [],
		anchor: "floor" as const,
		poses: record((s) => `pose ${s} of ${i}`),
		states: record(() => png(40 * i + 20, 100, 200 - 30 * i)),
		profile: null as Record<State, Uint8Array> | null,
	}));

test("a five-member pack written from fixtures, with poses, passes validateThemePack", async () => {
	const dir = join(tmp(), "pack");
	await writePack(dir, { id: "fixture-theme", label: "Fixture", rows: 10, members: members() });
	const pack = await validateThemePack(dir);
	expect(pack.members.size).toBe(5);
	const yml = parse(readFileSync(join(dir, "theme.yaml"), "utf8"));
	expect(yml["spec-version"]).toBe(2);
	expect(yml.members.map((m: { roles: string[] }) => m.roles)).toEqual([["default"], [], [], [], []]);
	expect(yml.members[0].slots).toBeUndefined();
	expect(defaultMember(pack)).toBe("m0");
	expect(yml.members[0]["asset-root"]).toBe("sprites/m0");
	expect(yml.members[0].animation).toEqual({ kind: "static" });
	// No profile set: the six states and nothing else, and no crop portrait.
	expect(readdirSync(join(dir, "sprites", "m0")).sort()).toEqual(STATE_ORDER.map((s) => `${s}.png`).sort());
	expect(yml.members[0].portrait).toBeUndefined();
	expect(yml.members[0].profile).toBeUndefined();
});

test("a pack with no default role holder is refused by the validator and left unwritten", async () => {
	const dir = join(tmp(), "pack");
	const ms = members().map((m) => ({ ...m, roles: [] }));
	await expect(writePack(dir, { id: "t", label: "T", rows: 10, members: ms })).rejects.toThrow(/default/);
	expect(() => readdirSync(dir)).toThrow();
});

test("writePack rejects a member missing a state", async () => {
	const ms = members();
	(ms[2].states as Partial<Record<State, Uint8Array>>).done = undefined;
	await expect(writePack(join(tmp(), "pack"), { id: "t", label: "T", rows: 10, members: ms })).rejects.toThrow(/done/);
});

test("a pack with profile sets holds six square close-ups per member under profile/ and validates", async () => {
	const dir = join(tmp(), "pack");
	const ms = members(2).map((m, i) => ({ ...m, profile: record(() => png(10, 200, 40 * i + 20)) }));
	await writePack(dir, { id: "t", label: "T", rows: 4, members: ms });
	expect((await validateThemePack(dir)).members.size).toBe(2);
	for (const m of ms) {
		expect(readdirSync(join(dir, "sprites", m.id, "profile")).sort()).toEqual(
			STATE_ORDER.map((s) => `${s}.png`).sort(),
		);
		expect(readFileSync(join(dir, "sprites", m.id, "profile", "idle.png")).equals(m.profile.idle)).toBe(true);
		expect(existsSync(join(dir, "sprites", m.id, "portrait.png"))).toBe(false);
	}
	const yml = parse(readFileSync(join(dir, "theme.yaml"), "utf8"));
	expect(yml.members[0].profile).toBeUndefined();
});

test("writePack rejects a profile set missing a state", async () => {
	const ms = members(2).map((m) => ({ ...m, profile: record(() => png(1, 2, 3)) }));
	(ms[1]?.profile as Partial<Record<State, Uint8Array>>).error = undefined;
	await expect(writePack(join(tmp(), "pack"), { id: "t", label: "T", rows: 10, members: ms })).rejects.toThrow(
		/"m1" is missing profile state "error"/,
	);
});

test("a member missing a pose fails naming the member and state, with nothing written", async () => {
	const ms = members();
	(ms[1] as { poses: Record<string, string> }).poses = {};
	const dir = join(tmp(), "pack");
	await expect(writePack(dir, { id: "t", label: "T", rows: 10, members: ms })).rejects.toThrow(
		'writePack: member "m1" is missing pose "idle"',
	);
	expect(existsSync(dir)).toBe(false);
});

test('an empty pose fails with the validator\'s "missing pose: idle"', async () => {
	const ms = members();
	(ms[1] as { poses: Record<string, string> }).poses = record(() => "");
	await expect(writePack(join(tmp(), "pack"), { id: "t", label: "T", rows: 10, members: ms })).rejects.toThrow(
		/missing pose: idle/,
	);
});

test("writePack refuses a non-empty directory", async () => {
	const dir = tmp();
	mkdirSync(join(dir, "sprites"));
	writeFileSync(join(dir, "stale.png"), "x");
	await expect(writePack(dir, { id: "t", label: "T", rows: 10, members: members() })).rejects.toThrow(/not empty/);
});

test("a validator rejection leaves the output absent and a corrected retry succeeds", async () => {
	const parent = tmp();
	const dir = join(parent, "pack");
	const bad = members();
	(bad[1] as { poses: Record<string, string> }).poses = record(() => "");
	await expect(writePack(dir, { id: "t", label: "T", rows: 10, members: bad })).rejects.toThrow(/missing pose: idle/);
	expect(readdirSync(parent)).toEqual([]);
	await writePack(dir, { id: "t", label: "T", rows: 10, members: members() });
	expect((await validateThemePack(dir)).members.size).toBe(5);
	expect(readdirSync(parent)).toEqual(["pack"]);
});

test("an existing empty output directory is replaced by the pack", async () => {
	const dir = tmp();
	await writePack(dir, { id: "t", label: "T", rows: 10, members: members() });
	expect(readdirSync(dir).sort()).toEqual(["sprites", "theme.yaml"]);
});

// Every file under a directory, relative path -> sha256.
function hashes(dir: string, prefix = ""): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
		const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
		if (entry.isDirectory()) Object.assign(out, hashes(dir, rel));
		else
			out[rel] = createHash("sha256")
				.update(readFileSync(join(dir, rel)))
				.digest("hex");
	}
	return out;
}

// A source pack of members a and b that already carries a crop portrait, an older profile set with
// a stray file, a source sheet per member, and a comment in its descriptor.
async function sourcePack(): Promise<string> {
	const dir = join(tmp(), "source");
	const ms = members(2).map((m, i) => ({ ...m, id: i === 0 ? "a" : "b" }));
	await writePack(dir, { id: "source-theme", label: "Source", rows: 4, members: ms });
	writeFileSync(
		join(dir, "theme.yaml"),
		`# a comment the copy must keep\n${readFileSync(join(dir, "theme.yaml"), "utf8")}`,
	);
	for (const id of ["a", "b"]) {
		const sprites = join(dir, "sprites", id);
		writeFileSync(join(sprites, "portrait.png"), png(90, 90, 90));
		writeFileSync(join(sprites, "source.png"), png(5, 6, 7));
		mkdirSync(join(sprites, "profile"));
		for (const s of STATE_ORDER) writeFileSync(join(sprites, "profile", `${s}.png`), png(1, 1, 1));
		writeFileSync(join(sprites, "profile", "stale.png"), png(2, 2, 2));
	}
	return dir;
}

const fresh = (): Record<State, Uint8Array> => record(() => png(200, 10, 10));

test("an adopted pack is the source byte for byte, without crop portraits and with the new profile sets", async () => {
	const src = await sourcePack();
	const before = hashes(src);
	const source = await readPack(src);
	const dir = join(tmp(), "out");
	await writeAdoptedPack(dir, source, { a: fresh() });
	expect((await validateThemePack(dir)).members.size).toBe(2);
	const after = hashes(dir);
	// No crop portrait for either member, adopted or not.
	expect(Object.keys(after).filter((p) => p.endsWith("portrait.png"))).toEqual([]);
	// a's old set is replaced whole: exactly the six new files, the stray one gone.
	expect(readdirSync(join(dir, "sprites", "a", "profile")).sort()).toEqual(STATE_ORDER.map((s) => `${s}.png`).sort());
	expect(readFileSync(join(dir, "sprites", "a", "profile", "idle.png")).equals(png(200, 10, 10))).toBe(true);
	// b was not adopted: its old set stays byte for byte, stray file included.
	for (const [path, hash] of Object.entries(before)) {
		if (path.endsWith("portrait.png") || path.startsWith("sprites/a/profile/")) continue;
		expect([path, after[path]]).toEqual([path, hash]);
	}
	expect(after["sprites/b/profile/stale.png"]).toBe(before["sprites/b/profile/stale.png"] as string);
	expect(after["theme.yaml"]).toBe(before["theme.yaml"] as string);
	expect(after["sprites/a/source.png"]).toBe(before["sprites/a/source.png"] as string);
	// Packing never writes into the source.
	expect(hashes(src)).toEqual(before);
});

test("writeAdoptedPack refuses a non-empty output, an output inside the source, and an unknown member", async () => {
	const src = await sourcePack();
	const source = await readPack(src);
	const full = tmp();
	writeFileSync(join(full, "stale.txt"), "x");
	await expect(writeAdoptedPack(full, source, { a: fresh() })).rejects.toThrow(/not empty/);
	await expect(writeAdoptedPack(join(src, "out"), source, { a: fresh() })).rejects.toThrow(/inside the source pack/);
	await expect(writeAdoptedPack(src, source, { a: fresh() })).rejects.toThrow(/source pack/);
	await expect(writeAdoptedPack(join(tmp(), "out"), source, { zz: fresh() })).rejects.toThrow(/zz/);
	const partial = fresh() as Partial<Record<State, Uint8Array>>;
	partial.done = undefined;
	await expect(
		writeAdoptedPack(join(tmp(), "out"), source, { a: partial as Record<State, Uint8Array> }),
	).rejects.toThrow(/"a" is missing profile state "done"/);
});

test("a source pack that has gone is named, and nothing is left beside the output", async () => {
	const src = await sourcePack();
	const source = await readPack(src);
	rmSync(src, { recursive: true });
	const parent = tmp();
	await expect(writeAdoptedPack(join(parent, "out"), source, { a: fresh() })).rejects.toThrow(src);
	expect(readdirSync(parent)).toEqual([]);
});

test("a source pack whose sprite vanished mid-copy fails validation and leaves no output", async () => {
	const src = await sourcePack();
	const source = await readPack(src);
	rmSync(join(src, "sprites", "b", "idle.png"));
	const parent = tmp();
	await expect(writeAdoptedPack(join(parent, "out"), source, { a: fresh() })).rejects.toThrow();
	expect(readdirSync(parent)).toEqual([]);
});
