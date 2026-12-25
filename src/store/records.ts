import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../paths";
import { expectField, isRecord, readJsonLines } from "./jsonl";

// receipt: the id of the money receipt for the call that produced the image.
export type ImageRecord = {
	sha256: string;
	receipt: string;
	prompt: string;
	request: unknown;
	model: string;
	billedUsd: number | null;
	session: string;
	round: number;
	cell: number | null;
	ingredients: { idea: string | null; style: string | null };
};

const file = (): string => join(dataDir(), "records", "images.jsonl");

export function appendImageRecord(r: ImageRecord): void {
	mkdirSync(join(dataDir(), "records"), { recursive: true });
	appendFileSync(file(), `${JSON.stringify(r)}\n`);
}

export function readImageRecords(): ImageRecord[] {
	const path = file();
	return readJsonLines(path).map((v, i) => {
		const where = `${path}:${i + 1}`;
		expectField(where, "image record", isRecord(v), "an object");
		const r = v as Record<string, unknown>;
		expectField(where, "sha256", typeof r.sha256 === "string", "a string");
		expectField(where, "receipt", typeof r.receipt === "string", "a string");
		expectField(where, "session", typeof r.session === "string", "a string");
		return r as unknown as ImageRecord;
	});
}
