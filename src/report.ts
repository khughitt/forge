// The friction report: one session's event log measured against the friction budgets described in docs/runtime.md.
// Pure: it reads the events it is given, in log order, and nothing else.
import type { SessionEvent } from "./session/log";

export type ReportRow = { measure: string; budget: string; value: string; pass: boolean };
// pass: every row passes.
export type Report = { rows: ReportRow[]; evidence: string; pass: boolean };

const SESSION_BUDGET_MS = 30 * 60_000;
const WAIT_BUDGET_MS = 2 * 60_000;

const EVIDENCE =
	"forge logs the idea, phases, pages, submits, spend stops, approvals and the validated pack itself. " +
	"Terminal events (agent-question, owner-message) are logged by the forgemaster skill, so the typed-input, " +
	"stops and terminal rows are only as complete as the skill's own logging: the pilot owner confirms them.";

type Phase = "chat" | "rounds" | "pack";

const data = (e: SessionEvent): Record<string, unknown> =>
	typeof e.data === "object" && e.data !== null ? (e.data as Record<string, unknown>) : {};

function time(e: SessionEvent): number {
	const t = Date.parse(e.at);
	if (Number.isNaN(t)) throw new Error(`event ${e.kind}: not a timestamp: ${JSON.stringify(e.at)}`);
	return t;
}

function duration(ms: number): string {
	return ms < WAIT_BUDGET_MS ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function clearsBreaches(cleared: unknown): boolean {
	if (typeof cleared !== "object" || cleared === null) return false;
	const breaches = (cleared as { breaches?: unknown }).breaches;
	return Array.isArray(breaches) && breaches.length > 0;
}

export function report(events: SessionEvent[]): Report {
	let phase: Phase = "chat";
	let ideaAt: number | null = null;
	let packAt: number | null = null;
	let chatQuestions = 0;
	let required = 0;
	let ownerMessages = 0;
	let voluntary = 0;
	let unexcusedLimitChanges = 0;
	let ceilingOwed = false;
	let approvals = 0;
	let midRound = 0;
	let currentPage: string | null = null;
	const countedQuestions = new Set<string>();
	let round: number | null = null;
	const submitted = new Set<string>();
	let submitAt: number | null = null;
	const waits: { round: number | null; ms: number }[] = [];

	const pageOpen = (): boolean => currentPage !== null && !submitted.has(currentPage);

	for (const e of events) {
		const d = data(e);
		switch (e.kind) {
			case "idea":
				ideaAt ??= time(e);
				break;
			case "phase":
				if (d.phase !== "chat" && d.phase !== "rounds" && d.phase !== "pack") {
					throw new Error(`phase event with unknown phase ${JSON.stringify(d.phase)}`);
				}
				phase = d.phase;
				break;
			case "agent-question":
				if (d.requiresResponse !== true) break;
				if (phase === "chat") chatQuestions++;
				else required++;
				if (pageOpen()) {
					midRound++;
					if (typeof d.id === "string") countedQuestions.add(d.id);
				}
				break;
			case "owner-message":
				ownerMessages++;
				if (d.answers === null || d.answers === undefined) voluntary++;
				// Any message sent while a page waits is a return to the terminal, except the answer to a
				// question already counted above.
				if (pageOpen() && !(typeof d.answers === "string" && countedQuestions.has(d.answers))) midRound++;
				break;
			case "over-allowance":
				ceilingOwed = true;
				break;
			case "limit-change":
				// Evidence of the permitted ceiling change: an over-allowance event before it, or receipt ids the
				// renewal itself cleared as breaches (a killed batch bills durably but logs no event). Each
				// piece of evidence is consumed here, so a later unrelated renewal still counts as a stop.
				if (clearsBreaches(d.cleared) || ceilingOwed) ceilingOwed = false;
				else unexcusedLimitChanges++;
				break;
			case "approval":
				approvals++;
				break;
			case "round-start":
				round = typeof d.round === "number" ? d.round : null;
				break;
			case "page-ready":
				currentPage = typeof d.pageId === "string" ? d.pageId : null;
				if (submitAt !== null) waits.push({ round, ms: time(e) - submitAt });
				submitAt = null;
				break;
			case "submit":
				if (typeof d.pageId === "string") submitted.add(d.pageId);
				submitAt = time(e);
				break;
			case "pack-valid":
				if (ideaAt !== null) packAt ??= time(e);
				break;
		}
	}

	const total = ideaAt !== null && packAt !== null ? packAt - ideaAt : null;
	const over = waits.filter((w) => w.ms >= WAIT_BUDGET_MS);
	const longest = waits.reduce((m, w) => Math.max(m, w.ms), 0);
	const waitValue =
		waits.length === 0
			? "no rounds measured"
			: over.length === 0
				? `longest ${duration(longest)} over ${plural(waits.length, "round")}`
				: `over budget: ${over.map((w) => `round ${w.round ?? "?"} waited ${duration(w.ms)}`).join(", ")} (${plural(waits.length, "round")} measured)`;

	const rows: ReportRow[] = [
		{
			measure: "Idea to validated pack",
			budget: "under 30 minutes",
			value: total === null ? "no validated pack" : `${(total / 60_000).toFixed(1)} min`,
			pass: total !== null && total < SESSION_BUDGET_MS,
		},
		{
			measure: "Typed input required after the opening idea",
			budget: "none",
			value: `${plural(required, "required question")} after the chat (${chatQuestions} in the opening chat); ${plural(ownerMessages, "owner message")}, ${voluntary} voluntary`,
			pass: required === 0,
		},
		{
			measure: "Questions that stop the session (outside picking pages and the opening chat)",
			budget: "none, except a ceiling change after a call bills above its allowance",
			value: `${required + unexcusedLimitChanges}: ${plural(required, "required question")}, ${plural(unexcusedLimitChanges, "limit change")} without an over-allowance bill`,
			pass: required + unexcusedLimitChanges === 0,
		},
		{
			measure: "Money approvals",
			budget: "one, at the start",
			value: `${approvals}`,
			pass: approvals === 1,
		},
		{
			measure: "Returning to the terminal mid-round",
			budget: "never",
			value: `${midRound}`,
			pass: midRound === 0,
		},
		{
			measure: "Wait between submitting a page and the next being ready",
			budget: "under 2 minutes, per round",
			value: waitValue,
			pass: over.length === 0,
		},
	];
	return { rows, evidence: EVIDENCE, pass: rows.every((r) => r.pass) };
}
