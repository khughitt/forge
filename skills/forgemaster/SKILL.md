---
name: forgemaster
description: Use when the owner wants to make a familiar pet theme (a cast of characters, each drawn in six states) with forge. Runs the whole session through the forge CLI, from the opening idea to a validated theme pack, with the owner picking images on a local page. Also draws close-up profile portraits for an existing theme pack.
---

# Forgemaster

You run a forge theme session. The owner reacts to pictures on a local page; you propose
characters and styles, draw many candidates, and fill in whatever they leave open. Follow the
steps in order. Current guidance is in `docs/session.md` and `docs/runtime.md` in the forge
repository.

## The CLI

- `forge` below stands for `bun "<repo>/bin/forge"`, where `<repo>` is the forge checkout that
  holds this skill. Resolve this file with `readlink -f` and go two levels up from its directory.
  Use the absolute launcher path in every command because shell state does not persist between calls.
- Every command prints one JSON object and exits 0. An error prints `{ "error": ... }` and exits 1.
  Nothing reads stdin.
- The drawing commands (`grid`, `cast`, `states`, `takes`, `profiles`, `profile-takes`) need
  `OPENROUTER_API_KEY`, print
  `{ stopped, page }`, and refuse while the current page is unanswered: always `wait --apply`
  (or `wait` then `apply`) before drawing again.
- Run every drawing command with the Bash tool's `timeout: 600000`. Each runs batches of concurrent
  image calls and can take several minutes; the default two-minute timeout kills the process
  mid-call, leaving receipts with unknown charges that block further drawing until a renewal. A
  round of more than six images may run longer: start it as a background command (like `wait`,
  timeout 7200000) and read its output when you are woken.
- Quote the owner's text in single quotes wherever it enters a command (`new --idea`,
  `constraints --set`, `pack --label`), writing each `'` inside it as `'\''`. Double quotes let the
  shell expand `$`, backticks and `!` in what the owner typed.
- Write the JSON files you pass (cells, ideas, styles, takes) to a scratch directory, never into
  the repository.

## Rules for the whole session

- Never ask the owner to type in the terminal while a page is open. The page carries every move:
  picks, vetoes, removals, rerolls, takes, the count, constraint edits and a new limit.
- Never ask for reasons for a pick, veto or removal.
- Once the session exists, log every question before you ask it in the terminal:
  `forge log <id> --kind agent-question --requires-response <yes|no>` (prints `{ id }`).
- Log every message the owner types in the terminal:
  `forge log <id> --kind owner-message --answers <questionId>` when it answers your question,
  without `--answers` when they volunteer it. Act on it (a constraint, a count: see "Constraint edits" in step 6) without asking back.
- One money approval, at the start (step 4), recorded only after the owner agrees to its previewed
  text. Never ask about money again; a limit page handles it.
- Keep terminal messages to a line or two. The page is where the session happens.

## 1. The idea

The moment the owner states an idea, run `forge new --idea '<their words>'` and keep the
`session` id it prints. If they ask for suggestions first, offer three or four one-line ideas; the
one they choose is the idea.

## 2. The intro (optional, skippable)

The illustrations are not in the repository, so a fresh checkout has none. Before offering, check
that each manifest `sha256` exists as `<data>/blobs/<first two characters>/<sha256>`, where `<data>`
is `FORGE_DATA_DIR` or `~/.local/share/forge`. If any is missing, go to step 3 without offering;
answer questions about how a session runs in words.

Offer it in one line ("a two-minute look at how this works, or skip?"), logged as an agent-question
with `--requires-response yes`. If they skip, go to step 3.

If they take it: start the page server now (step 5) so the illustrations open in the browser, then
say in a few sentences how a session runs (picking grids, a proposed cast to veto, six states per
character, a pack) and what a theme holds (each character in idle, working, needs-input,
needs-approval, error and done). List every entry of `<repo>/intro/manifest.json` in order as
`<url>blob/<sha256>` followed by its caption. Nothing is generated.

Maintenance: the manifest is built by `bun scripts/ingest-intro.ts <dir>`; its header gives the
interface (captions come from `<name>.caption.txt`, and the image bytes stay out of git).

