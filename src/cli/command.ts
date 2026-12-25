// Command definitions and strict argument parsing.
import { parseArgs } from "node:util";

export class UsageError extends Error {}

export type Out = Record<string, unknown>;
export type Emit = (out: Out) => void;
export type Command = {
	usage: string;
	run: (args: string[], emit: Emit) => Promise<Out | null>;
};

type Values = Record<string, string | boolean | string[] | undefined>;
type Options = Record<string, { type: "string" | "boolean"; multiple?: boolean }>;

// One positional (the session id) unless `positionals` says otherwise; unknown flags are refused.
export function parse(args: string[], options: Options, positionals = 1): { values: Values; id: string } {
	let parsed: { values: Values; positionals: string[] };
	try {
		parsed = parseArgs({ args, options, allowPositionals: true, strict: true }) as typeof parsed;
	} catch (e) {
		throw new UsageError((e as Error).message);
	}
	if (parsed.positionals.length !== positionals) {
		throw new UsageError(
			positionals === 1 ? "expected one session id" : `unexpected arguments: ${parsed.positionals.join(" ")}`,
		);
	}
	return { values: parsed.values, id: parsed.positionals[0] ?? "" };
}

export function str(values: Values, name: string): string | undefined {
	const v = values[name];
	if (v === undefined) return undefined;
	if (typeof v !== "string") throw new UsageError(`--${name} takes a value`);
	return v;
}

export function required(values: Values, name: string): string {
	const v = str(values, name);
	if (v === undefined || v === "") throw new UsageError(`--${name} is required`);
	return v;
}

export function integer(values: Values, name: string, fallback: number | null, min: number): number {
	const v = str(values, name);
	if (v === undefined) {
		if (fallback === null) throw new UsageError(`--${name} is required`);
		return fallback;
	}
	const n = Number(v);
	if (!Number.isInteger(n) || n < min) throw new UsageError(`--${name} must be an integer of at least ${min}`);
	return n;
}
