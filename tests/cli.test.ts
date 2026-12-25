// The forge CLI end to end, in subprocesses. Each child gets an environment built key by key and
// a provider URL at a local fake server that returns fixture sheets and records every request body.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMember, validateThemePack } from "familiar-theme";
import { type Rgba, decodePng, encodePng } from "../src/image/png";
import { writePack } from "../src/pack/write";
import { FACE_DEFAULT_LINE } from "../src/prompt/contract";
import type { Submission } from "../src/session/cast";
import type { Session } from "../src/session/model";
import { STATE_ORDER, type State } from "../src/state";
import { until } from "./page-helpers";

const BIN = join(import.meta.dir, "..", "bin", "forge");
const SLOW_MS = 60_000;

// Fixture sheets: magenta background, one distinct figure per drawn cell of 100 px, so neighbouring
// figures sit at least 40 px apart. The grid shape and the cells drawn ("Cell N" lines) are read
// from the prompt.
const CELL = 100;

function hash(text: string): number {
	let h = 7;
	for (const ch of text) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 9973;
	return h;
}

function sheetFor(prompt: string): Uint8Array {
	const shape = /(\d+) columns x (\d+) rows/.exec(prompt);
	const cols = shape ? Number(shape[1]) : 1;
	const rows = shape ? Number(shape[2]) : 1;
	const drawnCells = shape ? [...prompt.matchAll(/^Cell (\d+)/gm)].map((m) => Number(m[1]) - 1) : [0];
	const w = cols * CELL;
	const h = rows * CELL;
	const img: Rgba = { w, h, buf: new Uint8Array(w * h * 4) };
	for (let i = 0; i < w * h; i++) img.buf.set([255, 0, 255, 255], i * 4);
	const seed = hash(prompt);
	// A replacement prompt repeats the character's text, so only its take can mark a split.
	const marks = prompt.includes("Redraw only") ? (/^Take: .*$/m.exec(prompt)?.[0] ?? "") : prompt;
	for (const i of drawnCells) {
		const fw = 30 + (i % 4) * 6;
		const fh = 34 + (i % 3) * 8;
		const cx = (i % cols) * CELL + CELL / 2;
		const cy = Math.floor(i / cols) * CELL + CELL / 2;
		// Green stays above 170, so no figure reads as magenta key or its fringe.
		const px = [20 + ((seed + i * 37) % 220), 170 + ((seed * 3 + i * 17) % 80), 20 + ((seed + i * 53) % 220), 255];
		// "[split N]" in the prompt draws the figure in cell N as two equal halves 10 px apart: an ambiguous cell.
		const split = marks.includes(`[split ${i + 1}]`);
		for (let y = cy - fh / 2; y < cy + fh / 2; y++)
			for (let x = cx - fw / 2; x < cx + fw / 2; x++) {
				if (split && Math.abs(x - cx) < 5) continue;
				img.buf.set(px, (y * w + x) * 4);
			}
	}
	return encodePng(img);
}

type Body = { prompt: string; input_references?: unknown[] };

const sheet = (prompt: string, cost: number | null = 0.04): Response =>
	Response.json({
		data: [{ b64_json: Buffer.from(sheetFor(prompt)).toString("base64") }],
		...(cost === null ? {} : { usage: { cost } }),
	});

// The fake account's credit, as OpenRouter's GET /credits and /key report it. keyRemaining null:
// the key has no limit of its own.
type Account = { total: number; usage: number; keyRemaining: number | null };

// credit: what GET /credits and /key report; mutable, so a test can top the account up.
type Fake = { url: string; bodies: Body[]; credit: Account; stop(): void };

function fakeProvider(override: (body: Body) => Response | Promise<Response> | null = () => null): Fake {
	const bodies: Body[] = [];
	const credit: Account = { total: 100, usage: 0, keyRemaining: null };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (req) => {
			const path = new URL(req.url).pathname;
			if (req.method === "GET" && path === "/api/v1/credits") {
				return Response.json({ data: { total_credits: credit.total, total_usage: credit.usage } });
			}
			if (req.method === "GET" && path === "/api/v1/key") {
				return Response.json({
					data: { limit: credit.keyRemaining === null ? null : 100, limit_remaining: credit.keyRemaining },
				});
			}
			const body = (await req.json()) as Body;
			bodies.push(body);
			return (await override(body)) ?? sheet(body.prompt);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/api/v1/images`,
		bodies,
		credit,
		stop: () => void server.stop(true),
	};
}

let root: string;
let data: string;
let fake: Fake | null;
const children = new Set<ReturnType<typeof Bun.spawn>>();

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "forge-cli-"));
	data = join(root, "data");
	mkdirSync(join(root, "home"));
	fake = null;
});

afterEach(async () => {
	for (const child of children) {
		child.kill(9);
		await child.exited;
	}
	children.clear();
	fake?.stop();
	rmSync(root, { recursive: true, force: true });
});

function provider(override?: (body: Body) => Response | Promise<Response> | null): Fake {
	fake = fakeProvider(override);
	return fake;
}

// Built key by key; never the inherited environment.
function env(over: { apiKey?: string | null } = {}): Record<string, string> {
	const e: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: join(root, "home"),
		FORGE_DATA_DIR: data,
	};
	if (over.apiKey !== null) e.OPENROUTER_API_KEY = over.apiKey ?? "fake-key-for-tests";
	// Without a fake, a closed local port: no test request reaches the real provider.
	e.FORGE_PROVIDER_URL = fake === null ? "http://127.0.0.1:9/api/v1/images" : fake.url;
	return e;
}

function spawn(args: string[], e = env()) {
	const child = Bun.spawn([process.execPath, BIN, ...args], {
		cwd: join(root, "home"),
		env: e,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	children.add(child);
	return child;
}

type Run = { code: number; out: Record<string, unknown>; stderr: string };

async function run(args: string[], e = env()): Promise<Run> {
	const child = spawn(args, e);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	children.delete(child);
	const lines = stdout.split("\n").filter((l) => l !== "");
	if (lines.length !== 1) throw new Error(`forge ${args[0]} printed ${lines.length} lines:\n${stdout}\n${stderr}`);
	return { code, out: JSON.parse(lines[0] as string) as Record<string, unknown>, stderr };
}

// Exit 0 and the one JSON object it printed.
async function ok(args: string[], e = env()): Promise<Record<string, unknown>> {
	const r = await run(args, e);
	if (r.code !== 0) throw new Error(`forge ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.out)}\n${r.stderr}`);
	return r.out;
}

const file = (name: string, value: unknown): string => {
	const path = join(root, name);
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
	return path;
};

const sessionPath = (id: string): string => join(data, "sessions", id, "session.json");
const loadSession = (id: string): Session => JSON.parse(readFileSync(sessionPath(id), "utf8")) as Session;
const readJsonl = (id: string, name: string): Record<string, unknown>[] => {
	const path = join(data, "sessions", id, name);
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l !== "")
		.map((l) => JSON.parse(l) as Record<string, unknown>);
};

function submission(pageId: string, over: Partial<Submission> = {}): Submission {
	return {
		pageId,
		picks: [],
		confirmed: [],
		vetoes: [],
		removes: [],
		reroll: false,
		rerollCells: [],
		takesFor: null,
		chooseTake: null,
		switchStyle: false,
		stop: false,
		count: null,
		constraintEdits: {},
		limitUsd: null,
		reboard: [],
		...over,
	};
}

// The file the page server writes for the current page.
function submitFile(id: string, over: Partial<Submission> = {}): string {
	const page = loadSession(id).page;
	if (page === null) throw new Error("no page to submit");
	const dir = join(data, "sessions", id, "submissions");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${page.id}.json`), JSON.stringify(submission(page.id, over)));
	return page.id;
}

const cellsFile = (name: string, cells: [string, string, string, string][]): string =>
	file(
		name,
		cells.map(([id, text, style, styleText]) => ({ idea: { id, text }, style: { id: style, text: styleText } })),
	);

const SIX: [string, string, string, string][] = [
	["barrel", "barrel cactus in a terracotta pot", "pixel", "chunky pixel art"],
	["saguaro", "a saguaro with a hat", "ink", "ink wash"],
	["agave", "an agave", "pixel", "chunky pixel art"],
	["aloe", "an aloe", "ink", "ink wash"],
	["moon", "a moon cactus", "pixel", "chunky pixel art"],
	["lithops", "living stones", "ink", "ink wash"],
];

const FILL = [
	{ id: "echeveria", text: "an echeveria rosette" },
	{ id: "jade", text: "a jade plant" },
	{ id: "haworthia", text: "a zebra haworthia" },
	{ id: "prickly", text: "a prickly pear" },
];

async function newSession(): Promise<string> {
	const out = await ok(["new", "--idea", "a cactus garden"]);
	return out.session as string;
}

type Served = { base: string; child: ReturnType<typeof Bun.spawn> };

async function serve(id: string): Promise<Served> {
	const child = spawn(["serve", id, "--port", "0", "--idle-ms", "60000"]);
	const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
	let text = "";
	while (!text.includes("\n")) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`serve exited before it printed: ${text}`);
		text += new TextDecoder().decode(value);
	}
	reader.releaseLock();
	const out = JSON.parse(text.trim()) as { url: string };
	return { base: out.url.replace(/\/$/, ""), child };
}

async function post(served: Served, id: string, over: Partial<Submission> = {}): Promise<void> {
	const page = loadSession(id).page;
	if (page === null) throw new Error("no page to submit");
	const res = await fetch(`${served.base}/submit`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(submission(page.id, over)),
	});
	expect(res.status).toBe(200);
}

// One complete session through the CLI: new, chat, limit, grid, cast, states, pack, report.
async function completeSession(midRoundQuestion: boolean): Promise<{ id: string; report: Record<string, unknown> }> {
	provider();
	const id = await newSession();
	const q1 = (await ok(["log", id, "--kind", "agent-question", "--requires-response", "yes"])).id as string;
	await ok(["log", id, "--kind", "owner-message", "--answers", q1]);
	const q2 = (await ok(["log", id, "--kind", "agent-question", "--requires-response", "yes"])).id as string;
	expect(q2).not.toBe(q1);
	await ok(["log", id, "--kind", "owner-message", "--answers", q2]);
	await ok(["constraints", id, "--set", "theme=desert plants"]);
	const limit = await ok(["limit", id, "--usd", "5"]);
	expect(limit.approval).toContain("stops starting new work at $5.00");

	const served = await serve(id);
	try {
		const grid = await ok(["grid", id, "--cells", cellsFile("cells.json", SIX), "--cols", "3", "--rows", "2"]);
		expect(grid.stopped).toBeNull();
		expect((grid.page as { kind: string }).kind).toBe("grid");
		if (midRoundQuestion) await ok(["log", id, "--kind", "agent-question", "--requires-response", "yes"]);
		await post(served, id, { picks: [1, 2], stop: true });
		const waited = await ok(["wait", id, "--timeout-ms", "10000"]);
		expect((waited.submission as Submission).stop).toBe(true);
		await ok(["log", id, "--kind", "owner-message"]);
		expect((await ok(["apply", id])).next).toBe("cast");

		const cast = await ok(["cast", id, "--fill", file("fill.json", FILL)]);
		expect(cast.stopped).toBeNull();
		expect((cast.page as { cells: unknown[] }).cells).toHaveLength(12);
		await post(served, id);
		await ok(["wait", id]);
		expect((await ok(["apply", id])).next).toBe("states");

		const states = await ok(["states", id]);
		expect((states.page as { kind: string; cells: { status: string }[] }).cells.map((c) => c.status)).toEqual(
			Array(36).fill("ok"),
		);
		await post(served, id);
		await ok(["wait", id]);
		expect((await ok(["apply", id])).next).toBe("profiles");

		// The close-ups: one board per member, judged on their own page.
		const profiles = await ok(["profiles", id]);
		expect((profiles.page as { kind: string; cells: { status: string }[] }).kind).toBe("profiles");
		expect((profiles.page as { kind: string; cells: { status: string }[] }).cells.map((c) => c.status)).toEqual(
			Array(36).fill("ok"),
		);
		const closeups = await (await fetch(`${served.base}/`)).text();
		expect(closeups).toContain('data-kind="profiles"');
		expect(closeups).toContain("Redraw all six");
		await post(served, id);
		await ok(["wait", id]);
		expect((await ok(["apply", id])).next).toBe("pack");

		const out = join(root, `pack-${id}`);
		// The crop portrait is gone: its flag is a usage error and its command is unknown.
		const refused = await run(["pack", id, "--out", out, "--label", "Cactus Garden", "--portrait", "idle"]);
		expect(refused.code).toBe(1);
		expect(String(refused.out.error)).toContain("usage: forge pack");
		const unknown = await run(["portrait", "--from", "a.png", "--out", "b.png"]);
		expect(unknown.code).toBe(1);
		expect(String(unknown.out.error)).toContain("usage: forge <");
		expect(existsSync(out)).toBe(false);
		const pack = await ok(["pack", id, "--out", out, "--label", "Cactus Garden"]);
		expect(pack.theme).toBe("cactus-garden");
		const validated = await validateThemePack(out);
		expect(validated.members.size).toBe(6);
		for (const member of pack.members as string[]) {
			expect(existsSync(join(out, "sprites", member, "portrait.png"))).toBe(false);
			expect(readdirSync(join(out, "sprites", member, "profile"))).toHaveLength(6);
		}
		expect(defaultMember(validated)).toBe([...validated.members.keys()][0]);
		// The status-line height in terminal rows: the shipped cats theme's 4, not the parser's fallback.
		expect(validated.rows).toBe(4);
		const page = await (await fetch(`${served.base}/`)).text();
		expect(page).toContain(`The theme pack is written to ${out}. You can close this tab.`);
		expect(page).not.toContain('data-action="submit"');

		expect(await ok(["stop", id])).toMatchObject({ stopped: true });
		expect(await served.child.exited).toBe(0);
	} finally {
		served.child.kill(9);
	}
	// 1 grid image, 2 cast images (6 members in two styles), 6 state sheets, 6 profile boards.
	expect(fake?.bodies).toHaveLength(15);
	return { id, report: await ok(["report", id]) };
}

