import type { Idea } from "../prompt/compose";
import { STATE_ORDER, type State } from "../state";
import {
	type CastDrawing,
	type ConstraintKey,
	type Member,
	type Next,
	type Page,
	type PageCell,
	type Pick,
	type Session,
	type StateMark,
	registerIdeas,
} from "./model";

export type { Next };

export type Submission = {
	pageId: string;
	picks: number[];
	confirmed: number[];
	vetoes: string[];
	removes: string[];
	reroll: boolean;
	rerollCells: { member: string; state: State }[];
	takesFor: { member: string; state: State } | null;
	chooseTake: number | null;
	switchStyle: boolean;
	stop: boolean;
	count: number | null;
	constraintEdits: Partial<Session["constraints"]>;
	limitUsd: number | null;
	// Members whose whole board of close-ups is drawn again; a profiles page only.
	reboard: string[];
};

export type Stage = "grid" | "cast" | "states" | "profiles";

// Distinct picked ideas, minus removed and vetoed, in first-pick order.
export function retainedIdeas(s: Session): string[] {
	const gone = new Set([...s.removed, ...s.vetoed]);
	const out: string[] = [];
	for (const p of s.picks) if (!gone.has(p.idea) && !out.includes(p.idea)) out.push(p.idea);
	return out;
}

// The cast: retained ideas while picking, the member list once stopped (it then holds fill-ins too).
export function castIdeas(s: Session): string[] {
	return s.stopped ? s.members.map((m) => m.idea) : retainedIdeas(s);
}

export function remaining(s: Session): number {
	return Math.max(0, s.target - castIdeas(s).length);
}

export function removalsNeeded(s: Session): number {
	return Math.max(0, castIdeas(s).length - s.target);
}

// Every pick votes, including picks of ideas later vetoed or removed.
export function styleVotes({ picks }: { picks: Pick[] }): Map<string, number> {
	const votes = new Map<string, number>();
	for (const p of picks) votes.set(p.style, (votes.get(p.style) ?? 0) + 1);
	return votes;
}

// Most votes first; ties to the style picked most recently.
function rankedStyles(s: { picks: Pick[] }): string[] {
	const votes = styleVotes(s);
	const last = new Map<string, number>();
	s.picks.forEach((p, i) => last.set(p.style, i));
	return [...votes.keys()].sort(
		(a, b) => (votes.get(b) ?? 0) - (votes.get(a) ?? 0) || (last.get(b) ?? 0) - (last.get(a) ?? 0),
	);
}

export function workingStyle(s: Session, forgemasterChoice: string): string {
	return rankedStyles(s)[0] ?? forgemasterChoice;
}

// The best-voted style other than the current working style (the top-voted one while none is set);
// with no votes, the forgemaster's alternative.
export function runnerUpStyle(s: Session): string | null {
	const ranked = rankedStyles(s);
	if (ranked.length === 0) return s.alternativeStyle;
	const current = s.workingStyle ?? ranked[0];
	return ranked.find((st) => st !== current) ?? null;
}

// The style constraint was edited and nobody has voted since: the working style has to be chosen
// again under the new text (`cast --style`, or the owner's Switch) before the cast can be accepted.
export function styleOpen(s: Session): boolean {
	return s.styleEditedAt !== undefined && s.picks.length === s.styleEditedAt;
}

export function applyPicks(s: Session, picks: Pick[]): Session {
	if (picks.length > 0 && s.stopped) throw new Error("picks after stop");
	const next = structuredClone(s);
	for (const p of picks) {
		if (!next.ideas[p.idea]) throw new Error(`pick of unregistered idea ${p.idea}`);
		if (!next.styles[p.style]) throw new Error(`pick of unregistered style ${p.style}`);
		const was = retainedIdeas(next).includes(p.idea);
		next.picks.push(p);
		const now = retainedIdeas(next);
		if (!was && now.includes(p.idea) && now.length > next.target) next.target += 1;
	}
	return next;
}

function inCast(s: Session, idea: string, action: string): void {
	if (!castIdeas(s).includes(idea)) throw new Error(`${action}: ${idea} is not in the cast`);
}

