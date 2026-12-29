# mediavee/t3code fork

This fork is pingdotgg/t3code plus Mediavee's orchestration and agent-quality work. It follows upstream's
**nightly** tags. A sync starts only when the owner asks for one, onto the latest nightly; the thread that
gets the request runs the procedure below. Nothing polls upstream, since a sync per nightly cost several
agent runs a day. Rebase, build and prerelease then run on their own; **deployment waits for the owner's
"go"**, which the request may already give.

## Rules for fork code

- Upstream owns every numbered migration (`apps/server/src/persistence/Migrations/NNN_*.ts`). Fork schema
  work goes in unnumbered idempotent hooks such as `Migrations/ForkIndexes.ts`; a test enforces it.
- A `-mediavee.` build updates only from mediavee/t3code releases: the desktop feed is the fork's
  `releases/latest/download`, `t3 update` and the server Update button list and download the fork's
  releases. A build check refuses an upstream desktop feed, and an upstream `T3CODE_RELEASE_BASE_URL` is
  refused unless `t3 update --allow-upstream` asks to replace the fork.
- Never open a PR on pingdotgg/t3code (`gh pr create --repo mediavee/t3code`, never `pull_request_create`).
- Versions read `<upstream base version>-mediavee.<YYYYMMDD>.<seq>`, never a bare upstream version:
  `<seq>` is the upstream nightly's run number, and a rebuild of the same tag adds `.N`
  (`0.1.17-mediavee.20261218.6418.1`). Both parts are numeric so SemVer orders releases, which the
  updaters rely on; the fork SHA goes in the release notes. Fork builds read as Nightly.
- fork/main is always `<nightly tag> + the fork's commits`, with no merge commit: each sync rebases those
  commits onto the new tag and force-pushes, so `git log <tag>..fork/main` is the whole fork. Land fork work
  as one linear commit (squash or rebase, never a merge commit), and after a sync move an open branch with
  `git rebase --onto fork/main <old fork/main> <branch>`. Release tags `v*-mediavee.*` keep every built SHA.

## Sync procedure (the sync thread is the lead)

Reports to the owner are in French. Use the `chantier` skill's worker and review contracts for dispatches.

1. **Check.** `git fetch fork` and fetch the tag: `git fetch https://github.com/pingdotgg/t3code.git tag <T>`.
   If `git merge-base --is-ancestor <T> fork/main`, say so and stop.