type Row = { measure: string; budget: string; value: string; pass: boolean };

test(
	"a complete fake-provider session passes every row, and a required question mid-round fails three",
	async () => {
		const clean = await completeSession(false);
		const rows = clean.report.rows as Row[];
		expect(rows).toHaveLength(6);
		for (const r of rows) expect([r.measure, r.pass]).toEqual([r.measure, true]);
		expect(clean.report.pass).toBe(true);
		expect(rows[1]?.value).toContain("1 voluntary");

		fake?.stop();
		const asked = await completeSession(true);
		const failed = (asked.report.rows as Row[]).filter((r) => !r.pass).map((r) => r.measure);
		expect(failed).toEqual([
			"Typed input required after the opening idea",
			"Questions that stop the session (outside picking pages and the opening chat)",
			"Returning to the terminal mid-round",
		]);
		expect(asked.report.pass).toBe(false);
	},
	SLOW_MS,
);

test("limit --preview prints the approval and the provider credit, and records nothing", async () => {
	provider();
	const id = await newSession();
	const before = readFileSync(sessionPath(id), "utf8");
	const events = readJsonl(id, "events.jsonl");
	const preview = await ok(["limit", id, "--usd", "5", "--preview"]);
	expect(Object.keys(preview).sort()).toEqual(["approval", "credit", "exposureUsd"]);
	expect(preview.approval).toContain("stops starting new work at $5.00");
	expect(preview.approval).not.toContain("OpenRouter credit");
	expect(preview.credit).toEqual({ availableUsd: 100, accountUsd: 100, keyUsd: null });
	expect(existsSync(join(data, "sessions", id, "approvals.jsonl"))).toBe(false);
	expect(readJsonl(id, "events.jsonl")).toEqual(events);
	expect(readFileSync(sessionPath(id), "utf8")).toBe(before);
});

test("the approval says plainly when the provider credit cannot cover the limit plus exposure", async () => {
	const f = provider();
	f.credit.total = 75;
	f.credit.usage = 68.62;
	const id = await newSession();
	const preview = await ok(["limit", id, "--usd", "5", "--preview"]);
	expect((preview.credit as { availableUsd: number }).availableUsd).toBe(6.38);
	expect(preview.approval).toContain("Your OpenRouter credit is $6.38, less than the limit plus that ($6.55)");
	expect(preview.approval).toContain("add at least $0.17");

	// The key's own remaining limit counts when it is the smaller.
	f.credit.total = 100;
	f.credit.usage = 0;
	f.credit.keyRemaining = 20;
	const slow = await ok(["limit", id, "--usd", "5"]);
	expect((slow.credit as { availableUsd: number }).availableUsd).toBe(20);
	expect(slow.approval).toContain("rounds will draw fewer images at a time");
});

test("limit fails, recording nothing, when the provider credit cannot be read", async () => {
	const id = await newSession();
	const r = await run(["limit", id, "--usd", "5"]);
	expect(r.code).toBe(1);
	expect(String(r.out.error)).toContain("could not read OpenRouter credit");
	expect(existsSync(join(data, "sessions", id, "approvals.jsonl"))).toBe(false);
});

test(
	"a grid the provider credit cannot start stops with a credit page, and its Submit resumes the grid stage",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		f.credit.usage = 97;
		const cells = cellsFile("a.json", [
			["aloe", "an aloe", "pixel", "chunky pixel art"],
			["moon", "a moon cactus", "pixel", "chunky pixel art"],
		]);
		const stopped = await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(stopped.stopped).toBe("credit");
		expect(stopped.page).toMatchObject({ kind: "credit", credit: { availableUsd: 3, reservationUsd: 5 }, cells: [] });
		expect(f.bodies).toHaveLength(0);

		// The credit page must be answered before drawing again; its Submit says credit was added.
		const refused = await run(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(String(refused.out.error)).toContain("unanswered");
		f.credit.usage = 0;
		submitFile(id, {});
		expect((await ok(["apply", id])).next).toBe("grid");
		const drawn = await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(drawn.stopped).toBeNull();
		expect(f.bodies).toHaveLength(1);
	},
	SLOW_MS,
);

test("the preview's approval text is the text the following limit prints", async () => {
	provider();
	const id = await newSession();
	const preview = await ok(["limit", id, "--usd", "7.5", "--preview"]);
	const limit = await ok(["limit", id, "--usd", "7.5"]);
	expect(preview.approval).toBe(limit.approval);
	expect(preview.exposureUsd).toBe(limit.exposureUsd);
	expect(readJsonl(id, "events.jsonl").filter((e) => e.kind === "approval")).toHaveLength(1);
});

// Stops picking with `pick`, accepts the one-member cast, and leaves the session on its states stage.
async function oneMemberCast(cells: [string, string, string, string][], pick = 1): Promise<string> {
	const id = await newSession();
	await ok(["constraints", id, "--set", "count=1"]);
	await ok(["limit", id, "--usd", "5"]);
	await ok(["grid", id, "--cells", cellsFile("cells.json", cells), "--cols", "2", "--rows", "1"]);
	submitFile(id, { picks: [pick], stop: true });
	expect((await ok(["apply", id])).next).toBe("cast");
	await ok(["cast", id]);
	submitFile(id);
	expect((await ok(["apply", id])).next).toBe("states");
	return id;
}

test(
	"a fresh process running states after grid sends the exact idea and style text and the specialization in its prompt",
	async () => {
		const f = provider();
		const idea = 'a "barrel" cactus <b>&amp;</b>\nwearing a sombrero, très chic: ñandú';
		const style = "ink 'wash' <i>soft</i>\nwith “curly” quotes, Ünïcode";
		const spec = 'error: the pot cracks <crack> & "spills"\nface: none, ça va';
		const id = await oneMemberCast([
			["barrel", idea, "ink", style],
			["other", "a plain agave", "ink", style],
		]);
		expect(f.bodies[0]?.prompt).toContain(`Cell 1: ${idea} -- style: ${style}`);

		await ok(["specialize", id, "--file", file("spec.md", spec)]);
		expect(loadSession(id).specialization).toBe(spec);
		const before = f.bodies.length;
		await ok(["states", id]);
		expect(f.bodies).toHaveLength(before + 1);
		const prompt = f.bodies.at(-1)?.prompt ?? "";
		expect(prompt).toContain(`Character: ${idea}\nStyle: ${style}\n`);
		expect(prompt).toContain(`Specialization:\n${spec}\n`);

		await ok(["specialize", id, "--clear"]);
		expect(loadSession(id).specialization).toBeNull();
	},
	SLOW_MS,
);

test(
	"apply run twice after a Remove leaves the target and votes unchanged",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		await ok(["grid", id, "--cells", cellsFile("cells.json", SIX), "--cols", "3", "--rows", "2"]);
		submitFile(id, { picks: [1, 2, 3], stop: true });
		await ok(["apply", id]);
		await ok(["cast", id, "--fill", file("fill.json", FILL.slice(0, 3))]);
		expect(loadSession(id).target).toBe(6);
		submitFile(id, { removes: ["saguaro"] });

		const first = await ok(["apply", id]);
		expect(first.next).toBe("cast");
		expect((first.submission as Submission).removes).toEqual(["saguaro"]);
		const after = readFileSync(sessionPath(id), "utf8");
		const s = loadSession(id);
		expect(s.target).toBe(5);
		expect(s.picks.map((p) => p.style)).toEqual(["pixel", "ink", "pixel"]);
		const calls = f.bodies.length;
		const events = readJsonl(id, "events.jsonl").length;

		const second = await ok(["apply", id]);
		expect(second).toEqual(first);
		expect(readFileSync(sessionPath(id), "utf8")).toBe(after);
		expect(loadSession(id).target).toBe(5);
		expect(f.bodies).toHaveLength(calls);
		expect(readJsonl(id, "events.jsonl")).toHaveLength(events);
	},
	SLOW_MS,
);

test(
	"a billed failure in one process blocks spending in the next when its charge is unknown",
	async () => {
		const f = provider((b) =>
			b.prompt.includes("broken") ? new Response("<html>bad gateway</html>", { status: 502 }) : null,
		);
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const first = await ok([
			"grid",
			id,
			"--cells",
			cellsFile("a.json", [
				["broken", "a broken pot", "pixel", "chunky pixel art"],
				["agave", "an agave", "pixel", "chunky pixel art"],
			]),
			"--cols",
			"2",
			"--rows",
			"1",
		]);
		expect(first.stopped).toBeNull();
		expect((first.page as { cells: { status: string }[] }).cells.map((c) => c.status)).toEqual(["failed", "failed"]);
		const receipts = readJsonl(id, "receipts.jsonl");
		const failed = receipts.at(-1) as { id: string; billedUsd: number | null; ok: boolean };
		expect([failed.ok, failed.billedUsd]).toEqual([false, null]);
		expect(f.bodies).toHaveLength(1);
		submitFile(id, { reroll: true });
		expect((await ok(["apply", id])).next).toBe("grid");

		const cells = cellsFile("b.json", [
			["aloe", "an aloe", "pixel", "chunky pixel art"],
			["moon", "a moon cactus", "pixel", "chunky pixel art"],
		]);
		const refused = await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(refused.stopped).toBe("limit");
		expect((refused.page as { kind: string }).kind).toBe("limit");
		expect(f.bodies).toHaveLength(1);
		expect(readJsonl(id, "receipts.jsonl")).toHaveLength(receipts.length);

		const renewed = await ok(["limit", id, "--usd", "5"]);
		expect(renewed.cleared).toEqual({ breaches: [], unknown: [failed.id] });
		const drawn = await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(drawn.stopped).toBeNull();
		expect(f.bodies).toHaveLength(2);
		const kinds = readJsonl(id, "events.jsonl").map((e) => e.kind);
		expect(kinds.filter((k) => k === "approval")).toHaveLength(1);
		expect(kinds.filter((k) => k === "limit-change")).toHaveLength(1);
	},
	SLOW_MS,
);

test(
	"an unbilled provider error records a zero bill and leaves the next grid admitted without a renewal",
	async () => {
		const f = provider((b) =>
			b.prompt.includes("broken")
				? Response.json({ error: { code: 400, message: "the prompt was rejected" } }, { status: 400 })
				: null,
		);
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const first = await ok([
			"grid",
			id,
			"--cells",
			cellsFile("a.json", [
				["broken", "a broken pot", "pixel", "chunky pixel art"],
				["agave", "an agave", "pixel", "chunky pixel art"],
			]),
			"--cols",
			"2",
			"--rows",
			"1",
		]);
		expect(first.stopped).toBeNull();
		const failed = readJsonl(id, "receipts.jsonl").at(-1) as { billedUsd: number | null; ok: boolean };
		expect([failed.ok, failed.billedUsd]).toEqual([false, 0]);
		submitFile(id, { reroll: true });
		expect((await ok(["apply", id])).next).toBe("grid");

		const cells = cellsFile("b.json", [
			["aloe", "an aloe", "pixel", "chunky pixel art"],
			["moon", "a moon cactus", "pixel", "chunky pixel art"],
		]);
		const drawn = await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(drawn.stopped).toBeNull();
		expect(f.bodies).toHaveLength(2);
		expect(readJsonl(id, "events.jsonl").filter((e) => e.kind === "limit-change")).toHaveLength(0);
	},
	SLOW_MS,
);

