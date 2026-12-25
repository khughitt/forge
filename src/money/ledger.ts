import { type PriceKey, allowance, estimate, fromMicros, recordBill, toMicros } from "./prices";
import { type Receipt, type Renewal, breaches, readReceipts, readRenewals, spendFromReceipts } from "./receipts";

// Spend as the receipts on disk tell it. Every CLI process builds a fresh one; record() keeps it
// current for the calls this process finishes after building it.
export class Ledger {
	readonly limitUsd: number | null;
	private billedMicros: number;
	private unknownCount: number;
	private breachIds: string[];
	private counted: Set<string>;

	constructor(receipts: Receipt[], renewals: Renewal[]) {
		const spend = spendFromReceipts(receipts, renewals);
		this.billedMicros = toMicros(spend.billedUsd);
		this.unknownCount = spend.unknown;
		this.breachIds = breaches(receipts, renewals);
		this.counted = new Set(receipts.map((r) => r.id));
		const latest = renewals.at(-1);
		this.limitUsd = latest ? latest.limitUsd : null;
	}

	static load(session: string): Ledger {
		return new Ledger(readReceipts(session), readRenewals(session));
	}

	get billed(): number {
		return fromMicros(this.billedMicros);
	}

	get unknown(): number {
		return this.unknownCount;
	}

	get breaches(): string[] {
		return [...this.breachIds];
	}

	// No renewal admits nothing. An unknown charge or a breach refuses everything until a renewal.
	// An empty batch follows the same rule.
	admit(batch: PriceKey[]): boolean {
		if (this.limitUsd === null || this.unknownCount > 0 || this.breachIds.length > 0) return false;
		const est = batch.reduce((sum, k) => sum + toMicros(estimate(k)), 0);
		return this.billedMicros + est <= toMicros(this.limitUsd);
	}

	// A finished receipt is judged against the allowance fixed when it began, as
	// breaches() judges it on disk. A null bill is an unknown charge. Only a successful call's bill
	// sets prices; a failed call's bill is spend all the same.
	record(r: Receipt): { overAllowance: boolean } {
		if (r.finishedAt === null) throw new Error(`record: receipt ${r.id} is not finished`);
		if (this.counted.has(r.id)) throw new Error(`record: receipt ${r.id} is already counted by this ledger`);
		this.counted.add(r.id);
		if (r.billedUsd === null) {
			this.unknownCount++;
			return { overAllowance: false };
		}
		const micros = toMicros(r.billedUsd);
		this.billedMicros += micros;
		const overAllowance = micros > toMicros(r.allowanceUsd);
		if (overAllowance) this.breachIds.push(r.id);
		if (r.ok) recordBill(r.key, r.billedUsd);
		return { overAllowance };
	}

	exposure(batch: PriceKey[]): number {
		return fromMicros(batch.reduce((sum, k) => sum + toMicros(allowance(k)), 0));
	}
}

const dollars = (usd: number): string => `$${(Math.round(toMicros(usd) / 1e4) / 100).toFixed(2)}`;

// What the approval says about the OpenRouter credit, or null when it covers the session at full
// speed: the limit plus the exposure, with a full batch's reservations still free at the limit.
export function creditText(
	credit: { availableUsd: number },
	limitUsd: number,
	exposureUsd: number,
	reservationUsd: number,
	maxBatch: number,
): string | null {
	const available = toMicros(credit.availableUsd);
	const need = toMicros(limitUsd) + toMicros(exposureUsd);
	if (available < need) {
		return `Your OpenRouter credit is ${dollars(credit.availableUsd)}, less than the limit plus that (${dollars(fromMicros(need))}), so drawing will stop when the credit runs out: add at least ${dollars(fromMicros(need - available))} to cover it.`;
	}
	const fullSpeed = toMicros(limitUsd) + maxBatch * toMicros(reservationUsd);
	if (available < fullSpeed) {
		return `Each image call holds about ${dollars(reservationUsd)} of your OpenRouter credit (${dollars(credit.availableUsd)}) while it runs, so rounds will draw fewer images at a time, and take longer, once less than ${dollars(fromMicros(maxBatch * toMicros(reservationUsd)))} of it is left.`;
	}
	return null;
}

// "up to" is reserved for an overrun bound the provider enforces.
export function approvalText(limitUsd: number, exposureUsd: number, enforced: boolean): string {
	const head = `stops starting new work at ${dollars(limitUsd)}; work already running`;
	return enforced
		? `${head} can finish up to ${dollars(exposureUsd)} above that`
		: `${head} is estimated to add about ${dollars(exposureUsd)} more, and can add more if a call bills unusually high`;
}
