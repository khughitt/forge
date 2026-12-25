// Rounds: the forgemaster's choices become paid image requests, and the results become page cells.
// The paid-call plumbing is in draw.ts.
import type { Anchor } from "../image/canvas";
import { placeStates } from "../image/canvas";
import { compileGrid } from "../image/compile";
import type { Cell } from "../image/cut";
import { type Rgba, decodePng } from "../image/png";
import { type Idea, type Style, gridPrompt, replacementPrompt, stateSheetPrompt } from "../prompt/compose";
import { STATE_CONTRACT } from "../prompt/contract";
import { acceptedMember, faceDefault, runnerUpStyle, stateMark } from "../session/cast";
import {
	type CellSource,
	type CreditShort,
	type Member,
	type Page,
	type PageCell,
	type Pending,
	type Session,
	type StateMark,
	registerIdeas,
	registerStyles,
} from "../session/model";
import { SHEET, STATE_ORDER, type State } from "../state";
import { getBlob, putBlob } from "../store/cas";
import {
	type CompileResult,
	type Deps,
	type Job,
	type Layout,
	NO_SOURCES,
	type RoundResult,
	type Sources,
	type Stopped,
	type TargetCut,
	begin,
	blobOf,
	cutTargetCellPure,
	distinct,
	draw,
	failed,
	finish,
	known,
	logCompileResult,
	logStrayCells,
	markKey,
	pageId,
	priceKey,
	reusedPlacedBlobs,
	stopPage,
	tryCompile,
} from "./draw";
import { type StateCell, remainingRequests } from "./pending";

// Every member is placed around its floor in phase 1.
const ANCHOR: Anchor = "floor";

type Status = PageCell["status"];

function checkLayout(layout: Layout): void {
	const { cols, rows, perImage } = layout;
	for (const v of [cols, rows, perImage]) {
		if (!Number.isInteger(v) || v < 1)
			throw new Error(`layout ${JSON.stringify(layout)}: values must be positive integers`);
	}
	if (perImage > cols * rows)
		throw new Error(`layout ${JSON.stringify(layout)}: perImage exceeds ${cols * rows} cells`);
	priceKey(cols, rows, false);
}

// source: the image this cell was cut from in this round; null when its call failed or it was reused.
type Drawn = { status: Status; blob: string | null; source: CellSource | null };

const sourcesOf = (cells: { index: number; drawn: Drawn }[]): Sources =>
	new Map(cells.flatMap(({ index, drawn }) => (drawn.source === null ? [] : [[index, drawn.source] as const])));

// Draws specs in images of layout.perImage cells (the last may hold fewer). Results line up with
// specs: the compiled cell's blob and its cut status, or failed when its image failed.
async function drawGrid(
	s: Session,
	round: number,
	specs: { idea: Idea; style: Style; index: number }[],
	layout: Layout,
	deps: Deps,
): Promise<{ drawn: Drawn[]; stopped: Stopped; credit: CreditShort | null }> {
	const chunks: (typeof specs)[] = [];
	for (let i = 0; i < specs.length; i += layout.perImage) chunks.push(specs.slice(i, i + layout.perImage));
	const jobs: Job[] = chunks.map((chunk) => {
		const one = <T>(xs: T[]): T | null => (new Set(xs).size === 1 ? (xs[0] as T) : null);
		return {
			prompt: gridPrompt(chunk, layout.cols, layout.rows),
			references: [],
			layout,
			cell: chunk.length === 1 ? (chunk[0]?.index ?? null) : null,
			ingredients: { idea: one(chunk.map((c) => c.idea.id)), style: one(chunk.map((c) => c.style.id)) },
		};
	});
	const precompiled: (CompileResult<Cell[]> | null | undefined)[] = [];
	const compileChunk = (k: number, outcome: { png: Uint8Array | null; sha: string | null }) =>
		tryCompile(outcome, (png) =>
			compileGrid(
				png,
				layout.cols,
				layout.rows,
				(chunks[k] as typeof specs).map((c) => c.idea.translucency === "violet"),
			),
		);
	const { outcomes, stopped, credit } = await draw(s, round, jobs, deps, (k, outcome) => {
		precompiled[k] = compileChunk(k, outcome);
	});
	const drawn: Drawn[] = [];
	chunks.forEach((chunk, k) => {
		const outcome = outcomes[k] ?? failed;
		const cells = logCompileResult(
			s,
			round,
			outcome,
			precompiled[k] !== undefined ? precompiled[k] : compileChunk(k, outcome),
		);
		chunk.forEach((_, j) => {
			const cell: Cell | undefined = cells?.[j];
			drawn.push(
				cell && outcome.sha !== null
					? { status: cell.status, blob: blobOf(cell.img), source: { image: outcome.sha, cell: cell.index } }
					: { status: "failed", blob: null, source: null },
			);
		});
	});
	return { drawn, stopped, credit };
}

