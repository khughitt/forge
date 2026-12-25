// What every round shares. The paid-call plumbing: jobs become image requests in ledger-admitted
// batches, every call leaves a receipt, an image record and its events, and a round's page is
// written with its page file. Money rules stop a round between batches, never inside one. And, at
// the end, the few questions the state rounds and the profile rounds both ask of a session.
import { compileGrid } from "../image/compile";
import type { Cell } from "../image/cut";
import { type Rgba, encodePng } from "../image/png";
import type { Ledger } from "../money/ledger";
import type { PriceKey } from "../money/prices";
import { type Receipt, beginReceipt, finishReceipt } from "../money/receipts";
import type { Idea } from "../prompt/compose";
import { type Credit, RESERVATION_USD, callsCovered } from "../provider/credit";
import { generate } from "../provider/generate";
import { type ImageRequest, aspectRatio, imageRequest } from "../provider/request";
import { logEvent } from "../session/log";
import {
	type CellSource,
	type CreditShort,
	type Member,
	type Page,
	type PageRecord,
	type Session,
	pageFile,
} from "../session/model";
import { SHEET, STATE_ORDER, type State } from "../state";
import { writeAtomic } from "../store/atomic";
import { getBlob, putBlob } from "../store/cas";
import { appendImageRecord } from "../store/records";

// credit: reads what the provider account can still spend, before each batch.
export type Deps = { fetch: typeof fetch; apiKey: string; ledger: Ledger; credit: () => Promise<Credit> };
export type Layout = { cols: number; rows: number; perImage: number };
// credit: the provider account cannot hold even one more call in flight (see provider/credit.ts).
export type Stopped = "limit" | "ceiling" | "credit" | null;
export type RoundResult = { session: Session; stopped: Stopped };

// The most requests in flight at once. The approval's estimated exposure is this many allowances.
export const MAX_BATCH = 6;

type Shape = "landscape" | "square" | "portrait";

const shapeOf = (width: number, height: number): Shape =>
	width > height ? "landscape" : width === height ? "square" : "portrait";

// The key comes from the requested layout, before the call.
export function priceKey(cols: number, rows: number, refs: boolean): PriceKey {
	const shape = shapeOf(cols, rows);
	if (shape === "portrait") throw new Error(`no price key for a ${cols}x${rows} layout`);
	return refs ? `${shape}+refs` : shape;
}

// The layout gives both the call's price key and the aspect ratio it asks for.
export type Job = {
	prompt: string;
	references: string[];
	layout: { cols: number; rows: number };
	cell: number | null;
	ingredients: { idea: string | null; style: string | null };
};

const keyOf = (j: Job): PriceKey => priceKey(j.layout.cols, j.layout.rows, j.references.length > 0);

// png and sha are null when the call failed (or the round stopped before it ran).
export type Outcome = { png: Uint8Array | null; sha: string | null };

// Outcomes line up with jobs; a job the round never ran, or one the provider refused for want of
// credit (HTTP 402, which bills nothing), has none, so it is drawn again on resume.
export type Outcomes = (Outcome | undefined)[];

const now = (): string => new Date().toISOString();

export const failed: Outcome = { png: null, sha: null };

function frozen(req: ImageRequest, references: string[]): unknown {
	if (references.length === 0) return req;
	return { endpoint: req.endpoint, body: { ...req.body, input_references: references.map((blob) => ({ blob })) } };
}

// One call: its receipt was begun by the caller; it is finished here, in this process, and then
// counted by the ledger. An image record is written only for a call that returned a PNG. A PNG
// whose shape differs from the requested layout's (a provider that ignored aspect_ratio) is
// logged as shape-mismatch: its bill still counts under the requested key.
async function call(
	s: Session,
	round: number,
	job: Job,
	req: ImageRequest,
	receipt: Receipt,
	deps: Deps,
): Promise<{ outcome: Outcome; done: Receipt; overAllowance: boolean; creditRefused: boolean }> {
	const res = await generate(req, { fetch: deps.fetch, apiKey: deps.apiKey });
	const sha = res.ok ? putBlob(res.png) : null;
	const done = finishReceipt(
		receipt.id,
		res.ok
			? { ok: true, billedUsd: res.billedUsd, imageSha: sha as string }
			: { ok: false, billedUsd: res.billedUsd, error: res.error },
	);
	const { overAllowance } = deps.ledger.record(done);
	if (res.ok) {
		appendImageRecord({
			sha256: sha as string,
			receipt: done.id,
			prompt: job.prompt,
			request: frozen(req, job.references),
			model: String((req.body as { model: unknown }).model),
			billedUsd: res.billedUsd,
			session: s.id,
			round,
			cell: job.cell,
			ingredients: job.ingredients,
		});
		if (shapeOf(res.width, res.height) !== shapeOf(job.layout.cols, job.layout.rows)) {
			logEvent(s.id, {
				kind: "shape-mismatch",
				at: now(),
				data: { round, receipt: done.id, key: done.key, width: res.width, height: res.height },
			});
		}
	}
	return {
		outcome: res.ok ? { png: res.png, sha } : failed,
		done,
		overAllowance,
		creditRefused: !res.ok && res.status === 402,
	};
}