// A pending request leaves with the member it names.
function withoutPendingFor(pending: Session["pending"], idea: string): Session["pending"] {
	if (pending === null) return null;
	if (pending.kind === "takes" || pending.kind === "profile-takes") return pending.member === idea ? null : pending;
	const cells = pending.cells.filter((c) => c.member !== idea);
	if (pending.kind === "profiles") {
		const boards = pending.boards.filter((m) => m !== idea);
		return boards.length === 0 && cells.length === 0 ? null : { kind: "profiles", cells, boards };
	}
	const sheets = pending.sheets.filter((m) => m !== idea);
	return sheets.length === 0 && cells.length === 0 ? null : { kind: "states", cells, sheets };
}

export function veto(s: Session, idea: string): Session {
	inCast(s, idea, "veto");
	const next = structuredClone(s);
	next.vetoed.push(idea);
	next.members = next.members.filter((m) => m.idea !== idea);
	next.pending = withoutPendingFor(next.pending, idea);
	return next;
}

// A remove owed to a lowered count settles that debt and leaves the target alone; otherwise it
// shrinks the target by one, which never drops below 1.
export function remove(s: Session, idea: string): Session {
	inCast(s, idea, "remove");
	const owed = removalsNeeded(s) > 0;
	if (!owed && s.target <= 1) throw new Error("remove: the target cannot drop below 1");
	const next = structuredClone(s);
	next.removed.push(idea);
	next.members = next.members.filter((m) => m.idea !== idea);
	next.pending = withoutPendingFor(next.pending, idea);
	if (!owed) next.target -= 1;
	return next;
}

export function setTarget(s: Session, n: number): { session: Session; removalsNeeded: number } {
	if (!Number.isInteger(n) || n < 1) throw new Error(`target must be a positive integer, got ${n}`);
	const session = { ...structuredClone(s), target: n };
	return { session, removalsNeeded: removalsNeeded(session) };
}

const freshMember = (idea: string, style: string, castDrawings: Record<string, CastDrawing> = {}): Member => ({
	idea,
	style,
	accepted: false,
	sheet: null,
	states: {},
	poses: {},
	marks: {},
	castDrawings,
	profile: { states: {}, marks: {} },
});

// The working style after stop: from the votes, or the forgemaster's choice (`cast --style`)
// with its best alternative. Every member is redrawn in it, so acceptance, states and poses reset;
// cast drawings are kept per style, so a drawing already made in the new style is reused.
export function setWorkingStyle(s: Session, style: string, alternative: string | null): Session {
	if (!s.stopped) throw new Error("setWorkingStyle before stop");
	if (!s.styles[style]) throw new Error(`unregistered style ${style}`);
	if (alternative !== null && !s.styles[alternative]) throw new Error(`unregistered alternative style ${alternative}`);
	if (alternative === style) throw new Error(`alternative style ${alternative} is the working style`);
	const next = structuredClone(s);
	next.workingStyle = style;
	next.alternativeStyle = alternative;
	next.styleEditedAt = undefined;
	next.members = next.members.map((m) => freshMember(m.idea, style, m.castDrawings));
	return next;
}

// An idea that may join the cast: not one the owner vetoed or removed, and not in it already.
function joinable(s: Session, id: string, what: string): void {
	if (s.vetoed.includes(id) || s.removed.includes(id)) throw new Error(`${what} ${id} was vetoed or removed`);
	if (castIdeas(s).includes(id)) throw new Error(`${what} ${id} is already in the cast`);
}

// New character ideas drawn to fill the cast up to the target, in the working style.
export function addFillIns(s: Session, ideas: Idea[]): Session {
	if (!s.stopped) throw new Error("addFillIns before stop");
	const style = s.workingStyle;
	if (style === null) throw new Error("addFillIns before a working style is set");
	if (ideas.length > remaining(s)) throw new Error(`${ideas.length} fill-ins exceed remaining ${remaining(s)}`);
	const next = registerIdeas(structuredClone(s), ideas);
	for (const { id } of ideas) {
		joinable(next, id, "fill-in");
		next.members.push(freshMember(id, style));
	}
	return next;
}

