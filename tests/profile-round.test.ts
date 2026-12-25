// The profile drawing core against the fake provider: boards, single close-ups, the money stops
// and what a stopped round leaves pending. No page is involved.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Rgba, decodePng, encodePng } from "../src/image/png";
import { composeSheet } from "../src/image/sheet";
import { readReceipts } from "../src/money/receipts";
import type { ReadPack } from "../src/pack/read";
import { FACE_DEFAULT_LINE } from "../src/prompt/contract";
import {
	type ProfilePlan,
	closeupReference,
	drawProfiles,
	fullReference,
	profileJobs,
	profilePrompts,
	runProfileRound,
	runProfileTakes,
	showProfilesPage,
} from "../src/round/profile";
import { adoptedSession } from "../src/session/adopt";
import { readEvents } from "../src/session/log";
import { type Member, type PageRecord, type Session, loadSession, pageFile, saveSession } from "../src/session/model";
import { STATE_ORDER, type State } from "../src/state";
import { getBlob } from "../src/store/cas";
import { type Body, CELL, creditOf, deps, fakeFetch, ok } from "./provider-fixture";

let dir: string;
let savedData: string | undefined;
let savedUrl: string | undefined;

beforeEach(() => {
	savedData = process.env.FORGE_DATA_DIR;
	savedUrl = process.env.FORGE_PROVIDER_URL;
	dir = mkdtempSync(join(tmpdir(), "forge-profile-"));
	process.env.FORGE_DATA_DIR = dir;
	Reflect.deleteProperty(process.env, "FORGE_PROVIDER_URL");
});

afterEach(() => {
	if (savedData === undefined) Reflect.deleteProperty(process.env, "FORGE_DATA_DIR");
	else process.env.FORGE_DATA_DIR = savedData;
	if (savedUrl === undefined) Reflect.deleteProperty(process.env, "FORGE_PROVIDER_URL");
	else process.env.FORGE_PROVIDER_URL = savedUrl;
	rmSync(dir, { recursive: true, force: true });
});

const solid = (w: number, h: number, px: [number, number, number, number]): Uint8Array => {
	const buf = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) buf.set(px, i * 4);
	return encodePng({ w, h, buf });
};

// An in-memory pack of n members, m1..mn, each state a distinct colour and size.
function pack(n: number): ReadPack {
	return {
		dir: "/nowhere",
		id: "fixture-theme",
		label: "Fixture",
		members: Array.from({ length: n }, (_, m) => {
			const id = `m${m + 1}`;
			const states = {} as Record<State, Uint8Array>;
			const poses = {} as Record<State, string>;
			STATE_ORDER.forEach((st, i) => {
				states[st] = solid(30 + i * 4, 40 + m * 2, [30 + m * 20, 150, 40 + i * 30, 255]);
				poses[st] = `pose ${st}`;
			});
			return { id, assetRoot: `sprites/${id}`, persona: `the character ${id}`, poses, states };
		}),
	};
}

const session = (n: number, members: string[] | null = null): Session => adoptedSession(pack(n), members, null, []);

const loadEvents = (s: Session): unknown[] => readEvents(s.id);

const member = (s: Session, idea: string): Member => s.members.find((m) => m.idea === idea) as Member;

const sha = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const refShas = (body: Body): string[] =>
	(body.input_references ?? []).map((r) => sha(Buffer.from(r.image_url.url.split(",")[1] ?? "", "base64")));

const decoded = (pictures: Partial<Record<State, string>>): Partial<Record<State, Rgba>> => {
	const out: Partial<Record<State, Rgba>> = {};
	for (const st of STATE_ORDER) {
		const blob = pictures[st];
		if (blob !== undefined) out[st] = decodePng(getBlob(blob));
	}
	return out;
};

const boards = (...ids: string[]): ProfilePlan => ({ boards: ids, cells: [] });

// A bill equal to the provisional landscape+refs estimate, so the estimate does not move and a
// limit can be set in whole estimates.
const EST = 0.088272;
const atEstimate = () => fakeFetch((b) => ok(b.prompt, EST));

