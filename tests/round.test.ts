import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Rgba, decodePng, encodePng } from "../src/image/png";
import { Ledger } from "../src/money/ledger";
import { type Receipt, appendRenewal, readReceipts } from "../src/money/receipts";
import { renderPage } from "../src/page/render";
import type { Idea, Style } from "../src/prompt/compose";
import { FACE_DEFAULT_LINE, STATE_CONTRACT } from "../src/prompt/contract";
import { type Credit, RESERVATION_USD } from "../src/provider/credit";
import { aspectRatio } from "../src/provider/request";
import { MAX_BATCH, draw, priceKey } from "../src/round/draw";
import {
	runCastRound,
	runGridRound,
	runReplacements,
	runStateRedraws,
	runStateSheets,
	runTakes,
	showStatesPage,
} from "../src/round/run";
import { addFillIns, applySubmission } from "../src/session/cast";
import { readEvents } from "../src/session/log";
import {
	type Member,
	type PageRecord,
	type Session,
	loadSession,
	newSession,
	pageFile,
	registerIdeas,
	registerStyles,
	saveSession,
} from "../src/session/model";
import { STATE_ORDER } from "../src/state";
import { getBlob } from "../src/store/cas";
import { readImageRecords } from "../src/store/records";
import { sub, until } from "./page-helpers";
import { type Body, CELL, creditOf, deps, fakeFetch, ok, sheetFor } from "./provider-fixture";

let dir: string;
let savedData: string | undefined;
let savedUrl: string | undefined;

beforeEach(() => {
	savedData = process.env.FORGE_DATA_DIR;
	savedUrl = process.env.FORGE_PROVIDER_URL;
	dir = mkdtempSync(join(tmpdir(), "forge-round-"));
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

function renewAfterFinishes(session: string, receipts: Receipt[]): void {
	if (receipts.length === 0) throw new Error("expected finished receipts to renew");
	const finishes = receipts.map((r) => {
		if (r.finishedAt === null) throw new Error(`expected receipt ${r.id} to be finished`);
		return Date.parse(r.finishedAt);
	});
	appendRenewal(session, {
		at: new Date(Math.max(...finishes) + 1).toISOString(),
		limitUsd: 5,
		clears: receipts.map((r) => r.id),
	});
}

const ideas: Idea[] = Array.from({ length: 16 }, (_, i) => ({ id: `i${i + 1}`, text: `idea number ${i + 1}` }));
const pixel: Style = { id: "pixel", text: "16-bit pixel art" };
const ink: Style = { id: "ink", text: "ink wash" };
const sixteen = ideas.map((idea, i) => ({ idea, style: i % 2 === 0 ? pixel : ink }));

function stoppedSession(accepted: Record<string, boolean>): Session {
	let s = newSession("a cactus garden");
	s = registerIdeas(s, [
		{ id: "barrel", text: "barrel cactus in a terracotta pot" },
		{ id: "agave", text: "an agave" },
		{ id: "rune", text: "a rune stone" },
	]);
	s = registerStyles(s, [pixel, ink]);
	const members: Member[] = Object.entries(accepted).map(([idea, acc]) => ({
		idea,
		style: "pixel",
		accepted: acc,
		sheet: null,
		states: {},
		poses: {},
		marks: {},
		castDrawings: {},
		profile: { states: {}, marks: {} },
	}));
	return { ...s, stopped: true, workingStyle: "pixel", target: members.length, members };
}

const refShas = (body: Body): string[] =>
	(body.input_references ?? []).map((r) => {
		const b64 = r.image_url.url.split(",")[1] ?? "";
		return new Bun.CryptoHasher("sha256").update(Buffer.from(b64, "base64")).digest("hex");
	});

test("a 16-cell round over two 3x3 images (9 + 7) records 16 cells bound to their ideas", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch();
	const { session, stopped } = await runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 9 }, deps(s, f));

	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(2);
	expect(bodies.map((b) => b.prompt.match(/^Cell \d+/gm)?.length)).toEqual([9, 7]);
	const page = session.page;
	if (!page) throw new Error("no page");
	expect(page.kind).toBe("grid");
	expect(page.cells.map((c) => c.index)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
	expect(page.cells.map((c) => [c.idea, c.style])).toEqual(sixteen.map((c) => [c.idea.id, c.style.id]));
	for (const c of page.cells) {
		expect(c.status).toBe("ok");
		expect(decodePng(getBlob(c.blob as string)).w).toBeLessThan(CELL);
	}
	expect(new Set(page.cells.map((c) => c.blob)).size).toBe(16);
	expect(session.ideas.i16).toEqual(ideas[15]);
	expect(session.styles.ink).toEqual(ink);

	const receipts = readReceipts(s.id);
	expect(receipts.map((r) => [r.key, r.ok, r.billedUsd, r.round])).toEqual([
		["square", true, 0.05, 1],
		["square", true, 0.05, 1],
	]);
	const records = readImageRecords();
	expect(records.map((r) => r.receipt).sort()).toEqual(receipts.map((r) => r.id).sort());
	expect(records.map((r) => r.sha256 as string | null).sort()).toEqual(receipts.map((r) => r.imageSha).sort());

	expect(session.rounds).toHaveLength(1);
	expect(session.rounds[0]?.pageId).toBe(page.id);
	expect(session.rounds[0]?.readyAt).not.toBeNull();
	const events = readEvents(s.id);
	expect(events.map((e) => e.kind)).toEqual(["round-start", "page-ready"]);
	expect(events[1]?.data).toEqual({ pageId: page.id });
	expect(s.page).toBeNull();
});

const pageRecord = (s: Session, pageId: string): PageRecord =>
	JSON.parse(readFileSync(pageFile(s.id, pageId), "utf8")) as PageRecord;

test("a grid round writes its page file with every cell's idea, style, status and source image", async () => {
	const s = newSession("a cactus garden");
	const { f } = fakeFetch((b) =>
		b.prompt.includes("Cell 1: idea number 1 ")
			? Response.json({ error: "boom", usage: { cost: 0.03 } }, { status: 500 })
			: null,
	);
	const four = sixteen.slice(0, 4);
	const { session } = await runGridRound(s, four, { cols: 2, rows: 1, perImage: 2 }, deps(s, f));
	const page = session.page;
	if (!page) throw new Error("no page");
	const drawn = readReceipts(s.id).find((r) => r.ok)?.imageSha as string;
	expect(drawn).toMatch(/^[0-9a-f]{64}$/);
	expect(readImageRecords().map((r) => r.sha256)).toEqual([drawn]);

	const record = pageRecord(s, page.id);
	expect([record.id, record.kind, record.round]).toEqual([page.id, "grid", 1]);
	expect(record.startedAt).toBe(session.rounds[0]?.startedAt as string);
	expect(record.readyAt).toBe(session.rounds[0]?.readyAt as string);
	expect(record.cells.map((c) => [c.index, c.idea, c.style, c.status, c.blob, c.source])).toEqual([
		[1, "i1", "pixel", "failed", null, null],
		[2, "i2", "ink", "failed", null, null],
		[3, "i3", "pixel", "ok", page.cells[2]?.blob as string, { image: drawn, cell: 0 }],
		[4, "i4", "ink", "ok", page.cells[3]?.blob as string, { image: drawn, cell: 1 }],
	]);
	for (const c of record.cells)
		expect(Object.keys(c).sort()).toEqual([...Object.keys(page.cells[0] ?? {}), "source"].sort());

	// A later round's page does not overwrite this one.
	const later = await runGridRound(session, four.slice(2), { cols: 2, rows: 1, perImage: 2 }, deps(s, f));
	expect(later.session.page?.id).not.toBe(page.id);
	expect(pageRecord(s, page.id)).toEqual(record);
	expect(existsSync(pageFile(s.id, later.session.page?.id as string))).toBe(true);
});

