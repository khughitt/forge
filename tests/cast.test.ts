import { expect, test } from "bun:test";
import {
	type Submission,
	addFillIns,
	applyPicks,
	applySubmission,
	editConstraints,
	remaining,
	remove,
	replaceMembers,
	retainedIdeas,
	runnerUpStyle,
	setTarget,
	setWorkingStyle,
	stageOf,
	stopPicking,
	styleOpen,
	styleVotes,
	veto,
	withRequiredRerolls,
	workingStyle,
} from "../src/session/cast";
import {
	type Member,
	type Page,
	type PageCell,
	type Pick,
	type Session,
	type StateMark,
	newSession,
	registerIdeas,
	registerStyles,
} from "../src/session/model";
import { STATE_ORDER, type State } from "../src/state";

const IDEAS = ["barrel", "saguaro", "prickly", "agave", "aloe", "echeveria", "jade", "haworthia", "lithops"];
const STYLES = ["pixel", "ink", "clay"];

function base(): Session {
	let s = newSession("a cactus garden");
	s = registerIdeas(
		s,
		IDEAS.map((id) => ({ id, text: `${id} in a terracotta pot` })),
	);
	return registerStyles(
		s,
		STYLES.map((id) => ({ id, text: `${id} style` })),
	);
}

let clock = 0;
function pick(idea: string, style: string): Pick {
	clock += 1;
	return { round: 1, cell: clock, idea, style, at: new Date(Date.UTC(2026, 9, 23, 0, 0, clock)).toISOString() };
}

function withGrid(s: Session, pageId: string, cells: [string, string][]): Session {
	const page: Page = {
		id: pageId,
		kind: "grid",
		cells: cells.map(([idea, style], i) => ({
			index: i + 1,
			idea,
			style,
			member: null,
			state: null,
			blob: null,
			cut: null,
			beside: null,
			companion: null,
			status: "ok",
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

// Every member holds a usable working-style cast drawing, as a drawn cast page leaves it.
function drawn(s: Session): Session {
	const style = s.workingStyle as string;
	return {
		...s,
		members: s.members.map((m) => ({
			...m,
			castDrawings: { ...m.castDrawings, [style]: { blob: `blob-${m.idea}`, status: "ok" } },
		})),
	};
}

test("the same idea picked in two styles is one member and two style votes", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["barrel", "ink"],
	]);
	const { session, next } = applySubmission(s, sub("g1", { picks: [1, 2], stop: true }));
	expect(next).toBe("cast");
	expect(retainedIdeas(session)).toEqual(["barrel"]);
	expect(session.members.map((m) => m.idea)).toEqual(["barrel"]);
	expect(styleVotes(session)).toEqual(
		new Map([
			["pixel", 1],
			["ink", 1],
		]),
	);
});

test("two different cactus ideas are two members", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "pixel"],
	]);
	const { session } = applySubmission(s, sub("g1", { picks: [1, 2], stop: true }));
	expect(session.members.map((m) => m.idea)).toEqual(["barrel", "saguaro"]);
	expect(session.members.every((m) => m.style === "pixel" && !m.accepted)).toBe(true);
	expect(session.workingStyle).toBe("pixel");
});

test("working style is the most-voted, ties to the most recent pick", () => {
	const most = applyPicks(base(), [pick("barrel", "pixel"), pick("saguaro", "ink"), pick("agave", "pixel")]);
	expect(workingStyle(most, "clay")).toBe("pixel");
	expect(runnerUpStyle(most)).toBe("ink");

	const tied = applyPicks(base(), [pick("barrel", "pixel"), pick("saguaro", "ink")]);
	expect(workingStyle(tied, "clay")).toBe("ink");
	expect(runnerUpStyle(tied)).toBe("pixel");
});

test("with no picks the working style is the forgemaster's choice", () => {
	const s = base();
	expect(workingStyle(s, "clay")).toBe("clay");
	expect(runnerUpStyle(s)).toBeNull();

	const { session, next } = applySubmission(withGrid(s, "g1", [["barrel", "pixel"]]), sub("g1", { stop: true }));
	expect(next).toBe("cast");
	expect(session.workingStyle).toBeNull();
	expect(session.members).toEqual([]);
});

test("eight picked ideas raise a target of six to eight", () => {
	const s = base();
	expect(s.target).toBe(6);
	const picked = applyPicks(
		s,
		IDEAS.slice(0, 8).map((i) => pick(i, "pixel")),
	);
	expect(retainedIdeas(picked)).toHaveLength(8);
	expect(picked.target).toBe(8);
	expect(remaining(picked)).toBe(0);
	// A repeat pick of a retained idea adds no member and leaves the target alone.
	expect(applyPicks(picked, [pick("barrel", "ink")]).target).toBe(8);
});

test("veto keeps the target and drops the member", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "pixel"],
		["agave", "pixel"],
	]);
	const stopped = applySubmission(s, sub("g1", { picks: [1, 2, 3], stop: true })).session;
	const vetoed = veto(stopped, "saguaro");
	expect(vetoed.target).toBe(6);
	expect(vetoed.members.map((m) => m.idea)).toEqual(["barrel", "agave"]);
	expect(vetoed.vetoed).toEqual(["saguaro"]);
	expect(remaining(vetoed)).toBe(4);
	expect(stopped.members).toHaveLength(3);
});

test("remove drops the member, keeps it out of retainedIdeas after a later pick of the same idea, and lowers the target", () => {
	const r1 = applyPicks(base(), [pick("barrel", "pixel"), pick("saguaro", "ink")]);
	const removed = remove(r1, "barrel");
	expect(removed.target).toBe(5);
	expect(removed.removed).toEqual(["barrel"]);
	expect(retainedIdeas(removed)).toEqual(["saguaro"]);

	const r2 = withGrid(removed, "g2", [["barrel", "clay"]]);
	const { session } = applySubmission(r2, sub("g2", { picks: [1], stop: true }));
	expect(retainedIdeas(session)).toEqual(["saguaro"]);
	expect(session.members.map((m) => m.idea)).toEqual(["saguaro"]);
	expect(session.target).toBe(5);
	expect(styleVotes(session).get("clay")).toBe(1);
});

