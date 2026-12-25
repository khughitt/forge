import { existsSync, readFileSync } from "node:fs";

// Every line of a JSON-lines file must parse. A torn line (a process killed mid-append) throws
// naming the file and line, with `hint` appended: reading past it could hide what it held.
export function readJsonLines(file: string, hint = ""): unknown[] {
	if (!existsSync(file)) return [];
	const lines = readFileSync(file, "utf8").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines.map((line, i) => {
		try {
			return JSON.parse(line) as unknown;
		} catch {
			throw new Error(`${file}:${i + 1}: unreadable line (torn write?)${hint}`);
		}
	});
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

// Throws `${where}: <field> must be <what>` unless `ok`.
export function expectField(where: string, field: string, ok: boolean, what: string): void {
	if (!ok) throw new Error(`${where}: ${field} must be ${what}`);
}
