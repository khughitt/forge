export type State = "idle" | "working" | "needs-input" | "needs-approval" | "error" | "done";

export const STATE_ORDER: readonly State[] = ["idle", "working", "needs-input", "needs-approval", "error", "done"];

// A state sheet's layout: the six states in reading order.
export const SHEET = { cols: 3, rows: 2 } as const;
