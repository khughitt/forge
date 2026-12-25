// Corrupt stored state and malformed inputs fail with an error that names the file and line, the
// field, or the offending value (forge-6d2e62); a corrupt blob repairs itself.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sharedCanvas } from "../src/image/canvas";
import { readReceipts, readRenewals } from "../src/money/receipts";
import { dataDir } from "../src/paths";
import { gridPrompt } from "../src/prompt/compose";
import { applySubmission } from "../src/session/cast";
import { logEvent, readEvents } from "../src/session/log";
import { createSession, loadSession, newSession, saveSession, sessionDir } from "../src/session/model";
import { writeAtomic } from "../src/store/atomic";
import { getBlob, putBlob } from "../src/store/cas";
import { readImageRecords } from "../src/store/records";
import { cell, sessionWith, sub } from "./page-helpers";

let dir: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-fail-early-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

const sessionsFile = (id: string, name: string): string => join(dir, "sessions", id, name);
const writeLines = (file: string, lines: string[]): void => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${lines.join("\n")}\n`);
};

test("146: a torn events line names the file and line", () => {
	logEvent("s1", { kind: "idea", at: "2026-10-28T00:00:00Z" });
	const file = sessionsFile("s1", "events.jsonl");
	appendFileSync(file, '{"kind":"pha');
	expect(() => readEvents("s1")).toThrow(`${file}:2: unreadable line`);
});

test("146: an event without a kind names the file, line and field", () => {
	const file = sessionsFile("s1", "events.jsonl");
	writeLines(file, ['{"at":"2026-10-28T00:00:00Z"}']);
	expect(() => readEvents("s1")).toThrow(`${file}:1: kind must be a string`);
});

test("146: a session.json that is not JSON names the file", () => {
	const file = join(sessionDir("s1"), "session.json");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, '{"id":"s1",');
	expect(() => loadSession("s1")).toThrow(`${file}: not valid JSON`);
});

test("146: a session.json from before a field existed names the file and the field", () => {
	const s = newSession("x");
	saveSession(s);
	const file = join(sessionDir(s.id), "session.json");
	const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	Reflect.deleteProperty(raw, "pending");
	writeFileSync(file, JSON.stringify(raw));
	expect(() => loadSession(s.id)).toThrow(`${file}: field "pending" is missing or has the wrong type`);
});

test("146: a session.json missing members names the field instead of a TypeError", () => {
	const s = newSession("x");
	saveSession(s);
	const file = join(sessionDir(s.id), "session.json");
	const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	Reflect.deleteProperty(raw, "members");
	writeFileSync(file, JSON.stringify(raw));
	expect(() => loadSession(s.id)).toThrow(`${file}: field "members" is missing or has the wrong type`);
});

test("54: a torn image record names the file and line", () => {
	const file = join(dir, "records", "images.jsonl");
	writeLines(file, ['{"sha256":"ab","receipt":"r","session":"s"}', '{"sha256":']);
	expect(() => readImageRecords()).toThrow(`${file}:2: unreadable line`);
});

test("54: an image record without a sha256 names the file, line and field", () => {
	const file = join(dir, "records", "images.jsonl");
	writeLines(file, ['{"receipt":"r","session":"s"}']);
	expect(() => readImageRecords()).toThrow(`${file}:1: sha256 must be a string`);
});

test("118: a renewal without clears names the file, line and field", () => {
	const file = sessionsFile("s1", "approvals.jsonl");
	writeLines(file, ['{"at":"2026-10-23T00:00:00.000Z","limitUsd":5}']);
	expect(() => readRenewals("s1")).toThrow(`${file}:1: clears must be an array of receipt ids`);
});

test("118: a receipt with a non-numeric allowance names the file, line and field", () => {
	const file = sessionsFile("s1", "receipts.jsonl");
	writeLines(file, [
		JSON.stringify({
			id: "r1",
			session: "s1",
			round: 1,
			key: "landscape",
			estimateUsd: 0.04,
			allowanceUsd: "lots",
			startedAt: "2026-10-23T00:00:00.000Z",
			finishedAt: null,
			billedUsd: null,
			ok: null,
			error: null,
			imageSha: null,
		}),
	]);
	expect(() => readReceipts("s1")).toThrow(`${file}:1: allowanceUsd must be a number`);
});

test("57: a relative FORGE_DATA_DIR is refused, naming it", () => {
	process.env.FORGE_DATA_DIR = "relative/store";
	expect(() => dataDir()).toThrow('FORGE_DATA_DIR must be an absolute path, got "relative/store"');
});

test("55: putBlob replaces a truncated blob so getBlob works again", () => {
	const bytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
	const sha = putBlob(bytes);
	const file = join(dir, "blobs", sha.slice(0, 2), sha);
	writeFileSync(file, bytes.slice(0, 2));
	expect(() => getBlob(sha)).toThrow("hash mismatch");
	expect(putBlob(bytes)).toBe(sha);
	expect(Array.from(getBlob(sha))).toEqual([...bytes]);
});

test("55: writeAtomic leaves no .tmp file when the rename fails", () => {
	// The target is a non-empty directory, so the rename onto it fails after the temp file is written.
	const target = join(dir, "target");
	mkdirSync(join(target, "inner"), { recursive: true });
	expect(() => writeAtomic(target, new Uint8Array([1]))).toThrow();
	expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("147: createSession fails when the session id is taken and leaves the first session alone", () => {
	const s = newSession("first");
	createSession(s);
	const file = join(sessionDir(s.id), "session.json");
	const before = readFileSync(file, "utf8");
	expect(() => createSession({ ...s, idea: "second" })).toThrow(`session ${s.id} already exists`);
	expect(readFileSync(file, "utf8")).toBe(before);
	expect(readdirSync(sessionDir(s.id)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("88: a canvas anchored on the floor refuses an all-transparent state", () => {
	const blank = { w: 4, h: 4, buf: new Uint8Array(4 * 4 * 4) };
	expect(() => sharedCanvas({ idle: blank }, "floor")).toThrow("entirely transparent");
});

test("98: gridPrompt refuses more cells than the grid holds", () => {
	const c = { idea: { id: "a", text: "A" }, style: { id: "x", text: "X" } };
	expect(() => gridPrompt([c, c, c], 1, 2)).toThrow("3 cells do not fit a 1 x 2 grid (2 cells)");
});

const gridPage = () => ({ id: "p1", kind: "grid" as const, cells: [cell(1)] });
const statesPage = () => ({ id: "p1", kind: "states" as const, cells: [cell(1)] });
const limitPage = () => ({ id: "p1", kind: "limit" as const, cells: [] });

test("138: reroll is refused on a states page, a takes page and a limit page", () => {
	for (const kind of ["states", "takes", "limit"] as const) {
		const s = sessionWith({ id: "p1", kind, cells: [] });
		expect(() => applySubmission(s, sub("p1", { reroll: true }))).toThrow(`reroll on a ${kind} page`);
	}
});

test("138: confirmed is refused where it does not apply, and a cell not on the page is refused", () => {
	const s = sessionWith(limitPage());
	expect(() => applySubmission(s, sub("p1", { confirmed: [1], limitUsd: 5 }))).toThrow("confirmed on a limit page");
	for (const page of [gridPage(), statesPage()]) {
		expect(() => applySubmission(sessionWith(page), sub("p1", { confirmed: [7] }))).toThrow("cell 7 is not on page p1");
	}
});
