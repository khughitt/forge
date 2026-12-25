// Profile rounds: a member's six close-up profile pictures, drawn as one board from a reference
// sheet composed of its accepted full figures, or one close-up at a time. Every call goes through
// draw(), so the session's limit, receipts and credit stops hold as they do for states.
import { placeProfile, placeStates } from "../image/canvas";
import { compileGrid } from "../image/compile";
import type { Cell } from "../image/cut";
import { type Rgba, decodePng, encodePng } from "../image/png";
import { composeSheet } from "../image/sheet";
import { profileCellPrompt, profileSheetPrompt } from "../prompt/compose";
import { acceptedMember, faceDefault, profileMark } from "../session/cast";
import type { CellSource, CreditShort, Member, Page, PageCell, Pending, Session } from "../session/model";
import { SHEET, STATE_ORDER, type State } from "../state";
import { getBlob, putBlob } from "../store/cas";
import {
	type CompileResult,
	type Deps,
	type Job,
	NO_SOURCES,
	type RoundResult,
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
	reusedPlacedBlobs,
	stopPage,
	tryCompile,
} from "./draw";
import { type StateCell, remainingRequests } from "./pending";

// boards: members whose whole board is drawn; cells: single close-ups. A member is in one or the other.
export type ProfilePlan = { boards: string[]; cells: StateCell[] };

function decoded(
	pictures: Partial<Record<State, string>>,
	except: State | null = null,
	preDecoded?: Partial<Record<State, Rgba>>,
): Partial<Record<State, Rgba>> {
	const out: Partial<Record<State, Rgba>> = {};
	for (const st of STATE_ORDER) {
		const blob = pictures[st];
		if (blob !== undefined && st !== except) out[st] = preDecoded?.[st] ?? decodePng(getBlob(blob));
	}
	return out;
}

const sheetOf = (pictures: Partial<Record<State, string>>): string =>
	putBlob(encodePng(composeSheet(decoded(pictures))));

// The reference every profile call sends first: the member's accepted state pictures as they stand
// now, composed into one sheet. Member.sheet is not used: it can predate a replaced state.
export function fullReference(m: Member): string {
	return sheetOf(m.states);
}

// The close-ups a member holds that can show a redraw what the others look like: not an empty or
// failed one. Null when it holds none.
export function closeupReference(m: Member): string | null {
	const usable: Partial<Record<State, string>> = {};
	for (const st of STATE_ORDER) {
		const mark = m.profile.marks[st];
		const blob = m.profile.states[st];
		if (blob !== undefined && mark !== "empty" && mark !== "failed") usable[st] = blob;
	}
	return Object.keys(usable).length === 0 ? null : sheetOf(usable);
}

// Validates a profile plan without composing or encoding any reference sheets.
function validateProfilePlan(s: Session, plan: ProfilePlan): void {
	distinct(plan.boards, "member");
	distinct(
		plan.cells.map((c) => markKey(c.member, c.state)),
		"cell",
	);
	const checkMember = (m: Member) => {
		known(s.ideas, m.idea, "idea");
		known(s.styles, m.style, "style");
		if (!STATE_ORDER.some((st) => m.states[st] !== undefined)) {
			throw new Error(`${m.idea} has no state pictures to compose`);
		}
	};
	for (const id of plan.boards) checkMember(acceptedMember(s, id));
	for (const { member, state } of plan.cells) {
		if (!STATE_ORDER.includes(state)) throw new Error(`unknown state ${state}`);
		if (plan.boards.includes(member)) throw new Error(`${member} is both reboarded and redrawn`);
		checkMember(acceptedMember(s, member));
	}
}

