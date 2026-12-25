import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunningServer, serveSession, startServer } from "../src/page/serve";
import { applySubmission } from "../src/session/cast";
import { readEvents } from "../src/session/log";
import { type Page, saveSession, sessionDir } from "../src/session/model";
import { putBlob } from "../src/store/cas";
import { cell, sessionWith, sub, until } from "./page-helpers";

let dir: string;
let saved: string | undefined;
const running: RunningServer[] = [];

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-serve-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(async () => {
	for (const r of running.splice(0)) await r.stop();
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

const PAGE: Page = { id: "p1", kind: "grid", cells: [cell(1, { idea: "barrel", style: "pixel" })] };

async function started(): Promise<{ id: string; base: string; server: RunningServer }> {
	const s = sessionWith(PAGE);
	saveSession(s);
	const server = await startServer(s.id, { port: 0, idleMs: 60_000 });
	running.push(server);
	return { id: s.id, base: `http://127.0.0.1:${server.port}`, server };
}

const post = (base: string, body: unknown): Promise<Response> =>
	fetch(`${base}/submit`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});

const submissions = (id: string): string[] => {
	const d = join(sessionDir(id), "submissions");
	return existsSync(d) ? readdirSync(d) : [];
};

test("a second POST for the same pageId returns 409 and writes nothing", async () => {
	const { id, base } = await started();
	const first = sub("p1", { picks: [1] });
	const [a, b] = await Promise.all([post(base, first), post(base, sub("p1", { reroll: true }))]);
	expect([a.status, b.status].sort()).toEqual([200, 409]);
	const file = join(sessionDir(id), "submissions", "p1.json");
	const written = readFileSync(file, "utf8");
	const again = await post(base, sub("p1", { stop: true }));
	expect(again.status).toBe(409);
	expect(readFileSync(file, "utf8")).toBe(written);
	expect(submissions(id)).toEqual(["p1.json"]);
	expect(readEvents(id).filter((e) => e.kind === "submit")).toEqual([
		expect.objectContaining({ kind: "submit", data: { pageId: "p1" } }),
	]);
	// Once submitted, a reload shows the drawing page.
	const html = await (await fetch(`${base}/`)).text();
	expect(html).toContain("Drawing the next page...");
	expect(await (await fetch(`${base}/page`)).json()).toEqual({ pageId: "p1" });
});

test("a POST for a stale pageId returns 409 and writes nothing", async () => {
	const { id, base } = await started();
	expect((await post(base, sub("p0", { picks: [1] }))).status).toBe(409);
	expect(submissions(id)).toEqual([]);
	expect(readEvents(id).filter((e) => e.kind === "submit")).toEqual([]);
});

test("a malformed submission returns 400 and writes nothing", async () => {
	const { id, base } = await started();
	const bad: unknown[] = [
		"{not json",
		{ pageId: "p1" },
		{ ...sub("p1"), picks: ["1"] },
		{ ...sub("p1"), rerollCells: [{ member: "barrel", state: "asleep" }] },
		{ ...sub("p1"), constraintEdits: { mood: "dark" } },
		{ ...sub("p1"), count: 0 },
		{ ...sub("p1"), extra: true },
	];
	for (const body of bad) expect((await post(base, body)).status).toBe(400);
	expect(submissions(id)).toEqual([]);
	expect((await post(base, sub("p1"))).status).toBe(200);
});

test("GET / renders the current page, /page names it, and /blob serves blobs", async () => {
	const blob = putBlob(new Uint8Array([137, 80, 78, 71]));
	const s = sessionWith({ id: "p1", kind: "grid", cells: [cell(1, { idea: "barrel", style: "pixel", blob })] });
	saveSession(s);
	const server = await startServer(s.id, { port: 0, idleMs: 60_000 });
	running.push(server);
	const base = `http://127.0.0.1:${server.port}`;
	const html = await (await fetch(`${base}/`)).text();
	expect(html).toContain(`src="/blob/${blob}"`);
	const res = await fetch(`${base}/blob/${blob}`);
	expect(res.headers.get("content-type")).toBe("image/png");
	expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
	expect((await fetch(`${base}/blob/nope`)).status).toBe(404);
	expect((await fetch(`${base}/blob/${"0".repeat(64)}`)).status).toBe(404);
	expect((await fetch(`${base}/page.js`)).headers.get("content-type")).toContain("javascript");
	// The session is read on every request: a new page shows without a restart.
	saveSession({ ...s, page: null });
	expect(await (await fetch(`${base}/page`)).json()).toEqual({ pageId: null });
	// With no page yet (the intro), the tab says so rather than claiming a page is being drawn.
	const empty = await (await fetch(`${base}/`)).text();
	expect(empty).toContain("No page yet");
	expect(empty).not.toContain("Drawing the next page...");
});

test("serve only accepts the loopback Host names on its bound port", async () => {
	const { base, server } = await started();
	for (const [host, status] of [
		[`foreign.example:${server.port}`, 403],
		["127.0.0.1:1", 403],
		[`localhost:${server.port}`, 200],
	] as const) {
		expect((await fetch(`${base}/`, { headers: { host } })).status).toBe(status);
	}
});

test("serve refuses a second server for the same session", async () => {
	const { id, server } = await started();
	const pidFile = join(sessionDir(id), "server.pid");
	const identity = readFileSync(pidFile, "utf8");
	expect(identity).toStartWith(`${process.pid} `);
	await expect(serveSession(id, { port: 0, idleMs: 60_000 })).rejects.toThrow(/already running/);
	expect(readFileSync(pidFile, "utf8")).toBe(identity);
	await server.stop();
	expect(existsSync(pidFile)).toBe(false);
});

test("serve stops after idleMs without a request", async () => {
	const s = sessionWith(PAGE);
	saveSession(s);
	const server = await startServer(s.id, { port: 0, idleMs: 150 });
	running.push(server);
	await server.closed;
	expect(existsSync(join(sessionDir(s.id), "server.pid"))).toBe(false);
});

test("GET /page polls alone let the server idle out", async () => {
	const s = sessionWith(PAGE);
	saveSession(s);
	const server = startServer(s.id, { port: 0, idleMs: 300 });
	running.push(server);
	const url = `http://127.0.0.1:${server.port}/page`;
	let closed = false;
	void server.closed.then(() => {
		closed = true;
	});
	const deadline = Date.now() + 1200;
	let polls = 0;
	while (!closed && Date.now() < deadline) {
		try {
			if ((await fetch(url)).status === 200) polls++;
		} catch (error) {
			if (!closed) throw error;
		}
		await Bun.sleep(25);
	}
	expect(polls).toBeGreaterThan(1);
	expect(closed).toBe(true);
});

test("serve handles SIGTERM from the moment it publishes its PID and removes its files", async () => {
	const s = sessionWith(PAGE);
	saveSession(s);
	const home = mkdtempSync(join(tmpdir(), "forge-home-"));
	const mod = join(import.meta.dir, "..", "src", "page", "serve.ts");
	const pidFile = join(sessionDir(s.id), "server.pid");
	const portFile = join(sessionDir(s.id), "server.port");
	const script = `import { serveSession } from ${JSON.stringify(mod)};
import { existsSync } from 'node:fs';
process.on('newListener', (event) => {
    if (event === 'SIGTERM' && existsSync(${JSON.stringify(pidFile)})) throw new Error('PID published before signal handler');
});
await serveSession(${JSON.stringify(s.id)}, { port: 0, idleMs: 60000 });`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		env: { PATH: process.env.PATH ?? "", HOME: home, FORGE_DATA_DIR: dir, OPENROUTER_API_KEY: "fake-key-for-tests" },
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		await until(
			() => child.exitCode !== null || (existsSync(pidFile) && existsSync(portFile)),
			4000,
			"the child server to start",
		);
		if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
		expect(readFileSync(pidFile, "utf8")).toStartWith(`${child.pid} `);
		const port = readFileSync(portFile, "utf8").trim();
		expect(await (await fetch(`http://127.0.0.1:${port}/page`)).json()).toEqual({ pageId: "p1" });
		child.kill("SIGTERM");
		expect(await child.exited).toBe(0);
		expect(existsSync(pidFile)).toBe(false);
		expect(existsSync(portFile)).toBe(false);
		expect(await new Response(child.stderr).text()).toBe("");
	} finally {
		child.kill("SIGKILL");
		await child.exited;
		rmSync(home, { recursive: true, force: true });
	}
});