const gridCell = (index: number, idea: string, style: string, member: string | null, d: Drawn): PageCell => ({
	index,
	idea,
	style,
	member,
	state: null,
	blob: d.blob,
	cut: null,
	beside: null,
	companion: null,
	status: d.status,
	take: null,
});

/** A picking round: cells numbered 1..n across the whole page, each bound to its idea and style. */
export async function runGridRound(
	s: Session,
	cells: { idea: Idea; style: Style }[],
	layout: Layout,
	deps: Deps,
): Promise<RoundResult> {
	if (s.stopped) throw new Error("runGridRound after stop");
	if (cells.length === 0) throw new Error("runGridRound: no cells");
	checkLayout(layout);
	const registered = registerStyles(
		registerIdeas(
			s,
			cells.map((c) => c.idea),
		),
		cells.map((c) => c.style),
	);
	const { next, round, startedAt } = begin(registered, "grid");
	const specs = cells.map((c, i) => ({ ...c, index: i + 1 }));
	const { drawn, stopped, credit } = await drawGrid(next, round, specs, layout, deps);
	if (stopped) return finish(next, round, startedAt, stopPage(stopped, credit), stopped, NO_SOURCES);
	const page: Page = {
		id: pageId(),
		kind: "grid",
		cells: specs.map((c, i) => gridCell(c.index, c.idea.id, c.style.id, null, drawn[i] as Drawn)),
	};
	const sources = sourcesOf(specs.map((c, i) => ({ index: c.index, drawn: drawn[i] as Drawn })));
	return finish(next, round, startedAt, page, null, sources);
}

/**
 * The cast page. Every member in the working style, then, when there is a runner-up
 * style, the same cast in it. A member that already has a drawing in a style (its
 * castDrawings, kept across pages and stages) reuses it with no new call; each cell drawn ok or
 * ambiguous here is recorded there with its status, and a reused drawing shows that status
 * (a kept one shows ok). Failed and empty cells are not recorded, so the next round redraws them.
 */