test(
	"an allowance breach followed by a killed process leaves the next grid refused until forge limit renews",
	async () => {
		const f = provider((b) => {
			if (b.prompt.includes("slow")) return new Promise<Response>(() => {});
			if (b.prompt.includes("pricey")) return sheet(b.prompt, 0.5);
			return null;
		});
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const cells = cellsFile("a.json", [
			["pricey", "a pricey pot", "pixel", "chunky pixel art"],
			["agave", "an agave", "pixel", "chunky pixel art"],
			["slow", "a slow tortoise", "pixel", "chunky pixel art"],
			["aloe", "an aloe", "pixel", "chunky pixel art"],
		]);
		const child = spawn(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		const deadline = Date.now() + 20_000;
		const billed = () => readJsonl(id, "receipts.jsonl").some((r) => r.billedUsd === 0.5);
		while (!billed()) {
			if (Date.now() > deadline) throw new Error("the over-allowance bill never reached the receipts");
			await Bun.sleep(20);
		}
		child.kill(9);
		await child.exited;
		expect(f.bodies).toHaveLength(2);
		expect(loadSession(id).page).toBeNull();
		// Registered before any request, so the killed process left them on disk.
		expect(Object.keys(loadSession(id).ideas).sort()).toEqual(["agave", "aloe", "pricey", "slow"]);

		const next = cellsFile("b.json", [
			["moon", "a moon cactus", "ink", "ink wash"],
			["jade", "a jade plant", "ink", "ink wash"],
		]);
		const refused = await ok(["grid", id, "--cells", next, "--cols", "2", "--rows", "1"]);
		expect(refused.stopped).toBe("limit");
		expect(f.bodies).toHaveLength(2);

		const receipts = readJsonl(id, "receipts.jsonl");
		const breach = receipts.find((r) => r.billedUsd === 0.5)?.id;
		const pending = receipts.filter((r) => r.finishedAt === null).map((r) => r.id);
		const finished = new Set(receipts.filter((r) => r.finishedAt !== null).map((r) => r.id));
		const renewed = await ok(["limit", id, "--usd", "5"]);
		expect(renewed.cleared).toEqual({ breaches: [breach], unknown: pending.filter((r) => !finished.has(r)) });
		expect((renewed.cleared as { unknown: string[] }).unknown).toHaveLength(1);

		const drawn = await ok(["grid", id, "--cells", next, "--cols", "2", "--rows", "1"]);
		expect(drawn.stopped).toBeNull();
		expect(f.bodies).toHaveLength(3);

		// The killed batch logged no over-allowance event; the real renewal event carries the evidence.
		const events = readJsonl(id, "events.jsonl");
		expect(events.some((e) => e.kind === "over-allowance")).toBe(false);
		const change = events.find((e) => e.kind === "limit-change");
		expect((change?.data as { cleared: { breaches: string[] } }).cleared.breaches).toEqual([breach as string]);
		const stopRow = ((await ok(["report", id])).rows as { measure: string; value: string }[]).find((r) =>
			r.measure.startsWith("Questions that stop the session"),
		);
		expect(stopRow?.value).toContain("0 limit changes without an over-allowance bill");
	},
	SLOW_MS,
);

test(
	"takes, then a chosen take, show the states page again without drawing",
	async () => {
		const f = provider();
		const id = await oneMemberCast([
			["barrel", "barrel cactus in a terracotta pot", "pixel", "chunky pixel art"],
			["agave", "an agave", "pixel", "chunky pixel art"],
		]);
		await ok(["states", id]);
		submitFile(id, { takesFor: { member: "barrel", state: "error" } });
		const applied = await ok(["apply", id]);
		expect(applied.next).toBe("takes");
		const takes = await ok([
			"takes",
			id,
			"--member",
			"barrel",
			"--state",
			"error",
			"--file",
			file("takes.json", ["the pot tips over", "a spine snaps"]),
		]);
		expect((takes.page as { kind: string }).kind).toBe("takes");
		submitFile(id, { chooseTake: 2 });
		expect((await ok(["apply", id])).next).toBe("states");
		const chosen = loadSession(id).members[0]?.states.error;
		const calls = f.bodies.length;
		const shown = await ok(["states", id]);
		expect(f.bodies).toHaveLength(calls);
		const cells = (shown.page as { kind: string; cells: { state: string; status: string }[] }).cells;
		expect(cells.map((c) => c.status)).toEqual(Array(6).fill("ok"));
		expect(loadSession(id).page?.cells.find((c) => c.state === "error")?.cut).toBe(chosen as string);
	},
	SLOW_MS,
);

test(
	"a takes page submitted without a choice keeps the current drawing and shows the states page again without drawing",
	async () => {
		const f = provider();
		const id = await oneMemberCast([
			["barrel", "barrel cactus in a terracotta pot", "pixel", "chunky pixel art"],
			["agave", "an agave", "pixel", "chunky pixel art"],
		]);
		await ok(["states", id]);
		const before = loadSession(id).members[0];
		submitFile(id, { takesFor: { member: "barrel", state: "error" } });
		expect((await ok(["apply", id])).next).toBe("takes");
		await ok([
			"takes",
			id,
			"--member",
			"barrel",
			"--state",
			"error",
			"--file",
			file("takes.json", ["the pot tips over", "a spine snaps"]),
		]);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");
		expect(loadSession(id).members[0]).toEqual(before as Session["members"][number]);
		const calls = f.bodies.length;
		const shown = await ok(["states", id]);
		expect(f.bodies).toHaveLength(calls);
		expect((shown.page as { kind: string }).kind).toBe("states");
		expect(loadSession(id).page?.cells.find((c) => c.state === "error")?.cut).toBe(before?.states.error as string);
	},
	SLOW_MS,
);

test(
	"a drawing command with no key exits 1 before any receipt, and usage errors print one error object",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const cells = cellsFile("a.json", SIX.slice(0, 2));
		const r = await run(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"], env({ apiKey: null }));
		expect(r.code).toBe(1);
		expect(String(r.out.error)).toContain("OPENROUTER_API_KEY");
		expect(readJsonl(id, "receipts.jsonl")).toEqual([]);
		expect(readJsonl(id, "events.jsonl").map((e) => e.kind)).toEqual(["idea", "phase", "approval"]);
		expect(f.bodies).toHaveLength(0);

		for (const args of [
			["frobnicate"],
			["grid", id, "--cols", "2"],
			["log", id, "--kind", "owner-message", "--answers", "nope"],
		]) {
			const bad = await run(args);
			expect(bad.code).toBe(1);
			expect(typeof bad.out.error).toBe("string");
		}
		expect((await run(["apply", id])).out.error).toContain("no page");
	},
	SLOW_MS,
);

test(
	"a limit page submission renews once, even when apply is rerun after its save was lost",
	async () => {
		const f = provider((b) =>
			b.prompt.includes("broken") ? new Response("<html>bad gateway</html>", { status: 502 }) : null,
		);
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const broken = cellsFile("a.json", [
			["broken", "a broken pot", "pixel", "chunky pixel art"],
			["agave", "an agave", "pixel", "chunky pixel art"],
		]);
		await ok(["grid", id, "--cells", broken, "--cols", "2", "--rows", "1"]);
		submitFile(id, { reroll: true });
		await ok(["apply", id]);
		const refused = await ok(["grid", id, "--cells", broken, "--cols", "2", "--rows", "1"]);
		expect(refused.stopped).toBe("limit");
		const limitPage = submitFile(id, { limitUsd: 7 });
		const before = readFileSync(sessionPath(id), "utf8");

		const applied = await ok(["apply", id]);
		expect(applied.next).toBe("grid");
		const renewals = readJsonl(id, "approvals.jsonl");
		expect(renewals).toHaveLength(2);
		expect(renewals[1]).toMatchObject({ limitUsd: 7, page: limitPage });
		expect(loadSession(id).limitUsd).toBe(7);

		// The save is lost: the rerun applies the page again but finds its renewal already written.
		writeFileSync(sessionPath(id), before);
		expect((await ok(["apply", id])).next).toBe("grid");
		expect(readJsonl(id, "approvals.jsonl")).toHaveLength(2);
		expect(f.bodies).toHaveLength(1);
		const drawn = await ok(["grid", id, "--cells", cellsFile("b.json", SIX.slice(0, 2)), "--cols", "2", "--rows", "1"]);
		expect(drawn.stopped).toBeNull();
	},
	SLOW_MS,
);

test(
	"grid refuses while the previous grid page is unanswered and makes no request",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const cells = cellsFile("a.json", SIX.slice(0, 2));
		await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		const page = loadSession(id).page;
		const receipts = readJsonl(id, "receipts.jsonl").length;
		const refused = await run(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(refused.code).toBe(1);
		expect(String(refused.out.error)).toContain(page?.id as string);
		expect(String(refused.out.error)).toContain("grid");
		expect(f.bodies).toHaveLength(1);
		expect(readJsonl(id, "receipts.jsonl")).toHaveLength(receipts);
		expect(loadSession(id).page?.id).toBe(page?.id as string);
	},
	SLOW_MS,
);

test(
	"after apply, the next grid is allowed",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const cells = cellsFile("a.json", SIX.slice(0, 2));
		await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		submitFile(id, { reroll: true });
		expect((await ok(["apply", id])).next).toBe("grid");
		const drawn = await ok(["grid", id, "--cells", cells, "--cols", "2", "--rows", "1"]);
		expect(drawn.stopped).toBeNull();
		expect(f.bodies).toHaveLength(2);
	},
	SLOW_MS,
);

type PageOut = {
	id: string;
	kind: string;
	cells: { index: number; member: string; style: string; state: string; status: string }[];
};

const statusOf = (page: unknown, member: string, state: string): string | undefined =>
	(page as PageOut).cells.find((c) => c.member === member && c.state === state)?.status;

// Two accepted members with their sheets drawn, on an unanswered states page.
async function twoMemberStates(): Promise<string> {
	const id = await newSession();
	await ok(["constraints", id, "--set", "count=2"]);
	await ok(["limit", id, "--usd", "5"]);
	await ok(["grid", id, "--cells", cellsFile("cells.json", SIX.slice(0, 2)), "--cols", "2", "--rows", "1"]);
	submitFile(id, { picks: [1, 2], stop: true });
	await ok(["apply", id]);
	await ok(["cast", id]);
	submitFile(id);
	expect((await ok(["apply", id])).next).toBe("states");
	await ok(["states", id]);
	return id;
}

test(
	"rerolls on two members are drawn in one states call and one page",
	async () => {
		const f = provider();
		const id = await twoMemberStates();
		const before = loadSession(id);
		submitFile(id, {
			rerollCells: [
				{ member: "barrel", state: "done" },
				{ member: "saguaro", state: "error" },
			],
		});
		expect((await ok(["apply", id])).next).toBe("states");
		const calls = f.bodies.length;
		const drawn = await ok(["states", id, "--cells", "barrel:done,saguaro:error"]);
		expect(drawn.stopped).toBeNull();
		expect(f.bodies).toHaveLength(calls + 2);
		const after = loadSession(id);
		expect(after.rounds).toHaveLength(before.rounds.length + 1);
		expect((drawn.page as PageOut).cells.map((c) => c.status)).toEqual(Array(12).fill("ok"));
		for (const m of after.members) {
			const old = before.members.find((x) => x.idea === m.idea);
			for (const st of ["idle", "working", "needs-input", "needs-approval", "error", "done"] as const) {
				const rerolled = (m.idea === "barrel" && st === "done") || (m.idea === "saguaro" && st === "error");
				if (rerolled) expect(m.states[st]).not.toBe(old?.states[st] as string);
				else expect(m.states[st]).toBe(old?.states[st] as string);
			}
		}
	},
	SLOW_MS,
);

