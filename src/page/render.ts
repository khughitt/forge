// The owner's page: one HTML document per page kind, plain markup that page.js wires up through
// data attributes. Every text value from the session passes through esc().
import { LOOK_KEYS, awaitingProfileRedraw, awaitingRedraw, removalsNeeded, runnerUpStyle } from "../session/cast";
import { CONSTRAINT_KEYS, type ConstraintKey, type Page, type PageCell, type Session } from "../session/model";
import { STATE_ORDER, type State } from "../state";

export const DRAWING_TEXT = "Drawing the next page...";
const NO_PAGE_TEXT = "No page yet: the first one appears here when drawing starts.";
const UNCLEAR_TEXT: Partial<Record<PageCell["status"], string>> = {
	ambiguous: "unclear: two shapes",
	stray: "unclear: part may be in a neighbouring cell",
};
const AWAITING_TEXT = "awaiting a redraw";
const CARD_PX = 144;
// A close-up is shown large enough to judge its detail; its full-figure state sits small beside it.
const CLOSEUP_PX = 256;
const COMPANION_PX = 96;

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const esc = (text: string): string => text.replace(/[&<>"']/g, (ch) => ESCAPES[ch] as string);

const CSS = `
body { font: 14px/1.4 system-ui, sans-serif; margin: 1rem 1.5rem; background: #1c1c21; color: #e6e4e0; }
h1 { font-size: 1.2rem; margin: 0 0 .25rem; }
h2 { font-size: 1rem; margin: 1rem 0 .5rem; }
.hint { color: #a8a5a0; margin: 0 0 1rem; }
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start; }
.cell { display: flex; flex-direction: column; align-items: center; gap: 4px; width: ${CARD_PX + 12}px;
  padding: 6px; border: 2px solid transparent; border-radius: 6px; background: #26262c; }
.cell[data-action="pick"] { cursor: pointer; }
.cell.picked { border-color: #6fb3ff; background: #2a3442; }
.num { font-weight: 600; align-self: flex-start; }
img { object-fit: contain; background: #303038; }
img.upscaled { image-rendering: pixelated; }
.cell.closeup { width: ${CLOSEUP_PX + COMPANION_PX + 18}px; }
.figure-pair { display: flex; gap: 6px; align-items: flex-end; }
.companion { opacity: .9; }
.placeholder { width: ${CARD_PX}px; height: ${CARD_PX}px; display: flex; align-items: center; justify-content: center;
  border: 2px dashed #b05a5a; color: #e09a9a; box-sizing: border-box; }
.mark { color: #e8b84a; font-weight: 600; }
.idea, .style, .take-text { white-space: pre-line; text-align: center; overflow-wrap: anywhere; }
.style { color: #a8a5a0; }
.take { margin: 0 0 1rem; padding: 6px; border: 2px solid transparent; border-radius: 6px; }
.take.picked { border-color: #6fb3ff; }
.take .current { outline: 2px solid #6fb3ff; }
button { font: inherit; padding: 3px 10px; border-radius: 4px; border: 1px solid #55555f; background: #33333b;
  color: inherit; cursor: pointer; }
button[aria-pressed="true"] { background: #3d5a80; border-color: #6fb3ff; }
.controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 1rem 0; }
.constraints label { display: block; margin: 4px 0; }
.constraints input { width: 28rem; max-width: 100%; }
input[type="number"] { width: 6rem; }
.removals { color: #e8b84a; }
.submit { font-size: 1.05rem; padding: 6px 20px; }
.status { color: #e09a9a; }
.drawing { font-size: 1.1rem; margin-top: 2rem; }
`;

function htmlDocument(
	s: Session | null,
	body: { pageId: string | null; kind: string; title: string },
	main: string,
): string {
	const heading = s === null ? "" : `<header><h1>${esc(s.idea)}</h1></header>`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>forge: ${esc(body.title)}</title>
<style>${CSS}</style>
</head>
<body data-page-id="${esc(body.pageId ?? "")}" data-kind="${esc(body.kind)}">
${heading}
<main>
${main}
</main>
<p class="status" role="status"></p>
<script src="/page.js" defer></script>
</body>
</html>
`;
}

/**
 * Shown while no page is ready; page.js polls and loads the next page by itself. pageId null means
 * the session has had no page yet (the intro, before the first drawing command).
 */
export function renderDrawing(pageId: string | null): string {
	const text = pageId === null ? NO_PAGE_TEXT : DRAWING_TEXT;
	return htmlDocument(null, { pageId, kind: "drawing", title: "drawing" }, `<p class="drawing">${text}</p>`);
}

const ideaText = (s: Session, id: string | null): string => (id === null ? "" : (s.ideas[id]?.text ?? id));
const styleText = (s: Session, id: string | null): string => (id === null ? "" : (s.styles[id]?.text ?? id));

const img = (blob: string, state: State | null = null, cls = "", px = CARD_PX): string =>
	`<img src="/blob/${esc(blob)}" width="${px}" height="${px}" alt=""${
		state === null ? "" : ` data-state="${esc(state)}"`
	}${cls === "" ? "" : ` class="${cls}"`}>`;

const placeholder = (text: string, state: State | null = null, px = CARD_PX): string =>
	`<div class="placeholder"${px === CARD_PX ? "" : ` style="width:${px}px;height:${px}px"`}${
		state === null ? "" : ` data-state="${esc(state)}"`
	}>${esc(text)}</div>`;

// The picture for a cell: its image, a marked placeholder for empty and failed cells.
function picture(c: PageCell, state: State | null = null, cls = "", px = CARD_PX): string {
	if (c.status === "empty" || c.status === "failed") return placeholder(c.status, state, px);
	if (c.blob === null) throw new Error(`cell ${c.index} is ${c.status} but has no image`);
	const label = UNCLEAR_TEXT[c.status];
	const mark = label === undefined ? "" : `<span class="mark">${label}</span>`;
	return `${img(c.blob, state, cls, px)}${mark}`;
}

const keep = (c: PageCell): string =>
	UNCLEAR_TEXT[c.status] !== undefined
		? `<button type="button" data-action="keep" data-index="${c.index}" aria-pressed="false">Keep as one</button>`
		: "";

const cellAttrs = (c: PageCell): string => `data-cell data-index="${c.index}" data-status="${esc(c.status)}"`;

const toggle = (action: string, label: string, attrs = ""): string =>
	`<button type="button" data-action="${action}"${attrs} aria-pressed="false">${esc(label)}</button>`;

const countControl = (s: Session): string =>
	`<label>Count <input type="number" name="count" min="1" step="1" placeholder="${s.target}"></label>`;

const submitButton = `<button type="button" class="submit" data-action="submit">Submit</button>`;

const CONSTRAINT_LABELS: Record<ConstraintKey, string> = {
	theme: "Theme",
	style: "Style",
	facePolicy: "Face policy",
	ideas: "Character ideas",
};

// The session's editable constraints. hint says what an edit does on the page that shows them.
function constraintList(s: Session, hint: string, keys: readonly ConstraintKey[] = CONSTRAINT_KEYS): string {
	const fields = keys.map(
		(key) =>
			`<label>${CONSTRAINT_LABELS[key]} <input type="text" data-constraint="${key}" value="${esc(s.constraints[key])}"></label>`,
	);
	return `<details class="constraints"><summary>Constraints</summary>
<p class="hint">${hint}</p>
${fields.join("\n")}
</details>`;
}

const GRID_EDIT_HINT = "An edit applies to the pictures drawn from now on.";
const CAST_EDIT_HINT =
	"Optional. A new style draws the cast again in it. Any other edit changes the characters it affects.";
// The cast page again after a count change: the theme's style is settled by the accepted characters.
const CAST_AGAIN_EDIT_HINT =
	"Optional. The characters you accepted stay, and the theme keeps its style. An edit changes the new characters it affects; a style or face policy edit also draws the accepted characters' states again.";
const STATES_EDIT_HINT =
	"Optional. Edit the style or face policy, with nothing marked, to draw every state again. Theme and character ideas apply to characters added later. Your accepted characters stay.";
const TAKES_EDIT_HINT =
	"Optional. Edit the style or face policy, without choosing a take, to draw every state again. Theme and character ideas apply to characters added later. Your accepted characters stay.";
const PROFILES_EDIT_HINT =
	"Optional. Edit either, with nothing marked, to draw every close-up again. Your accepted states stay.";
const PROFILE_TAKES_EDIT_HINT =
	"Optional. Edit either, without choosing a take, to draw every close-up again. Your accepted states stay.";

function gridPage(s: Session, page: Page): string {
	const cells = page.cells.map((c) => {
		return `<div class="cell" ${cellAttrs(c)}${c.status === "ok" ? ` data-action="pick" aria-pressed="false"` : ""}>
<span class="num">${c.index}</span>${picture(c)}${keep(c)}
<span class="idea">${esc(ideaText(s, c.idea))}</span><span class="style">${esc(styleText(s, c.style))}</span>
</div>`;
	});
	return `<p class="hint">Click the cells you like, then Submit. Picking nothing is fine.</p>
<div class="row cells">
${cells.join("\n")}
</div>
<div class="controls">${toggle("reroll", "Reroll")}${toggle("stop", "Stop picking")}${countControl(s)}</div>
${constraintList(s, GRID_EDIT_HINT)}
<div class="controls">${submitButton}</div>`;
}

const memberOf = (c: PageCell): string => c.member ?? c.idea ?? "";

function castPage(s: Session, page: Page): string {
	const runnerUp = runnerUpStyle(s);
	const members = page.cells.filter((c) => runnerUp === null || c.style !== runnerUp);
	const alternates = runnerUp === null ? [] : page.cells.filter((c) => c.style === runnerUp);
	const memberCells = members.map((c) => {
		const idea = ` data-idea="${esc(memberOf(c))}"`;
		return `<div class="cell" ${cellAttrs(c)} data-member="${esc(memberOf(c))}">
<span class="num">${c.index}</span>${picture(c)}${keep(c)}
<span class="idea">${esc(ideaText(s, c.idea))}</span>
<div class="actions">${toggle("veto", "Veto", idea)}${toggle("remove", "Remove", idea)}</div>
</div>`;
	});
	const owed = removalsNeeded(s);
	const removals =
		owed > 0
			? `<p class="removals">The count is below the cast: ${owed} ${owed === 1 ? "removal" : "removals"} asked for. Click Remove on the members to drop.</p>`
			: "";
	const row =
		runnerUp === null
			? ""
			: `<section class="runner-up"><h2>The same cast in ${esc(styleText(s, runnerUp))}</h2>
<div class="row">
${alternates
	.map(
		(c) =>
			`<div class="cell" ${cellAttrs(c)}><span class="num">${c.index}</span>${picture(c)}<span class="idea">${esc(ideaText(s, c.idea))}</span></div>`,
	)
	.join("\n")}
</div>
<div class="controls">${toggle("switch", "Switch to this style")}</div>
</section>`;
	return `<p class="hint">Veto replaces a member with a new idea; Remove drops it and shrinks the cast. Reroll draws the failed and empty cells again. Submit with nothing marked to accept the cast: a failed, empty or unclear drawing is drawn again instead, unless you Keep as one.</p>
<section class="members"><h2>The cast in ${esc(styleText(s, s.workingStyle))}</h2>
<div class="row">
${memberCells.join("\n")}
</div>
</section>
${removals}
${row}
<div class="controls">${toggle("reroll", "Reroll")}${countControl(s)}</div>
${constraintList(s, s.members.some((m) => m.accepted) ? CAST_AGAIN_EDIT_HINT : CAST_EDIT_HINT)}
<div class="controls">${submitButton}</div>`;
}

// Cells grouped by member, in first-appearance order.
function byMember(cells: PageCell[]): [string, PageCell[]][] {
	const groups = new Map<string, PageCell[]>();
	for (const c of cells) {
		const m = memberOf(c);
		groups.set(m, [...(groups.get(m) ?? []), c]);
	}
	return [...groups];
}

function statesPage(s: Session, page: Page): string {
	const rows = byMember(page.cells).map(([member, cells]) => {
		const shown = STATE_ORDER.map((st) => {
			const c = cells.find((x) => x.state === st);
			if (c === undefined) throw new Error(`states page ${page.id}: ${member} has no ${st} cell`);
			const ref = ` data-member="${esc(member)}" data-state="${esc(st)}"`;
			// A state whose redraw is pending is not accepted from this page.
			const after = awaitingRedraw(s, member, st) ? `<span class="mark">${AWAITING_TEXT}</span>` : keep(c);
			return `<div class="cell" ${cellAttrs(c)} data-state="${esc(st)}">
<span class="num">${c.index}</span><span class="state-name">${esc(st)}</span>${picture(c, st)}${after}
${toggle("reroll-cell", "Reroll", ref)}${toggle("takes", "More takes of this cell", ref)}
</div>`;
		});
		return `<div class="member-row" data-member="${esc(member)}">
<h2>${esc(ideaText(s, member))}</h2>
<div class="row">
${shown.join("\n")}
</div>
</div>`;
	});
	return `<p class="hint">Mark cells to reroll, or ask for more takes of one cell. Submit with nothing marked to accept every sheet.</p>
${rows.join("\n")}
<div class="controls">${countControl(s)}</div>
${constraintList(s, STATES_EDIT_HINT)}
<div class="controls">${submitButton}</div>`;
}

// Each member's six close-ups in state order, each with its full-figure state small beside it, so
// likeness and state can be checked at a glance.
function profilesPage(s: Session, page: Page): string {
	const rows = byMember(page.cells).map(([member, cells]) => {
		const shown = STATE_ORDER.map((st) => {
			const c = cells.find((x) => x.state === st);
			if (c === undefined) throw new Error(`profiles page ${page.id}: ${member} has no ${st} cell`);
			const ref = ` data-member="${esc(member)}" data-state="${esc(st)}"`;
			const companion = c.companion === null ? "" : img(c.companion, null, "companion", COMPANION_PX);
			// A close-up whose redraw is pending is not accepted from this page.
			const after = awaitingProfileRedraw(s, member, st) ? `<span class="mark">${AWAITING_TEXT}</span>` : keep(c);
			return `<div class="cell closeup" ${cellAttrs(c)} data-state="${esc(st)}">
<span class="num">${c.index}</span><span class="state-name">${esc(st)}</span><div class="figure-pair">${picture(c, st, "", CLOSEUP_PX)}${companion}</div>${after}
${toggle("reroll-cell", "Reroll", ref)}${toggle("takes", "More takes of this close-up", ref)}
</div>`;
		});
		return `<div class="member-row" data-member="${esc(member)}">
<h2>${esc(ideaText(s, member))}</h2>
<div class="row">
${shown.join("\n")}
</div>
<div class="controls">${toggle("reboard", "Redraw all six", ` data-member="${esc(member)}"`)}</div>
</div>`;
	});
	return `<p class="hint">Each close-up is shown large, with its full-figure state small beside it. Mark close-ups to reroll, redraw a member's whole board, or ask for more takes of one close-up. Submit with nothing marked to accept every close-up: an empty, failed or unclear one is drawn again instead, unless you Keep as one.</p>
${rows.join("\n")}
${constraintList(s, PROFILES_EDIT_HINT, LOOK_KEYS)}
<div class="controls">${submitButton}</div>`;
}

// closeups: a profile-takes page, whose takes and neighbours are close-ups; it has no count control.
function takesPage(s: Session, page: Page, closeups = false): string {
	const first = page.cells[0];
	const what = closeups ? "the close-up of " : "";
	const title =
		first === undefined
			? "Takes"
			: `Takes of ${what}${esc(first.state ?? "")} for ${esc(ideaText(s, first.member ?? first.idea))}`;
	const rows = page.cells.map((c) => {
		const states = STATE_ORDER.map((st) => {
			const px = closeups ? CLOSEUP_PX : CARD_PX;
			if (st === c.state) return picture(c, st, "current", px);
			const other = c.beside?.[st];
			return other === undefined ? placeholder(`no ${st}`, st, px) : img(other, st, "", px);
		});
		const choose =
			c.status === "ok"
				? `<button type="button" data-action="choose" data-index="${c.index}" aria-pressed="false">Choose</button>`
				: keep(c);
		return `<div class="take" ${cellAttrs(c)}>
<span class="num">${c.index}</span><p class="take-text">${esc(c.take ?? "")}</p>
<div class="row">${states.join("")}</div>
<div class="controls">${choose}</div>
</div>`;
	});
	const hint = closeups
		? "Each take is shown beside the other five close-ups. Choose one, then Submit. Submit without choosing to keep the current close-up; more takes are asked for on the close-ups page."
		: "Each take is shown beside the other five states. Choose one, then Submit. Submit without choosing to keep the current drawing; more takes are asked for on the states page.";
	return `<h2>${title}</h2>
<p class="hint">${hint}</p>
${rows.join("\n")}
${closeups ? "" : `<div class="controls">${countControl(s)}</div>`}
${closeups ? constraintList(s, PROFILE_TAKES_EDIT_HINT, LOOK_KEYS) : constraintList(s, TAKES_EDIT_HINT)}
<div class="controls">${submitButton}</div>`;
}

function limitPage(s: Session): string {
	const current = s.limitUsd === null ? "" : ` The current limit is $${s.limitUsd.toFixed(2)}.`;
	return `<p class="hint">Generation has stopped at the spending limit.${current} Set a new limit to continue.</p>
<div class="controls"><label>New limit (USD) <input type="number" name="limit" min="0.01" step="0.01"></label></div>
<div class="controls">${submitButton}</div>`;
}

const usd = (n: number): string => `$${n.toFixed(2)}`;

// A round stopped because the OpenRouter account cannot hold another call in flight. Submit says
// credit was added; the next round reads the credit again.
function creditPage(page: Page): string {
	if (page.credit === undefined) throw new Error(`credit page ${page.id} has no credit reading`);
	const { availableUsd, reservationUsd } = page.credit;
	return `<p class="hint">Generation has stopped: your OpenRouter credit is too low to start another image.
${usd(availableUsd)} is available, and each image call holds about ${usd(reservationUsd)} of it while it runs (the call bills far less when it finishes).</p>
<p class="hint">Add credit at https://openrouter.ai/settings/credits, then Submit to continue.</p>
<div class="controls">${submitButton}</div>`;
}

// The last page. Nothing to submit; the tab can be closed.
function donePage(s: Session): string {
	if (s.packDir === null) throw new Error("the done page needs the pack directory");
	return `<p class="hint">The theme pack is written to ${esc(s.packDir)}. You can close this tab.</p>`;
}

/** The session's current page, or the drawing page while none is ready. */
export function renderPage(s: Session): string {
	const page = s.page;
	if (page === null) return renderDrawing(null);
	const main = (() => {
		switch (page.kind) {
			case "grid":
				return gridPage(s, page);
			case "cast":
				return castPage(s, page);
			case "states":
				return statesPage(s, page);
			case "takes":
				return takesPage(s, page);
			case "profiles":
				return profilesPage(s, page);
			case "profile-takes":
				return takesPage(s, page, true);
			case "limit":
				return limitPage(s);
			case "credit":
				return creditPage(page);
			case "done":
				return donePage(s);
		}
	})();
	return htmlDocument(s, { pageId: page.id, kind: page.kind, title: page.kind }, main);
}