// A member not yet accepted whose character a constraint edit changed becomes a new idea at its
// own place in the cast. It holds no drawings, so the next cast round draws it. An idea id keeps
// its text for good, so a reworded character takes a new id.
export function replaceMembers(s: Session, items: { member: string; idea: Idea }[]): Session {
	const style = s.workingStyle;
	if (!s.stopped || style === null) throw new Error("replaceMembers before a working style is set");
	const next = registerIdeas(
		structuredClone(s),
		items.map((x) => x.idea),
	);
	for (const { member, idea } of items) {
		const at = next.members.findIndex((m) => m.idea === member);
		if (at < 0) throw new Error(`replace: ${member} is not in the cast`);
		if (next.members[at]?.accepted) throw new Error(`replace: ${member} is accepted and stays`);
		joinable(next, idea.id, "replacement");
		next.members[at] = freshMember(idea.id, style);
		next.pending = withoutPendingFor(next.pending, member);
	}
	return next;
}

// The cast stage lasts while the cast is empty, short, over the target or not all accepted.
export function stageOf(s: Session): Stage {
	if (s.statesAccepted) return "profiles";
	if (!s.stopped) return "grid";
	if (s.members.length === 0 || s.members.some((m) => !m.accepted)) return "cast";
	if (remaining(s) > 0 || removalsNeeded(s) > 0) return "cast";
	return "states";
}

function cellAt(page: Page, n: number): PageCell {
	const cell = page.cells.find((c) => c.index === n);
	if (!cell) throw new Error(`cell ${n} is not on page ${page.id}`);
	return cell;
}

// An ambiguous (two shapes) or stray (part may be in a neighbouring cell) drawing is accepted only
// once the owner keeps it as one.
const unclear = (status: StateMark | PageCell["status"]): boolean => status === "ambiguous" || status === "stray";

// Empty and failed cells cannot be chosen; an unclear one only when confirmed.
function choosable(page: Page, n: number, confirmed: number[]): PageCell {
	const cell = cellAt(page, n);
	if (cell.status === "empty" || cell.status === "failed") {
		throw new Error(`cell ${n} is ${cell.status} and cannot be picked`);
	}
	if (unclear(cell.status) && !confirmed.includes(n)) {
		throw new Error(`cell ${n} is ${cell.status}; keep it as one before picking it`);
	}
	return cell;
}

function gridPicks(s: Session, page: Page, sub: Submission, at: string): Pick[] {
	if (sub.picks.length === 0) return [];
	const round = s.rounds.find((r) => r.pageId === page.id);
	if (!round) throw new Error(`no round for page ${page.id}`);
	if (new Set(sub.picks).size !== sub.picks.length) throw new Error("a cell is picked twice");
	return sub.picks.map((n) => {
		const cell = choosable(page, n, sub.confirmed);
		if (cell.idea === null || cell.style === null) throw new Error(`grid cell ${n} has no idea or style`);
		return { round: round.n, cell: n, idea: cell.idea, style: cell.style, at };
	});
}

function applyCastEdits(s: Session, sub: Submission): Session {
	let next = s;
	for (const idea of sub.vetoes) next = veto(next, idea);
	for (const idea of sub.removes) next = remove(next, idea);
	if (sub.count !== null) next = setTarget(next, sub.count).session;
	return next;
}

// Ends the picking rounds: the owner's Stop on a grid page, or `forge cast` reached while picking.
export function stopPicking(s: Session): Session {
	if (s.stopped) throw new Error("the session has already stopped picking");
	const next = structuredClone(s);
	next.stopped = true;
	// Votes made since the style constraint was edited come first: earlier ones chose among styles
	// drawn before it. With none since, the old choice stands in until it is made again (styleOpen).
	const since = rankedStyles({ picks: next.picks.slice(next.styleEditedAt ?? 0) });
	const style = since[0] ?? rankedStyles(next)[0] ?? null;
	const retained = retainedIdeas(next);
	if (style === null && retained.length > 0) throw new Error("retained ideas without style votes");
	// With no votes the cast is empty: workingStyle stays null until `cast --style` (setWorkingStyle).
	next.workingStyle = style;
	next.members = style === null ? [] : retained.map((idea) => freshMember(idea, style));
	return next;
}

