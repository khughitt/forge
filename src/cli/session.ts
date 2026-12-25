// Session lookup, stage checks and phase events shared by commands.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stageOf } from "../session/cast";
import { logEvent, readEvents } from "../session/log";
import { type Session, loadSession, sessionDir } from "../session/model";
import { tryLock } from "../store/lock";

export const now = (): string => new Date().toISOString();

export function load(id: string): Session {
	if (!existsSync(join(sessionDir(id), "session.json"))) throw new Error(`no session ${id}`);
	return loadSession(id);
}

// Holds an exclusive per-session lock across commands that load, draw and save session.json, so a
// chat edit or another mutating command cannot race a running drawing round and lose its write.
export async function withRoundLock<T>(id: string, busy: string, fn: () => Promise<T> | T): Promise<T> {
	const dir = sessionDir(id);
	if (!existsSync(join(dir, "session.json"))) throw new Error(`no session ${id}`);
	const release = tryLock(join(dir, "round.lock"));
	if (release === null) throw new Error(busy);
	try {
		return await fn();
	} finally {
		release();
	}
}

export function notDone(s: Session): void {
	if (s.page?.kind === "done") throw new Error(`the theme pack is already written to ${s.packDir}`);
}

// A drawing command never draws over a page the owner has not answered, so a skill that
// loses its place cannot pay twice. A limit page is superseded by `forge limit`; done is terminal.
export function answered(s: Session): void {
	const page = s.page;
	if (page === null || page.kind === "limit" || page.kind === "done" || s.applied.includes(page.id)) return;
	throw new Error(`the ${page.kind} page ${page.id} is unanswered; run forge wait and forge apply before drawing`);
}

// The owner's open page holds its own constraint list, and what they submit from it was decided
// before any later edit. So a constraint given in chat waits until that page is applied. A limit or
// credit page has no such list and stops a round, so an edit can be made there.
export function betweenPages(s: Session): void {
	const page = s.page;
	if (page === null || page.kind === "limit" || page.kind === "credit") return;
	if (s.applied.includes(page.id)) return;
	throw new Error(
		`the ${page.kind} page is open: ask the owner to make the change on it (Constraints or Count) and submit, or set it after forge apply`,
	);
}

// Picking and the cast are closed once the states are accepted (or the session was adopted from a
// pack): drawing a grid or a cast there would pay for work the session has no stage for.
export function earlierStage(s: Session, command: string): void {
	if (stageOf(s) === "profiles") {
		throw new Error(`${command} is closed: the states are accepted and the session is in its profiles stage`);
	}
}

// The close-up commands need accepted states and an unpacked session. A packed session's close-ups
// are drawn by adopting its pack.
export function inProfilesStage(s: Session, command: string): void {
	if (s.page?.kind === "done") {
		throw new Error(`the theme pack is already written to ${s.packDir}: adopt it with forge adopt --pack ${s.packDir}`);
	}
	const stage = stageOf(s);
	if (stage !== "profiles") {
		throw new Error(`${command} needs accepted states; the session is in its ${stage} stage`);
	}
}

export function logPhaseOnce(id: string, phase: "rounds" | "pack"): void {
	const seen = readEvents(id).some((e) => e.kind === "phase" && (e.data as { phase?: unknown })?.phase === phase);
	if (!seen) logEvent(id, { kind: "phase", at: now(), data: { phase } });
}
