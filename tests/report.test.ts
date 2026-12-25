import { expect, test } from "bun:test";
import { report } from "../src/report";
import type { SessionEvent } from "../src/session/log";

const T0 = Date.UTC(2026, 9, 23, 9, 0, 0);
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

type Step = [seconds: number, kind: string, data?: Record<string, unknown>];

const events = (steps: Step[]): SessionEvent[] =>
	steps.map(([s, kind, data]) => (data === undefined ? { kind, at: at(s) } : { kind, at: at(s), data }));

// A clean session: two required questions in the opening chat, one money approval, three rounds
// (submit to the next page well under two minutes), one voluntary owner message between pages.
function session(over: { packAt?: number; round3WaitS?: number; extra?: Step[] } = {}): SessionEvent[] {
	const wait3 = over.round3WaitS ?? 40;
	const steps: Step[] = [
		[0, "idea", { text: "a cactus garden" }],
		[0, "phase", { phase: "chat" }],
		[10, "agent-question", { id: "q1", requiresResponse: true }],
		[30, "owner-message", { id: "m1", answers: "q1" }],
		[40, "agent-question", { id: "q2", requiresResponse: true }],
		[60, "owner-message", { id: "m2", answers: "q2" }],
		[70, "approval", { limitUsd: 5 }],
		[80, "phase", { phase: "rounds" }],
		[80, "round-start", { round: 1, page: "grid" }],
		[120, "page-ready", { pageId: "p1" }],
		[300, "submit", { pageId: "p1" }],
		[310, "owner-message", { id: "m3", answers: null }],
		[300, "round-start", { round: 2, page: "cast" }],
		[360, "page-ready", { pageId: "p2" }],
		[500, "submit", { pageId: "p2" }],
		[500, "round-start", { round: 3, page: "states" }],
		[500 + wait3, "page-ready", { pageId: "p3" }],
		[700 + wait3, "submit", { pageId: "p3" }],
		[710 + wait3, "phase", { phase: "pack" }],
		[over.packAt ?? 720 + wait3, "pack-valid", { dir: "/tmp/pack" }],
		...(over.extra ?? []),
	];
	return events(steps.sort((a, b) => a[0] - b[0]));
}

const row = (r: ReturnType<typeof report>, prefix: string) => {
	const found = r.rows.find((x) => x.measure.startsWith(prefix));
	if (found === undefined) throw new Error(`no row ${prefix}`);
	return found;
};

test("report passes a session log that meets every row", () => {
	const r = report(session());
	expect(r.rows).toHaveLength(6);
	expect(r.rows.map((x) => x.measure)).toEqual([
		"Idea to validated pack",
		"Typed input required after the opening idea",
		"Questions that stop the session (outside picking pages and the opening chat)",
		"Money approvals",
		"Returning to the terminal mid-round",
		"Wait between submitting a page and the next being ready",
	]);
	for (const x of r.rows) expect([x.measure, x.pass]).toEqual([x.measure, true]);
	expect(r.pass).toBe(true);
	expect(row(r, "Idea to validated pack").value).toBe("12.7 min");
	expect(row(r, "Typed input").value).toContain("1 voluntary");
	expect(row(r, "Money approvals").value).toBe("1");
	expect(row(r, "Wait between").value).toContain("2 rounds");
	expect(r.evidence).toContain("pilot owner");
});

test("report fails the 30-minute row at 31 minutes", () => {
	const r = report(session({ packAt: 31 * 60 }));
	const x = row(r, "Idea to validated pack");
	expect(x.pass).toBe(false);
	expect(x.value).toBe("31.0 min");
	expect(r.pass).toBe(false);
	expect(r.rows.filter((y) => !y.pass)).toHaveLength(1);

	const unfinished = report(session().filter((e) => e.kind !== "pack-valid"));
	expect(row(unfinished, "Idea to validated pack")).toMatchObject({ pass: false, value: "no validated pack" });
});

test("report fails the wait row when one round took 3 minutes and names that round", () => {
	const r = report(session({ round3WaitS: 180 }));
	const x = row(r, "Wait between");
	expect(x.pass).toBe(false);
	expect(x.value).toContain("round 3");
	expect(x.value).toContain("3.0 min");
	expect(x.value).not.toContain("round 2");
	expect(r.rows.filter((y) => !y.pass).map((y) => y.measure)).toEqual([x.measure]);
});