test("a states round's page file names the sheet and cell each state was cut from", async () => {
	const s = stoppedSession({ barrel: true });
	const { f } = fakeFetch();
	const { session } = await runStateSheets(s, ["barrel"], deps(s, f));
	const sheet = session.members[0]?.sheet as string;
	const record = pageRecord(s, session.page?.id as string);
	expect(record.kind).toBe("states");
	expect(record.cells.map((c) => [c.state, c.source])).toEqual(
		STATE_ORDER.map((st, i) => [st, { image: sheet, cell: i }]),
	);
	// Shown again from what the member holds: nothing is drawn in that round, so no source.
	const again = showStatesPage(session);
	expect(pageRecord(s, again.session.page?.id as string).cells.map((c) => c.source)).toEqual(Array(6).fill(null));
});

test("a failed call marks only its cells failed, leaves a finished receipt with its bill, and the round continues", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch((b) =>
		b.prompt.includes("Cell 1: idea number 1 ")
			? Response.json({ error: "boom", usage: { cost: 0.03 } }, { status: 500 })
			: null,
	);
	const d = deps(s, f);
	// Eight images of two cells each: two batches (6 + 2), the failure in the first.
	const { session, stopped } = await runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 2 }, d);

	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(8);
	const cells = session.page?.cells ?? [];
	expect(cells.map((c) => c.status)).toEqual([...Array(2).fill("failed"), ...Array(14).fill("ok")]);
	expect(cells.slice(0, 2).map((c) => [c.idea, c.blob])).toEqual([
		["i1", null],
		["i2", null],
	]);
	const failed = readReceipts(s.id).filter((r) => r.ok === false);
	expect(failed).toHaveLength(1);
	expect(failed[0]?.billedUsd).toBe(0.03);
	expect(failed[0]?.finishedAt).not.toBeNull();
	expect(d.ledger.billed).toBeCloseTo(0.03 + 7 * 0.05, 9);
	expect(readImageRecords()).toHaveLength(7);
});

test("six take descriptions send six distinct prompts", async () => {
	const s = stoppedSession({ barrel: true });
	const { f, bodies } = fakeFetch();
	const d = deps(s, f);
	const drawn = await runStateSheets(s, ["barrel"], d);
	const sheet = drawn.session.members[0]?.sheet as string;
	expect(sheet).toMatch(/^[0-9a-f]{64}$/);

	const takes = ["the pot tips over", "a spine snaps", "it wilts", "sparks fly", "it frowns", "water spills"];
	const { session, stopped } = await runTakes(drawn.session, "barrel", "error", takes, d);
	expect(stopped).toBeNull();
	const sent = bodies.slice(1);
	expect(sent).toHaveLength(6);
	expect(new Set(sent.map((b) => b.prompt)).size).toBe(6);
	sent.forEach((b, i) => {
		expect(b.prompt).toContain(`Take: ${takes[i]}`);
		expect(refShas(b)).toEqual([sheet]);
	});
	const page = session.page;
	expect(page?.kind).toBe("takes");
	expect(page?.cells.map((c) => [c.index, c.member, c.state, c.take])).toEqual(
		takes.map((t, i) => [i + 1, "barrel", "error", t]),
	);
	for (const c of page?.cells ?? []) {
		expect(c.status).toBe("ok");
		// The take on the canvas it shares with the member's other five states.
		const shown = decodePng(getBlob(c.blob as string));
		expect(Object.keys(c.beside ?? {})).toEqual(STATE_ORDER.filter((st) => st !== "error"));
		for (const sha of Object.values(c.beside ?? {})) {
			const other = decodePng(getBlob(sha as string));
			expect([other.w, other.h]).toEqual([shown.w, shown.h]);
		}
		expect(c.cut).not.toBe(c.blob);
	}
	expect(
		readReceipts(s.id)
			.slice(1)
			.map((r) => r.key),
	).toEqual(Array(6).fill("landscape+refs"));
	for (const b of sent) expect(b.aspect_ratio).toBe("3:2");
	const record = pageRecord(s, page?.id as string);
	expect(record.cells.map((c) => c.source?.cell)).toEqual(Array(6).fill(STATE_ORDER.indexOf("error")));
	expect(session.members[0]?.states).toEqual(drawn.session.members[0]?.states as Member["states"]);

	await expect(runTakes(drawn.session, "barrel", "error", ["only one"], d)).rejects.toThrow("at least two");
	await expect(runTakes(drawn.session, "barrel", "error", ["same", "same"], d)).rejects.toThrow("duplicate");
	expect(bodies).toHaveLength(7);
});

test("a refused batch stops before any call", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch();
	const { session, stopped } = await runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 9 }, deps(s, f, 0.1));

	expect(stopped).toBe("limit");
	expect(bodies).toHaveLength(0);
	expect(readReceipts(s.id)).toEqual([]);
	expect(session.page?.kind).toBe("limit");
	expect(readEvents(s.id).map((e) => e.kind)).toEqual(["round-start", "limit", "page-ready"]);

	// No renewal at all admits nothing either.
	const t = newSession("another");
	const none = await runGridRound(
		t,
		sixteen,
		{ cols: 3, rows: 3, perImage: 9 },
		{
			fetch: f,
			apiKey: "k",
			ledger: Ledger.load(t.id),
			credit: creditOf(100),
		},
	);
	expect(none.stopped).toBe("limit");
	expect(bodies).toHaveLength(0);
});

test("state sheets are drawn only for accepted members", async () => {
	const s = stoppedSession({ barrel: true, agave: false });
	const { f, bodies } = fakeFetch();
	const d = deps(s, f);
	await expect(runStateSheets(s, ["agave"], d)).rejects.toThrow("not accepted");
	expect(bodies).toHaveLength(0);

	const { session, stopped } = await runStateSheets(s, ["barrel"], d);
	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(1);
	expect(bodies[0]?.prompt).toContain("Character: barrel cactus in a terracotta pot");
	expect(bodies[0]?.prompt).toContain(FACE_DEFAULT_LINE);
	expect(bodies[0]?.input_references).toBeUndefined();
	expect(readReceipts(s.id).map((r) => r.key)).toEqual(["landscape"]);

	const barrel = session.members.find((m) => m.idea === "barrel") as Member;
	const agave = session.members.find((m) => m.idea === "agave") as Member;
	expect(Object.keys(barrel.states)).toEqual([...STATE_ORDER]);
	expect(barrel.poses).toEqual(STATE_CONTRACT);
	expect(barrel.sheet).toBe(readImageRecords()[0]?.sha256 as string);
	expect(agave.states).toEqual({});
	expect(agave.sheet).toBeNull();

	// Member.states holds the pre-canvas cuts (sizes differ); the page shows them on one canvas.
	const cutSizes = new Set(Object.values(barrel.states).map((b) => decodePng(getBlob(b as string)).w));
	expect(cutSizes.size).toBeGreaterThan(1);
	const page = session.page;
	expect(page?.kind).toBe("states");
	expect(page?.cells.map((c) => [c.index, c.member, c.state])).toEqual(
		STATE_ORDER.map((st, i) => [i + 1, "barrel", st]),
	);
	const shown = new Set(page?.cells.map((c) => `${decodePng(getBlob(c.blob as string)).w}`));
	expect(shown.size).toBe(1);
	expect(page?.cells.map((c) => c.cut)).toEqual(STATE_ORDER.map((st) => barrel.states[st] as string));
});

test("a face policy constraint drops the default face line from the state sheet prompt", async () => {
	const s = {
		...stoppedSession({ barrel: true }),
		constraints: { ...newSession("x").constraints, facePolicy: "no faces" },
	};
	const { f, bodies } = fakeFetch();
	await runStateSheets({ ...s, specialization: "error: the pot cracks" }, ["barrel"], deps(s, f));
	expect(bodies[0]?.prompt).not.toContain(FACE_DEFAULT_LINE);
	expect(bodies[0]?.prompt).toContain("error: the pot cracks");
});