test("setTarget below the cast size reports the removals needed and changes nothing else", () => {
	const s = applyPicks(
		base(),
		IDEAS.slice(0, 4).map((i) => pick(i, "pixel")),
	);
	const before = structuredClone(s);
	const { session, removalsNeeded } = setTarget(s, 2);
	expect(removalsNeeded).toBe(2);
	expect(session.target).toBe(2);
	expect({ ...session, target: s.target }).toEqual(before);
	expect(s).toEqual(before);
	expect(setTarget(s, 7).removalsNeeded).toBe(0);
	expect(() => setTarget(s, 0)).toThrow("target");
});

test("a cast page that changes nothing with a full cast accepts every member and moves to states", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "ink"],
		["agave", "pixel"],
	]);
	let cast = applySubmission(s, sub("g1", { picks: [1, 2, 3], stop: true, count: 4 })).session;
	expect(cast.workingStyle).toBe("pixel");
	cast = addFillIns(cast, [{ id: "moon", text: "a moon cactus" }]);
	expect(cast.members.map((m) => [m.idea, m.style])).toEqual([
		["barrel", "pixel"],
		["saguaro", "pixel"],
		["agave", "pixel"],
		["moon", "pixel"],
	]);
	expect(() => addFillIns(cast, [{ id: "lithops", text: "lithops in a terracotta pot" }])).toThrow("remaining");

	cast = drawn(cast);
	const castPage: Page = { id: "c1", kind: "cast", cells: [] };
	const vetoRound = applySubmission({ ...cast, page: castPage }, sub("c1", { vetoes: ["moon"] }));
	expect(vetoRound.next).toBe("cast");
	expect(remaining(vetoRound.session)).toBe(1);

	const switched = applySubmission({ ...cast, page: castPage }, sub("c1", { switchStyle: true }));
	expect(switched.next).toBe("cast");
	expect(switched.session.workingStyle).toBe("ink");
	expect(switched.session.members.every((m) => m.style === "ink" && !m.accepted)).toBe(true);

	const accepted = applySubmission({ ...cast, page: castPage }, sub("c1"));
	expect(accepted.next).toBe("states");
	expect(accepted.session.members.every((m) => m.accepted)).toBe(true);
});

test("raising the count on a states page routes to cast and keeps accepted members accepted", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "pixel"],
	]);
	const cast = drawn(applySubmission(s, sub("g1", { picks: [1, 2], stop: true, count: 2 })).session);
	const accepted = applySubmission({ ...cast, page: { id: "c1", kind: "cast", cells: [] } }, sub("c1"));
	expect(accepted.next).toBe("states");

	const statesPage: Page = { id: "s1", kind: "states", cells: [] };
	const inStates: Session = { ...accepted.session, page: statesPage };
	const unchanged = applySubmission(inStates, sub("s1", { count: 2 }));
	expect(unchanged.next).toBe("profiles");
	expect(unchanged.session.statesAccepted).toBe(true);
	expect(stageOf(unchanged.session)).toBe("profiles");

	const raised = applySubmission(inStates, sub("s1", { count: 3 }));
	expect(raised.next).toBe("cast");
	expect(raised.session.target).toBe(3);
	expect(raised.session.members.map((m) => [m.idea, m.accepted])).toEqual([
		["barrel", true],
		["saguaro", true],
	]);
	expect(remaining(raised.session)).toBe(1);

	const takesPage: Page = { id: "t1", kind: "takes", cells: [] };
	expect(applySubmission({ ...inStates, page: takesPage }, sub("t1", { count: 1 })).next).toBe("cast");
	const limitPage: Page = { id: "l1", kind: "limit", cells: [] };
	expect(() => applySubmission({ ...inStates, page: limitPage }, sub("l1", { count: 3, limitUsd: 5 }))).toThrow(
		"count on a limit page",
	);
});

test("lowering the count and removing on later pages ends with the target equal to the cast", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "pixel"],
		["agave", "pixel"],
		["aloe", "pixel"],
	]);
	const cast = applySubmission(s, sub("g1", { picks: [1, 2, 3, 4], stop: true, count: 4 })).session;
	const page = (id: string): Page => ({ id, kind: "cast", cells: [] });

	const lowered = applySubmission({ ...cast, page: page("c1") }, sub("c1", { count: 2 }));
	expect(lowered.next).toBe("cast");
	expect(lowered.session.target).toBe(2);

	const one = applySubmission({ ...lowered.session, page: page("c2") }, sub("c2", { removes: ["barrel"] }));
	expect(one.next).toBe("cast");
	expect(one.session.target).toBe(2);
	expect(one.session.members.map((m) => m.idea)).toEqual(["saguaro", "agave", "aloe"]);

	const two = applySubmission({ ...one.session, page: page("c3") }, sub("c3", { removes: ["saguaro"] }));
	expect(two.session.target).toBe(2);
	expect(two.session.members.map((m) => m.idea)).toEqual(["agave", "aloe"]);
	expect(stageOf(two.session)).toBe("cast");

	const done = applySubmission({ ...drawn(two.session), page: page("c4") }, sub("c4"));
	expect(done.next).toBe("states");
	expect(done.session.target).toBe(done.session.members.length);
});

test("remove after stop drops the member and lowers the target, never below 1", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "pixel"],
	]);
	const cast = applySubmission(s, sub("g1", { picks: [1, 2], stop: true, count: 2 })).session;
	const removed = remove(cast, "barrel");
	expect(removed.members.map((m) => m.idea)).toEqual(["saguaro"]);
	expect(removed.removed).toEqual(["barrel"]);
	expect(removed.target).toBe(1);
	expect(() => remove(removed, "saguaro")).toThrow("below 1");
});