export async function runCastRound(s: Session, layout: Layout, deps: Deps): Promise<RoundResult> {
	if (!s.stopped) throw new Error("runCastRound before stop");
	if (s.workingStyle === null) throw new Error("runCastRound before a working style is set");
	if (s.members.length === 0) throw new Error("runCastRound with an empty cast");
	checkLayout(layout);
	const runnerUp = runnerUpStyle(s);
	const styles = runnerUp === null ? [s.workingStyle] : [s.workingStyle, runnerUp];
	const specs = styles.flatMap((st) =>
		s.members.map((m) => ({ idea: known(s.ideas, m.idea, "idea"), style: known(s.styles, st, "style"), member: m })),
	);
	const reused = specs.map((c): Drawn | undefined => {
		const held = c.member.castDrawings[c.style.id];
		if (held === undefined) return undefined;
		return { blob: held.blob, status: held.status === "kept" ? "ok" : held.status, source: null };
	});
	const { next, round, startedAt } = begin(s, "cast");
	const toDraw = specs.map((c, i) => ({ ...c, index: i + 1 })).filter((_, i) => reused[i] === undefined);
	const { drawn, stopped, credit } =
		toDraw.length > 0 ? await drawGrid(next, round, toDraw, layout, deps) : { drawn: [], stopped: null, credit: null };
	toDraw.forEach((c, i) => {
		const d = drawn[i] as Drawn;
		if (d.blob !== null && (d.status === "ok" || d.status === "ambiguous")) {
			const m = next.members.find((x) => x.idea === c.idea.id) as Member;
			m.castDrawings[c.style.id] = { blob: d.blob, status: d.status };
		}
	});
	if (stopped) return finish(next, round, startedAt, stopPage(stopped, credit), stopped, NO_SOURCES);
	const byIndex = new Map(toDraw.map((c, i) => [c.index, drawn[i] as Drawn]));
	const page: Page = {
		id: pageId(),
		kind: "cast",
		cells: specs.map((c, i) => {
			const d = reused[i] ?? (byIndex.get(i + 1) as Drawn);
			return gridCell(i + 1, c.idea.id, c.style.id, c.idea.id, d);
		}),
	};
	return finish(
		next,
		round,
		startedAt,
		page,
		null,
		sourcesOf([...byIndex].map(([index, drawn]) => ({ index, drawn }))),
	);
}

function withSheet(s: Session, idea: string): Member & { sheet: string } {
	const m = acceptedMember(s, idea);
	if (m.sheet === null) throw new Error(`${idea} has no state sheet to send as references`);
	return m as Member & { sheet: string };
}

const poseText = (s: Session, state: State): string =>
	s.specialization === null ? STATE_CONTRACT[state] : `${STATE_CONTRACT[state]}\n${s.specialization}`;

const decodedStates = (
	m: Member,
	except: State | null = null,
	preDecoded?: Partial<Record<State, Rgba>>,
): Partial<Record<State, Rgba>> => {
	const out: Partial<Record<State, Rgba>> = {};
	for (const st of STATE_ORDER) {
		const sha = m.states[st];
		if (sha !== undefined && st !== except) out[st] = preDecoded?.[st] ?? decodePng(getBlob(sha));
	}
	return out;
};

// A kept state is shown as accepted; every other mark is shown as it stands.
const shownStatus = (mark: StateMark): Status => (mark === "kept" ? "ok" : mark);

// Every accepted member's six states, placed on its shared canvas, in state order, each with the
// mark its member holds (failed or empty shows no image). Reuses placed blobs from the previous
// states page when a member's six cut SHAs are unchanged.
function statesPage(
	s: Session,
	prevPage: Page | null = null,
	decodedByMember?: Map<string, Partial<Record<State, Rgba>>>,
): Page {
	const cells: PageCell[] = [];
	for (const m of s.members.filter((x) => x.accepted)) {
		const reused = reusedPlacedBlobs(prevPage, "states", m.idea, m.states);
		const placed = reused === null ? placeStates(decodedStates(m, null, decodedByMember?.get(m.idea)), ANCHOR) : null;
		for (const st of STATE_ORDER) {
			const status = shownStatus(stateMark(m, st));
			const blob =
				status === "failed" || status === "empty"
					? null
					: reused !== null
						? (reused[st] ?? null)
						: placed?.[st] === undefined
							? null
							: putBlob(placed[st] as Uint8Array);
			cells.push({
				index: cells.length + 1,
				idea: m.idea,
				style: m.style,
				member: m.idea,
				state: st,
				blob,
				cut: m.states[st] ?? null,
				beside: null,
				companion: null,
				status,
				take: null,
			});
		}
	}
	return { id: pageId(), kind: "states", cells };
}

/**
 * The states page again, from what the members hold, with no provider call: after a
 * chosen take, or after a limit renewal in the states stage. It is a round of its own, so the wait
 * from the submit to this page is logged like any other.
 */
