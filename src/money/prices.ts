import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../paths";
import { writeAtomic } from "../store/atomic";

export type PriceKey = "landscape" | "square" | "landscape+refs" | "square+refs";

export const PRICE_KEYS: readonly PriceKey[] = ["landscape", "square", "landscape+refs", "square+refs"];

// Money is compared in integer micro-dollars. Each USD amount is rounded once, here.
export function toMicros(usd: number): number {
	if (!Number.isFinite(usd) || usd < 0) throw new Error(`not a dollar amount: ${usd}`);
	return Math.round(usd * 1e6);
}

export const fromMicros = (micros: number): number => micros / 1e6;

// The 2026-10-21 billed costs; a reference-image call starts at twice the plain rate.
export function seedPrices(): Record<PriceKey, number> {
	return {
		landscape: 0.044136,
		square: 0.06478,
		"landscape+refs": 0.088272,
		"square+refs": 0.12956,
	};
}

const file = (): string => join(dataDir(), "prices.json");

// prices.json holds an observed high per key. A plain key is written only once a bill beats its
// seed (a real 2026-10-21 bill). A +refs key's seed is provisional, so its first bill is always
// written: a +refs key is present exactly when it has been billed.
function readTable(): Partial<Record<PriceKey, number>> {
	if (!existsSync(file())) return {};
	const json: unknown = JSON.parse(readFileSync(file(), "utf8"));
	if (typeof json !== "object" || json === null || Array.isArray(json)) {
		throw new Error(`${file()}: not a price table`);
	}
	const table: Partial<Record<PriceKey, number>> = {};
	for (const [k, v] of Object.entries(json)) {
		if (!(PRICE_KEYS as readonly string[]).includes(k) || typeof v !== "number") {
			throw new Error(`${file()}: bad entry ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
		}
		toMicros(v);
		table[k as PriceKey] = v;
	}
	return table;
}

export function observedHigh(key: PriceKey): number {
	return readTable()[key] ?? seedPrices()[key];
}

export const estimate = (key: PriceKey): number => observedHigh(key);

export const allowance = (key: PriceKey): number => fromMicros(2 * toMicros(observedHigh(key)));

const provisional = (key: PriceKey): boolean => key.endsWith("+refs");

// A +refs key's first bill replaces its provisional seed, whatever its value. Otherwise
// the observed high only rises.
export function recordBill(key: PriceKey, usd: number): void {
	const table = readTable();
	const high = table[key];
	const replacesSeed = high === undefined && provisional(key);
	if (!replacesSeed && toMicros(usd) <= toMicros(high ?? seedPrices()[key])) return;
	table[key] = fromMicros(toMicros(usd));
	writeAtomic(file(), new TextEncoder().encode(`${JSON.stringify(table)}\n`));
}
