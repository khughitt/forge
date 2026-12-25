import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderPage } from "../src/page/render";
import { parseSubmission } from "../src/page/submission";
import { applySubmission } from "../src/session/cast";
import type { Page, Pick, Session } from "../src/session/model";
import { STATE_ORDER, type State } from "../src/state";
import { cell, click, openPage, sessionWith, sha, sub, until } from "./page-helpers";

const parse = (html: string) => {
	const w = new Window({ url: "http://forge.test/" });
	w.document.write(html);
	return w.document;
};

test("grid page shows numbered cells with escaped labels", () => {
	const nasty = "a <b>\"spiky\"</b> & 'odd'\ncactus with Blüte, 仙人掌";
	const page: Page = {
		id: "p1",
		kind: "grid",
		cells: [cell(1, { idea: "odd", style: "pixel" }), cell(2, { idea: "barrel", style: "odd-style" })],
	};
	const s = sessionWith(page);
	s.ideas.odd = { id: "odd", text: nasty };
	s.styles["odd-style"] = { id: "odd-style", text: `ink <i>"wash"</i>\n墨` };
	const html = renderPage(s);
	expect(html).not.toContain("<b>");
	expect(html).not.toContain("<i>");
	expect(html).toContain("a &lt;b&gt;&quot;spiky&quot;&lt;/b&gt; &amp; &#39;odd&#39;");
	const doc = parse(html);
	const cells = [...doc.querySelectorAll("[data-cell]")];
	expect(cells.map((c) => c.querySelector(".num")?.textContent)).toEqual(["1", "2"]);
	expect(cells[0]?.querySelector(".idea")?.textContent).toBe(nasty);
	expect(cells[0]?.querySelector(".style")?.textContent).toBe("chunky pixel art");
	expect(cells[1]?.querySelector(".style")?.textContent).toBe(`ink <i>"wash"</i>\n墨`);
	expect(doc.querySelector("b")).toBeNull();
	for (const action of ["reroll", "stop", "submit"])
		expect(doc.querySelector(`[data-action="${action}"]`)).not.toBeNull();
	expect(doc.querySelector('input[name="count"]')).not.toBeNull();
	for (const key of ["theme", "style", "facePolicy", "ideas"]) {
		expect(doc.querySelector(`[data-constraint="${key}"]`)).not.toBeNull();
	}
	// The Count control is the count constraint; there is no second field to disagree with it.
	expect(doc.querySelector('[data-constraint="count"]')).toBeNull();
});

test("empty cells are marked and not clickable", async () => {
	const page: Page = {
		id: "p1",
		kind: "grid",
		cells: [
			cell(1, { idea: "barrel", style: "pixel" }),
			cell(2, { idea: "saguaro", style: "pixel", status: "empty", blob: null }),
			cell(3, { idea: "agave", style: "ink", status: "failed", blob: null }),
		],
	};
	const html = renderPage(sessionWith(page));
	const doc = parse(html);
	for (const [n, status] of [
		["2", "empty"],
		["3", "failed"],
	] as const) {
		const c = doc.querySelector(`[data-cell][data-index="${n}"]`);
		expect(c?.getAttribute("data-status")).toBe(status);
		expect(c?.querySelector("img")).toBeNull();
		expect(c?.querySelector(".placeholder")?.textContent).toContain(status);
		expect(c?.hasAttribute("data-action")).toBe(false);
		expect(c?.querySelector("button")).toBeNull();
	}
	const opened = await openPage(html);
	try {
		click(opened.document, '[data-cell][data-index="2"]');
		click(opened.document, '[data-cell][data-index="3"]');
		click(opened.document, '[data-cell][data-index="1"]');
		expect(await opened.submit()).toEqual(sub("p1", { picks: [1] }));
		// Submitted: the page shows the drawing state until the next page is ready.
		await until(() => opened.document.body.textContent.includes("Drawing the next page..."), 2000, "drawing");
		expect(opened.document.querySelector("[data-cell]")).toBeNull();
	} finally {
		await opened.close();
	}
});

