import { isAbsolute, join } from "node:path";

export function dataDir(): string {
	const override = process.env.FORGE_DATA_DIR;
	if (override) {
		// A relative store would be a different store from every working directory.
		if (!isAbsolute(override)) throw new Error(`dataDir: FORGE_DATA_DIR must be an absolute path, got "${override}"`);
		return override;
	}
	const home = process.env.HOME;
	if (!home) throw new Error("dataDir: neither FORGE_DATA_DIR nor HOME is set");
	return join(home, ".local", "share", "forge");
}
