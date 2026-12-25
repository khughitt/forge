// Commands for drawing close-up profiles and takes.
import { type ProfilePlan, profilePrompts, runProfileRound, runProfileTakes, showProfilesPage } from "../round/profile";
import type { Session } from "../session/model";
import type { State } from "../state";
import { type Command, UsageError, parse, required, str } from "./command";
import { deps, finishRound, withDrawingLock } from "./drawing";
import { readJson, stateArg, stateCell } from "./inputs";
import { answered, inProfilesStage, load, logPhaseOnce } from "./session";

function selectProfilePlan(s: Session, membersArg: string | undefined, cellsArg: string | undefined): ProfilePlan {
	const accepted = (idea: string) => {
		const m = s.members.find((x) => x.idea === idea);
		if (m === undefined || !m.accepted) throw new Error(`${idea} is not an accepted member`);
		return m;
	};
	const bare = (idea: string): boolean => Object.keys(accepted(idea).profile.states).length === 0;
	const pending: ProfilePlan = s.pending?.kind === "profiles" ? s.pending : { boards: [], cells: [] };
	if (membersArg !== undefined || cellsArg !== undefined) {
		const named = membersArg === undefined ? [] : membersArg.split(",");
		const cells = cellsArg === undefined ? [] : cellsArg.split(",").map(stateCell);
		for (const idea of named) accepted(idea);
		// A close-up asked of a member with none, or one whose board is still pending, is drawn as
		// that member's board: there is no set for a single close-up to match.
		const boards = [
			...new Set([...named, ...cells.map((c) => c.member).filter((m) => bare(m) || pending.boards.includes(m))]),
		];
		return { boards, cells: cells.filter((c) => !boards.includes(c.member)) };
	}
	// Never drawn: no close-up and no mark. A board that was sent and failed holds six failed
	// marks; it is not sent again here but shown on the page, whose submission reboards it.
	const undrawn = s.members
		.filter((m) => m.accepted && bare(m.idea) && Object.keys(m.profile.marks).length === 0)
		.map((m) => m.idea);
	const boards = [...new Set([...pending.boards, ...undrawn])];
	return { boards, cells: pending.cells.filter((c) => !boards.includes(c.member)) };
}

export const profilesCommand: Command = {
	usage: "forge profiles <id> [--members <idea,...>] [--cells <member:state,...>] [--print-prompts]",
	// Close-up profile pictures, after the states are accepted. With no flags: the pending profile
	// requests and a board for every accepted member that has never had one drawn, as one round; with
	// none of either, the profiles page again with no provider call. --members: those members'
	// whole boards (a first drawing, or again). --cells: single close-ups. --print-prompts prints
	// what the same selection would send, needs no key and changes nothing.
	run: async (args) => {
		const { values, id } = parse(args, {
			members: { type: "string" },
			cells: { type: "string" },
			"print-prompts": { type: "boolean" },
		});
		const membersArg = str(values, "members");
		const cellsArg = str(values, "cells");
		if (values["print-prompts"] === true) {
			const s = load(id);
			inProfilesStage(s, "profiles");
			const plan = selectProfilePlan(s, membersArg, cellsArg);
			const nothing = plan.boards.length === 0 && plan.cells.length === 0;
			return { prompts: nothing ? [] : profilePrompts(s, plan) };
		}
		return withDrawingLock(id, async () => {
			const s = load(id);
			inProfilesStage(s, "profiles");
			const plan = selectProfilePlan(s, membersArg, cellsArg);
			const nothing = plan.boards.length === 0 && plan.cells.length === 0;
			answered(s);
			if (s.pending?.kind === "profile-takes") {
				throw new Error(`a takes request is pending: run forge profile-takes ${id}`);
			}
			if (nothing) return finishRound(showProfilesPage(s));
			const d = deps(id);
			// An adopted session has no earlier round: its rounds phase starts here.
			logPhaseOnce(id, "rounds");
			return finishRound(await runProfileRound(s, plan, d));
		});
	},
};

export const profileTakesCommand: Command = {
	usage: "forge profile-takes <id> [--member <idea> --state <state> --file <takes.json>]",
	// With no flags: the pending takes request for a close-up, which a stopped round left.
	run: async (args) => {
		const { values, id } = parse(args, {
			member: { type: "string" },
			state: { type: "string" },
			file: { type: "string" },
		});
		const resume = values.member === undefined && values.state === undefined && values.file === undefined;
		const request = (): { member: string; state: State; takes: string[] } => {
			const member = required(values, "member");
			const state = stateArg(required(values, "state"), "state");
			const path = required(values, "file");
			const takes = readJson(path);
			if (!Array.isArray(takes) || !takes.every((t) => typeof t === "string" && t.trim() !== "")) {
				throw new Error(`${path}: expected a JSON array of take descriptions`);
			}
			return { member, state, takes: takes as string[] };
		};
		const asked = resume ? null : request();
		return withDrawingLock(id, async () => {
			const d = deps(id);
			const s = load(id);
			inProfilesStage(s, "profile-takes");
			answered(s);
			if (asked === null && s.pending?.kind !== "profile-takes") {
				throw new UsageError("no takes request is pending: pass --member, --state and --file");
			}
			const { member, state, takes } = asked ?? (s.pending as Extract<Session["pending"], { kind: "profile-takes" }>);
			return finishRound(await runProfileTakes(s, member, state, takes, d));
		});
	},
};
