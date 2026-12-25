import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { dataDir } from "../src/paths";

test("the preload points HOME and the data dir at a throwaway directory", () => {
	expect(process.env.HOME?.startsWith(tmpdir())).toBe(true);
	expect(dataDir().startsWith(tmpdir())).toBe(true);
});