test("replacements send the accepted sheet as references", async () => {
	const s = stoppedSession({ barrel: true });
	const { f, bodies } = fakeFetch();
	const d = deps(s, f);
	const drawn = await runStateSheets(s, ["barrel"], d);
	const before = drawn.session.members[0] as Member;

	const { session, stopped } = await runReplacements(
		drawn.session,
		[
			{ member: "barrel", state: "done" },
			{ member: "barrel", state: "error" },
		],
		d,
	);
	expect(stopped).toBeNull();
	const sent = bodies.slice(1);
	expect(sent).toHaveLength(2);
	for (const b of sent) expect(refShas(b)).toEqual([before.sheet as string]);
	expect(sent.map((b) => b.prompt.includes("Redraw only the done state"))).toEqual([true, false]);
	expect(
		readReceipts(s.id)
			.slice(1)
			.map((r) => r.key),
	).toEqual(["landscape+refs", "landscape+refs"]);
	for (const b of sent) expect(b.aspect_ratio).toBe("3:2");
	// Each replacement is cut from its own state's cell of a 3x2 image.
	const record = pageRecord(s, session.page?.id as string);
	expect(record.cells.filter((c) => c.source !== null).map((c) => [c.state, c.source?.cell])).toEqual([
		["error", STATE_ORDER.indexOf("error")],
		["done", STATE_ORDER.indexOf("done")],
	]);

	const after = session.members[0] as Member;
	expect(after.sheet).toBe(before.sheet);
	// Drawn in its own cell of the sheet's layout, a replacement comes back at the sheet's scale.
	const dims = (sha: string | undefined): number[] => {
		const img = decodePng(getBlob(sha as string));
		return [img.w, img.h];
	};
	for (const st of ["done", "error"] as const) expect(dims(after.states[st])).toEqual(dims(before.states[st]));
	for (const st of STATE_ORDER) {
		if (st === "done" || st === "error") expect(after.states[st]).not.toBe(before.states[st]);
		else expect(after.states[st]).toBe(before.states[st]);
	}
	expect(session.page?.kind).toBe("states");
	expect(session.rounds).toHaveLength(2);

	const unaccepted = stoppedSession({ barrel: false });
	await expect(runReplacements(unaccepted, [{ member: "barrel", state: "done" }], d)).rejects.toThrow("not accepted");
});

test("a replacement drawn in another cell than its state's leaves that state empty", async () => {
	const s = stoppedSession({ barrel: true });
	const { f } = fakeFetch((b) =>
		b.prompt.includes("Redraw only the done state") ? ok(`${b.prompt}\n[cell 1]`) : null,
	);
	const d = deps(s, f);
	const drawn = await runStateSheets(s, ["barrel"], d);
	const before = drawn.session.members[0] as Member;
	const { session } = await runReplacements(drawn.session, [{ member: "barrel", state: "done" }], d);
	const after = session.members[0] as Member;
	expect(after.marks.done).toBe("empty");
	expect(after.states.done).toBe(before.states.done);
	expect(session.page?.cells.find((c) => c.state === "done")?.status).toBe("empty");
	const strays = readEvents(s.id).filter((e) => e.kind === "stray-cells");
	expect(strays.map((e) => (e.data as { state: string; cells: number[] }).cells)).toEqual([[0]]);
});

test("a replacement or take with a drawing outside its state's cell is marked stray and logged", async () => {
	const s = stoppedSession({ barrel: true });
	const { f } = fakeFetch((b) =>
		b.prompt.includes("Redraw only the done state") ? ok(`${b.prompt}\n[also 5]`) : null,
	);
	const d = deps(s, f);
	const drawn = await runStateSheets(s, ["barrel"], d);
	const replaced = await runReplacements(drawn.session, [{ member: "barrel", state: "done" }], d);
	const after = replaced.session.members[0] as Member;
	expect(after.marks.done).toBe("stray");
	expect(after.states.done).not.toBe(drawn.session.members[0]?.states.done);
	expect(replaced.session.page?.cells.find((c) => c.state === "done")?.status).toBe("stray");

	const takes = await runTakes(replaced.session, "barrel", "error", ["it frowns [also 1]", "a spine snaps"], d);
	expect(takes.session.page?.cells.map((c) => c.status)).toEqual(["stray", "ok"]);
	const sheet = after.sheet as string;
	const strays = readEvents(s.id)
		.filter((e) => e.kind === "stray-cells")
		.map((e) => e.data as { round: number; image: string; state: string; cells: number[] });
	expect(strays.map((e) => [e.state, e.cells])).toEqual([
		["done", [4]],
		["error", [0]],
	]);
	for (const e of strays) expect(e.image).not.toBe(sheet);
	// Each event names the image its own call returned, as that call's receipt records it.
	const receipts = readReceipts(s.id);
	const callSha = (needle: string): string | null => {
		const record = readImageRecords().find((r) => r.prompt.includes(needle));
		return receipts.find((r) => r.id === record?.receipt)?.imageSha ?? null;
	};
	const shas = [callSha("Redraw only the done state"), callSha("Take: it frowns")];
	for (const sha of shas) expect(sha).toMatch(/^[0-9a-f]{64}$/);
	expect(strays.map((e) => e.image)).toEqual(shas as string[]);
});

test("a paid image the compiler cannot cut fails only its cells and logs compile-failed with its image", async () => {
	const s = newSession("a cactus garden");
	// A 1x1 PNG is a valid image too small to cut into a 2x1 grid.
	const tiny = encodePng({ w: 1, h: 1, buf: new Uint8Array([255, 0, 255, 255]) });
	const { f, bodies } = fakeFetch((b) =>
		b.prompt.includes("Cell 1: idea number 1 ")
			? Response.json({ data: [{ b64_json: Buffer.from(tiny).toString("base64") }], usage: { cost: 0.05 } })
			: null,
	);
	const { session, stopped } = await runGridRound(
		s,
		sixteen.slice(0, 4),
		{ cols: 2, rows: 1, perImage: 2 },
		deps(s, f),
	);

	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(2);
	expect(session.page?.cells.map((c) => [c.status, c.blob === null])).toEqual([
		["failed", true],
		["failed", true],
		["ok", false],
		["ok", false],
	]);
	// The call itself succeeded and was paid for: its receipt and image record stand.
	const receipts = readReceipts(s.id);
	expect(receipts.map((r) => r.ok)).toEqual([true, true]);
	const uncut = readImageRecords().find((r) => r.prompt.includes("Cell 1: idea number 1 "));
	expect(uncut?.sha256).toMatch(/^[0-9a-f]{64}$/);
	const failed = readEvents(s.id).filter((e) => e.kind === "compile-failed");
	expect(failed).toHaveLength(1);
	expect(failed[0]?.data).toMatchObject({ round: 1, image: uncut?.sha256 as string });
	expect((failed[0]?.data as { error: string }).error).toContain("too small");
	const record = pageRecord(s, session.page?.id as string);
	expect(record.cells.map((c) => c.source === null)).toEqual([true, true, false, false]);
});

test("a round never holds more than MAX_BATCH calls in flight", async () => {
	const s = newSession("a cactus garden");
	let inFlight = 0;
	let peak = 0;
	const { f: inner } = fakeFetch();
	const f = (async (url: string, init: RequestInit) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		await Bun.sleep(5);
		inFlight--;
		return inner(url, init);
	}) as unknown as typeof fetch;
	// Eight images of two cells each, with credit for far more than eight calls at once.
	const { stopped } = await runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 2 }, deps(s, f, 5, creditOf(1000)));

	expect(stopped).toBeNull();
	expect(readReceipts(s.id)).toHaveLength(8);
	expect(peak).toBe(MAX_BATCH);
});