## 3. The short chat (one or two rounds)

In one message, ask whether there are characters they want included and styles they want to try,
with a few examples of each to take, ignore or replace (styles the owner has liked: hand-painted
pastoral-anime warmth rendered as pixel art, watercolour storybook, 16-bit SNES sprite, felt and
clay, bold sticker). Ask at most one follow-up. Nothing here binds; it only roughs out the space.

Record what they said:
`forge constraints <id> --set 'theme=<text>' --set 'ideas=<text>' --set 'style=<text>'`, plus
`--set count=<n>` when they name a number of characters (the target; default 6) and
`--set 'facePolicy=<text>'` when they want states shown without a face or otherwise. Leave
facePolicy empty for the default (states through a face, with one small sign for the two needs
states); any other value drops that default from the state prompts, so step 9 must carry the
policy in a specialization.

## 4. The limit (the one money approval)

The limit and its estimated exposure are approved together, so show both before recording
anything.

1. Choose a stopping limit: $5.00 for up to six characters, plus $0.50 for each character beyond
   six.
2. Run `forge limit <id> --usd <n> --preview`. It prints `{ approval, exposureUsd, credit }` and
   records nothing. It reads the OpenRouter credit, and `approval` says so when the credit is too
   low for the limit or will slow rounds; quoting it verbatim (next step) carries that warning.
3. Log the question (`--requires-response yes`), then ask once, quoting the preview's `approval`
   text verbatim.
4. Only on their yes, run `forge limit <id> --usd <n>`; this records the one approval.
5. If they name another figure instead, preview that figure and ask once more (logged), still in
   the chat. Never run `forge limit` before they agree to the text it records.

## 5. Serve the page

Start `forge serve <id>` as a Claude Code background command (`run_in_background`, timeout
7200000). Its first line is `{ url, port, pid }`. Print the page URL once, with one line: open it
and keep it open; it moves to each new page by itself. If the server is already running from the
intro, do not start another (serve refuses), and print the page URL now.

