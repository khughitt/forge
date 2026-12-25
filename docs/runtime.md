# Runtime and maintenance

Type: guide; document types 1. This guide covers forge's current architecture,
operating invariants and contributor checks. Read [the session guide](session.md)
for the owner workflow and [the skill](../skills/forgemaster/SKILL.md) for exact agent
procedures. Linked TypeScript definitions describe internal shapes; this guide does
not declare a separate storage format or protocol version.

## Runtime boundaries

The forgemaster runs [bin/forge](../bin/forge), the Bun launcher declared in the
package manifest. It dispatches to command groups under [src/cli](../src/cli).
The CLI prints one JSON result and exits 0, or an error object and exits 1.
Runtime errors also write a stack to stderr. Serve prints its initial URL/port/PID and stays running.
Commands do not read stdin. The agent supplies idea/style JSON and take descriptions;
forge draws, records choices and writes packs. It is not an autonomous web app.

The [session model](../src/session/model.ts) holds the target, registered ideas/styles,
picks, members (each with its full-figure states and its close-up profile pictures),
current page, applied outcomes and pending redraw requests. Pure
[cast rules](../src/session/cast.ts) determine transitions. A pick keeps an idea and
votes for its style. The most-voted style wins; ties use the most recent pick.
Without votes the agent chooses. Veto replaces; remove shrinks the target.

The [page server](../src/page/serve.ts) binds to 127.0.0.1 and serves images from the
blob store. It accepts only `127.0.0.1:<port>` and `localhost:<port>` as Host values.
It writes each submission once, and duplicate submissions conflict. Apply persists
the result and next stage, so repeating it does not repeat the choice. Drawing
refuses unanswered pages.

Default server inactivity and CLI wait timeouts are two hours. Claude Code ends a background
command, the page server included, after at most two hours of wall time, so the server goes down
then whether or not the owner is at the page. Forge does not work around that: the skill restarts
the server on the same port the moment `wait` returns `serverDown`, and the page keeps polling,
shows a notice after two failed polls, and resumes without a reload. A page opened or submitted
in the seconds between is refused. Keeping the server up through that gap would take a process
outside the harness, a host change the owner must approve. Browser `GET /page` polls leave the server's idle deadline unchanged. Other requests with an allowed
Host, including submissions, reset the deadline. [Wait](../src/page/wait.ts) polls
submissions, returns `serverDown` once the session is free to restart, and with `--apply`
applies the submission before returning `{ next, submission }`.

[Server startup](../src/page/server-process.ts) takes an exclusive per-session
file lock. The PID record includes the Linux boot ID and process start time. Stop
checks them and signals through a Linux process descriptor, which pins the target
through PID reuse. Stop waits for the session lock to be released or a replacement
server to take over. A record containing only a PID is treated as stale.

Claude Code's background-command wakeup drives the current session. Codex support,
first-character reading selection and adaptive weighting remain intended work. Stored picks/ingredients support later adaptation;
the present weighting is the agent's judgment. The first owner pilot missed some
friction goals; a second is owed.

## Storage and recovery

[Path resolution](../src/paths.ts) uses FORGE_DATA_DIR, otherwise the user's home
under .local/share/forge. No generated image bytes belong in the repository.

| Relative location under the data directory | Purpose/source |
| --- | --- |
| blobs/first-two-digest-characters/digest | [SHA-256 content store](../src/store/cas.ts); reads verify bytes against the digest. |
| records/images.jsonl | [Image provenance](../src/store/records.ts): prompt, frozen request, bill, receipt and ingredients. |
| sessions/id/session.json | Atomic current session state; source types define its fields. |
| sessions/id/pages/pageId.json | Archived page/cell provenance after the current page moves on. |
| sessions/id/submissions/pageId.json | Owner submission, written exclusively. |
| sessions/id/events.jsonl | [Interaction/report events](../src/session/log.ts). |
| sessions/id/receipts.jsonl and approvals.jsonl | Durable call receipts and limit renewals. |
| sessions/id/server.pid and server.port | Page-server process identity and bound port. |
| sessions/id/server.lock | Stable file for the page server's exclusive lock. |
| sessions/id/round.lock | Stable file for a running drawing round's exclusive lock. |
| prices.json | Observed per-key price highs. |

