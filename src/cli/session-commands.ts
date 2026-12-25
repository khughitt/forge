// Commands for session setup, limits, and the interaction record.
import { readFileSync } from "node:fs";
import { approvalText, creditText } from "../money/ledger";
import { readPack } from "../pack/read";
import { RESERVATION_USD } from "../provider/credit";
import { report } from "../report";
import { MAX_BATCH } from "../round/draw";
import { adoptedSession } from "../session/adopt";
import { editConstraints, setTarget, stageOf } from "../session/cast";
import { logEvent, readEvents } from "../session/log";
import {
	CONSTRAINT_KEYS,
	type ConstraintKey,
	createSession,
	newSession,
	saveSession,
	setSpecialization,
} from "../session/model";
import { type Command, UsageError, parse, required, str } from "./command";
import { textItems } from "./inputs";
import { betweenPages, load, notDone, now, withRoundLock } from "./session";
import { apiKey, credit, exposureUsd, renew } from "./spending";

export const newCommand: Command = {
	usage: "forge new --idea <text>",
	run: async (args) => {
		const { values } = parse(args, { idea: { type: "string" } }, 0);
		const idea = required(values, "idea");
		const s = newSession(idea);
		createSession(s);
		logEvent(s.id, { kind: "idea", at: now(), data: { text: idea } });
		logEvent(s.id, { kind: "phase", at: now(), data: { phase: "chat" } });
		return { session: s.id };
	},
};

export const adoptCommand: Command = {
	usage: "forge adopt --pack <dir> [--members <id,...>] [--style <text>] [--ideas <file.json>]",
	// An existing pack becomes a session whose members stand accepted with the pack's own state
	// pictures; it starts at the profiles stage and never writes into the pack.
	run: async (args) => {
		const { values } = parse(
			args,
			{
				pack: { type: "string" },
				members: { type: "string" },
				style: { type: "string" },
				ideas: { type: "string" },
			},
			0,
		);
		const named = str(values, "members");
		const style = str(values, "style");
		if (style !== undefined && style.trim() === "") throw new UsageError("--style takes a non-empty text");
		const pack = await readPack(required(values, "pack"));
		// --ideas: character text for some or all adopted members, in place of the pack's persona.
		const ideasFile = str(values, "ideas");
		const ideas = ideasFile === undefined ? [] : textItems(ideasFile, "idea");
		const s = adoptedSession(pack, named === undefined ? null : named.split(","), style ?? null, ideas);
		const members = s.members.map((m) => m.idea);
		createSession(s);
		logEvent(s.id, { kind: "idea", at: now(), data: { text: s.idea } });
		logEvent(s.id, { kind: "adopt", at: now(), data: { pack: pack.dir, theme: pack.id, members } });
		return { session: s.id, theme: pack.id, members };
	},
};

export const limitCommand: Command = {
	usage: "forge limit <id> --usd <n> [--preview]",
	run: async (args) => {
		const { values, id } = parse(args, { usd: { type: "string" }, preview: { type: "boolean" } });
		const usd = Number(required(values, "usd"));
		if (!Number.isFinite(usd) || usd <= 0) throw new UsageError("--usd must be a positive amount");
		const preview = async () => {
			const s = load(id);
			// The text the owner approves, shown before anything is recorded. It names a provider
			// credit too low for the limit, read fresh each time.
			const exposure = exposureUsd();
			const available = await credit(apiKey());
			const note = creditText(available, usd, exposure, RESERVATION_USD, MAX_BATCH);
			const approval =
				note === null ? approvalText(usd, exposure, false) : `${approvalText(usd, exposure, false)}. ${note}`;
			return { s, exposure, available, approval };
		};
		if (values.preview === true) {
			const { approval, exposure, available } = await preview();
			return { approval, exposureUsd: exposure, credit: available };
		}
		return withRoundLock(
			id,
			"a drawing round is running: wait for it to finish before setting a new limit",
			async () => {
				const { s, exposure, available, approval } = await preview();
				const cleared = renew(id, usd, null);
				saveSession({ ...s, limitUsd: usd });
				return {
					approval,
					limitUsd: usd,
					exposureUsd: exposure,
					credit: available,
					enforced: false,
					cleared,
				};
			},
		);
	},
};