test("one member's board is one request with one reference, cut into six close-ups", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	const [job] = profileJobs(s, boards("m1"));
	const { stopped, sent, sources } = await drawProfiles(s, 1, boards("m1"), deps(s, f));

	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(1);
	expect(bodies[0]?.input_references).toHaveLength(1);
	expect(bodies[0]?.aspect_ratio).toBe("3:2");
	expect(bodies[0]?.prompt).toBe(job?.prompt as string);
	expect(readReceipts(s.id).map((r) => r.key)).toEqual(["landscape+refs"]);
	const m = member(s, "m1");
	expect(Object.keys(m.profile.states).sort()).toEqual([...STATE_ORDER].sort());
	expect(new Set(Object.values(m.profile.states)).size).toBe(6);
	expect(m.profile.marks).toEqual(Object.fromEntries(STATE_ORDER.map((st) => [st, "ok"])));
	expect(decodePng(getBlob(m.profile.states.idle as string)).w).toBeLessThan(CELL);
	expect(sent).toEqual(boards("m1"));
	expect(s.pending).toBeNull();
	expect([...sources.keys()]).toEqual(STATE_ORDER.map((st) => `m1\u0000${st}`));
	// The full figures are untouched.
	expect(m.states).toEqual(member(session(1), "m1").states);
});

test("the reference sent is the sheet composed from the member's own state pictures", async () => {
	const s = session(2);
	const { f, bodies } = fakeFetch();
	await drawProfiles(s, 1, boards("m2"), deps(s, f));
	const expected = sha(encodePng(composeSheet(decoded(member(s, "m2").states))));
	expect(refShas(bodies[0] as Body)).toEqual([expected]);
	expect(fullReference(member(s, "m2"))).toBe(expected);
});

test("a stop limit below one estimate sends nothing and leaves the board pending", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	const { stopped, sent } = await drawProfiles(s, 1, boards("m1"), deps(s, f, 0.05));
	expect(stopped).toBe("limit");
	expect(bodies).toHaveLength(0);
	expect(readReceipts(s.id)).toEqual([]);
	expect(sent).toEqual(boards());
	expect(member(s, "m1").profile).toEqual({ states: {}, marks: {} });
	expect(s.pending).toEqual({ kind: "profiles", boards: ["m1"], cells: [] });
});

test("credit that cannot hold one call sends nothing", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	const { stopped, credit } = await drawProfiles(s, 1, boards("m1"), deps(s, f, 5, creditOf(0)));
	expect(stopped).toBe("credit");
	expect(credit?.availableUsd).toBe(0);
	expect(bodies).toHaveLength(0);
	expect(s.pending).toEqual({ kind: "profiles", boards: ["m1"], cells: [] });
});

test("a credit refusal stops without drawing and bills nothing", async () => {
	const s = session(1);
	const refusal = (): Response =>
		Response.json(
			{ error: { code: 402, message: "This request would exceed your available credits." } },
			{ status: 402 },
		);
	const { f, bodies } = fakeFetch(() => refusal());
	const { stopped, sent } = await drawProfiles(s, 1, boards("m1"), deps(s, f));
	expect(stopped).toBe("credit");
	expect(bodies).toHaveLength(1);
	expect(sent).toEqual(boards());
	expect(member(s, "m1").profile).toEqual({ states: {}, marks: {} });
	expect(readReceipts(s.id).map((r) => [r.ok, r.billedUsd])).toEqual([[false, 0]]);
	expect(s.pending).toEqual({ kind: "profiles", boards: ["m1"], cells: [] });
});

const seven = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];

test("a stopped round of boards resumes with only the board that was never sent", async () => {
	const s = session(7);
	const { f, bodies } = atEstimate();
	const first = await drawProfiles(s, 1, boards(...seven), deps(s, f, 0.53));
	expect(first.stopped).toBe("limit");
	expect(bodies).toHaveLength(6);
	expect(first.sent.boards).toEqual(seven.slice(0, 6));
	expect(s.pending).toEqual({ kind: "profiles", boards: ["m7"], cells: [] });
	const drawn = seven.slice(0, 6).map((id) => ({ ...member(s, id).profile.states }));

	const plan = { boards: s.pending?.kind === "profiles" ? s.pending.boards : [], cells: [] };
	const second = await drawProfiles(s, 2, plan, deps(s, f, 1));
	expect(second.stopped).toBeNull();
	expect(bodies).toHaveLength(7);
	expect(refShas(bodies[6] as Body)).toEqual([fullReference(member(s, "m7"))]);
	expect(seven.slice(0, 6).map((id) => member(s, id).profile.states)).toEqual(drawn);
	expect(Object.keys(member(s, "m7").profile.states)).toHaveLength(6);
	expect(s.pending).toBeNull();
	expect(readReceipts(s.id)).toHaveLength(7);
});

