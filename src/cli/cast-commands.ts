// Commands for drawing idea grids and the cast.
import type { Layout } from "../round/draw";
import { runCastRound, runGridRound } from "../round/run";
import {
	addFillIns,
	remaining,
	replaceMembers,
	setWorkingStyle,
	stopPicking,
	styleOpen,
	styleVotes,
} from "../session/cast";
import { registerIdeas, registerStyles, saveSession } from "../session/model";
import { type Command, UsageError, integer, parse, required, str } from "./command";
import { deps, finishRound, withDrawingLock } from "./drawing";
import { gridCells, replacementItems, textItems } from "./inputs";
import { answered, earlierStage, load, logPhaseOnce, notDone } from "./session";

// Cast pages are drawn six to a landscape image, the cheapest shape per cell.
const CAST_LAYOUT: Layout = { cols: 3, rows: 2, perImage: 6 };

export const gridCommand: Command = {
	usage: "forge grid <id> --cells <file.json> --cols <n> --rows <n>",
	run: async (args) => {
		const { values, id } = parse(args, {
			cells: { type: "string" },
			cols: { type: "string" },
			rows: { type: "string" },
		});
		const cellsPath = required(values, "cells");
		const cols = integer(values, "cols", null, 1);
		const rows = integer(values, "rows", null, 1);
		return withDrawingLock(id, async () => {
			const d = deps(id);
			let s = load(id);
			notDone(s);
			earlierStage(s, "grid");
			answered(s);
			if (s.stopped) throw new Error("the session has stopped picking; run forge cast");
			const cells = gridCells(cellsPath);
			// Registered and saved before any request, so a killed process leaves them on disk.
			s = registerStyles(
				registerIdeas(
					s,
					cells.map((c) => c.idea),
				),
				cells.map((c) => c.style),
			);
			saveSession(s);
			logPhaseOnce(id, "rounds");
			return finishRound(await runGridRound(s, cells, { cols, rows, perImage: cols * rows }, d));
		});
	},
};

export const castCommand: Command = {
	usage:
		"forge cast <id> [--fill <ideas.json>] [--replace <members.json>] [--styles <styles.json>] [--style <styleId> [--alternative <styleId>]]",
	// --style chooses the working style when there is none, or when the style constraint was edited
	// after the votes. --replace: members not yet accepted whose character a constraint edit changed.
	run: async (args) => {
		const { values, id } = parse(args, {
			fill: { type: "string" },
			replace: { type: "string" },
			styles: { type: "string" },
			style: { type: "string" },
			alternative: { type: "string" },
		});
		const fill = str(values, "fill");
		const replace = str(values, "replace");
		const stylesPath = str(values, "styles");
		const style = str(values, "style");
		const alternative = str(values, "alternative");
		if (alternative !== undefined && style === undefined) throw new UsageError("--alternative needs --style");
		return withDrawingLock(id, async () => {
			const d = deps(id);
			let s = load(id);
			notDone(s);
			earlierStage(s, "cast");
			answered(s);
			if (stylesPath !== undefined) s = registerStyles(s, textItems(stylesPath, "style"));
			// The forgemaster may move to the cast when picks settle, before the owner presses Stop.
			if (!s.stopped) s = stopPicking(s);
			if (style !== undefined) {
				if (s.workingStyle !== null && !styleOpen(s)) {
					const why = s.members.some((m) => m.accepted)
						? `the accepted characters keep the working style ${s.workingStyle}`
						: styleVotes(s).size > 0
							? "the style votes decide the working style until the style constraint is edited"
							: `the working style is already ${s.workingStyle}`;
					throw new UsageError(`--style is refused: ${why}`);
				}
				s = setWorkingStyle(s, style, alternative ?? null);
			}
			if (s.workingStyle === null || styleOpen(s)) {
				const why = styleOpen(s) ? "the style constraint was edited" : "no style votes";
				throw new UsageError(`${why}: choose the working style with --style <styleId> [--alternative <styleId>]`);
			}
			if (replace !== undefined) s = replaceMembers(s, replacementItems(replace));
			const owed = remaining(s);
			const ideas = fill === undefined ? [] : textItems(fill, "idea");
			if (ideas.length !== owed) {
				throw new Error(
					fill === undefined
						? `the cast needs ${owed} fill-ins: pass --fill <ideas.json>`
						: `the cast needs ${owed} fill-ins; ${fill} holds ${ideas.length}`,
				);
			}
			if (ideas.length > 0) s = addFillIns(s, ideas);
			saveSession(s);
			// A cast reached with no grid round starts the rounds phase here.
			logPhaseOnce(id, "rounds");
			return finishRound(await runCastRound(s, CAST_LAYOUT, d));
		});
	},
};