test("a round's ledger, loaded fresh from disk, counts an earlier round's spend", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch((b) => ok(b.prompt, 0.1));
	// A limit that admits one round of two square calls, but not a second.
	const first = await runGridRound(s, sixteen.slice(0, 2), { cols: 1, rows: 1, perImage: 1 }, deps(s, f, 0.25));
	expect(first.stopped).toBeNull();
	expect(bodies).toHaveLength(2);

	// A new process: nothing carries over but the receipts and renewals on disk.
	const fresh = { fetch: f, apiKey: "test-key", ledger: Ledger.load(s.id), credit: creditOf(100) };
	expect(fresh.ledger.billed).toBeCloseTo(0.2, 9);
	const second = await runGridRound(first.session, sixteen.slice(2, 4), { cols: 1, rows: 1, perImage: 1 }, fresh);
	expect(second.stopped).toBe("limit");
	expect(bodies).toHaveLength(2);
	expect((readEvents(s.id).find((e) => e.kind === "limit")?.data as { billedUsd: number }).billedUsd).toBeCloseTo(
		0.2,
		9,
	);
});

test("grid and sheet requests send the aspect ratio of their layout", async () => {
	const s = newSession("a cactus garden");
	const t = stoppedSession({ barrel: true });
	const { f, bodies } = fakeFetch();
	await runGridRound(s, sixteen.slice(0, 9), { cols: 3, rows: 3, perImage: 9 }, deps(s, f));
	await runGridRound(s, sixteen.slice(0, 2), { cols: 2, rows: 1, perImage: 2 }, deps(s, f));
	await runStateSheets(t, ["barrel"], deps(t, f));
	expect(bodies.map((b) => b.aspect_ratio)).toEqual(["1:1", "16:9", "3:2"]);
	expect(readReceipts(s.id).map((r) => r.key)).toEqual(["square", "landscape"]);
	expect(readReceipts(t.id).map((r) => r.key)).toEqual(["landscape"]);
});

test("a returned image whose shape differs from its price key logs one shape-mismatch and still bills", async () => {
	const s = newSession("a cactus garden");
	// The provider ignores aspect_ratio: a 3x2 request comes back square.
	const { f } = fakeFetch((b) => ok(b.prompt.replace("3 columns x 2 rows", "3 columns x 3 rows")));
	await runGridRound(s, sixteen.slice(0, 6), { cols: 3, rows: 2, perImage: 6 }, deps(s, f));

	const receipts = readReceipts(s.id);
	expect(receipts.map((r) => [r.key, r.ok, r.billedUsd])).toEqual([["landscape", true, 0.05]]);
	const mismatches = readEvents(s.id).filter((e) => e.kind === "shape-mismatch");
	expect(mismatches.map((e) => e.data)).toEqual([
		{ round: 1, receipt: receipts[0]?.id, key: "landscape", width: 300, height: 300 },
	]);
});

test("a returned image matching its price key logs no shape-mismatch", async () => {
	const s = newSession("a cactus garden");
	const { f } = fakeFetch();
	await runGridRound(s, sixteen.slice(0, 6), { cols: 3, rows: 2, perImage: 6 }, deps(s, f));
	expect(readEvents(s.id).filter((e) => e.kind === "shape-mismatch")).toEqual([]);
});

test("a layout asks for a 1:1 aspect ratio exactly when its price key is square", () => {
	for (let cols = 1; cols <= 6; cols++)
		for (let rows = 1; rows <= 6; rows++) {
			if (cols < rows) {
				expect(() => priceKey(cols, rows, false)).toThrow();
				expect(() => aspectRatio(cols, rows)).toThrow();
				continue;
			}
			expect(aspectRatio(cols, rows) === "1:1").toBe(priceKey(cols, rows, false) === "square");
		}
});

test("a null bill stops the next batch with limit", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch((b) => (b.prompt.includes("idea number 3 ") ? ok(b.prompt, null) : null));
	const { session, stopped } = await runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 2 }, deps(s, f));

	expect(stopped).toBe("limit");
	expect(bodies).toHaveLength(6);
	expect(readReceipts(s.id).filter((r) => r.billedUsd === null && r.finishedAt !== null)).toHaveLength(1);
	expect(session.page?.kind).toBe("limit");
	expect(readEvents(s.id).map((e) => e.kind)).toEqual(["round-start", "limit", "page-ready"]);
});

test("an over-allowance bill sets a limit page, stops with ceiling and logs over-allowance", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch((b) => (b.prompt.includes("idea number 3 ") ? ok(b.prompt, 0.5) : null));
	const { session, stopped } = await runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 2 }, deps(s, f));

	expect(stopped).toBe("ceiling");
	expect(bodies).toHaveLength(6);
	expect(readReceipts(s.id).every((r) => r.finishedAt !== null)).toBe(true);
	expect(session.page?.kind).toBe("limit");
	const events = readEvents(s.id);
	expect(events.map((e) => e.kind)).toEqual(["round-start", "over-allowance", "page-ready"]);
	const breach = readReceipts(s.id).find((r) => r.billedUsd === 0.5);
	expect((events[1]?.data as { receipt: string }).receipt).toBe(breach?.id as string);
});

test("a single-batch cast ceiling stop keeps ok and ambiguous drawings through renewal", async () => {
	const s = stoppedSession({ barrel: false, rune: false });
	s.ideas.rune = { id: "rune", text: "a rune stone [split 2]" };
	s.alternativeStyle = "ink";
	const { f, bodies } = fakeFetch((b) => ok(b.prompt, 0.5));
	const layout = { cols: 2, rows: 1, perImage: 2 };
	const first = await runCastRound(s, layout, deps(s, f));
	expect(first.stopped).toBe("ceiling");
	expect(first.session.page?.kind).toBe("limit");
	expect(bodies).toHaveLength(2);
	expect(first.session.members.map((m) => m.castDrawings.pixel?.status)).toEqual(["ok", "ambiguous"]);
	expect(first.session.members.map((m) => m.castDrawings.ink?.status)).toEqual(["ok", "ambiguous"]);
	expect(s.members.every((m) => Object.keys(m.castDrawings).length === 0)).toBe(true);

	saveSession(first.session);
	renewAfterFinishes(s.id, readReceipts(s.id));
	const second = await runCastRound(loadSession(s.id), layout, {
		credit: creditOf(100),
		fetch: f,
		apiKey: "test-key",
		ledger: Ledger.load(s.id),
	});
	expect(second.stopped).toBeNull();
	expect(second.session.page?.kind).toBe("cast");
	expect(bodies).toHaveLength(2);
	expect(readReceipts(s.id)).toHaveLength(2);
	expect(second.session.page?.cells.map((c) => [c.blob, c.status])).toEqual([
		[first.session.members[0]?.castDrawings.pixel?.blob, "ok"],
		[first.session.members[1]?.castDrawings.pixel?.blob, "ambiguous"],
		[first.session.members[0]?.castDrawings.ink?.blob, "ok"],
		[first.session.members[1]?.castDrawings.ink?.blob, "ambiguous"],
	]);
});

test("a cast stopped before a later batch redraws only the cells it never drew", async () => {
	const s = addFillIns({ ...stoppedSession({ barrel: false, rune: false }), target: 7 }, ideas.slice(0, 5));
	const { f, bodies } = fakeFetch((b) => ok(b.prompt, 0.06));
	const layout = { cols: 1, rows: 1, perImage: 1 };
	const first = await runCastRound(s, layout, deps(s, f, 0.4));
	expect(first.stopped).toBe("limit");
	expect(first.session.page?.kind).toBe("limit");
	expect(bodies).toHaveLength(6);
	expect(first.session.members.slice(0, 6).map((m) => m.castDrawings.pixel?.status)).toEqual([
		"ok",
		"ok",
		"ok",
		"ok",
		"ok",
		"ok",
	]);
	expect(first.session.members[6]?.castDrawings).toEqual({});

	const second = await runCastRound(first.session, layout, deps(s, f));
	expect(second.stopped).toBeNull();
	expect(second.session.page?.kind).toBe("cast");
	expect(bodies).toHaveLength(7);
	expect(bodies[6]?.prompt).toContain("idea number 5");
	expect(second.session.page?.cells.every((c) => c.blob !== null && c.status === "ok")).toBe(true);
	expect(second.session.page?.cells.slice(0, 6).map((c) => c.blob)).toEqual(
		first.session.members.slice(0, 6).map((m) => m.castDrawings.pixel?.blob),
	);
});

