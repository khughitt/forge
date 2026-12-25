// The shape check for a Submission arriving from the page or read back from disk. It checks types
// only; whether the submission makes sense for its page is applySubmission's call (`forge apply`).
import type { Submission } from "../session/cast";
import { CONSTRAINT_KEYS, type ConstraintKey } from "../session/model";
import { STATE_ORDER, type State } from "../state";

const KEYS: readonly (keyof Submission)[] = [
	"pageId",
	"picks",
	"confirmed",
	"vetoes",
	"removes",
	"reroll",
	"rerollCells",
	"takesFor",
	"chooseTake",
	"switchStyle",
	"stop",
	"count",
	"constraintEdits",
	"limitUsd",
	"reboard",
];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isIndex = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;
const isState = (v: unknown): v is State => typeof v === "string" && (STATE_ORDER as readonly string[]).includes(v);

function fail(what: string): never {
	throw new Error(`malformed submission: ${what}`);
}

function indices(v: unknown, field: string): number[] {
	if (!Array.isArray(v) || !v.every(isIndex)) fail(`${field} must be an array of cell numbers`);
	return v;
}

function strings(v: unknown, field: string): string[] {
	if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x !== "")) {
		fail(`${field} must be an array of ids`);
	}
	return v;
}

function bool(v: unknown, field: string): boolean {
	if (typeof v !== "boolean") fail(`${field} must be a boolean`);
	return v;
}

function cellRef(v: unknown, field: string): { member: string; state: State } {
	if (!isObject(v) || Object.keys(v).length !== 2 || typeof v.member !== "string" || v.member === "") {
		fail(`${field} must be { member, state }`);
	}
	if (!isState(v.state)) fail(`${field} has unknown state ${JSON.stringify(v.state)}`);
	return { member: v.member, state: v.state };
}

export function parseSubmission(body: unknown): Submission {
	if (!isObject(body)) fail("not an object");
	for (const k of Object.keys(body)) if (!(KEYS as string[]).includes(k)) fail(`unknown field ${k}`);
	// reboard arrived with the profiles page: a submission file written before it asks for none.
	for (const k of KEYS) if (!(k in body) && k !== "reboard") fail(`missing field ${k}`);
	const b = body as Record<keyof Submission, unknown>;
	if (typeof b.pageId !== "string" || b.pageId === "") fail("pageId must be a non-empty string");
	if (!Array.isArray(b.rerollCells)) fail("rerollCells must be an array");
	if (b.chooseTake !== null && !isIndex(b.chooseTake)) fail("chooseTake must be a cell number or null");
	if (b.count !== null && !isIndex(b.count)) fail("count must be a positive integer or null");
	if (b.limitUsd !== null && !(typeof b.limitUsd === "number" && Number.isFinite(b.limitUsd) && b.limitUsd > 0)) {
		fail("limitUsd must be a positive number or null");
	}
	if (!isObject(b.constraintEdits)) fail("constraintEdits must be an object");
	const edits: Partial<Record<ConstraintKey, string>> = {};
	for (const [k, v] of Object.entries(b.constraintEdits)) {
		if (!(CONSTRAINT_KEYS as readonly string[]).includes(k)) fail(`unknown constraint ${k}`);
		if (typeof v !== "string") fail(`constraint ${k} must be a string`);
		edits[k as ConstraintKey] = v;
	}
	return {
		pageId: b.pageId,
		picks: indices(b.picks, "picks"),
		confirmed: indices(b.confirmed, "confirmed"),
		vetoes: strings(b.vetoes, "vetoes"),
		removes: strings(b.removes, "removes"),
		reroll: bool(b.reroll, "reroll"),
		rerollCells: b.rerollCells.map((c, i) => cellRef(c, `rerollCells[${i}]`)),
		takesFor: b.takesFor === null ? null : cellRef(b.takesFor, "takesFor"),
		chooseTake: b.chooseTake,
		switchStyle: bool(b.switchStyle, "switchStyle"),
		stop: bool(b.stop, "stop"),
		count: b.count,
		constraintEdits: edits,
		limitUsd: b.limitUsd,
		reboard: b.reboard === undefined ? [] : strings(b.reboard, "reboard"),
	};
}
