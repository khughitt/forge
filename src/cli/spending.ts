// Provider credentials, credit and limit renewals used by CLI commands.
import { PRICE_KEYS, allowance, fromMicros, toMicros } from "../money/prices";
import { appendRenewal, breaches, readReceipts, readRenewals, unknownCharges } from "../money/receipts";
import { type Credit, readCredit } from "../provider/credit";
import { providerEndpoint } from "../provider/request";
import { MAX_BATCH } from "../round/draw";
import { logEvent } from "../session/log";
import { now } from "./session";

export function apiKey(): string {
	const key = process.env.OPENROUTER_API_KEY;
	if (!key) throw new Error("OPENROUTER_API_KEY is not set");
	return key;
}

export const credit = (key: string): Promise<Credit> =>
	readCredit({ fetch, apiKey: key, endpoint: providerEndpoint() });

// The largest batch in flight times the largest per-call allowance.
export const exposureUsd = (): number =>
	fromMicros(MAX_BATCH * Math.max(...PRICE_KEYS.map((k) => toMicros(allowance(k)))));

// The renewal clears exactly the breaches and unknown charges read here, and says so.
// pageId: the limit page whose submission asked for it; null for `forge limit`.
export function renew(id: string, limitUsd: number, pageId: string | null): { breaches: string[]; unknown: string[] } {
	const receipts = readReceipts(id);
	const renewals = readRenewals(id);
	const cleared = { breaches: breaches(receipts, renewals), unknown: unknownCharges(receipts, renewals) };
	const clears = [...cleared.breaches, ...cleared.unknown];
	appendRenewal(id, pageId === null ? { at: now(), limitUsd, clears } : { at: now(), limitUsd, clears, page: pageId });
	logEvent(id, {
		kind: renewals.length === 0 ? "approval" : "limit-change",
		at: now(),
		data: { limitUsd, exposureUsd: exposureUsd(), cleared, source: pageId === null ? "limit" : "page" },
	});
	return cleared;
}