test("the done page takes no submission", async () => {
	const s = sessionWith({ id: "d1", kind: "done", cells: [] }, { packDir: "/tmp/pack" });
	saveSession(s);
	const server = startServer(s.id, { port: 0, idleMs: 60_000 });
	running.push(server);
	const base = `http://127.0.0.1:${server.port}`;
	expect((await post(base, sub("d1"))).status).toBe(409);
	expect(submissions(s.id)).toEqual([]);
	expect(await (await fetch(`${base}/`)).text()).toContain("The theme pack is written to /tmp/pack.");
});

test("a submission that apply would refuse returns 422 with the reason, writes nothing, and a corrected one is accepted", async () => {
	const members = ["barrel", "saguaro"];
	const page: Page = {
		id: "c1",
		kind: "cast",
		cells: members.map((m, i) => cell(i + 1, { idea: m, style: "pixel", member: m })),
	};
	const s = sessionWith(page, {
		stopped: true,
		workingStyle: "pixel",
		target: 2,
		members: members.map((idea) => ({
			idea,
			style: "pixel",
			accepted: false,
			sheet: null,
			states: {},
			poses: {},
			marks: {},
			castDrawings: {},
			profile: { states: {}, marks: {} },
		})),
	});
	saveSession(s);
	const server = startServer(s.id, { port: 0, idleMs: 60_000 });
	running.push(server);
	const base = `http://127.0.0.1:${server.port}`;

	const refused = await post(base, sub("c1", { removes: members }));
	expect(refused.status).toBe(422);
	expect(await refused.text()).toContain("remove: the target cannot drop below 1");
	expect(submissions(s.id)).toEqual([]);
	expect(readEvents(s.id).filter((e) => e.kind === "submit")).toEqual([]);
	// The page stays open for a corrected submission.
	expect(await (await fetch(`${base}/`)).text()).not.toContain("Drawing the next page...");

	expect((await post(base, sub("c1", { removes: ["barrel"] }))).status).toBe(200);
	expect(submissions(s.id)).toEqual(["c1.json"]);
});