test(
	"an ambiguous state stays marked and owed through a reroll stopped at the limit, until it is redrawn",
	async () => {
		const f = provider();
		const id = await oneMemberCast([
			["rune", "a rune stone [split 4]", "pixel", "chunky pixel art"],
			["agave", "an agave", "pixel", "chunky pixel art"],
		]);
		const first = await ok(["states", id]);
		expect(statusOf(first.page, "rune", "needs-approval")).toBe("ambiguous");

		// Reroll another cell; the batch is refused at a lowered limit, so nothing is drawn.
		await ok(["limit", id, "--usd", "0.2"]);
		submitFile(id, { rerollCells: [{ member: "rune", state: "done" }], confirmed: [] });
		const applied = await ok(["apply", id]);
		expect((applied.submission as Submission).rerollCells).toEqual([
			{ member: "rune", state: "done" },
			{ member: "rune", state: "needs-approval" },
		]);
		const stopped = await ok(["states", id, "--cells", "rune:done,rune:needs-approval"]);
		expect(stopped.stopped).toBe("limit");
		expect(loadSession(id).members[0]?.marks["needs-approval"]).toBe("ambiguous");
		submitFile(id, { limitUsd: 5 });
		expect((await ok(["apply", id])).next).toBe("states");

		// Replaying only part of the request leaves the rest pending, still marked and owed;
		// Keep as one does not settle a cell awaiting its redraw.
		const again = await ok(["states", id, "--cells", "rune:done"]);
		expect(statusOf(again.page, "rune", "needs-approval")).toBe("ambiguous");
		expect(loadSession(id).pending).toEqual({
			kind: "states",
			cells: [{ member: "rune", state: "needs-approval" }],
			sheets: [],
		});
		submitFile(id, { confirmed: [4], rerollCells: [{ member: "rune", state: "idle" }] });
		const owed = await ok(["apply", id]);
		expect(owed.next).toBe("states");
		expect((owed.submission as Submission).rerollCells).toEqual([
			{ member: "rune", state: "idle" },
			{ member: "rune", state: "needs-approval" },
		]);
		expect(loadSession(id).members[0]?.marks["needs-approval"]).toBe("ambiguous");

		// Draw the owner's reroll and the awaiting cell together, as the forgemaster must do.
		const before = loadSession(id);
		const calls = f.bodies.length;
		await ok(["states", id, "--cells", "rune:idle,rune:needs-approval"]);
		expect(f.bodies).toHaveLength(calls + 2);
		expect(loadSession(id).rounds).toHaveLength(before.rounds.length + 1);
		expect(loadSession(id).members[0]?.states.idle).not.toBe(before.members[0]?.states.idle);
		expect(loadSession(id).pending).toBeNull();
		expect(loadSession(id).members[0]?.marks["needs-approval"]).toBe("ok");
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
	},
	SLOW_MS,
);

test(
	"a chosen take kept as one is not asked about again",
	async () => {
		provider();
		const id = await oneMemberCast([
			["barrel", "barrel cactus in a terracotta pot", "pixel", "chunky pixel art"],
			["agave", "an agave", "pixel", "chunky pixel art"],
		]);
		await ok(["states", id]);
		submitFile(id, { takesFor: { member: "barrel", state: "error" } });
		expect((await ok(["apply", id])).next).toBe("takes");
		const takes = await ok([
			"takes",
			id,
			"--member",
			"barrel",
			"--state",
			"error",
			"--file",
			file("takes.json", ["the pot splits in two [split 5]", "a spine snaps"]),
		]);
		expect((takes.page as PageOut).cells.map((c) => c.status)).toEqual(["ambiguous", "ok"]);
		submitFile(id, { chooseTake: 1, confirmed: [1] });
		expect((await ok(["apply", id])).next).toBe("states");
		const shown = await ok(["states", id]);
		expect(statusOf(shown.page, "barrel", "error")).toBe("ok");
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
	},
	SLOW_MS,
);

test(
	"raising the count on a states page then running cast draws only the new fill-ins",
	async () => {
		const f = provider();
		const id = await oneMemberCast([
			["barrel", "barrel cactus in a terracotta pot", "pixel", "chunky pixel art"],
			["agave", "an agave", "pixel", "chunky pixel art"],
		]);
		await ok(["states", id]);
		submitFile(id, { count: 2 });
		expect((await ok(["apply", id])).next).toBe("cast");
		const calls = f.bodies.length;
		const cast = await ok(["cast", id, "--fill", file("fill.json", [{ id: "jade", text: "a jade plant" }])]);
		expect(f.bodies).toHaveLength(calls + 1);
		const prompt = f.bodies.at(-1)?.prompt ?? "";
		expect(prompt.match(/^Cell \d+/gm)).toHaveLength(1);
		expect(prompt).toContain("a jade plant");
		expect(prompt).not.toContain("barrel cactus");
		expect((cast.page as PageOut).cells.map((c) => [c.index, c.status])).toEqual([
			[1, "ok"],
			[2, "ok"],
		]);
	},
	SLOW_MS,
);

const twoCells: [string, string, string, string][] = [
	["barrel", "barrel cactus in a terracotta pot", "pixel", "chunky pixel art"],
	["agave", "an agave", "pixel", "chunky pixel art"],
];

test(
	"a replacement round refused at the limit is resumed by forge states after the renewal, and pack waits for it",
	async () => {
		const f = provider();
		const id = await oneMemberCast(twoCells);
		await ok(["states", id]);
		const before = loadSession(id).members[0] as Session["members"][number];
		submitFile(id, { rerollCells: [{ member: "barrel", state: "done" }] });
		expect((await ok(["apply", id])).next).toBe("states");

		await ok(["limit", id, "--usd", "0.2"]);
		const calls = f.bodies.length;
		const refused = await ok(["states", id, "--cells", "barrel:done"]);
		expect(refused.stopped).toBe("limit");
		expect(f.bodies).toHaveLength(calls);
		expect(loadSession(id).pending).toEqual({
			kind: "states",
			cells: [{ member: "barrel", state: "done" }],
			sheets: [],
		});
		const early = await run(["pack", id, "--out", join(root, "early"), "--label", "Cactus", "--no-profiles"]);
		expect(early.code).toBe(1);
		expect(String(early.out.error)).toContain("forge states");

		submitFile(id, { limitUsd: 5 });
		expect((await ok(["apply", id])).next).toBe("states");
		const resumed = await ok(["states", id]);
		expect(resumed.stopped).toBeNull();
		expect(f.bodies).toHaveLength(calls + 1);
		expect(f.bodies.at(-1)?.prompt).toContain("Redraw only the done state");
		const after = loadSession(id);
		expect(after.pending).toBeNull();
		const m = after.members[0] as Session["members"][number];
		expect(m.states.done).not.toBe(before.states.done as string);
		expect(m.marks.done).toBe("ok");
		for (const st of ["idle", "working", "needs-input", "needs-approval", "error"] as const) {
			expect(m.states[st]).toBe(before.states[st] as string);
		}
		expect((resumed.page as PageOut).cells.map((c) => c.status)).toEqual(Array(6).fill("ok"));

		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
		const pack = await ok(["pack", id, "--out", join(root, "pack"), "--label", "Cactus", "--no-profiles"]);
		expect(pack.members).toEqual(["barrel"]);
	},
	SLOW_MS,
);

test(
	"a takes round refused at the limit is resumed by forge takes after the renewal, and pack refuses while it is pending",
	async () => {
		const f = provider();
		const id = await oneMemberCast(twoCells);
		await ok(["states", id]);
		submitFile(id, { takesFor: { member: "barrel", state: "error" } });
		expect((await ok(["apply", id])).next).toBe("takes");

		await ok(["limit", id, "--usd", "0.2"]);
		const calls = f.bodies.length;
		const takes = ["the pot tips over", "a spine snaps"];
		const refused = await ok([
			"takes",
			id,
			"--member",
			"barrel",
			"--state",
			"error",
			"--file",
			file("takes.json", takes),
		]);
		expect(refused.stopped).toBe("limit");
		expect(f.bodies).toHaveLength(calls);
		expect(loadSession(id).pending).toEqual({ kind: "takes", member: "barrel", state: "error", takes });
		submitFile(id, { limitUsd: 5 });
		expect((await ok(["apply", id])).next).toBe("takes");

		// A pending takes request cannot be hidden behind a free states page.
		const states = await run(["states", id]);
		expect(states.code).toBe(1);
		expect(String(states.out.error)).toContain(`forge takes ${id}`);
		expect(f.bodies).toHaveLength(calls);
		const early = await run(["pack", id, "--out", join(root, "early"), "--label", "Cactus", "--no-profiles"]);
		expect(early.code).toBe(1);
		expect(String(early.out.error)).toContain("forge takes");
		expect(existsSync(join(root, "early"))).toBe(false);

		const resumed = await ok(["takes", id]);
		expect(resumed.stopped).toBeNull();
		expect(f.bodies).toHaveLength(calls + 2);
		expect(f.bodies.slice(-2).map((b) => b.prompt.includes(`Take: ${takes[0]}`))).toEqual([true, false]);
		expect((resumed.page as PageOut).kind).toBe("takes");
		expect(loadSession(id).pending).toBeNull();

		submitFile(id, { chooseTake: 2 });
		expect((await ok(["apply", id])).next).toBe("states");
		await ok(["states", id]);
		expect(f.bodies).toHaveLength(calls + 2);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
		await ok(["pack", id, "--out", join(root, "pack"), "--label", "Cactus", "--no-profiles"]);
	},
	SLOW_MS,
);

test(
	"forge takes with no flags and nothing pending is refused",
	async () => {
		provider();
		const id = await oneMemberCast(twoCells);
		await ok(["states", id]);
		submitFile(id, { takesFor: { member: "barrel", state: "error" } });
		await ok(["apply", id]);
		const r = await run(["takes", id]);
		expect(r.code).toBe(1);
		expect(String(r.out.error)).toContain("--member");
	},
	SLOW_MS,
);

test(
	"a states page refuses count changes combined with drawing requests and accepts a corrected submission",
	async () => {
		const f = provider();
		const id = await oneMemberCast(twoCells);
		await ok(["states", id]);
		const before = loadSession(id);
		const calls = f.bodies.length;
		const served = await serve(id);
		for (const request of [
			{ rerollCells: [{ member: "barrel", state: "done" }] },
			{ takesFor: { member: "barrel", state: "error" } },
		]) {
			const response = await fetch(`${served.base}/submit`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(submission(before.page?.id as string, { count: 2, ...request } as Partial<Submission>)),
			});
			expect(response.status).toBe(422);
			expect(await response.text()).toMatch(/count.*separately/i);
			expect(existsSync(join(data, "sessions", id, "submissions", `${before.page?.id}.json`))).toBe(false);
			expect(loadSession(id)).toEqual(before);
		}
		await post(served, id, { count: 2 });
		expect((await ok(["apply", id])).next).toBe("cast");
		expect(loadSession(id).target).toBe(2);
		expect(f.bodies).toHaveLength(calls);
	},
	SLOW_MS,
);

test(
	"a pending resheet is drawn as a whole sheet when its member's cells are requested, and pending clears",
	async () => {
		const f = provider();
		const id = await oneMemberCast(twoCells);
		await ok(["states", id]);
		submitFile(id, { rerollCells: [{ member: "barrel", state: "done" }] });
		expect((await ok(["apply", id])).next).toBe("states");

		await ok(["limit", id, "--usd", "0.15"]);
		const calls = f.bodies.length;
		const refused = await ok(["states", id, "--member", "barrel"]);
		expect(refused.stopped).toBe("limit");
		expect(f.bodies).toHaveLength(calls);
		expect(loadSession(id).pending).toEqual({ kind: "states", cells: [], sheets: ["barrel"] });
		submitFile(id, { limitUsd: 5 });
		expect((await ok(["apply", id])).next).toBe("states");

		// Every state of a member awaiting a resheet is owed, so a page asks for all six as cells.
		const all = "barrel:idle,barrel:working,barrel:needs-input,barrel:needs-approval,barrel:error,barrel:done";
		const drawn = await ok(["states", id, "--cells", all]);
		expect(drawn.stopped).toBeNull();
		// One whole sheet (a landscape call with no references), not six replacements.
		expect(f.bodies).toHaveLength(calls + 1);
		expect(f.bodies.at(-1)?.prompt).not.toContain("Redraw only");
		expect(readJsonl(id, "receipts.jsonl").at(-1)?.key).toBe("landscape");
		expect(loadSession(id).pending).toBeNull();
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
	},
	SLOW_MS,
);

type Out = Record<string, unknown>;

