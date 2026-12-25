// Commands for drawing full-figure states and takes.
import { runStateRedraws, runStateSheets, runTakes, showStatesPage } from "../round/run";
import { stageOf } from "../session/cast";
import type { Session } from "../session/model";
import { STATE_ORDER, type State } from "../state";
import { type Command, UsageError, parse, required, str } from "./command";
import { deps, finishRound, withDrawingLock } from "./drawing";
import { readJson, stateCell } from "./inputs";
import { answered, load, notDone } from "./session";

export const statesCommand: Command = {
	usage: "forge states <id> [--member <idea> | --cells <member:state,...>]",
	// With no flags: the pending states requests and every accepted member's missing
	// sheet, as one round; with none of either, the states page again with no provider call.
	run: async (args) => {
		const { values, id } = parse(args, { member: { type: "string" }, cells: { type: "string" } });
		const member = str(values, "member");
		const cellsArg = str(values, "cells");
		if (cellsArg !== undefined && member !== undefined) throw new UsageError("pass --member or --cells, not both");
		const cells = cellsArg === undefined ? [] : cellsArg.split(",").map(stateCell);
		return withDrawingLock(id, async () => {
			const s = load(id);
			notDone(s);
			answered(s);
			if (s.pending?.kind === "takes") throw new Error(`a takes request is pending: run forge takes ${id}`);
			const stage = stageOf(s);
			if (stage !== "states") throw new Error(`states needs an accepted cast; the session is in its ${stage} stage`);
			const accepted = (idea: string) => {
				const m = s.members.find((x) => x.idea === idea);
				if (m === undefined || !m.accepted) throw new Error(`${idea} is not an accepted member`);
				return m;
			};
			// --member: that member's whole sheet again (a null sheet, or a redo).
			if (member !== undefined) {
				accepted(member);
				return finishRound(await runStateSheets(s, [member], deps(id)));
			}
			// Every requested cell, across members, in one round and one page. A member with
			// no sheet has nothing to send as references, so its sheet is drawn instead; so is a
			// member whose whole sheet a stopped round left pending, which settles that request.
			if (cells.length > 0) {
				const resheets = s.pending?.kind === "states" ? s.pending.sheets : [];
				const sheets = [...new Set(cells.map((c) => c.member))].filter(
					(idea) => accepted(idea).sheet === null || resheets.includes(idea),
				);
				const replace = cells.filter((c) => !sheets.includes(c.member));
				return finishRound(await runStateRedraws(s, { sheets, cells: replace }, deps(id)));
			}
			const unsheeted = s.members.filter((m) => m.accepted && m.sheet === null).map((m) => m.idea);
			const pending = s.pending?.kind === "states" ? s.pending : { sheets: [], cells: [] };
			const sheets = [...new Set([...pending.sheets, ...unsheeted])];
			const replace = pending.cells.filter((c) => !sheets.includes(c.member));
			if (sheets.length > 0 || replace.length > 0) {
				return finishRound(await runStateRedraws(s, { sheets, cells: replace }, deps(id)));
			}
			return finishRound(showStatesPage(s));
		});
	},
};

export const takesCommand: Command = {
	usage: "forge takes <id> [--member <idea> --state <state> --file <takes.json>]",
	// With no flags: the pending takes request, which a stopped takes round left.
	run: async (args) => {
		const { values, id } = parse(args, {
			member: { type: "string" },
			state: { type: "string" },
			file: { type: "string" },
		});
		const resume = values.member === undefined && values.state === undefined && values.file === undefined;
		const request = (): { member: string; state: State; takes: string[] } => {
			const member = required(values, "member");
			const state = required(values, "state");
			if (!(STATE_ORDER as readonly string[]).includes(state)) throw new UsageError(`unknown state ${state}`);
			const path = required(values, "file");
			const takes = readJson(path);
			if (!Array.isArray(takes) || !takes.every((t) => typeof t === "string" && t.trim() !== "")) {
				throw new Error(`${path}: expected a JSON array of take descriptions`);
			}
			return { member, state: state as State, takes: takes as string[] };
		};
		const asked = resume ? null : request();
		return withDrawingLock(id, async () => {
			const d = deps(id);
			const s = load(id);
			notDone(s);
			answered(s);
			const stage = stageOf(s);
			if (stage !== "states") throw new Error(`takes needs the states stage; the session is in its ${stage} stage`);
			if (asked === null && s.pending?.kind !== "takes") {
				throw new UsageError("no takes request is pending: pass --member, --state and --file");
			}
			const { member, state, takes } = asked ?? (s.pending as Extract<Session["pending"], { kind: "takes" }>);
			return finishRound(await runTakes(s, member, state, takes, d));
		});
	},
};