test("runCastRound reuses an earlier cast drawing without a new call", async () => {
	let s = stoppedSession({ barrel: false, rune: false });
	s = {
		...s,
		target: 3,
		picks: [
			{ round: 1, cell: 1, idea: "barrel", style: "pixel", at: "2026-10-23T00:00:00Z" },
			{ round: 1, cell: 2, idea: "rune", style: "pixel", at: "2026-10-23T00:00:01Z" },
			{ round: 1, cell: 3, idea: "barrel", style: "ink", at: "2026-10-23T00:00:02Z" },
		],
	};
	const { f, bodies } = fakeFetch();
	const d = deps(s, f);
	const layout = { cols: 2, rows: 2, perImage: 4 };
	const first = await runCastRound(s, layout, d);
	expect(first.stopped).toBeNull();
	expect(bodies).toHaveLength(1);
	expect(first.session.page?.kind).toBe("cast");
	expect(first.session.page?.cells.map((c) => [c.index, c.member, c.idea, c.style])).toEqual([
		[1, "barrel", "barrel", "pixel"],
		[2, "rune", "rune", "pixel"],
		[3, "barrel", "barrel", "ink"],
		[4, "rune", "rune", "ink"],
	]);

	const grown = addFillIns(first.session, [{ id: "agave", text: "an agave" }]);
	const second = await runCastRound(grown, layout, d);
	expect(bodies).toHaveLength(2);
	expect(bodies[1]?.prompt).toContain("an agave");
	expect(bodies[1]?.prompt).not.toContain("barrel cactus");
	expect(bodies[1]?.prompt.match(/^Cell \d+/gm)).toHaveLength(2);
	const before = first.session.page?.cells ?? [];
	const after = second.session.page?.cells ?? [];
	expect(after.map((c) => [c.index, c.idea, c.style])).toEqual([
		[1, "barrel", "pixel"],
		[2, "rune", "pixel"],
		[3, "agave", "pixel"],
		[4, "barrel", "ink"],
		[5, "rune", "ink"],
		[6, "agave", "ink"],
	]);
	expect(after[0]?.blob).toBe(before[0]?.blob as string);
	expect(after[4]?.blob).toBe(before[3]?.blob as string);
	expect(after.every((c) => c.status === "ok" && c.blob !== null)).toBe(true);
	expect(readReceipts(s.id)).toHaveLength(2);
});

test("a cast reroll redraws only the members whose cast drawing failed", async () => {
	let s = stoppedSession({ barrel: false, rune: false });
	s = {
		...s,
		picks: [
			{ round: 1, cell: 1, idea: "barrel", style: "pixel", at: "2026-10-23T00:00:00Z" },
			{ round: 1, cell: 2, idea: "rune", style: "pixel", at: "2026-10-23T00:00:01Z" },
			{ round: 1, cell: 3, idea: "barrel", style: "ink", at: "2026-10-23T00:00:02Z" },
		],
	};
	let failInk = true;
	const { f, bodies } = fakeFetch((b) =>
		failInk && b.prompt.includes("style: ink wash")
			? Response.json({ error: "boom", usage: { cost: 0.03 } }, { status: 500 })
			: null,
	);
	const d = deps(s, f);
	// One image per style: the ink image fails, so the runner-up row is failed.
	const layout = { cols: 2, rows: 1, perImage: 2 };
	const first = await runCastRound(s, layout, d);
	expect(bodies).toHaveLength(2);
	const page = first.session.page;
	if (!page) throw new Error("no page");
	expect(page.cells.map((c) => [c.idea, c.style, c.status])).toEqual([
		["barrel", "pixel", "ok"],
		["rune", "pixel", "ok"],
		["barrel", "ink", "failed"],
		["rune", "ink", "failed"],
	]);

	const applied = applySubmission(first.session, sub(page.id, { reroll: true }));
	expect(applied.next).toBe("cast");
	failInk = false;
	const second = await runCastRound(applied.session, layout, d);
	expect(bodies).toHaveLength(3);
	expect(bodies[2]?.prompt).toContain("style: ink wash");
	expect(bodies[2]?.prompt.match(/^Cell \d+/gm)).toHaveLength(2);
	const after = second.session.page?.cells ?? [];
	expect(after.map((c) => c.status)).toEqual(["ok", "ok", "ok", "ok"]);
	expect(after.slice(0, 2).map((c) => c.blob)).toEqual(page.cells.slice(0, 2).map((c) => c.blob));
});

test("a cast submitted over an unclear drawing redraws only that member's working-style cell", async () => {
	let s = stoppedSession({ barrel: false, rune: false });
	s = {
		...s,
		ideas: { ...s.ideas, rune: { id: "rune", text: "a rune stone [split 2]" } },
		picks: [
			{ round: 1, cell: 1, idea: "barrel", style: "pixel", at: "2026-10-23T00:00:00Z" },
			{ round: 1, cell: 2, idea: "rune", style: "pixel", at: "2026-10-23T00:00:01Z" },
			{ round: 1, cell: 3, idea: "barrel", style: "ink", at: "2026-10-23T00:00:02Z" },
		],
	};
	const { f, bodies } = fakeFetch();
	const d = deps(s, f);
	const layout = { cols: 2, rows: 2, perImage: 4 };
	const first = await runCastRound(s, layout, d);
	const page = first.session.page;
	if (!page) throw new Error("no page");
	expect(page.cells.map((c) => [c.idea, c.style, c.status])).toEqual([
		["barrel", "pixel", "ok"],
		["rune", "pixel", "ambiguous"],
		["barrel", "ink", "ok"],
		["rune", "ink", "ok"],
	]);
	expect(first.session.members.map((m) => m.castDrawings.pixel?.status)).toEqual(["ok", "ambiguous"]);

	// Reroll keeps an unclear drawing (it is reused, still marked), with no new call.
	const rerolled = applySubmission(first.session, sub(page.id, { reroll: true }));
	const shown = await runCastRound(rerolled.session, layout, d);
	expect(bodies).toHaveLength(1);
	expect(shown.session.page?.cells.map((c) => c.status)).toEqual(["ok", "ambiguous", "ok", "ok"]);

	// Submitted with nothing marked: not accepted, and only rune's pixel drawing is drawn again.
	const shownPage = shown.session.page as NonNullable<Session["page"]>;
	const applied = applySubmission(shown.session, sub(shownPage.id));
	expect(applied.next).toBe("cast");
	const second = await runCastRound(applied.session, layout, d);
	expect(bodies).toHaveLength(2);
	expect(bodies[1]?.prompt.match(/^Cell \d+/gm)).toHaveLength(1);
	expect(bodies[1]?.prompt).toContain("a rune stone");
	expect(bodies[1]?.prompt).toContain("16-bit pixel art");
	expect(bodies[1]?.prompt).not.toContain("barrel cactus");
	const after = second.session.page?.cells ?? [];
	expect(after.map((c) => c.status)).toEqual(["ok", "ok", "ok", "ok"]);
	expect(after[1]?.blob).not.toBe(page.cells[1]?.blob as string);
	expect([after[0], after[2], after[3]].map((c) => c?.blob)).toEqual([0, 2, 3].map((i) => page.cells[i]?.blob));
	const accepted = applySubmission(second.session, sub(second.session.page?.id as string));
	expect(accepted.next).toBe("states");
});

