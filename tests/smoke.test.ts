import { expect, test } from "bun:test";
import { STATES } from "familiar-theme";

test("states come from familiar-theme", () => {
	expect(STATES).toEqual(["idle", "working", "needs-input", "needs-approval", "error", "done"]);
});
