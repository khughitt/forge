import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, approvalText } from "../src/money/ledger";
import { type PriceKey, allowance, estimate, observedHigh, recordBill, seedPrices } from "../src/money/prices";
import { type Receipt, type Renewal, beginReceipt, finishReceipt } from "../src/money/receipts";

let dir: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-money-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

const renewal = (limitUsd: number, clears: string[] = []): Renewal => ({
	at: "2026-10-23T00:00:00.000Z",
	limitUsd,
	clears,
});

// Earlier spend, billed within its allowance.
const finished = (id: string, billedUsd: number): Receipt => ({
	id,
	session: "s",
	round: 1,
	key: "landscape",
	estimateUsd: billedUsd,
	allowanceUsd: billedUsd,
	startedAt: "2026-10-23T00:00:00.000Z",
	finishedAt: "2026-10-23T00:01:00.000Z",
	billedUsd,
	ok: true,
	error: null,
	imageSha: null,
});

test("seedPrices holds the 2026-10-21 bills and doubles them for +refs", () => {
	expect(seedPrices()).toEqual({
		landscape: 0.044136,
		square: 0.06478,
		"landscape+refs": 0.088272,
		"square+refs": 0.12956,
	});
	expect(estimate("square")).toBe(0.06478);
	expect(allowance("landscape")).toBe(0.088272);
});

test("recordBill raises the observed high and persists it", () => {
	expect(existsSync(join(dir, "prices.json"))).toBe(false);
	recordBill("landscape", 0.05);
	expect(observedHigh("landscape")).toBe(0.05);
	expect(estimate("landscape")).toBe(0.05);
	expect(allowance("landscape")).toBe(0.1);
	recordBill("landscape", 0.045);
	expect(observedHigh("landscape")).toBe(0.05);
	const onDisk = JSON.parse(readFileSync(join(dir, "prices.json"), "utf8"));
	expect(onDisk).toEqual({ landscape: 0.05 });
	// A +refs key keeps twice its plain seed until it is billed itself.
	expect(observedHigh("landscape+refs")).toBe(0.088272);
	recordBill("landscape+refs", 0.09);
	expect(observedHigh("landscape+refs")).toBe(0.09);
});

test("a first +refs bill below the provisional seed replaces it", () => {
	expect(observedHigh("square+refs")).toBe(0.12956);
	recordBill("square+refs", 0.07);
	expect(observedHigh("square+refs")).toBe(0.07);
	expect(allowance("square+refs")).toBe(0.14);
	recordBill("square+refs", 0.06);
	expect(observedHigh("square+refs")).toBe(0.07);
	recordBill("square+refs", 0.08);
	expect(observedHigh("square+refs")).toBe(0.08);
	// A plain key's seed is a real bill: a lower first bill does not replace it.
	recordBill("square", 0.03);
	expect(observedHigh("square")).toBe(0.06478);
	// The other +refs key stays provisional until billed itself.
	expect(observedHigh("landscape+refs")).toBe(0.088272);
});

test("admit([]) follows the batch rule: a renewal, billed within the limit, no unknowns, no breaches", () => {
	expect(new Ledger([], []).admit([])).toBe(false);
	expect(new Ledger([finished("a", 5)], [renewal(5)]).admit([])).toBe(true);
	expect(new Ledger([finished("a", 5.000001)], [renewal(5)]).admit([])).toBe(false);
	const breached = { ...finished("b", 0.3), allowanceUsd: 0.1 };
	expect(new Ledger([breached], [renewal(5)]).admit([])).toBe(false);
	const pending = { ...finished("c", 0), finishedAt: null, billedUsd: null, ok: null };
	expect(new Ledger([pending], [renewal(5)]).admit([])).toBe(false);
});

test("admit refuses a batch whose estimate would cross the limit", () => {
	recordBill("landscape", 0.1);
	const ledger = new Ledger([finished("a", 4.75)], [renewal(5)]);
	expect(ledger.admit(["landscape", "landscape"])).toBe(true);
	expect(ledger.admit(["landscape", "landscape", "landscape"])).toBe(false);
	expect(new Ledger([], []).admit(["landscape"])).toBe(false);
	expect(new Ledger([], []).admit([])).toBe(false);
	expect(new Ledger([], [renewal(5)]).admit([])).toBe(true);
});

// One provider call, begun against the table as it stands and finished with its bill.
const call = (key: PriceKey, billedUsd: number | null, ok = true): Receipt => {
	const r = beginReceipt({ session: "s", round: 1, key });
	return finishReceipt(
		r.id,
		ok ? { ok: true, billedUsd, imageSha: "ab".repeat(32) } : { ok: false, billedUsd, error: "no image" },
	);
};