test("an ambiguous cell ignores a plain click and is picked through Keep as one", async () => {
	const page: Page = {
		id: "p1",
		kind: "grid",
		cells: [cell(1, { idea: "barrel", style: "pixel" }), cell(2, { idea: "rune", style: "ink", status: "ambiguous" })],
	};
	const html = renderPage(sessionWith(page));
	const doc = parse(html);
	const amb = doc.querySelector('[data-cell][data-index="2"]');
	expect(amb?.textContent).toContain("unclear: two shapes");
	expect(amb?.hasAttribute("data-action")).toBe(false);
	expect(amb?.querySelector('[data-action="keep"]')?.textContent).toBe("Keep as one");
	const plain = await openPage(html);
	try {
		click(plain.document, '[data-cell][data-index="2"]');
		expect(plain.document.querySelector('[data-cell][data-index="2"]')?.classList.contains("picked")).toBe(false);
		expect(await plain.submit()).toEqual(sub("p1"));
	} finally {
		await plain.close();
	}
	const kept = await openPage(html);
	try {
		click(kept.document, '[data-cell][data-index="2"] [data-action="keep"]');
		expect(kept.document.querySelector('[data-cell][data-index="2"]')?.classList.contains("picked")).toBe(true);
		expect(await kept.submit()).toEqual(sub("p1", { picks: [2], confirmed: [2] }));
	} finally {
		await kept.close();
	}
});

test("applySubmission rejects a pick of an ambiguous cell that is not in confirmed, and accepts a two-part rune that is", () => {
	const page: Page = {
		id: "p1",
		kind: "grid",
		cells: [cell(1, { idea: "barrel", style: "pixel" }), cell(2, { idea: "rune", style: "ink", status: "ambiguous" })],
	};
	const s = sessionWith(page);
	expect(() => applySubmission(s, sub("p1", { picks: [2] }))).toThrow(/ambiguous/);
	const { session } = applySubmission(s, sub("p1", { picks: [2], confirmed: [2] }), "2026-10-23T00:00:00Z");
	expect(session.picks.map((p: Pick) => [p.cell, p.idea, p.style])).toEqual([[2, "rune", "ink"]]);
});

function castSession(): Session {
	// Votes split 2 pixel : 1 ink, so ink is the runner-up row.
	const members = ["barrel", "saguaro", "agave"];
	const cells = [
		...members.map((m, i) => cell(i + 1, { idea: m, style: "pixel", member: m })),
		...members.map((m, i) => cell(i + 4, { idea: m, style: "ink", member: m })),
	];
	const picks: Pick[] = [
		{ round: 1, cell: 1, idea: "barrel", style: "pixel", at: "2026-10-23T00:00:01Z" },
		{ round: 1, cell: 2, idea: "saguaro", style: "pixel", at: "2026-10-23T00:00:02Z" },
		{ round: 1, cell: 3, idea: "agave", style: "ink", at: "2026-10-23T00:00:03Z" },
	];
	return sessionWith(
		{ id: "c1", kind: "cast", cells },
		{
			stopped: true,
			picks,
			workingStyle: "pixel",
			target: 3,
			members: members.map((idea) => ({
				idea,
				style: "pixel",
				accepted: false,
				sheet: null,
				states: {},
				poses: {},
				marks: {},
				castDrawings: {},
				profile: { states: {}, marks: {} },
			})),
		},
	);
}

test("cast page has Veto and Remove for every member and a Switch row when votes are split", async () => {
	const html = renderPage(castSession());
	const doc = parse(html);
	const members = [...doc.querySelectorAll(".members [data-cell]")];
	expect(members.map((m) => m.querySelector(".num")?.textContent)).toEqual(["1", "2", "3"]);
	for (const idea of ["barrel", "saguaro", "agave"]) {
		expect(doc.querySelector(`.members [data-action="veto"][data-idea="${idea}"]`)).not.toBeNull();
		expect(doc.querySelector(`.members [data-action="remove"][data-idea="${idea}"]`)).not.toBeNull();
	}
	const row = doc.querySelector(".runner-up");
	expect([...(row?.querySelectorAll("img") ?? [])].map((i) => i.getAttribute("src"))).toEqual(
		[4, 5, 6].map((n) => `/blob/${sha(n)}`),
	);
	expect(doc.querySelectorAll('[data-action="switch"]').length).toBe(1);
	expect(doc.querySelector('input[name="count"]')).not.toBeNull();
	expect(doc.querySelector(".removals")).toBeNull();

	const opened = await openPage(html);
	try {
		click(opened.document, '[data-action="veto"][data-idea="saguaro"]');
		click(opened.document, '[data-action="remove"][data-idea="agave"]');
		click(opened.document, '[data-action="switch"]');
		expect(await opened.submit()).toEqual(sub("c1", { vetoes: ["saguaro"], removes: ["agave"], switchStyle: true }));
	} finally {
		await opened.close();
	}

	// One style voted and no forgemaster alternative: no runner-up row, no Switch.
	const single = castSession();
	single.picks = single.picks.map((p) => ({ ...p, style: "pixel" }));
	single.page = { id: "c2", kind: "cast", cells: (single.page as Page).cells.slice(0, 3) };
	const one = parse(renderPage(single));
	expect(one.querySelector(".runner-up")).toBeNull();
	expect(one.querySelector('[data-action="switch"]')).toBeNull();

	// A lowered target asks for removals.
	const lowered = parse(renderPage({ ...castSession(), target: 1 }));
	expect(lowered.querySelector(".removals")?.textContent).toContain("2 removals");
});