test("with no votes the forgemaster's alternative is the runner-up and Switch adopts it", () => {
	const s = withGrid(base(), "g1", [["barrel", "pixel"]]);
	const stopped = applySubmission(s, sub("g1", { stop: true, count: 2 })).session;
	expect(() => setWorkingStyle(stopped, "clay", "clay")).toThrow("alternative");
	let cast = setWorkingStyle(stopped, "clay", "ink");
	expect(cast.workingStyle).toBe("clay");
	expect(cast.alternativeStyle).toBe("ink");
	expect(runnerUpStyle(cast)).toBe("ink");
	cast = addFillIns(cast, [
		{ id: "moon", text: "a moon cactus" },
		{ id: "star", text: "a star cactus" },
	]);

	const { session, next } = applySubmission(
		{ ...cast, page: { id: "c1", kind: "cast", cells: [] } },
		sub("c1", { switchStyle: true }),
	);
	expect(next).toBe("cast");
	expect(session.workingStyle).toBe("ink");
	expect(session.alternativeStyle).toBe("clay");
	expect(runnerUpStyle(session)).toBe("clay");
	expect(session.members.map((m) => [m.idea, m.style, m.accepted])).toEqual([
		["moon", "ink", false],
		["star", "ink", false],
	]);
});

test("a states page submission rerolls every empty, failed and unconfirmed ambiguous or stray cell; a kept one is accepted", () => {
	const s = withGrid(base(), "g1", [["barrel", "pixel"]]);
	const cast = drawn(applySubmission(s, sub("g1", { picks: [1], stop: true, count: 1 })).session);
	const accepted = applySubmission({ ...cast, page: { id: "c1", kind: "cast", cells: [] } }, sub("c1")).session;
	// The marks live on the member; the page shows them.
	const inState = (marks: Record<State, StateMark>): Session => {
		const states: Partial<Record<State, string>> = {};
		for (const [st, mark] of Object.entries(marks)) if (mark !== "empty") states[st as State] = `cut-${st}`;
		const page: Page = {
			id: "s1",
			kind: "states",
			cells: Object.entries(marks).map(([state, mark], i) => ({
				index: i + 1,
				idea: "barrel",
				style: "pixel",
				member: "barrel",
				state: state as State,
				blob: null,
				cut: states[state as State] ?? null,
				beside: null,
				companion: null,
				status: mark === "kept" ? "ok" : mark,
				take: null,
			})),
		};
		return { ...accepted, members: accepted.members.map((m) => ({ ...m, states, marks })), page };
	};
	const owedMarks: Record<State, StateMark> = {
		idle: "ok",
		working: "empty",
		"needs-input": "failed",
		"needs-approval": "stray",
		error: "ambiguous",
		done: "ok",
	};
	const inStates = inState(owedMarks);
	const page = inStates.page as Page;
	const owner = sub("s1", { confirmed: [5], rerollCells: [{ member: "barrel", state: "done" }] });
	const effective = withRequiredRerolls(inStates, page, owner);
	expect(effective.rerollCells).toEqual([
		{ member: "barrel", state: "done" },
		{ member: "barrel", state: "working" },
		{ member: "barrel", state: "needs-input" },
		{ member: "barrel", state: "needs-approval" },
	]);
	const applied = applySubmission(inStates, owner);
	expect(applied.next).toBe("states");
	// Keep as one is remembered on the member; the unkept one stays stray.
	expect(applied.session.members[0]?.marks.error).toBe("kept");
	expect(applied.session.members[0]?.marks["needs-approval"]).toBe("stray");
	// Nothing marked by the owner still rerolls the cells that cannot be accepted.
	expect(applySubmission(inStates, sub("s1", { confirmed: [5] })).next).toBe("states");

	const fine = inState({ ...owedMarks, working: "ok", "needs-input": "ok", error: "kept" });
	const kept = applySubmission(fine, sub("s1", { confirmed: [4] }));
	expect(kept.next).toBe("profiles");
	expect(kept.session.members[0]?.marks["needs-approval"]).toBe("kept");
	expect(withRequiredRerolls(fine, fine.page as Page, sub("s1", { confirmed: [4] })).rerollCells).toEqual([]);
	// A kept cell is not asked again; an unconfirmed stray one still is.
	expect(withRequiredRerolls(fine, fine.page as Page, sub("s1")).rerollCells).toEqual([
		{ member: "barrel", state: "needs-approval" },
	]);
	// Owed cells are rerolled before more takes of a cell; with none owed, the takes go ahead.
	const takesFor = { member: "barrel", state: "idle" as State };
	expect(applySubmission(inStates, sub("s1", { confirmed: [5], takesFor })).next).toBe("states");
	expect(applySubmission(fine, sub("s1", { confirmed: [4], takesFor })).next).toBe("takes");
});

// A cast page whose working-style cells are drawn as given. An ok or ambiguous drawing is
// held by its member (as runCastRound records it); a failed or empty one leaves the member without one.
type Drawing = "ok" | "empty" | "failed" | "ambiguous";

function castWith(drawings: Record<string, Drawing>): Session {
	const ideas = Object.keys(drawings);
	const s = withGrid(
		base(),
		"g1",
		ideas.map((idea) => [idea, "pixel"]),
	);
	const stopped = applySubmission(
		s,
		sub("g1", { picks: ideas.map((_, i) => i + 1), stop: true, count: ideas.length }),
	).session;
	const held = (d: Drawing): boolean => d === "ok" || d === "ambiguous";
	const page: Page = {
		id: "c1",
		kind: "cast",
		cells: ideas.map((idea, i) => {
			const d = drawings[idea] as Drawing;
			return {
				index: i + 1,
				idea,
				style: "pixel",
				member: idea,
				state: null,
				blob: held(d) ? `blob-${idea}` : null,
				cut: null,
				beside: null,
				companion: null,
				status: d,
				take: null,
			};
		}),
	};
	return {
		...stopped,
		page,
		members: stopped.members.map((m) => {
			const d = drawings[m.idea] as Drawing;
			return d === "ok" || d === "ambiguous"
				? { ...m, castDrawings: { pixel: { blob: `blob-${m.idea}`, status: d } } }
				: m;
		}),
	};
}