test("showStatesPage builds a new states page from the members' states with no provider call", async () => {
	const s = stoppedSession({ barrel: true });
	const { f, bodies } = fakeFetch();
	const drawn = await runStateSheets(s, ["barrel"], deps(s, f));
	const { session, stopped } = showStatesPage(drawn.session);
	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(1);
	const before = drawn.session.page;
	const page = session.page;
	expect(page?.kind).toBe("states");
	expect(page?.id).not.toBe(before?.id as string);
	expect(page?.cells.map((c) => [c.index, c.member, c.state, c.cut, c.blob, c.status])).toEqual(
		(before?.cells ?? []).map((c) => [c.index, c.member, c.state, c.cut, c.blob, c.status]),
	);
	expect(session.rounds).toHaveLength(2);
	expect(readEvents(s.id).slice(-2)).toEqual([
		expect.objectContaining({ kind: "round-start", data: { round: 2, page: "states" } }),
		expect.objectContaining({ kind: "page-ready", data: { pageId: page?.id } }),
	]);
	expect(readReceipts(s.id)).toHaveLength(1);
});

const creditRefusal = (): Response =>
	Response.json(
		{
			error: {
				code: 402,
				message: "This request would exceed your available credits given your current in-flight requests.",
				metadata: { reason: "in_flight_budget_exhausted" },
			},
		},
		{ status: 402 },
	);

test("credit too low for one call stops before any call with a credit page that states the shortfall", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch();
	const { session, stopped } = await runGridRound(
		s,
		sixteen,
		{ cols: 3, rows: 3, perImage: 9 },
		deps(s, f, 5, creditOf(RESERVATION_USD - 0.01)),
	);

	expect(stopped).toBe("credit");
	expect(bodies).toHaveLength(0);
	expect(readReceipts(s.id)).toEqual([]);
	expect(session.page?.kind).toBe("credit");
	expect(session.page?.credit).toEqual({ availableUsd: RESERVATION_USD - 0.01, reservationUsd: RESERVATION_USD });
	expect(readEvents(s.id).map((e) => e.kind)).toEqual(["round-start", "credit-stop", "page-ready"]);
	const html = renderPage(session);
	expect(html).toContain("$4.99 is available");
	expect(html).toContain("Add credit at https://openrouter.ai/settings/credits");
});

test("a batch holds no more calls than the credit can reserve", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch();
	// Eight images of two cells each; room for two calls at a time, then plenty.
	const d = deps(s, f, 5, creditOf(2 * RESERVATION_USD + 1, 2 * RESERVATION_USD + 1, 100));
	const { session, stopped } = await runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 2 }, d);

	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(8);
	expect(session.page?.cells.every((c) => c.status === "ok")).toBe(true);
	const narrowed = readEvents(s.id).filter((e) => e.kind === "credit-narrowed");
	expect(narrowed.map((e) => (e.data as { calls: number }).calls)).toEqual([2, 2]);
});

test("a call the provider refuses for credit stops the round with a credit page, not failed cells", async () => {
	const s = newSession("a cactus garden");
	const { f, bodies } = fakeFetch((b) => (b.prompt.includes("idea number 3 ") ? creditRefusal() : null));
	const { session, stopped } = await runGridRound(
		s,
		sixteen,
		{ cols: 3, rows: 3, perImage: 2 },
		deps(s, f, 5, creditOf(100, 0.8)),
	);

	expect(stopped).toBe("credit");
	expect(bodies).toHaveLength(6);
	expect(session.page?.kind).toBe("credit");
	expect(session.page?.credit?.availableUsd).toBe(0.8);
	const refused = readReceipts(s.id).find((r) => r.ok === false);
	expect(refused?.billedUsd).toBe(0);
	const stop = readEvents(s.id).find((e) => e.kind === "credit-stop");
	expect((stop?.data as { receipts: string[] }).receipts).toEqual([refused?.id as string]);
});

test("a states round refused for credit keeps the refused request pending", async () => {
	const s = stoppedSession({ barrel: true, agave: true });
	const { f, bodies } = fakeFetch((b) => (b.prompt.includes("an agave") ? creditRefusal() : null));
	const { session, stopped } = await runStateSheets(s, ["barrel", "agave"], deps(s, f));

	expect(stopped).toBe("credit");
	expect(bodies).toHaveLength(2);
	expect(session.page?.kind).toBe("credit");
	expect(session.pending).toEqual({ kind: "states", cells: [], sheets: ["agave"] });
	const agave = session.members.find((m) => m.idea === "agave") as Member;
	expect(agave.marks).toEqual({});
	expect((session.members.find((m) => m.idea === "barrel") as Member).sheet).not.toBeNull();
});

test("a states round stopped part way keeps what it did not draw pending, and resuming it clears pending", async () => {
	const s = stoppedSession({ barrel: true, agave: true });
	const pricey = (b: Body): boolean => b.prompt.includes("Redraw only the idle state") && b.prompt.includes("barrel");
	const { f, bodies } = fakeFetch((b) => (pricey(b) ? ok(b.prompt, 0.5) : null));
	const d = deps(s, f);
	const drawn = await runStateSheets(s, ["barrel", "agave"], d);
	expect(drawn.session.pending).toBeNull();

	// Six barrel cells fill the first batch; one bills over its allowance, so the agave cell is never sent.
	const cells = [
		...STATE_ORDER.map((state) => ({ member: "barrel", state })),
		{ member: "agave", state: "idle" as const },
	];
	const stopped = await runReplacements(drawn.session, cells, d);
	expect(stopped.stopped).toBe("ceiling");
	expect(bodies).toHaveLength(2 + 6);
	expect(stopped.session.page?.kind).toBe("limit");
	expect(stopped.session.pending).toEqual({ kind: "states", cells: [{ member: "agave", state: "idle" }], sheets: [] });
	const barrel = (x: Session): Member => x.members.find((m) => m.idea === "barrel") as Member;
	for (const st of STATE_ORDER) expect(barrel(stopped.session).states[st]).not.toBe(barrel(drawn.session).states[st]);

	// A takes round may not start while state redraws are pending.
	await expect(runTakes(stopped.session, "barrel", "error", ["a", "b"], d)).rejects.toThrow("pending");

	renewAfterFinishes(
		s.id,
		readReceipts(s.id).filter((r) => r.billedUsd === 0.5),
	);
	const renewed = { ...d, ledger: Ledger.load(s.id) };

	// A round that draws something else leaves the pending request in place.
	const other = await runReplacements(stopped.session, [{ member: "barrel", state: "done" }], renewed);
	expect(other.stopped).toBeNull();
	expect(other.session.pending).toEqual(stopped.session.pending);

	// Resuming draws exactly the pending cell, and the completed round clears it.
	const pending = other.session.pending;
	if (pending?.kind !== "states") throw new Error("no pending states request");
	const resumed = await runStateRedraws(other.session, { sheets: pending.sheets, cells: pending.cells }, renewed);
	expect(resumed.stopped).toBeNull();
	expect(bodies).toHaveLength(2 + 6 + 1 + 1);
	expect(bodies.at(-1)?.prompt).toContain("an agave");
	expect(resumed.session.pending).toBeNull();
});

test("a whole sheet drawn for a member settles that member's pending cells", async () => {
	const s = stoppedSession({ barrel: true });
	const { f } = fakeFetch();
	const d = deps(s, f);
	const drawn = await runStateSheets(s, ["barrel"], d);
	const waiting: Session = {
		...drawn.session,
		pending: { kind: "states", cells: [{ member: "barrel", state: "error" }], sheets: [] },
	};
	const resheeted = await runStateSheets(waiting, ["barrel"], d);
	expect(resheeted.session.pending).toBeNull();
});

