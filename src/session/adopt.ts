// A session made from an existing pack: its members stand accepted with the pack's own state
// pictures, and the session starts at the profiles stage. Earlier stages are closed.
import type { ReadPack } from "../pack/read";
import type { Idea, Style } from "../prompt/compose";
import { STATE_ORDER, type State } from "../state";
import { putBlob } from "../store/cas";
import { type Member, type Session, newSession } from "./model";

// The pack records no style text, and the reference sheet carries the style itself.
export const ADOPTED_STYLE: Style = {
	id: "adopted",
	text: "the drawing style of the reference sheet, matched exactly",
};

// members: the pack member ids to adopt, or null for all; they keep the pack's order. A profile set
// the pack already holds is not imported: the session draws its own.
// ideas: character text for adopted members, replacing the pack's persona in prompts. A pack forge
// wrote holds the idea text as its persona; a hand-made pack's persona can be flavour text.
export function adoptedSession(
	pack: ReadPack,
	members: string[] | null,
	styleText: string | null,
	ideas: Idea[],
): Session {
	const known = pack.members.map((m) => m.id);
	const chosen = members ?? known;
	const bad = chosen.find((id, i) => !known.includes(id) || chosen.indexOf(id) !== i);
	if (chosen.length === 0 || bad !== undefined) {
		throw new Error(
			`adopt: ${bad === undefined ? "no members named" : `${JSON.stringify(bad)} is unknown or repeated`}; pack ${pack.id} has ${known.join(", ")}`,
		);
	}
	const adopted = pack.members.filter((m) => chosen.includes(m.id));
	const stray = ideas.find((idea, i) => !chosen.includes(idea.id) || ideas.findIndex((x) => x.id === idea.id) !== i);
	if (stray !== undefined) {
		throw new Error(
			`adopt: idea ${JSON.stringify(stray.id)} is repeated or names no adopted member (${chosen.join(", ")})`,
		);
	}
	const textOf = (m: { id: string; persona: string }): Idea =>
		ideas.find((x) => x.id === m.id) ?? { id: m.id, text: m.persona };
	const style: Style = styleText === null ? ADOPTED_STYLE : { id: ADOPTED_STYLE.id, text: styleText };
	const s = newSession(`adopt ${pack.id}`);
	return {
		...s,
		ideas: Object.fromEntries(adopted.map((m) => [m.id, textOf(m)])),
		styles: { [style.id]: style },
		target: adopted.length,
		workingStyle: style.id,
		stopped: true,
		statesAccepted: true,
		adopted: { pack: pack.dir, themeId: pack.id, members: adopted.map((m) => m.id) },
		members: adopted.map((m): Member => {
			const states: Partial<Record<State, string>> = {};
			for (const st of STATE_ORDER) states[st] = putBlob(m.states[st]);
			return {
				idea: m.id,
				style: style.id,
				accepted: true,
				sheet: null,
				states,
				poses: { ...m.poses },
				marks: {},
				castDrawings: {},
				profile: { states: {}, marks: {} },
			};
		}),
	};
}
