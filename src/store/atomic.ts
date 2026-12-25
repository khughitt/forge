import { linkSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Temp file in the same directory, then rename: readers never see a partial file.
export function writeAtomic(file: string, bytes: Uint8Array): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, bytes);
		renameSync(tmp, file);
	} catch (e) {
		rmSync(tmp, { force: true });
		throw e;
	}
}

// Temp file, then a hard link to the final name: the file appears whole, and only if it was absent.
// Returns false, writing nothing, when the file already exists.
export function writeExclusive(file: string, bytes: Uint8Array): boolean {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
	writeFileSync(tmp, bytes);
	try {
		linkSync(tmp, file);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw e;
	} finally {
		unlinkSync(tmp);
	}
}