test("wait, stop, and concurrent serves recover a PID file naming an unrelated live process", async () => {
	const id = await newSession();
	const unrelated = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"], {
		env: { PATH: process.env.PATH ?? "", HOME: join(root, "home") },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	try {
		writeFileSync(join(data, "sessions", id, "server.pid"), `${unrelated.pid}\n`);
		expect(await ok(["stop", id])).toMatchObject({ stopped: false });
		expect(unrelated.signalCode).toBeNull();
		expect(await ok(["wait", id, "--timeout-ms", "100"])).toEqual({ serverDown: true });
		const results = await Promise.allSettled([serve(id), serve(id)]);
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		const winner = results.find((result) => result.status === "fulfilled");
		if (!winner) throw new Error("no page server started");
		winner.value.child.kill("SIGKILL");
		await winner.value.child.exited;
		expect(await ok(["wait", id, "--timeout-ms", "100"])).toEqual({ serverDown: true });
		const restarted = await serve(id);
		expect(await ok(["stop", id])).toEqual({ stopped: true, pid: restarted.child.pid });
		expect(await restarted.child.exited).toBe(0);
	} finally {
		unrelated.kill("SIGKILL");
		await unrelated.exited;
	}
});

test("wait and stop keep waiting while shutdown still holds the session lock", async () => {
	const id = await newSession();
	const dir = join(data, "sessions", id);
	const pidFile = join(dir, "server.pid");
	const script = `import fcntl, os, signal, sys
from pathlib import Path
folder = Path(sys.argv[1])
pid_file = folder / 'server.pid'
def stop(*_):
    pid_file.unlink()
    sys.stdin.read()
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
with (folder / 'server.lock').open('a') as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX)
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    started = Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19]
    pid_file.write_text(f'{os.getpid()} {boot} {started}\\n')
    signal.pause()`;
	const holder = Bun.spawn(["python3", "-I", "-c", script, dir], {
		env: { PATH: process.env.PATH ?? "", HOME: join(root, "home") },
		stdin: "pipe",
		stdout: "ignore",
		stderr: "pipe",
	});
	let stopping: Promise<Run> | undefined;
	let stopped = false;
	try {
		await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), 1000, "the PID record");
		stopping = run(["stop", id]).then((result) => {
			stopped = true;
			return result;
		});
		await until(() => !existsSync(pidFile), 1000, "shutdown to remove the PID record");
		const waiting = await run(["wait", id, "--timeout-ms", "200"]);
		expect(waiting).toMatchObject({ code: 1, out: { error: expect.stringContaining("within 200 ms") } });
		expect(stopped).toBe(false);
		holder.stdin.end();
		expect(await stopping).toMatchObject({ code: 0, out: { stopped: true, pid: holder.pid } });
		expect(await ok(["wait", id, "--timeout-ms", "100"])).toEqual({ serverDown: true });
	} finally {
		holder.kill("SIGKILL");
		await holder.exited;
		await stopping;
	}
});

test(
	"wait gives up with an error at its timeout while the page server runs and nothing is submitted",
	async () => {
		provider();
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		await ok(["grid", id, "--cells", cellsFile("cells.json", twoCells), "--cols", "2", "--rows", "1"]);
		const served = await serve(id);
		try {
			const started = Date.now();
			const r = await run(["wait", id, "--timeout-ms", "300"]);
			expect(r.code).toBe(1);
			expect(String(r.out.error)).toBe(`no submission for session ${id} within 300 ms`);
			expect(Date.now() - started).toBeLessThan(10_000);
		} finally {
			served.child.kill(9);
		}
	},
	SLOW_MS,
);

test(
	"pack is refused, writing nothing, while the states page is drawn but not accepted",
	async () => {
		provider();
		const id = await oneMemberCast(twoCells);
		await ok(["states", id]);
		expect(loadSession(id).members[0]?.states.done).toBeDefined();
		const out = join(root, "early");
		const early = await run(["pack", id, "--out", out, "--label", "Cactus", "--no-profiles"]);
		expect(early.code).toBe(1);
		expect(String(early.out.error)).toContain("the states are not accepted yet");
		expect(existsSync(out)).toBe(false);
		expect(readJsonl(id, "events.jsonl").some((e) => e.kind === "phase" && (e.data as Out).phase === "pack")).toBe(
			false,
		);
	},
	SLOW_MS,
);

test(
	"cast with no grid round takes its styles from --styles, --style and --alternative, and starts the rounds phase",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["constraints", id, "--set", "count=2"]);
		await ok(["limit", id, "--usd", "5"]);
		const styles = file("styles.json", [
			{ id: "ink", text: "ink wash" },
			{ id: "pixel", text: "chunky pixel art" },
		]);
		const fill = file("fill.json", FILL.slice(0, 2));

		// Refused before anything is drawn: an alternative alone, and no working style at all.
		const alone = await run(["cast", id, "--styles", styles, "--alternative", "pixel", "--fill", fill]);
		expect(alone.code).toBe(1);
		expect(String(alone.out.error)).toContain("--alternative needs --style");
		const unstyled = await run(["cast", id, "--styles", styles, "--fill", fill]);
		expect(unstyled.code).toBe(1);
		expect(String(unstyled.out.error)).toContain("no style votes");
		expect(f.bodies).toHaveLength(0);

		const cast = await ok(["cast", id, "--styles", styles, "--style", "ink", "--alternative", "pixel", "--fill", fill]);
		expect(cast.stopped).toBeNull();
		const s = loadSession(id);
		expect([s.workingStyle, s.alternativeStyle]).toEqual(["ink", "pixel"]);
		expect(s.styles.ink).toEqual({ id: "ink", text: "ink wash" });
		expect(s.members.map((m) => [m.idea, m.style])).toEqual([
			["echeveria", "ink"],
			["jade", "ink"],
		]);
		// Every member in the working style, then the same cast in the alternative.
		expect((cast.page as { cells: { style: string }[] }).cells.map((c) => c.style)).toEqual([
			"ink",
			"ink",
			"pixel",
			"pixel",
		]);
		expect(f.bodies).toHaveLength(1);
		expect(f.bodies[0]?.prompt).toContain("style: ink wash");
		expect(f.bodies[0]?.prompt).toContain("style: chunky pixel art");
		const phases = readJsonl(id, "events.jsonl")
			.filter((e) => e.kind === "phase")
			.map((e) => (e.data as Out).phase);
		expect(phases).toEqual(["chat", "rounds"]);
	},
	SLOW_MS,
);

test(
	"cast refuses --style once the picks' style votes decide the working style",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["constraints", id, "--set", "count=1"]);
		await ok(["limit", id, "--usd", "5"]);
		await ok(["grid", id, "--cells", cellsFile("cells.json", twoCells), "--cols", "2", "--rows", "1"]);
		submitFile(id, { picks: [1], stop: true });
		expect((await ok(["apply", id])).next).toBe("cast");
		const calls = f.bodies.length;
		const r = await run(["cast", id, "--style", "pixel"]);
		expect(r.code).toBe(1);
		expect(String(r.out.error)).toContain("the style votes decide the working style");
		expect(f.bodies).toHaveLength(calls);
	},
	SLOW_MS,
);

// A two-member pack on disk, members a and b, for `forge adopt`.
async function fixturePack(): Promise<string> {
	const png = (r: number, g: number): Uint8Array => {
		const buf = new Uint8Array(40 * 40 * 4);
		for (let i = 0; i < 40 * 40; i++) buf.set([r, g, 60, 255], i * 4);
		return encodePng({ w: 40, h: 40, buf });
	};
	const record = <T>(f: (s: State, i: number) => T) =>
		Object.fromEntries(STATE_ORDER.map((s, i) => [s, f(s, i)])) as Record<State, T>;
	const out = join(root, "source-pack");
	await writePack(out, {
		id: "fixture-theme",
		label: "Fixture",
		rows: 4,
		members: ["a", "b"].map((id, m) => ({
			id,
			label: `Member ${id}`,
			persona: `persona of ${id}`,
			roles: m === 0 ? ["default"] : [],
			anchor: "floor" as const,
			poses: record((s) => `pose ${s} of ${id}`),
			states: record((_, i) => png(40 * m + 30, 180 + 10 * i)),
			profile: null,
		})),
	});
	return out;
}

test(
	"adopt makes a session at the profiles stage that takes a face policy and a specialization",
	async () => {
		const pack = await fixturePack();
		const adopted = await ok(["adopt", "--pack", pack]);
		expect(adopted.theme).toBe("fixture-theme");
		expect(adopted.members).toEqual(["a", "b"]);
		const id = adopted.session as string;
		const s = loadSession(id);
		expect(s.statesAccepted).toBe(true);
		expect(s.adopted?.members).toEqual(["a", "b"]);
		expect(readJsonl(id, "events.jsonl").map((e) => e.kind)).toEqual(["idea", "adopt"]);

		await ok(["constraints", id, "--set", "facePolicy=none"]);
		await ok(["specialize", id, "--file", file("special.md", "no face; state through the leaves")]);
		const after = loadSession(id);
		expect(after.constraints.facePolicy).toBe("none");
		expect(after.specialization).toBe("no face; state through the leaves");

		const refused = await run(["states", id]);
		expect(refused.code).toBe(1);
		expect(refused.out.error).toContain("profiles stage");
	},
	SLOW_MS,
);

test(
	"adopt --members names the members to adopt, and --style their style text",
	async () => {
		const pack = await fixturePack();
		const adopted = await ok(["adopt", "--pack", pack, "--members", "b", "--style", "soft watercolour"]);
		expect(adopted.members).toEqual(["b"]);
		const s = loadSession(adopted.session as string);
		expect(s.members.map((m) => m.idea)).toEqual(["b"]);
		expect(s.styles.adopted?.text).toBe("soft watercolour");
		const ideas = file("ideas.json", [{ id: "b", text: "a stocky blue-grey cat" }]);
		const described = await ok(["adopt", "--pack", pack, "--members", "b", "--ideas", ideas]);
		expect(loadSession(described.session as string).ideas.b?.text).toBe("a stocky blue-grey cat");
		const bad = await run(["adopt", "--pack", pack, "--members", "zz"]);
		expect(bad.code).toBe(1);
		expect(bad.out.error).toContain("a, b");
	},
	SLOW_MS,
);

const PROFILE_FILES = ["done.png", "error.png", "idle.png", "needs-approval.png", "needs-input.png", "working.png"];

// The six close-ups of each named member in a written pack.
function expectProfiles(pack: string, members: string[]): void {
	for (const m of members) {
		expect(readdirSync(join(pack, "sprites", m, "profile")).sort()).toEqual(PROFILE_FILES);
		const idle = decodePng(new Uint8Array(readFileSync(join(pack, "sprites", m, "profile", "idle.png"))));
		expect(idle.w).toBe(idle.h);
	}
}

test(
	"an adopted pack gets a board per member, a profiles page, and a new pack beside the untouched source",
	async () => {
		const f = provider();
		const source = await fixturePack();
		const sourceYaml = readFileSync(join(source, "theme.yaml"), "utf8");
		const id = (await ok(["adopt", "--pack", source])).session as string;
		await ok(["limit", id, "--usd", "5"]);
		const drawn = await ok(["profiles", id]);
		expect(drawn.stopped).toBeNull();
		expect(f.bodies).toHaveLength(2);
		for (const b of f.bodies) expect(b.input_references).toHaveLength(1);
		const page = drawn.page as PageOut & { kind: string };
		expect(page.kind).toBe("profiles");
		expect(page.cells.map((c) => c.status)).toEqual(Array(12).fill("ok"));

		// Unaccepted close-ups do not pack.
		const out = join(root, "adopted-out");
		const early = await run(["pack", id, "--out", out]);
		expect(early.code).toBe(1);
		expect(String(early.out.error)).toContain("forge profiles");

		submitFile(id);
		const applied = await ok(["apply", id]);
		expect(applied.next).toBe("pack");
		expect((applied.submission as Submission).reboard).toEqual([]);

		// With every close-up drawn and nothing pending, profiles shows the page again and sends nothing.
		const again = await ok(["profiles", id]);
		expect((again.page as { kind: string }).kind).toBe("profiles");
		expect(f.bodies).toHaveLength(2);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("pack");

		for (const flag of [["--label", "Renamed"], ["--no-profiles"]]) {
			const refused = await run(["pack", id, "--out", out, ...flag]);
			expect(refused.code).toBe(1);
			expect(String(refused.out.error)).toContain("adopted");
		}
		const packed = await ok(["pack", id, "--out", out]);
		expect(packed).toEqual({ dir: out, theme: "fixture-theme", members: ["a", "b"] });
		expect((await validateThemePack(out)).members.size).toBe(2);
		expectProfiles(out, ["a", "b"]);
		expect(readFileSync(join(out, "theme.yaml"), "utf8")).toBe(sourceYaml);
		expect(existsSync(join(out, "sprites", "a", "portrait.png"))).toBe(false);
		// The source pack is as it was.
		expect(readFileSync(join(source, "theme.yaml"), "utf8")).toBe(sourceYaml);
		expect(existsSync(join(source, "sprites", "a", "profile"))).toBe(false);

		// A packed session draws no more close-ups: the pack is adopted instead.
		const done = await run(["profiles", id]);
		expect(done.code).toBe(1);
		expect(String(done.out.error)).toContain(`forge adopt --pack ${out}`);
		const late = await run(["constraints", id, "--set", "style=softer"]);
		expect(late.code).toBe(1);
		expect(String(late.out.error)).toContain("already written");
		expect((await ok(["report", id])).rows).toHaveLength(6);
	},
	SLOW_MS,
);