A stopped states, takes, profiles or profile-takes round keeps pending requests on the
session. Resume with the same command and no flags; pack refuses while work is pending.
Sent requests retain receipts, and a resumed round of sheets, boards or single cells sends
only what was never sent. A stopped takes request (of a state or a close-up) may
redraw/rebill its whole batch on resume. Do not edit away pending receipts or delete data
to unblock drawing.

A style or face policy edit, from a page or `forge constraints --set`, is stored as such
a pending request: every accepted member's drawn sheet (or drawn board, once the states
are accepted), in place of any other request. The member keeps its old drawings until
the redraw returns. While nobody is accepted, a style edit also sets `styleEditedAt`,
the number of picks made before it: only later picks settle the working style, and with
none `forge cast` refuses until `--style` names one. `forge constraints --set` refuses
while a drawing round is running or while a page with its own constraint list is unapplied,
and refuses a count once the states are accepted. `editConstraints` in
[cast.ts](../src/session/cast.ts) holds these rules. `target` is the only place
the count is held; the text constraints are theme, style, facePolicy and ideas.

A session file written before close-up profiles lacks their fields. Loading completes it
once: its states count as accepted exactly when its current page is a states page whose
recorded outcome is `pack`, so such a session continues at the profiles stage.

## Money and provider calls

[Receipts](../src/money/receipts.ts) are durable before each paid call; the finished
record retains a bill even when no usable image returns. Every fresh CLI process
rebuilds its [ledger](../src/money/ledger.ts) from receipts/renewals. Without an
approval, with unknown charges, or with an uncleared allowance breach, admission
refuses. Otherwise billed spend plus the batch estimate must fit the stopping limit.
Money comparisons round once to integer micro-dollars.

[Price seeds](../src/money/prices.ts) are historical observations, not current price
quotes. Keys are landscape, square and their +refs variants. A reference key starts
provisionally at twice the plain seed; its first successful bill replaces that seed.
Subsequent observed highs only rise. A per-call allowance is twice the observed high
and is frozen in its receipt. A later price update cannot excuse an earlier breach.
A failed call's bill counts as spend but does not train the price table.
An HTTP error status whose JSON body carries an `error` and no usage bills zero, since
the provider bills image generation all or nothing; a transport failure, a non-JSON
body or a 2xx reply without usage is an unknown charge.

The [paid-call runner](../src/round/draw.ts), shared by the [state rounds](../src/round/run.ts)
and the [profile rounds](../src/round/profile.ts), keeps at most six concurrent requests in
flight at once through a sliding pool. Queued calls launch as slots open rather than waiting for
an entire wave to settle, and returned images compile on arrival while slower calls finish.
Initial approval exposure is six times the largest per-key allowance, an
estimate rather than a provider-enforced cap. Renewal names the breaches/unknowns
it clears. An allowance breach clears only when a renewal names the receipt and
has a timestamp strictly later than its finish. Equal timestamps leave the breach
open. A cleared unknown is accounted at its allowance.

[Provider credit](../src/provider/credit.ts) is the smaller of the account's credits
less usage (`/api/v1/credits`) and the key's own remaining limit (`/api/v1/key`),
read beside the images endpoint. OpenRouter holds a reservation for each request in
flight and refuses one (HTTP 402) that the remaining credit cannot cover. The
reservation is unpublished; forge assumes $5 a call, inferred from pilot rounds, far
above an image's bill. `forge limit` reads the credit and its approval text says when
the credit cannot cover the limit plus exposure, or when rounds will draw fewer images
at a time. Before starting new calls the runner reads the credit again and keeps at most
as many calls in flight as it can reserve. With room for none, or after any 402, new launches
halt while in-flight calls finish recording their receipts, and the round stops with
`credit` and shows a credit page instead of failed cells. A 402 bills zero and its
request is not drawn, so a stopped request stays pending. An unreadable credit fails the
command. The credit reading is a gate on starting calls, not a bound on what they bill:
the provider documents no cap on settled charges, and charges a request when it finishes.