// The jobs a plan sends: its boards in order, then its single close-ups. Reference sheets are
// composed at most once per member even when several cells of that member are redrawn together.
export function profileJobs(s: Session, plan: ProfilePlan): Job[] {
	validateProfilePlan(s, plan);
	const text = (m: Member) => ({
		idea: known(s.ideas, m.idea, "idea"),
		style: known(s.styles, m.style, "style"),
	});
	const fullCache = new Map<string, string>();
	const closeupCache = new Map<string, string | null>();
	const fullRef = (m: Member): string => {
		let ref = fullCache.get(m.idea);
		if (ref === undefined) {
			ref = fullReference(m);
			fullCache.set(m.idea, ref);
		}
		return ref;
	};
	const closeupRef = (m: Member): string | null => {
		if (!closeupCache.has(m.idea)) closeupCache.set(m.idea, closeupReference(m));
		return closeupCache.get(m.idea) ?? null;
	};
	const boards = plan.boards.map((id): Job => {
		const m = acceptedMember(s, id);
		const { idea, style } = text(m);
		return {
			prompt: profileSheetPrompt(idea, style, s.specialization, faceDefault(s)),
			references: [fullRef(m)],
			layout: SHEET,
			cell: null,
			ingredients: { idea: m.idea, style: m.style },
		};
	});
	const cells = plan.cells.map(({ member, state }): Job => {
		const m = acceptedMember(s, member);
		const { idea, style } = text(m);
		const closeups = closeupRef(m);
		return {
			prompt: profileCellPrompt(idea, style, state, null, s.specialization, faceDefault(s)),
			references: closeups === null ? [fullRef(m)] : [fullRef(m), closeups],
			layout: SHEET,
			cell: STATE_ORDER.indexOf(state) + 1,
			ingredients: { idea: m.idea, style: m.style },
		};
	});
	return [...boards, ...cells];
}

/**
 * Draws a plan and stores what came back in `next`. A board that returned replaces its member's six
 * close-ups (one that cannot be cut marks all six failed); a single close-up that returned replaces
 * only its own state. A job never sent, or refused for credit, leaves its member as it was and is
 * kept in `next.pending` with any profile requests pending before. sources is keyed by markKey.
 */
export async function drawProfiles(
	next: Session,
	round: number,
	plan: ProfilePlan,
	deps: Deps,
	decodedByMember?: Map<string, Partial<Record<State, Rgba>>>,
): Promise<{ stopped: Stopped; credit: CreditShort | null; sent: ProfilePlan; sources: Map<string, CellSource> }> {
	if (plan.boards.length === 0 && plan.cells.length === 0) throw new Error("drawProfiles: nothing to draw");
	const prior = next.pending;
	if (prior !== null && prior.kind !== "profiles") {
		throw new Error(`a ${prior.kind} request is pending; resume it before drawing close-ups`);
	}
	const jobs = profileJobs(next, plan);
	const precompiledBoards: (CompileResult<Cell[]> | null | undefined)[] = [];
	const precompiledCells: (CompileResult<TargetCut> | null | undefined)[] = [];
	const { outcomes, stopped, credit } = await draw(next, round, jobs, deps, (idx, outcome) => {
		if (idx < plan.boards.length) {
			const id = plan.boards[idx] as string;
			const violet = known(next.ideas, id, "idea").translucency === "violet";
			precompiledBoards[idx] = tryCompile(outcome, (png) => compileGrid(png, SHEET.cols, SHEET.rows, violet));
		} else {
			const { member, state } = plan.cells[idx - plan.boards.length] as StateCell;
			const idea = known(next.ideas, member, "idea");
			precompiledCells[idx - plan.boards.length] = tryCompile(outcome, (png) => cutTargetCellPure(png, state, idea));
		}
	});
	const memberIn = (idea: string): Member => next.members.find((m) => m.idea === idea) as Member;
	const sent: ProfilePlan = { boards: [], cells: [] };
	const sources = new Map<string, CellSource>();
	plan.boards.forEach((id, k) => {
		const outcome = outcomes[k];
		if (outcome === undefined) return;
		sent.boards.push(id);
		const m = memberIn(id);
		const violet = known(next.ideas, m.idea, "idea").translucency === "violet";
		const cells = logCompileResult(
			next,
			round,
			outcome,
			precompiledBoards[k] !== undefined
				? precompiledBoards[k]
				: tryCompile(outcome, (png) => compileGrid(png, SHEET.cols, SHEET.rows, violet)),
		);
		if (cells === null) {
			for (const st of STATE_ORDER) m.profile.marks[st] = "failed";
			return;
		}
		m.profile = { states: {}, marks: {} };
		const fresh: Partial<Record<State, Rgba>> = {};
		STATE_ORDER.forEach((st, i) => {
			const cell = cells[i];
			if (cell === undefined) throw new Error(`board for ${id} cut into ${cells.length} cells`);
			m.profile.marks[st] = cell.status;
			sources.set(markKey(id, st), { image: outcome.sha as string, cell: cell.index });
			const blob = blobOf(cell.img);
			if (blob !== null && cell.img !== null) {
				m.profile.states[st] = blob;
				fresh[st] = cell.img;
			}
		});
		decodedByMember?.set(id, fresh);
	});
	plan.cells.forEach(({ member, state }, k) => {
		const outcome = outcomes[plan.boards.length + k];
		if (outcome === undefined) return;
		sent.cells.push({ member, state });
		const m = memberIn(member);
		const idea = known(next.ideas, m.idea, "idea");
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
		m.profile.marks[state] = cell === null ? "failed" : cell.status;
		if (cell === null) return;
		sources.set(markKey(member, state), { image: outcome.sha as string, cell: cell.index });
		const blob = blobOf(cell.img);
		if (blob !== null && cell.img !== null) {
			m.profile.states[state] = blob;
			if (decodedByMember !== undefined) {
				const fresh = decodedByMember.get(member) ?? {};
				fresh[state] = cell.img;
				decodedByMember.set(member, fresh);
			}
		}
	});
	const left = remainingRequests(
		prior === null ? null : { sheets: prior.boards, cells: prior.cells },
		{ sheets: plan.boards, cells: plan.cells },
		{ sheets: sent.boards, cells: sent.cells },
	);
	next.pending = left === null ? null : { kind: "profiles", boards: left.sheets, cells: left.cells };
	return { stopped, credit, sent, sources };
}

