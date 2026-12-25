import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../paths";
import type { Idea, Style } from "../prompt/compose";
import type { State } from "../state";
import { writeAtomic, writeExclusive } from "../store/atomic";
import { isRecord } from "../store/jsonl";

export type Pick = { round: number; cell: number; idea: string; style: string; at: string };

// sheet: blob sha of the member's last drawn six-state sheet as the provider returned it, sent as
// the reference images for replacements and takes; null until a sheet has been drawn.
// states: state -> blob sha of the pre-canvas cut cell (pages and pack place it at show time).
// poses: state -> the text that state was drawn from, for the pack's poses.
// marks: state -> how its last drawing cut, "kept" once the owner kept an ambiguous or stray
// one as one; pages and acceptance checks read it here, never from an earlier page. "stray": a
// replacement or take drew something outside its state's cell, so part of the drawing may be lost.
// castDrawings: style id -> the member's cast-page drawing in that style and how it cut:
// "kept" once the owner kept an ambiguous one as one. Failed and empty cells are not held.
export type StateMark = "ok" | "empty" | "ambiguous" | "stray" | "failed" | "kept";
export type CastDrawing = { blob: string; status: "ok" | "ambiguous" | "kept" };
// One form of a member's art: state -> blob sha of the pre-canvas cut picture, and how each cut.
export type FormArt = { states: Partial<Record<State, string>>; marks: Partial<Record<State, StateMark>> };
// profile: the member's close-up profile pictures, one per state; empty until a board is drawn.
export type Member = {
	idea: string;
	style: string;
	accepted: boolean;
	sheet: string | null;
	states: Partial<Record<State, string>>;
	poses: Partial<Record<State, string>>;
	marks: Partial<Record<State, StateMark>>;
	castDrawings: Record<string, CastDrawing>;
	profile: FormArt;
};

// done: the terminal page `forge pack` sets; it is never submitted.
export type PageKind =
	| "grid"
	| "cast"
	| "states"
	| "takes"
	| "profiles"
	| "profile-takes"
	| "limit"
	| "credit"
	| "done";

export type Next = "grid" | "cast" | "states" | "takes" | "profiles" | "profile-takes" | "pack" | "limit";

// index is the 1-based number the owner sees. blob is the image shown: the compiled cell on grid
// and cast pages, the state placed on the member's shared canvas on states and takes pages.
// cut: on states and takes pages, the pre-canvas cut blob (what Member.states holds); else null.
// beside: on a takes page, the member's other five states placed on this take's canvas; else null.
// On profiles and profile-takes pages the same fields hold close-ups: blob is the close-up on the
// member's square canvas, cut the pre-canvas close-up (what Member.profile.states holds), beside the
// other five close-ups. companion: on a profiles page, the member's full-figure state on its floor
// canvas, shown small beside the close-up; else null.
export type PageCell = {
	index: number;
	idea: string | null;
	style: string | null;
	member: string | null;
	state: State | null;
	blob: string | null;
	cut: string | null;
	beside: Partial<Record<State, string>> | null;
	companion: string | null;
	status: "ok" | "empty" | "ambiguous" | "stray" | "failed";
	take: string | null;
};

// What a credit page reports: the provider credit read when the round stopped, and what one call
// in flight reserves of it.
export type CreditShort = { availableUsd: number; reservationUsd: number };

// credit: present exactly on a credit page.
export type Page = { id: string; kind: PageKind; cells: PageCell[]; credit?: CreditShort };

// The provider image a page cell was cut from in the round that drew the page, and the cell's
// 0-based reading-order position in that image (Cell.index). null when nothing was drawn for the
// cell in that round (a failed call, a reused cast drawing, a state shown as the member holds it):
// a reused drawing's source is on the page file of the round that drew it.
export type CellSource = { image: string; cell: number };

// sessions/<id>/pages/<pageId>.json: every round's page as the owner saw it, kept after s.page
// moves on, so each round's cells and picks can be replayed.
export type PageRecord = {
	id: string;
	kind: PageKind;
	round: number;
	startedAt: string;
	readyAt: string;
	cells: (PageCell & { source: CellSource | null })[];
};