const sameCell = (a: { member: string; state: State }, b: { member: string; state: State }): boolean =>
	a.member === b.member && a.state === b.state;

// A state's mark as the member holds it; with no mark, a missing state is empty.
export function stateMark(m: Member, state: State): StateMark {
	return m.marks[state] ?? (m.states[state] === undefined ? "empty" : "ok");
}

// A state whose redraw a stopped round left pending (the cell, or its member's sheet).
export function awaitingRedraw(s: Session, member: string, state: State): boolean {
	const p = s.pending;
	if (p === null || p.kind !== "states") return false;
	return p.sheets.includes(member) || p.cells.some((c) => c.member === member && c.state === state);
}

// A close-up's mark as the member holds it; with no mark, a missing close-up is empty.
export function profileMark(m: Member, state: State): StateMark {
	return m.profile.marks[state] ?? (m.profile.states[state] === undefined ? "empty" : "ok");
}

// A close-up whose redraw a stopped round left pending (the cell, or its member's board).
export function awaitingProfileRedraw(s: Session, member: string, state: State): boolean {
	const p = s.pending;
	if (p === null || p.kind !== "profiles") return false;
	return p.boards.includes(member) || p.cells.some((c) => c.member === member && c.state === state);
}

// The constraints that say how drawings look. The others, theme and ideas, say who the characters are.
export const LOOK_KEYS = ["style", "facePolicy"] as const satisfies readonly ConstraintKey[];

const editsLook = (edits: Submission["constraintEdits"]): boolean => LOOK_KEYS.some((key) => edits[key] !== undefined);

// A look edit on a page of states or close-ups: it asks for all the unaccepted ones again.
const redrawsAll = (page: Page, sub: Submission): boolean =>
	["states", "takes", "profiles", "profile-takes"].includes(page.kind) && editsLook(sub.constraintEdits);

// Every accepted member's drawn sheet, or drawn board, becomes a pending request in place of any
// other, so the stage's own command redraws them all and a stopped round resumes. The old drawings
// stay until then. A member with none drawn yet needs no request: that command draws it anyway.
function queueRedraws(s: Session, form: "states" | "profiles"): void {
	const drawn = s.members
		.filter((m) => m.accepted && (form === "states" ? m.sheet !== null : Object.keys(m.profile.marks).length > 0))
		.map((m) => m.idea);
	if (drawn.length === 0) return;
	s.pending =
		form === "states" ? { kind: "states", cells: [], sheets: drawn } : { kind: "profiles", cells: [], boards: drawn };
}

/**
 * Stores constraint edits, sent with a page or given in chat between pages, and applies them to everything not yet
 * accepted. Accepted characters keep their idea and style. A style edit while nobody is accepted
 * reopens the working style (see styleOpen). A style or face policy edit queues the drawn states,
 * or once those are accepted the drawn close-ups, for a redraw. Theme and ideas guide the
 * characters still to be written.
 */
export function editConstraints(s: Session, edits: Submission["constraintEdits"]): Session {
	const next = structuredClone(s);
	next.constraints = { ...next.constraints, ...edits };
	if (edits.style !== undefined && !next.members.some((m) => m.accepted)) next.styleEditedAt = next.picks.length;
	const allAccepted = next.page !== null && next.outcomes[next.page.id] === "pack";
	if (editsLook(edits) && !allAccepted) queueRedraws(next, next.statesAccepted ? "profiles" : "states");
	return next;
}

const unusable = (mark: StateMark): boolean => mark === "empty" || mark === "failed";