test("a stopped round of single close-ups resumes with only the close-up that was never sent", async () => {
	const s = session(7);
	const { f, bodies } = atEstimate();
	await drawProfiles(s, 1, boards(...seven), deps(s, f, 5));
	expect(bodies).toHaveLength(7);
	const cells = seven.map((id) => ({ member: id, state: "error" as State }));
	const before = seven.map((id) => member(s, id).profile.states.error);

	// Seven boards are billed; six more estimates fit under this limit, a seventh does not.
	const first = await drawProfiles(s, 2, { boards: [], cells }, deps(s, f, 13 * EST + 0.001));
	expect(first.stopped).toBe("limit");
	expect(bodies).toHaveLength(13);
	expect(first.sent.cells).toEqual(cells.slice(0, 6));
	expect(s.pending).toEqual({ kind: "profiles", boards: [], cells: [cells[6]] });
	const redrawn = seven.slice(0, 6).map((id) => member(s, id).profile.states.error);
	expect(redrawn.every((blob, i) => blob !== undefined && blob !== before[i])).toBe(true);

	const plan = { boards: [], cells: s.pending?.kind === "profiles" ? s.pending.cells : [] };
	const second = await drawProfiles(s, 3, plan, deps(s, f, 5));
	expect(second.stopped).toBeNull();
	expect(bodies).toHaveLength(14);
	expect(bodies[13]?.prompt).toContain("the character m7");
	expect(bodies[13]?.prompt.match(/^Cell \d+/gm)).toEqual(["Cell 5"]);
	expect(seven.slice(0, 6).map((id) => member(s, id).profile.states.error)).toEqual(redrawn);
	expect(member(s, "m7").profile.states.error).not.toBe(before[6]);
	expect(s.pending).toBeNull();
});

test("one empty close-up is repaired from both references and the other five are untouched", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	await drawProfiles(s, 1, boards("m1"), deps(s, f));
	const m = member(s, "m1");
	Reflect.deleteProperty(m.profile.states, "error");
	m.profile.marks.error = "empty";
	const five = { ...m.profile.states };
	const closeups = sha(encodePng(composeSheet(decoded(five))));
	expect(closeupReference(m)).toBe(closeups);

	const { sent } = await drawProfiles(s, 2, { boards: [], cells: [{ member: "m1", state: "error" }] }, deps(s, f));
	expect(bodies).toHaveLength(2);
	expect(refShas(bodies[1] as Body)).toEqual([fullReference(m), closeups]);
	expect(sent.cells).toEqual([{ member: "m1", state: "error" }]);
	const after = member(s, "m1").profile;
	for (const st of STATE_ORDER) if (st !== "error") expect(after.states[st]).toBe(five[st] as string);
	expect(after.states.error).toBeDefined();
	expect(after.marks.error).toBe("ok");
});

test("a close-up asked of a member with none sends the full-figure reference only", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	expect(closeupReference(member(s, "m1"))).toBeNull();
	await drawProfiles(s, 1, { boards: [], cells: [{ member: "m1", state: "idle" }] }, deps(s, f));
	expect(bodies[0]?.input_references).toHaveLength(1);
	expect(Object.keys(member(s, "m1").profile.states)).toEqual(["idle"]);
});

test("a member in both lists, an unknown member and an empty plan are refused before any request", async () => {
	const s = session(2);
	const { f, bodies } = fakeFetch();
	const d = deps(s, f);
	await expect(drawProfiles(s, 1, { boards: ["m1"], cells: [{ member: "m1", state: "idle" }] }, d)).rejects.toThrow(
		"m1",
	);
	await expect(drawProfiles(s, 1, boards("zz"), d)).rejects.toThrow("zz");
	await expect(drawProfiles(s, 1, boards("m1", "m1"), d)).rejects.toThrow("duplicate");
	await expect(drawProfiles(s, 1, boards(), d)).rejects.toThrow("nothing to draw");
	expect(bodies).toHaveLength(0);
});

