# Running a theme session

Type: guide; document types 1. This guide covers making and recovering a familiar
pet theme with the owner picking images and a Claude Code agent running forge.
See the [README](../README.md) for setup, the [forgemaster skill](../skills/forgemaster/SKILL.md)
for the agent's exact commands, and the [runtime guide](runtime.md) for implementation details.

## Start with an idea

Give the agent an idea, or ask it to suggest a few. Have it read the forgemaster skill
from this checkout if the skill is not installed in the harness. Host-link installation
is separate from repository setup. The agent creates a session immediately and keeps
its ID so the same session can be resumed after an interruption.

You can skip the illustrated intro. It uses existing images, not new paid generations;
the corresponding blobs must already be in the local data store. The shipped manifest
alone does not supply those image bytes to a fresh checkout.

A short chat establishes characters, styles, count and any face policy. The initial
target is six characters, but it can change. Characters can be plants, objects, runes
or animals; a theme is not restricted to one body plan.

## Agree to the spending limit

The agent previews a stopping limit and estimated exposure, then asks for the one
initial money approval before recording it. Both the preview and drawing need
OPENROUTER_API_KEY: the preview reads your OpenRouter credit, and its text says when the
credit cannot cover the limit plus exposure, or will slow rounds down.

The limit governs starting batches. Calls already running may bill above their
estimates, so neither the limit nor its exposure is a hard cap. A call above its
allowance or an unknown charge blocks more drawing until a renewal. The page handles
later limit changes; a renewal clears the named unknowns using their recorded
allowances for accounting. It does not recover an unknown provider bill.

## Pick pictures

The agent starts a local page server and gives you its URL. Keep the tab open: it
shows the next page when the agent has drawn it. You do not need to type “done” in
the terminal after submitting. The agent waits for the submission and applies it.
If the server idles out after two hours, the agent can restart it and resume the session.

1. **Grids:** pick any number of candidates, reroll, or stop.
   No picks is valid. A pick retains the character idea and votes for its style;
   the same idea picked in several styles is still one character.
2. **Cast:** the agent fills remaining places and shows the whole cast in one style.
   Veto replaces a member without changing the target. Remove drops it and lowers
   the target. A runner-up row can offer a style switch. Reroll retries missing or
   failed drawings; usable drawings in the same style are reused.
3. **States:** compare each accepted member's idle, working, needs-input,
   needs-approval, error and done images side by side. Reroll selected cells or ask
   for several distinct takes of one cell. A take is an alternative way to show
   that state, not just the same prompt sampled again.

4. **Close-ups:** once the states are accepted, the agent draws each member's close-up
   profile pictures: the same six states, drawn closer and in more detail, one board of six
   per member. The page shows each close-up large with its full-figure state small beside
   it, so you can check likeness and state at a glance. Reroll single close-ups, redraw a
   member's whole board, ask for takes of one close-up, or submit with nothing marked to
   accept them all.

Empty and failed cells cannot be chosen. An ambiguous cell is marked “unclear: two
shapes”; Keep as one deliberately accepts it when those shapes form one character.
A state awaiting a pending redraw cannot be accepted until it is drawn.

States are shown at about 144 pixels per cell on the same canvas familiar will use.
Check that they read distinctly and that the character does not grow or shrink
between states. Placement pads/translates images; it never rescales them. Close-ups
are shown at about 256 pixels, large enough to judge their detail; they are not cut
from the full figures but drawn anew, on one square canvas per member.

Close-ups are part of every theme. If you do not want them for a theme, say so in the
chat and the agent packs without them; it never skips them on its own judgment.

The agent adapts its proposals to your picks while keeping wild cards. You never
owe a reason for a pick, veto or removal. Free text is optional after the opening
idea.

### Change a constraint

When rerolls keep disappointing, open Constraints on any picking page and edit the
theme, style, face policy or character ideas; the Count box beside it is the count. An
edit applies to everything you have not accepted yet, and submitting one never accepts
the page. Characters you have accepted stay, in their style.