// The profiles page's owed redraws. A member with no usable close-up at all, one whose board a
// stopped round left pending, or one the owner marked, is reboarded as one call; its cells are
// then not rerolled one by one. Any other close-up that is empty, failed, awaiting a pending
// redraw, or unclear and not kept joins rerollCells.
function withRequiredProfileRedraws(s: Session, page: Page, sub: Submission): Submission {
	const reboard = [...sub.reboard];
	const members = [...new Set(page.cells.map((c) => c.member))];
	for (const idea of members) {
		const m = s.members.find((x) => x.idea === idea);
		if (idea === null || m === undefined) throw new Error(`profiles page ${page.id}: ${idea} is not a member`);
		const none = STATE_ORDER.every((st) => unusable(profileMark(m, st)));
		const pendingBoard = s.pending?.kind === "profiles" && s.pending.boards.includes(idea);
		if ((none || pendingBoard) && !reboard.includes(idea)) reboard.push(idea);
	}
	const rerollCells = sub.rerollCells.filter((c) => !reboard.includes(c.member));
	for (const c of page.cells) {
		if (c.member === null || c.state === null) throw new Error(`profiles cell ${c.index} has no member or state`);
		if (reboard.includes(c.member)) continue;
		const mark = profileMark(s.members.find((x) => x.idea === c.member) as Member, c.state);
		const owed =
			awaitingProfileRedraw(s, c.member, c.state) ||
			unusable(mark) ||
			(unclear(mark) && !sub.confirmed.includes(c.index));
		if (!owed) continue;
		const ref = { member: c.member, state: c.state };
		if (!rerollCells.some((r) => sameCell(r, ref))) rerollCells.push(ref);
	}
	return { ...sub, rerollCells, reboard };
}

/**
 * On a states page, every empty or failed state, and every ambiguous one the owner did
 * not keep as one, cannot be accepted, so it joins rerollCells (after the owner's own, in page
 * order). Marks are read from the members of `s`, the session the page belongs to. A state
 * awaiting a pending redraw is owed like a failed one, kept as one or not. A profiles page owes
 * its close-ups the same way, and whole boards through reboard. Other pages are returned unchanged,
 * and so is an edit that redraws the whole page, which covers every owed cell.
 */
export function withRequiredRerolls(s: Session, page: Page, sub: Submission): Submission {
	if (redrawsAll(page, sub)) return sub;
	if (page.kind === "profiles") return withRequiredProfileRedraws(s, page, sub);
	if (page.kind !== "states") return sub;
	const rerollCells = [...sub.rerollCells];
	for (const c of page.cells) {
		if (c.member === null || c.state === null) throw new Error(`states cell ${c.index} has no member or state`);
		const m = s.members.find((x) => x.idea === c.member);
		if (m === undefined) throw new Error(`states cell ${c.index}: ${c.member} is not a member`);
		const mark = stateMark(m, c.state);
		const owed =
			awaitingRedraw(s, c.member, c.state) ||
			mark === "empty" ||
			mark === "failed" ||
			(unclear(mark) && !sub.confirmed.includes(c.index));
		if (!owed) continue;
		const ref = { member: c.member, state: c.state };
		if (!rerollCells.some((r) => sameCell(r, ref))) rerollCells.push(ref);
	}
	return { ...sub, rerollCells };
}

// Keep as one on an ambiguous working-style cast drawing records it as kept, so it is
// accepted from now on and never asked about again. Other confirmed cells change nothing.
function keepCastDrawings(s: Session, page: Page, confirmed: number[]): void {
	for (const n of confirmed) {
		const cell = cellAt(page, n);
		if (cell.style === null || cell.style !== s.workingStyle || cell.member === null) continue;
		const drawing = s.members.find((m) => m.idea === cell.member)?.castDrawings[cell.style];
		if (drawing !== undefined && drawing.status === "ambiguous" && drawing.blob === cell.blob) drawing.status = "kept";
	}
}

// A member's working-style cast drawing can be accepted when it cut ok or was kept as one;
// an ambiguous one not kept, and a failed, empty or missing one (never held), cannot.
function usableCastDrawing(s: Session, m: Member): boolean {
	const drawing = s.workingStyle === null ? undefined : m.castDrawings[s.workingStyle];
	return drawing !== undefined && (drawing.status === "ok" || drawing.status === "kept");
}

function memberOf(s: Session, idea: string): Member {
	const m = s.members.find((x) => x.idea === idea);
	if (!m) throw new Error(`${idea} is not a member`);
	if (!m.accepted) throw new Error(`${idea} is not accepted`);
	return m;
}