for (const status of ["failed", "empty", "ambiguous"] as const) {
	test(`a cast submitted with nothing marked rerolls a member whose working-style drawing is ${status}`, () => {
		const s = castWith({ barrel: "ok", saguaro: status, agave: "ok" });
		const { session, next } = applySubmission(s, sub("c1"));
		expect(next).toBe("cast");
		expect(session.members.map((m) => [m.idea, m.accepted])).toEqual([
			["barrel", false],
			["saguaro", false],
			["agave", false],
		]);
		// Only that member's working-style drawing is dropped, so the next cast round redraws only it.
		expect(session.members.map((m) => m.castDrawings)).toEqual([
			{ pixel: { blob: "blob-barrel", status: "ok" } },
			{},
			{ pixel: { blob: "blob-agave", status: "ok" } },
		]);
		expect(stageOf(session)).toBe("cast");
	});
}

test("a cast submitted with nothing marked rerolls a member that holds no working-style drawing", () => {
	const s = castWith({ barrel: "ok", saguaro: "ok" });
	const missing = { ...s, members: s.members.map((m) => (m.idea === "saguaro" ? { ...m, castDrawings: {} } : m)) };
	const { session, next } = applySubmission(missing, sub("c1"));
	expect(next).toBe("cast");
	expect(session.members.some((m) => m.accepted)).toBe(false);
	// The other member keeps its drawing, so the next cast round redraws only the missing one.
	expect(session.members.map((m) => m.castDrawings)).toEqual([{ pixel: { blob: "blob-barrel", status: "ok" } }, {}]);
});

test("an ambiguous cast drawing kept as one is accepted and recorded as kept", () => {
	const s = castWith({ barrel: "ok", saguaro: "ambiguous" });
	const { session, next } = applySubmission(s, sub("c1", { confirmed: [2] }));
	expect(next).toBe("states");
	expect(session.members.every((m) => m.accepted)).toBe(true);
	expect(session.members[1]?.castDrawings.pixel).toEqual({ blob: "blob-saguaro", status: "kept" });

	// Kept is recorded even when the same submission sends the cast round again; it is not asked twice.
	const vetoed = applySubmission(s, sub("c1", { confirmed: [2], vetoes: ["barrel"] }));
	expect(vetoed.next).toBe("cast");
	expect(vetoed.session.members.map((m) => [m.idea, m.castDrawings.pixel?.status])).toEqual([["saguaro", "kept"]]);
	const kept: Session = { ...vetoed.session, target: 1, page: { ...(s.page as Page), id: "c2" } };
	expect(applySubmission(kept, sub("c2")).next).toBe("states");
});

test("a confirmed cell that is not an ambiguous working-style drawing changes nothing", () => {
	const s = castWith({ barrel: "ok", saguaro: "failed" });
	const { session, next } = applySubmission(s, sub("c1", { confirmed: [1, 2] }));
	expect(next).toBe("cast");
	expect(session.members[0]?.castDrawings.pixel).toEqual({ blob: "blob-barrel", status: "ok" });
	expect(session.members[1]?.castDrawings).toEqual({});
});

// One accepted member on a states page, every state drawn and marked as given.
function statesWith(marks: Partial<Record<State, StateMark>>, pending: Session["pending"]): Session {
	const s = withGrid(base(), "g1", [["barrel", "pixel"]]);
	const cast = drawn(applySubmission(s, sub("g1", { picks: [1], stop: true, count: 1 })).session);
	const accepted = applySubmission({ ...cast, page: { id: "c1", kind: "cast", cells: [] } }, sub("c1")).session;
	const states = Object.fromEntries(STATE_ORDER.map((st) => [st, `cut-${st}`]));
	const page: Page = {
		id: "s1",
		kind: "states",
		cells: STATE_ORDER.map((state, i) => ({
			index: i + 1,
			idea: "barrel",
			style: "pixel",
			member: "barrel",
			state,
			blob: `blob-${state}`,
			cut: `cut-${state}`,
			beside: null,
			companion: null,
			status: marks[state] === "ambiguous" ? "ambiguous" : "ok",
			take: null,
		})),
	};
	return { ...accepted, members: accepted.members.map((m) => ({ ...m, states, marks })), page, pending };
}

test("a state awaiting a pending redraw is owed on a states page and cannot be kept as one", () => {
	const pending: Session["pending"] = { kind: "states", cells: [{ member: "barrel", state: "error" }], sheets: [] };
	const s = statesWith({ error: "ambiguous" }, pending);
	expect(withRequiredRerolls(s, s.page as Page, sub("s1", { confirmed: [5] })).rerollCells).toEqual([
		{ member: "barrel", state: "error" },
	]);
	const applied = applySubmission(s, sub("s1", { confirmed: [5] }));
	expect(applied.next).toBe("states");
	expect(applied.session.members[0]?.marks.error).toBe("ambiguous");
	expect(applied.session.pending).toEqual(pending);

	// A pending whole sheet owes all six of that member's states.
	const resheet = statesWith({}, { kind: "states", cells: [], sheets: ["barrel"] });
	expect(withRequiredRerolls(resheet, resheet.page as Page, sub("s1")).rerollCells).toEqual(
		STATE_ORDER.map((state) => ({ member: "barrel", state })),
	);
	// Nothing pending: the states are accepted and the close-ups come next.
	expect(applySubmission(statesWith({}, null), sub("s1")).next).toBe("profiles");
});

