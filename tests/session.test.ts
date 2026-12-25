import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Submission, applySubmission, retainedIdeas, stageOf, styleVotes } from "../src/session/cast";
import { logEvent, readEvents } from "../src/session/log";
import {
	type Member,
	type Page,
	type Session,
	loadSession,
	newSession,
	registerIdeas,
	registerStyles,
	saveSession,
	setSpecialization,
} from "../src/session/model";
import { STATE_ORDER } from "../src/state";

let dir: string;
let saved: string | undefined;

beforeEach(() => {
	saved = process.env.FORGE_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "forge-session-"));
	process.env.FORGE_DATA_DIR = dir;
});

afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

function base(): Session {
	let s = newSession("a cactus garden");
	s = registerIdeas(s, [
		{ id: "barrel", text: "barrel cactus in a terracotta pot" },
		{ id: "saguaro", text: "a saguaro" },
		{ id: "rune", text: "a two-part rune stone" },
		{ id: "agave", text: "an agave" },
	]);
	return registerStyles(s, [
		{ id: "pixel", text: "16-bit pixel art" },
		{ id: "ink", text: "ink wash" },
	]);
}

type GridCell = [string, string, Page["cells"][number]["status"]?];

function withGrid(s: Session, pageId: string, cells: GridCell[]): Session {
	const page: Page = {
		id: pageId,
		kind: "grid",
		cells: cells.map(([idea, style, status], i) => ({
			index: i + 1,
			idea,
			style,
			member: null,
			state: null,
			blob: null,
			cut: null,
			beside: null,
			companion: null,
			status: status ?? "ok",
			take: null,
		})),
	};
	const n = s.rounds.length + 1;
	return { ...s, page, rounds: [...s.rounds, { n, pageId, startedAt: "2026-10-23T00:00:00Z", readyAt: null }] };
}

function sub(pageId: string, over: Partial<Submission> = {}): Submission {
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

const sha = (c: string): string => c.repeat(64);

test("a vetoed picked idea stays out of retainedIdeas after save, reload and a later round, while its style votes still count", () => {
	const r1 = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "ink"],
	]);
	const after1 = applySubmission(r1, sub("g1", { picks: [1, 2], vetoes: ["barrel"] })).session;
	expect(retainedIdeas(after1)).toEqual(["saguaro"]);
	saveSession(after1);

	const reloaded = loadSession(after1.id);
	expect(retainedIdeas(reloaded)).toEqual(["saguaro"]);
	const r2 = withGrid(reloaded, "g2", [["barrel", "pixel"]]);
	const { session, next } = applySubmission(r2, sub("g2", { picks: [1] }));
	expect(next).toBe("grid");
	expect(retainedIdeas(session)).toEqual(["saguaro"]);
	expect(session.vetoed).toEqual(["barrel"]);
	expect(styleVotes(session).get("pixel")).toBe(2);
	expect(session.target).toBe(6);
});

test("applySubmission twice with the same pageId changes nothing the second time", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "ink"],
		["agave", "ink"],
	]);
	const submission = sub("g1", { picks: [1, 2, 3], removes: ["agave"], count: 4 });
	const first = applySubmission(s, submission);
	expect(first.session.applied).toEqual(["g1"]);
	const snapshot = structuredClone(first.session);

	const second = applySubmission(first.session, submission);
	expect(second.session).toBe(first.session);
	expect(second.session).toEqual(snapshot);
	expect(second.next).toBe("grid");
	expect(second.session.target).toBe(first.session.target);
	expect(second.session.removed).toEqual(["agave"]);
	expect(second.session.picks).toEqual(first.session.picks);
	expect(styleVotes(second.session)).toEqual(styleVotes(first.session));
	// The input of the first application is untouched.
	expect(s.applied).toEqual([]);
	expect(s.picks).toEqual([]);
});

test("applySubmission rejects a pick of an ambiguous cell that is not in confirmed, and accepts a two-part rune that is", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel", "ok"],
		["saguaro", "pixel", "empty"],
		["agave", "pixel", "failed"],
		["rune", "ink", "ambiguous"],
	]);
	expect(() => applySubmission(s, sub("g1", { picks: [4] }))).toThrow("ambiguous");
	expect(() => applySubmission(s, sub("g1", { picks: [2] }))).toThrow("empty");
	expect(() => applySubmission(s, sub("g1", { picks: [3] }))).toThrow("failed");
	expect(() => applySubmission(s, sub("g1", { picks: [9] }))).toThrow("not on page");
	expect(() => applySubmission(s, sub("g1", { picks: [0] }))).toThrow("not on page");

	const { session } = applySubmission(s, sub("g1", { picks: [1, 4], confirmed: [4] }));
	expect(retainedIdeas(session)).toEqual(["barrel", "rune"]);
	expect(session.picks.map((p) => [p.round, p.cell, p.idea, p.style])).toEqual([
		[1, 1, "barrel", "pixel"],
		[1, 4, "rune", "ink"],
	]);
});

