// Every test process starts with HOME and FORGE_DATA_DIR pointed at a throwaway directory, so a
// test that forgets its own isolation (or misnames the variable) can never reach the real data dir.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "forge-test-"));
process.env.HOME = join(root, "home");
process.env.FORGE_DATA_DIR = join(root, "data");
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
