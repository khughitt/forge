import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir } from "../paths";
import { expectField, isRecord, readJsonLines } from "../store/jsonl";
import { type PriceKey, allowance, estimate, toMicros } from "./prices";

export type Receipt = {
	id: string;
	session: string;
	round: number;
	key: PriceKey;
	estimateUsd: number;
	allowanceUsd: number;
	startedAt: string;
	finishedAt: string | null;
	billedUsd: number | null;
	ok: boolean | null;
	error: string | null;
	imageSha: string | null;
};

// page: the limit page whose submission made this renewal, so a rerun of `forge apply` makes no second.
export type Renewal = { at: string; limitUsd: number; clears: string[]; page?: string };

export type CallOutcome =
	| { ok: true; billedUsd: number | null; imageSha: string }
	| { ok: false; billedUsd: number | null; error: string };

const sessionFile = (session: string, name: string): string => join(dataDir(), "sessions", session, name);

// Append one line and fsync it before returning; a new file's directory entry is synced too.
function appendDurable(file: string, value: unknown): void {
	const dir = dirname(file);
	mkdirSync(dir, { recursive: true });
	const created = !existsSync(file);
	const bytes = new TextEncoder().encode(`${JSON.stringify(value)}\n`);
	const fd = openSync(file, "a");
	try {
		let done = 0;
		while (done < bytes.length) done += writeSync(fd, bytes, done);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	if (created) {
		const dfd = openSync(dir, "r");
		try {
			fsyncSync(dfd);
		} finally {
			closeSync(dfd);
		}
	}
}

// Receipts begun in this process and not yet finished. A call's result exists only in the
// process that made it, so a finish always follows its begin here.
const open = new Map<string, Receipt>();

// Durable before the request is sent. estimateUsd and allowanceUsd are fixed from the price
// table as it stands now, so a later price update cannot excuse a breach.
export function beginReceipt(r: { session: string; round: number; key: PriceKey }): Receipt {
	const receipt: Receipt = {
		id: crypto.randomUUID(),
		session: r.session,
		round: r.round,
		key: r.key,
		estimateUsd: estimate(r.key),
		allowanceUsd: allowance(r.key),
		startedAt: new Date().toISOString(),
		finishedAt: null,
		billedUsd: null,
		ok: null,
		error: null,
		imageSha: null,
	};
	appendDurable(sessionFile(r.session, "receipts.jsonl"), receipt);
	open.set(receipt.id, receipt);
	return receipt;
}

export function finishReceipt(id: string, result: CallOutcome): Receipt {
	const pending = open.get(id);
	if (!pending) {
		throw new Error(
			`finishReceipt: receipt ${id} was not begun in this process; call finishReceipt in the process that called beginReceipt`,
		);
	}
	if (result.billedUsd !== null) toMicros(result.billedUsd);
	const done: Receipt = {
		...pending,
		finishedAt: new Date().toISOString(),
		billedUsd: result.billedUsd,
		ok: result.ok,
		error: result.ok ? null : result.error,
		imageSha: result.ok ? result.imageSha : null,
	};
	appendDurable(sessionFile(pending.session, "receipts.jsonl"), done);
	open.delete(id);
	return done;
}

// A torn line may be the finish of a billed call, so skipping it could hide spend.
const readLines = (file: string): unknown[] => readJsonLines(file, "; fix it by hand before spending more");

const nullableString = (v: unknown): boolean => v === null || typeof v === "string";

function receiptAt(v: unknown, where: string): Receipt {
	expectField(where, "receipt", isRecord(v), "an object");
	const r = v as Record<string, unknown>;
	expectField(where, "id", typeof r.id === "string", "a string");
	expectField(where, "session", typeof r.session === "string", "a string");
	expectField(where, "round", typeof r.round === "number", "a number");
	expectField(where, "key", typeof r.key === "string", "a price key string");
	expectField(where, "estimateUsd", typeof r.estimateUsd === "number", "a number");
	expectField(where, "allowanceUsd", typeof r.allowanceUsd === "number", "a number");
	expectField(where, "startedAt", typeof r.startedAt === "string", "a timestamp string");
	expectField(where, "finishedAt", nullableString(r.finishedAt), "a timestamp string or null");
	expectField(where, "billedUsd", r.billedUsd === null || typeof r.billedUsd === "number", "a number or null");
	expectField(where, "ok", r.ok === null || typeof r.ok === "boolean", "a boolean or null");
	expectField(where, "error", nullableString(r.error), "a string or null");
	expectField(where, "imageSha", nullableString(r.imageSha), "a string or null");
	return r as unknown as Receipt;
}

// Folds by id, the later line winning, in order of each id's first line.
export function readReceipts(session: string): Receipt[] {
	const byId = new Map<string, Receipt>();
	const file = sessionFile(session, "receipts.jsonl");
	readLines(file).forEach((v, i) => {
		const r = receiptAt(v, `${file}:${i + 1}`);
		byId.set(r.id, r);
	});
	return [...byId.values()];
}

export function appendRenewal(session: string, r: Renewal): void {
	toMicros(r.limitUsd);
	appendDurable(sessionFile(session, "approvals.jsonl"), r);
}

export function readRenewals(session: string): Renewal[] {
	const file = sessionFile(session, "approvals.jsonl");
	return readLines(file).map((v, i) => {
		const where = `${file}:${i + 1}`;
		expectField(where, "renewal", isRecord(v), "an object");
		const r = v as Record<string, unknown>;
		expectField(where, "at", typeof r.at === "string", "a timestamp string");
		expectField(where, "limitUsd", typeof r.limitUsd === "number", "a number");
		expectField(
			where,
			"clears",
			Array.isArray(r.clears) && r.clears.every((c) => typeof c === "string"),
			"an array of receipt ids",
		);
		expectField(where, "page", r.page === undefined || typeof r.page === "string", "a string when present");
		return r as unknown as Renewal;
	});
}

const instant = (iso: string, what: string): number => {
	const t = Date.parse(iso);
	if (Number.isNaN(t)) throw new Error(`${what}: not a timestamp: ${JSON.stringify(iso)}`);
	return t;
};

// Finished receipts billed above the allowance fixed when they began. A renewal clears
// a breach only when it names the receipt and is dated strictly after the receipt's finish.
// Equal timestamps leave the breach open because they cannot establish the order.
export function breaches(receipts: Receipt[], renewals: Renewal[]): string[] {
	const clearedAt = (id: string, finishedAt: string): boolean =>
		renewals.some((n) => n.clears.includes(id) && instant(n.at, "renewal") > instant(finishedAt, `receipt ${id}`));
	return receipts
		.filter(
			(r) =>
				r.finishedAt !== null &&
				r.billedUsd !== null &&
				toMicros(r.billedUsd) > toMicros(r.allowanceUsd) &&
				!clearedAt(r.id, r.finishedAt),
		)
		.map((r) => r.id);
}

const billed = (r: Receipt): boolean => r.finishedAt !== null && r.billedUsd !== null;

// Unknown counts receipts still pending or finished without a billed cost. A renewal
// that clears such a receipt resolves it, and it counts at its allowance, the conservative figure.
export function spendFromReceipts(receipts: Receipt[], renewals: Renewal[]): { billedUsd: number; unknown: number } {
	const cleared = new Set(renewals.flatMap((r) => r.clears));
	let micros = 0;
	let unknown = 0;
	for (const r of receipts) {
		if (billed(r)) micros += toMicros(r.billedUsd as number);
		else if (cleared.has(r.id)) micros += toMicros(r.allowanceUsd);
		else unknown++;
	}
	return { billedUsd: micros / 1e6, unknown };
}

// The ids spendFromReceipts counts as unknown: no billed cost yet, and no renewal has cleared them.
export function unknownCharges(receipts: Receipt[], renewals: Renewal[]): string[] {
	const cleared = new Set(renewals.flatMap((r) => r.clears));
	return receipts.filter((r) => !billed(r) && !cleared.has(r.id)).map((r) => r.id);
}
