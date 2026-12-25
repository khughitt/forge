import { afterEach, beforeEach, expect, test } from "bun:test";
import { encodePng } from "../src/image/png";
import { RESERVATION_USD, callsCovered, readCredit } from "../src/provider/credit";
import { generate } from "../src/provider/generate";
import { DEFAULT_ENDPOINT, aspectRatio, imageRequest } from "../src/provider/request";

const png = encodePng({ w: 1, h: 1, buf: new Uint8Array([1, 2, 3, 255]) });
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const reply = (body: unknown, status = 200) => Response.json(body, { status }) as Response;
const fake = (res: () => Response | Promise<Response>) => {
	const calls: { url: string; init: RequestInit }[] = [];
	const f = (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return res();
	}) as unknown as typeof fetch;
	return { f, calls };
};

let saved: string | undefined;
beforeEach(() => {
	saved = process.env.FORGE_PROVIDER_URL;
	Reflect.deleteProperty(process.env, "FORGE_PROVIDER_URL");
});
afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_PROVIDER_URL");
	else process.env.FORGE_PROVIDER_URL = saved;
});

const run = (f: typeof fetch, apiKey = "k") => generate(imageRequest("draw", [], "1:1"), { fetch: f, apiKey });

test("success returns the PNG and usage.cost", async () => {
	const { f, calls } = fake(() => reply({ data: [{ b64_json: b64(png) }], usage: { cost: 0.042 } }));
	const r = await run(f);
	expect(r.ok).toBe(true);
	if (r.ok) expect(Array.from(r.png)).toEqual(Array.from(png));
	expect(r.billedUsd).toBe(0.042);
	expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/images");
	expect(calls[0]?.init.method).toBe("POST");
	const headers = calls[0]?.init.headers as Record<string, string>;
	expect(headers.Authorization).toBe("Bearer k");
	expect(headers["Content-Type"]).toBe("application/json");
	expect(JSON.parse(calls[0]?.init.body as string)).toEqual(imageRequest("draw", [], "1:1").body);
});

test("an image returned as a PNG data URI is decoded", async () => {
	const { f } = fake(() => reply({ data: [{ b64_json: `data:image/png;base64,${b64(png)}` }], usage: { cost: 0.04 } }));
	const r = await run(f);
	expect(r.ok).toBe(true);
	if (r.ok) expect(Array.from(r.png)).toEqual(Array.from(png));
	expect(r.billedUsd).toBe(0.04);
});

test("a JPEG data URI is refused and keeps billedUsd", async () => {
	const { f } = fake(() =>
		reply({ data: [{ b64_json: `data:image/jpeg;base64,${b64(png)}` }], usage: { cost: 0.05 } }),
	);
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) expect(r.error).toContain("response declares image/jpeg");
	expect(r.billedUsd).toBe(0.05);
});

test("a reply without a data key returns ok false and keeps billedUsd", async () => {
	const { f } = fake(() => reply({ usage: { cost: 0.02 } }));
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) expect(r.error).toContain("no image in the response");
	expect(r.billedUsd).toBe(0.02);
});

test("a body stream that fails after a 200 returns ok false with null billedUsd", async () => {
	const body = new ReadableStream({
		start(c) {
			c.error(new Error("stream reset"));
		},
	});
	const { f } = fake(() => new Response(body, { status: 200 }));
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) {
		expect(r.error).toContain("stream reset");
		expect(r.status).toBeNull();
	}
	expect(r.billedUsd).toBeNull();
});

test("falls back to usage.total_cost", async () => {
	const { f } = fake(() => reply({ data: [{ b64_json: b64(png) }], usage: { total_cost: 0.07 } }));
	expect((await run(f)).billedUsd).toBe(0.07);
});

test("success without usage has null billedUsd", async () => {
	const { f } = fake(() => reply({ data: [{ b64_json: b64(png) }] }));
	const r = await run(f);
	expect(r.ok).toBe(true);
	expect(r.billedUsd).toBeNull();
});

test("HTTP 404 returns ok false with the body text", async () => {
	const { f } = fake(() => reply({ message: "No allowed providers" }, 404));
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) {
		expect(r.error).toContain("404");
		expect(r.error).toContain("No allowed providers");
	}
	expect(r.billedUsd).toBeNull();
});