test("cast page offers Reroll for failed cells and sends it", async () => {
	const s = castSession();
	const page = s.page as Page;
	s.page = { ...page, cells: page.cells.map((c) => (c.index === 2 ? { ...c, status: "failed", blob: null } : c)) };
	const html = renderPage(s);
	const doc = parse(html);
	expect(doc.querySelector('.members [data-index="2"] .placeholder')?.textContent).toBe("failed");
	expect(doc.querySelectorAll('[data-action="reroll"]').length).toBe(1);
	const opened = await openPage(html);
	try {
		click(opened.document, '[data-action="reroll"]');
		expect(await opened.submit()).toEqual(sub("c1", { reroll: true }));
	} finally {
		await opened.close();
	}
});

test("cast page marks unclear, failed and empty working-style drawings and sends Keep as one", async () => {
	const s = castSession();
	const page = s.page as Page;
	const status: Record<number, Page["cells"][number]["status"]> = {
		1: "ambiguous",
		2: "failed",
		3: "empty",
		5: "ambiguous",
	};
	s.page = {
		...page,
		cells: page.cells.map((c) => {
			const st = status[c.index];
			if (st === undefined) return c;
			return { ...c, status: st, blob: st === "ambiguous" ? c.blob : null };
		}),
	};
	const html = renderPage(s);
	const doc = parse(html);
	const amb = doc.querySelector('.members [data-cell][data-index="1"]');
	expect(amb?.textContent).toContain("unclear: two shapes");
	expect(amb?.querySelector('[data-action="keep"]')?.textContent).toBe("Keep as one");
	expect(doc.querySelector('.members [data-index="2"] .placeholder')?.textContent).toBe("failed");
	expect(doc.querySelector('.members [data-index="3"] .placeholder')?.textContent).toBe("empty");
	// Keep as one is for the working style only: the runner-up row is never accepted from this page.
	expect(doc.querySelector('.runner-up [data-index="5"]')?.textContent).toContain("unclear: two shapes");
	expect(doc.querySelectorAll('[data-action="keep"]').length).toBe(1);
	expect(doc.querySelector(".hint")?.textContent).toContain("Keep as one");

	const opened = await openPage(html);
	try {
		click(opened.document, '[data-action="keep"][data-index="1"]');
		expect(opened.document.querySelector('[data-action="keep"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(await opened.submit()).toEqual(sub("c1", { confirmed: [1] }));
	} finally {
		await opened.close();
	}
});

test("a refused submission shows the server's reason and leaves the page open to submit again", async () => {
	const html = renderPage(castSession());
	let first = true;
	const opened = await openPage(html, () => {
		if (!first) return null;
		first = false;
		return { status: 422, text: "remove: the target cannot drop below 1" };
	});
	try {
		for (const idea of ["barrel", "saguaro", "agave"])
			click(opened.document, `[data-action="remove"][data-idea="${idea}"]`);
		await opened.submit();
		const status = () => opened.document.querySelector(".status")?.textContent ?? "";
		await until(() => status().includes("refused"), 2000, "the refusal");
		expect(status()).toBe("The page server refused the submission: remove: the target cannot drop below 1");
		expect(opened.document.body.dataset.kind).toBe("cast");
		click(opened.document, '[data-action="remove"][data-idea="agave"]');
		click(opened.document, '[data-action="remove"][data-idea="saguaro"]');
		expect(await opened.submit()).toEqual(sub("c1", { removes: ["barrel"] }));
		await until(() => opened.document.body.dataset.kind === "drawing", 2000, "the drawing page");
	} finally {
		await opened.close();
	}
});

test("a page whose server stops says so, reconnects by itself, and submits after it returns", async () => {
	const opened = await openPage(renderPage(castSession()));
	try {
		const status = () => opened.document.querySelector(".status")?.textContent ?? "";
		opened.serverDown = true;
		await until(() => status().includes("not responding"), 8000, "the reconnecting notice");
		opened.serverDown = false;
		await until(() => status() === "", 8000, "the notice to clear");
		expect(opened.document.body.dataset.kind).toBe("cast");
		opened.serverDown = true;
		click(opened.document, '[data-action="submit"]');
		await until(() => status().includes("may be restarting"), 2000, "the unreachable text");
		opened.serverDown = false;
		expect(await opened.submit()).toEqual(sub("c1", {}));
	} finally {
		await opened.close();
	}
}, 20_000);

function statesSession(): Session {
	const cells = ["barrel", "saguaro"].flatMap((m, k) =>
		STATE_ORDER.map((st, i) =>
			cell(k * 6 + i + 1, { idea: m, style: "pixel", member: m, state: st, blob: sha(100 + k * 6 + i), cut: sha(200) }),
		),
	);
	return sessionWith(
		{ id: "s1", kind: "states", cells },
		{
			stopped: true,
			workingStyle: "pixel",
			target: 2,
			members: ["barrel", "saguaro"].map((idea) => ({
				idea,
				style: "pixel",
				accepted: true,
				sheet: sha(300),
				states: {},
				poses: {},
				marks: {},
				castDrawings: {},
				profile: { states: {}, marks: {} },
			})),
		},
	);
}

test("state page images are the compiled blobs at 144 px", async () => {
	const s = statesSession();
	const html = renderPage(s);
	const doc = parse(html);
	const rows = [...doc.querySelectorAll(".member-row")];
	expect(rows.map((r) => r.getAttribute("data-member"))).toEqual(["barrel", "saguaro"]);
	rows.forEach((row, k) => {
		const imgs = [...row.querySelectorAll("img")];
		expect(imgs.map((i) => i.getAttribute("src"))).toEqual(STATE_ORDER.map((_, i) => `/blob/${sha(100 + k * 6 + i)}`));
		expect(imgs.map((i) => i.getAttribute("data-state"))).toEqual([...STATE_ORDER]);
		for (const img of imgs) {
			expect(img.getAttribute("width")).toBe("144");
			expect(img.getAttribute("height")).toBe("144");
		}
		expect(row.querySelectorAll('[data-action="reroll-cell"]').length).toBe(6);
		expect(row.querySelectorAll('[data-action="takes"]').length).toBe(6);
	});
	// Pixelated is for magnified pixel art only (see the scaling test); no rule applies it to every img.
	expect(html).toContain("img.upscaled { image-rendering: pixelated; }");
	expect(html).not.toMatch(/(^|\n)img \{[^}]*image-rendering/);

	const opened = await openPage(html);
	try {
		click(opened.document, '[data-action="reroll-cell"][data-member="barrel"][data-state="error"]');
		click(opened.document, '[data-action="reroll-cell"][data-member="saguaro"][data-state="idle"]');
		expect(await opened.submit()).toEqual(
			sub("s1", {
				rerollCells: [
					{ member: "barrel", state: "error" },
					{ member: "saguaro", state: "idle" },
				],
			}),
		);
	} finally {
		await opened.close();
	}
	// More takes is one cell at a time.
	const takes = await openPage(html);
	try {
		click(takes.document, '[data-action="takes"][data-member="barrel"][data-state="done"]');
		click(takes.document, '[data-action="takes"][data-member="saguaro"][data-state="working"]');
		expect(await takes.submit()).toEqual(sub("s1", { takesFor: { member: "saguaro", state: "working" } }));
	} finally {
		await takes.close();
	}
});

// A watercolour cut is ~200 px and shown at 144, so a nearest-neighbour downscale (what `pixelated`
// does) stair-steps its soft edges and speckles its interior. Only magnified art keeps hard pixels.
test("images are pixelated only when shown larger than their natural size", async () => {
	const opened = await openPage(renderPage(statesSession()));
	try {
		const [magnified, shrunk, exact] = [...opened.document.querySelectorAll("img")];
		const natural = (el: unknown, w: number, h: number) => {
			Object.defineProperty(el, "naturalWidth", { value: w, configurable: true });
			Object.defineProperty(el, "naturalHeight", { value: h, configurable: true });
		};
		natural(magnified, 72, 72);
		natural(shrunk, 246, 220);
		natural(exact, 144, 144);
		for (const el of [magnified, shrunk, exact]) el?.dispatchEvent(new opened.window.Event("load"));
		expect(magnified?.classList.contains("upscaled")).toBe(true);
		expect(shrunk?.classList.contains("upscaled")).toBe(false);
		expect(exact?.classList.contains("upscaled")).toBe(false);
		// A non-square cut is contained in the box, so it is magnified only when its longer side is.
		natural(shrunk, 100, 60);
		shrunk?.dispatchEvent(new opened.window.Event("load"));
		expect(shrunk?.classList.contains("upscaled")).toBe(true);
	} finally {
		await opened.close();
	}
});

test("a state awaiting a pending redraw is shown as awaiting it, with no Keep as one", () => {
	const s = statesSession();
	const page = s.page as Page;
	s.page = { ...page, cells: page.cells.map((c) => (c.index === 5 ? { ...c, status: "ambiguous" } : c)) };
	s.pending = { kind: "states", cells: [{ member: "barrel", state: "error" }], sheets: ["saguaro"] };
	const doc = parse(renderPage(s));
	const awaiting = [...doc.querySelectorAll("[data-cell]")]
		.filter((c) => c.textContent.includes("awaiting a redraw"))
		.map((c) => Number(c.getAttribute("data-index")));
	expect(awaiting).toEqual([5, 7, 8, 9, 10, 11, 12]);
	expect(doc.querySelector('[data-cell][data-index="5"] [data-action="keep"]')).toBeNull();
	expect(doc.querySelectorAll('[data-action="keep"]').length).toBe(0);
});

test("takes page shows each take beside the other five states with a Choose button", async () => {
	const state: State = "error";
	const others = STATE_ORDER.filter((st) => st !== state);
	const takes = [1, 2, 3].map((n) =>
		cell(n, {
			idea: "barrel",
			style: "pixel",
			member: "barrel",
			state,
			blob: sha(500 + n),
			cut: sha(600 + n),
			take: `take ${n}: arms <up> & "shaking"`,
			beside: Object.fromEntries(others.map((st, i) => [st, sha(700 + n * 10 + i)])),
		}),
	);
	const s = { ...statesSession(), page: { id: "t1", kind: "takes" as const, cells: takes } };
	const html = renderPage(s);
	const doc = parse(html);
	expect(doc.querySelector(".hint")?.textContent).toContain(
		"Submit without choosing to keep the current drawing; more takes are asked for on the states page.",
	);
	const rows = [...doc.querySelectorAll(".take")];
	expect(rows.length).toBe(3);
	rows.forEach((row, k) => {
		const n = k + 1;
		const imgs = [...row.querySelectorAll("img")];
		expect(imgs.map((i) => i.getAttribute("data-state"))).toEqual([...STATE_ORDER]);
		expect(imgs.map((i) => i.getAttribute("src"))).toEqual(
			STATE_ORDER.map((st) =>
				st === state ? `/blob/${sha(500 + n)}` : `/blob/${sha(700 + n * 10 + others.indexOf(st))}`,
			),
		);
		for (const img of imgs) expect(img.getAttribute("width")).toBe("144");
		expect(row.querySelector(".take-text")?.textContent).toBe(`take ${n}: arms <up> & "shaking"`);
		expect(row.querySelectorAll('[data-action="choose"]').length).toBe(1);
	});
	const opened = await openPage(html);
	try {
		click(opened.document, '[data-action="choose"][data-index="1"]');
		click(opened.document, '[data-action="choose"][data-index="3"]');
		expect(await opened.submit()).toEqual(sub("t1", { chooseTake: 3 }));
	} finally {
		await opened.close();
	}
});

test("Keep as one on a states page sends the kept cell in confirmed", async () => {
	const s = statesSession();
	const page = s.page as Page;
	s.page = { ...page, cells: page.cells.map((c) => (c.index === 5 ? { ...c, status: "ambiguous" } : c)) };
	const opened = await openPage(renderPage(s));
	try {
		click(opened.document, '[data-action="keep"][data-index="5"]');
		expect(opened.document.querySelector('[data-action="keep"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(await opened.submit()).toEqual(sub("s1", { confirmed: [5] }));
	} finally {
		await opened.close();
	}
});

test("a stray state is labelled as possibly cut off, not as two shapes, and offers Keep as one", () => {
	const s = statesSession();
	const page = s.page as Page;
	s.page = { ...page, cells: page.cells.map((c) => (c.index === 5 ? { ...c, status: "stray" } : c)) };
	const stray = parse(renderPage(s)).querySelector('[data-cell][data-index="5"]');
	expect(stray?.textContent).toContain("unclear: part may be in a neighbouring cell");
	expect(stray?.textContent).not.toContain("two shapes");
	expect(stray?.querySelector('[data-action="keep"]')?.textContent).toBe("Keep as one");
});

test("Keep as one on a takes page chooses the take and sends it in confirmed", async () => {
	const takes = [1, 2].map((n) =>
		cell(n, {
			idea: "barrel",
			style: "pixel",
			member: "barrel",
			state: "error",
			blob: sha(500 + n),
			cut: sha(600 + n),
			take: `take ${n}`,
			status: n === 2 ? "ambiguous" : "ok",
		}),
	);
	const html = renderPage({ ...statesSession(), page: { id: "t1", kind: "takes", cells: takes } });
	const opened = await openPage(html);
	try {
		click(opened.document, '[data-action="keep"][data-index="2"]');
		expect(opened.document.querySelector('[data-action="keep"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(await opened.submit()).toEqual(sub("t1", { chooseTake: 2, confirmed: [2] }));
	} finally {
		await opened.close();
	}
});

test("the limit page shows only the limit control", async () => {
	const html = renderPage(sessionWith({ id: "l1", kind: "limit", cells: [] }, { limitUsd: 5 }));
	const doc = parse(html);
	expect(doc.querySelectorAll("input").length).toBe(1);
	expect(doc.querySelector('input[name="limit"]')?.getAttribute("type")).toBe("number");
	expect([...doc.querySelectorAll("button")].map((b) => b.getAttribute("data-action"))).toEqual(["submit"]);
	expect(doc.querySelectorAll("img").length).toBe(0);
	expect(doc.querySelector("[data-constraint]")).toBeNull();
	const opened = await openPage(html);
	try {
		const input = opened.document.querySelector('input[name="limit"]') as unknown as { value: string };
		input.value = "7.5";
		expect(await opened.submit()).toEqual(sub("l1", { limitUsd: 7.5 }));
	} finally {
		await opened.close();
	}
});

test("the done page names the pack directory and has no submit control", () => {
	const html = renderPage(sessionWith({ id: "d1", kind: "done", cells: [] }, { packDir: '/tmp/a "pack" <dir>' }));
	expect(html).toContain("The theme pack is written to /tmp/a &quot;pack&quot; &lt;dir&gt;. You can close this tab.");
	const doc = parse(html);
	expect(doc.querySelectorAll("button").length).toBe(0);
	expect(doc.querySelectorAll("input").length).toBe(0);
	expect(() => applySubmission(sessionWith({ id: "d1", kind: "done", cells: [] }), sub("d1"))).toThrow("done");
});

// Two members on a profiles page: six close-ups each, with the full-figure state as companion.
function profilesSession(): Session {
	const members = ["barrel", "saguaro"];
	const page: Page = {
		id: "p1",
		kind: "profiles",
		cells: members.flatMap((member, m) =>
			STATE_ORDER.map((state, i) =>
				cell(m * 6 + i + 1, {
					idea: member,
					style: "pixel",
					member,
					state,
					cut: sha(500 + m * 6 + i),
					companion: sha(900 + m * 6 + i),
					...(member === "saguaro" && state === "error" ? { status: "failed" as const, blob: null, cut: null } : {}),
					...(member === "saguaro" && state === "done" ? { status: "ambiguous" as const } : {}),
				}),
			),
		),
	};
	return sessionWith(page, {
		stopped: true,
		statesAccepted: true,
		workingStyle: "pixel",
		target: 2,
		members: members.map((idea) => ({
			idea,
			style: "pixel",
			accepted: true,
			sheet: null,
			states: {},
			poses: {},
			marks: {},
			castDrawings: {},
			profile: { states: {}, marks: {} },
		})),
	});
}

test("the profiles page shows each member's six close-ups, each beside its full-figure state", () => {
	const doc = parse(renderPage(profilesSession()));
	const rows = [...doc.querySelectorAll(".member-row[data-member]")];
	expect(rows.map((r) => r.getAttribute("data-member"))).toEqual(["barrel", "saguaro"]);
	for (const row of rows) {
		const cells = [...row.querySelectorAll("[data-cell]")];
		expect(cells.map((c) => c.getAttribute("data-state"))).toEqual([...STATE_ORDER]);
		expect(row.querySelectorAll('[data-action="reboard"]').length).toBe(1);
	}
	const barrel = [...(rows[0]?.querySelectorAll("[data-cell]") ?? [])];
	for (const c of barrel) {
		const imgs = [...c.querySelectorAll("img")];
		expect(imgs.length).toBe(2);
		expect(imgs[0]?.getAttribute("width")).toBe("256");
		expect(imgs[1]?.getAttribute("width")).toBe("96");
		expect(imgs[1]?.classList.contains("companion")).toBe(true);
	}
	expect(barrel[0]?.querySelector("img")?.getAttribute("src")).toBe(`/blob/${sha(1)}`);
	expect(barrel[0]?.querySelector("img.companion")?.getAttribute("src")).toBe(`/blob/${sha(900)}`);
	// A failed close-up shows a placeholder beside its companion; an unclear one offers Keep as one.
	const saguaro = [...(rows[1]?.querySelectorAll("[data-cell]") ?? [])];
	expect(saguaro[4]?.querySelector(".placeholder")?.textContent).toBe("failed");
	expect(saguaro[4]?.querySelectorAll("img").length).toBe(1);
	expect(saguaro[5]?.querySelector('[data-action="keep"]')).not.toBeNull();
	expect(doc.querySelector('input[name="count"]')).toBeNull();
	expect(doc.body.getAttribute("data-kind")).toBe("profiles");
});

test("the profiles page sends rerolls, Redraw all six and Keep as one", async () => {
	const page = await openPage(renderPage(profilesSession()));
	click(page.document, '[data-action="reroll-cell"][data-member="barrel"][data-state="idle"]');
	click(page.document, '[data-action="reroll-cell"][data-member="saguaro"][data-state="idle"]');
	click(page.document, '[data-action="reboard"][data-member="saguaro"]');
	click(page.document, '[data-action="keep"][data-index="12"]');
	const sent = (await page.submit()) as Record<string, unknown>;
	expect(sent.reboard).toEqual(["saguaro"]);
	// Redraw all six clears that member's own cell rerolls.
	expect(sent.rerollCells).toEqual([{ member: "barrel", state: "idle" }]);
	expect(sent.confirmed).toEqual([12]);
	expect(parseSubmission(sent).reboard).toEqual(["saguaro"]);
	await page.close();
});

test("every page sends reboard, and a submission written before it existed asks for none", async () => {
	const page = await openPage(
		renderPage(sessionWith({ id: "g1", kind: "grid", cells: [cell(1, { idea: "barrel", style: "pixel" })] })),
	);
	const sent = (await page.submit()) as Record<string, unknown>;
	expect(sent.reboard).toEqual([]);
	await page.close();
	// A submission file written before reboard existed reads as asking for none; every other
	// field stays required, and an unknown one is still refused.
	const { reboard: _dropped, ...without } = sub("g1");
	expect(parseSubmission(without).reboard).toEqual([]);
	const { limitUsd: _limit, ...short } = sub("g1");
	expect(() => parseSubmission(short)).toThrow("missing field limitUsd");
	expect(() => parseSubmission({ ...sub("g1"), extra: 1 })).toThrow("unknown field extra");
	expect(() => parseSubmission({ ...sub("g1"), reboard: [3] })).toThrow("reboard");
});

test("the profile-takes page shows each take beside the other five close-ups", async () => {
	const beside = Object.fromEntries(STATE_ORDER.filter((st) => st !== "error").map((st, i) => [st, sha(700 + i)]));
	const page: Page = {
		id: "t1",
		kind: "profile-takes",
		cells: [1, 2].map((n) =>
			cell(n, {
				idea: "barrel",
				style: "pixel",
				member: "barrel",
				state: "error",
				cut: sha(600 + n),
				beside,
				take: `take ${n}`,
			}),
		),
	};
	const opened = await openPage(renderPage(sessionWith(page, { stopped: true, statesAccepted: true })));
	const takes = [...opened.document.querySelectorAll(".take")];
	expect(takes.length).toBe(2);
	expect(takes[0]?.querySelectorAll("img").length).toBe(6);
	expect(opened.document.querySelector("h2")?.textContent).toContain("close-up");
	expect(opened.document.querySelector('input[name="count"]')).toBeNull();
	click(opened.document, '[data-action="choose"][data-index="2"]');
	const sent = (await opened.submit()) as Record<string, unknown>;
	expect(sent.chooseTake).toBe(2);
	await opened.close();
});

// Every page after the grid that shows the constraint list, with the fields it holds.
const ALL_FIELDS = ["theme", "style", "facePolicy", "ideas"];
const LOOK_FIELDS = ["style", "facePolicy"];
const takesOf = (kind: "takes" | "profile-takes"): Page => ({
	id: "t1",
	kind,
	cells: [cell(1, { member: "barrel", idea: "barrel", state: "idle", take: "a nap", beside: {}, cut: sha(5) })],
});
const LATER_PAGES: [string, () => Session, string[]][] = [
	[
		"cast",
		() => {
			const cells = [cell(1, { idea: "barrel", style: "pixel", member: "barrel" })];
			return { ...statesSession(), page: { id: "c1", kind: "cast", cells } };
		},
		ALL_FIELDS,
	],
	["states", statesSession, ALL_FIELDS],
	["takes", () => ({ ...statesSession(), page: takesOf("takes") }), ALL_FIELDS],
	["profiles", profilesSession, LOOK_FIELDS],
	["profile-takes", () => ({ ...profilesSession(), page: takesOf("profile-takes") }), LOOK_FIELDS],
];

for (const [kind, session, fields] of LATER_PAGES) {
	test(`the ${kind} page shows the current constraints escaped and submits only the changed one`, async () => {
		const nasty = `no "faces" <b>&</b> 'eyes'`;
		const s = { ...session(), constraints: { theme: nasty, style: nasty, facePolicy: nasty, ideas: nasty } };
		const html = renderPage(s);
		expect(html).not.toContain("<b>");
		const doc = parse(html);
		const inputs = [...doc.querySelectorAll("[data-constraint]")];
		expect(inputs.map((i) => i.getAttribute("data-constraint"))).toEqual(fields);
		expect(inputs.map((i) => i.getAttribute("value"))).toEqual(fields.map(() => nasty));
		// Closed until opened: typing stays optional.
		expect(doc.querySelector("details.constraints")?.hasAttribute("open")).toBe(false);
		const opened = await openPage(html);
		try {
			const input = opened.document.querySelector('[data-constraint="facePolicy"]') as unknown as { value: string };
			input.value = "no faces";
			const id = s.page?.id as string;
			expect(await opened.submit()).toEqual(sub(id, { constraintEdits: { facePolicy: "no faces" } }));
		} finally {
			await opened.close();
		}
	});
}

test("the cast page's constraint hint says the style is settled once a character is accepted", () => {
	const page: Page = { id: "c1", kind: "cast", cells: [cell(1, { idea: "barrel", style: "pixel", member: "barrel" })] };
	const s = { ...statesSession(), page };
	const hint = (x: Session) => parse(renderPage(x)).querySelector(".constraints .hint")?.textContent ?? "";
	expect(hint(s)).toContain("the theme keeps its style");
	expect(hint({ ...s, members: s.members.map((m) => ({ ...m, accepted: false })) })).toContain(
		"A new style draws the cast again",
	);
});
