import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/page/serve";
import { waitForSubmission } from "../src/page/wait";
import { saveSession, sessionDir } from "../src/session/model";
import { cell, sessionWith, sub } from "./page-helpers";

let dir: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-wait-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

function session(pageId: string): string {
	const s = sessionWith({ id: pageId, kind: "grid", cells: [cell(1, { idea: "barrel", style: "pixel" })] });
	saveSession(s);
	return s.id;
}

function writeSubmission(id: string, pageId: string, body: unknown): void {
	mkdirSync(join(sessionDir(id), "submissions"), { recursive: true });
	writeFileSync(join(sessionDir(id), "submissions", `${pageId}.json`), JSON.stringify(body));
}

test("wait returns the submission file once it appears", async () => {
	const id = session("p2");
	// A submission for an earlier page is not the one awaited.
	writeSubmission(id, "p1", sub("p1", { stop: true }));
	const expected = sub("p2", { picks: [1], constraintEdits: { theme: 'quotes " and <tags>' } });
	const server = startServer(id, { port: 0, idleMs: 60_000 });
	let settled = false;
	const waiting = waitForSubmission(id, { timeoutMs: 5000 }).finally(() => {
		settled = true;
	});
	try {
		await Bun.sleep(700);
		expect(settled).toBe(false);
		writeSubmission(id, "p2", expected);
		expect(await waiting).toEqual(expected);
	} finally {
		await server.stop();
	}
});

test("wait returns serverDown for missing, dead, and recycled PID records", async () => {
	const id = session("p1");
	expect(await waitForSubmission(id, { timeoutMs: 5000 })).toEqual({ serverDown: true });
	const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	for (const pid of [2_147_483_647, process.pid]) {
		writeFileSync(join(sessionDir(id), "server.pid"), `${pid} ${boot} 0\n`);
		expect(await waitForSubmission(id, { timeoutMs: 100 })).toEqual({ serverDown: true });
	}
});

test("wait rejects after timeoutMs", async () => {
	const id = session("p1");
	const server = startServer(id, { port: 0, idleMs: 60_000 });
	try {
		await expect(waitForSubmission(id, { timeoutMs: 300 })).rejects.toThrow(/no submission .* within 300 ms/);
	} finally {
		await server.stop();
	}
});