/** What a plan would send, as plain data: no provider call and no session change. */
export function profilePrompts(
	s: Session,
	plan: ProfilePlan,
): { member: string; state: State | null; prompt: string; references: number }[] {
	const targets = [
		...plan.boards.map((member) => ({ member, state: null as State | null })),
		...plan.cells.map(({ member, state }) => ({ member, state: state as State | null })),
	];
	return profileJobs(s, plan).map((job, i) => {
		const target = targets[i];
		if (target === undefined) throw new Error("profilePrompts: a job without its target");
		return { ...target, prompt: job.prompt, references: job.references.length };
	});
}

// Every accepted member's six close-ups on its square canvas, in state order, each with the mark
// its member holds (failed or empty shows no image) and the full-figure state as its companion.
// Reuses placed blobs from the previous page when the member's cut SHAs are unchanged.
function profilesPage(
	s: Session,
	prevPage: Page | null = null,
	decodedProfiles?: Map<string, Partial<Record<State, Rgba>>>,
): Page {
	const cells: PageCell[] = [];
	for (const m of s.members.filter((x) => x.accepted)) {
		const reusedCloseups = reusedPlacedBlobs(prevPage, "profiles", m.idea, m.profile.states);
		const closeups =
			reusedCloseups === null ? placeProfile(decoded(m.profile.states, null, decodedProfiles?.get(m.idea))) : null;
		const reusedFull = reusedPlacedBlobs(prevPage, "states", m.idea, m.states);
		const full = reusedFull === null ? placeStates(decoded(m.states), "floor") : null;
		for (const st of STATE_ORDER) {
			const mark = profileMark(m, st);
			const status = mark === "kept" ? "ok" : mark;
			const blob =
				status === "failed" || status === "empty"
					? null
					: reusedCloseups !== null
						? (reusedCloseups[st] ?? null)
						: closeups?.[st] === undefined
							? null
							: putBlob(closeups[st] as Uint8Array);
			const companion =
				reusedFull !== null
					? (reusedFull[st] ?? null)
					: full?.[st] === undefined
						? null
						: putBlob(full[st] as Uint8Array);
			cells.push({
				index: cells.length + 1,
				idea: m.idea,
				style: m.style,
				member: m.idea,
				state: st,
				blob,
				cut: m.profile.states[st] ?? null,
				beside: null,
				companion,
				status,
				take: null,
			});
		}
	}
	return { id: pageId(), kind: "profiles", cells };
}