export function showStatesPage(s: Session): RoundResult {
	if (!s.members.some((m) => m.accepted)) throw new Error("showStatesPage: no accepted members");
	const { next, round, startedAt } = begin(s, "states");
	return finish(next, round, startedAt, statesPage(next, s.page), null, NO_SOURCES);
}

// The page number a member's state will carry on the states page.
function statesIndex(s: Session, idea: string, state: State): number {
	const pos = s.members.filter((m) => m.accepted).findIndex((m) => m.idea === idea);
	return pos * STATE_ORDER.length + STATE_ORDER.indexOf(state) + 1;
}

/**
 * One states round: a six-state sheet for each member in `sheets`, and a replacement
 * for each of `cells`, drawn from its member's accepted sheet, across members, onto one page. Only
 * accepted members are drawn; a member is either resheeted or has cells replaced, not both. A
 * missed replacement keeps the old state, marked failed. Whatever a stop leaves
 * unsent stays in `pending` (with any states requests pending before), and is refused while a
 * takes request is pending.
 */
export async function runStateRedraws(
	s: Session,
	plan: { sheets: string[]; cells: StateCell[] },
	deps: Deps,
): Promise<RoundResult> {
	const { sheets, cells } = plan;
	if (sheets.length === 0 && cells.length === 0) throw new Error("runStateRedraws: nothing to draw");
	if (s.pending?.kind === "takes") {
		throw new Error(
			`a takes request for ${s.pending.member}:${s.pending.state} is pending; resume it with forge takes`,
		);
	}
	distinct(sheets, "member");
	distinct(
		cells.map((c) => markKey(c.member, c.state)),
		"cell",
	);
	const sheetTargets = sheets.map((id) => acceptedMember(s, id));
	for (const c of cells) {
		if (!STATE_ORDER.includes(c.state)) throw new Error(`unknown state ${c.state}`);
		if (sheets.includes(c.member)) throw new Error(`${c.member} is both resheeted and replaced`);
		withSheet(s, c.member);
	}
	const { next, round, startedAt } = begin(s, "states");
	const sheetJobs: Job[] = sheetTargets.map((m) => ({
		prompt: stateSheetPrompt(
			known(s.ideas, m.idea, "idea"),
			known(s.styles, m.style, "style"),
			s.specialization,
			faceDefault(s),
		),
		references: [],
		layout: SHEET,
		cell: null,
		ingredients: { idea: m.idea, style: m.style },
	}));
	const cellJobs: Job[] = cells.map(({ member, state }) => {
		const m = withSheet(s, member);
		return {
			prompt: replacementPrompt(known(s.ideas, m.idea, "idea"), known(s.styles, m.style, "style"), state, null),
			references: [m.sheet],
			layout: SHEET,
			cell: statesIndex(s, member, state),
			ingredients: { idea: m.idea, style: m.style },
		};
	});
	const precompiledSheets: (CompileResult<Cell[]> | null | undefined)[] = [];
	const precompiledCells: (CompileResult<TargetCut> | null | undefined)[] = [];
	const { outcomes, stopped, credit } = await draw(next, round, [...sheetJobs, ...cellJobs], deps, (idx, outcome) => {
		if (idx < sheetJobs.length) {
			const target = sheetTargets[idx] as Member;
			const violet = known(s.ideas, target.idea, "idea").translucency === "violet";
			precompiledSheets[idx] = tryCompile(outcome, (png) => compileGrid(png, SHEET.cols, SHEET.rows, violet));
		} else {
			const { member, state } = cells[idx - sheetJobs.length] as StateCell;
			const idea = known(s.ideas, member, "idea");
			precompiledCells[idx - sheetJobs.length] = tryCompile(outcome, (png) => cutTargetCellPure(png, state, idea));
		}
	});
	const memberIn = (idea: string): Member => next.members.find((x) => x.idea === idea) as Member;
	const drawnFrom = new Map<string, CellSource>();
	const decodedByMember = new Map<string, Partial<Record<State, Rgba>>>();
	sheetTargets.forEach((target, k) => {
		const outcome = outcomes[k];
		if (outcome === undefined) return;
		const violet = known(s.ideas, target.idea, "idea").translucency === "violet";
		const cutCells = logCompileResult(
			next,
			round,
			outcome,
			precompiledSheets[k] !== undefined
				? precompiledSheets[k]
				: tryCompile(outcome, (png) => compileGrid(png, SHEET.cols, SHEET.rows, violet)),
		);
		const m = memberIn(target.idea);
		if (cutCells === null) {
			for (const st of STATE_ORDER) m.marks[st] = "failed";
			return;
		}
		m.sheet = outcome.sha;
		m.states = {};
		m.poses = {};
		m.marks = {};
		const fresh: Partial<Record<State, Rgba>> = {};
		STATE_ORDER.forEach((st, i) => {
			const cell = cutCells[i];
			if (cell === undefined) throw new Error(`sheet for ${target.idea} cut into ${cutCells.length} cells`);
			const blob = blobOf(cell.img);
			m.marks[st] = cell.status;
			drawnFrom.set(markKey(m.idea, st), { image: outcome.sha as string, cell: cell.index });
			if (blob === null || cell.img === null) return;
			m.states[st] = blob;
			m.poses[st] = poseText(s, st);
			fresh[st] = cell.img;
		});
		decodedByMember.set(m.idea, fresh);
	});
	cells.forEach(({ member, state }, k) => {
		const outcome = outcomes[sheetJobs.length + k];
		if (outcome === undefined) return;
		const idea = known(s.ideas, member, "idea");
		const parsed = logCompileResult(
			next,
			round,
			outcome,
			precompiledCells[k] !== undefined
				? precompiledCells[k]
				: tryCompile(outcome, (png) => cutTargetCellPure(png, state, idea)),
		);
		const cell = parsed === null ? null : parsed.cut;
		if (parsed !== null) logStrayCells(next, round, outcome.sha, state, parsed.strays);
		const m = memberIn(member);
		const blob = cell === null ? null : blobOf(cell.img);
		m.marks[state] = cell === null ? "failed" : cell.status;
		if (cell !== null) drawnFrom.set(markKey(member, state), { image: outcome.sha as string, cell: cell.index });
		if (blob === null || cell === null || cell.img === null) return;
		m.states[state] = blob;
		m.poses[state] = poseText(s, state);
		const fresh = decodedByMember.get(member) ?? {};
		fresh[state] = cell.img;
		decodedByMember.set(member, fresh);
	});
	const left = remainingRequests(s.pending?.kind === "states" ? s.pending : null, plan, {
		sheets: sheetTargets.filter((_, k) => outcomes[k] !== undefined).map((m) => m.idea),
		cells: cells.filter((_, k) => outcomes[sheetJobs.length + k] !== undefined),
	});
	next.pending = left === null ? null : { kind: "states", ...left };
	if (stopped) return finish(next, round, startedAt, stopPage(stopped, credit), stopped, NO_SOURCES);
	const page = statesPage(next, s.page, decodedByMember);
	const sources = new Map<number, CellSource>();
	for (const c of page.cells) {
		const from = c.member === null || c.state === null ? undefined : drawnFrom.get(markKey(c.member, c.state));
		if (from !== undefined) sources.set(c.index, from);
	}
	return finish(next, round, startedAt, page, null, sources);
}