- **Grids:** the next pictures follow the edit. After a style edit only later picks vote
  for the cast's style; with none, the agent chooses one under your new text.
- **Cast:** a new style draws the cast again in it, with the voted style kept in the
  other row so one click goes back. Other edits replace only the characters they
  affect. If you come back here to change the count, the theme keeps the style of the
  characters you accepted; a style or face policy edit then draws their states again.
- **States and takes:** a style or face policy edit draws every state again. Theme and
  character ideas apply to characters added later, through the count.
- **Close-ups and their takes:** only style and face policy are shown, and they work the
  same way on the close-ups. Your accepted states stay.

On the states and close-ups pages, send a style or face policy edit by itself: it
replaces every picture there, so it is refused together with marks or a chosen take.
A style edit is also refused together with Switch. The page says so and keeps what you
entered. While a page is open or a drawing round is running, wait for the page and make
changes on it: the agent cannot apply one given in chat until the page is submitted (or
until a running round stops at a limit or credit page). Between pages a change given in
chat applies the same way.

The first-character reading-selection workflow and adaptive weighting are also
future work, not steps required by the current session.

## Recover and resume

Keep the session ID and the same data directory. The agent reloads state and money
from disk each time it calls the CLI; do not start a new session just to resume.

- **Page server gone:** wait returns serverDown; the agent starts serve again and
  waits on the same session. Closing the browser tab does not itself stop the server.
  The server also stops every two hours, when the harness ends the background command;
  an open page notes that it is reconnecting and carries on when the server returns.
- **Page unanswered:** drawing commands refuse; the agent must wait and apply first.
  A repeated apply returns the stored next stage without applying the choice twice.
- **Limit or ceiling page:** submit a new limit there. The agent applies it and follows
  next. Pending states, takes and close-ups resume with their command and no flags. A
  stopped takes batch (of a state or of a close-up) can be redrawn and billed again; prior
  calls are not refunded.
- **A session saved before close-ups existed:** if its states were accepted and no pack
  was written, it continues at the close-ups; the agent draws them, or packs without
  them on your word. A session whose pack is already written gets close-ups by adopting
  that pack (below).
- **Credit page:** your OpenRouter credit cannot hold another image call in flight. The
  page shows what is available; add credit at OpenRouter, then submit it. The agent
  resumes the stage, and drawing reads the credit again.
- **Interrupted call:** receipts preserve pending or billed costs. An unknown charge
  blocks admission until renewal; restarting the agent does not erase it.
- **Wait timeout:** the current wait ends with an error; if you are still away, the
  agent can wait again. This does not discard the session.

The server binds to 127.0.0.1, default port 47770. Polling from an open
tab does not keep the server alive. The agent stops it explicitly after export. It
refuses a second server for the same session.

## Export and judge the result

After the close-ups page is accepted, the agent writes a pack to an absent or empty
output directory. The first member of the cast becomes the theme's default member,
the one an agent with no role draws. Each member holds its six full-figure states and,
in a `profile` folder beside them, its six close-ups. The agent validates the pack with
familiar-theme and shows the output location on the done page. Validation checks pack
structure; you judge the artwork.

The agent waits for the tab to display the done page, stops the server and runs
report. Install the pack separately with `familiar theme add <pack-directory>`.

The report checks six goals: under 30 minutes from idea to pack, no required typing
after the opening chat, no stopping terminal questions outside the allowed ceiling
exception, one initial money approval, no required terminal return mid-page and
under two minutes between page submission and the next page being ready. Voluntary
messages do not fail the typing goal. Terminal-question evidence depends on the
agent logging it, so the owner confirms that part of the report. The first owner
pilot missed some of these targets.

## Close-ups for a pack you already have

The agent can adopt an existing pack: its members stand as they are, and the session
starts at the close-ups, for all members or the ones you name. It asks for its own
spending approval. Nothing is written into the pack you adopted: the result is a new
pack directory holding the same files plus the close-ups.
