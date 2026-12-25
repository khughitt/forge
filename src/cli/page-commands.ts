// Commands for serving session pages and applying owner submissions.
import { existsSync } from "node:fs";
import { readRenewals } from "../money/receipts";
import { DEFAULT_IDLE_MS, DEFAULT_PORT, serveSession, submissionFile } from "../page/serve";
import { stopServer } from "../page/server-process";
import { parseSubmission } from "../page/submission";
import { waitForSubmission } from "../page/wait";
import { applySubmission, withRequiredRerolls } from "../session/cast";
import { logEvent } from "../session/log";
import { saveSession } from "../session/model";
import { type Command, integer, parse } from "./command";
import { readJson } from "./inputs";
import { load, notDone, now, withRoundLock } from "./session";
import { renew } from "./spending";

const STOP_GRACE_MS = 5000;
// The longest a Claude Code background command may run.
const DEFAULT_WAIT_MS = 2 * 60 * 60 * 1000;

export const serveCommand: Command = {
	usage: "forge serve <id> [--port 47770] [--idle-ms 7200000]",
	run: async (args, emit) => {
		const { values, id } = parse(args, { port: { type: "string" }, "idle-ms": { type: "string" } });
		const port = integer(values, "port", DEFAULT_PORT, 0);
		const idleMs = integer(values, "idle-ms", DEFAULT_IDLE_MS, 1);
		load(id);
		await serveSession(id, { port, idleMs }, (boundPort) => {
			emit({ url: `http://127.0.0.1:${boundPort}/`, port: boundPort, pid: process.pid });
		});
		return null;
	},
};

export const stopCommand: Command = {
	usage: "forge stop <id>",
	run: async (args) => {
		const { id } = parse(args, {});
		load(id);
		const pid = await stopServer(id, STOP_GRACE_MS);
		if (pid === null) return { stopped: false, reason: `no page server is running for session ${id}` };
		return { stopped: true, pid };
	},
};

function applyCurrentPage(id: string): Promise<Record<string, unknown>> {
	return withRoundLock(id, "a drawing round is running: wait for it to finish before applying a page", () => {
		const s = load(id);
		const page = s.page;
		if (page === null) throw new Error(`session ${id} has no page to apply`);
		notDone(s);
		const file = submissionFile(id, page.id);
		if (!existsSync(file)) throw new Error(`no submission for page ${page.id} yet; run forge wait`);
		const sub = parseSubmission(readJson(file));
		const repeat = s.applied.includes(sub.pageId);
		const { session, next } = applySubmission(s, sub);
		// A repeat changes nothing, writes nothing and draws nothing.
		if (!repeat) {
			// A crash after the renewal and before the save leaves the page unapplied; its rerun
			// finds the renewal by page id and writes no second one.
			const renewed = readRenewals(id).some((r) => r.page === page.id);
			if (page.kind === "limit" && sub.limitUsd !== null && !renewed) renew(id, sub.limitUsd, page.id);
			saveSession(session);
			for (const [key, value] of Object.entries(sub.constraintEdits)) {
				logEvent(id, { kind: "constraint-edit", at: now(), data: { key, value, source: "page" } });
			}
			logEvent(id, { kind: "apply", at: now(), data: { pageId: page.id, next } });
		}
		// The submission as applied, so the skill reads rerollCells, takesFor and stop.
		return { next, submission: withRequiredRerolls(s, page, sub) };
	});
}

export const waitCommand: Command = {
	usage: "forge wait <id> [--timeout-ms 7200000] [--apply]",
	run: async (args) => {
		const { values, id } = parse(args, { "timeout-ms": { type: "string" }, apply: { type: "boolean" } });
		const timeoutMs = integer(values, "timeout-ms", DEFAULT_WAIT_MS, 1);
		load(id);
		const got = await waitForSubmission(id, { timeoutMs });
		if ("serverDown" in got) return { serverDown: true };
		return values.apply === true ? applyCurrentPage(id) : { submission: got };
	},
};

export const applyCommand: Command = {
	usage: "forge apply <id>",
	run: async (args) => {
		const { id } = parse(args, {});
		return applyCurrentPage(id);
	},
};