test("a limit page routes to the pending request's command, else to the stage", () => {
	const limit = (s: Session): Session => ({ ...s, page: { id: "l1", kind: "limit", cells: [] } });
	const takes: Session["pending"] = { kind: "takes", member: "barrel", state: "error", takes: ["a", "b"] };
	expect(applySubmission(limit(statesWith({}, takes)), sub("l1", { limitUsd: 5 })).next).toBe("takes");
	const states: Session["pending"] = { kind: "states", cells: [{ member: "barrel", state: "done" }], sheets: [] };
	expect(applySubmission(limit(statesWith({}, states)), sub("l1", { limitUsd: 5 })).next).toBe("states");
	expect(applySubmission(limit(statesWith({}, null)), sub("l1", { limitUsd: 5 })).next).toBe("states");
	// Back in the cast stage (a raised count), the cast comes first; the pending request waits for states.
	const raised = { ...limit(statesWith({}, states)), target: 2 };
	expect(applySubmission(raised, sub("l1", { limitUsd: 5 })).next).toBe("cast");
});

test("a states page routes an undrawn takes request back to takes", () => {
	const pending: Session["pending"] = { kind: "takes", member: "barrel", state: "error", takes: ["a", "b"] };
	const applied = applySubmission(statesWith({}, pending), sub("s1"));
	expect(applied.next).toBe("takes");
	expect(applied.session.pending).toEqual(pending);
});

test("a states count change refuses rerolls and takes before applying anything", () => {
	const s = statesWith({}, null);
	const before = structuredClone(s);
	for (const request of [
		{ rerollCells: [{ member: "barrel", state: "done" as State }] },
		{ takesFor: { member: "barrel", state: "error" as State } },
	]) {
		expect(() => applySubmission(s, sub("s1", { count: 2, ...request }))).toThrow(/count.*separately/i);
		expect(s).toEqual(before);
		// Sending the existing count does not discard the request or require a cast round.
		expect(applySubmission(s, sub("s1", { count: 1, ...request })).next).toBe(
			"takesFor" in request ? "takes" : "states",
		);
	}
	const awaiting = statesWith({}, { kind: "states", cells: [{ member: "barrel", state: "error" }], sheets: [] });
	expect(() => applySubmission(awaiting, sub("s1", { count: 2 }))).toThrow(/count.*separately/i);
	expect(applySubmission(s, sub("s1", { count: 2 })).next).toBe("cast");
});

test("a vetoed or removed member's pending requests go with it", () => {
	const s = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "pixel"],
	]);
	const cast = applySubmission(s, sub("g1", { picks: [1, 2], stop: true, count: 2 })).session;
	const states: Session = {
		...cast,
		pending: {
			kind: "states",
			cells: [
				{ member: "barrel", state: "done" },
				{ member: "saguaro", state: "idle" },
			],
			sheets: ["barrel"],
		},
	};
	expect(veto(states, "barrel").pending).toEqual({
		kind: "states",
		cells: [{ member: "saguaro", state: "idle" }],
		sheets: [],
	});
	expect(remove(veto(states, "barrel"), "saguaro").pending).toBeNull();
	const takes: Session = { ...cast, pending: { kind: "takes", member: "saguaro", state: "error", takes: ["a", "b"] } };
	expect(remove(takes, "barrel").pending).toEqual(takes.pending);
	expect(veto(takes, "saguaro").pending).toBeNull();
});

// One accepted member whose states are accepted, on a profiles page. A close-up marked empty or
// failed holds no picture; the others hold one.
function profilesWith(marks: Partial<Record<State, StateMark>>, pending: Session["pending"] = null): Session {
	const accepted = applySubmission(statesWith({}, null), sub("s1")).session;
	const held = STATE_ORDER.filter((st) => marks[st] !== "empty" && marks[st] !== "failed");
	const profile = { states: Object.fromEntries(held.map((st) => [st, `close-${st}`])), marks };
	const page: Page = {
		id: "p1",
		kind: "profiles",
		cells: STATE_ORDER.map((state, i) => {
			const mark = marks[state] ?? "ok";
			return {
				index: i + 1,
				idea: "barrel",
				style: "pixel",
				member: "barrel",
				state,
				blob: held.includes(state) ? `shown-${state}` : null,
				cut: held.includes(state) ? `close-${state}` : null,
				beside: null,
				companion: `blob-${state}`,
				status: mark === "kept" ? "ok" : mark,
				take: null,
			};
		}),
	};
	return { ...accepted, members: accepted.members.map((m): Member => ({ ...m, profile })), page, pending };
}

test("accepting the states moves to the profiles stage", () => {
	const { session, next } = applySubmission(statesWith({}, null), sub("s1"));
	expect(next).toBe("profiles");
	expect(session.statesAccepted).toBe(true);
	expect(session.outcomes.s1).toBe("profiles");
});

test("a profiles page with six usable close-ups and nothing marked leads to the pack", () => {
	const { session, next } = applySubmission(profilesWith({}), sub("p1"));
	expect(next).toBe("pack");
	expect(session.outcomes.p1).toBe("pack");
});

test("an empty close-up is rerolled, and an unclear one unless it is kept as one", () => {
	const s = profilesWith({ error: "empty", done: "ambiguous" });
	const required = withRequiredRerolls(s, s.page as Page, sub("p1"));
	expect(required.rerollCells).toEqual([
		{ member: "barrel", state: "error" },
		{ member: "barrel", state: "done" },
	]);
	expect(required.reboard).toEqual([]);
	expect(applySubmission(s, sub("p1")).next).toBe("profiles");

	const kept = applySubmission(profilesWith({ done: "ambiguous" }), sub("p1", { confirmed: [6] }));
	expect(kept.next).toBe("pack");
	expect(kept.session.members[0]?.profile.marks.done).toBe("kept");
	// The full-figure marks are not touched by a profiles page.
	expect(kept.session.members[0]?.marks).toEqual({});
});