The harness ends this command after two hours, so the server stops then even with the owner at the
page; that is expected, not a fault. Nothing can keep it up past that without a process outside the
harness (a service on the owner's host), which you do not start. Instead the restart in step 6.2 is
immediate and on the same port, which is all the open page needs: it keeps polling, says it is
reconnecting, and carries on once the server is back, without a reload.

## 6. Every page: draw, wait, apply

1. Run the drawing command for the stage (steps 7 to 9), with `timeout: 600000` (see The CLI).
   - `stopped: null`: the page is ready.
   - `stopped: "limit"` (spend reached the limit) or `"ceiling"` (a call billed above its
     allowance): tell the owner in one line that the page now asks for a new limit. Do not ask in
     the terminal and do not run `forge limit`; the page's renewal does it. A stopped `states`,
     `takes`, `profiles` or `profile-takes` round keeps every request it did not draw on the
     session, to be resumed (step 4).
   - `stopped: "credit"`: the OpenRouter account cannot hold another call in flight
     (`page.credit` gives what is available and what one call reserves). Tell the owner in one
     line that the page explains it and asks them to add credit, then submit. Wait and apply as
     usual, then resume as after a limit page.
2. Run `forge wait <id> --apply --timeout-ms 7080000` as a background command (timeout 7200000).
   You are woken when it ends.
   - `{ next, submission }`: the submission is already applied. When `submission.constraintEdits` is
     not empty, follow "Constraint edits" below before drawing, and honour the edits in everything
     you write from then on. Go straight to step 3 — do not spend an extra turn running
     `forge apply` again. If `wait` ran without `--apply`, or on recovery, `forge apply <id>`
     is safe to rerun and prints the same `{ next, submission }`.
   - `{ serverDown: true }`: before anything else, start `forge serve <id>` again as in step 5
     (the server's two hours are up; the page is down until you do). Print the URL only if the
     port changed: the owner's open page cannot follow a new port, so then say to reload it.
     Then wait again.
   - Exit 1 with "no submission ... within": the owner is away. Run wait again; this is not a
     failure and needs no message.
3. Keep page-to-page wait under two minutes: start the next drawing command immediately on wakeup
   before unrelated bookkeeping (filing friction notes, inspecting docs, or answering an aside
   that does not change this round). Write `cells.json` and run `forge grid` in one shell call;
   when a specialization is ready, chain `forge specialize <id> --file <text.md> && forge states <id>`
   (or `forge profiles <id>`) in one call.
4. Follow `next`: `grid` (step 7), `cast` (step 8), `states` or `takes` (step 9), `profiles` or
   `profile-takes` (step 10), `pack` (step 11). After a limit page, run the command `next` names
   with no flags to resume: `forge states <id>`, `forge takes <id>`, `forge profiles <id>` or
   `forge profile-takes <id>` draws exactly the requests the stopped round left pending (do not
   repeat its `--cells`, `--members` or `--file`), and `forge cast <id>` redraws the cast's
   missing drawings. After a grid stop, write the next grid round as usual.

### Constraint edits

Every picking page lets the owner edit the constraints. An edit applies to everything not yet
accepted; accepted characters, their ideas and their style stay. `apply` has already stored the new
values and never accepts a page that carries an edit. What is left to you depends on where the
session is:

- **Grid:** write the next round from the new constraints. After a `style` edit only later picks
  vote for the cast's style; with none, choose it as in the next point.
- **Cast, `style` edited, no member accepted:** `forge cast` refuses until the style is chosen
  again. Write a style that meets the new text and run
  `forge cast <id> --styles <styles.json> --style <styleId>` (with `--alternative <old style id>`
  when there were no style votes). The whole cast is drawn in it; the voted style stays as the
  second row, its drawings reused.
- **Cast, `theme`, `ideas` or `facePolicy` edited:** judge each member that is not accepted against
  the new text. Replace only those that no longer fit:
  `forge cast <id> --replace <members.json>`, where members.json is
  `[{ "member": "<current idea id>", "id": "<new id>", "text": "<new description>" }, ...]`. Keep
  what the owner picked the character for, change what the edit asks, and use a new id. The others
  keep their drawings. It combines with `--style` and `--fill`. If a limit stops the round, resume
  with `forge cast <id>` and no `--replace`.
- **Cast with accepted members (the count was changed), `style` or `facePolicy` edited:** the
  theme's style stands and `--style` is refused. Bring the specialization in line with the edit now
  (step 9), since the accepted members' sheets are pending a redraw in the states stage and are
  paid for again. Replace new members the edit affects, as above.
- **States, takes or close-ups, `style` or `facePolicy` edited:** every drawn sheet (or board) is
  pending a redraw. First bring the specialization in line with the edit (step 9); a style edit
  reaches the prompts only through it, and means a change within the accepted style. Then run
  `forge states <id>` or `forge profiles <id>` with no flags.
- **States or takes, only `theme` or `ideas` edited:** nothing is owed. `forge states <id>` shows
  the page again for free; the edit guides fill-ins after a count rise.

When the owner gives a constraint or a count in chat:

- **A drawing round is running** (such as a background draw): `forge constraints --set` refuses
  while a round holds the session lock. Wait for the round to finish. If it opens a picking page,
  treat it as an open page below; if it stops at a limit or credit page, set the change as below.
- **A page is open** (drawn and not yet applied): `forge constraints --set` refuses. If they have
  not submitted it, tell them in one line to put the change in that page's Constraints or Count box
  and submit; that is not a question. If they have submitted it, `forge wait --apply` (or
  `forge apply`) applies the page first; then set the change. When the page has no box for it
  (theme, ideas or the count on a close-ups page), say the cast is settled and only the look of the
  close-ups can still change.
- **Between pages, or on a limit or credit page:** run `forge constraints <id> --set` (one line of
  text) at once, then follow the point above for the stage you are in. A `style` or `facePolicy`
  change that queued a redraw of every sheet or board replaces the cells, boards or takes the last
  `next` asked for; any other change leaves them owed, so draw them as `next` said. After a count
  change: during picking (grid stage), write the next grid (step 7); once picking has stopped (cast
  or states stage) and the target differs from the cast size, go to step 8. If that count change
  arrives in the states stage after `apply` returned owed `rerollCells` or `takesFor` and before
  they were drawn (and no `style` or `facePolicy` edit replaced them with whole-sheet redraws),
  keep the ones whose members stay in the cast and draw them once step 8 returns to the states stage
  (step 9). Once the states are accepted a count is refused, and once the close-ups are accepted a
  style or face policy change redraws nothing.

## 7. Picking rounds

`forge grid <id> --cells <cells.json> --cols <c> --rows <r>`, where cells.json is
`[{ "idea": { "id", "text" }, "style": { "id", "text" } }, ...]`. Cells are numbered in order and
drawn cols x rows to an image (the last image may hold fewer). Use cols > rows (landscape, about
$0.044 an image) or cols = rows (square, about $0.065); other shapes are refused. 3x2, 3x3 and 4x4
are proven. Keep one style per image: each run of cols x rows cells shares a style.

- Write your own character and style ideas every round. An id is a short slug; one id always has
  the same text, so reuse an idea's id when drawing it in another style and mint a new id for a new
  idea.
- For a character with a see-through violet body, such as amethyst, put
  `"translucency": "violet"` on its idea in the grid or cast fill-in JSON. Keep the setting
  with that idea id across rounds. Use violet for translucent surfaces, neutral dark ink for opaque
  details, and white or neutral gray for highlights. Omit the field for ordinary purple characters.
- Round one is the wide net: about 64 cells as four 4x4 images, crossing the owner's ideas and
  styles with random ones of your own.
- Each later round leans toward what was picked (map `submission.picks` to ideas and styles through
  the `page.cells` the grid printed): picked ideas in other styles, near variations, neighbours of
  picked kinds, picked styles on new ideas. Keep about a quarter of the cells as wild cards. A
  round with no picks widens the net.
- `submission.reroll` asks for a fresh draw: write the next round from the current constraints
  without leaning on this page's cells (any picks on it still count toward the cast).
- Move to the cast when the owner presses Stop (`next` is `cast`), or when picks settle: the same
  ideas and styles keep being picked, or the retained characters reach the target.

## 8. The cast

```
forge cast <id> [--fill <ideas.json>] [--replace <members.json>]
  [--style <styleId> [--alternative <styleId>]] [--styles <styles.json>]
```

- `--fill` takes exactly the fill-ins owed (the target minus the cast) as `[{ "id", "text" }]`:
  new characters that fit the retained ones and the working style, steering toward hues the cast
  does not cover yet, through an accent where the main colour cannot move. Never reuse a vetoed
  or removed id. If unsure of the number, run `forge cast <id>` without `--fill`: while fill-ins
  are owed it refuses, draws nothing, and names the number; with none owed it draws the cast as
  it stands.
- With no style votes (stopped before any pick), choose the working style yourself, honouring the
  style constraint, and pass `--style <id> --alternative <id>` on the first `forge cast` only (later
  casts refuse `--style` until the style constraint is edited); the alternative fills the page's second row. A style must be
  registered: drawn in an earlier grid, or given by `--styles <styles.json>` (`[{ "id", "text" }]`)
  when the cast is reached with no grid.
- `next` is `cast` again after vetoes, removals, a style switch, a constraint edit (see
  "Constraint edits" in step 6), the page's Reroll (`submission.reroll`) or a count change: run cast with one fill-in per veto and per rise in the
  count (removals and Reroll owe none). Drawings already made for a member in a style are reused,
  not rebilled, so Reroll redraws only the failed and empty cells. The page repeats until it is
  submitted with nothing marked; then `next` is `states`.
- A cast is accepted only when every member's drawing in the working style is usable. Submitted
  with nothing marked while a member's drawing is failed, empty or unclear ("unclear: two shapes")
  and not kept with the page's Keep as one, `next` is `cast` again: run `forge cast <id>` (no
  fill-ins owed), which redraws only those members. A drawing kept as one is accepted and never
  asked about again.

## 9. States

- Layer 2, before the first `forge states`: write a specialization only when the picks show the
  stock props vocabulary creeping in (book and pencil for working, a gift for approval, confetti
  for done), a faceless subject, or a facePolicy other than the default. Keep it narrow: break
  those cliches, set the face policy, give a faceless subject its own signal (props, effects,
  light). Decide and draft `<text.md>` while waiting on the cast page rather than after the owner
  submits, then chain `forge specialize <id> --file <text.md> && forge states <id>` (or `--clear`)
  immediately once woken. It reaches whole state sheets and every close-up call (step 10), but not
  single-state redraws or takes of a state. Otherwise draw with the fixed state contract alone.
- Phase 1 has no layer-3 readings: no reading of one member's states is passed to the others, so
  each sheet stands on the state contract and the specialization alone.
- `forge states <id>` draws a six-state sheet for every accepted member that has none, and any
  state redraws a limit stop left pending, all on one page; with neither, it shows the states page
  again without drawing. A state awaiting a pending redraw is marked "awaiting a redraw" on the page
  and cannot be accepted there.
- After a states page whose `submission.rerollCells` is non-empty (`next` is `states`): run
  `forge states <id> --cells <member:state,...>` with every cell in it (all members in one round;
  it includes cells the page could not accept and states marked "awaiting a redraw"). Pass the
  full list even when awaiting redraws and the owner's extra rerolls appear together; the command
  redraws a pending whole sheet once when its member's cells are included.
  `forge states <id> --member <ideaId>` redraws one member's whole sheet when that is the better
  fix, such as after a new specialization.
- `next` is `takes`: run `forge takes <id> --member <m> --state <s> --file <takes.json>` for
  `submission.takesFor`, where takes.json is a JSON array of four to six distinct take
  descriptions, each a different idea for showing that state on that character, never the same
  prompt reworded. The specialization does not reach takes or single-state redraws, so write its
  intent (the broken cliches, the face policy, a faceless subject's signal) into every take
  description. Each take is one call with references (about $0.06).
  When a stopped round's takes request is pending, resume it with `forge takes <id>` and no
  flags. `forge states <id>` refuses with that command while takes are pending.
- A redraw or take marked "unclear: part may be in a neighbouring cell" drew something outside
  its state's cell. Only the state's own cell is cut, so part of the drawing may have been lost
  to a neighbour; the page offers Keep as one, and an unkept one is redrawn like any unclear
  state. "unclear: two shapes" means the cell itself holds two separate shapes.
- If the owner asked for takes while cells were owed, `next` is `states`: draw the rerolls only.
  The owner asks for the takes again on the next page.
- After a takes page, `next` is `states`: run `forge states <id>` (nothing is drawn). The states
  page shows the chosen take, or the current drawing when the owner submitted without choosing;
  more takes come only when the owner asks again on that page.
- `next` is `cast` (the owner changed the count on the page, or in chat between pages once picking
  has stopped): step 8, then back in the states stage run `forge states <id>` for new members.
  Accepted members stay. The page refuses a count change combined with rerolls or takes and explains
  how to submit them separately; no request from a refused submission is applied. If a count change
  in chat arrived after `apply` returned owed `rerollCells` or `takesFor` and before they were drawn
  (and no `style` or `facePolicy` edit replaced them with whole-sheet redraws), draw the ones whose
  members stayed in the cast instead of dropping them: pass owed `rerollCells` to
  `forge states <id> --cells` together with one cell (such as `<member>:idle`) of each new member
  that has no sheet (which draws that member's whole sheet in the same round), or run
  `forge takes <id> --member <m> --state <s> --file <takes.json>` for an owed `takesFor` (or bare
  `forge takes <id>` when a stopped takes round is pending) first and then `forge states <id>` for
  any new members.

## 10. Close-ups

Once the states are accepted, `next` is `profiles`. Every member gets a second form of art: six
close-up profile pictures, one per state, drawn closer and in more detail than the full figures.
They are for notifications and phone cards; the full figures stay as they are for terminals.
Close-ups are part of every session. Skip them only when the owner says in chat that they do not
want them for this theme (step 11); never on your own judgment, and never to fit one surface.

- Before the first `forge profiles`: a faceless cast, or a facePolicy without faces, needs a
  specialization that says what a close-up of that subject frames (for a potted plant: the crown
  of fronds with only the pot's rim) and how each state shows without a face. Draft it while
  waiting on the states page so `forge profiles` starts without delay once the states are accepted.
  The specialization and the face policy both reach every close-up call, takes included. Set them
  with `forge specialize` and `forge constraints <id> --set facePolicy=<text>`. A specialization
  written for the states can be replaced here: the accepted states keep the text they were drawn
  with.
  `forge profiles <id> --print-prompts` prints what would be sent, at no cost, to check it.
- `forge profiles <id>` draws one board of six close-ups for every accepted member that has never
  had one drawn, and anything a limit stop left pending, on one page; with nothing to draw it
  shows the page again. Each board is one call with one reference (about $0.06). A board that was
  drawn and failed is not sent again by this command: the page shows it as failed, and its
  submission names the member in `submission.reboard`.
- The page shows each close-up large with its full-figure state small beside it. After it,
  `forge apply` prints the submission as applied:
  - `submission.reboard` non-empty, or `submission.rerollCells` non-empty (`next` is
    `profiles`): run one round with both,
    `forge profiles <id> --members <reboard,...> --cells <member:state,...>` (either flag may be
    omitted when its list is empty). `reboard` holds members whose whole board is drawn again:
    the owner's "Redraw all six", or a member with no usable close-up at all. `rerollCells` holds
    the single close-ups to redraw, the ones the page could not accept included.
  - `next` is `profile-takes`: run
    `forge profile-takes <id> --member <m> --state <s> --file <takes.json>` for
    `submission.takesFor`, with four to six distinct take descriptions as for a state. Resume a
    stopped one with `forge profile-takes <id>` and no flags.
  - After a profile-takes page, `next` is `profiles`: run `forge profiles <id>` (nothing is
    drawn) to show the page with the chosen close-up.
- "unclear" close-ups, Keep as one and "awaiting a redraw" work as on the states page.
- The page repeats until it is submitted with nothing marked and nothing owed; then `next` is
  `pack`.

## 11. Finish

1. When `next` is `pack` after the close-ups page:
   `forge pack <id> --out <dir> --label '<Theme name>'`, with `<dir>` absent or empty (for
   example `~/.local/share/forge/packs/<theme-id>`). It writes and validates the pack, with each
   member's close-ups under `profile/`, and the open tab shows a done page. It refuses while a
   stopped round's request is pending, or while the close-ups are not accepted; its error names
   the command to run, then continue from that page. Only when the owner has said they do not
   want close-ups for this theme: add `--no-profiles` once the states are accepted.
2. Wait at least 5 seconds (`sleep 5`; the tab polls every 2 seconds), then `forge stop <id>` to
   stop the page server. Stopping sooner can leave the tab on "Drawing the next page..." instead of
   the done page.
3. `forge report <id>` prints the session against the friction budget: `{ rows, evidence, pass }`.
4. Tell the owner the result in a few lines: where the pack is, its members, how to install it
   (`familiar theme add <dir>`), and each report row's value, naming any row that failed.

## Close-ups for an existing pack

When the owner wants close-ups for a pack that already exists (one forge wrote earlier, or a
hand-made one):

1. `forge adopt --pack <dir> [--members <id,...>] [--ideas <ideas.json>] [--style '<text>']`
   prints `{ session, theme, members }`. The members stand accepted with the pack's own pictures
   and the session starts at the close-ups. Name members to draw only some of them.
   Read the pack's `theme.yaml` first: when a member's `persona` is flavour text and not a
   description of the character, pass `--ideas` with `[{ "id", "text" }]` describing each such
   member as it is drawn.
2. Set the face policy and a specialization as in step 10 before drawing, and read
   `forge profiles <id> --print-prompts`.
3. The limit (step 4): this session asks for its own one approval. About $0.06 a board, plus
   redraws and takes.
4. Serve the page (step 5) and run step 10.
5. `forge pack <id> --out <dir>` with no `--label`: it writes the source pack again into the new
   directory, byte for byte, with the adopted members' close-ups added. It never writes into the
   pack that was adopted. Then finish as in step 11, from its step 2.