function creditStop(s: Session, round: number, credit: Credit, receipts: string[]): CreditShort {
	const stop = { availableUsd: credit.availableUsd, reservationUsd: RESERVATION_USD };
	logEvent(s.id, { kind: "credit-stop", at: now(), data: { round, ...stop, keyUsd: credit.keyUsd, receipts } });
	return stop;
}

// Runs the jobs through a sliding concurrency pool capped at MAX_BATCH and OpenRouter's in-flight
// credit reservations, launching queued work as soon as a slot opens and the ledger admits it.
// Money rules never cancel an in-flight call: a stop halts further launches, waits for in-flight
// calls to finish recording their receipts, and returns. When onOutcome is supplied, each finished
// non-402 call is delivered as soon as it arrives (after any newly opened slots launch) so image
// compilation overlaps with slower in-flight provider calls.
export async function draw(
	s: Session,
	round: number,
	jobs: Job[],
	deps: Deps,
	onOutcome?: (index: number, outcome: Outcome) => void,
): Promise<{ outcomes: Outcomes; stopped: Stopped; credit: CreditShort | null }> {
	if (!deps.apiKey) throw new Error("OPENROUTER_API_KEY is not set");
	if (jobs.length === 0) return { outcomes: [], stopped: null, credit: null };
	const blobCache = new Map<string, Uint8Array>();
	const loadRef = (sha: string): Uint8Array => {
		let bytes = blobCache.get(sha);
		if (bytes === undefined) {
			bytes = getBlob(sha);
			blobCache.set(sha, bytes);
		}
		return bytes;
	};
	const requests = jobs.map((j) =>
		imageRequest(j.prompt, j.references.map(loadRef), aspectRatio(j.layout.cols, j.layout.rows)),
	);
	const outcomes: Outcomes = [];
	const inFlight = new Map<number, PriceKey>();
	const over: { index: number; receipt: Receipt }[] = [];
	const refused: { index: number; receiptId: string }[] = [];
	const readyToCompile: [number, Outcome][] = [];
	let nextIndex = 0;
	let halted = false;
	let unknownHit = false;
	let stopReason: Stopped = null;
	let creditAtStop: Credit | null = null;
	let fatalError: { err: unknown } | null = null;
	let lastNarrowedCap: number | null = null;
	let currentCap = MAX_BATCH;
	let completions = 0;
	let notifySettled: (() => void) | null = null;

	const wake = (): void => {
		const fn = notifySettled;
		notifySettled = null;
		fn?.();
	};

	const launch = (idx: number): void => {
		const job = jobs[idx] as Job;
		const key = keyOf(job);
		const receipt = beginReceipt({ session: s.id, round, key });
		inFlight.set(idx, key);
		void call(s, round, job, requests[idx] as ImageRequest, receipt, deps)
			.then(
				(res) => {
					inFlight.delete(idx);
					outcomes[idx] = res.creditRefused ? undefined : res.outcome;
					if (res.creditRefused) {
						refused.push({ index: idx, receiptId: res.done.id });
						halted = true;
					} else if (fatalError === null) {
						readyToCompile.push([idx, res.outcome]);
					}
					if (res.overAllowance) {
						over.push({ index: idx, receipt: res.done });
						halted = true;
					}
					if (res.done.billedUsd === null) unknownHit = true;
				},
				(err) => {
					inFlight.delete(idx);
					if (fatalError === null) fatalError = { err };
					halted = true;
				},
			)
			.finally(() => {
				completions++;
				wake();
			});
	};

	const drainReady = (): void => {
		if (onOutcome === undefined || fatalError !== null) {
			readyToCompile.length = 0;
			return;
		}
		while (readyToCompile.length > 0 && fatalError === null) {
			const [idx, outcome] = readyToCompile.shift() as [number, Outcome];
			try {
				onOutcome(idx, outcome);
			} catch (err) {
				fatalError = { err };
				halted = true;
				readyToCompile.length = 0;
			}
		}
	};

	while (true) {
		let blockedOnDrain = false;
		if (!halted && !unknownHit && nextIndex < jobs.length && inFlight.size < MAX_BATCH) {
			const seenBeforeCredit = completions;
			let credit: Credit | null = null;
			try {
				credit = await deps.credit();
			} catch (err) {
				if (fatalError === null) fatalError = { err };
				halted = true;
			}
			if (credit !== null && !halted && !unknownHit && nextIndex < jobs.length) {
				const room = callsCovered(credit);
				if (room === 0) {
					halted = true;
					stopReason = "credit";
					creditAtStop = credit;
				} else {
					currentCap = Math.min(MAX_BATCH, room);
					const remaining = jobs.length - nextIndex;
					const slots = Math.min(currentCap - inFlight.size, remaining);
					if (slots <= 0) {
						blockedOnDrain = completions === seenBeforeCredit;
					} else {
						const candidateKeys = jobs.slice(nextIndex, nextIndex + slots).map(keyOf);
						if (!deps.ledger.admit([...inFlight.values(), ...candidateKeys])) {
							if (inFlight.size === 0) {
								const { billed, unknown, breaches, limitUsd } = deps.ledger;
								logEvent(s.id, {
									kind: "limit",
									at: now(),
									data: { round, keys: candidateKeys, billedUsd: billed, unknown, breaches, limitUsd },
								});
								halted = true;
								stopReason = "limit";
							} else {
								blockedOnDrain = completions === seenBeforeCredit;
							}
						} else {
							const wanted = Math.min(MAX_BATCH, remaining + inFlight.size);
							if (currentCap < wanted && (inFlight.size === 0 || currentCap !== lastNarrowedCap)) {
								logEvent(s.id, {
									kind: "credit-narrowed",
									at: now(),
									data: {
										round,
										availableUsd: credit.availableUsd,
										reservationUsd: RESERVATION_USD,
										calls: currentCap,
									},
								});
								lastNarrowedCap = currentCap;
							}
							for (let k = 0; k < slots; k++) launch(nextIndex++);
						}
					}
				}
			}
		} else if (!halted && unknownHit && inFlight.size === 0 && nextIndex < jobs.length) {
			let credit: Credit | null = null;
			try {
				credit = await deps.credit();
			} catch (err) {
				if (fatalError === null) fatalError = { err };
				halted = true;
			}
			if (credit !== null && !halted) {
				const room = callsCovered(credit);
				if (room === 0) {
					halted = true;
					stopReason = "credit";
					creditAtStop = credit;
				} else {
					const slots = Math.min(Math.min(MAX_BATCH, room), jobs.length - nextIndex);
					const keys = jobs.slice(nextIndex, nextIndex + slots).map(keyOf);
					const { billed, unknown, breaches, limitUsd } = deps.ledger;
					logEvent(s.id, {
						kind: "limit",
						at: now(),
						data: { round, keys, billedUsd: billed, unknown, breaches, limitUsd },
					});
					halted = true;
					stopReason = "limit";
				}
			}
		}

		// Compile any finished images only after newly admitted HTTP requests are already in flight.
		drainReady();

		if (inFlight.size === 0) {
			if (halted || nextIndex >= jobs.length) break;
			continue;
		}
		if (
			readyToCompile.length === 0 &&
			(blockedOnDrain || halted || unknownHit || nextIndex >= jobs.length || inFlight.size >= currentCap)
		) {
			await new Promise<void>((resolve) => {
				notifySettled = resolve;
			});
		}
	}

	drainReady();
	if (fatalError !== null) throw fatalError.err;
	if (over.length > 0) {
		over.sort((a, b) => a.index - b.index);
		for (const { receipt: r } of over) {
			logEvent(s.id, {
				kind: "over-allowance",
				at: now(),
				data: { round, receipt: r.id, key: r.key, billedUsd: r.billedUsd, allowanceUsd: r.allowanceUsd },
			});
		}
		return { outcomes, stopped: "ceiling", credit: null };
	}
	if (refused.length > 0) {
		refused.sort((a, b) => a.index - b.index);
		return {
			outcomes,
			stopped: "credit",
			credit: creditStop(
				s,
				round,
				await deps.credit(),
				refused.map((r) => r.receiptId),
			),
		};
	}
	if (stopReason === "credit") {
		return { outcomes, stopped: "credit", credit: creditStop(s, round, creditAtStop as Credit, []) };
	}
	return { outcomes, stopped: stopReason, credit: null };
}