/**
 * The profiles page again, from what the members hold, with no provider call: after a chosen take,
 * after a limit renewal with nothing pending, or for a session whose close-ups are all drawn.
 */
export function showProfilesPage(s: Session): RoundResult {
	if (!s.members.some((m) => m.accepted)) throw new Error("showProfilesPage: no accepted members");
	const { next, round, startedAt } = begin(s, "profiles");
	return finish(next, round, startedAt, profilesPage(next, s.page), null, NO_SOURCES);
}

/**
 * One profile round: boards and single close-ups drawn together and shown on one profiles page. A
 * round that stops shows the limit or credit page; what it did not send stays pending. It is
 * refused while a takes request for a close-up is pending.
 */
export async function runProfileRound(s: Session, plan: ProfilePlan, deps: Deps): Promise<RoundResult> {
	if (plan.boards.length === 0 && plan.cells.length === 0) throw new Error("runProfileRound: nothing to draw");
	if (s.pending?.kind === "profile-takes") {
		throw new Error(
			`a takes request for ${s.pending.member}:${s.pending.state} is pending; resume it with forge profile-takes`,
		);
	}
	// Checked before the round begins (without composing PNGs), so a bad plan leaves no round behind.
	validateProfilePlan(s, plan);
	const { next, round, startedAt } = begin(s, "profiles");
	const decodedByMember = new Map<string, Partial<Record<State, Rgba>>>();
	const { stopped, credit, sources: drawnFrom } = await drawProfiles(next, round, plan, deps, decodedByMember);
	if (stopped) return finish(next, round, startedAt, stopPage(stopped, credit), stopped, NO_SOURCES);
	const page = profilesPage(next, s.page, decodedByMember);
	const sources = new Map<number, CellSource>();
	for (const c of page.cells) {
		const from = c.member === null || c.state === null ? undefined : drawnFrom.get(markKey(c.member, c.state));
		if (from !== undefined) sources.set(c.index, from);
	}
	return finish(next, round, startedAt, page, null, sources);
}

/**
 * Many takes of one close-up: one request per take description, each sent with the member's
 * full-figure reference and its close-ups so far. Each take is shown on the square canvas it
 * shares with the member's other five close-ups (`beside`); the member is unchanged until the
 * owner chooses a take. A round that stops shows no takes, so the whole request stays pending and
 * is drawn again on resume; it is refused while close-up redraws or another request are pending.
 */
export async function runProfileTakes(
	s: Session,
	member: string,
	state: State,
	takes: string[],
	deps: Deps,
): Promise<RoundResult> {
	const m = acceptedMember(s, member);
	if (!STATE_ORDER.includes(state)) throw new Error(`unknown state ${state}`);
	if (takes.length < 2) throw new Error(`runProfileTakes needs at least two take descriptions, got ${takes.length}`);
	distinct(takes, "take");
	const request: Pending = { kind: "profile-takes", member, state, takes };
	const p = s.pending;
	if (p?.kind === "profiles") throw new Error("close-up redraws are pending; resume them with forge profiles first");
	if (p !== null && p.kind !== "profile-takes") {
		throw new Error(`a ${p.kind} request is pending; resume it before asking for takes of a close-up`);
	}
	const same =
		p !== null && p.member === member && p.state === state && p.takes.join("\u0000") === takes.join("\u0000");
	if (p !== null && !same) {
		throw new Error(`a takes request for ${p.member}:${p.state} is pending; resume it with forge profile-takes`);
	}
	const idea = known(s.ideas, m.idea, "idea");
	const style = known(s.styles, m.style, "style");
	const closeups = closeupReference(m);
	const references = closeups === null ? [fullReference(m)] : [fullReference(m), closeups];
	const { next, round, startedAt } = begin(s, "profile-takes");
	const jobs: Job[] = takes.map((take, i) => ({
		prompt: profileCellPrompt(idea, style, state, take, s.specialization, faceDefault(s)),
		references,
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
	const others = decoded(m.profile.states, state);
	const sources = new Map<number, CellSource>();
	const page: Page = {
		id: pageId(),
		kind: "profile-takes",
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
			const placed = placeProfile({ ...others, [state]: cell.img });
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