test(
	"adopting one named member requests exactly one board",
	async () => {
		const f = provider();
		const id = (await ok(["adopt", "--pack", await fixturePack(), "--members", "a"])).session as string;
		await ok(["limit", id, "--usd", "5"]);
		const drawn = await ok(["profiles", id]);
		expect(f.bodies).toHaveLength(1);
		expect((drawn.page as PageOut).cells).toHaveLength(6);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("pack");
		const out = join(root, "one-out");
		await ok(["pack", id, "--out", out]);
		// The adopted member gets its set; the other member is copied as it was.
		expectProfiles(out, ["a"]);
		expect(existsSync(join(out, "sprites", "b", "profile"))).toBe(false);
		expect((await validateThemePack(out)).members.size).toBe(2);
	},
	SLOW_MS,
);

test(
	"profiles --print-prompts needs no key, sends nothing and changes nothing",
	async () => {
		const f = provider(() => new Response("no", { status: 500 }));
		const id = (await ok(["adopt", "--pack", await fixturePack()])).session as string;
		const before = readFileSync(sessionPath(id), "utf8");
		const printed = await ok(["profiles", id, "--print-prompts"], env({ apiKey: null }));
		const prompts = printed.prompts as { member: string; state: string | null; prompt: string; references: number }[];
		expect(prompts.map((p) => [p.member, p.state, p.references])).toEqual([
			["a", null, 1],
			["b", null, 1],
		]);
		expect(prompts[0]?.prompt).toContain("persona of a");
		const one = await ok(["profiles", id, "--members", "b", "--print-prompts"], env({ apiKey: null }));
		expect((one.prompts as unknown[]).length).toBe(1);
		expect(f.bodies).toHaveLength(0);
		expect(readFileSync(sessionPath(id), "utf8")).toBe(before);
		expect(readJsonl(id, "events.jsonl").map((e) => e.kind)).toEqual(["idea", "adopt"]);
	},
	SLOW_MS,
);

test(
	"a profile round stopped at the limit blocks pack, and profiles with no flags resumes it",
	async () => {
		const f = provider();
		const id = (await ok(["adopt", "--pack", await fixturePack()])).session as string;
		// Two boards at the provisional estimate do not fit under this limit: nothing is sent.
		await ok(["limit", id, "--usd", "0.1"]);
		const stopped = await ok(["profiles", id]);
		expect(stopped.stopped).toBe("limit");
		expect(f.bodies).toHaveLength(0);
		expect(loadSession(id).pending).toEqual({ kind: "profiles", cells: [], boards: ["a", "b"] });
		const refused = await run(["pack", id, "--out", join(root, "blocked")]);
		expect(refused.code).toBe(1);
		expect(String(refused.out.error)).toContain(`forge profiles ${id}`);

		submitFile(id, { limitUsd: 5 });
		expect((await ok(["apply", id])).next).toBe("profiles");
		const resumed = await ok(["profiles", id]);
		expect(resumed.stopped).toBeNull();
		expect(f.bodies).toHaveLength(2);
		expect(loadSession(id).pending).toBeNull();
	},
	SLOW_MS,
);

test(
	"a session's own close-ups: redraws, a whole board again, takes, then a pack with profile sets",
	async () => {
		const f = provider();
		const id = await twoMemberStates();
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
		for (const cmd of [
			["states", id],
			["takes", id, "--member", "barrel", "--state", "idle", "--file", file("t.json", ["a", "b"])],
		]) {
			const refused = await run(cmd);
			expect(refused.code).toBe(1);
			expect(String(refused.out.error)).toContain("profiles stage");
		}
		const out = join(root, "own-out");
		const early = await run(["pack", id, "--out", out, "--label", "Cactus"]);
		expect(early.code).toBe(1);
		expect(String(early.out.error)).toContain(`forge profiles ${id}`);
		expect(String(early.out.error)).toContain("--no-profiles");

		const before = f.bodies.length;
		await ok(["profiles", id]);
		expect(f.bodies).toHaveLength(before + 2);

		// One close-up rerolled and the other member's whole board again: one round, two calls.
		submitFile(id, { rerollCells: [{ member: "barrel", state: "done" }], reboard: ["saguaro"] });
		const applied = await ok(["apply", id]);
		expect(applied.next).toBe("profiles");
		expect((applied.submission as Submission).reboard).toEqual(["saguaro"]);
		const held = loadSession(id).members.map((m) => ({ ...m.profile.states }));
		await ok(["profiles", id, "--members", "saguaro", "--cells", "barrel:done"]);
		expect(f.bodies).toHaveLength(before + 4);
		// The board goes with one reference; the single close-up with two (the close-ups so far).
		expect(f.bodies.slice(-2).map((b) => b.input_references?.length)).toEqual([1, 2]);
		expect(f.bodies.at(-2)?.prompt).toContain("a saguaro with a hat");
		const now = loadSession(id).members.map((m) => m.profile.states);
		expect(now[0]?.idle).toBe(held[0]?.idle as string);
		expect(now[0]?.done).not.toBe(held[0]?.done as string);

		// Takes of one close-up, and the chosen one replaces it.
		submitFile(id, { takesFor: { member: "barrel", state: "error" } });
		expect((await ok(["apply", id])).next).toBe("profile-takes");
		const takes = await ok([
			"profile-takes",
			id,
			"--member",
			"barrel",
			"--state",
			"error",
			"--file",
			file("pt.json", ["one", "two"]),
		]);
		expect((takes.page as { kind: string }).kind).toBe("profile-takes");
		expect(f.bodies).toHaveLength(before + 6);
		submitFile(id, { chooseTake: 2 });
		expect((await ok(["apply", id])).next).toBe("profiles");
		const chosen = loadSession(id);
		expect(chosen.members[0]?.profile.states.error).toBe(chosen.page?.cells[1]?.cut as string);

		await ok(["profiles", id]);
		expect(f.bodies).toHaveLength(before + 6);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("pack");
		const packed = await ok(["pack", id, "--out", out, "--label", "Cactus"]);
		expect(packed.theme).toBe("cactus");
		expect((await validateThemePack(out)).members.size).toBe(2);
		expectProfiles(out, packed.members as string[]);
	},
	SLOW_MS,
);

test(
	"a session saved before close-up profiles, with accepted states and no pack, draws close-ups or packs without them",
	async () => {
		const f = provider();
		const id = await twoMemberStates();
		submitFile(id);
		await ok(["apply", id]);
		// Rewrite the file as the earlier code left it: the states accepted with outcome pack, and no
		// statesAccepted, adopted or profile anywhere. No pack was written.
		const old = JSON.parse(readFileSync(sessionPath(id), "utf8")) as Record<string, unknown>;
		Reflect.deleteProperty(old, "statesAccepted");
		Reflect.deleteProperty(old, "adopted");
		for (const m of old.members as Record<string, unknown>[]) Reflect.deleteProperty(m, "profile");
		old.outcomes = { ...(old.outcomes as Record<string, string>), [(old.page as { id: string }).id]: "pack" };
		writeFileSync(sessionPath(id), JSON.stringify(old));
		expect(old.packDir).toBeNull();

		const out = join(root, "older-out");
		const refused = await run(["pack", id, "--out", out, "--label", "Cactus"]);
		expect(refused.code).toBe(1);
		expect(String(refused.out.error)).toContain(`forge profiles ${id}`);
		expect(String(refused.out.error)).toContain("--no-profiles");
		expect(String(refused.out.error)).not.toContain("adopt");

		const before = f.bodies.length;
		const drawn = await ok(["profiles", id]);
		expect(f.bodies).toHaveLength(before + 2);
		expect((drawn.page as { kind: string }).kind).toBe("profiles");

		// The owner declines the close-ups: the pack is written without a profile set.
		const packed = await ok(["pack", id, "--out", out, "--label", "Cactus", "--no-profiles"]);
		expect((await validateThemePack(out)).members.size).toBe(2);
		for (const m of packed.members as string[]) expect(existsSync(join(out, "sprites", m, "profile"))).toBe(false);
	},
	SLOW_MS,
);

test(
	"resuming a stopped profile round sends only the board that was never sent, not one that was sent and failed",
	async () => {
		// Credit for one call in flight. The first board's call fails, and the credit is gone before
		// the second can start: one board sent and failed, one never sent.
		const f = provider((body) => {
			if (f.bodies.length !== 1) return null;
			f.credit.usage = 100;
			return Response.json({ error: { message: `no image for ${body.prompt.length}` } }, { status: 500 });
		});
		f.credit.usage = 94;
		const id = (await ok(["adopt", "--pack", await fixturePack()])).session as string;
		await ok(["limit", id, "--usd", "5"]);
		const stopped = await ok(["profiles", id]);
		expect(stopped.stopped).toBe("credit");
		expect(f.bodies).toHaveLength(1);
		const held = loadSession(id);
		expect(held.pending).toEqual({ kind: "profiles", cells: [], boards: ["b"] });
		expect(Object.values(held.members[0]?.profile.marks ?? {})).toEqual(Array(6).fill("failed"));

		f.credit.usage = 0;
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
		const resumed = await ok(["profiles", id]);
		expect(resumed.stopped).toBeNull();
		// Only b's board: a's was sent, and its failure is the owner's to see on the page.
		expect(f.bodies).toHaveLength(2);
		expect(f.bodies[1]?.prompt).toContain("persona of b");
		expect((resumed.page as PageOut).cells.map((c) => c.status)).toEqual([
			...Array(6).fill("failed"),
			...Array(6).fill("ok"),
		]);

		// Submitting the page owes a's whole board, as one call.
		submitFile(id);
		const applied = await ok(["apply", id]);
		expect(applied.next).toBe("profiles");
		expect((applied.submission as Submission).reboard).toEqual(["a"]);
		expect((applied.submission as Submission).rerollCells).toEqual([]);
		await ok(["profiles", id, "--members", "a"]);
		expect(f.bodies).toHaveLength(3);
		expect(Object.keys(loadSession(id).members[0]?.profile.states ?? {})).toHaveLength(6);
	},
	SLOW_MS,
);

test(
	"grid and cast are closed once the states are accepted, so an adopted session cannot draw a cast",
	async () => {
		const f = provider();
		const id = (await ok(["adopt", "--pack", await fixturePack()])).session as string;
		await ok(["limit", id, "--usd", "5"]);
		for (const cmd of [
			["cast", id],
			["grid", id, "--cells", cellsFile("cells.json", SIX.slice(0, 2)), "--cols", "2", "--rows", "1"],
		]) {
			const refused = await run(cmd);
			expect(refused.code).toBe(1);
			expect(String(refused.out.error)).toContain("profiles stage");
		}
		expect(f.bodies).toHaveLength(0);
	},
	SLOW_MS,
);

test(
	"apply reads a submission written before reboard existed",
	async () => {
		provider();
		const id = (await ok(["adopt", "--pack", await fixturePack()])).session as string;
		await ok(["limit", id, "--usd", "5"]);
		await ok(["profiles", id]);
		const pageId = submitFile(id);
		const path = join(data, "sessions", id, "submissions", `${pageId}.json`);
		const { reboard: _dropped, ...older } = JSON.parse(readFileSync(path, "utf8")) as Submission;
		writeFileSync(path, JSON.stringify(older));
		const applied = await ok(["apply", id]);
		expect(applied.next).toBe("pack");
		expect((applied.submission as Submission).reboard).toEqual([]);
		// A rerun returns the stored outcome.
		expect((await ok(["apply", id])).next).toBe("pack");
	},
	SLOW_MS,
);

