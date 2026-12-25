import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDir } from "../src/paths";
import { getBlob, putBlob } from "../src/store/cas";
import { type ImageRecord, appendImageRecord, readImageRecords } from "../src/store/records";

let dir: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-store-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

test("putBlob then getBlob round-trips and returns the sha256", () => {
	const bytes = new Uint8Array([1, 2, 3, 4]);
	const sha = putBlob(bytes);
	expect(sha).toMatch(/^[0-9a-f]{64}$/);
	expect(existsSync(join(dir, "blobs", sha.slice(0, 2), sha))).toBe(true);
	expect(Array.from(getBlob(sha))).toEqual([1, 2, 3, 4]);
});

test("putBlob of identical bytes writes once", () => {
	const bytes = new Uint8Array([9, 9, 9]);
	const sha = putBlob(bytes);
	const file = join(dir, "blobs", sha.slice(0, 2), sha);
	const first = statSync(file, { bigint: true }).ino;
	expect(putBlob(bytes)).toBe(sha);
	expect(statSync(file, { bigint: true }).ino).toBe(first);
});

test("getBlob throws hash mismatch when the stored file was altered", () => {
	const sha = putBlob(new Uint8Array([5, 6, 7]));
	writeFileSync(join(dir, "blobs", sha.slice(0, 2), sha), new Uint8Array([5, 6, 8]));
	expect(() => getBlob(sha)).toThrow("hash mismatch");
});

test("getBlob refuses a malformed sha before touching the store", () => {
	for (const sha of ["../../etc/passwd", "AB".repeat(32), "ab".repeat(31), ""]) {
		expect(() => getBlob(sha)).toThrow("malformed sha256");
	}
});

test("appendImageRecord then readImageRecords returns the same record", () => {
	const r: ImageRecord = {
		sha256: "ab".repeat(32),
		receipt: "r1",
		prompt: 'a "quoted" <fox>\nnewline é',
		request: { model: "m", n: 1 },
		model: "m",
		billedUsd: null,
		session: "s1",
		round: 2,
		cell: null,
		ingredients: { idea: "fox", style: null },
	};
	appendImageRecord(r);
	appendImageRecord({ ...r, round: 3, billedUsd: 0.05, cell: 4 });
	const got = readImageRecords();
	expect(got[0]).toEqual(r);
	expect(got).toHaveLength(2);
	expect(
		readFileSync(join(dir, "records", "images.jsonl"), "utf8")
			.trim()
			.split("\n"),
	).toHaveLength(2);
});

test("readImageRecords is empty when nothing was recorded", () => {
	expect(readImageRecords()).toEqual([]);
});

// Each dataDir test sets HOME, FORGE_DATA_DIR and FORGE2_DATA_DIR explicitly and restores them.
function withEnv(env: { HOME?: string; FORGE_DATA_DIR?: string; FORGE2_DATA_DIR?: string }, body: () => void) {
	const keys = ["HOME", "FORGE_DATA_DIR", "FORGE2_DATA_DIR"] as const;
	const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
	try {
		for (const k of keys) {
			const v = env[k];
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		}
		body();
	} finally {
		for (const k of keys) {
			const v = old[k];
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		}
	}
}

test("dataDir defaults to ~/.local/share/forge", () => {
	withEnv({ HOME: "/h" }, () => expect(dataDir()).toBe("/h/.local/share/forge"));
});

test("dataDir honours FORGE_DATA_DIR", () => {
	withEnv({ HOME: "/h", FORGE_DATA_DIR: "/d" }, () => expect(dataDir()).toBe("/d"));
});

test("dataDir ignores FORGE2_DATA_DIR", () => {
	withEnv({ HOME: "/h", FORGE2_DATA_DIR: "/old" }, () => expect(dataDir()).toBe("/h/.local/share/forge"));
});

test("dataDir names FORGE_DATA_DIR when HOME is unset", () => {
	withEnv({}, () => expect(() => dataDir()).toThrow("FORGE_DATA_DIR"));
});
