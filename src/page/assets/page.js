// @ts-check
// The picking page's only script. Clicks collect into one Submission; Submit posts it and shows
// the drawing state. Every page polls GET /page and loads / when the page id changes, so the owner
// never returns to the terminal. Everything is read from data attributes.
(() => {
	/** @typedef {{ member: string | undefined, state: string | undefined }} CellRef */
	const POLL_MS = 2000;
	const DRAWING_TEXT = "Drawing the next page...";
	const RECONNECTING_TEXT = "The page server is not responding. This page reconnects by itself.";
	const UNREACHABLE_TEXT = "Could not reach the page server. It may be restarting: submit again in a moment.";
	const body = document.body;
	const pageId = body.dataset.pageId || null;
	const kind = body.dataset.kind;
	const takesKind = kind === "takes" || kind === "profile-takes";

	/** @type {Set<number>} */
	const picks = new Set();
	/** @type {Set<number>} */
	const confirmed = new Set();
	/** @type {Set<string | undefined>} */
	const vetoes = new Set();
	/** @type {Set<string | undefined>} */
	const removes = new Set();
	/** @type {Map<string, CellRef>} */
	const rerollCells = new Map();
	/** @type {Set<string | undefined>} */
	const reboard = new Set();
	/** @type {CellRef | null} */
	let takesFor = null;
	/** @type {number | null} */
	let chooseTake = null;
	let reroll = false;
	let stop = false;
	let switchStyle = false;
	let sending = false;

	/** @param {string} selector */
	const all = (selector) => /** @type {HTMLElement[]} */ (Array.from(document.querySelectorAll(selector)));
	/** @param {HTMLElement} el @param {boolean} on */
	const press = (el, on) => el.setAttribute("aria-pressed", on ? "true" : "false");
	/** @param {HTMLElement} el */
	const index = (el) => Number(el.dataset.index);
	/** @param {HTMLElement} el */
	const cellKey = (el) => `${el.dataset.member}\u0000${el.dataset.state}`;
	/** @template T @param {Set<T>} set @param {T} value */
	const toggleIn = (set, value) => (set.has(value) ? set.delete(value) : set.add(value));

	/** @param {string} text */
	function say(text) {
		const status = document.querySelector(".status");
		if (status) status.textContent = text;
	}

	function refresh() {
		for (const el of all('[data-action="pick"]')) {
			press(el, picks.has(index(el)));
			el.classList.toggle("picked", picks.has(index(el)));
		}
		for (const el of all('[data-action="keep"]')) {
			const on = confirmed.has(index(el)) && (!takesKind || chooseTake === index(el));
			press(el, on);
			const cell = el.closest("[data-cell]");
			if (cell && kind === "grid") cell.classList.toggle("picked", picks.has(index(el)));
		}
		for (const el of all('[data-action="choose"]')) press(el, chooseTake === index(el));
		if (takesKind) for (const el of all(".take")) el.classList.toggle("picked", chooseTake === index(el));
		for (const el of all('[data-action="veto"]')) press(el, vetoes.has(el.dataset.idea));
		for (const el of all('[data-action="remove"]')) press(el, removes.has(el.dataset.idea));
		for (const el of all('[data-action="reroll-cell"]')) press(el, rerollCells.has(cellKey(el)));
		for (const el of all('[data-action="takes"]')) {
			press(el, takesFor !== null && takesFor.member === el.dataset.member && takesFor.state === el.dataset.state);
		}
		for (const el of all('[data-action="reboard"]')) press(el, reboard.has(el.dataset.member));
		for (const el of all('[data-action="reroll"]')) press(el, reroll);
		for (const el of all('[data-action="stop"]')) press(el, stop);
		for (const el of all('[data-action="switch"]')) press(el, switchStyle);
	}

	/** @param {number} n */
	function keepAsOne(n) {
		if (kind === "grid") {
			if (confirmed.has(n)) {
				confirmed.delete(n);
				picks.delete(n);
			} else {
				confirmed.add(n);
				picks.add(n);
			}
		} else if (takesKind) {
			const on = chooseTake === n && confirmed.has(n);
			confirmed.clear();
			chooseTake = on ? null : n;
			if (!on) confirmed.add(n);
		} else {
			toggleIn(confirmed, n);
		}
	}

	/** @type {Record<string, (el: HTMLElement) => void>} */
	const actions = {
		pick: (el) => toggleIn(picks, index(el)),
		keep: (el) => keepAsOne(index(el)),
		choose: (el) => {
			const n = index(el);
			chooseTake = chooseTake === n && !confirmed.has(n) ? null : n;
			confirmed.clear();
		},
		veto: (el) => {
			toggleIn(vetoes, el.dataset.idea);
			removes.delete(el.dataset.idea);
		},
		remove: (el) => {
			toggleIn(removes, el.dataset.idea);
			vetoes.delete(el.dataset.idea);
		},
		"reroll-cell": (el) => {
			const key = cellKey(el);
			if (rerollCells.has(key)) rerollCells.delete(key);
			else rerollCells.set(key, { member: el.dataset.member, state: el.dataset.state });
			reboard.delete(el.dataset.member);
			takesFor = null;
		},
		// A whole board again replaces that member's own cell rerolls.
		reboard: (el) => {
			const member = el.dataset.member;
			toggleIn(reboard, member);
			if (reboard.has(member)) {
				for (const [key, ref] of rerollCells) if (ref.member === member) rerollCells.delete(key);
			}
			takesFor = null;
		},
		takes: (el) => {
			const same = takesFor !== null && takesFor.member === el.dataset.member && takesFor.state === el.dataset.state;
			takesFor = same ? null : { member: el.dataset.member, state: el.dataset.state };
			rerollCells.clear();
			reboard.clear();
		},
		reroll: () => {
			reroll = !reroll;
		},
		stop: () => {
			stop = !stop;
		},
		switch: () => {
			switchStyle = !switchStyle;
		},
		submit: () => send(),
	};

	// null when the field is absent or blank; undefined when it holds something unusable.
	/**
	 * @param {string} name
	 * @param {(n: number) => boolean} valid
	 * @returns {number | null | undefined}
	 */
	function numberField(name, valid) {
		const input = /** @type {HTMLInputElement | null} */ (document.querySelector(`input[name="${name}"]`));
		if (!input || input.value.trim() === "") return null;
		const n = Number(input.value);
		return valid(n) ? n : undefined;
	}

	function showDrawing() {
		body.dataset.kind = "drawing";
		const main = document.querySelector("main");
		if (main) main.innerHTML = `<p class="drawing">${DRAWING_TEXT}</p>`;
		say("");
	}

	function send() {
		if (sending || pageId === null) return;
		const count = numberField("count", (n) => Number.isInteger(n) && n >= 1);
		if (count === undefined) return say("Count must be a whole number of at least 1.");
		const limitUsd = numberField("limit", (n) => Number.isFinite(n) && n > 0);
		if (limitUsd === undefined) return say("The limit must be a positive amount.");
		if (kind === "limit" && limitUsd === null) return say("Enter the new limit first.");
		/** @type {Record<string, string>} */
		const constraintEdits = {};
		for (const el of all("[data-constraint]")) {
			const input = /** @type {HTMLInputElement} */ (el);
			if (input.value !== input.defaultValue) constraintEdits[String(input.dataset.constraint)] = input.value;
		}
		/** @param {number} a @param {number} b */
		const byNumber = (a, b) => a - b;
		const submission = {
			pageId,
			picks: Array.from(picks).sort(byNumber),
			confirmed: Array.from(confirmed).sort(byNumber),
			vetoes: Array.from(vetoes),
			removes: Array.from(removes),
			reroll,
			rerollCells: Array.from(rerollCells.values()),
			takesFor,
			chooseTake,
			switchStyle,
			stop,
			count,
			constraintEdits,
			limitUsd,
			reboard: Array.from(reboard),
		};
		sending = true;
		say("Sending...");
		fetch("/submit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(submission),
		})
			.then((res) => {
				// 409: this page was already submitted (another tab, or a repeat); the server keeps the first.
				if (res.ok || res.status === 409) return showDrawing();
				return res.text().then((text) => {
					sending = false;
					say(`The page server refused the submission: ${text}`);
				});
			})
			.catch(() => {
				sending = false;
				say(UNREACHABLE_TEXT);
			});
	}

	document.addEventListener("click", (event) => {
		const target = /** @type {Element | null} */ (event.target);
		const el = /** @type {HTMLElement | null} */ (target?.closest ? target.closest("[data-action]") : null);
		if (!el || body.dataset.kind === "drawing") return;
		const act = actions[String(el.dataset.action)];
		if (!act) return;
		act(el);
		refresh();
	});

	// Hard pixels are for pixel art shown larger than it is drawn. A smooth style is cut at about the
	// box size or above, and a nearest-neighbour downscale stair-steps its edges, so only magnified
	// images are pixelated. Each image is contained in its width x height box.
	/** @param {Element} el */
	function markScale(el) {
		if (!(el instanceof window.HTMLImageElement)) return;
		if (!el.naturalWidth || !el.naturalHeight) return;
		const scale = Math.min(el.width / el.naturalWidth, el.height / el.naturalHeight);
		el.classList.toggle("upscaled", scale > 1);
	}
	// load does not bubble, so listen while it travels down.
	document.addEventListener(
		"load",
		(event) => {
			if (event.target instanceof Element) markScale(event.target);
		},
		true,
	);
	for (const el of all("img")) markScale(el);

	// The server ends at the harness's two-hour background limit and is started again at once, so a
	// failed poll is expected now and then. The page keeps polling and says so; it never reloads.
	let failedPolls = 0;
	function poll() {
		fetch("/page", { cache: "no-store" })
			.then((res) => (res.ok ? res.json() : null))
			.then((data) => {
				if (failedPolls > 0) clearNotice();
				failedPolls = 0;
				if (data && (data.pageId ?? null) !== pageId) {
					window.location.assign("/");
					return;
				}
				setTimeout(poll, POLL_MS);
			})
			.catch(() => {
				failedPolls++;
				if (failedPolls === 2 && statusText() === "") say(RECONNECTING_TEXT);
				setTimeout(poll, POLL_MS);
			});
	}

	function statusText() {
		return document.querySelector(".status")?.textContent ?? "";
	}

	function clearNotice() {
		if (statusText() === RECONNECTING_TEXT) say("");
	}

	refresh();
	setTimeout(poll, POLL_MS);
	body.dataset.ready = "1";
})();