export type Round = { n: number; pageId: string; startedAt: string; readyAt: string | null };

// The constraints held as text. The count is not one of them: `target` is the one value it has.
export const CONSTRAINT_KEYS = ["theme", "style", "facePolicy", "ideas"] as const;
export type ConstraintKey = (typeof CONSTRAINT_KEYS)[number];

// What a round stopped at the limit, ceiling or credit did not draw, kept until a round draws it.
// states: cells to replace and members whose whole sheet is to be drawn again; takes: the one takes
// request; profiles: single close-ups to redraw and members whose whole board is to be drawn;
// profile-takes: the one takes request for a close-up.
// The stage's own command with no flags resumes it.
export type Pending =
	| { kind: "states"; cells: { member: string; state: State }[]; sheets: string[] }
	| { kind: "takes"; member: string; state: State; takes: string[] }
	| { kind: "profiles"; cells: { member: string; state: State }[]; boards: string[] }
	| { kind: "profile-takes"; member: string; state: State; takes: string[] }
	| null;

// stopped: the owner has stopped picking; the session is past the grid rounds.
// alternativeStyle: the forgemaster's best alternative when it chose the style (no votes).
// outcomes: pageId -> the `next` its submission produced, so a repeat returns it again.
// packDir: where `forge pack` wrote the pack, shown on the done page; null until then.
// pending: the requests a stopped states or takes round left undrawn; null when none.
// styleEditedAt: how many picks had been made when the style constraint was last edited, while no
// character was accepted; absent when no such edit is waiting. Only later picks settle the style.
// statesAccepted: the owner accepted the states page (or the session was adopted from a pack whose
// states stand as they are); the session is in its profiles stage.
// adopted: set when the session was made from an existing pack by `forge adopt`.
export type Adopted = { pack: string; themeId: string; members: string[] };
export type Session = {
	id: string;
	idea: string;
	createdAt: string;
	limitUsd: number | null;
	constraints: Record<ConstraintKey, string>;
	ideas: Record<string, Idea>;
	styles: Record<string, Style>;
	specialization: string | null;
	target: number;
	picks: Pick[];
	removed: string[];
	vetoed: string[];
	workingStyle: string | null;
	alternativeStyle: string | null;
	styleEditedAt?: number;
	stopped: boolean;
	members: Member[];
	page: Page | null;
	rounds: Round[];
	applied: string[];
	outcomes: Record<string, Next>;
	packDir: string | null;
	pending: Pending;
	statesAccepted: boolean;
	adopted: Adopted | null;
};

const DEFAULT_TARGET = 6;

export function newSession(idea: string): Session {
	return {
		id: crypto.randomUUID().slice(0, 8),
		idea,
		createdAt: new Date().toISOString(),
		limitUsd: null,
		constraints: { theme: "", style: "", facePolicy: "", ideas: "" },
		ideas: {},
		styles: {},
		specialization: null,
		target: DEFAULT_TARGET,
		picks: [],
		removed: [],
		vetoed: [],
		workingStyle: null,
		alternativeStyle: null,
		stopped: false,
		members: [],
		page: null,
		rounds: [],
		applied: [],
		outcomes: {},
		packDir: null,
		pending: null,
		statesAccepted: false,
		adopted: null,
	};
}

export function sessionDir(id: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`invalid session id: ${JSON.stringify(id)}`);
	return join(dataDir(), "sessions", id);
}

export function pageFile(sessionId: string, pageId: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(pageId)) throw new Error(`invalid page id: ${JSON.stringify(pageId)}`);
	return join(sessionDir(sessionId), "pages", `${pageId}.json`);
}