[Requests](../src/provider/request.ts) target OpenRouter's images endpoint with
openai/gpt-5.4-image-2, medium quality, one image and OpenAI-only routing without
fallbacks. OPENROUTER_API_KEY authorizes drawing; FORGE_PROVIDER_URL overrides the
endpoint for tests. The body uses aspect_ratio, not width/height: current choices
are 1:1, 4:3, 3:2, 16:9 and 21:9, matched to layout. Each reference is a PNG data URI
inside `{type:"image_url",image_url:{url}}`. These describe the request builder,
not a fresh verification of the live provider API.

## Images, states and packs

The [fixed state contract](../src/prompt/contract.ts) describes what each state must
convey without prescribing body parts. Optional [specialization](../src/prompt/compose.ts)
reaches whole sheets; the face-policy default can be omitted. Carrying specialization
and face policy into state replacements/takes remains a known gap; profile calls carry both.

Sheets use 3x2 cells in idle, working, needs-input, needs-approval, error, done order.
Replacements and takes also request that 3x2 layout with the accepted sheet as
reference, draw only the target cell and cut that cell. Their key is landscape+refs;
square+refs remains in the price table but is not the current replacement layout.
Stray drawn cells are logged and mark a drawn result `stray`.

[Compilation](../src/image/compile.ts) keys magenta, cleans the rim, adds a graded
edge and [cuts cells](../src/image/cut.ts) at drawn gutters. Whole connected figures
stay together; detached effects are retained. Empty/ambiguous cells require recovery
or explicit Keep as one. [Shared canvases](../src/image/canvas.ts) pad/translate the
states around a floor anchor without resampling; they do not repair scale mismatches.
Pages display the compiled results at about 144 pixels for owner judgment. A result drawn smaller than its box is
magnified with hard pixels; one drawn larger is downscaled smoothly, since nearest-neighbour
downscaling stair-steps a soft style's edges.

An idea may set `"translucency": "violet"` in grid cells or cast fill-ins. The setting belongs
to the idea id across styles and redraws. Forge asks for continuous violet surfaces on magenta.
The violet key samples the backdrop, preserves the body and grades the violet pigment into partial
alpha. Opaque details use neutral ink and highlights. Warm pinks can also become translucent. In a mixed grid the compiler uses the combined
silhouette to assign each figure to a cell, then cuts it with that idea’s key. States, replacements
and takes carry the same setting through to the PNGs in the pack.

[Pack writing](../src/pack/write.ts) produces theme.yaml, sprites/member/state.png and,
for a member with close-ups, sprites/member/profile/state.png, validates with the pinned
familiar-theme v0.4.0 library (theme spec-version 2) in a
sibling temporary folder, then renames into the absent/empty destination. Each member
declares `roles`: the first cast member holds the reserved `default` role and the others
hold none. Slots and their hues are familiar's engine policy, so a pack names none.
Installation into familiar is separate from writing a valid pack.

## Two forms: full figures and close-up profiles

Every member has two forms of art in the same six states. The full figure is the whole
character, for terminals. The profile is a set of six close-up pictures, drawn anew
rather than cropped, for surfaces that show a face-sized picture: desktop notifications
and phone cards. A surface is one endpoint; neither form is cut down to fit another's.