test("an idea id holding a comma or colon is refused, naming the id", async () => {
	provider();
	const id = await newSession();
	for (const bad of ["a,b", "a:b"]) {
		const cells = cellsFile("bad.json", [[bad, "an aloe", "pixel", "chunky pixel art"]]);
		const r = await run(["grid", id, "--cells", cells, "--cols", "1", "--rows", "1"]);
		expect(r.code).not.toBe(0);
		expect(String(r.out.error)).toContain(JSON.stringify(bad));
		expect(String(r.out.error)).toContain('must not contain "," or ":"');
	}
});

test("forge new never replaces a session whose id is taken", async () => {
	const id = await newSession();
	const before = readFileSync(sessionPath(id), "utf8");
	const taken = loadSession(id);
	const { createSession } = await import("../src/session/model");
	const saved = process.env.FORGE_DATA_DIR;
	process.env.FORGE_DATA_DIR = data;
	try {
		expect(() => createSession({ ...taken, idea: "another" })).toThrow(`session ${id} already exists`);
	} finally {
		if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
		else process.env.FORGE_DATA_DIR = saved;
	}
	expect(readFileSync(sessionPath(id), "utf8")).toBe(before);
});

const castCells = (out: Record<string, unknown>) => (out.page as PageOut).cells.map((c) => `${c.member}/${c.style}`);

test(
	"a style edit on the cast page draws the cast in a newly chosen style, and --replace redraws only the member it names",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["constraints", id, "--set", "count=2"]);
		await ok(["limit", id, "--usd", "5"]);
		await ok(["grid", id, "--cells", cellsFile("cells.json", SIX), "--cols", "3", "--rows", "2"]);
		submitFile(id, { picks: [1, 3], stop: true });
		await ok(["apply", id]);
		await ok(["cast", id]);

		submitFile(id, { constraintEdits: { style: "felt and clay" } });
		expect((await ok(["apply", id])).next).toBe("cast");
		const calls = f.bodies.length;
		// The voted style no longer stands: showing the same drawings again is refused.
		const unstyled = await run(["cast", id]);
		expect(unstyled.code).toBe(1);
		expect(String(unstyled.out.error)).toContain("--style <styleId>");
		const clay = file("clay.json", [{ id: "clay", text: "felt and clay figures" }]);
		const restyled = await ok(["cast", id, "--styles", clay, "--style", "clay"]);
		expect(castCells(restyled)).toEqual(["barrel/clay", "agave/clay", "barrel/pixel", "agave/pixel"]);
		// The two new drawings are one image; the voted style's row is reused.
		expect(f.bodies).toHaveLength(calls + 1);
		expect(f.bodies.at(-1)?.prompt).not.toContain("chunky pixel art");

		submitFile(id, { constraintEdits: { facePolicy: "no faces" } });
		expect((await ok(["apply", id])).next).toBe("cast");
		const plain = file("plain.json", [{ member: "barrel", id: "barrel-plain", text: "a barrel cactus with no face" }]);
		const replaced = await ok(["cast", id, "--replace", plain]);
		expect(castCells(replaced)).toEqual(["barrel-plain/clay", "agave/clay", "barrel-plain/pixel", "agave/pixel"]);
		expect(f.bodies).toHaveLength(calls + 2);
		const prompt = f.bodies.at(-1)?.prompt ?? "";
		expect(prompt.match(/^Cell \d+: a barrel cactus with no face/gm)).toHaveLength(2);
		expect(prompt).not.toContain("an agave");

		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");
		expect(loadSession(id).members.map((m) => [m.idea, m.accepted])).toEqual([
			["barrel-plain", true],
			["agave", true],
		]);
		expect(loadSession(id).constraints).toEqual({
			theme: "",
			style: "felt and clay",
			facePolicy: "no faces",
			ideas: "",
		});
		// Accepted members stay: they cannot be replaced.
		const late = file("late.json", [{ member: "agave", id: "agave-two", text: "another agave" }]);
		expect(String((await run(["cast", id, "--replace", late])).out.error)).toContain("agave is accepted");
	},
	SLOW_MS,
);

test(
	"a face policy edit on the states page redraws every sheet under it, through a limit stop and a repeated apply",
	async () => {
		const f = provider();
		const id = await twoMemberStates();
		const before = loadSession(id);
		const served = await serve(id);
		try {
			await post(served, id, { constraintEdits: { facePolicy: "no faces" } });
		} finally {
			await ok(["stop", id]);
		}
		const applied = await ok(["apply", id]);
		expect(applied.next).toBe("states");
		expect((applied.submission as Submission).rerollCells).toEqual([]);
		expect(await ok(["apply", id])).toEqual(applied);
		const names = before.members.map((m) => m.idea);
		expect(loadSession(id).pending).toEqual({ kind: "states", sheets: names, cells: [] });
		const edits = readJsonl(id, "events.jsonl").filter((e) => e.kind === "constraint-edit");
		expect(edits.at(-1)?.data).toEqual({ key: "facePolicy", value: "no faces", source: "page" });

		const calls = f.bodies.length;
		await ok(["limit", id, "--usd", "0.01"]);
		expect((await ok(["states", id])).stopped).toBe("limit");
		expect(f.bodies).toHaveLength(calls);
		submitFile(id, { limitUsd: 5 });
		expect((await ok(["apply", id])).next).toBe("states");
		expect((await ok(["states", id])).stopped).toBeNull();
		const sent = f.bodies.slice(calls).map((b) => b.prompt);
		expect(sent).toHaveLength(names.length);
		for (const prompt of sent) expect(prompt).not.toContain(FACE_DEFAULT_LINE);
		const after = loadSession(id);
		expect(after.pending).toBeNull();
		after.members.forEach((m, i) => {
			expect([m.idea, m.accepted, m.style]).toEqual([names[i] as string, true, before.members[i]?.style as string]);
			expect(m.sheet).not.toBe(before.members[i]?.sheet as string);
		});
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");

		// On the close-ups page the same edit redraws the boards and leaves the accepted states alone.
		await ok(["profiles", id]);
		submitFile(id, { constraintEdits: { style: "softer shading" } });
		expect((await ok(["apply", id])).next).toBe("profiles");
		const boards = f.bodies.length;
		await ok(["profiles", id]);
		expect(f.bodies).toHaveLength(boards + names.length);
		const closeups = loadSession(id);
		expect(closeups.members.map((m) => m.states)).toEqual(after.members.map((m) => m.states));
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("pack");
	},
	SLOW_MS,
);

test("constraints --set count sets the target, which is the only place a count is held", async () => {
	const id = await newSession();
	const out = await ok(["constraints", id, "--set", "count=3", "--set", "theme=winter"]);
	expect(out).toEqual({ constraints: { theme: "winter", style: "", facePolicy: "", ideas: "" }, target: 3 });
	for (const bad of ["count=", "count=many", "count=0"]) {
		const r = await run(["constraints", id, "--set", bad]);
		expect(r.code).toBe(1);
		expect(String(r.out.error)).toContain("count must be a positive integer");
	}
});

test(
	"a constraint given in chat waits for the open page's answer, then applies before the next page",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["constraints", id, "--set", "count=2", "--set", "style=chunky pixel art"]);
		await ok(["limit", id, "--usd", "5"]);
		await ok(["grid", id, "--cells", cellsFile("cells.json", twoCells), "--cols", "2", "--rows", "1"]);
		// An open page refuses every key, whether the owner has submitted it or not, and changes nothing.
		const refuses = async (kind: string) => {
			const before = readFileSync(sessionPath(id), "utf8");
			for (const set of ["style=felt and clay", "facePolicy=no faces", "count=3"]) {
				const r = await run(["constraints", id, "--set", set]);
				expect(r.code).toBe(1);
				expect(String(r.out.error)).toContain(`the ${kind} page is open`);
			}
			expect(readFileSync(sessionPath(id), "utf8")).toBe(before);
		};
		await refuses("grid");
		submitFile(id, { picks: [1, 2], stop: true });
		await refuses("grid");
		expect((await ok(["apply", id])).next).toBe("cast");

		// Between pages: the picks were drawn before the edit, so the style is chosen again.
		await ok(["constraints", id, "--set", "style=chunky pixel art"]);
		expect(loadSession(id).styleEditedAt).toBe(0);
		await ok(["constraints", id, "--set", "style=felt and clay"]);
		expect(String((await run(["cast", id])).out.error)).toContain("the style constraint was edited");
		const clay = file("clay.json", [{ id: "clay", text: "felt and clay figures" }]);
		const cast = await ok(["cast", id, "--styles", clay, "--style", "clay"]);
		expect(castCells(cast)).toEqual(["barrel/clay", "agave/clay", "barrel/pixel", "agave/pixel"]);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");
		await ok(["states", id]);

		// A count between pages reaches the cast, where the accepted characters' style stands.
		submitFile(id, { constraintEdits: { theme: "winter" } });
		await refuses("states");
		expect((await ok(["apply", id])).next).toBe("states");
		await ok(["constraints", id, "--set", "count=3"]);
		const fill = file("fill.json", FILL.slice(0, 1));
		const late = await run(["cast", id, "--fill", fill, "--style", "pixel"]);
		expect(String(late.out.error)).toContain("the accepted characters keep the working style clay");
		expect((await ok(["cast", id, "--fill", fill])).stopped).toBeNull();
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");
		await ok(["states", id]);

		// A limit page has no constraint list, so a chat edit applies there.
		submitFile(id, { constraintEdits: { facePolicy: "no faces" } });
		await ok(["apply", id]);
		await ok(["limit", id, "--usd", "0.01"]);
		expect((await ok(["states", id])).stopped).toBe("limit");
		await ok(["constraints", id, "--set", "facePolicy=two dots for eyes"]);
		submitFile(id, { limitUsd: 5 });
		expect((await ok(["apply", id])).next).toBe("states");
		const calls = f.bodies.length;
		await ok(["states", id]);
		expect(f.bodies).toHaveLength(calls + 3);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
		// Nobody can join the cast any more, so a count is refused rather than stored for nothing.
		const closed = await run(["constraints", id, "--set", "count=4"]);
		expect(closed.code).toBe(1);
		expect(String(closed.out.error)).toContain("the states are accepted");
		expect(loadSession(id).target).toBe(3);
	},
	SLOW_MS,
);

test("constraints --set refuses a value of more than one line", async () => {
	const id = await newSession();
	const r = await run(["constraints", id, "--set", "facePolicy=no faces\nuse light"]);
	expect(r.code).toBe(1);
	expect(String(r.out.error)).toContain("facePolicy must be one line");
	expect(loadSession(id).constraints.facePolicy).toBe("");
});

test(
	"wait --apply applies the submission directly, renews a limit page, handles serverDown, and stays idempotent",
	async () => {
		provider();
		const id = await newSession();
		await ok(["limit", id, "--usd", "5"]);
		const served = await serve(id);
		await ok(["grid", id, "--cells", cellsFile("cells.json", SIX), "--cols", "3", "--rows", "2"]);
		await post(served, id, { picks: [1, 2], stop: true });
		const waited = await ok(["wait", id, "--apply", "--timeout-ms", "10000"]);
		expect(waited.next).toBe("cast");
		expect((waited.submission as Submission).stop).toBe(true);
		// A follow-up apply is idempotent and returns the same next stage without re-applying.
		const again = await ok(["apply", id]);
		expect(again.next).toBe("cast");
		expect(readJsonl(id, "events.jsonl").filter((e) => e.kind === "apply")).toHaveLength(1);

		// A limit page submitted while wait --apply is running records the renewal once.
		await ok(["cast", id, "--fill", file("fill.json", FILL)]);
		await post(served, id);
		expect((await ok(["wait", id, "--apply", "--timeout-ms", "10000"])).next).toBe("states");
		await ok(["limit", id, "--usd", "0.01"]);
		const stopped = await ok(["states", id]);
		expect(stopped.stopped).toBe("limit");
		await post(served, id, { limitUsd: 5 });
		const renewed = await ok(["wait", id, "--apply", "--timeout-ms", "10000"]);
		expect(renewed.next).toBe("states");
		const pageRenewals = readJsonl(id, "events.jsonl").filter(
			(e) => e.kind === "limit-change" && (e.data as { source?: string })?.source === "page",
		);
		expect(pageRenewals).toHaveLength(1);
		expect(loadSession(id).limitUsd).toBe(5);

		// When the server is down, wait --apply returns serverDown without applying.
		await ok(["states", id]);
		await ok(["stop", id]);
		const down = await ok(["wait", id, "--apply", "--timeout-ms", "5000"]);
		expect(down).toEqual({ serverDown: true });
	},
	SLOW_MS,
);

