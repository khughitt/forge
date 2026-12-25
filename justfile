# forge's front door for tests and gates.
# Inner loop: `just test-one <runner args>` on the test at hand. Automatic broad
# checks honor .tt.toml; `just test-full` explicitly forces the full suite.
# Gates: `just check` at pre-commit, policy-aware checks and suite at pre-push,
# `just ci-test` in CI.
# The git hooks (.githooks/) time mandatory work under their own targets. Broad children
# run through tt separately, so skips never suppress hygiene or count as suite passes.
# The check command runs ops-check first: the shared hygiene checks (doc references
# exist, no Dropbox conflicted copies) in milliseconds.
# Executed commands run through tt (tools/tt); composing aliases do not add a second timer.
# Reference: ops docs/tooling.md, ops docs/test-execution-policy.md.
# Recipe lines are not echoed: the wrapper records every command it runs, `tasks check`
# is silent when clean, and a clean commit should print nothing. `just --verbose` shows them.
set quiet
set positional-arguments

tt := "python3 tools/tt"

# Command variables, each written once. Recipes and hooks all run these, so a hook can
# never drift from the gate it is supposed to be. Avoid single quotes inside them.
# With no affected-only mechanism, set fast_cmd to the same command as test_cmd and say
# so here; the target must always exist and the report shows the gap as equal durations.
# Bun has no affected-only selection, so fast_cmd is the full suite.
fast_cmd := "bun test"
test_cmd := "bun test"
# Hygiene that needs no tracker: CI runs this alone (ci-test), since the detached task
# records and the tasks CLI exist only on development hosts. Local hygiene adds tasks check.
repository_hygiene_cmd := "python3 tools/ops-check && python3 tools/ops-docs check"
check_hygiene_cmd := repository_hygiene_cmd + " && tasks check"
check_code_cmd := "bunx biome check . && bunx tsc --noEmit && bunx tsc --noEmit -p tsconfig.page.json"

# Staged paths that cannot change the code checks' verdict: a commit staging only these
# runs docs_check_cmd instead of hygiene plus code checks. fnmatch globs, `*` crossing `/`. Narrow it
# when docs/ holds executable examples, fixtures, or anything a test reads; set it to
# "" to always run the full check.
docs_paths := "*.md docs/* tasks/*"
docs_check_cmd := check_hygiene_cmd

# Remote refs whose push makes CI run the full suite (test_cmd or its equivalent), as
# space-separated fnmatch globs: "refs/heads/main", or "refs/heads/*" when CI runs it on
# every branch push. fnmatch's * crosses /, so "refs/heads/*" matches what Actions
# writes as branches: ['**'] (or no branch filter); Actions' ['*'] skips feature/x.
# Leave "" when CI runs no full suite on push: a workflow that runs a subset, or only on
# a schedule or on pull requests, covers no ref. A push takes the shortened gate only
# when CI covers every ref in it.
ci_suite_refs := "refs/heads/*"

# The remote whose pushes CI runs for: a push to any other remote (a mirror, a fork)
# uses the regular pre-push route, whose suite step honors .tt.toml.
ci_remote := "origin"

# The fast loop against what is being pushed, for the shortened gate. One of: selection
# against the push base, naming the base (vitest run --changed <base>; nextest over the
# crates changed since <base> and their reverse dependencies), falling back explicitly
# to the fast set when the base cannot be resolved; testmon's own selection (fast_cmd
# may serve); or the project's fixed fast set. Say which here.
# No selection: this is the fixed fast set, the whole suite. CI covers branch pushes to
# origin, so those take the shortened gate, and .tt.toml records this target as a skip.
push_fast_cmd := "bun test"

# The runner with no selection of its own: `test-one` appends the caller's arguments,
# each one intact, and nothing else; do not end it with `2>&1` (the recipe does). Which
# forms work is the runner's business (pytest: a path, path::name, -k expr; vitest: a
# filename filter, -t "<name>"); name them in AGENTS.md under Gates.
# Per-test durations (tt version 6): tt exports TT_JUNIT_DIR, an empty directory per run.
# Add your runner's JUnit option to the commands you want measured, keeping the guard
# and its quotes, so a command run without tt stops before the runner starts:
#   pytest     --junitxml=\"${TT_JUNIT_DIR:?run through tt}/pytest.xml\"
#   vitest     --reporter=<current> --reporter=junit --outputFile.junit=\"${TT_JUNIT_DIR:?run through tt}/vitest.xml\"
#   node       --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=\"${TT_JUNIT_DIR:?run through tt}/node.xml\"
#   playwright PLAYWRIGHT_JUNIT_OUTPUT_FILE=\"${TT_JUNIT_DIR:?run through tt}/playwright.xml\" before the command, --reporter=<current>,junit
#   unittest   --durations 10 (printed; no JUnit writer)
# The \" are justfile string escapes. Reference: ops docs/test-execution-policy.md
one_cmd := "bun test"

