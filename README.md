# @visualtests/cli

The `visualtests` command uploads a directory of screenshots to visualtests, then waits for the
comparison.

```bash
pnpm add -D @visualtests/cli   # or: npm install -D @visualtests/cli
pnpm exec visualtests upload test-results --suite pages
```

With `@visualtests/playwright` or `@visualtests/capture`, each screenshot is a PNG with a
`<file>.png.visualtests.json` sidecar beside it, giving its name, ignore regions and browser
details; only those PNGs are uploaded, so Playwright's own failure screenshots in `test-results`
aren't. A name two different tests took (or names differing only in case) fails the upload, naming
both tests; of a retried test, the last attempt counts. A directory without sidecars (another
tool's PNGs) is uploaded whole, each PNG named by its path without `.png`.

An empty shard in a multi-shard run finalizes with zero screenshots. An empty single-shard run
fails so a wrong output directory is visible. For repackaged Playwright output, pass
`--require-sidecars` to select captures from their metadata even when the folder was renamed. Preserve Playwright's `.last-run.json` when moving
artifacts so the uploader can identify an output directory even when it has no visual captures.

Run `visualtests upload test-results --suite pages --dry-run` to preview the selection offline,
without a token. Add `--json` for the sorted screenshot names, dimensions, ignore counts, unstable
flags, skipped PNG count and git/shard context. Pack and PNG byte totals assume all distinct images
are missing. Only the service knows which images it already has.

The default API is `https://api.visualtests.dev`. Use `--api` or `VISUALTESTS_API` for another
HTTPS origin (HTTP works on loopback). Blank values fall back to the next setting. The CLI
makes up to seven attempts for transient errors on reads, repeatable uploads and GitHub
token requests. Each fetch attempt has a five-minute limit. A request, including token
renewal, retries and backoff, has a ten-minute limit. The CLI waits up to one minute
in total per request for rate limiting and up to 30 seconds per wait for other retries.

An empty first build always fails. An all-empty matrix passes against an already empty baseline.
If it would remove even one screenshot, the service holds it for review by default. The service
also holds partial runs that remove at least 20 screenshots and more
than 10% of the reference. Both holds report `mass_removal`. Check that the entire suite ran. A reviewer
can approve the changes, or you can upload a new build with `--allow-removals` on every shard.
The suite setting `max_removed_ratio` changes the fraction.

Only images that visualtests doesn't already have are sent, packed into a few requests. The exit
code is 0 when the build is done, 1 when it failed (or, with `--fail-on-changes`, needs review), and
2 for bad usage or an error.

## Diagnose a local capture

Run from the original test project. For a capture saved at `artifacts/pricing.png`:

```bash
pnpm exec visualtests diagnose artifacts/pricing.png
pnpm exec visualtests diagnose artifacts/pricing.png --json
```

Both commands work offline. The report shows the readiness waits, whether the sampled pixels moved
within or outside ignores, which timeouts were configured, the crop origin in document CSS pixels,
the device scale, ignore rectangles and the recorded environment. A non-finite wait setting
appears as `null`. An unconfirmed crop origin is also `null`.
In the original checkout, the CLI resolves the local Playwright installation and prepares
`rerun_argv` for a process launcher. The command uses fresh temporary output and a line reporter,
so the original capture suite and reports survive. Tagged tests keep their structured identity
without an executable command. For known untagged tests Playwright 1.56 and later use a native test
list and an exact leaf title filter. Earlier runners get an exact title filter only for single-word, untagged tests outside a describe suite
when the project and test file names also contain no spaces. When the runner or an
unambiguous selector is unavailable, the report keeps the structured test identity. Selectors
containing resource URLs are omitted. When inspecting someone else’s capture, verify that the
selected config and test file belong to your trusted checkout before running the command.
Diagnosing a capture reads the sidecar and local package manifest without executing project code.

For a Ladle capture, the report identifies the story and its source line relative to the Ladle
project. For replay with the standalone capture preview, install this CLI from
`github:visualtests-dev/sdk#cli`. Run diagnosis from the original working directory with the
capture SDK installed. The rerun command selects the story recorded in the sidecar and writes
its viewports to fresh temporary output.
It uses the current contents of the build or server. When using a shared artifact, check its recorded source before executing the command. A command
uses a checkout-relative build path (including local filesystem links) or a loopback server at its root URL.
The text report escapes terminal control characters. A Ladle story or build selector containing
such characters retains its structured identity without a copyable command.
Custom browser or freeze setup requires the original programmatic capture. Ladle source and
rerun settings stay in the local sidecar.

For a Storybook capture, diagnose from the original working directory with the standalone capture
SDK installed. If the sidecar has replay settings for the local build, the command captures the
same story, viewport and mode in a fresh directory. Storybook replay settings stay in the sidecar.

A PNG is checked against the sidecar's hash when recorded. You can also pass a standalone
`.png.visualtests.json` sidecar. Older captures report whatever evidence was recorded.
Matching pixels show that the samples agree. Assert the content you expect in the test itself.

The upload includes any bounded readiness and motion observations recorded by the capture SDK.
Add `--share-rerun` to let reviewers and agents locate the Playwright test using its relative
file and config paths, project, line and title. Use it only for suites whose test identities you
want to share. A selector containing URLs, nonportable paths or excessive text stays local.
Frame files and traces stay local. The JSON dry run shows the selectors that would be uploaded in
`screenshots[].rerun_selector`.

## In GitHub Actions

Give the job `id-token: write` and the CLI uploads with the job's GitHub OIDC token, which it asks
GitHub for itself: no secret to store, and no token step. The repository must be enrolled in
visualtests through its GitHub App. If upload reports `this repository is not enrolled`, look for
the repository at `/setup` on the app for the workflow's API environment. For production, use
[Visualtests setup](https://app.visualtests.dev/setup). Rerun after enrollment. Elsewhere, set
`VISUALTESTS_TOKEN` (or `--token`) to an API token.

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 201 # the last 200 commits, among which the build finds its reference
  # … install dependencies and run your Playwright tests …
  - run: pnpm exec visualtests upload test-results --suite pages
```

With less history (`actions/checkout` fetches one commit by default) the CLI warns that the clone is
shallow, and the build may find no reference to compare with. If the warning persists with a depth
of 201, set `fetch-depth: 0` to fetch the full history. When there is no reference,
the upload, Action job summary and GitHub check report why. A first recorded build counts its
screenshots as added. If this repository has other suites, the message names a few and suggests a
close spelling. For an existing suite, check how many ancestors were supplied and whether a usable
build exists on that history. Older builds can lack this diagnostic.

Upload the first full baseline from a push or manual run on the baseline branch. For a non-`main`
baseline, pass `--base-branch` with the branch name on every upload from that branch. The flag
applies to the current upload. Before verifying PR runs, check that Baselines shows a passed or
accepted build on the intended branch.

If the suite already has a different base branch set, or another branch also uploads its own
baseline to the suite, set the suite's `base_branch` to the intended branch. An organization owner
or admin can send a same-origin `PUT /v1/repos/{org}/{repo}/suites/{suite}/settings` from their
signed-in app session (`https://app.visualtests.dev` in production). Use `Content-Type: application/json`
and a body such as `{"base_branch":"trunk"}`. A signed-in member gets `403 Forbidden`.

On a pull request the CLI reads the pull request and its head commit from the event, so the check
run and comment land on the pull request. A pull request from a fork gets no OIDC token from
GitHub (nor secrets), so it can't upload; its screenshots are compared once the change is on a
branch of the repository.

Shards of one job join one build. `--shard` is counted from 0 and Playwright's `--shard=i/n` from
1, so a shard uploads with `--shard $((i - 1)) --shards n`. The last shard to upload waits for the
result; the others say which shards the build still waits for. A re-run starts a new build;
re-running only the failed jobs is fine, because shards whose jobs don't upload again are reused
from the previous attempt's build a few minutes after the last one that does. If you change
`--allow-removals`, re-run all jobs. Outside GitHub Actions, give every shard the
same `--nonce`; jobs of a matrix that upload the same suite without sharding it need a `--suite`
each.

Elsewhere the branch comes from GitLab, Buildkite, Jenkins or CircleCI's variables, else git; on
a detached HEAD with none of them, pass `--branch`.

After finalizing a shard, the CLI waits up to 10 minutes for the result (`--timeout <minutes>`).
This wait includes poll intervals, token renewal, retries and reading responses. For a rerun
waiting to inherit shards, the timeout counts from the end of the settlement window.
If the wait expires, the build carries on. The CLI prints where to find it and exits 0,
or 2 with `--fail-on-changes` because the result is still unknown.

Run `visualtests --help` for every option.

## Early access

visualtests is in early access: [request access](https://github.com/visualtests-dev/sdk/issues/new?template=early-access.yml)
for your organization's repositories.
