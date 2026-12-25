// The local page server for one session. It reads the session from disk on every request, so the
// page always shows what the forgemaster last saved, and records at most one submission per page.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applySubmission } from "../session/cast";
import { logEvent } from "../session/log";
import { loadSession, sessionDir } from "../session/model";
import { writeExclusive } from "../store/atomic";
import { getBlob } from "../store/cas";
import { renderDrawing, renderPage } from "./render";
import { claimServer } from "./server-process";
import { parseSubmission } from "./submission";

export const DEFAULT_PORT = 47770;
export const DEFAULT_IDLE_MS = 2 * 60 * 60 * 1000;

const PAGE_JS = join(import.meta.dir, "assets", "page.js");

export function submissionFile(sessionId: string, pageId: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(pageId)) throw new Error(`invalid page id: ${JSON.stringify(pageId)}`);
	return join(sessionDir(sessionId), "submissions", `${pageId}.json`);
}

const text = (status: number, body: string): Response =>
	new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});

function pageHtml(sessionId: string): string {
	const s = loadSession(sessionId);
	if (s.page === null || existsSync(submissionFile(sessionId, s.page.id))) return renderDrawing(s.page?.id ?? null);
	return renderPage(s);
}

function blob(sha: string): Response {
	if (!/^[0-9a-f]{64}$/.test(sha)) return text(404, "no such blob");
	let bytes: Uint8Array;
	try {
		bytes = getBlob(sha);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return text(404, "no such blob");
		throw e;
	}
	return new Response(bytes, {
		headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" },
	});
}

// Accepted only for the current page, and only once: the file is created exclusively, so of two
// concurrent posts exactly one writes. The server dry-runs the submission against the session and
// refuses (422) one that would not apply; applying it is `forge apply`'s job, not the server's.
async function submit(sessionId: string, req: Request, origins: string[]): Promise<Response> {
	const origin = req.headers.get("origin");
	if (origin !== null && !origins.includes(origin)) return text(403, `cross-origin submission from ${origin}`);
	if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) {
		return text(415, "a submission is sent as application/json");
	}
	let body: unknown;
	try {
		body = JSON.parse(await req.text());
	} catch {
		return text(400, "malformed submission: not JSON");
	}
	let sub: ReturnType<typeof parseSubmission>;
	try {
		sub = parseSubmission(body);
	} catch (e) {
		return text(400, (e as Error).message);
	}
	const session = loadSession(sessionId);
	const page = session.page;
	if (page?.kind === "done") return text(409, "the theme pack is written; there is nothing to submit");
	if (page === null || page.id !== sub.pageId) {
		return text(409, `page ${sub.pageId} is not the current page (${page?.id ?? "none"})`);
	}
	if (existsSync(submissionFile(sessionId, sub.pageId))) return text(409, `page ${sub.pageId} was already submitted`);
	// A submission is written once and never replaced, so one that `forge apply` would refuse is
	// refused here, while the owner can still correct it on the page.
	try {
		applySubmission(session, sub);
	} catch (e) {
		return text(422, (e as Error).message);
	}
	const bytes = new TextEncoder().encode(`${JSON.stringify(sub, null, 2)}\n`);
	if (!writeExclusive(submissionFile(sessionId, sub.pageId), bytes)) {
		return text(409, `page ${sub.pageId} was already submitted`);
	}
	logEvent(sessionId, { kind: "submit", at: new Date().toISOString(), data: { pageId: sub.pageId } });
	return json({ ok: true });
}

export type RunningServer = { port: number; closed: Promise<void>; stop(): Promise<void> };

/**
 * Starts the loopback page server and holds the session's lock until it stops.
 * GET /page polls do not extend the idle deadline.
 */
export function startServer(sessionId: string, opts: { port: number; idleMs: number }): RunningServer {
	loadSession(sessionId);
	const script = readFileSync(PAGE_JS);
	const claim = claimServer(sessionId);
	let hosts: string[] = [];
	let origins: string[] = [];
	let idle: ReturnType<typeof setTimeout> | undefined;
	let stopping: Promise<void> | null = null;
	let closedResolve: () => void = () => {};
	const closed = new Promise<void>((resolve) => {
		closedResolve = resolve;
	});

	async function handle(req: Request): Promise<Response> {
		if (!hosts.includes(req.headers.get("host")?.toLowerCase() ?? "")) return text(403, "invalid Host");
		const { pathname } = new URL(req.url);
		if (req.method !== "GET" || pathname !== "/page") touch();
		if (req.method === "POST" && pathname === "/submit") return submit(sessionId, req, origins);
		if (req.method !== "GET") return text(405, "method not allowed");
		if (pathname === "/") {
			return new Response(pageHtml(sessionId), {
				headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
			});
		}
		if (pathname === "/page") return json({ pageId: loadSession(sessionId).page?.id ?? null });
		if (pathname === "/page.js") {
			return new Response(script, { headers: { "content-type": "text/javascript; charset=utf-8" } });
		}
		if (pathname.startsWith("/blob/")) return blob(pathname.slice("/blob/".length));
		return text(404, "not found");
	}

	let server: ReturnType<typeof Bun.serve>;
	try {
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: opts.port,
			fetch: handle,
			error: (e) => text(500, e.message),
		});
	} catch (e) {
		claim.release();
		throw e;
	}
	const port = server.port as number;
	hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
	origins = hosts.map((host) => `http://${host}`);
	try {
		claim.publish(port);
	} catch (error) {
		void stop();
		throw error;
	}

	function stop(): Promise<void> {
		stopping ??= (async () => {
			clearTimeout(idle);
			try {
				await server.stop(true);
			} finally {
				try {
					claim.release();
				} finally {
					closedResolve();
				}
			}
		})();
		return stopping;
	}

	function touch(): void {
		clearTimeout(idle);
		idle = setTimeout(() => void stop(), opts.idleMs);
	}

	touch();
	return { port, closed, stop };
}

/** Runs the page server until SIGTERM, SIGINT or its idle deadline. */
export async function serveSession(
	sessionId: string,
	opts: { port: number; idleMs: number },
	onReady?: (port: number) => void,
): Promise<void> {
	let running: RunningServer | undefined;
	const onSignal = (): void => void running?.stop();
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);
	try {
		running = startServer(sessionId, opts);
		onReady?.(running.port);
		await running.closed;
	} finally {
		try {
			await running?.stop();
		} finally {
			process.off("SIGTERM", onSignal);
			process.off("SIGINT", onSignal);
		}
	}
}