test("a takes round refused at the limit keeps its request pending until it is drawn", async () => {
	const s = stoppedSession({ barrel: true });
	const { f, bodies } = fakeFetch();
	const drawn = await runStateSheets(s, ["barrel"], deps(s, f));
	const takes = ["the pot tips over", "a spine snaps"];
	const refused = await runTakes(drawn.session, "barrel", "error", takes, deps(s, f, 0.05));
	expect(refused.stopped).toBe("limit");
	expect(bodies).toHaveLength(1);
	expect(refused.session.pending).toEqual({ kind: "takes", member: "barrel", state: "error", takes });
	// A states round may not start while a takes request is pending; another takes request may not either.
	await expect(runReplacements(refused.session, [{ member: "barrel", state: "done" }], deps(s, f))).rejects.toThrow(
		"pending",
	);
	await expect(runTakes(refused.session, "barrel", "done", takes, deps(s, f))).rejects.toThrow("pending");
	const resumed = await runTakes(refused.session, "barrel", "error", takes, deps(s, f));
	expect(resumed.stopped).toBeNull();
	expect(bodies).toHaveLength(3);
	expect(resumed.session.pending).toBeNull();
});

test("sliding concurrency starts queued jobs while an earlier straggler is still in flight", async () => {
	const s = newSession("a cactus garden");
	let inFlight = 0;
	let peak = 0;
	let started = 0;
	let releaseStraggler: () => void = () => {};
	const stragglerGate = new Promise<void>((resolve) => {
		releaseStraggler = resolve;
	});
	const { f: inner } = fakeFetch();
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		inFlight++;
		peak = Math.max(peak, inFlight);
		// Once job 7 (index 6) starts while job 0 is still running, let the straggler finish.
		if (idx === MAX_BATCH) releaseStraggler();
		if (idx === 0) {
			await Promise.race([
				stragglerGate,
				Bun.sleep(500).then(() => {
					throw new Error("straggler blocked queued job 7 from starting");
				}),
			]);
		} else {
			await Bun.sleep(2);
		}
		inFlight--;
		return inner(url, init);
	}) as unknown as typeof fetch;

	const { session, stopped } = await runGridRound(
		s,
		sixteen,
		{ cols: 3, rows: 3, perImage: 2 },
		deps(s, f, 5, creditOf(1000)),
	);
	expect(stopped).toBeNull();
	expect(peak).toBe(MAX_BATCH);
	expect(readReceipts(s.id)).toHaveLength(8);
	expect(session.page?.cells.map((c) => [c.index, c.idea])).toEqual(sixteen.map((c, i) => [i + 1, c.idea.id]));
});

test("credit-narrowed sliding pool starts queued jobs without waiting for a slow call", async () => {
	const s = newSession("a cactus garden");
	let inFlight = 0;
	let peak = 0;
	let started = 0;
	let releaseSlow: () => void = () => {};
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const { f: inner } = fakeFetch();
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		inFlight++;
		peak = Math.max(peak, inFlight);
		if (idx === 2) releaseSlow();
		if (idx === 0) {
			await Promise.race([
				slowGate,
				Bun.sleep(500).then(() => {
					throw new Error("slow call blocked queued call 3 under credit cap 2");
				}),
			]);
		} else {
			await Bun.sleep(2);
		}
		inFlight--;
		return inner(url, init);
	}) as unknown as typeof fetch;

	const { stopped } = await runGridRound(
		s,
		sixteen.slice(0, 8),
		{ cols: 3, rows: 3, perImage: 2 },
		deps(s, f, 5, creditOf(2 * RESERVATION_USD + 1)),
	);
	expect(stopped).toBeNull();
	expect(peak).toBe(2);
	expect(readReceipts(s.id)).toHaveLength(4);
});

test("draw delivers onOutcome as each call finishes while slower calls remain in flight", async () => {
	const s = newSession("a cactus garden");
	let started = 0;
	let releaseSlow: () => void = () => {};
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const { f: inner } = fakeFetch();
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		if (idx === 0) {
			await Promise.race([
				slowGate,
				Bun.sleep(500).then(() => {
					throw new Error("onOutcome for fast job 1 never fired while slow job 0 was in flight");
				}),
			]);
		}
		return inner(url, init);
	}) as unknown as typeof fetch;

	const arrived: number[] = [];
	const jobs = [0, 1].map((k) => ({
		prompt: `3 columns x 2 rows\nCell 1: idea ${k}`,
		references: [],
		layout: { cols: 3, rows: 2 },
		cell: null,
		ingredients: { idea: `i${k}`, style: "pixel" },
	}));
	const { outcomes, stopped } = await draw(s, 1, jobs, deps(s, f), (index) => {
		arrived.push(index);
		if (index === 1) releaseSlow();
	});
	expect(stopped).toBeNull();
	expect(arrived).toEqual([1, 0]);
	expect(outcomes).toHaveLength(2);
	expect(outcomes[0]?.sha).not.toBeNull();
	expect(outcomes[1]?.sha).not.toBeNull();
});

test("mid-round ceiling breach halts new launches while draining in-flight calls with aligned outcomes", async () => {
	const s = newSession("a cactus garden");
	let started = 0;
	let releaseSlow: () => void = () => {};
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const { f: inner } = fakeFetch((b) => (b.prompt.includes("idea number 3 ") ? ok(b.prompt, 0.5) : null));
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		if (idx === 1) return inner(url, init);
		await slowGate;
		return inner(url, init);
	}) as unknown as typeof fetch;

	const promise = runGridRound(s, sixteen, { cols: 3, rows: 3, perImage: 2 }, deps(s, f));
	await until(
		() => started === MAX_BATCH && readReceipts(s.id).some((r) => r.finishedAt !== null && r.billedUsd === 0.5),
		5000,
		"all six calls to start and the over-allowance receipt to finish",
	);
	releaseSlow();
	const { session, stopped } = await promise;
	expect(stopped).toBe("ceiling");
	expect(started).toBe(MAX_BATCH);
	expect(readReceipts(s.id)).toHaveLength(MAX_BATCH);
	expect(readReceipts(s.id).every((r) => r.finishedAt !== null)).toBe(true);
	expect(session.page?.kind).toBe("limit");
});

test("sliding pool re-checks ledger after in-flight calls bill below estimate and launches queued work", async () => {
	const s = newSession("a cactus garden");
	let started = 0;
	// Square seed estimate is 0.06478; 6 * 0.06478 = 0.38868 <= 0.42 < 7 * 0.06478 = 0.45346.
	// Each call actually bills 0.02, so once calls finish the 7th job fits within 0.42.
	const { f: inner, bodies } = fakeFetch((b) => ok(b.prompt, 0.02));
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		await Bun.sleep(idx === 0 ? 15 : 5);
		return inner(url, init);
	}) as unknown as typeof fetch;

	const { stopped } = await runGridRound(s, sixteen.slice(0, 14), { cols: 3, rows: 3, perImage: 2 }, deps(s, f, 0.42));
	expect(stopped).toBeNull();
	expect(bodies).toHaveLength(7);
});

