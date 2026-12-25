import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browser } from "happy-dom";
import { type RunningServer, startServer } from "../src/page/serve";
import { saveSession } from "../src/session/model";
import { cell, sessionWith, sub, until } from "./page-helpers";

let dir: string;
let saved: string | undefined;
let server: RunningServer | null = null;
let browser: Browser | null = null;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-reload-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(async () => {
	await browser?.close();
	browser = null;
	await server?.stop();
	server = null;
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

test("a page reloaded during generation shows the drawing page and loads the next page by itself once it is ready", async () => {
	const s = sessionWith({ id: "p1", kind: "grid", cells: [cell(1, { idea: "barrel", style: "pixel" })] });
	saveSession(s);
	server = await startServer(s.id, { port: 0, idleMs: 60_000 });
	const base = `http://127.0.0.1:${server.port}`;
	const res = await fetch(`${base}/submit`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(sub("p1", { picks: [1] })),
	});
	expect(res.status).toBe(200);

	// The owner reloads while the forgemaster draws the next page.
	browser = new Browser({
		settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
	});
	const page = browser.newPage();
	await page.goto(`${base}/`);
	const doc = () => page.mainFrame.document;
	expect(doc().body.textContent).toContain("Drawing the next page...");
	expect(doc().querySelector("[data-cell]")).toBeNull();
	await until(() => doc().body.dataset.ready === "1", 2000, "page.js to start");

	// The next page is ready: the open page loads it without any action.
	saveSession({
		...s,
		page: { id: "p2", kind: "grid", cells: [cell(1, { idea: "saguaro", style: "ink" })] },
	});
	await until(() => doc().body.dataset.pageId === "p2", 8000, "the next page to load");
	expect(doc().body.textContent).not.toContain("Drawing the next page...");
	expect(doc().querySelector('[data-cell][data-index="1"] .idea')?.textContent).toBe("a saguaro");
}, 15_000);
