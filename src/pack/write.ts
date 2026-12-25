import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { validateThemePack } from "familiar-theme";
import { stringify } from "yaml";
import type { Anchor } from "../image/canvas";
import { STATE_ORDER, type State } from "../state";
import type { ReadPack } from "./read";

export type PackMember = {
	id: string;
	label: string;
	persona: string;
	roles: string[];
	anchor: Anchor;
	poses: Record<State, string>;
	states: Record<State, Uint8Array>;
	// The member's close-up profile pictures, one per state on one square canvas, written as
	// <asset-root>/profile/<state>.png: optional files under familiar-theme's member directory, so
	// the descriptor names no profile field. null: the pack carries no profile set for the member.
	profile: Record<State, Uint8Array> | null;
};
export type PackTheme = { id: string; label: string; rows: number; members: PackMember[] };

function checkProfile(id: string, profile: Record<State, Uint8Array>): void {
	for (const s of STATE_ORDER) {
		if (!(profile[s] instanceof Uint8Array)) throw new Error(`member "${id}" is missing profile state "${s}"`);
	}
}

async function writeProfile(sprites: string, profile: Record<State, Uint8Array>): Promise<void> {
	await mkdir(join(sprites, "profile"), { recursive: true });
	for (const s of STATE_ORDER) await writeFile(join(sprites, "profile", `${s}.png`), profile[s]);
}

// The output directory's listing, or null when it does not exist. A non-empty one is refused, so a
// pack never mixes with stale sprites.
async function emptyOrAbsent(target: string, dir: string): Promise<string[] | null> {
	const existing = await readdir(target).catch((e: NodeJS.ErrnoException) => {
		if (e.code === "ENOENT") return null;
		throw e;
	});
	if (existing && existing.length > 0) throw new Error(`writePack: ${dir} is not empty`);
	return existing;
}

// Fills a sibling temp directory, validates it with familiar-theme (its error propagates
// unchanged), then renames it into place. A rejected pack leaves the output untouched.
async function intoPlace(
	target: string,
	existing: string[] | null,
	fill: (tmp: string) => Promise<void>,
): Promise<void> {
	await mkdir(dirname(target), { recursive: true });
	const tmp = await mkdtemp(join(dirname(target), `.${basename(target)}-`));
	try {
		await fill(tmp);
		await validateThemePack(tmp);
		if (existing) await rm(target, { recursive: true });
		await rename(tmp, target);
	} catch (e) {
		await rm(tmp, { recursive: true, force: true });
		throw e;
	}
}

// Writes theme.yaml, sprites/<id>/<state>.png and any profile set into a sibling temp directory, runs
// familiar-theme's validator there (its error propagates unchanged), then renames the
// pack into `dir`. A rejected pack leaves `dir` untouched. Refuses a non-empty `dir` so a
// pack never mixes with stale sprites; an existing empty one is replaced. Poses are
// written as given: the validator rejects an empty one.
export async function writePack(dir: string, theme: PackTheme): Promise<void> {
	for (const m of theme.members) {
		for (const s of STATE_ORDER) {
			if (!(m.states?.[s] instanceof Uint8Array))
				throw new Error(`writePack: member "${m.id}" is missing state "${s}"`);
		}
		for (const s of STATE_ORDER) {
			if (typeof m.poses?.[s] !== "string") throw new Error(`writePack: member "${m.id}" is missing pose "${s}"`);
		}
		if (m.profile !== null) checkProfile(m.id, m.profile);
	}
	const target = resolve(dir);
	const existing = await emptyOrAbsent(target, dir);
	await intoPlace(target, existing, (tmp) => writeInto(tmp, theme));
}

// The real path of a directory that may not exist yet: its deepest existing ancestor, resolved.
async function realTarget(target: string): Promise<string> {
	const missing: string[] = [];
	let at = target;
	for (;;) {
		try {
			return join(await realpath(at), ...missing.reverse());
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT" || dirname(at) === at) throw e;
			missing.push(basename(at));
			at = dirname(at);
		}
	}
}

/**
 * The pack an adopted session writes: the source pack copied byte for byte into a new directory,
 * leaving out every member's crop portrait (<asset-root>/portrait.png) and, for each member in
 * `profiles`, the profile set it already had; then each new profile set. The source is never
 * written to: an output at or inside it is refused, and so is a source that has gone.
 */
export async function writeAdoptedPack(
	dir: string,
	source: ReadPack,
	profiles: Record<string, Record<State, Uint8Array>>,
): Promise<void> {
	for (const [id, profile] of Object.entries(profiles)) {
		if (!source.members.some((m) => m.id === id))
			throw new Error(`writeAdoptedPack: ${id} is not in pack ${source.id}`);
		checkProfile(id, profile);
	}
	const gone = await stat(source.dir).then(
		(s) => !s.isDirectory(),
		() => true,
	);
	if (gone) throw new Error(`writeAdoptedPack: the source pack ${source.dir} is missing`);
	const target = await realTarget(resolve(dir));
	if (target === source.dir || target.startsWith(`${source.dir}${sep}`)) {
		throw new Error(`writeAdoptedPack: ${dir} is at or inside the source pack ${source.dir}`);
	}
	const existing = await emptyOrAbsent(target, dir);
	const skipped = new Set<string>();
	for (const m of source.members) {
		skipped.add(join(m.assetRoot, "portrait.png"));
		if (profiles[m.id] !== undefined) skipped.add(join(m.assetRoot, "profile"));
	}
	await intoPlace(target, existing, async (tmp) => {
		await cp(source.dir, tmp, {
			recursive: true,
			filter: (from) => !skipped.has(relative(source.dir, from)),
		});
		for (const m of source.members) {
			const profile = profiles[m.id];
			if (profile !== undefined) await writeProfile(join(tmp, m.assetRoot), profile);
		}
	});
}

async function writeInto(dir: string, theme: PackTheme): Promise<void> {
	const descriptor = {
		"spec-version": 2,
		id: theme.id,
		label: theme.label,
		rows: theme.rows,
		members: theme.members.map((m) => ({
			id: m.id,
			"asset-root": `sprites/${m.id}`,
			label: m.label,
			roles: m.roles,
			persona: m.persona,
			anchor: m.anchor,
			animation: { kind: "static" },
			poses: Object.fromEntries(STATE_ORDER.map((s) => [s, m.poses[s]])),
		})),
	};
	await writeFile(join(dir, "theme.yaml"), stringify(descriptor));
	for (const m of theme.members) {
		const sprites = join(dir, "sprites", m.id);
		await mkdir(sprites, { recursive: true });
		for (const s of STATE_ORDER) await writeFile(join(sprites, `${s}.png`), m.states[s]);
		if (m.profile !== null) await writeProfile(sprites, m.profile);
	}
}
