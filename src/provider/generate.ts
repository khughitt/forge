import { decodePng } from "../image/png";
import type { ImageRequest } from "./request";

export type GenerateResult =
	| { ok: true; png: Uint8Array; width: number; height: number; billedUsd: number | null }
	| { ok: false; error: string; billedUsd: number | null; status: number | null };

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

// The provider's own charge: usage.cost, else usage.total_cost, else unknown (null).
function billedCost(json: unknown): number | null {
	if (!isObject(json) || !isObject(json.usage)) return null;
	for (const v of [json.usage.cost, json.usage.total_cost]) {
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return null;
}

// OpenRouter bills image generation all or nothing: a failed or cancelled generation is not
// billed, and an HTTP error status with a JSON error body is such a failure (probe 2026-10-28).
// A 2xx reply, a body without an error, or no reply at all cannot show the call was unbilled.
function unbilledError(json: unknown): boolean {
	return isObject(json) && (isObject(json.error) || (typeof json.error === "string" && json.error !== ""));
}

function extractPng(json: Json): { png: Uint8Array; width: number; height: number } {
	const data = json.data;
	const entry = Array.isArray(data) ? data[0] : undefined;
	const raw = isObject(entry) ? entry.b64_json : undefined;
	if (typeof raw !== "string" || raw === "") {
		throw new Error(`no image in the response: ${JSON.stringify(json).slice(0, 220)}`);
	}
	const declared =
		isObject(entry) && typeof entry.media_type === "string"
			? entry.media_type
			: raw.startsWith("data:")
				? raw.slice(5).split(/[;,]/)[0]
				: null;
	if (declared && declared !== "image/png") {
		throw new Error(`response declares ${declared}, not image/png`);
	}
	const bytes = new Uint8Array(Buffer.from(raw.startsWith("data:") ? (raw.split(",")[1] ?? "") : raw, "base64"));
	const { w, h } = decodePng(bytes);
	return { png: bytes, width: w, height: h };
}

export async function generate(
	req: ImageRequest,
	opts: { fetch: typeof fetch; apiKey: string; endpoint?: string },
): Promise<GenerateResult> {
	if (!opts.apiKey) throw new Error("OPENROUTER_API_KEY is not set");
	const endpoint = opts.endpoint ?? req.endpoint;
	let res: Response;
	let text: string;
	try {
		res = await opts.fetch(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${opts.apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(req.body),
		});
		text = await res.text();
	} catch (e) {
		return {
			ok: false,
			error: `${endpoint}: ${e instanceof Error ? e.message : String(e)}`,
			billedUsd: null,
			status: null,
		};
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return {
			ok: false,
			error: `${endpoint}: HTTP ${res.status}: ${text.slice(0, 600)}`,
			billedUsd: null,
			status: res.status,
		};
	}
	const billedUsd = billedCost(json);
	if (!res.ok) {
		return {
			ok: false,
			error: `${endpoint}: HTTP ${res.status}: ${text.slice(0, 600)}`,
			billedUsd: billedUsd ?? (unbilledError(json) ? 0 : null),
			status: res.status,
		};
	}
	if (!isObject(json)) {
		return { ok: false, error: `${endpoint}: reply is not a JSON object`, billedUsd, status: res.status };
	}
	if (json.error) {
		return { ok: false, error: JSON.stringify(json.error), billedUsd, status: res.status };
	}
	try {
		return { ok: true, ...extractPng(json), billedUsd };
	} catch (e) {
		return {
			ok: false,
			error: e instanceof Error ? e.message : String(e),
			billedUsd,
			status: res.status,
		};
	}
}