test("a repeated states submission with no rerolls returns pack again and changes nothing", () => {
	const member: Member = {
		idea: "barrel",
		style: "pixel",
		accepted: true,
		sheet: null,
		states: {},
		poses: {},
		marks: {},
		castDrawings: {},
		profile: { states: {}, marks: {} },
	};
	const statesPage: Page = { id: "s1", kind: "states", cells: [] };
	const s: Session = { ...base(), stopped: true, workingStyle: "pixel", members: [member], page: statesPage };
	const first = applySubmission(s, sub("s1"));
	expect(first.next).toBe("profiles");
	expect(first.session.outcomes).toEqual({ s1: "profiles" });
	saveSession(first.session);

	const reloaded = loadSession(s.id);
	const snapshot = structuredClone(reloaded);
	const second = applySubmission(reloaded, sub("s1"));
	expect(second.next).toBe("profiles");
	expect(second.session).toBe(reloaded);
	expect(second.session).toEqual(snapshot);
});

test("ideas, styles and specialization survive save and reload", () => {
	let s = registerIdeas(base(), [{ id: "odd", text: 'a "quoted" <cactus>\nwith a second line, café' }]);
	s = setSpecialization(s, "error: the pot cracks\ndone: a flower opens");
	saveSession(s);
	const back = loadSession(s.id);
	expect(back.ideas).toEqual(s.ideas);
	expect(back.styles).toEqual(s.styles);
	expect(back.specialization).toBe("error: the pot cracks\ndone: a flower opens");
	expect(() => registerIdeas(back, [{ id: "odd", text: "something else" }])).toThrow("odd");
	expect(() => registerStyles(back, [{ id: "ink", text: "charcoal" }])).toThrow("ink");
	expect(registerIdeas(back, [{ id: "barrel", text: "barrel cactus in a terracotta pot" }]).ideas).toEqual(back.ideas);
});

test("choosing take 3 of 6 installs that blob and its take text as the state and leaves the other five states unchanged", () => {
	const states = Object.fromEntries(STATE_ORDER.map((st, i) => [st, sha(String(i))]));
	const poses = Object.fromEntries(STATE_ORDER.map((st) => [st, `${st} pose`]));
	const member: Member = {
		idea: "barrel",
		style: "pixel",
		accepted: true,
		sheet: null,
		states,
		poses,
		marks: {},
		castDrawings: {},
		profile: { states: {}, marks: {} },
	};
	const page: Page = {
		id: "t1",
		kind: "takes",
		cells: [1, 2, 3, 4, 5, 6].map((index) => ({
			index,
			idea: "barrel",
			style: "pixel",
			member: "barrel",
			state: "error",
			blob: sha(`placed ${index}`),
			cut: sha(String.fromCharCode(96 + index)),
			beside: {},
			companion: null,
			status: "ok",
			take: `take ${index}: the pot tips over`,
		})),
	};
	const s: Session = { ...base(), stopped: true, workingStyle: "pixel", members: [member], page };

	const { session, next } = applySubmission(s, sub("t1", { chooseTake: 3 }));
	expect(next).toBe("states");
	const m = session.members[0];
	expect(m?.states.error).toBe(sha("c"));
	expect(m?.poses.error).toBe("take 3: the pot tips over");
	for (const st of STATE_ORDER.filter((x) => x !== "error")) {
		expect(m?.states[st]).toBe(states[st]);
		expect(m?.poses[st]).toBe(poses[st]);
	}
	expect(s.members[0]?.states.error).toBe(sha("4"));

	// Submitting without a choice keeps the current drawing and goes back to the (free) states page.
	const none = applySubmission(s, sub("t1"));
	expect(none.next).toBe("states");
	expect(none.session.members).toEqual(s.members);
	expect(() => applySubmission(s, sub("t1", { chooseTake: 7 }))).toThrow("not on page");
});