test("a pending request of another kind is refused before any request", async () => {
	const s = { ...session(1), pending: { kind: "states" as const, cells: [], sheets: ["m1"] } };
	const { f, bodies } = fakeFetch();
	await expect(drawProfiles(s, 1, boards("m1"), deps(s, f))).rejects.toThrow("pending");
	expect(bodies).toHaveLength(0);
});

test("a faceless policy and a specialization reach the board's prompt", async () => {
	const s = {
		...session(1),
		specialization: "No face. Show state through the leaves.",
	};
	s.constraints = { ...s.constraints, facePolicy: "none" };
	const { f, bodies } = fakeFetch();
	await drawProfiles(s, 1, boards("m1"), deps(s, f));
	expect(bodies[0]?.prompt).not.toContain(FACE_DEFAULT_LINE);
	expect(bodies[0]?.prompt).toContain("Specialization:\nNo face. Show state through the leaves.");

	const faced = session(1);
	const again = fakeFetch();
	await drawProfiles(faced, 1, boards("m1"), deps(faced, again.f));
	expect(again.bodies[0]?.prompt).toContain(FACE_DEFAULT_LINE);
});

// A provider sheet whose cell-2 figure spans its cell's whole width, edge to edge; with `over`,
// that many pixels further into each neighbour. `only`: draw that cell alone (a single close-up).
function wideSheet(over = 0, only: number | null = null): Uint8Array {
	const w = 3 * CELL;
	const h = 2 * CELL;
	const img: Rgba = { w, h, buf: new Uint8Array(w * h * 4) };
	for (let i = 0; i < w * h; i++) img.buf.set([255, 0, 255, 255], i * 4);
	for (let i = 0; i < 6; i++) {
		if (only !== null && i !== only) continue;
		const cx = (i % 3) * CELL + CELL / 2;
		const cy = Math.floor(i / 3) * CELL + CELL / 2;
		const half = i === 1 ? CELL / 2 + over : 15;
		for (let y = cy - 18; y < cy + 18; y++) {
			for (let x = cx - half; x < cx + half; x++) img.buf.set([40 + i * 20, 180, 60, 255], (y * w + x) * 4);
		}
	}
	return encodePng(img);
}

test("a close-up that fills its cell edge to edge still cuts as ok, and its neighbours with it", async () => {
	const s = session(1);
	const { f } = fakeFetch(() =>
		Response.json({ data: [{ b64_json: Buffer.from(wideSheet()).toString("base64") }], usage: { cost: 0.05 } }),
	);
	await drawProfiles(s, 1, boards("m1"), deps(s, f));
	const m = member(s, "m1");
	expect(m.profile.marks).toEqual(Object.fromEntries(STATE_ORDER.map((st) => [st, "ok"])));
	expect(Object.keys(m.profile.states)).toHaveLength(6);
	expect(decodePng(getBlob(m.profile.states.working as string)).w).toBe(CELL);
	saveSession(s);
	expect(loadSession(s.id).members[0]?.profile).toEqual(m.profile);
});

const pageRecord = (s: Session, id: string): PageRecord =>
	JSON.parse(readFileSync(pageFile(s.id, id), "utf8")) as PageRecord;

test("a round of boards gives one profiles page: every close-up with its full-figure companion", async () => {
	const s = session(2);
	const { f, bodies } = fakeFetch();
	const { session: after, stopped } = await runProfileRound(s, boards("m1", "m2"), deps(s, f));
	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(2);
	const page = after.page;
	expect(page?.kind).toBe("profiles");
	expect(page?.cells.map((c) => [c.member, c.state])).toEqual(
		["m1", "m2"].flatMap((m) => STATE_ORDER.map((st) => [m, st])),
	);
	for (const c of page?.cells ?? []) {
		expect(c.status).toBe("ok");
		const shown = decodePng(getBlob(c.blob as string));
		expect(shown.w).toBe(shown.h);
		expect(c.cut).toBe(member(after, c.member as string).profile.states[c.state as State] as string);
		expect(c.companion).not.toBeNull();
		expect(c.beside).toBeNull();
	}
	// One square canvas per member, and the companion is the full figure on its own shared canvas.
	const m1 = (page?.cells ?? []).filter((c) => c.member === "m1");
	expect(new Set(m1.map((c) => decodePng(getBlob(c.blob as string)).w)).size).toBe(1);
	expect(new Set(m1.map((c) => decodePng(getBlob(c.companion as string)).w)).size).toBe(1);
	const record = pageRecord(after, page?.id as string);
	expect(record.kind).toBe("profiles");
	expect(record.cells.map((c) => c.source?.cell)).toEqual([0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5]);
	expect(new Set(record.cells.map((c) => c.source?.image)).size).toBe(2);
	// The input session is not mutated.
	expect(member(s, "m1").profile).toEqual({ states: {}, marks: {} });
	expect(after.rounds).toHaveLength(1);
});

