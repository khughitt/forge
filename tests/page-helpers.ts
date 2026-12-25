// Shared fixtures for the page tests: sessions holding one page, and a happy-dom browser that runs
// the real page.js against an intercepted server.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Browser, type BrowserWindow, type Document } from "happy-dom";
import type { Submission } from "../src/session/cast";
import {
	type Page,
	type PageCell,
	type Session,
	newSession,
	registerIdeas,
	registerStyles,
} from "../src/session/model";

export const sha = (n: number): string => n.toString(16).padStart(64, "0");

export function cell(index: number, over: Partial<PageCell> = {}): PageCell {
	return {
		index,
		idea: null,
		style: null,
		member: null,
		state: null,
		blob: sha(index),
		cut: null,
		beside: null,
		companion: null,
		status: "ok",
		take: null,
		...over,
	};
}

export const IDEAS = [
	{ id: "barrel", text: "barrel cactus in a terracotta pot" },
	{ id: "saguaro", text: "a saguaro" },
	{ id: "rune", text: "a two-part rune stone" },
	{ id: "agave", text: "an agave" },
];
export const STYLES = [
	{ id: "pixel", text: "chunky pixel art" },
	{ id: "ink", text: "ink wash" },
];

export function sessionWith(page: Page | null, over: Partial<Session> = {}): Session {
	const s = registerStyles(registerIdeas(newSession("a cactus garden"), IDEAS), STYLES);
	const rounds = page === null ? [] : [{ n: 1, pageId: page.id, startedAt: "2026-10-23T00:00:00Z", readyAt: null }];
	return { ...s, page, rounds, ...over };
}

export function sub(pageId: string, over: Partial<Submission> = {}): Submission {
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

const PAGE_JS = join(import.meta.dir, "..", "src", "page", "assets", "page.js");

export type Opened = {
	window: BrowserWindow;
	document: Document;
	posted: unknown[];
	/** While down, the fake server refuses every request the way a stopped server does. */
	serverDown: boolean;
	submit(): Promise<unknown>;
	close(): Promise<void>;
};

export async function until(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
}

// What the fake server answers a POST /submit with; by default 200 { ok: true }.
export type Answer = (body: unknown) => { status: number; text: string } | null;

/**
 * Loads the rendered page in happy-dom with the real page.js; POST /submit bodies land in `posted`
 * and are answered by `answer` when it returns a response.
 */
export async function openPage(html: string, answer: Answer = () => null): Promise<Opened> {
	const posted: unknown[] = [];
	const control = { down: false };
	const browser = new Browser({
		settings: {
			enableJavaScriptEvaluation: true,
			suppressInsecureJavaScriptEnvironmentWarning: true,
			fetch: {
				interceptor: {
					async beforeAsyncRequest({ request, window }) {
						const path = new URL(request.url).pathname;
						if (control.down && (path === "/page" || path === "/submit")) throw new TypeError("fetch failed");
						const json = (body: unknown, status = 200) =>
							new window.Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
						if (path === "/") return new window.Response(html, { headers: { "content-type": "text/html" } });
						if (path === "/page.js") {
							return new window.Response(readFileSync(PAGE_JS, "utf8"), {
								headers: { "content-type": "text/javascript" },
							});
						}
						if (path === "/page") return json({ pageId: window.document.body.dataset.pageId || null });
						if (path === "/submit" && request.method === "POST") {
							const body = JSON.parse(await request.text()) as unknown;
							posted.push(body);
							const answered = answer(body);
							if (answered !== null) return new window.Response(answered.text, { status: answered.status });
							return json({ ok: true });
						}
						return new window.Response("not found", { status: 404 });
					},
				},
			},
		},
	});
	const page = browser.newPage();
	await page.goto("http://forge.test/");
	const window = page.mainFrame.window;
	const document = window.document;
	await until(() => document.body.dataset.ready === "1", 2000, "page.js to start");
	return {
		window,
		document,
		posted,
		get serverDown() {
			return control.down;
		},
		set serverDown(down: boolean) {
			control.down = down;
		},
		async submit() {
			const before = posted.length;
			const button = document.querySelector('[data-action="submit"]');
			if (button === null) throw new Error("no submit button");
			(button as unknown as { click(): void }).click();
			await until(() => posted.length > before, 2000, "the POST to /submit");
			return posted[posted.length - 1];
		},
		close: () => browser.close(),
	};
}

export function click(document: Document, selector: string): void {
	const el = document.querySelector(selector);
	if (el === null) throw new Error(`nothing matches ${selector}`);
	(el as unknown as { click(): void }).click();
}
