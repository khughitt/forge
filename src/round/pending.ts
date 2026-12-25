// The states-shaped requests a stopped round leaves undrawn: whole sheets (or boards) by member,
// and single cells. Shared by the state rounds and the profile rounds.
import type { State } from "../state";

export type StateCell = { member: string; state: State };

export type Requests = { sheets: string[]; cells: StateCell[] };

const sameStateCell = (a: StateCell, b: StateCell): boolean => a.member === b.member && a.state === b.state;

/**
 * The requests still undrawn after a round: the ones pending before it and the ones it was asked
 * for, less those it sent (a sent sheet also settles its member's cells; a cell whose member still
 * awaits a sheet is folded into that sheet). Null when nothing is left.
 */
export function remainingRequests(before: Requests | null, asked: Requests, sent: Requests): Requests | null {
	const prior = before ?? { sheets: [], cells: [] };
	const sheets = [...new Set([...prior.sheets, ...asked.sheets])].filter((m) => !sent.sheets.includes(m));
	const cells: StateCell[] = [];
	for (const c of [...prior.cells, ...asked.cells]) {
		if (sent.sheets.includes(c.member) || sheets.includes(c.member)) continue;
		if (sent.cells.some((x) => sameStateCell(x, c)) || cells.some((x) => sameStateCell(x, c))) continue;
		cells.push(c);
	}
	return sheets.length === 0 && cells.length === 0 ? null : { sheets, cells };
}