// Keep as one: a confirmed unclear drawing is accepted from now on, unless it awaits a pending redraw.
function keepAsOne(
	s: Session,
	page: Page,
	confirmed: number[],
	awaiting: (member: string, state: State) => boolean,
	art: (m: Member) => { mark: (state: State) => StateMark; marks: Member["marks"] },
): void {
	for (const n of confirmed) {
		const cell = cellAt(page, n);
		const m = cell.member === null ? undefined : s.members.find((x) => x.idea === cell.member);
		if (cell.state === null || m === undefined || awaiting(m.idea, cell.state)) continue;
		const { mark, marks } = art(m);
		if (unclear(mark(cell.state))) marks[cell.state] = "kept";
	}
}

function onlyOn(page: Page, kinds: Page["kind"][], what: string, present: boolean): void {
	if (present && !kinds.includes(page.kind)) throw new Error(`${what} on a ${page.kind} page`);
}

/**
 * Applies one page submission, exactly once. Pure: the input is never mutated, and the caller
 * saves the returned session in one atomic write.
 *
 * Each application stores its `next` in `outcomes[pageId]`. A repeat (sub.pageId already in
 * s.applied) returns the very same session object and that stored `next`, so an interrupted
 * apply rerun never sends the caller to redraw a page already answered.
 *
 * A count that changes the target on a states or takes page routes to "cast": accepted members
 * stay accepted, and the cast page draws fill-ins or asks for removals. A states submission
 * combining that change with rerolls or takes is refused so those requests cannot be lost.
 * On a states page, cells that cannot be accepted are rerolled (see
 * withRequiredRerolls, which gives the submission as applied), and confirmed cells are kept.
 * On a cast page, likewise, a member whose working-style drawing cannot be accepted is rerolled
 * rather than accepted, and a confirmed ambiguous drawing is kept.
 *
 * A constraint edit applies to everything not yet accepted (see editConstraints) and never accepts
 * a page. A style or face policy edit redraws every state or close-up, so it is refused together
 * with a request for some of them or a chosen take.
 */
