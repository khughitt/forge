// File and state selections supplied to Forge commands.
import { readFileSync } from "node:fs";
import type { Idea, Style } from "../prompt/compose";
import type { StateCell } from "../round/pending";
import { STATE_ORDER, type State } from "../state";
import { UsageError } from "./command";

export function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch (e) {
		throw new Error(`${path}: ${(e as Error).message}`);
	}
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function textItem(v: unknown, what: string): { id: string; text: string } {
	if (!isObject(v) || typeof v.id !== "string" || v.id === "" || typeof v.text !== "string" || v.text === "") {
		throw new Error(`${what} must be { id, text } with non-empty strings`);
	}
	return { id: v.id, text: v.text };
}

// An idea id becomes a member id, which --members and --cells split on "," and ":".
function ideaItem(v: unknown, what: string): Idea {
	const item = textItem(v, what);
	if (/[,:]/.test(item.id)) throw new Error(`${what}.id ${JSON.stringify(item.id)} must not contain "," or ":"`);
	if (!isObject(v) || v.translucency === undefined) return item;
	if (v.translucency !== "violet") throw new Error(`${what}.translucency must be "violet" when set`);
	return { ...item, translucency: v.translucency };
}

export function textItems(path: string, what: "idea" | "style"): Idea[] {
	const v = readJson(path);
	if (!Array.isArray(v)) throw new Error(`${path}: expected a JSON array of ${what}s`);
	const parseItem = what === "idea" ? ideaItem : textItem;
	return v.map((x, i) => parseItem(x, `${path}[${i}]`));
}

// cast --replace: the member each new character takes the place of.
export function replacementItems(path: string): { member: string; idea: Idea }[] {
	const v = readJson(path);
	if (!Array.isArray(v) || v.length === 0) {
		throw new Error(`${path}: expected a non-empty JSON array of { member, id, text }`);
	}
	return v.map((x, i) => {
		if (!isObject(x) || typeof x.member !== "string" || x.member === "") {
			throw new Error(`${path}[${i}] must be { member, id, text } with non-empty strings`);
		}
		return { member: x.member, idea: ideaItem(x, `${path}[${i}]`) };
	});
}

export function gridCells(path: string): { idea: Idea; style: Style }[] {
	const v = readJson(path);
	if (!Array.isArray(v) || v.length === 0)
		throw new Error(`${path}: expected a non-empty JSON array of { idea, style }`);
	return v.map((x, i) => {
		if (!isObject(x)) throw new Error(`${path}[${i}] must be { idea, style }`);
		return { idea: ideaItem(x.idea, `${path}[${i}].idea`), style: textItem(x.style, `${path}[${i}].style`) };
	});
}

export function stateArg(arg: string, flag: string): State {
	if (!(STATE_ORDER as readonly string[]).includes(arg)) {
		throw new UsageError(`--${flag} takes one of ${STATE_ORDER.join(", ")}; got ${JSON.stringify(arg)}`);
	}
	return arg as State;
}

// "<member>:<state>"; the state follows the last colon, so a member id may hold one.
export function stateCell(arg: string): StateCell {
	const at = arg.lastIndexOf(":");
	const member = arg.slice(0, at);
	const state = arg.slice(at + 1);
	if (at < 1 || !(STATE_ORDER as readonly string[]).includes(state)) {
		throw new UsageError(`--cells takes <member>:<state> pairs; got ${JSON.stringify(arg)}`);
	}
	return { member, state: state as State };
}