/** One six-state sheet per named member; only accepted members may be drawn. */
export async function runStateSheets(s: Session, members: string[], deps: Deps): Promise<RoundResult> {
	if (members.length === 0) throw new Error("runStateSheets: no members");
	return runStateRedraws(s, { sheets: members, cells: [] }, deps);
}

/** Redraws the given states, across members, from each member's accepted sheet, as one round. */
export async function runReplacements(s: Session, cells: StateCell[], deps: Deps): Promise<RoundResult> {
	if (cells.length === 0) throw new Error("runReplacements: no cells");
	return runStateRedraws(s, { sheets: [], cells }, deps);
}

/**
 * Many takes of one state: one request per take description, each sent with the member's sheet.
 * Each take is shown on the canvas it shares with the member's other five states (`beside`); the
 * member is unchanged until the owner chooses a take. A round that stops shows no takes,
 * so the whole request stays pending until a round shows them; it is refused while state redraws or
 * a different takes request are pending.
 */
export async function runTakes(
	s: Session,
	member: string,
	state: State,
	takes: string[],
	deps: Deps,
): Promise<RoundResult> {
	const m = withSheet(s, member);
	if (!STATE_ORDER.includes(state)) throw new Error(`unknown state ${state}`);
	if (takes.length < 2) throw new Error(`runTakes needs at least two take descriptions, got ${takes.length}`);
	distinct(takes, "take");
	const request: Pending = { kind: "takes", member, state, takes };
	const p = s.pending;
	if (p?.kind === "states") throw new Error("state redraws are pending; resume them with forge states first");
	if (p?.kind === "profiles") throw new Error("close-up redraws are pending; resume them with forge profiles first");
	const same =
		p !== null && p.member === member && p.state === state && p.takes.join("\u0000") === takes.join("\u0000");
	if (p !== null && !same) {
		throw new Error(`a takes request for ${p.member}:${p.state} is pending; resume it with forge takes`);
	}
	const { next, round, startedAt } = begin(s, "takes");
	const idea = known(s.ideas, m.idea, "idea");
	const style = known(s.styles, m.style, "style");
	const jobs: Job[] = takes.map((take, i) => ({
		prompt: replacementPrompt(idea, style, state, take),
		references: [m.sheet],
		layout: SHEET,
		cell: i + 1,
		ingredients: { idea: m.idea, style: m.style },
	}));
	const precompiled: (CompileResult<TargetCut> | null | undefined)[] = [];
	const { outcomes, stopped, credit } = await draw(next, round, jobs, deps, (i, outcome) => {
		precompiled[i] = tryCompile(outcome, (png) => cutTargetCellPure(png, state, idea));
	});
	next.pending = stopped ? request : null;
	if (stopped) return finish(next, round, startedAt, stopPage(stopped, credit), stopped, NO_SOURCES);
	const others = decodedStates(m, state);
	const sources = new Map<number, CellSource>();
	const page: Page = {
		id: pageId(),
		kind: "takes",
		cells: takes.map((take, i): PageCell => {
			const outcome = outcomes[i] ?? failed;
			const parsed = logCompileResult(
				next,
				round,
				outcome,
				precompiled[i] !== undefined
					? precompiled[i]
					: tryCompile(outcome, (png) => cutTargetCellPure(png, state, idea)),
			);
			const cell = parsed === null ? null : parsed.cut;
			if (parsed !== null) logStrayCells(next, round, outcome.sha, state, parsed.strays);
			if (cell !== null) sources.set(i + 1, { image: outcome.sha as string, cell: cell.index });
			const base = { index: i + 1, idea: m.idea, style: m.style, member, state, take, companion: null };
			if (cell === null || cell.img === null) {
				return { ...base, blob: null, cut: null, beside: null, status: cell === null ? "failed" : cell.status };
			}
			const placed = placeStates({ ...others, [state]: cell.img }, ANCHOR);
			const beside: Partial<Record<State, string>> = {};
			for (const st of STATE_ORDER) {
				const png = placed[st];
				if (st !== state && png !== undefined) beside[st] = putBlob(png);
			}
			return {
				...base,
				blob: putBlob(placed[state] as Uint8Array),
				cut: blobOf(cell.img),
				beside,
				status: cell.status,
			};
		}),
	};
	return finish(next, round, startedAt, page, null, sources);
}