test("a member with no usable close-up at all is reboarded, not rerolled cell by cell", () => {
	const failed = Object.fromEntries(STATE_ORDER.map((st) => [st, "failed"])) as Record<State, StateMark>;
	const s = profilesWith(failed);
	const required = withRequiredRerolls(s, s.page as Page, sub("p1"));
	expect(required.reboard).toEqual(["barrel"]);
	expect(required.rerollCells).toEqual([]);
	expect(applySubmission(s, sub("p1")).next).toBe("profiles");

	// A board a stopped round left pending is owed the same way.
	const waiting = profilesWith({}, { kind: "profiles", cells: [], boards: ["barrel"] });
	expect(withRequiredRerolls(waiting, waiting.page as Page, sub("p1")).reboard).toEqual(["barrel"]);
	expect(applySubmission(waiting, sub("p1")).next).toBe("profiles");
	// A pending single close-up is owed as a cell.
	const cell = profilesWith({}, { kind: "profiles", cells: [{ member: "barrel", state: "idle" }], boards: [] });
	expect(withRequiredRerolls(cell, cell.page as Page, sub("p1")).rerollCells).toEqual([
		{ member: "barrel", state: "idle" },
	]);
});

test("the owner's Redraw all six wins over rerolls of the same member's cells", () => {
	const s = profilesWith({ error: "empty" });
	const asked = sub("p1", { reboard: ["barrel"], rerollCells: [{ member: "barrel", state: "idle" }] });
	const required = withRequiredRerolls(s, s.page as Page, asked);
	expect(required.reboard).toEqual(["barrel"]);
	expect(required.rerollCells).toEqual([]);
	expect(applySubmission(s, asked).next).toBe("profiles");
	expect(() => applySubmission(s, sub("p1", { reboard: ["nobody"] }))).toThrow("nobody");
});

test("a profiles page takes no count, and reboard belongs to it alone", () => {
	expect(() => applySubmission(profilesWith({}), sub("p1", { count: 2 }))).toThrow("count on a profiles page");
	expect(() => applySubmission(statesWith({}, null), sub("s1", { reboard: ["barrel"] }))).toThrow(
		"reboard on a states page",
	);
});

test("more takes of a close-up route to profile-takes, and a chosen take replaces that close-up", () => {
	const s = profilesWith({});
	const asked = applySubmission(s, sub("p1", { takesFor: { member: "barrel", state: "error" } }));
	expect(asked.next).toBe("profile-takes");

	const takes: Page = {
		id: "t1",
		kind: "profile-takes",
		cells: [1, 2].map((n) => ({
			index: n,
			idea: "barrel",
			style: "pixel",
			member: "barrel",
			state: "error" as State,
			blob: `take-shown-${n}`,
			cut: `take-cut-${n}`,
			beside: {},
			companion: null,
			status: n === 2 ? ("ambiguous" as const) : ("ok" as const),
			take: `take ${n}`,
		})),
	};
	const onTakes: Session = { ...s, page: takes };
	const chosen = applySubmission(onTakes, sub("t1", { chooseTake: 1 }));
	expect(chosen.next).toBe("profiles");
	expect(chosen.session.members[0]?.profile.states.error).toBe("take-cut-1");
	expect(chosen.session.members[0]?.profile.marks.error).toBe("ok");
	// The full-figure state and its pose are untouched.
	expect(chosen.session.members[0]?.states.error).toBe("cut-error");
	expect(chosen.session.members[0]?.poses).toEqual(s.members[0]?.poses as Member["poses"]);

	const kept = applySubmission(onTakes, sub("t1", { chooseTake: 2, confirmed: [2] }));
	expect(kept.session.members[0]?.profile.marks.error).toBe("kept");
	const none = applySubmission(onTakes, sub("t1"));
	expect(none.next).toBe("profiles");
	expect(none.session.members[0]?.profile.states.error).toBe("close-error");
});

test("a limit page in the profiles stage routes to the pending profile request, else to profiles", () => {
	const limit = (s: Session): Session => ({ ...s, page: { id: "l1", kind: "limit", cells: [] } });
	const boards: Session["pending"] = { kind: "profiles", cells: [], boards: ["barrel"] };
	expect(applySubmission(limit(profilesWith({}, boards)), sub("l1", { limitUsd: 5 })).next).toBe("profiles");
	const takes: Session["pending"] = { kind: "profile-takes", member: "barrel", state: "error", takes: ["a", "b"] };
	expect(applySubmission(limit(profilesWith({}, takes)), sub("l1", { limitUsd: 5 })).next).toBe("profile-takes");
	expect(applySubmission(limit(profilesWith({}, null)), sub("l1", { limitUsd: 5 })).next).toBe("profiles");
	// A profiles page routes an undrawn takes request back to profile-takes.
	expect(applySubmission(profilesWith({}, takes), sub("p1")).next).toBe("profile-takes");
});

// Two members, barrel accepted with a drawn sheet and drawn close-ups, saguaro with neither.
function twoAccepted(kind: Page["kind"], over: Partial<Session> = {}): Session {
	const one = kind === "profiles" || kind === "profile-takes" ? profilesWith({}) : statesWith({}, null);
	const barrel = { ...(one.members[0] as Member), sheet: "sheet-barrel", marks: { idle: "ok" as StateMark } };
	const profile = { ...barrel.profile, marks: { idle: "ok" as StateMark } };
	const saguaro: Member = { ...barrel, idea: "saguaro", sheet: null, states: {}, marks: {}, profile: emptyArt() };
	return {
		...one,
		target: 2,
		members: [{ ...barrel, profile: kind.startsWith("profile") ? profile : barrel.profile }, saguaro],
		page: { ...(one.page as Page), id: "e1", kind },
		...over,
	};
}
const emptyArt = (): Member["profile"] => ({ states: {}, marks: {} });
const SHEETS: Session["pending"] = { kind: "states", cells: [], sheets: ["barrel"] };
const BOARDS: Session["pending"] = { kind: "profiles", cells: [], boards: ["barrel"] };