export const constraintsCommand: Command = {
	usage: "forge constraints <id> --set <key>=<value> [--set ...]",
	run: async (args) => {
		const { values, id } = parse(args, { set: { type: "string", multiple: true } });
		const sets = (values.set as string[] | undefined) ?? [];
		if (sets.length === 0) throw new UsageError("--set <key>=<value> is required");
		return withRoundLock(
			id,
			"a drawing round is running: wait for it to finish, then use the page (Constraints or Count) or set it once between pages",
			() => {
				let s = load(id);
				notDone(s);
				betweenPages(s);
				const keys: readonly (ConstraintKey | "count")[] = [...CONSTRAINT_KEYS, "count"];
				const edits = sets.map((kv): [ConstraintKey | "count", string] => {
					const eq = kv.indexOf("=");
					const key = keys.find((k) => k === kv.slice(0, eq));
					if (eq < 0 || key === undefined) {
						throw new UsageError(`--set takes <key>=<value> with key one of ${keys.join(", ")}`);
					}
					// The page shows a constraint in a one-line field, which would drop the break and send the
					// result as an edit.
					if (/[\r\n]/.test(kv)) throw new UsageError(`${key} must be one line`);
					return [key, kv.slice(eq + 1)];
				});
				for (const [key, value] of edits) {
					if (key === "count") {
						const n = Number(value);
						if (!Number.isInteger(n) || n < 1) throw new UsageError("count must be a positive integer");
						if (stageOf(s) === "profiles")
							throw new Error("count is closed: the states are accepted, so the cast is too");
						s = setTarget(s, n).session;
					} else if (value !== s.constraints[key]) {
						s = editConstraints(s, { [key]: value });
					}
				}
				saveSession(s);
				for (const [key, value] of edits) logEvent(id, { kind: "constraint-edit", at: now(), data: { key, value } });
				return { constraints: s.constraints, target: s.target };
			},
		);
	},
};

export const specializeCommand: Command = {
	usage: "forge specialize <id> (--file <text.md> | --clear)",
	run: async (args) => {
		const { values, id } = parse(args, { file: { type: "string" }, clear: { type: "boolean" } });
		const file = str(values, "file");
		const clear = values.clear === true;
		if ((file === undefined) === !clear) throw new UsageError("pass exactly one of --file <text.md> and --clear");
		const text = file === undefined ? null : readFileSync(file, "utf8");
		if (text !== null && text.trim() === "") throw new Error(`${file} is empty`);
		return withRoundLock(
			id,
			"a drawing round is running: wait for it to finish before changing the specialization",
			() => {
				saveSession(setSpecialization(load(id), text));
				logEvent(id, { kind: "specialize", at: now(), data: { cleared: text === null } });
				return { specialization: text };
			},
		);
	},
};

export const logCommand: Command = {
	usage:
		"forge log <id> --kind agent-question --requires-response <yes|no> | --kind owner-message [--answers <eventId>]",
	run: async (args) => {
		const { values, id } = parse(args, {
			kind: { type: "string" },
			"requires-response": { type: "string" },
			answers: { type: "string" },
		});
		const kind = required(values, "kind");
		const requires = str(values, "requires-response");
		const answers = str(values, "answers");
		load(id);
		const eventId = crypto.randomUUID();
		if (kind === "agent-question") {
			if (answers !== undefined) throw new UsageError("--answers belongs to an owner-message");
			if (requires !== "yes" && requires !== "no") throw new UsageError("--requires-response must be yes or no");
			logEvent(id, { kind, at: now(), data: { id: eventId, requiresResponse: requires === "yes" } });
		} else if (kind === "owner-message") {
			if (requires !== undefined) throw new UsageError("--requires-response belongs to an agent-question");
			if (answers !== undefined) {
				const asked = readEvents(id).some(
					(e) => e.kind === "agent-question" && (e.data as { id?: unknown })?.id === answers,
				);
				if (!asked) throw new Error(`no agent-question ${answers} in session ${id}`);
			}
			logEvent(id, { kind, at: now(), data: { id: eventId, answers: answers ?? null } });
		} else {
			throw new UsageError("--kind must be agent-question or owner-message");
		}
		return { id: eventId };
	},
};

export const reportCommand: Command = {
	usage: "forge report <id>",
	run: async (args) => {
		const { id } = parse(args, {});
		load(id);
		return report(readEvents(id));
	},
};