test("a limit page records the limit and returns to the stage the session was in", () => {
	const limitPage: Page = { id: "l1", kind: "limit", cells: [] };
	const inGrid = applySubmission({ ...base(), page: limitPage }, sub("l1", { limitUsd: 8 }));
	expect(inGrid.next).toBe("grid");
	expect(inGrid.session.limitUsd).toBe(8);

	const member: Member = {
		idea: "barrel",
		style: "pixel",
		accepted: false,
		sheet: null,
		states: {},
		poses: {},
		marks: {},
		castDrawings: {},
		profile: { states: {}, marks: {} },
	};
	const inCast: Session = { ...base(), stopped: true, workingStyle: "pixel", members: [member], page: limitPage };
	expect(applySubmission(inCast, sub("l1", { limitUsd: 8 })).next).toBe("cast");
	const inStates: Session = { ...inCast, target: 1, members: [{ ...member, accepted: true }] };
	expect(applySubmission(inStates, sub("l1", { limitUsd: 8 })).next).toBe("states");
	// All accepted but short of the target (a count raised after the cast) is still the cast stage.
	expect(applySubmission({ ...inStates, target: 2 }, sub("l1", { limitUsd: 8 })).next).toBe("cast");

	const statesPage: Page = { id: "s1", kind: "states", cells: [] };
	const st: Session = { ...inStates, page: statesPage };
	expect(applySubmission(st, sub("s1", { rerollCells: [{ member: "barrel", state: "done" }] })).next).toBe("states");
	expect(applySubmission(st, sub("s1", { takesFor: { member: "barrel", state: "error" } })).next).toBe("takes");
	const edited = applySubmission(st, sub("s1", { constraintEdits: { facePolicy: "no faces" } }));
	expect(edited.next).toBe("states");
	expect(edited.session.constraints).toEqual({ theme: "", style: "", facePolicy: "no faces", ideas: "" });
});

test("saveSession then loadSession round-trips", () => {
	let s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "ink", "ambiguous"],
	]);
	s = applySubmission(s, sub("g1", { picks: [1, 2], confirmed: [2], stop: true, limitUsd: 5 })).session;
	s = { ...s, members: s.members.map((m) => ({ ...m, states: { idle: sha("e") }, poses: { idle: "idle pose" } })) };
	saveSession(s);
	expect(existsSync(join(dir, "sessions", s.id, "session.json"))).toBe(true);
	expect(loadSession(s.id)).toEqual(s);
	expect(() => loadSession("../escape")).toThrow("session id");
});

test("logEvent appends events that readEvents returns in order", () => {
	const s = base();
	expect(readEvents(s.id)).toEqual([]);
	logEvent(s.id, { kind: "idea", at: "2026-10-23T00:00:00.000Z" });
	logEvent(s.id, { kind: "submit", at: "2026-10-23T00:01:00.000Z", data: { pageId: "g1", note: 'a "q"\n' } });
	expect(readEvents(s.id)).toEqual([
		{ kind: "idea", at: "2026-10-23T00:00:00.000Z" },
		{ kind: "submit", at: "2026-10-23T00:01:00.000Z", data: { pageId: "g1", note: 'a "q"\n' } },
	]);
	expect(existsSync(join(dir, "sessions", s.id, "events.jsonl"))).toBe(true);
});

// A session file as written before close-up profiles: no statesAccepted, no adopted, no profile
// on any member. One accepted member holds six states; the page is a states page.
function preProfileFile(applied: boolean): string {
	const s = newSession("an older theme") as unknown as Record<string, unknown>;
	const id = s.id as string;
	const page = { id: "p-states", kind: "states", cells: [] };
	const states = Object.fromEntries(STATE_ORDER.map((st) => [st, "0".repeat(64)]));
	const member = {
		idea: "barrel",
		style: "pixel",
		accepted: true,
		sheet: "1".repeat(64),
		states,
		poses: {},
		marks: {},
		castDrawings: {},
	};
	const old = {
		...s,
		stopped: true,
		target: 1,
		workingStyle: "pixel",
		members: [member],
		page,
		applied: applied ? ["p-states"] : [],
		outcomes: applied ? { "p-states": "pack" } : {},
	};
	for (const key of ["statesAccepted", "adopted"]) Reflect.deleteProperty(old, key);
	mkdirSync(join(dir, "sessions", id), { recursive: true });
	writeFileSync(join(dir, "sessions", id, "session.json"), JSON.stringify(old));
	return id;
}

test("a session saved before profiles, with accepted states and no pack, loads at the profiles stage", () => {
	const s = loadSession(preProfileFile(true));
	expect(s.statesAccepted).toBe(true);
	expect(s.adopted).toBeNull();
	expect(s.packDir).toBeNull();
	expect(s.members[0]?.profile).toEqual({ states: {}, marks: {} });
	expect(stageOf(s)).toBe("profiles");
	saveSession(s);
	expect(loadSession(s.id)).toEqual(s);
});

test("a session saved before profiles whose states page is unanswered stays in the states stage", () => {
	const s = loadSession(preProfileFile(false));
	expect(s.statesAccepted).toBe(false);
	expect(s.members[0]?.profile).toEqual({ states: {}, marks: {} });
	expect(stageOf(s)).toBe("states");
});