// A session file written before close-up profiles has no statesAccepted, adopted or member
// profile. It is completed here, once: the next save writes the fields. Its states count as
// accepted exactly when its current page is a states page whose recorded outcome is `pack`.
function withProfileFields(raw: Session): Session {
	if (typeof raw.statesAccepted === "boolean") return raw;
	const page = raw.page;
	return {
		...raw,
		statesAccepted: page !== null && page.kind === "states" && raw.outcomes[page.id] === "pack",
		adopted: null,
		members: raw.members.map((m) => ({ ...m, profile: m.profile ?? { states: {}, marks: {} } })),
	};
}

const sessionFile = (id: string): string => join(sessionDir(id), "session.json");

// What each top-level field must hold. statesAccepted and adopted are absent from files written
// before close-up profiles; withProfileFields completes them, so they are checked after it.
const SESSION_FIELDS: Record<keyof Session, (v: unknown) => boolean> = {
	styleEditedAt: (v) => v === undefined || typeof v === "number",
	id: (v) => typeof v === "string",
	idea: (v) => typeof v === "string",
	createdAt: (v) => typeof v === "string",
	limitUsd: (v) => v === null || typeof v === "number",
	constraints: isRecord,
	ideas: isRecord,
	styles: isRecord,
	specialization: (v) => v === null || typeof v === "string",
	target: (v) => typeof v === "number",
	picks: Array.isArray,
	removed: Array.isArray,
	vetoed: Array.isArray,
	workingStyle: (v) => v === null || typeof v === "string",
	alternativeStyle: (v) => v === null || typeof v === "string",
	stopped: (v) => typeof v === "boolean",
	members: Array.isArray,
	page: (v) => v === null || isRecord(v),
	rounds: Array.isArray,
	applied: Array.isArray,
	outcomes: isRecord,
	packDir: (v) => v === null || typeof v === "string",
	pending: (v) => v === null || isRecord(v),
	statesAccepted: (v) => typeof v === "boolean",
	adopted: (v) => v === null || isRecord(v),
};

export function loadSession(id: string): Session {
	const file = sessionFile(id);
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (e) {
		if (e instanceof SyntaxError) throw new Error(`${file}: not valid JSON (${e.message})`);
		throw e;
	}
	if (!isRecord(raw)) throw new Error(`${file}: expected a JSON object`);
	// withProfileFields reads outcomes and members, so they are checked before it runs.
	for (const key of ["outcomes", "members", "page"] as const) {
		if (!SESSION_FIELDS[key](raw[key])) throw new Error(`${file}: field "${key}" is missing or has the wrong type`);
	}
	const session = withProfileFields(raw as unknown as Session);
	for (const [key, ok] of Object.entries(SESSION_FIELDS)) {
		if (!ok((session as unknown as Record<string, unknown>)[key])) {
			throw new Error(`${file}: field "${key}" is missing or has the wrong type`);
		}
	}
	return session;
}

const encode = (s: Session): Uint8Array => new TextEncoder().encode(`${JSON.stringify(s, null, 2)}\n`);

export function saveSession(s: Session): void {
	writeAtomic(sessionFile(s.id), encode(s));
}

// The first write of a new session: an id that is already taken fails instead of replacing it.
export function createSession(s: Session): void {
	if (!writeExclusive(sessionFile(s.id), encode(s))) {
		throw new Error(`session ${s.id} already exists at ${sessionFile(s.id)}; run the command again for a new id`);
	}
}

function register<T extends Idea>(kind: string, known: Record<string, T>, items: T[]): Record<string, T> {
	const out = { ...known };
	for (const item of items) {
		const prior = out[item.id];
		if (prior && prior.text !== item.text) {
			throw new Error(`${kind} ${item.id} is already registered with different text`);
		}
		if (prior && prior.translucency !== item.translucency) {
			throw new Error(`${kind} ${item.id} is already registered with different translucency`);
		}
		out[item.id] = { ...item };
	}
	return out;
}

export function registerIdeas(s: Session, ideas: Idea[]): Session {
	return { ...s, ideas: register("idea", s.ideas, ideas) };
}

export function registerStyles(s: Session, styles: Style[]): Session {
	return { ...s, styles: register("style", s.styles, styles) };
}

export function setSpecialization(s: Session, text: string | null): Session {
	return { ...s, specialization: text };
}