export type CompileResult<T> = { ok: true; value: T } | { ok: false; error: string };

// Pure compilation without side effects, safe to run on arrival inside draw().
export function tryCompile<T>(outcome: Outcome, compile: (png: Uint8Array) => T): CompileResult<T> | null {
	if (outcome.png === null) return null;
	try {
		return { ok: true, value: compile(outcome.png) };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : String(e) };
	}
}

export function logCompileResult<T>(
	s: Session,
	round: number,
	outcome: Outcome,
	result: CompileResult<T> | null,
): T | null {
	if (result === null) return null;
	if (result.ok) return result.value;
	logEvent(s.id, { kind: "compile-failed", at: now(), data: { round, image: outcome.sha, error: result.error } });
	return null;
}

export const blobOf = (img: Rgba | null): string | null => (img === null ? null : putBlob(encodePng(img)));

export function begin(s: Session, kind: Page["kind"]): { next: Session; round: number; startedAt: string } {
	const next = structuredClone(s);
	const round = s.rounds.length + 1;
	const startedAt = now();
	logEvent(s.id, { kind: "round-start", at: startedAt, data: { round, page: kind } });
	return { next, round, startedAt };
}

// Page cell index -> the image that cell was cut from in this round (see CellSource).
export type Sources = ReadonlyMap<number, CellSource>;

