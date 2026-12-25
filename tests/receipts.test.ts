import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/money/ledger";
import { recordBill } from "../src/money/prices";
import {
	appendRenewal,
	beginReceipt,
	finishReceipt,
	readReceipts,
	readRenewals,
	spendFromReceipts,
} from "../src/money/receipts";

let dir: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-receipts-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(() => {
	setSystemTime();
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

const S = "sess-1";
const at = "2026-10-23T00:00:00.000Z";
// A fresh CLI process: nothing in memory survives, the ledger is rebuilt from disk.
const fresh = (): Ledger => new Ledger(readReceipts(S), readRenewals(S));

test("an allowance breach under the limit still blocks a fresh process", () => {
	setSystemTime(new Date("2026-11-11T12:00:00.000Z"));
	recordBill("landscape", 0.05);
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const r = beginReceipt({ session: S, round: 1, key: "landscape" });
	expect(r.allowanceUsd).toBe(0.1);
	finishReceipt(r.id, { ok: true, billedUsd: 0.2, imageSha: "ab".repeat(32) });

	const ledger = fresh();
	expect(ledger.billed).toBe(0.2);
	expect(ledger.unknown).toBe(0);
	expect(ledger.breaches).toEqual([r.id]);
	expect(ledger.admit(["landscape"])).toBe(false);

	setSystemTime(new Date("2026-11-11T12:00:00.001Z"));
	appendRenewal(S, { at: new Date().toISOString(), limitUsd: 5, clears: [r.id] });
	const renewed = fresh();
	expect(renewed.breaches).toEqual([]);
	expect(renewed.admit(["landscape"])).toBe(true);
});

test("a price-table update after the request does not clear a breach", () => {
	recordBill("square", 0.1);
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const r = beginReceipt({ session: S, round: 1, key: "square" });
	// Another call's bill lands first and raises the table: the allowance is now 0.8.
	recordBill("square", 0.4);
	finishReceipt(r.id, { ok: true, billedUsd: 0.4, imageSha: "cd".repeat(32) });
	const [got] = readReceipts(S);
	expect(got?.allowanceUsd).toBe(0.2);
	expect(fresh().breaches).toEqual([r.id]);
	expect(fresh().admit(["square"])).toBe(false);
});

test("a billed failure with no image is counted by a ledger built in a fresh process", () => {
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const r = beginReceipt({ session: S, round: 2, key: "landscape" });
	finishReceipt(r.id, { ok: false, billedUsd: 0.04, error: "no image in the response" });

	const receipts = readReceipts(S);
	expect(receipts).toHaveLength(1);
	expect(receipts[0]).toMatchObject({
		id: r.id,
		ok: false,
		billedUsd: 0.04,
		error: "no image in the response",
		imageSha: null,
	});
	expect(receipts[0]?.finishedAt).not.toBeNull();
	const ledger = fresh();
	expect(ledger.billed).toBe(0.04);
	expect(ledger.unknown).toBe(0);
	expect(ledger.admit(["landscape"])).toBe(true);
});

test("a pending receipt never finished blocks admission", () => {
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const r = beginReceipt({ session: S, round: 1, key: "landscape" });
	expect(r).toMatchObject({ finishedAt: null, billedUsd: null, ok: null });
	// The pending line is on disk before beginReceipt returns.
	const lines = readFileSync(join(dir, "sessions", S, "receipts.jsonl"), "utf8")
		.trim()
		.split("\n");
	expect(lines).toHaveLength(1);
	const ledger = fresh();
	expect(ledger.unknown).toBe(1);
	expect(ledger.admit([])).toBe(false);
	expect(ledger.admit(["landscape"])).toBe(false);
});

test("a finished receipt with billedUsd null blocks admission", () => {
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const r = beginReceipt({ session: S, round: 1, key: "landscape" });
	finishReceipt(r.id, { ok: false, billedUsd: null, error: "connection reset" });
	const ledger = fresh();
	expect(ledger.billed).toBe(0);
	expect(ledger.unknown).toBe(1);
	expect(ledger.admit(["landscape"])).toBe(false);
});

test("a torn trailing receipts line fails loudly instead of reading as less spend", () => {
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const r = beginReceipt({ session: S, round: 1, key: "landscape" });
	finishReceipt(r.id, { ok: true, billedUsd: 0.04, imageSha: "ef".repeat(32) });
	const file = join(dir, "sessions", S, "receipts.jsonl");
	appendFileSync(file, '{"id":"torn","session":"sess-1","rou');
	expect(() => readReceipts(S)).toThrow(`${file}:3`);
	expect(() => fresh()).toThrow("receipts.jsonl:3");
});

test("finishReceipt refuses an id this process never began", () => {
	expect(() => finishReceipt("nope", { ok: false, billedUsd: null, error: "x" })).toThrow(
		"finishReceipt: receipt nope was not begun in this process; call finishReceipt in the process that called beginReceipt",
	);
});

test("a renewal that clears an unknown charge admits again and counts its allowance as spend", () => {
	recordBill("landscape", 0.1);
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const pending = beginReceipt({ session: S, round: 1, key: "landscape" });
	const nulled = beginReceipt({ session: S, round: 1, key: "landscape" });
	finishReceipt(nulled.id, { ok: false, billedUsd: null, error: "connection reset" });
	const paid = beginReceipt({ session: S, round: 1, key: "landscape" });
	finishReceipt(paid.id, { ok: true, billedUsd: 0.05, imageSha: "aa".repeat(32) });
	expect(fresh().unknown).toBe(2);
	expect(fresh().admit(["landscape"])).toBe(false);

	appendRenewal(S, { at, limitUsd: 5, clears: [pending.id, nulled.id] });
	const ledger = fresh();
	expect(ledger.unknown).toBe(0);
	// Each cleared unknown counts at its allowance (0.2): 0.2 + 0.2 + 0.05.
	expect(ledger.billed).toBe(0.45);
	expect(ledger.admit(["landscape"])).toBe(true);
	expect(spendFromReceipts(readReceipts(S), readRenewals(S))).toEqual({ billedUsd: 0.45, unknown: 0 });
});

test("a renewal that does not name an unknown charge still blocks", () => {
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const first = beginReceipt({ session: S, round: 1, key: "square" });
	const second = beginReceipt({ session: S, round: 1, key: "square" });
	appendRenewal(S, { at, limitUsd: 10, clears: [first.id] });
	const ledger = fresh();
	expect(ledger.unknown).toBe(1);
	expect(ledger.admit(["square"])).toBe(false);
	expect(ledger.admit([])).toBe(false);
	expect(second.id).not.toBe(first.id);
});

test.each([0, 1])("an unknown-charge renewal leaves a breach that finishes %i ms later", (delayMs) => {
	// Renewal and finish are timestamped to the millisecond; a fast machine can give both the same one.
	setSystemTime(new Date("2026-11-11T12:00:00.000Z"));
	recordBill("landscape", 0.05);
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const r = beginReceipt({ session: S, round: 1, key: "landscape" });
	appendRenewal(S, { at: new Date().toISOString(), limitUsd: 5, clears: [r.id] });
	const cleared = fresh();
	expect(cleared.unknown).toBe(0);
	expect(cleared.billed).toBe(0.1);
	expect(cleared.admit(["landscape"])).toBe(true);

	// Append the finish after the renewal, including when both timestamps tie.
	setSystemTime(new Date(Date.now() + delayMs));
	finishReceipt(r.id, { ok: true, billedUsd: 0.3, imageSha: "ab".repeat(32) });
	const ledger = fresh();
	expect(ledger.billed).toBe(0.3);
	expect(ledger.breaches).toEqual([r.id]);
	expect(ledger.admit(["landscape"])).toBe(false);
});

test("a process killed mid-call leaves a pending receipt that blocks admission", async () => {
	appendRenewal(S, { at, limitUsd: 5, clears: [] });
	const home = mkdtempSync(join(tmpdir(), "forge-home-"));
	const mod = join(import.meta.dir, "..", "src", "money", "receipts.ts");
	const script = `import { beginReceipt } from ${JSON.stringify(mod)};
beginReceipt({ session: ${JSON.stringify(S)}, round: 1, key: "square" });
process.stdout.write("begun\\n");
setInterval(() => {}, 1000);`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		env: { PATH: process.env.PATH ?? "", HOME: home, FORGE_DATA_DIR: dir },
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		const reader = child.stdout.getReader();
		const { value } = await reader.read();
		const said = new TextDecoder().decode(value);
		child.kill("SIGKILL");
		await child.exited;
		if (said !== "begun\n") {
			const stderr = await new Response(child.stderr).text();
			throw new Error(`the child did not report begun (stdout ${JSON.stringify(said)}); its stderr:\n${stderr}`);
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
	const ledger = fresh();
	expect(ledger.unknown).toBe(1);
	expect(ledger.admit(["square"])).toBe(false);
});
