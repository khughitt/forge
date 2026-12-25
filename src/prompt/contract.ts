import type { State } from "../state";

export const STATE_CONTRACT: Record<State, string> = {
	idle: "at rest: calm and quiet, nothing is happening, low energy",
	working: "busy and absorbed in a task: focused, active energy",
	"needs-input":
		"waiting on YOU: turned toward the viewer, expectant, plainly asking for your attention; unmistakably different from idle",
	"needs-approval":
		"asking your permission: offering something for you to accept or decline, hopeful and more insistent than needs-input",
	error: "something has gone wrong: startled, alarmed, off-balance",
	done: "finished and pleased: satisfied, a small celebration, the task complete",
};

const NO_INVENTED_PARTS = "Do not invent body parts it would not naturally have.";
export const DISTINCT_LINE = `Each of the six states must read clearly differently from the other five at a glance, even when shown small, about 144 pixels per cell. ${NO_INVENTED_PARTS}`;
export const PROFILE_DISTINCT_LINE = `Each of the six close-ups must read clearly differently from the other five at a glance, by the face and expression. ${NO_INVENTED_PARTS}`;
export const KEY_LINE = "flat pure-magenta background (#FF00FF), no shadows cast on the background.";
export const GUTTER_LINE =
	"Every drawing sits wholly inside its own cell. Leave an empty gutter at least 40 pixels wide between neighbouring cells; nothing crosses a gutter.";
export const FACE_DEFAULT_LINE =
	"Show each state mainly through the subject's face and expression, with at most one small sign for needs-input and needs-approval.";
export const SAME_SIZE_LINE = "Draw it at exactly the same size, framing and position as in the reference sheet.";

// Close-up profile pictures: the same six states, drawn as portraits from the accepted full figures.
export const PROFILE_REFERENCE_LINE =
	"The first reference image is this character's accepted six-state sheet in the same layout, one full figure per cell. Use it only to know the character and what each state looks like; each close-up shows the same state as the reference's cell in the same position. Do not copy or redraw the reference's full figures: every cell here is a new drawing, framed much closer than the reference.";
export const PROFILE_CLOSEUP_LINE =
	"A close-up is a portrait bust: only the head and shoulders, drawn about three times larger than in the reference so that the face fills most of the cell, with the rest of the body out of frame. For a subject with no head, move in on the part that makes it recognisable until that part alone fills most of the cell, with the rest out of frame.";
export const PROFILE_LIKENESS_LINE =
	"It is the same character as in the reference: the same markings, palette and drawing style, with the finer detail a close view has room for.";
export const PROFILE_FRAMING_LINE = "Use the same camera distance and crop in all six cells.";
export const PROFILE_SO_FAR_LINE =
	"A second reference image, when one is sent, holds the close-ups drawn so far in the same layout; a blank position in it carries nothing. Match their camera distance, crop and detail.";