// OpenRouter bills image generation all or nothing: an HTTP error with a JSON error body is a
// failed generation and is not billed. Transport failures and non-JSON bodies stay unknown.
test("an HTTP error with a JSON error body and no usage bills zero", async () => {
	for (const [status, error] of [
		[402, { code: 402, message: "in_flight_budget_exhausted" }],
		[400, { name: "ZodError", message: "input_references[0].type" }],
		[502, "upstream failed"],
	] as const) {
		const { f } = fake(() => reply({ error }, status));
		const r = await run(f);
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.error).toContain(String(status));
			expect(r.status).toBe(status);
		}
		expect(r.billedUsd).toBe(0);
	}
});

// GET /credits and /key beside the images endpoint, each answered from a table.
const creditFake = (replies: Record<string, () => Response>) => {
	const urls: string[] = [];
	const f = (async (url: string) => {
		urls.push(url);
		const path = new URL(url).pathname;
		const r = replies[path];
		if (r === undefined) throw new Error(`unexpected ${url}`);
		return r();
	}) as unknown as typeof fetch;
	return { f, urls };
};

const readAt = (f: typeof fetch) =>
	readCredit({ fetch: f, apiKey: "k", endpoint: "https://openrouter.ai/api/v1/images" });

test("readCredit takes the smaller of the account's credit and the key's remaining limit", async () => {
	const account = () => reply({ data: { total_credits: 75, total_usage: 68.62 } });
	const { f, urls } = creditFake({
		"/api/v1/credits": account,
		"/api/v1/key": () => reply({ data: { limit: 100, limit_remaining: 39.66 } }),
	});
	expect(await readAt(f)).toEqual({ availableUsd: 6.38, accountUsd: 6.38, keyUsd: 39.66 });
	expect(urls.sort()).toEqual(["https://openrouter.ai/api/v1/credits", "https://openrouter.ai/api/v1/key"]);

	const capped = creditFake({
		"/api/v1/credits": account,
		"/api/v1/key": () => reply({ data: { limit: 10, limit_remaining: 2.5 } }),
	});
	expect((await readAt(capped.f)).availableUsd).toBe(2.5);

	const unlimited = creditFake({
		"/api/v1/credits": account,
		"/api/v1/key": () => reply({ data: { limit: null, limit_remaining: null } }),
	});
	expect(await readAt(unlimited.f)).toEqual({ availableUsd: 6.38, accountUsd: 6.38, keyUsd: null });
});

test("readCredit fails, naming the endpoint, on an HTTP error or a missing amount", async () => {
	const ok = () => reply({ data: { limit: null, limit_remaining: null } });
	const denied = creditFake({ "/api/v1/credits": () => reply({ error: "no" }, 401), "/api/v1/key": ok });
	await expect(readAt(denied.f)).rejects.toThrow(
		"could not read OpenRouter credit from https://openrouter.ai/api/v1/credits: HTTP 401",
	);
	const missing = creditFake({ "/api/v1/credits": () => reply({ data: { total_credits: 5 } }), "/api/v1/key": ok });
	await expect(readAt(missing.f)).rejects.toThrow("total_usage is not a number");
});

test("callsCovered counts whole reservations", () => {
	const at = (availableUsd: number) => callsCovered({ availableUsd, accountUsd: availableUsd, keyUsd: null });
	expect([at(0), at(RESERVATION_USD - 0.01), at(RESERVATION_USD), at(6 * RESERVATION_USD + 1)]).toEqual([0, 0, 1, 6]);
});

test("a 2xx reply with a JSON error body and no usage stays unknown", async () => {
	const { f } = fake(() => reply({ error: { message: "moderation" } }));
	const r = await run(f);
	expect(r.ok).toBe(false);
	expect(r.billedUsd).toBeNull();
});

test("a non-JSON body returns ok false with status and excerpt", async () => {
	const { f } = fake(() => new Response("<html>bad gateway</html>", { status: 502 }));
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) {
		expect(r.error).toContain("502");
		expect(r.error).toContain("bad gateway");
	}
	expect(r.billedUsd).toBeNull();
});

test("a billed reply with non-PNG bytes returns ok false and keeps billedUsd", async () => {
	const { f } = fake(() =>
		reply({
			data: [{ b64_json: b64(new Uint8Array([255, 216, 255, 0])) }],
			usage: { cost: 0.05 },
		}),
	);
	const r = await run(f);
	expect(r.ok).toBe(false);
	expect(r.billedUsd).toBe(0.05);
});

test("a declared non-PNG media_type is refused and keeps billedUsd", async () => {
	const { f } = fake(() =>
		reply({
			data: [{ b64_json: b64(png), media_type: "image/jpeg" }],
			usage: { cost: 0.05 },
		}),
	);
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) expect(r.error).toContain("image/jpeg");
	expect(r.billedUsd).toBe(0.05);
});

