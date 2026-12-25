#!/usr/bin/env bun
// Ingests the intro illustrations into the forge store and records them in intro/manifest.json.
//
//   bun scripts/ingest-intro.ts <dir>
//
// Every *.png directly in <dir> (by name) goes into the CAS (FORGE_DATA_DIR, else
// ~/.local/share/forge), and the manifest lists each as { sha256, caption }. The PNG bytes never
// enter git; only the manifest does. Captions:
// - a sheet already in the manifest keeps its caption (matched by sha256; edit it in the manifest);
// - a new sheet takes its caption from <name>.caption.txt beside <name>.png;
// - a new sheet with neither fails the whole run, which then writes nothing.
// Entries already in the manifest stay in order and new ones are appended. Every entry's blob must
// be in the store when the run ends, so ingest the full set (the canonical probe sheets plus any
// additions) on a fresh host.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../src/store/atomic";
import { getBlob, putBlob } from "../src/store/cas";

export type IntroEntry = { sha256: string; caption: string };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SHA = /^[0-9a-f]{64}$/;

export const MANIFEST = join(import.meta.dir, "..", "intro", "manifest.json");

const sha256 = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

function readManifest(path: string): IntroEntry[] {
	if (!existsSync(path)) return [];
	const v: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!Array.isArray(v)) throw new Error(`${path}: expected a JSON array of { sha256, caption }`);
	return v.map((e, i) => {
		const ok =
			typeof e === "object" &&
			e !== null &&
			typeof e.sha256 === "string" &&
			SHA.test(e.sha256) &&
			typeof e.caption === "string" &&
			e.caption.trim() !== "";
		if (!ok) throw new Error(`${path}[${i}]: expected { sha256, caption } with a non-empty caption`);
		return { sha256: e.sha256, caption: e.caption };
	});
}

function captionFile(dir: string, name: string): string | null {
	const file = join(dir, `${name.slice(0, -".png".length)}.caption.txt`);
	if (!existsSync(file)) return null;
	const text = readFileSync(file, "utf8").trim();
	return text === "" ? null : text;
}

export function ingestIntro(dir: string, manifestPath: string): IntroEntry[] {
	const names = readdirSync(dir)
		.filter((n) => n.endsWith(".png"))
		.sort();
	if (names.length === 0) throw new Error(`${dir}: no PNG files to ingest`);
	const prior = readManifest(manifestPath);
	const captions = new Map(prior.map((e) => [e.sha256, e.caption]));

	// Everything is checked before anything is written.
	const sheets = names.map((name) => {
		const bytes = new Uint8Array(readFileSync(join(dir, name)));
		if (!PNG_SIGNATURE.every((b, i) => bytes[i] === b)) throw new Error(`${name} is not a PNG`);
		const sha = sha256(bytes);
		return { name, bytes, sha, caption: captions.get(sha) ?? captionFile(dir, name) };
	});
	const uncaptioned = sheets.filter((s) => s.caption === null).map((s) => s.name);
	if (uncaptioned.length > 0) {
		throw new Error(
			`${uncaptioned.join(", ")} has no caption: write <name>.caption.txt beside each and run again (nothing was written)`,
		);
	}
	const ingested = new Set(sheets.map((s) => s.sha));
	const missing = prior.filter((e) => !ingested.has(e.sha256) && !existsInStore(e.sha256)).map((e) => e.sha256);
	if (missing.length > 0) {
		throw new Error(`the manifest names sheets missing from the store: ${missing.join(", ")} (nothing was written)`);
	}

	const entries = [...prior];
	for (const s of sheets) {
		if (putBlob(s.bytes) !== s.sha) throw new Error(`${s.name}: the store returned a different digest`);
		if (!captions.has(s.sha)) {
			entries.push({ sha256: s.sha, caption: s.caption as string });
			captions.set(s.sha, s.caption as string);
		}
	}
	writeAtomic(manifestPath, new TextEncoder().encode(`${JSON.stringify(entries, null, "\t")}\n`));
	return entries;
}

function existsInStore(sha: string): boolean {
	try {
		getBlob(sha);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw e;
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	if (args.length !== 1 || args[0] === undefined) {
		console.error("usage: bun scripts/ingest-intro.ts <dir>");
		process.exit(1);
	}
	const entries = ingestIntro(args[0], MANIFEST);
	console.log(JSON.stringify({ manifest: MANIFEST, entries }, null, 2));
}