test("a round stopped at the limit shows the limit page and resumes with only the unsent board", async () => {
	const s = session(7);
	const { f, bodies } = atEstimate();
	const first = await runProfileRound(s, boards(...seven), deps(s, f, 0.53));
	expect(first.stopped).toBe("limit");
	expect(first.session.page?.kind).toBe("limit");
	expect(bodies).toHaveLength(6);
	const pending = first.session.pending;
	expect(pending).toEqual({ kind: "profiles", boards: ["m7"], cells: [] });

	const plan = pending?.kind === "profiles" ? { boards: pending.boards, cells: pending.cells } : boards();
	const second = await runProfileRound(first.session, plan, deps(s, f, 1));
	expect(bodies).toHaveLength(7);
	expect(second.stopped).toBeNull();
	expect(second.session.page?.kind).toBe("profiles");
	expect(second.session.page?.cells).toHaveLength(42);
	expect(second.session.page?.cells.every((c) => c.status === "ok")).toBe(true);
	expect(second.session.pending).toBeNull();
});

test("a repaired close-up comes back on the page with only its own source", async () => {
	const s = session(1);
	const { f } = fakeFetch();
	const drawn = (await runProfileRound(s, boards("m1"), deps(s, f))).session;
	const again = await runProfileRound(drawn, { boards: [], cells: [{ member: "m1", state: "done" }] }, deps(s, f));
	const record = pageRecord(again.session, again.session.page?.id as string);
	expect(record.cells.map((c) => c.source === null)).toEqual([true, true, true, true, true, false]);
	expect(record.cells[5]?.source?.cell).toBe(5);
});

test("an invalid plan is refused before a round begins", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	await expect(runProfileRound(s, boards(), deps(s, f))).rejects.toThrow("nothing to draw");
	await expect(runProfileRound(s, boards("zz"), deps(s, f))).rejects.toThrow("zz");
	expect(bodies).toHaveLength(0);
	expect(loadEvents(s)).toEqual([]);
});

test("takes of a close-up are shown beside the other five, and the member is unchanged until one is chosen", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	const drawn = (await runProfileRound(s, boards("m1"), deps(s, f))).session;
	const before = { ...member(drawn, "m1").profile.states };
	const takes = ["leaning further out", "one leaf raised"];
	const { session: after, stopped } = await runProfileTakes(drawn, "m1", "error", takes, deps(s, f));
	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(3);
	for (const b of bodies.slice(1)) {
		expect(b.input_references).toHaveLength(2);
		expect(b.aspect_ratio).toBe("3:2");
		expect(b.prompt.match(/^Cell \d+/gm)).toEqual(["Cell 5"]);
	}
	expect(bodies.slice(1).map((b) => /^Take: (.*)$/m.exec(b.prompt)?.[1])).toEqual(takes);
	const page = after.page;
	expect(page?.kind).toBe("profile-takes");
	expect(page?.cells).toHaveLength(2);
	for (const c of page?.cells ?? []) {
		expect([c.member, c.state, c.status, c.companion]).toEqual(["m1", "error", "ok", null]);
		expect(Object.keys(c.beside ?? {}).sort()).toEqual(STATE_ORDER.filter((st) => st !== "error").sort());
		expect(c.cut).not.toBe(before.error as string);
		const shown = decodePng(getBlob(c.blob as string));
		expect(shown.w).toBe(shown.h);
	}
	expect(page?.cells.map((c) => c.take)).toEqual(takes);
	expect(member(after, "m1").profile.states).toEqual(before);
	expect(after.pending).toBeNull();

	await expect(runProfileTakes(drawn, "m1", "error", ["only one"], deps(s, f))).rejects.toThrow("at least two");
	await expect(runProfileTakes(drawn, "m1", "error", ["same", "same"], deps(s, f))).rejects.toThrow("duplicate");
});