test("record flags a bill above its allowance", () => {
	recordBill("square", 0.1);
	const ledger = new Ledger([], [renewal(5)]);
	expect(ledger.record(call("square", 0.2))).toEqual({ overAllowance: false });
	// The table now says 0.2, so the next call begins with allowance 0.4.
	expect(ledger.record(call("square", 0.4))).toEqual({ overAllowance: false });
	const over = call("square", 0.81);
	expect(ledger.record(over)).toEqual({ overAllowance: true });
	expect(observedHigh("square")).toBe(0.81);
	expect(ledger.billed).toBe(1.41);
	expect(ledger.breaches).toEqual([over.id]);
	expect(ledger.admit(["square"])).toBe(false);
});

test("admission at the estimate allows the batch, then an allowance breach blocks further work", () => {
	recordBill("landscape", 0.1);
	const ledger = new Ledger([finished("a", 2.45), finished("b", 2.45)], [renewal(5)]);
	expect(ledger.billed).toBe(4.9);
	expect(estimate("landscape")).toBe(0.1);
	expect(ledger.admit(["landscape"])).toBe(true);
	expect(ledger.record(call("landscape", 0.4))).toEqual({ overAllowance: true });
	expect(ledger.admit(["landscape"])).toBe(false);
	expect(ledger.admit([])).toBe(false);
});

test("bills finished out of order are judged by their receipts' allowances in the same process", () => {
	recordBill("landscape", 0.05);
	const ledger = new Ledger([], [renewal(5)]);
	expect(ledger.admit(["landscape", "landscape"])).toBe(true);
	const a = beginReceipt({ session: "s", round: 1, key: "landscape" });
	const b = beginReceipt({ session: "s", round: 1, key: "landscape" });
	expect([a.allowanceUsd, b.allowanceUsd]).toEqual([0.1, 0.1]);
	expect(ledger.record(finishReceipt(a.id, { ok: true, billedUsd: 0.08, imageSha: "ab".repeat(32) }))).toEqual({
		overAllowance: false,
	});
	// The table now allows 0.16, but B was begun at 0.10.
	expect(allowance("landscape")).toBe(0.16);
	expect(ledger.record(finishReceipt(b.id, { ok: true, billedUsd: 0.12, imageSha: "cd".repeat(32) }))).toEqual({
		overAllowance: true,
	});
	expect(ledger.breaches).toEqual([b.id]);
	expect(ledger.admit(["landscape"])).toBe(false);
});

test("a null bill passed to record counts as unknown and blocks admission in the same process", () => {
	const ledger = new Ledger([], [renewal(5)]);
	expect(ledger.record(call("landscape", null, false))).toEqual({ overAllowance: false });
	expect(ledger.unknown).toBe(1);
	expect(ledger.billed).toBe(0);
	expect(ledger.admit(["landscape"])).toBe(false);
	expect(ledger.admit([])).toBe(false);
});

test("a failed call's bill counts as spend but never sets prices", () => {
	const ledger = new Ledger([], [renewal(5)]);
	expect(ledger.record(call("landscape", 0.07, false))).toEqual({ overAllowance: false });
	expect(ledger.billed).toBe(0.07);
	expect(observedHigh("landscape")).toBe(0.044136);
	expect(existsSync(join(dir, "prices.json"))).toBe(false);
});

test("record refuses a pending receipt and a receipt already counted", () => {
	const r = beginReceipt({ session: "s", round: 1, key: "square" });
	const ledger = new Ledger([r], [renewal(5)]);
	expect(() => ledger.record(r)).toThrow(`record: receipt ${r.id} is not finished`);
	const done = finishReceipt(r.id, { ok: true, billedUsd: 0.05, imageSha: "ab".repeat(32) });
	expect(() => ledger.record(done)).toThrow(`record: receipt ${r.id} is already counted by this ledger`);
	const other = call("square", 0.05);
	ledger.record(other);
	expect(() => ledger.record(other)).toThrow("already counted");
});

test("exposure sums the batch's allowances", () => {
	recordBill("landscape", 0.1);
	const ledger = new Ledger([], [renewal(5)]);
	expect(ledger.exposure(["landscape", "landscape", "square"])).toBe(0.52956);
});

test('approvalText without enforcement never contains "up to"', () => {
	const text = approvalText(5, 1.3, false);
	expect(text).toBe(
		"stops starting new work at $5.00; work already running is estimated to add about $1.30 more, and can add more if a call bills unusually high",
	);
	expect(text).not.toContain("up to");
	expect(approvalText(12.5, 0.529, false)).toContain("$12.50");
	expect(approvalText(12.5, 0.529, false)).toContain("$0.53");
});

test('approvalText with enforcement says "up to"', () => {
	const text = approvalText(5, 1.3, true);
	expect(text).toBe("stops starting new work at $5.00; work already running can finish up to $1.30 above that");
});
