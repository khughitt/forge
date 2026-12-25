import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expectField, isRecord, readJsonLines } from "../store/jsonl";
import { sessionDir } from "./model";

export type SessionEvent = { kind: string; at: string; data?: unknown };

const file = (sessionId: string): string => join(sessionDir(sessionId), "events.jsonl");

export function logEvent(sessionId: string, event: SessionEvent): void {
	mkdirSync(sessionDir(sessionId), { recursive: true });
	appendFileSync(file(sessionId), `${JSON.stringify(event)}\n`);
}

export function readEvents(sessionId: string): SessionEvent[] {
	const path = file(sessionId);
	return readJsonLines(path).map((v, i) => {
		const where = `${path}:${i + 1}`;
		expectField(where, "event", isRecord(v), "an object");
		const e = v as Record<string, unknown>;
		expectField(where, "kind", typeof e.kind === "string", "a string");
		expectField(where, "at", typeof e.at === "string", "a timestamp string");
		return e as unknown as SessionEvent;
	});
}
