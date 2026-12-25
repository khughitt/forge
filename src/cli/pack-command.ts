// Command for exporting or extending a theme pack.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { placeProfile, placeStates } from "../image/canvas";
import { type Rgba, decodePng } from "../image/png";
import { readPack } from "../pack/read";
import { type PackMember, writeAdoptedPack, writePack } from "../pack/write";
import { logEvent } from "../session/log";
import { type Session, saveSession } from "../session/model";
import { STATE_ORDER, type State } from "../state";
import { getBlob } from "../store/cas";
import { type Command, UsageError, parse, required, str } from "./command";
import { load, logPhaseOnce, notDone, now, withRoundLock } from "./session";

// A pack's height in the Claude Code status line, in terminal rows: the shipped cats theme's 4.
// familiar-theme's DEFAULT_ROWS (12) is only the parser's fallback for a theme that omits rows.
const PACK_ROWS = 4;

const slug = (text: string): string =>
	text
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");

export const packCommand: Command = {
	usage: "forge pack <id> --out <dir> [--label <text>] [--no-profiles]",
	// A session's own pack needs --label and, by default, accepted close-ups; --no-profiles packs
	// without them, on the owner's word. An adopted session writes its source pack again with the
	// adopted members' close-ups added, under the source's own id and label.
	run: async (args) => {
		const { values, id } = parse(args, {
			out: { type: "string" },
			label: { type: "string" },
			"no-profiles": { type: "boolean" },
		});
		const dir = resolve(required(values, "out"));
		const label = str(values, "label");
		const noProfiles = values["no-profiles"] === true;
		return withRoundLock(id, "a drawing round is running: wait for it to finish before writing the pack", async () => {
			const s = load(id);
			notDone(s);
			if (s.adopted !== null && (label !== undefined || noProfiles)) {
				throw new UsageError("an adopted session packs its source pack: it takes no --label and no --no-profiles");
			}
			if (s.adopted === null && (label === undefined || label === "")) throw new UsageError("--label is required");
			const themeId = s.adopted !== null ? s.adopted.themeId : slug(label as string);
			if (themeId === "") throw new UsageError(`--label ${JSON.stringify(label)} has no letters or digits for an id`);
			// A request a stopped round left undrawn is drawn before anything is packed.
			if (s.pending !== null) {
				throw new Error(
					`a ${s.pending.kind} request from a stopped round is still pending: run forge ${s.pending.kind} ${id} to resume it`,
				);
			}
			if (!s.statesAccepted) {
				throw new Error("the states are not accepted yet: pack follows an applied states page that accepts them");
			}
			const closeupsAccepted = s.page !== null && s.page.kind === "profiles" && s.outcomes[s.page.id] === "pack";
			if (!noProfiles && !closeupsAccepted) {
				throw new Error(
					s.adopted !== null
						? `the close-ups are not accepted yet: run forge profiles ${id}`
						: `the close-ups are not accepted yet: run forge profiles ${id}, or pack with --no-profiles on the owner's word`,
				);
			}
			// The member's six close-ups on their one square canvas, as the pack holds them.
			const profileOf = (m: Session["members"][number]): Record<State, Uint8Array> => {
				const cuts: Partial<Record<State, Rgba>> = {};
				for (const st of STATE_ORDER) {
					const sha = m.profile.states[st];
					if (sha === undefined) throw new Error(`member ${m.idea} has no ${st} close-up`);
					cuts[st] = decodePng(getBlob(sha));
				}
				return placeProfile(cuts) as Record<State, Uint8Array>;
			};
			if (s.adopted !== null && !existsSync(s.adopted.pack)) {
				throw new Error(`the source pack ${s.adopted.pack} is missing`);
			}
			logPhaseOnce(id, "pack");
			let members: string[];
			if (s.adopted !== null) {
				const source = await readPack(s.adopted.pack);
				const profiles = Object.fromEntries(s.members.map((m) => [m.idea, profileOf(m)]));
				await writeAdoptedPack(dir, source, profiles);
				members = s.members.map((m) => m.idea);
			} else {
				const ids = new Set<string>();
				const built = s.members.map((m, i) => {
					const memberId = slug(m.idea);
					if (memberId === "" || ids.has(memberId)) throw new Error(`member ${m.idea} has no distinct pack id`);
					ids.add(memberId);
					const text = s.ideas[m.idea]?.text;
					if (text === undefined) throw new Error(`member ${m.idea} has no registered idea`);
					const cuts: Partial<Record<State, Rgba>> = {};
					const poses = {} as Record<State, string>;
					for (const st of STATE_ORDER) {
						const sha = m.states[st];
						const pose = m.poses[st];
						if (sha === undefined || pose === undefined) throw new Error(`member ${m.idea} has no ${st} state`);
						cuts[st] = decodePng(getBlob(sha));
						poses[st] = pose;
					}
					const placed = placeStates(cuts, "floor") as Record<State, Uint8Array>;
					// Spec-version 2: the first cast member holds the reserved default role; the
					// others hold none. Slots are familiar's engine policy, not pack content.
					const member: PackMember = {
						id: memberId,
						label: (text.trim().split("\n")[0] as string).trim(),
						persona: text,
						roles: i === 0 ? ["default"] : [],
						anchor: "floor",
						poses,
						states: placed,
						profile: noProfiles ? null : profileOf(m),
					};
					return member;
				});
				await writePack(dir, { id: themeId, label: label as string, rows: PACK_ROWS, members: built });
				members = [...ids];
			}
			logEvent(id, { kind: "pack-valid", at: now(), data: { dir, profiles: !noProfiles } });
			// The open tab shows where the pack is and offers nothing to submit.
			saveSession({ ...s, page: { id: crypto.randomUUID(), kind: "done", cells: [] }, packDir: dir });
			return { dir, theme: themeId, members };
		});
	},
};