for (const kind of ["states", "takes"] as const) {
	for (const edit of [{ facePolicy: "no faces" }, { style: "thicker outlines" }]) {
		test(`a ${Object.keys(edit)[0]} edit alone on a ${kind} page queues every drawn sheet and accepts nothing`, () => {
			const s = twoAccepted(kind);
			const { session, next } = applySubmission(s, sub("e1", { constraintEdits: edit }));
			expect(next).toBe("states");
			expect(session.pending).toEqual(SHEETS);
			expect(session.constraints).toMatchObject(edit);
			expect(session.statesAccepted).toBe(false);
			// The accepted characters, their style and their art stay until the redraw replaces it.
			expect(session.members).toEqual(s.members);
			expect(session.workingStyle).toBe(s.workingStyle);
			// A repeat returns the same outcome and queues nothing more.
			const again = applySubmission(session, sub("e1", { constraintEdits: edit }));
			expect(again).toEqual({ session, next: "states" });
			expect(again.session).toBe(session);
		});
	}

	test(`a theme or character ideas edit alone on a ${kind} page redraws nothing and accepts nothing`, () => {
		const s = twoAccepted(kind);
		const { session, next } = applySubmission(s, sub("e1", { constraintEdits: { theme: "winter", ideas: "an owl" } }));
		expect(next).toBe("states");
		expect(session.pending).toBeNull();
		expect(session.statesAccepted).toBe(false);
		expect(session.constraints).toMatchObject({ theme: "winter", ideas: "an owl" });
	});
}

test("a look edit with drawings marked is refused, since it draws every one of them again", () => {
	const ref = { member: "barrel", state: "done" as State };
	const requests = [{ rerollCells: [ref] }, { takesFor: ref }, { reboard: ["barrel"] }];
	for (const kind of ["states", "profiles"] as const) {
		for (const request of requests.slice(0, kind === "states" ? 2 : 3)) {
			const s = twoAccepted(kind);
			for (const key of ["style", "facePolicy"] as const) {
				expect(() => applySubmission(s, sub("e1", { ...request, constraintEdits: { [key]: "new" } }))).toThrow(
					/style or face policy edit separately/,
				);
			}
		}
	}
	// Theme and character ideas redraw nothing here, so they go with any request.
	const themed = sub("e1", { rerollCells: [ref], constraintEdits: { theme: "winter" } });
	expect(applySubmission(twoAccepted("states"), themed).next).toBe("states");
});

test("a look edit alone covers the cells the page owes, so none is listed to reroll one by one", () => {
	const s = twoAccepted("states");
	(s.members[0] as Member).marks.error = "failed";
	const edited = sub("e1", { constraintEdits: { facePolicy: "no faces" } });
	expect(withRequiredRerolls(s, s.page as Page, edited).rerollCells).toEqual([]);
	const { session } = applySubmission(s, edited);
	// The submission printed by a repeated apply is the same one.
	expect(withRequiredRerolls(session, session.page as Page, edited).rerollCells).toEqual([]);
	expect(session.pending).toEqual(SHEETS);
});

test("a look edit replaces a pending request with the redraws that cover it", () => {
	const takes: Session["pending"] = { kind: "takes", member: "barrel", state: "error", takes: ["a", "b"] };
	const edit = { constraintEdits: { facePolicy: "no faces" } };
	const applied = applySubmission(twoAccepted("states", { pending: takes }), sub("e1", edit));
	expect([applied.next, applied.session.pending]).toEqual(["states", SHEETS]);
});

test("a count change with a look edit goes to the cast with the redraws waiting for the states stage", () => {
	for (const kind of ["states", "takes"] as const) {
		const edit = sub("e1", { count: 3, constraintEdits: { facePolicy: "no faces" } });
		const { session, next } = applySubmission(twoAccepted(kind), edit);
		expect([next, session.target, session.pending]).toEqual(["cast", 3, SHEETS]);
		expect(session.members.every((m) => m.accepted)).toBe(true);
	}
});

test("choosing a take with a look edit is refused, and with a theme edit is applied", () => {
	const cells = [{ ...((statesWith({}, null).page as Page).cells[0] as PageCell), cut: "new-cut", take: "a nap" }];
	for (const kind of ["takes", "profile-takes"] as const) {
		const s = twoAccepted(kind, { page: { id: "e1", kind, cells } });
		const look = sub("e1", { chooseTake: 1, constraintEdits: { style: "thicker outlines" } });
		expect(() => applySubmission(s, look)).toThrow(/style or face policy edit separately/);
	}
	const s = twoAccepted("takes", { page: { id: "e1", kind: "takes", cells } });
	const { session, next } = applySubmission(s, sub("e1", { chooseTake: 1, constraintEdits: { theme: "winter" } }));
	expect([next, session.pending]).toEqual(["states", null]);
	expect(session.members[0]?.states.idle).toBe("new-cut");
});

test("a look edit alone on a close-ups page queues every drawn board and leaves the states accepted", () => {
	for (const kind of ["profiles", "profile-takes"] as const) {
		const s = twoAccepted(kind);
		const edit = sub("e1", { constraintEdits: { facePolicy: "no faces" } });
		const { session, next } = applySubmission(s, edit);
		expect([next, session.pending, session.statesAccepted]).toEqual(["profiles", BOARDS, true]);
		expect(session.members).toEqual(s.members);
		expect(withRequiredRerolls(s, s.page as Page, edit).reboard).toEqual([]);
		// Nobody can join the cast here, so an edit about who the characters are has nothing to apply to.
		for (const key of ["theme", "ideas"] as const) {
			expect(() => applySubmission(s, sub("e1", { constraintEdits: { [key]: "owls" } }))).toThrow(
				`a theme or character ideas edit on a ${kind} page`,
			);
		}
	}
});

