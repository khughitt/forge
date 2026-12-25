// What the OpenRouter account can still spend, read before money is approved and before each batch.
import { fromMicros, toMicros } from "../money/prices";

// OpenRouter holds a reservation of credit for every request in flight and refuses a request
// (HTTP 402, in_flight_budget_exhausted) whose reservation the remaining credit cannot cover. The
// reservation is not published, and it is far above an image's bill (about $0.06). Pilot e91d8c8d,
// 2026-11-22: at $6.38 available, one of four square calls sent together was admitted, so one
// reservation is above $3.19; later six landscape calls ran together at about $30 available, so one
// is at most about $5. Inferred from those two rounds, not documented by the provider.
export const RESERVATION_USD = 5;

// accountUsd: the account's credits less its usage. keyUsd: the key's own remaining limit, null
// when the key has none. availableUsd: the smaller of the two, never below zero.
export type Credit = { availableUsd: number; accountUsd: number; keyUsd: number | null };

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

async function getData(url: string, opts: { fetch: typeof fetch; apiKey: string }): Promise<Json> {
	let res: Response;
	let text: string;
	try {
		res = await opts.fetch(url, { method: "GET", headers: { Authorization: `Bearer ${opts.apiKey}` } });
		text = await res.text();
	} catch (e) {
		throw new Error(`could not read OpenRouter credit from ${url}: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (!res.ok)
		throw new Error(`could not read OpenRouter credit from ${url}: HTTP ${res.status}: ${text.slice(0, 300)}`);
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`${url}: reply is not JSON: ${text.slice(0, 300)}`);
	}
	if (!isObject(json) || !isObject(json.data))
		throw new Error(`${url}: reply has no data object: ${text.slice(0, 300)}`);
	return json.data;
}

function amount(data: Json, field: string, url: string): number {
	const v = data[field];
	if (typeof v !== "number" || !Number.isFinite(v))
		throw new Error(`${url}: ${field} is not a number: ${JSON.stringify(v)}`);
	return v;
}

const nonNegative = (usd: number): number => fromMicros(toMicros(Math.max(0, usd)));

// The credits and key endpoints sit beside the images endpoint (…/api/v1/images).
export async function readCredit(opts: { fetch: typeof fetch; apiKey: string; endpoint: string }): Promise<Credit> {
	if (!opts.apiKey) throw new Error("OPENROUTER_API_KEY is not set");
	const creditsUrl = new URL("credits", opts.endpoint).href;
	const keyUrl = new URL("key", opts.endpoint).href;
	const [credits, key] = await Promise.all([getData(creditsUrl, opts), getData(keyUrl, opts)]);
	const accountUsd = nonNegative(
		amount(credits, "total_credits", creditsUrl) - amount(credits, "total_usage", creditsUrl),
	);
	const keyUsd = key.limit_remaining === null ? null : nonNegative(amount(key, "limit_remaining", keyUrl));
	return { availableUsd: keyUsd === null ? accountUsd : Math.min(accountUsd, keyUsd), accountUsd, keyUsd };
}

// How many calls the credit can hold in flight at once.
export const callsCovered = (c: Credit): number => Math.floor(toMicros(c.availableUsd) / toMicros(RESERVATION_USD));