test("Keep as one on a cast page passes the dry-run apply and is written with confirmed", async () => {
	const members = ["barrel", "saguaro"];
	const page: Page = {
		id: "c1",
		kind: "cast",
		cells: members.map((m, i) =>
			cell(i + 1, { idea: m, style: "pixel", member: m, status: m === "saguaro" ? "ambiguous" : "ok" }),
		),
	};
	const s = sessionWith(page, {
		stopped: true,
		workingStyle: "pixel",
		target: 2,
		members: members.map((idea, i) => ({
			idea,
			style: "pixel",
			accepted: false,
			sheet: null,
			states: {},
			poses: {},
			marks: {},
			castDrawings: { pixel: { blob: cell(i + 1).blob as string, status: idea === "saguaro" ? "ambiguous" : "ok" } },
			profile: { states: {}, marks: {} },
		})),
	});
	saveSession(s);
	const server = startServer(s.id, { port: 0, idleMs: 60_000 });
	running.push(server);
	const base = `http://127.0.0.1:${server.port}`;

	expect((await post(base, sub("c1", { confirmed: [2] }))).status).toBe(200);
	const written = JSON.parse(readFileSync(join(sessionDir(s.id), "submissions", "c1.json"), "utf8"));
	expect(written).toEqual(sub("c1", { confirmed: [2] }));
	// Applied as written, the kept drawing is accepted rather than rerolled.
	const { session, next } = applySubmission(s, written);
	expect(next).toBe("states");
	expect(session.members[1]?.castDrawings.pixel?.status).toBe("kept");
});