// barrel and agave picked in pixel, saguaro in ink; all drawn in pixel, on a cast page.
function pickedCast(): Session {
	const grid = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["saguaro", "ink"],
		["agave", "pixel"],
	]);
	const cast = applySubmission(grid, sub("g1", { picks: [1, 2, 3], stop: true, count: 3 })).session;
	return { ...drawn(cast), page: { id: "c1", kind: "cast", cells: [] } };
}

test("a style edit on the cast page reopens the working style, and the voted style stays as the other row", () => {
	const s = pickedCast();
	const { session, next } = applySubmission(s, sub("c1", { constraintEdits: { style: "clay figures" } }));
	expect([next, styleOpen(session)]).toEqual(["cast", true]);
	const restyled = setWorkingStyle(session, "clay", null);
	// Nothing is held in the new style, so every member is drawn; the voted style's drawings are kept.
	expect(restyled.members.map((m) => [m.style, Object.keys(m.castDrawings)])).toEqual(
		["barrel", "saguaro", "agave"].map(() => ["clay", ["pixel"]]),
	);
	expect([runnerUpStyle(restyled), styleOpen(restyled)]).toEqual(["pixel", false]);
	expect(() => applySubmission(s, sub("c1", { switchStyle: true, constraintEdits: { style: "clay" } }))).toThrow(
		/Switch.*separately/,
	);
});

test("a style edit on a grid page leaves the working style to the votes made after it, else to be chosen", () => {
	const grid = withGrid(base(), "g1", [
		["barrel", "pixel"],
		["agave", "pixel"],
	]);
	const edit = { picks: [1, 2], constraintEdits: { style: "clay figures" } };
	// Sent with Stop, or on an earlier page with no pick since: the pixel votes do not settle it.
	const stopped = applySubmission(grid, sub("g1", { ...edit, stop: true }));
	expect([stopped.next, styleOpen(stopped.session)]).toEqual(["cast", true]);
	expect(stopped.session.members.map((m) => m.idea)).toEqual(["barrel", "agave"]);
	const edited = applySubmission(grid, sub("g1", edit)).session;
	const second = withGrid(edited, "g2", [["saguaro", "clay"]]);
	expect(styleOpen(applySubmission(second, sub("g2", { stop: true })).session)).toBe(true);
	// The forgemaster may move on before Stop.
	expect(styleOpen(stopPicking(edited))).toBe(true);
	// One vote after the edit outweighs the two before it, whose style is the other row.
	const voted = applySubmission(second, sub("g2", { picks: [1], stop: true })).session;
	expect([styleOpen(voted), voted.workingStyle, runnerUpStyle(voted)]).toEqual([false, "clay", "pixel"]);
	expect(voted.members.map((m) => m.style)).toEqual(["clay", "clay", "clay"]);
});

test("a look edit between pages queues what is drawn and not yet accepted", () => {
	// The next stage's own command draws it: sheets, or boards once the states are accepted.
	expect(editConstraints(twoAccepted("states"), { facePolicy: "no faces" }).pending).toEqual(SHEETS);
	expect(editConstraints(twoAccepted("profiles"), { facePolicy: "no faces" }).pending).toEqual(BOARDS);
	// Once the close-ups are accepted nothing is left to redraw.
	const done = twoAccepted("profiles", { outcomes: { e1: "pack" } });
	expect(editConstraints(done, { style: "softer" }).pending).toBeNull();
	expect(styleOpen(editConstraints(pickedCast(), { style: "clay figures" }))).toBe(true);
});

test("theme, ideas and face policy edits on the cast page accept nothing and keep the working style", () => {
	for (const key of ["theme", "ideas", "facePolicy"] as const) {
		const { session, next } = applySubmission(pickedCast(), sub("c1", { constraintEdits: { [key]: "new" } }));
		expect([next, session.workingStyle, session.pending]).toEqual(["cast", "pixel", null]);
		expect(session.members.some((m) => m.accepted)).toBe(false);
	}
});

test("a cast page reached again keeps accepted members and their style under a style edit, and queues their sheets", () => {
	const s = twoAccepted("cast", { target: 3 });
	const { session, next } = applySubmission(s, sub("e1", { constraintEdits: { style: "thicker outlines" } }));
	expect([next, session.workingStyle, styleOpen(session)]).toEqual(["cast", s.workingStyle, false]);
	expect(session.pending).toEqual(SHEETS);
	expect(session.members).toEqual(s.members);
});

test("replaceMembers swaps a member for a new idea in place, with no drawing to reuse", () => {
	const s = pickedCast();
	const swapped = replaceMembers(s, [{ member: "barrel", idea: { id: "barrel-plain", text: "a faceless barrel" } }]);
	expect(swapped.members.map((m) => m.idea)).toEqual(["barrel-plain", "saguaro", "agave"]);
	expect(swapped.members[0]).toMatchObject({ style: "pixel", accepted: false, castDrawings: {} });
	expect(swapped.members.slice(1)).toEqual(s.members.slice(1));
	expect([swapped.target, swapped.ideas["barrel-plain"]?.text]).toEqual([3, "a faceless barrel"]);
	expect(s.members[0]?.idea).toBe("barrel");

	const to = (member: string, id: string) => [{ member, idea: { id, text: `${id} in a terracotta pot` } }];
	expect(() => replaceMembers(s, to("jade", "aloe"))).toThrow("jade is not in the cast");
	expect(() => replaceMembers(s, to("barrel", "agave"))).toThrow("agave is already in the cast");
	expect(() => replaceMembers({ ...s, vetoed: ["aloe"] }, to("barrel", "aloe"))).toThrow("vetoed or removed");
	const accepted = { ...s, members: s.members.map((m) => ({ ...m, accepted: true })) };
	expect(() => replaceMembers(accepted, to("barrel", "aloe"))).toThrow("barrel is accepted");
});