export function applySubmission(
	s: Session,
	sub: Submission,
	at: string = new Date().toISOString(),
): { session: Session; next: Next } {
	if (s.applied.includes(sub.pageId)) {
		const prior = s.outcomes[sub.pageId];
		if (prior === undefined) throw new Error(`page ${sub.pageId} was applied but has no recorded outcome`);
		return { session: s, next: prior };
	}
	const page = s.page;
	if (page === null || page.id !== sub.pageId) {
		throw new Error(`submission for page ${sub.pageId}, but the current page is ${page?.id ?? "none"}`);
	}
	onlyOn(page, ["grid"], "picks", sub.picks.length > 0);
	onlyOn(page, ["grid"], "stop", sub.stop);
	onlyOn(page, ["grid", "cast"], "vetoes", sub.vetoes.length > 0);
	onlyOn(page, ["grid", "cast"], "removes", sub.removes.length > 0);
	onlyOn(page, ["grid", "cast", "states", "takes"], "count", sub.count !== null);
	onlyOn(page, ["cast"], "switchStyle", sub.switchStyle);
	onlyOn(page, ["grid", "cast"], "reroll", sub.reroll);
	onlyOn(page, ["grid", "cast", "states", "takes", "profiles", "profile-takes"], "confirmed", sub.confirmed.length > 0);
	for (const n of sub.confirmed) cellAt(page, n);
	onlyOn(page, ["states", "profiles"], "rerollCells", sub.rerollCells.length > 0);
	onlyOn(page, ["states", "profiles"], "takesFor", sub.takesFor !== null);
	onlyOn(page, ["takes", "profile-takes"], "chooseTake", sub.chooseTake !== null);
	onlyOn(page, ["profiles"], "reboard", sub.reboard.length > 0);
	const { theme, ideas } = sub.constraintEdits;
	onlyOn(
		page,
		["grid", "cast", "states", "takes"],
		"a theme or character ideas edit",
		theme !== undefined || ideas !== undefined,
	);
	onlyOn(
		page,
		["grid", "cast", "states", "takes", "profiles", "profile-takes"],
		"a constraint edit",
		editsLook(sub.constraintEdits),
	);
	const marked = sub.rerollCells.length > 0 || sub.reboard.length > 0 || sub.takesFor !== null;
	if (redrawsAll(page, sub) && (marked || sub.chooseTake !== null)) {
		throw new Error(
			"Send a style or face policy edit separately: it draws every picture here again. Clear your marks and choices to send the edit, or restore the constraint to send them.",
		);
	}
	if (sub.switchStyle && sub.constraintEdits.style !== undefined) {
		throw new Error("Switch to the other style separately from a style edit: they ask for two different styles.");
	}

	let next = structuredClone(s);
	if (sub.limitUsd !== null) next.limitUsd = sub.limitUsd;
	const targetChanged = sub.count !== null && sub.count !== s.target;
	const edited = Object.keys(sub.constraintEdits).length > 0;

	let to: Next;
	switch (page.kind) {
		case "grid": {
			next = applyPicks(next, gridPicks(next, page, sub, at));
			next = applyCastEdits(next, sub);
			// After the picks: they were drawn before the edit.
			next = editConstraints(next, sub.constraintEdits);
			if (sub.stop) {
				next = stopPicking(next);
				to = "cast";
			} else {
				to = "grid";
			}
			break;
		}
		case "cast": {
			keepCastDrawings(next, page, sub.confirmed);
			next = applyCastEdits(next, sub);
			if (sub.switchStyle) {
				const runnerUp = runnerUpStyle(next);
				if (runnerUp === null) throw new Error("switchStyle with no runner-up style");
				next = setWorkingStyle(next, runnerUp, next.workingStyle);
			}
			next = editConstraints(next, sub.constraintEdits);
			const changed =
				edited || sub.vetoes.length > 0 || sub.removes.length > 0 || sub.switchStyle || sub.reroll || targetChanged;
			const settled = !changed && next.members.length > 0 && remaining(next) === 0 && removalsNeeded(next) === 0;
			const unusable = next.members.filter((m) => !usableCastDrawing(next, m));
			if (settled && unusable.length === 0) {
				next.members = next.members.map((m) => ({ ...m, accepted: true }));
				to = "states";
			} else {
				// A cast that would be accepted rerolls each member it cannot accept: its
				// working-style drawing is dropped, so the next cast round redraws it and only it.
				if (settled) for (const m of unusable) delete m.castDrawings[next.workingStyle as string];
				to = "cast";
			}
			break;
		}
		case "states": {
			if (sub.rerollCells.length > 0 && sub.takesFor !== null) throw new Error("rerollCells and takesFor together");
			// Owed cells are rerolled before any takes: the states page shown after a chosen take is
			// built from the takes page and cannot carry another cell's ambiguous mark. A takesFor sent
			// with owed cells stays in the applied submission; the owner asks again on the next page.
			const rerolls = withRequiredRerolls(s, page, sub).rerollCells;
			if (targetChanged && (rerolls.length > 0 || sub.takesFor !== null)) {
				throw new Error(
					"Change the count separately from rerolls or takes: restore the current count to finish these drawings, or clear the drawing requests before changing it.",
				);
			}
			for (const c of rerolls) memberOf(next, c.member);
			keepAsOne(
				next,
				page,
				sub.confirmed,
				(m, st) => awaitingRedraw(s, m, st),
				(m) => ({ mark: (st) => stateMark(m, st), marks: m.marks }),
			);
			if (sub.takesFor !== null) memberOf(next, sub.takesFor.member);
			if (sub.count !== null) next = setTarget(next, sub.count).session;
			next = editConstraints(next, sub.constraintEdits);
			if (targetChanged) to = "cast";
			else if (redrawsAll(page, sub) || rerolls.length > 0) to = "states";
			else if (sub.takesFor !== null || s.pending?.kind === "takes") to = "takes";
			else to = edited ? "states" : "profiles";
			// Accepting the states closes the states stage: the close-ups come next.
			if (to === "profiles") next.statesAccepted = true;
			break;
		}
		case "takes": {
			if (sub.count !== null) next = setTarget(next, sub.count).session;
			next = editConstraints(next, sub.constraintEdits);
			// No choice keeps the current drawing and returns to the states page, which is drawn free
			// (showStatesPage); more takes are asked for there, never paid for by a bare Submit.
			if (sub.chooseTake === null) {
				to = targetChanged ? "cast" : "states";
				break;
			}
			const cell = choosable(page, sub.chooseTake, sub.confirmed);
			if (cell.member === null || cell.state === null || cell.cut === null || cell.take === null) {
				throw new Error(`take ${sub.chooseTake} lacks a member, state, cut blob or take text`);
			}
			if (!STATE_ORDER.includes(cell.state)) throw new Error(`take ${sub.chooseTake} has unknown state ${cell.state}`);
			const m = memberOf(next, cell.member);
			// The pre-canvas cut, as Member.states holds it; blob is the take on its display canvas.
			m.states[cell.state] = cell.cut;
			m.poses[cell.state] = cell.take;
			m.marks[cell.state] = unclear(cell.status) ? "kept" : "ok";
			to = targetChanged ? "cast" : "states";
			break;
		}
		case "profiles": {
			if (sub.rerollCells.length > 0 && sub.takesFor !== null) throw new Error("rerollCells and takesFor together");
			// Owed close-ups are redrawn before any takes, as on a states page.
			const required = withRequiredRerolls(s, page, sub);
			for (const idea of required.reboard) memberOf(next, idea);
			for (const c of required.rerollCells) memberOf(next, c.member);
			keepAsOne(
				next,
				page,
				sub.confirmed,
				(m, st) => awaitingProfileRedraw(s, m, st),
				(m) => ({ mark: (st) => profileMark(m, st), marks: m.profile.marks }),
			);
			if (sub.takesFor !== null) memberOf(next, sub.takesFor.member);
			next = editConstraints(next, sub.constraintEdits);
			to =
				redrawsAll(page, sub) || required.rerollCells.length > 0 || required.reboard.length > 0
					? "profiles"
					: sub.takesFor !== null || s.pending?.kind === "profile-takes"
						? "profile-takes"
						: "pack";
			break;
		}
		case "profile-takes": {
			next = editConstraints(next, sub.constraintEdits);
			// No choice keeps the current close-up and returns to the profiles page, drawn free.
			if (sub.chooseTake === null) {
				to = "profiles";
				break;
			}
			const cell = choosable(page, sub.chooseTake, sub.confirmed);
			if (cell.member === null || cell.state === null || cell.cut === null) {
				throw new Error(`take ${sub.chooseTake} lacks a member, state or cut blob`);
			}
			if (!STATE_ORDER.includes(cell.state)) throw new Error(`take ${sub.chooseTake} has unknown state ${cell.state}`);
			const m = memberOf(next, cell.member);
			// The pre-canvas cut, as Member.profile.states holds it. The full figure and its pose stay.
			m.profile.states[cell.state] = cell.cut;
			m.profile.marks[cell.state] = unclear(cell.status) ? "kept" : "ok";
			to = "profiles";
			break;
		}
		// A credit page's Submit says credit was added; the stopped stage resumes as after a limit.
		case "limit":
		case "credit": {
			if (page.kind === "limit" && sub.limitUsd === null) throw new Error("limit page submitted without limitUsd");
			// In the stage a stopped round belongs to, the request it left undrawn is resumed by its
			// own command; in an earlier stage it waits, still pending, for its own stage.
			const stage = stageOf(next);
			const pending = next.pending;
			const own =
				pending === null ? null : pending.kind === "states" || pending.kind === "takes" ? "states" : "profiles";
			to = pending !== null && own === stage ? pending.kind : stage;
			break;
		}
		case "done":
			throw new Error(`page ${page.id} is the done page; it takes no submission`);
	}
	next.applied.push(sub.pageId);
	next.outcomes[sub.pageId] = to;
	return { session: next, next: to };
}

export function acceptedMember(s: Session, idea: string): Member {
	const m = s.members.find((x) => x.idea === idea);
	if (!m) throw new Error(`${idea} is not a member`);
	if (!m.accepted) throw new Error(`${idea} is not accepted`);
	return m;
}

// The default face line holds unless the face policy constraint says otherwise.
export const faceDefault = (s: Session): boolean =>
	s.constraints.facePolicy === "" || s.constraints.facePolicy === "default";
