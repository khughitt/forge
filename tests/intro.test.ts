import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IntroEntry, ingestIntro } from "../scripts/ingest-intro";
import { encodePng } from "../src/image/png";
import { getBlob } from "../src/store/cas";

let data: string;
let src: string;
let manifest: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	data = mkdtempSync(join(tmpdir(), "forge-intro-data-"));
	src = mkdtempSync(join(tmpdir(), "forge-intro-src-"));
	manifest = join(mkdtempSync(join(tmpdir(), "forge-intro-out-")), "manifest.json");
	process.env.FORGE_DATA_DIR = data;
});

afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	for (const d of [data, src, join(manifest, "..")]) rmSync(d, { recursive: true, force: true });
});

// A 2x2 PNG of one colour, so each fixture has its own bytes.
function fixture(name: string, shade: number, caption: string | null): void {
	const buf = new Uint8Array(2 * 2 * 4).fill(shade);
	writeFileSync(join(src, `${name}.png`), encodePng({ w: 2, h: 2, buf }));
	if (caption !== null) writeFileSync(join(src, `${name}.caption.txt`), `${caption}\n`);
}

const read = (): IntroEntry[] => JSON.parse(readFileSync(manifest, "utf8")) as IntroEntry[];

test("every manifest entry's sha256 exists in the CAS after ingest", () => {
	fixture("a-states", 40, "Six subjects in six states.");
	fixture("b-styles", 200, "One cast in six styles.");
	const entries = ingestIntro(src, manifest);
	expect(read()).toEqual(entries);
	expect(entries.map((e) => e.caption)).toEqual(["Six subjects in six states.", "One cast in six styles."]);
	for (const e of entries) {
		expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(getBlob(e.sha256).length).toBeGreaterThan(0);
	}
});

test("a re-ingest keeps each caption by sha256, and a new sheet is appended", () => {
	fixture("a-states", 40, "Six subjects in six states.");
	ingestIntro(src, manifest);
	rmSync(join(src, "a-states.caption.txt"));
	fixture("c-density", 90, "Six, nine or sixteen per image.");
	const entries = ingestIntro(src, manifest);
	expect(entries.map((e) => e.caption)).toEqual(["Six subjects in six states.", "Six, nine or sixteen per image."]);
});

test("an uncaptioned sheet fails the ingest and writes nothing", () => {
	fixture("a-states", 40, "Six subjects in six states.");
	fixture("b-styles", 200, null);
	expect(() => ingestIntro(src, manifest)).toThrow(/b-styles\.png has no caption/);
	expect(existsSync(manifest)).toBe(false);
	expect(existsSync(join(data, "blobs"))).toBe(false);
});

test("a file that is not a PNG fails the ingest and writes nothing", () => {
	fixture("a-states", 40, "Six subjects in six states.");
	writeFileSync(join(src, "fake.png"), "not a png");
	writeFileSync(join(src, "fake.caption.txt"), "A caption.\n");
	expect(() => ingestIntro(src, manifest)).toThrow(/fake\.png is not a PNG/);
	expect(existsSync(manifest)).toBe(false);
	expect(existsSync(join(data, "blobs"))).toBe(false);
});

test("a manifest entry whose blob is missing from the store fails the ingest and writes nothing", () => {
	const prior = `${JSON.stringify([{ sha256: "0".repeat(64), caption: "Gone." }])}\n`;
	writeFileSync(manifest, prior);
	fixture("a-states", 40, "Six subjects in six states.");
	expect(() => ingestIntro(src, manifest)).toThrow(/missing from the store: 0{64}/);
	expect(readFileSync(manifest, "utf8")).toBe(prior);
	expect(existsSync(join(data, "blobs"))).toBe(false);
});

test("a malformed manifest fails the ingest", () => {
	fixture("a-states", 40, "Six subjects in six states.");
	writeFileSync(manifest, JSON.stringify({ sha256: "0".repeat(64), caption: "x" }));
	expect(() => ingestIntro(src, manifest)).toThrow(/expected a JSON array/);
	for (const entry of [{ sha256: "nothex", caption: "x" }, { sha256: "0".repeat(64), caption: " " }, null]) {
		writeFileSync(manifest, JSON.stringify([entry]));
		expect(() => ingestIntro(src, manifest)).toThrow(/manifest\.json\[0\]: expected \{ sha256, caption \}/);
	}
	expect(existsSync(join(data, "blobs"))).toBe(false);
});

test("a directory with no PNGs fails the ingest", () => {
	expect(() => ingestIntro(src, manifest)).toThrow(/no PNG files/);
	expect(existsSync(manifest)).toBe(false);
});

test("the shipped intro manifest names well-formed digests with non-empty captions", () => {
	const shipped = JSON.parse(
		readFileSync(join(import.meta.dir, "..", "intro", "manifest.json"), "utf8"),
	) as IntroEntry[];
	expect(shipped.length).toBeGreaterThan(0);
	for (const e of shipped) {
		expect(Object.keys(e).sort()).toEqual(["caption", "sha256"]);
		expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(e.caption.trim()).not.toBe("");
	}
	expect(new Set(shipped.map((e) => e.sha256)).size).toBe(shipped.length);
});