test("a takes round stopped at the limit keeps its whole request pending, and board rounds wait for it", async () => {
	const s = session(1);
	const { f, bodies } = atEstimate();
	const drawn = (await runProfileRound(s, boards("m1"), deps(s, f, 5))).session;
	const takes = ["a", "b"];
	// One board is billed; one more estimate fits, two do not.
	const stopped = await runProfileTakes(drawn, "m1", "idle", takes, deps(s, f, 2 * EST + 0.001));
	expect(stopped.stopped).toBe("limit");
	expect(stopped.session.page?.kind).toBe("limit");
	expect(bodies).toHaveLength(1);
	expect(stopped.session.pending).toEqual({ kind: "profile-takes", member: "m1", state: "idle", takes });
	await expect(runProfileRound(stopped.session, boards("m1"), deps(s, f, 5))).rejects.toThrow("takes request");
	await expect(runProfileTakes(stopped.session, "m1", "done", takes, deps(s, f, 5))).rejects.toThrow("pending");

	const resumed = await runProfileTakes(stopped.session, "m1", "idle", takes, deps(s, f, 5));
	expect(resumed.stopped).toBeNull();
	expect(bodies).toHaveLength(3);
	expect(resumed.session.pending).toBeNull();
	expect(resumed.session.page?.kind).toBe("profile-takes");
});

test("profilePrompts lists what a plan would send, with no provider and no session change", () => {
	const s = session(2);
	const before = structuredClone(s);
	const prompts = profilePrompts(s, { boards: ["m1"], cells: [{ member: "m2", state: "working" }] });
	expect(prompts.map((p) => [p.member, p.state, p.references])).toEqual([
		["m1", null, 1],
		["m2", "working", 1],
	]);
	expect(prompts[0]?.prompt).toBe(profileJobs(s, boards("m1"))[0]?.prompt as string);
	expect(prompts[1]?.prompt.match(/^Cell \d+/gm)).toEqual(["Cell 2"]);
	expect(s).toEqual(before);
});

test("showProfilesPage draws nothing: the page comes from what the members hold", async () => {
	const s = session(1);
	const { f, bodies } = fakeFetch();
	const drawn = (await runProfileRound(s, boards("m1"), deps(s, f))).session;
	const m = member(drawn, "m1");
	Reflect.deleteProperty(m.profile.states, "error");
	m.profile.marks.error = "empty";
	const shown = showProfilesPage(drawn);
	expect(bodies).toHaveLength(1);
	expect(shown.stopped).toBeNull();
	const page = shown.session.page;
	expect(page?.kind).toBe("profiles");
	expect(page?.cells.map((c) => c.status)).toEqual(["ok", "ok", "ok", "ok", "empty", "ok"]);
	expect(page?.cells[4]?.blob).toBeNull();
	expect(page?.cells.every((c) => c.companion !== null)).toBe(true);
	expect(shown.session.rounds).toHaveLength(2);
	expect(() => showProfilesPage({ ...session(1), members: [] })).toThrow();
});

const sheetReply = (png: Uint8Array): Response =>
	Response.json({ data: [{ b64_json: Buffer.from(png).toString("base64") }], usage: { cost: 0.05 } });

test("a close-up that crosses 20 px into both neighbours' cells: nothing throws and every cell stays repairable", async () => {
	const s = session(1);
	const { f } = fakeFetch(() => sheetReply(wideSheet(20)));
	await drawProfiles(s, 1, boards("m1"), deps(s, f));
	const m = member(s, "m1");
	// What the cutter gives today, recorded so a change to it shows here.
	expect(m.profile.marks).toEqual(Object.fromEntries(STATE_ORDER.map((st) => [st, "ok"])));
	for (const st of STATE_ORDER) {
		const mark = m.profile.marks[st];
		expect(["ok", "ambiguous", "empty"]).toContain(mark as string);
		expect(m.profile.states[st] !== undefined).toBe(mark !== "empty");
	}
	saveSession(s);
	expect(loadSession(s.id).members[0]?.profile).toEqual(m.profile);
});