test("report counts a required question mid-round against typed input, stops and the terminal", () => {
	const r = report(session({ extra: [[200, "agent-question", { id: "q3", requiresResponse: true }]] }));
	expect(r.rows.filter((y) => !y.pass).map((y) => y.measure)).toEqual([
		"Typed input required after the opening idea",
		"Questions that stop the session (outside picking pages and the opening chat)",
		"Returning to the terminal mid-round",
	]);
	// A question that needs no answer stops nothing.
	const optional = report(session({ extra: [[200, "agent-question", { id: "q3", requiresResponse: false }]] }));
	expect(optional.pass).toBe(true);
});

test("report counts an owner message sent while a page is unsubmitted as returning mid-round", () => {
	// Pilot e91d8c8d: page-ready, the owner types in the terminal, then submits.
	const open = report(session({ extra: [[200, "owner-message", { id: "m4", answers: null }]] }));
	expect(row(open, "Returning to the terminal mid-round")).toMatchObject({ pass: false, value: "1" });
	// A message after the submit, and the answer to an already counted question, add nothing more.
	const answered = report(
		session({
			extra: [
				[200, "agent-question", { id: "q3", requiresResponse: true }],
				[210, "owner-message", { id: "m5", answers: "q3" }],
			],
		}),
	);
	expect(row(answered, "Returning to the terminal mid-round").value).toBe("1");
	expect(row(report(session()), "Returning to the terminal mid-round")).toMatchObject({ pass: true, value: "0" });
});

test("report allows a limit change after an over-allowance bill, and counts any other as a stop", () => {
	const ceiling = report(
		session({
			extra: [
				[400, "over-allowance", { receipt: "r1" }],
				[420, "limit-change", { limitUsd: 8 }],
			],
		}),
	);
	expect(ceiling.pass).toBe(true);
	const refused = report(
		session({
			extra: [
				[400, "limit", { round: 2 }],
				[420, "limit-change", { limitUsd: 8 }],
			],
		}),
	);
	expect(refused.rows.filter((y) => !y.pass).map((y) => y.measure)).toEqual([
		"Questions that stop the session (outside picking pages and the opening chat)",
	]);
	const twice = report(session({ extra: [[60, "approval", { limitUsd: 6 }]] }));
	expect(row(twice, "Money approvals")).toMatchObject({ pass: false, value: "2" });
});

test("report excuses a limit change that cleared breaches, consuming each piece of evidence once", () => {
	const stops = (extra: Step[]) => {
		const r = report(session({ extra }));
		return { pass: r.pass, rows: r.rows.length, approvals: row(r, "Money approvals").value };
	};
	// A killed batch: no over-allowance event, but the renewal cleared a breach.
	expect(stops([[420, "limit-change", { limitUsd: 8, cleared: { breaches: ["r1"], unknown: [] } }]])).toMatchObject({
		pass: true,
		rows: 6,
		approvals: "1",
	});
	// Both forms of evidence on one renewal use up one allowance; the next unrelated renewal is a stop.
	const both = report(
		session({
			extra: [
				[400, "over-allowance", { receipt: "r1" }],
				[420, "limit-change", { limitUsd: 8, cleared: { breaches: ["r1"], unknown: [] } }],
				[440, "limit-change", { limitUsd: 9, cleared: { breaches: [], unknown: [] } }],
			],
		}),
	);
	expect(both.rows.filter((y) => !y.pass).map((y) => y.measure)).toEqual([
		"Questions that stop the session (outside picking pages and the opening chat)",
	]);
	// Unknown-only, empty and missing cleared data gain no exemption.
	for (const data of [
		{ limitUsd: 8, cleared: { breaches: [], unknown: ["r2"] } },
		{ limitUsd: 8, cleared: { breaches: [], unknown: [] } },
		{ limitUsd: 8 },
	]) {
		expect(stops([[420, "limit-change", data]]).pass).toBe(false);
	}
	// Missing cleared data keeps the event-based path.
	expect(
		stops([
			[400, "over-allowance", { receipt: "r1" }],
			[420, "limit-change", { limitUsd: 8 }],
		]).pass,
	).toBe(true);
});

test("a session with profiles and profile-takes rounds reports its six rows", () => {
	const r = report(
		session({
			packAt: 1100,
			extra: [
				[750, "round-start", { round: 4, page: "profiles" }],
				[790, "page-ready", { pageId: "p4" }],
				[900, "submit", { pageId: "p4" }],
				[900, "round-start", { round: 5, page: "profile-takes" }],
				[940, "page-ready", { pageId: "p5" }],
				[1000, "submit", { pageId: "p5" }],
				[1000, "round-start", { round: 6, page: "profiles" }],
				[1001, "page-ready", { pageId: "p6" }],
				[1050, "submit", { pageId: "p6" }],
			],
		}),
	);
	expect(r.rows).toHaveLength(6);
	expect(row(r, "Wait between").pass).toBe(true);
});
