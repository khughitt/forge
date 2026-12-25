// `forge wait`: the forgemaster's blocking call. It returns when the owner submits the current
// page, or as soon as the page server is gone so the skill can restart it.
import { existsSync, readFileSync } from "node:fs";
import type { Submission } from "../session/cast";
import { loadSession } from "../session/model";
import { submissionFile } from "./serve";
import { serverOwnsSession } from "./server-process";
import { parseSubmission } from "./submission";

const POLL_MS = 500;

export async function waitForSubmission(
	sessionId: string,
	opts: { timeoutMs: number },
): Promise<Submission | { serverDown: true }> {
	const deadline = Date.now() + opts.timeoutMs;
	for (;;) {
		// Reloaded each poll: the current page changes when the forgemaster draws the next one.
		const page = loadSession(sessionId).page;
		if (page !== null) {
			const file = submissionFile(sessionId, page.id);
			if (existsSync(file)) return parseSubmission(JSON.parse(readFileSync(file, "utf8")));
		}
		if (!serverOwnsSession(sessionId)) return { serverDown: true };
		const left = deadline - Date.now();
		if (left <= 0) throw new Error(`no submission for session ${sessionId} within ${opts.timeoutMs} ms`);
		await Bun.sleep(Math.min(POLL_MS, left));
	}
}