test("a single close-up that fills its cell edge to edge is cut and stored", async () => {
	const s = session(1);
	const first = fakeFetch();
	await drawProfiles(s, 1, boards("m1"), deps(s, first.f));
	const before = { ...member(s, "m1").profile.states };
	const { f } = fakeFetch(() => sheetReply(wideSheet(0, 1)));
	await drawProfiles(s, 2, { boards: [], cells: [{ member: "m1", state: "working" }] }, deps(s, f));
	const m = member(s, "m1");
	expect(m.profile.marks.working).toBe("ok");
	expect(decodePng(getBlob(m.profile.states.working as string)).w).toBe(CELL);
	for (const st of STATE_ORDER) if (st !== "working") expect(m.profile.states[st]).toBe(before[st] as string);
});

function blobCount(root: string): number {
	const blobsDir = join(root, "blobs");
	try {
		return readdirSync(blobsDir).reduce((n, sub) => n + readdirSync(join(blobsDir, sub)).length, 0);
	} catch {
		return 0;
	}
}

test("an invalid profile plan fails before composing or storing any reference blobs", async () => {
	const s = session(2);
	const before = blobCount(dir);
	const { f, bodies } = fakeFetch();
	await expect(
		runProfileRound(s, { boards: ["m1"], cells: [{ member: "zz", state: "idle" }] }, deps(s, f)),
	).rejects.toThrow("zz");
	expect(bodies).toHaveLength(0);
	expect(loadEvents(s)).toEqual([]);
	expect(blobCount(dir)).toBe(before);
});

test("an accepted member with no state pictures is refused before round-start", async () => {
	const s = session(1);
	(s.members[0] as Member).states = {};
	const { f, bodies } = fakeFetch();
	await expect(runProfileRound(s, boards("m1"), deps(s, f))).rejects.toThrow("m1");
	expect(bodies).toHaveLength(0);
	expect(loadEvents(s)).toEqual([]);
});

test("profilesPage reuses unchanged members' placed blobs and recomputes when a state changes or is removed", async () => {
	const s = session(2);
	const { f } = fakeFetch();
	const first = (await runProfileRound(s, boards("m1", "m2"), deps(s, f))).session;
	const firstM1 = (first.page?.cells ?? []).filter((c) => c.member === "m1");
	const firstM2 = (first.page?.cells ?? []).filter((c) => c.member === "m2");

	// Redraw one state of m1; m2's close-ups did not change and keep the exact same placed blobs,
	// while m1's redrawn state gets a fresh placed blob.
	const second = (await runProfileRound(first, { boards: [], cells: [{ member: "m1", state: "done" }] }, deps(s, f)))
		.session;
	const secondM1 = (second.page?.cells ?? []).filter((c) => c.member === "m1");
	const secondM2 = (second.page?.cells ?? []).filter((c) => c.member === "m2");
	expect(secondM2.map((c) => c.blob)).toEqual(firstM2.map((c) => c.blob));
	expect(secondM1[5]?.blob).not.toBe(firstM1[5]?.blob as string);

	// Removing a state from m1 recomputes m1's square canvas rather than reusing stale blobs.
	const edited = structuredClone(second);
	const m1 = member(edited, "m1");
	Reflect.deleteProperty(m1.profile.states, "done");
	m1.profile.marks.done = "empty";
	const shown = showProfilesPage(edited).session;
	const shownM1 = (shown.page?.cells ?? []).filter((c) => c.member === "m1");
	expect(shownM1[5]?.status).toBe("empty");
	expect(shownM1[5]?.blob).toBeNull();
	expect(shownM1.slice(0, 5).every((c) => c.blob !== null)).toBe(true);
});

test("profileJobs composes shared member references once across multiple cell redraws", async () => {
	const s = session(1);
	const { f } = fakeFetch();
	const drawn = (await runProfileRound(s, boards("m1"), deps(s, f))).session;
	const jobs = profileJobs(drawn, {
		boards: [],
		cells: [
			{ member: "m1", state: "idle" },
			{ member: "m1", state: "working" },
			{ member: "m1", state: "done" },
		],
	});
	expect(jobs).toHaveLength(3);
	expect(jobs[0]?.references).toEqual(jobs[1]?.references);
	expect(jobs[1]?.references).toEqual(jobs[2]?.references);
	const closeups = closeupReference(member(drawn, "m1"));
	expect(closeups).not.toBeNull();
	expect(jobs[0]?.references).toEqual([fullReference(member(drawn, "m1")), closeups as string]);
});