2. **Rebase (worker on dev2).** `delegate_task` to dev2 (environment `63316d1d-fa7b-4064-95bd-dca7b5972579`,
   project `mcp:2d13059b-8fac-4c04-aa76-4e5f441af62a`, Claude Opus, effort medium). The worker:
   - branches `sync/<T>` from fork/main and runs `git rebase <T>` (never a merge);
   - resolves each conflict in the commit that raises it, keeping both behaviours, so every fork commit
     still reads as one change on top of `<T>`; drops a fork commit upstream made redundant and says so;
     i18n catalogs: take upstream's and re-add that commit's keys;
   - updates generated files as `git commit --fixup=<last fork commit that changed the file>`, then
     `git rebase -i --autosquash <T>`, so a sync adds no commit of its own: the upstream migration manifest
     (`T3_UPSTREAM_REF=<T> T3_UPDATE_UPSTREAM_MIGRATIONS=1 vp test run apps/server/src/persistence/upstreamMigrations.test.ts`)
     and `agentContextBudget.json` (the repo's tool; label `agent-context-increase` when it grows); then runs
     the i18n check and the checks with `T3_UPSTREAM_REF=<T>` so the manifest is compared with the tag;
   - runs the full checks in a clean environment (`env -i`, the Node `package.json` `engines.node` pins, under
     `/home/agent/t3-fork-builds/toolchain`, non-hidden `TMPDIR`); a failure that also fails on `<T>` itself
     is upstream's and does not block;
   - migrates a copy of dev2's database (`sqlite3 -readonly … ".backup"` to a non-tmpfs directory) with the
     rebased build: the ledger must equal upstream's numbered migrations and both fork indexes must exist;
   - pushes with `git push fork sync/<T>` (never `origin`, which may be upstream) and opens the PR on
     mediavee/t3code. Its diff mixes upstream's changes in, so the body carries what to review instead: the
     fork/main SHA it was rebased from, `git range-diff <old base>..<old fork/main> <T>..sync/<T>` (old base:
     `git merge-base <old fork/main> <T>`), the commits that conflicted with their files, and the dropped ones.
3. **Review.** Cross-family review (Gemini 4 Neon, thought level high) of the range-diff: each conflicted
   commit, and the fork commits upstream's changes touch in core paths (`apps/server/src/orchestration-v2/`,
   `apps/server/src/peer/`, `apps/server/src/persistence/`, `packages/contracts/`, `packages/provider-*`).
   One fix round, folded into the commits it fixes; the lead checks the new range-diff, comments
   `Review of record: <head> mergeable`, then lands it with platform's
   `scripts/fork-land <T> <old fork/main> <head> [--drop <old sha>]...` (the guard refuses any other
   force-push of main): it pushes only if fork/main has not moved, `<head>` is `<T>` plus linear commits and
   every old fork commit survives, except the dropped ones the PR names. GitHub then marks the PR merged.
   Never `gh pr merge` or `ship`: each would rewrite or merge the commits. If fork/main moved meanwhile,
   rebase the new fork commits onto `sync/<T>` first.
   A P1 left after the fix round, a red gate or a conflict the worker cannot resolve: land nothing and
   ask the owner.
   From here on `<T>` is landed: a failure in steps 4-5 is reported in this thread and fixed there.
4. **Build.** Give both build workers the new fork/main SHA and check both archives carry the same
   `<version>`. Darwin arm64 archive and desktop DMG on the mini (a worker in this project; `RUSTC_WRAPPER=`
   for cargo), linux-x64 archive on dev2, each smoke-tested in a sandbox `HOME`. Run the desktop build under
   `agentsafe run --env t3code-fork-mac-signing --`: `scripts/sign-macos-fork.ts` signs it with the fork's own
   certificate, which the Mac app's Update button needs (macOS refuses an ad hoc signed update). Publish
   `v<version>` on mediavee/t3code as a full release with `--latest` (the desktop feed reads
   `releases/latest/download`, which skips prereleases) carrying `nightly-mac.yml`, the `.zip` it names, the
   `.dmg`, `t3-<version>-darwin-arm64.tar.gz`, `t3-<version>-linux-x64.tar.gz` and one `SHA256SUMS`. The
   desktop and server Update buttons then offer it and servers stage it, but nothing installs without a click
   or step 7.
5. **Prepare the deploy.** A mediavee/infra PR moving `T3_VERSION` and `T3_SERVER_VERSION` in
   `dev2/agent-bootstrap.sh` and the versions in `macmini/services/t3code.md` and `macmini/agent-stack.md`;
   do not merge it.
6. **Ask.** Unless the request already gave the "go", ask the owner in this thread: version, what
   upstream brought, conflicts and how they were resolved, the review's residual risks, and "go ?". A newer
   sync that reaches this step supersedes earlier ones: the newer thread closes their infra PRs and says so.
7. **Deploy on "go".** In order dev2, the infra PR, the MacBook, and the mini last because the lead's thread
   runs there. By default each host switches only when its T3 has no active turn:
   `t3-deploy-when-idle <version>` (`~/.local/bin` on dev2; a one-shot LaunchAgent on the mini; on the MacBook
   the app's Update button, or a worker and a one-shot job that swaps the app). The owner may ask for an
   immediate update instead: `t3 update --yes <version>` interrupts the running turns, which T3 then resumes.
   After each host: `serverVersion`, the migration ledger, both fork indexes, providers usable. On a failed
   check, put that host back on the previous version and stop.
8. **Close.** Archive the earlier sync threads, delete landed branches and temporary files, report.
