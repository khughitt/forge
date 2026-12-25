// The test front door's policy contract, end to end: the real justfile, tools/tt and git hooks
// run in a throwaway Git fixture whose lint, type, hygiene, tracker and suite children are tiny
// recording stubs. Every child gets an environment built key by key and a PATH of named tools only.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const ROOT = join(import.meta.dir, "..");
const SLOW_MS = 30_000;
const POLICY_OFF = 'automatic_broad = false\nbroad_targets = ["test", "test-fast", "test-push-fast"]\n';
const SHA = "1".repeat(40);
const ZERO = "0".repeat(40);

type Controls = {
	policy: "absent" | "off";
	tasks?: boolean;
	force?: boolean;
	hosted?: boolean;
	fail?: "hygiene" | "code" | "suite";
	coveredRefs?: boolean;
	env?: Record<string, string>;
};
type Call = { tool: string; args: string[] };
type Run = {
	status: number;
	stdout: string;
	stderr: string;
	calls: Call[];
	records: Record<string, unknown>[];
	stdin: string;
};

let dir: string;
let repo: string;
const children = new Set<ReturnType<typeof Bun.spawn>>();

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-test-policy-")));
	repo = join(dir, "repo");
});

afterEach(async () => {
	for (const child of children) {
		child.kill(9);
		await child.exited;
	}
	children.clear();
	rmSync(dir, { recursive: true, force: true });
});

function which(tool: string): string {
	const path = Bun.which(tool);
	if (path === null) throw new Error(`${tool} is not on PATH`);
	return path;
}

// One recording stub: appends {tool, args} to FIXTURE_CALLS, fails when FIXTURE_FAIL names its role.
// The first hygiene child keeps the bytes a hook handed it on stdin.
const CAPTURE_STDIN = `if not os.path.exists(os.environ["FIXTURE_STDIN"]):
    with open(os.environ["FIXTURE_STDIN"], "wb") as out:
        out.write(sys.stdin.buffer.read())
`;

// tt resolves the stage policy with `tasks where` when no .tt.toml exists. The tracker stub answers
// with a registered supported project, whose broad targets run, and records no call: it is a lookup.
const WHERE = `if sys.argv[1:2] == ["where"]:
    print(json.dumps({"project": {"root": os.getcwd(), "prefix": "fixture", "linked": False,
                                  "registered": True, "retired": False, "stage": "supported"}}))
    sys.exit(0)
`;

function stub(path: string, tool: string, role: string, captureStdin = false, answerWhere = false): void {
	const capture = captureStdin ? CAPTURE_STDIN : "";
	const where = answerWhere ? WHERE : "";
	const source = `#!${which("python3")}
import json, os, sys
${where}tool = ${JSON.stringify(tool)}.replace("{1}", sys.argv[1] if len(sys.argv) > 1 else "")
${capture}with open(os.environ["FIXTURE_CALLS"], "a") as log:
    log.write(json.dumps({"tool": tool, "args": sys.argv[1:]}) + "\\n")
role = ${JSON.stringify(role)}.replace("{1}", sys.argv[1] if len(sys.argv) > 1 else "")
sys.exit(1 if os.environ.get("FIXTURE_FAIL") == role else 0)
`;
	writeFileSync(path, source);
	chmodSync(path, 0o755);
}

function copy(relative: string): void {
	const target = join(repo, relative);
	mkdirSync(dirname(target), { recursive: true });
	copyFileSync(join(ROOT, relative), target);
	chmodSync(target, 0o755);
}

function gitEnv(): Record<string, string> {
	return {
		PATH: join(dir, "bin"),
		HOME: join(dir, "home"),
		GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	};
}