test("a JSON error body with a cost returns ok false and keeps billedUsd", async () => {
	const { f } = fake(() => reply({ error: { message: "moderation" }, usage: { cost: 0.03 } }));
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) expect(r.error).toContain("moderation");
	expect(r.billedUsd).toBe(0.03);
});

test("an HTTP error body that carries a cost keeps billedUsd", async () => {
	const { f } = fake(() => reply({ error: "x", usage: { cost: 0.01 } }, 500));
	const r = await run(f);
	expect(r.ok).toBe(false);
	expect(r.billedUsd).toBe(0.01);
});

test("empty data returns ok false and keeps billedUsd", async () => {
	const { f } = fake(() => reply({ data: [], usage: { cost: 0.02 } }));
	const r = await run(f);
	expect(r.ok).toBe(false);
	expect(r.billedUsd).toBe(0.02);
});

test("a rejected fetch returns ok false with null billedUsd", async () => {
	const f = (async () => {
		throw new Error("socket closed");
	}) as unknown as typeof fetch;
	const r = await run(f);
	expect(r.ok).toBe(false);
	if (!r.ok) expect(r.error).toContain("socket closed");
	expect(r.billedUsd).toBeNull();
});

test("references become data URLs in input_references", async () => {
	const ref = new Uint8Array([9, 8, 7]);
	const req = imageRequest("p", [ref], "3:2");
	const body = req.body as Record<string, unknown>;
	expect(body.model).toBe("openai/gpt-5.4-image-2");
	expect(body.n).toBe(1);
	expect(body.quality).toBe("medium");
	expect(body.provider).toEqual({ only: ["openai"], allow_fallbacks: false });
	expect(body.input_references).toEqual([
		{ type: "image_url", image_url: { url: `data:image/png;base64,${b64(ref)}` } },
	]);
	expect((imageRequest("p", [], "3:2").body as Record<string, unknown>).input_references).toBeUndefined();
});

test("the requested aspect ratio is sent as aspect_ratio", () => {
	expect((imageRequest("p", [], "3:2").body as Record<string, unknown>).aspect_ratio).toBe("3:2");
	expect((imageRequest("p", [], "1:1").body as Record<string, unknown>).aspect_ratio).toBe("1:1");
});

test("a layout's aspect ratio is its own when supported, else the nearest supported one of its shape", () => {
	expect(aspectRatio(3, 2)).toBe("3:2");
	expect(aspectRatio(6, 4)).toBe("3:2");
	expect(aspectRatio(3, 3)).toBe("1:1");
	expect(aspectRatio(4, 4)).toBe("1:1");
	expect(aspectRatio(4, 3)).toBe("4:3");
	expect(aspectRatio(16, 9)).toBe("16:9");
	expect(aspectRatio(2, 1)).toBe("16:9");
	expect(aspectRatio(5, 4)).toBe("4:3");
	// Nearer to square than to 4:3, but a landscape layout keeps a landscape ratio (its price key).
	expect(aspectRatio(9, 8)).toBe("4:3");
	expect(aspectRatio(1, 1)).toBe("1:1");
	expect(() => aspectRatio(2, 3)).toThrow("no aspect ratio for a 2x3 layout");
});

test("the endpoint follows FORGE_PROVIDER_URL at call time; opts.endpoint overrides", async () => {
	process.env.FORGE_PROVIDER_URL = "http://127.0.0.1:1/x";
	const req = imageRequest("p", [], "1:1");
	expect(req.endpoint).toBe("http://127.0.0.1:1/x");
	const { f, calls } = fake(() => reply({ data: [{ b64_json: b64(png) }] }));
	await generate(req, { fetch: f, apiKey: "k", endpoint: "http://other/y" });
	expect(calls[0]?.url).toBe("http://other/y");
});

test("endpoint ignores FORGE2_PROVIDER_URL", () => {
	const old = process.env.FORGE2_PROVIDER_URL;
	process.env.FORGE2_PROVIDER_URL = "http://127.0.0.1:1/old";
	try {
		expect(imageRequest("p", [], "1:1").endpoint).toBe(DEFAULT_ENDPOINT);
	} finally {
		if (old === undefined) Reflect.deleteProperty(process.env, "FORGE2_PROVIDER_URL");
		else process.env.FORGE2_PROVIDER_URL = old;
	}
});

test("no request is made without an API key", async () => {
	const { f, calls } = fake(() => reply({}));
	await expect(run(f, "")).rejects.toThrow("OPENROUTER_API_KEY is not set");
	expect(calls.length).toBe(0);
});