test(
	"constraints --set, specialize, and a second draw refuse while a drawing round is running, and SIGKILL releases the lock",
	async () => {
		type Hold = { held: Promise<void>; gate: Promise<void>; notify: () => void; release: () => void };
		let activeHold: Hold | null = null;
		let nextResponse: (() => Response) | null = null;
		const armHold = (): Hold => {
			let notify!: () => void;
			let release!: () => void;
			const held = new Promise<void>((r) => {
				notify = r;
			});
			const gate = new Promise<void>((r) => {
				release = r;
			});
			const hold = { held, gate, notify, release };
			activeHold = hold;
			return hold;
		};
		const f = provider((body) => {
			const hold = activeHold;
			if (hold === null) return null;
			activeHold = null;
			return (async () => {
				hold.notify();
				await hold.gate;
				const respond = nextResponse;
				nextResponse = null;
				return respond ? respond() : sheet(body.prompt);
			})();
		});

		const id = await oneMemberCast(twoCells);
		await ok(["states", id]);
		submitFile(id, { rerollCells: [{ member: "barrel", state: "done" }] });
		expect((await ok(["apply", id])).next).toBe("states");

		const first = armHold();
		const callsBefore = f.bodies.length;
		const drawing = run(["states", id, "--cells", "barrel:done"]);
		try {
			await first.held;

			const sessionBefore = readFileSync(sessionPath(id), "utf8");
			const editsBefore = readJsonl(id, "events.jsonl").filter((e) => e.kind === "constraint-edit").length;

			// Chat constraint/count edits refuse while the round is running, leaving session and log untouched.
			const blockedEdit = await run(["constraints", id, "--set", "count=3", "--set", "facePolicy=no faces"]);
			expect(blockedEdit.code).toBe(1);
			expect(String(blockedEdit.out.error)).toContain("drawing round is running");
			expect(readFileSync(sessionPath(id), "utf8")).toBe(sessionBefore);
			expect(readJsonl(id, "events.jsonl").filter((e) => e.kind === "constraint-edit")).toHaveLength(editsBefore);

			// Specialize, non-preview limit, and a second drawing round also refuse without calling the provider.
			const blockedSpec = await run(["specialize", id, "--file", file("spec.md", "no faces")]);
			expect(blockedSpec.code).toBe(1);
			expect(String(blockedSpec.out.error)).toContain("drawing round is running");
			expect(loadSession(id).specialization).toBeNull();

			const blockedLimit = await run(["limit", id, "--usd", "6"]);
			expect(blockedLimit.code).toBe(1);
			expect(String(blockedLimit.out.error)).toContain("drawing round is running");
			expect(loadSession(id).limitUsd).toBe(5);
			expect((await ok(["limit", id, "--usd", "6", "--preview"])).approval).toBeDefined();

			const blockedDraw = await run(["states", id, "--cells", "barrel:done"]);
			expect(blockedDraw.code).toBe(1);
			expect(String(blockedDraw.out.error)).toContain("drawing round is already running");
			expect(f.bodies).toHaveLength(callsBefore + 1);
		} finally {
			first.release();
		}

		// Once the round finishes and saves its new page, constraints --set is refused by the open page.
		const finished = await drawing;
		expect(finished.code).toBe(0);
		expect(finished.out.stopped).toBeNull();
		const afterPage = await run(["constraints", id, "--set", "count=3"]);
		expect(afterPage.code).toBe(1);
		expect(String(afterPage.out.error)).toContain("the states page is open");

		// A running round that stops at a credit page refuses while running, then allows constraints --set once exited.
		submitFile(id, { rerollCells: [{ member: "barrel", state: "working" }] });
		expect((await ok(["apply", id])).next).toBe("states");
		const creditHold = armHold();
		nextResponse = () => {
			f.credit.usage = 100;
			return Response.json({ error: { message: "insufficient credit" } }, { status: 402 });
		};
		const creditDrawing = run(["states", id, "--cells", "barrel:working"]);
		try {
			await creditHold.held;
			const duringCredit = await run(["constraints", id, "--set", "ideas=spiky plants"]);
			expect(duringCredit.code).toBe(1);
			expect(String(duringCredit.out.error)).toContain("drawing round is running");
		} finally {
			creditHold.release();
		}
		const creditStopped = await creditDrawing;
		expect(creditStopped.code).toBe(0);
		expect(creditStopped.out.stopped).toBe("credit");
		await ok(["constraints", id, "--set", "ideas=spiky plants"]);
		expect(loadSession(id).constraints.ideas).toBe("spiky plants");
		f.credit.usage = 0;
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");
		await ok(["states", id]);

		// While profiles draws, pack refuses on the round lock while read-only --print-prompts stays unblocked.
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("profiles");
		const profileHold = armHold();
		const profileDrawing = run(["profiles", id]);
		try {
			await profileHold.held;
			const blockedPack = await run([
				"pack",
				id,
				"--out",
				join(root, "early-pack"),
				"--label",
				"Cactus",
				"--no-profiles",
			]);
			expect(blockedPack.code).toBe(1);
			expect(String(blockedPack.out.error)).toContain("drawing round is running");
			const printed = await ok(["profiles", id, "--print-prompts"], env({ apiKey: null }));
			expect((printed.prompts as unknown[]).length).toBe(1);
		} finally {
			profileHold.release();
		}
		expect((await profileDrawing).code).toBe(0);

		// A round killed with SIGKILL mid-call releases the OS lock immediately.
		submitFile(id, { rerollCells: [{ member: "barrel", state: "idle" }] });
		expect((await ok(["apply", id])).next).toBe("profiles");
		const second = armHold();
		const doomed = spawn(["profiles", id, "--cells", "barrel:idle"]);
		try {
			await second.held;
			const whileDoomed = await run(["constraints", id, "--set", "theme=desert"]);
			expect(whileDoomed.code).toBe(1);
			expect(String(whileDoomed.out.error)).toContain("drawing round is running");
		} finally {
			doomed.kill("SIGKILL");
			await doomed.exited;
			children.delete(doomed);
			second.release();
		}

		const recovered = await ok(["constraints", id, "--set", "theme=desert"]);
		expect((recovered.constraints as Record<string, string>).theme).toBe("desert");
		expect(loadSession(id).constraints.theme).toBe("desert");

		// A nonexistent session fails before creating any lock or directory.
		const missing = await run(["constraints", "no-such-session", "--set", "theme=desert"]);
		expect(missing.code).toBe(1);
		expect(String(missing.out.error)).toContain("no session no-such-session");
		expect(existsSync(join(data, "sessions", "no-such-session"))).toBe(false);
	},
	SLOW_MS,
);

test(
	"apply refuses while a drawing round is running, leaving approvals.jsonl and session.json untouched",
	async () => {
		type Hold = { held: Promise<void>; gate: Promise<void>; notify: () => void; release: () => void };
		let activeHold: Hold | null = null;
		const armHold = (): Hold => {
			let notify!: () => void;
			let release!: () => void;
			const held = new Promise<void>((r) => {
				notify = r;
			});
			const gate = new Promise<void>((r) => {
				release = r;
			});
			const hold = { held, gate, notify, release };
			activeHold = hold;
			return hold;
		};
		provider((body) => {
			const hold = activeHold;
			if (hold === null) return null;
			activeHold = null;
			return (async () => {
				hold.notify();
				await hold.gate;
				return sheet(body.prompt);
			})();
		});

		const id = await oneMemberCast(twoCells);
		await ok(["limit", id, "--usd", "0.01"]);
		expect((await ok(["states", id])).stopped).toBe("limit");
		// Supersede the limit page with forge limit; answered() allows drawing over that unapplied limit page.
		await ok(["limit", id, "--usd", "10"]);
		expect(loadSession(id).page?.kind).toBe("limit");

		const hold = armHold();
		const drawing = run(["states", id]);
		try {
			await hold.held;
			submitFile(id, { limitUsd: 7 });
			const approvalsBefore = readFileSync(join(data, "sessions", id, "approvals.jsonl"), "utf8");
			const sessionBefore = readFileSync(sessionPath(id), "utf8");

			const blockedApply = await run(["apply", id]);
			expect(blockedApply.code).toBe(1);
			expect(String(blockedApply.out.error)).toContain("drawing round is running");
			const blockedWaitApply = await run(["wait", id, "--apply", "--timeout-ms", "5000"]);
			expect(blockedWaitApply.code).toBe(1);
			expect(String(blockedWaitApply.out.error)).toContain("drawing round is running");
			expect(readFileSync(join(data, "sessions", id, "approvals.jsonl"), "utf8")).toBe(approvalsBefore);
			expect(readFileSync(sessionPath(id), "utf8")).toBe(sessionBefore);
		} finally {
			hold.release();
		}

		const finished = await drawing;
		expect(finished.code).toBe(0);
		expect(finished.out.stopped).toBeNull();
		expect(loadSession(id).limitUsd).toBe(10);
		expect(loadSession(id).page?.kind).toBe("states");
		expect(readJsonl(id, "approvals.jsonl").at(-1)?.limitUsd).toBe(10);
	},
	SLOW_MS,
);

test(
	"a chat count change during picking keeps the grid stage, and after states marks or takes keeps them drawable after the cast",
	async () => {
		const f = provider();
		const id = await newSession();
		await ok(["constraints", id, "--set", "count=1"]);
		await ok(["limit", id, "--usd", "5"]);

		// During picking, a chat count change updates target without leaving the grid stage.
		await ok(["grid", id, "--cells", cellsFile("g1.json", twoCells), "--cols", "2", "--rows", "1"]);
		submitFile(id, { picks: [1] });
		expect((await ok(["apply", id])).next).toBe("grid");
		await ok(["constraints", id, "--set", "count=2"]);
		expect(loadSession(id).target).toBe(2);
		expect(loadSession(id).stopped).toBe(false);
		await ok(["grid", id, "--cells", cellsFile("g2.json", twoCells), "--cols", "2", "--rows", "1"]);
		submitFile(id, { count: 1, stop: true });
		expect((await ok(["apply", id])).next).toBe("cast");

		await ok(["cast", id]);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");
		await ok(["states", id]);
		const beforeDone = loadSession(id).members[0]?.states.done as string;

		// Marked cell owed + chat count rise -> cast -> --cells with the marked cell and one cell of the new member.
		submitFile(id, { rerollCells: [{ member: "barrel", state: "done" }] });
		expect((await ok(["apply", id])).next).toBe("states");
		await ok(["constraints", id, "--set", "count=2"]);
		expect((await run(["states", id, "--cells", "barrel:done"])).code).toBe(1);
		await ok(["cast", id, "--fill", file("fill1.json", FILL.slice(0, 1))]);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");

		const callsBeforeRedraw = f.bodies.length;
		await ok(["states", id, "--cells", "barrel:done,echeveria:idle"]);
		expect(f.bodies).toHaveLength(callsBeforeRedraw + 2);
		const afterRedraw = loadSession(id);
		expect(afterRedraw.members[0]?.states.done).not.toBe(beforeDone);
		expect(Object.keys(afterRedraw.members[1]?.states ?? {})).toHaveLength(6);

		// Takes owed + chat count rise -> cast -> forge takes for the existing member, then bare forge states for the new one.
		submitFile(id, { takesFor: { member: "barrel", state: "error" } });
		expect((await ok(["apply", id])).next).toBe("takes");
		await ok(["constraints", id, "--set", "count=3"]);
		const takesPath = file("takes.json", ["pot tips over", "spines rattle"]);
		expect((await run(["takes", id, "--member", "barrel", "--state", "error", "--file", takesPath])).code).toBe(1);
		await ok(["cast", id, "--fill", file("fill2.json", FILL.slice(1, 2))]);
		submitFile(id);
		expect((await ok(["apply", id])).next).toBe("states");

		const takesPage = await ok(["takes", id, "--member", "barrel", "--state", "error", "--file", takesPath]);
		expect((takesPage.page as { kind: string }).kind).toBe("takes");
		submitFile(id, { chooseTake: 2 });
		expect((await ok(["apply", id])).next).toBe("states");
		const chosenError = loadSession(id).members[0]?.states.error as string;

		const callsBeforeNewSheet = f.bodies.length;
		await ok(["states", id]);
		expect(f.bodies).toHaveLength(callsBeforeNewSheet + 1);
		const finalSession = loadSession(id);
		expect(finalSession.members[0]?.states.error).toBe(chosenError);
		expect(Object.keys(finalSession.members[2]?.states ?? {})).toHaveLength(6);
	},
	SLOW_MS,
);