# What a fresh checkout or worktree needs before the suite can run: dependency installs
# (npm ci, uv sync) and any gitignored inputs the tests read, hydrated from the main
# checkout or a store. Build output a guide backticks (dist/, build/) is produced here
# too: ops-check runs before the suite and fails a missing one, so a gate on a clean
# checkout cannot wait for the build. Idempotent; safe to rerun. The worktree convention
# runs it right after `git worktree add`, so a suite that fails before `just setup` is
# an unhydrated tree, not a bug. Recorded like the gates, because setup that recurs is a cost.
# Start with `just work-link` naming the directories this project generates
# (.venv, target; never node_modules), then install. In a Dropbox checkout,
# finish each install that creates a directory work-link does not cover
# (node_modules, caches) with the native ignore command on it, e.g.
# `npm ci && attr -s com.dropbox.ignored -V 1 node_modules`. Reapply after
# installation: package managers can replace the directory and lose its
# attribute. Build output (dist, build, .svelte-kit) is the same case: a build
# that removes its output directory ends by marking the new one, and one that
# can empty the directory instead keeps the attribute. Dots' dropbox-ignore-flux
# catches both kinds only every two hours. Use explicit, audited paths; never
# ignore source parents. Linux needs attr installed. Attribute failures must
# fail setup, not be swallowed.
# work-link covers only .worktrees, .venv and target, so node_modules stays in-tree and
# is marked Dropbox-ignored after every install.
setup_cmd := "bun install --frozen-lockfile && attr -s com.dropbox.ignored -V 1 node_modules && git config core.hooksPath .githooks"

# Affected-only: the inner loop.
test-fast:
    {{tt}} test-fast -- sh -c '{{fast_cmd}}'

# One file, one test, or a filter, while working on it. Needs at least one argument;
# the whole suite is `test`. The sh -c string never holds the arguments, so quotes, $
# and globs in them reach the runner untouched. stderr is folded in because the
# arguments come last, so one_cmd cannot end with `2>&1` itself, and runners such as
# unittest print their summary there.
test-one +args:
    {{tt}} test-one -- sh -c '{{one_cmd}} "$@" 2>&1' test-one "$@"

# The full suite.
test:
    {{tt}} test -- sh -c '{{test_cmd}}'

# Deliberate broad verification; the inner test is the only timing record.
test-full:
    TT_FORCE=1 just test

check-hygiene:
    {{tt}} check-hygiene -- sh -c '{{check_hygiene_cmd}}'

check-code:
    {{tt}} check-code -- sh -c '{{check_code_cmd}}'

# Sequential so hygiene failure prevents broad work.
check:
    just check-hygiene
    just check-code

# Preserve push-specific selection independently of the ordinary fast target.
test-push-fast:
    {{tt}} test-push-fast -- sh -c '{{push_fast_cmd}}'

# The job sets TT_FORCE=1, which reaches the nested suite, so a committed policy can never
# skip it there; tt refuses a hosted skip without it. Sequential: a failure stops later work.
# The hosted job: tracker-free hygiene, code checks, then the suite.
ci-test:
    {{tt}} ci-hygiene -- sh -c '{{repository_hygiene_cmd}}'
    just check-code
    just test

gate: check test

# A family home (one holding family.toml) also runs `python3 tools/ops-docs family check` in its pre-push.
# Regenerate identity regions in README.md and AGENTS.md, and the README status region,
# from identity.toml and the tracker. The only thing that edits those regions; `check`
# refuses a commit while they are out of date.
docs:
    {{tt}} docs -- python3 tools/ops-docs write

# Ask work-link to put the named generated directories (.venv, target; never
# node_modules) off the synced tree behind in-tree links. Absent command: this machine
# has no dotfiles, entries stay in-tree, exit 0. Present: its own exit status,
# so unavailable storage fails setup instead of rebuilding in-tree.
work-link *names:
    {{tt}} work-link -- sh -c 'if command -v work-link >/dev/null; then work-link --ensure {{names}}; fi'

# Make this checkout runnable. Run once after `git worktree add`; rerun after a
# dependency change.
setup:
    {{tt}} setup -- sh -c '{{setup_cmd}}'

# Time mandatory work, then request the code checks under their own target.
hook-pre-commit:
    {{tt}} hook-pre-commit -- sh -c '{{check_hygiene_cmd}}'
    just check-code

# What the pre-commit hook runs when every staged path is in docs_paths.
hook-pre-commit-docs:
    {{tt}} hook-pre-commit-docs -- sh -c '{{docs_check_cmd}}'

# Hook timers cover mandatory work only; broad children record their own decisions.
hook-pre-push:
    {{tt}} hook-pre-push -- sh -c '{{check_hygiene_cmd}}'
    just check-code
    just test

# What the pre-push hook runs when CI runs the full suite for every pushed ref.
hook-pre-push-fast:
    {{tt}} hook-pre-push-fast -- sh -c '{{check_hygiene_cmd}}'
    just check-code
    just test-push-fast
