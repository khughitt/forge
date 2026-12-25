// Reads an existing theme pack: its descriptor through familiar-theme's validator, and each
// member's six state pictures as the pack holds them.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { validateThemePack } from "familiar-theme";
import { STATE_ORDER, type State } from "../state";

export type ReadMember = {
	id: string;
	assetRoot: string;
	persona: string;
	poses: Record<State, string>;
	states: Record<State, Uint8Array>;
};

// dir: the pack's resolved directory.
export type ReadPack = { dir: string; id: string; label: string; members: ReadMember[] };

type ThemeMember = {
	id: string;
	label: string;
	persona?: string | null;
	assetRoot: string;
	assetDir: string;
	poses: Record<State, string>;
};
type Theme = { id: string; label: string; dir: string; members: Map<string, ThemeMember> };

// The validator's refusal propagates unchanged. A member with no persona uses its label.
export async function readPack(dir: string): Promise<ReadPack> {
	const theme = (await validateThemePack(dir)) as Theme;
	const members: ReadMember[] = [];
	for (const m of theme.members.values()) {
		const states = {} as Record<State, Uint8Array>;
		const poses = {} as Record<State, string>;
		for (const s of STATE_ORDER) {
			states[s] = new Uint8Array(await readFile(join(m.assetDir, `${s}.png`)));
			poses[s] = m.poses[s];
		}
		members.push({ id: m.id, assetRoot: m.assetRoot, persona: m.persona || m.label, poses, states });
	}
	return { dir: theme.dir, id: theme.id, label: theme.label, members };
}