test("mid-round credit drop waits for in-flight calls to drop below the new room before launching", async () => {
	const s = newSession("a cactus garden");
	let inFlight = 0;
	let peakInitial = 0;
	let peakAfterDrop = 0;
	let started = 0;
	let finishedFast = 0;
	let dropped = false;
	let releaseSlow: () => void = () => {};
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const { f: inner } = fakeFetch();
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		inFlight++;
		if (dropped) peakAfterDrop = Math.max(peakAfterDrop, inFlight);
		else peakInitial = Math.max(peakInitial, inFlight);
		// Jobs 0..3 launch together under room=4. Jobs 0 and 1 finish quickly; jobs 2 and 3 stay in
		// flight until released. With room dropped to 2, job 4 must not launch while 3 or 2 remain
		// in flight.
		if (idx === 2 || idx === 3) await slowGate;
		const res = await inner(url, init);
		inFlight--;
		if (idx === 0 || idx === 1) finishedFast++;
		return res;
	}) as unknown as typeof fetch;

	let reads = 0;
	const credit = async (): Promise<Credit> => {
		reads++;
		if (reads === 1)
			return { availableUsd: 4 * RESERVATION_USD + 1, accountUsd: 4 * RESERVATION_USD + 1, keyUsd: null };
		dropped = true;
		return { availableUsd: 2 * RESERVATION_USD + 1, accountUsd: 2 * RESERVATION_USD + 1, keyUsd: null };
	};
	const promise = runGridRound(s, sixteen.slice(0, 12), { cols: 3, rows: 3, perImage: 2 }, deps(s, f, 5, credit));
	await until(
		() => dropped && finishedFast === 2 && readReceipts(s.id).filter((r) => r.finishedAt !== null).length === 2,
		5000,
		"jobs 0 and 1 to settle and credit to drop to room=2",
	);
	// Jobs 0 and 1 finished, jobs 2 and 3 are still running (= room 2), so job 4 must still wait.
	expect(dropped).toBe(true);
	expect(started).toBe(4);
	releaseSlow();
	const { stopped } = await promise;
	expect(stopped).toBeNull();
	expect(started).toBe(6);
	expect(peakInitial).toBe(4);
	expect(peakAfterDrop).toBe(2);
});

test("mid-round 402 halts queued launches while draining in-flight calls and keeps the 402 request pending", async () => {
	const s = stoppedSession({ barrel: true, agave: true, rune: true });
	let started = 0;
	let releaseSlow: () => void = () => {};
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const { f: inner } = fakeFetch((b) => (b.prompt.includes("barrel") ? creditRefusal() : null));
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		if (idx === 0) return inner(url, init);
		await slowGate;
		return inner(url, init);
	}) as unknown as typeof fetch;

	const promise = runStateSheets(s, ["barrel", "agave", "rune"], deps(s, f, 5, creditOf(2 * RESERVATION_USD + 1)));
	await until(
		() => started === 2 && readReceipts(s.id).some((r) => r.ok === false),
		5000,
		"both initial calls to start and the 402 receipt to settle",
	);
	releaseSlow();
	const { session, stopped } = await promise;
	expect(stopped).toBe("credit");
	expect(started).toBe(2);
	expect(session.pending).toEqual({ kind: "states", sheets: ["barrel", "rune"], cells: [] });
	expect((session.members.find((m) => m.idea === "agave") as Member).sheet).not.toBeNull();
});

test("a stopped takes round logs no compile-failed event for a corrupt image compiled on arrival", async () => {
	const s = stoppedSession({ barrel: true });
	const drawn = (await runStateSheets(s, ["barrel"], deps(s, fakeFetch().f))).session;
	// A non-magenta PNG that cannot compile, billed over allowance so the takes round stops with ceiling.
	const greyBuf = new Uint8Array(64 * 64 * 4).fill(128);
	const badPng = encodePng({ w: 64, h: 64, buf: greyBuf });
	const { f } = fakeFetch((b) =>
		b.prompt.includes("take-one")
			? Response.json({ data: [{ b64_json: Buffer.from(badPng).toString("base64") }], usage: { cost: 0.5 } })
			: null,
	);
	const res = await runTakes(drawn, "barrel", "idle", ["take-one", "take-two"], deps(s, f));
	expect(res.stopped).toBe("ceiling");
	expect(readEvents(s.id).some((e) => e.kind === "compile-failed")).toBe(false);
});

test("statesPage reuses unchanged members' placed blobs and recomputes when a state changes or is removed", async () => {
	const s = stoppedSession({ barrel: true, agave: true });
	const { f } = fakeFetch();
	const d = deps(s, f);
	const first = (await runStateSheets(s, ["barrel", "agave"], d)).session;
	const firstAgave = (first.page?.cells ?? []).filter((c) => c.member === "agave");
	const firstBarrel = (first.page?.cells ?? []).filter((c) => c.member === "barrel");

	const second = (await runStateRedraws(first, { sheets: [], cells: [{ member: "barrel", state: "done" }] }, d))
		.session;
	const secondAgave = (second.page?.cells ?? []).filter((c) => c.member === "agave");
	const secondBarrel = (second.page?.cells ?? []).filter((c) => c.member === "barrel");
	expect(secondAgave.map((c) => c.blob)).toEqual(firstAgave.map((c) => c.blob));
	expect(secondBarrel[5]?.blob).not.toBe(firstBarrel[5]?.blob as string);

	const edited = structuredClone(second);
	const barrel = edited.members.find((m) => m.idea === "barrel") as Member;
	Reflect.deleteProperty(barrel.states, "done");
	barrel.marks.done = "empty";
	const shown = showStatesPage(edited).session;
	const shownBarrel = (shown.page?.cells ?? []).filter((c) => c.member === "barrel");
	expect(shownBarrel[5]?.status).toBe("empty");
	expect(shownBarrel[5]?.blob).toBeNull();
	expect(shownBarrel.slice(0, 5).every((c) => c.blob !== null)).toBe(true);
});

test("mid-round credit read failure drains in-flight calls and finalizes receipts without hanging", async () => {
	const s = newSession("a cactus garden");
	let started = 0;
	let releaseSlow: () => void = () => {};
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const { f: inner } = fakeFetch();
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		if (idx === 0) await slowGate;
		return inner(url, init);
	}) as unknown as typeof fetch;

	let reads = 0;
	const credit = async (): Promise<Credit> => {
		reads++;
		if (reads === 1)
			return { availableUsd: 2 * RESERVATION_USD + 1, accountUsd: 2 * RESERVATION_USD + 1, keyUsd: null };
		// Release the slow in-flight call right after throwing so it can drain cleanly.
		setTimeout(releaseSlow, 5);
		throw new Error("credit endpoint 503");
	};
	const jobs = [0, 1, 2].map((k) => ({
		prompt: `3 columns x 2 rows\nCell 1: idea ${k}`,
		references: [],
		layout: { cols: 3, rows: 2 },
		cell: null,
		ingredients: { idea: `i${k}`, style: "pixel" },
	}));
	await expect(draw(s, 1, jobs, deps(s, f, 5, credit), () => {})).rejects.toThrow("credit endpoint 503");
	const receipts = readReceipts(s.id);
	expect(receipts).toHaveLength(2);
	expect(receipts.every((r) => r.finishedAt !== null)).toBe(true);
});

test("onOutcome throw with queued outcomes and calls in flight drains in-flight calls and rethrows", async () => {
	const s = newSession("a cactus garden");
	let started = 0;
	let releaseSlow: () => void = () => {};
	const slowGate = new Promise<void>((resolve) => {
		releaseSlow = resolve;
	});
	const { f: inner } = fakeFetch();
	const f = (async (url: string | URL | Request, init?: RequestInit) => {
		const idx = started++;
		if (idx === 2) await slowGate;
		return inner(url, init);
	}) as unknown as typeof fetch;

	const jobs = [0, 1, 2].map((k) => ({
		prompt: `3 columns x 2 rows\nCell 1: idea ${k}`,
		references: [],
		layout: { cols: 3, rows: 2 },
		cell: null,
		ingredients: { idea: `i${k}`, style: "pixel" },
	}));
	await expect(
		draw(s, 1, jobs, deps(s, f, 5, creditOf(100)), () => {
			setTimeout(releaseSlow, 5);
			throw new Error("compiler exploded");
		}),
	).rejects.toThrow("compiler exploded");
	const receipts = readReceipts(s.id);
	expect(receipts).toHaveLength(3);
	expect(receipts.every((r) => r.finishedAt !== null)).toBe(true);
});