async function git(...args: string[]): Promise<string> {
	const child = Bun.spawn(["git", ...args], { cwd: repo, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
	children.add(child);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	children.delete(child);
	if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
	return out.trim();
}

// The fixture is built once per test; later runs in the same test must ask for the same tree.
const built = new Map<string, string>();

async function fixture(controls: Controls): Promise<void> {
	const shape = JSON.stringify([controls.policy, controls.tasks !== false, controls.coveredRefs === true]);
	const existing = built.get(dir);
	if (existing !== undefined) {
		if (existing !== shape) throw new Error(`fixture already built as ${existing}, asked for ${shape}`);
		return;
	}
	built.set(dir, shape);
	const bin = join(dir, "bin");
	mkdirSync(bin);
	mkdirSync(join(dir, "home"));
	mkdirSync(repo);
	writeFileSync(join(dir, "gitconfig"), "");
	for (const tool of ["sh", "python3", "just", "git", "cat", "awk"]) symlinkSync(which(tool), join(bin, tool));
	stub(join(bin, "bun"), "bun", "suite");
	stub(join(bin, "bunx"), "{1}", "code");
	if (controls.tasks !== false) stub(join(bin, "tasks"), "tasks-{1}", "tasks", false, true);

	copy("justfile");
	copy("tools/tt");
	copy(".githooks/pre-commit");
	copy(".githooks/pre-push");
	stub(join(repo, "tools", "ops-check"), "ops-check", "hygiene", true);
	stub(join(repo, "tools", "ops-docs"), "ops-docs", "hygiene-docs");
	mkdirSync(join(repo, "tasks"));
	writeFileSync(join(repo, "tasks", ".config.toml"), 'prefix = "fixture"\n');
	if (!controls.coveredRefs) {
		const path = join(repo, "justfile");
		const justfile = readFileSync(path, "utf8");
		const declaration = /^ci_suite_refs := .*$/m;
		if (!declaration.test(justfile)) throw new Error("justfile declares no ci_suite_refs");
		writeFileSync(path, justfile.replace(declaration, 'ci_suite_refs := ""'));
	}
	if (controls.policy === "off") writeFileSync(join(repo, ".tt.toml"), POLICY_OFF);

	await git("init", "-q", "-b", "main");
	expect(await git("rev-parse", "--show-toplevel")).toBe(repo);
	expect((await git("rev-parse", "--absolute-git-dir")).startsWith(`${repo}/`)).toBe(true);
	await git("add", "-A");
	await git("commit", "-q", "-m", "fixture");
}

function env(controls: Controls): Record<string, string> {
	const e: Record<string, string> = {
		...gitEnv(),
		TT_LOG: join(dir, "runs.jsonl"),
		FIXTURE_CALLS: join(dir, "calls.jsonl"),
		FIXTURE_STDIN: join(dir, "stdin"),
	};
	if (controls.force) e.TT_FORCE = "1";
	if (controls.hosted) e.GITHUB_ACTIONS = "true";
	if (controls.fail) e.FIXTURE_FAIL = controls.fail;
	return { ...e, ...controls.env };
}

function lines(path: string): Record<string, unknown>[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function launch(argv: string[], controls: Controls, input: string | null): Promise<Run> {
	await fixture(controls);
	for (const name of ["calls.jsonl", "runs.jsonl", "stdin"]) rmSync(join(dir, name), { force: true });
	const child = Bun.spawn(argv, {
		cwd: repo,
		env: env(controls),
		stdin: input === null ? "ignore" : new Blob([input]),
		stdout: "pipe",
		stderr: "pipe",
	});
	children.add(child);
	const [stdout, stderr, status] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	children.delete(child);
	const stdinPath = join(dir, "stdin");
	return {
		status,
		stdout,
		stderr,
		calls: lines(join(dir, "calls.jsonl")) as Call[],
		records: lines(join(dir, "runs.jsonl")),
		stdin: existsSync(stdinPath) ? readFileSync(stdinPath, "utf8") : "",
	};
}

async function runRecipe(recipe: string, args: string[], controls: Controls): Promise<Run> {
	return launch(["just", recipe, ...args], controls, null);
}

async function runPush(remote: string, refs: string, controls: Controls): Promise<Run> {
	return launch([join(repo, ".githooks", "pre-push"), remote, "https://example.invalid/forge.git"], controls, refs);
}

const tools = (run: Run) => run.calls.map((c) => c.tool);
const targets = (run: Run) => run.records.map((r) => r.target);
// check_code_cmd runs tsc twice: the main project, then tsconfig.page.json.
const LOCAL = ["ops-check", "ops-docs", "tasks-check", "biome", "tsc", "tsc"];

function workflowJob(): { env: Record<string, string>; [key: string]: unknown } {
	const doc = parse(readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"));
	return doc.jobs.test;
}

test(
	"policy off retains all local checks",
	async () => {
		const run = await runRecipe("check", [], { policy: "off" });
		expect(run.status).toBe(0);
		expect(tools(run)).toEqual(LOCAL);
	},
	SLOW_MS,
);

test(
	"policy off skips only the suite",
	async () => {
		const run = await runRecipe("gate", [], { policy: "off" });
		expect(run.status).toBe(0);
		expect(tools(run)).toEqual(LOCAL);
		const suite = run.records.filter((r) => r.target === "test");
		expect(suite).toHaveLength(1);
		expect(suite[0]).toMatchObject({
			execution: "skipped",
			execution_reason: "policy-disabled",
			exit: null,
			tests: null,
			selection: null,
			slowest: null,
		});
	},
	SLOW_MS,
);

test(
	"CI needs no tasks while local hygiene does",
	async () => {
		const ci = await runRecipe("ci-test", [], { policy: "off", tasks: false, force: true });
		expect(ci.status).toBe(0);
		expect(tools(ci)).toEqual(["ops-check", "ops-docs", "biome", "tsc", "tsc", "bun"]);
		const local = await runRecipe("check-hygiene", [], { policy: "off", tasks: false });
		expect(local.status).not.toBe(0);
		expect(tools(local)).toEqual(["ops-check", "ops-docs"]);
	},
	SLOW_MS,
);

test(
	"hosted nested suite requires force",
	async () => {
		const direct = await runRecipe("test", [], { policy: "off", hosted: true });
		expect(direct.status).not.toBe(0);
		expect(direct.stderr).toContain("TT_FORCE=1");
		expect(tools(direct)).not.toContain("bun");
		const nested = await runRecipe("ci-test", [], { policy: "off", hosted: true });
		expect(nested.status).not.toBe(0);
		expect(nested.stderr).toContain("TT_FORCE=1");
		expect(tools(nested)).toEqual(["ops-check", "ops-docs", "biome", "tsc", "tsc"]);
	},
	SLOW_MS,
);

test(
	"forced CI failure reaches the caller",
	async () => {
		const jobEnv = Object.fromEntries(Object.entries(workflowJob().env).map(([k, v]) => [k, String(v)]));
		expect(jobEnv.TT_FORCE).toBe("1");
		const run = await runRecipe("ci-test", [], { policy: "off", hosted: true, fail: "suite", env: jobEnv });
		expect(run.status).not.toBe(0);
		expect(tools(run)).toEqual(["ops-check", "ops-docs", "biome", "tsc", "tsc", "bun"]);
		const suite = run.records.filter((r) => r.target === "test");
		expect(suite).toHaveLength(1);
		expect(suite[0]).toMatchObject({ execution: "ran", execution_reason: "forced", exit: 1 });
	},
	SLOW_MS,
);

test("workflow covers every branch push with a forced suite", async () => {
	const doc = parse(readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"));
	expect(doc.on.push.branches).toEqual(["**"]);
	expect(Object.keys(doc.on).sort()).toEqual(["push", "workflow_dispatch"]);
	expect(doc.on.push.paths).toBeUndefined();
	expect(doc.permissions).toEqual({ contents: "read" });
	expect(doc.concurrency["cancel-in-progress"]).toBe(true);
	expect(doc.concurrency.group).toContain("github.ref");
	expect(Object.keys(doc.jobs)).toEqual(["test"]);
	const job = workflowJob();
	expect(job["runs-on"]).toBe("ubuntu-24.04");
	expect(job["timeout-minutes"]).toBe(10);
	expect(job.strategy).toBeUndefined();
	const steps = job.steps as { run?: string }[];
	const runs = steps.flatMap((s) => (s.run ? [s.run.trim()] : []));
	expect(runs.slice(-2)).toEqual(["just setup", "just ci-test"]);
});

// familiar-theme installs as a GitHub API tarball; unauthenticated calls from shared runner
// addresses risk the API rate limit, so setup hands Bun the job's read-only token.
test("workflow authenticates the dependency download", async () => {
	const steps = workflowJob().steps as { run?: string; env?: Record<string, string> }[];
	const setup = steps.find((s) => s.run?.trim() === "just setup");
	expect(setup?.env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
});

test(
	"focused filter arrives unchanged",
	async () => {
		const args = ["tests/example.test.ts", "-t", "a $literal * filter"];
		const run = await runRecipe("test-one", args, { policy: "off" });
		expect(run.status).toBe(0);
		expect(run.calls).toEqual([{ tool: "bun", args: ["test", ...args] }]);
		expect(targets(run)).toEqual(["test-one"]);
	},
	SLOW_MS,
);

test(
	"full alias runs once",
	async () => {
		const run = await runRecipe("test-full", [], { policy: "off" });
		expect(run.status).toBe(0);
		expect(run.calls).toEqual([{ tool: "bun", args: ["test"] }]);
		expect(targets(run)).toEqual(["test"]);
		expect(run.records[0]).toMatchObject({ execution: "ran", execution_reason: "forced", exit: 0 });
	},
	SLOW_MS,
);

test(
	"check failure stops later work",
	async () => {
		const hygiene = await runRecipe("gate", [], { policy: "absent", fail: "hygiene" });
		expect(hygiene.status).not.toBe(0);
		expect(tools(hygiene)).toEqual(["ops-check"]);
		const code = await runRecipe("gate", [], { policy: "absent", fail: "code" });
		expect(code.status).not.toBe(0);
		expect(tools(code)).toEqual(["ops-check", "ops-docs", "tasks-check", "biome"]);
	},
	SLOW_MS,
);

test(
	"policy off check failure stops later work",
	async () => {
		const hygiene = await runRecipe("gate", [], { policy: "off", fail: "hygiene" });
		expect(hygiene.status).not.toBe(0);
		expect(tools(hygiene)).toEqual(["ops-check"]);
		const code = await runRecipe("gate", [], { policy: "off", fail: "code" });
		expect(code.status).not.toBe(0);
		expect(tools(code)).toEqual(["ops-check", "ops-docs", "tasks-check", "biome"]);
		expect(targets(code)).not.toContain("test");
	},
	SLOW_MS,
);

test(
	"pre-commit fails a code commit when a code check fails under policy off",
	async () => {
		await fixture({ policy: "off" });
		writeFileSync(join(repo, "example.ts"), "export const x = 1;\n");
		await git("add", "example.ts");
		const run = await launch([join(repo, ".githooks", "pre-commit")], { policy: "off", fail: "code" }, null);
		expect(run.status).not.toBe(0);
		expect(tools(run)).toEqual(["ops-check", "ops-docs", "tasks-check", "biome"]);
	},
	SLOW_MS,
);

test(
	"pre-commit retains the docs-only exemption for code",
	async () => {
		await fixture({ policy: "off" });
		writeFileSync(join(repo, "example.ts"), "export const x = 1;\n");
		await git("add", "example.ts");
		const run = await launch([join(repo, ".githooks", "pre-commit")], { policy: "off" }, null);
		expect(run.status).toBe(0);
		expect(tools(run)).toEqual(LOCAL);
	},
	SLOW_MS,
);

test(
	"pre-commit retains the docs-only exemption for docs",
	async () => {
		await fixture({ policy: "off" });
		writeFileSync(join(repo, "NOTES.md"), "notes\n");
		await git("add", "NOTES.md");
		const run = await launch([join(repo, ".githooks", "pre-commit")], { policy: "off" }, null);
		expect(run.status).toBe(0);
		expect(tools(run)).toEqual(["ops-check", "ops-docs", "tasks-check"]);
	},
	SLOW_MS,
);

test(
	"pre-push chooses and preserves refs",
	async () => {
		const branch = `refs/heads/feat/nested ${SHA} refs/heads/feat/nested ${ZERO}\n`;
		const covered = { policy: "absent", coveredRefs: true } as const;

		const fast = await runPush("origin", branch, covered);
		expect(fast.status).toBe(0);
		expect(fast.stdin).toBe(branch);
		expect(targets(fast)).toEqual(["hook-pre-push-fast", "check-code", "test-push-fast"]);
		expect(tools(fast)).toEqual([...LOCAL, "bun"]);

		const mirror = await runPush("mirror", branch, covered);
		expect(targets(mirror)).toEqual(["hook-pre-push", "check-code", "test"]);

		const tag = `refs/tags/v1 ${SHA} refs/tags/v1 ${ZERO}\n`;
		const tagged = await runPush("origin", tag, covered);
		expect(tagged.stdin).toBe(tag);
		expect(targets(tagged)).toEqual(["hook-pre-push", "check-code", "test"]);

		const malformed = await runPush("origin", "refs/heads/main oops\n", covered);
		expect(targets(malformed)).toEqual(["hook-pre-push", "check-code", "test"]);
	},
	SLOW_MS,
);

test(
	"pre-push warns when an uncovered suite is skipped",
	async () => {
		const branch = `refs/heads/feat/nested ${SHA} refs/heads/feat/nested ${ZERO}\n`;
		const run = await runPush("origin", branch, { policy: "off" });
		expect(run.status).toBe(0);
		expect(run.stdin).toBe(branch);
		expect(run.stderr).toContain("remote full-suite coverage is not declared");
		expect(tools(run)).toEqual(LOCAL);
		expect(run.records.find((r) => r.target === "test")).toMatchObject({ execution: "skipped" });
	},
	SLOW_MS,
);

test(
	"covered push under policy off skips the suite without a coverage warning",
	async () => {
		const branch = `refs/heads/feat/nested ${SHA} refs/heads/feat/nested ${ZERO}\n`;
		const run = await runPush("origin", branch, { policy: "off", coveredRefs: true });
		expect(run.status).toBe(0);
		expect(run.stdin).toBe(branch);
		expect(run.stderr).not.toContain("remote full-suite coverage is not declared");
		expect(tools(run)).toEqual(LOCAL);
		expect(targets(run)).toEqual(["hook-pre-push-fast", "check-code", "test-push-fast"]);
		expect(run.records.find((r) => r.target === "test-push-fast")).toMatchObject({
			execution: "skipped",
			execution_reason: "policy-disabled",
		});
	},
	SLOW_MS,
);

test(
	"repository policy keeps code checks mandatory and covers all origin branches",
	async () => {
		const policy = Bun.TOML.parse(readFileSync(join(ROOT, ".tt.toml"), "utf8"));
		expect(policy).toMatchObject({
			automatic_broad: false,
			broad_targets: ["test", "test-fast", "test-push-fast"],
		});
		const run = await launch(["just", "--evaluate", "ci_suite_refs"], { policy: "off", coveredRefs: true }, null);
		expect(run.status).toBe(0);
		expect(run.stdout.trim()).toBe("refs/heads/*");
	},
	SLOW_MS,
);

test.each(["absent", "off"] as const)(
	"pre-push stops both routes on code check failure with policy %s",
	async (policy) => {
		const branch = `refs/heads/feat/nested ${SHA} refs/heads/feat/nested ${ZERO}\n`;
		const controls = { policy, coveredRefs: true, fail: "code" } as const;
		for (const [remote, hook] of [
			["origin", "hook-pre-push-fast"],
			["mirror", "hook-pre-push"],
		]) {
			const run = await runPush(remote, branch, controls);
			expect(run.status).not.toBe(0);
			expect(run.stdin).toBe(branch);
			expect(tools(run)).toEqual(["ops-check", "ops-docs", "tasks-check", "biome"]);
			expect(targets(run)).toEqual([hook, "check-code"]);
		}
	},
	SLOW_MS,
);
