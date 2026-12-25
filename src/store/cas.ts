import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../paths";
import { writeAtomic } from "./atomic";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function blobPath(sha: string): string {
	if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error(`blob: malformed sha256 "${sha}"`);
	return join(dataDir(), "blobs", sha.slice(0, 2), sha);
}

export function putBlob(bytes: Uint8Array): string {
	const sha = sha256(bytes);
	const file = blobPath(sha);
	// An existing blob is kept only when it still hashes to its name: a truncated one (power
	// loss mid-write) is replaced, so the bytes being stored are never lost behind it.
	if (!existsSync(file) || sha256(new Uint8Array(readFileSync(file))) !== sha) writeAtomic(file, bytes);
	return sha;
}

export function getBlob(sha: string): Uint8Array {
	const bytes = new Uint8Array(readFileSync(blobPath(sha)));
	const got = sha256(bytes);
	if (got !== sha) throw new Error(`blob: hash mismatch for ${sha} (stored bytes hash to ${got})`);
	return bytes;
}