A [profile board](../src/round/profile.ts) is one call in the 3x2 state layout (key
landscape+refs), sent with one reference: a sheet forge
[composes](../src/image/sheet.ts) from the member's accepted state pictures as they stand,
on opaque magenta with 40-pixel margins, so it cuts like a provider sheet. The member's
stored sheet is not used, since it can predate a replaced state. A single close-up, or a
take of one, is drawn in the same layout with only its cell drawn, and is sent a second
reference when the member holds usable close-ups: those close-ups composed the same way,
with blank positions for the missing ones. Profile calls carry the session's
specialization and face policy. The [profile prompts](../src/prompt/compose.ts) tell the
model to use the reference only to know the character and to frame much closer; without
that it redraws the full figures.

The profiles stage follows the accepted states page; grid and cast refuse there.
`forge profiles` draws a board for every accepted member that has never had one drawn
(a board that was sent and failed is shown as failed and redrawn from the page's
submission), or the named members' boards, or named single close-ups; the profiles page shows each close-up at 256 pixels with its full-figure
state beside it. A member with no usable close-up at all is redrawn as one board, not six
single calls. `forge profile-takes` mirrors takes. `forge profiles --print-prompts` prints
what a selection would send, with no key and no change.

[Adoption](../src/session/adopt.ts) (`forge adopt --pack <dir>`) makes a session from an
existing pack, [read](../src/pack/read.ts) through familiar-theme's validator: its members,
or the ones named, stand accepted with the pack's own state pictures, and the session
starts at the profiles stage. `--ideas` gives character text per member where the pack's
persona is flavour text; a profile set the pack already holds is not imported. An adopted
session packs its source again: every file byte for byte into a new directory, without
any crop `portrait.png` an older pack carries and with the adopted members' profile sets
replaced. The source directory is never written to.

A profile set is `<asset-root>/profile/<state>.png`: six square RGBA PNGs on one shared
canvas, all six or none. They are optional files under familiar-theme's member directory,
so the descriptor names no profile field. When no profile set is available, each reader
chooses a fallback for its surface. A reader may use the member's full-figure state sprite
where it can display the entire image. A surface that would crop the sprite shows no image.
Familiar's desktop toast falls back to text only because Noctalia's square icon slot would
crop the full figure. `forge pack --no-profiles` writes a session's pack without them, on
the owner's word.

The only permitted v1 carry-over is provider request/billing, magenta keying/rim/matte
edge cleanup, gutter cutting and shared-canvas placement, reimplemented here. No
other v1 machinery is imported by default.

## Reports and contributor checks

[Report](../src/report.ts) checks the session's six friction goals: under 30 minutes
to a valid pack, no required typing after chat, no stopping questions beyond the
ceiling exception, one initial approval, no required terminal return mid-page and
under two minutes per page transition. Skill-logged terminal events need owner
confirmation; structural pack validation is not an artwork quality score.

Run just setup in a fresh checkout/worktree. Use just test-one with a file and
optional -t selector for the test at hand, before committing. Just test-fast would
run the whole offline suite, but the policy below records it as a skip.
Just check runs check-hygiene (ops-check, ops-docs, tasks check), then check-code
(Biome, tsc); both always run, in hooks too, and docs-only commits skip check-code.
.tt.toml sets automatic_broad = false for test, test-fast and test-push-fast: those
targets record a skip, which is not a pass; just test-full (TT_FORCE=1) runs the
suite. GitHub Actions runs just ci-test on every branch push to origin: ops-check,
ops-docs, Biome, tsc and the full suite with TT_FORCE=1, and the justfile declares
those refs covered. It omits tasks check and registry-based comparisons, since the
task records are detached; local hygiene supplies them. Tags and pushes to other
remotes are not covered and run the local gate, whose suite the policy skips with
a warning; force those with TT_FORCE=1. A missing, failed or cancelled CI run is not
a pass.

For a missing guide/path, inspect ops-check's named reference. For generated-region
drift, update identity/family inputs and run just docs; first-time family adoption
needs `python3 tools/ops-docs write --init` to insert marker pairs. Typed references
use document types 1; their authored markers/content are edited directly. A failed
tasks check needs tracker/reference repair, not a regenerated guide. Shared vendored
tools are changed in ops, per [their ownership guide](../tools/README.md).
