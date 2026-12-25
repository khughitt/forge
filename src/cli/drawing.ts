// Provider dependencies and result handling for drawing commands.
import { Ledger } from "../money/ledger";
import type { Deps, RoundResult } from "../round/draw";
import { type Page, saveSession } from "../session/model";
import type { Out } from "./command";
import { withRoundLock } from "./session";
import { apiKey, credit } from "./spending";

// Holds the session's round lock for the full load-draw-save span of a drawing command.
export const withDrawingLock = <T>(id: string, fn: () => Promise<T> | T): Promise<T> =>
	withRoundLock(id, `a drawing round is already running for session ${id}`, fn);

// Built before anything is written, so a missing key leaves no trace; the ledger is read from disk.
export const deps = (id: string): Deps => {
	const key = apiKey();
	return { fetch, apiKey: key, ledger: Ledger.load(id), credit: () => credit(key) };
};

function pageSummary(page: Page | null): Out | null {
	if (page === null) return null;
	return {
		id: page.id,
		kind: page.kind,
		...(page.credit === undefined ? {} : { credit: page.credit }),
		cells: page.cells.map((c) => ({
			index: c.index,
			idea: c.idea,
			style: c.style,
			member: c.member,
			state: c.state,
			status: c.status,
			take: c.take,
		})),
	};
}

export function finishRound(result: RoundResult): Out {
	saveSession(result.session);
	return { stopped: result.stopped, page: pageSummary(result.session.page) };
}