export const NO_SOURCES: Sources = new Map();

// Sets the page and writes its page file (every round's cells can be replayed after
// s.page moves on), then logs page-ready.
export function finish(
	s: Session,
	round: number,
	startedAt: string,
	page: Page,
	stopped: Stopped,
	sources: Sources,
): RoundResult {
	for (const index of sources.keys()) {
		if (!page.cells.some((c) => c.index === index)) throw new Error(`source for cell ${index}, not on page ${page.id}`);
	}
	s.page = page;
	const readyAt = now();
	s.rounds.push({ n: round, pageId: page.id, startedAt, readyAt });
	const record: PageRecord = {
		id: page.id,
		kind: page.kind,
		round,
		startedAt,
		readyAt,
		cells: page.cells.map((c) => ({ ...c, source: sources.get(c.index) ?? null })),
	};
	writeAtomic(pageFile(s.id, page.id), new TextEncoder().encode(`${JSON.stringify(record, null, 2)}\n`));
	logEvent(s.id, { kind: "page-ready", at: readyAt, data: { pageId: page.id } });
	return { session: s, stopped };
}

export const pageId = (): string => crypto.randomUUID();

// The page a stopped round shows. limit and ceiling: the owner sets a new limit, nothing else.
// credit: the page says what the provider account holds and asks for credit to be added.
export function stopPage(stopped: Exclude<Stopped, null>, credit: CreditShort | null): Page {
	if (stopped !== "credit") return { id: pageId(), kind: "limit", cells: [] };
	if (credit === null) throw new Error("a credit stop without its credit reading");
	return { id: pageId(), kind: "credit", cells: [], credit };
}

export function known<T>(table: Record<string, T>, id: string, what: string): T {
	const v = table[id];
	if (v === undefined) throw new Error(`unregistered ${what} ${id}`);
	return v;
}

// A replacement or take is drawn in the sheet's layout with only its state's cell drawn, and that
// cell is cut. Anything drawn in another cell is not part of the cut (a figure in the wrong cell
// leaves the state empty; a part of the drawing that crossed into a neighbour is lost), so a
// stray-cells event names those cells and a drawn state is marked stray for the owner to judge.
export type StateCut = Omit<Cell, "status"> & { status: Cell["status"] | "stray" };
export type TargetCut = { cut: StateCut; strays: number[] };

export function cutTargetCellPure(png: Uint8Array, state: State, idea: Idea): TargetCut {
	const cells = compileGrid(png, SHEET.cols, SHEET.rows, idea.translucency === "violet");
	const target = cells[STATE_ORDER.indexOf(state)] as Cell;
	const strays = cells.filter((c) => c !== target && c.status !== "empty").map((c) => c.index);
	if (strays.length === 0) return { cut: target, strays };
	return { cut: target.img === null ? target : { ...target, status: "stray" }, strays };
}

export function logStrayCells(s: Session, round: number, image: string | null, state: State, strays: number[]): void {
	if (strays.length === 0) return;
	logEvent(s.id, { kind: "stray-cells", at: now(), data: { round, image, state, cells: strays } });
}

// Reuses a member's placed canvas blobs from the previous page when every state's cut SHA matches
// and every present state already has a placed blob on that page.
export function reusedPlacedBlobs(
	prevPage: Page | null,
	kind: "states" | "profiles",
	member: string,
	cuts: Partial<Record<State, string>>,
): Partial<Record<State, string>> | null {
	if (prevPage === null || prevPage.kind !== kind) return null;
	const out: Partial<Record<State, string>> = {};
	for (const st of STATE_ORDER) {
		const prev = prevPage.cells.find((c) => c.member === member && c.state === st);
		const cut = cuts[st] ?? null;
		if (prev === undefined || prev.cut !== cut) return null;
		if (cut !== null) {
			if (prev.blob === null) return null;
			out[st] = prev.blob;
		}
	}
	return out;
}

// What the state rounds and the profile rounds both ask of a session.

export const distinct = <T>(xs: T[], what: string): void => {
	if (new Set(xs).size !== xs.length) throw new Error(`duplicate ${what} in ${JSON.stringify(xs)}`);
};

export const markKey = (member: string, state: State): string => `${member}\u0000${state}`;
