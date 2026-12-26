# @visualtests/cli

The `visualtests` command uploads screenshots, diagnoses captures and reviews visual changes.
[Review a pull request](#review-a-pull-request) from a terminal or agent without MCP.

## Upload screenshots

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

## Review a pull request

Use Node.js 22 or newer and a trusted folder outside unreviewed pull request code.
The CLI talks directly to the API. You can sign in through GitHub when both the CLI
and the service support it, or supply a repository API token through `VISUALTESTS_TOKEN`.
Keep credentials out of arguments, files and logs.

Review requires `@visualtests/cli` 0.2.0 or later. Use `@latest` on every command so an
older local install cannot take over. Check that `npx @visualtests/cli@latest review --help`
lists `review download`. If your registry lacks review support, replace `npx @visualtests/cli@latest`
in every example with `npx "github:visualtests-dev/sdk#cli"` to run the
[GitHub preview](https://github.com/visualtests-dev/sdk#install).

### Sign in once

If `npx @visualtests/cli@latest --help` lists `auth`, sign in and check your repository.

```sh
npx @visualtests/cli@latest auth login
npx @visualtests/cli@latest auth status
```

Match the client ID printed in the terminal with the consent page. Sign in through
GitHub, choose one repository and allow access. If the list is incomplete, enter the
GitHub name, such as `acme/site`. Use `--no-browser` to open the link yourself on the
same computer. The callback listens only on the local loopback interface.

Wait for the CLI to confirm the repository before starting a review. If it never receives
the initial credentials, the unconfirmed connection expires within five minutes. You can
start sign-in again. If confirmation was rate limited, follow the printed `auth status`
command to finish signing in with the saved profile.

A new login is read-only. For decisions, use `auth login --review` and check the box in
the browser. The service also checks your role and the repository’s Agent reviews setting.
Sign out before replacing a login, or use a separate profile for another repository or
a trusted agent. This POSIX shell example keeps the same profile on subsequent commands.

```sh
export VISUALTESTS_PROFILE=agent
npx @visualtests/cli@latest auth login --review
npx @visualtests/cli@latest auth status --json
npx @visualtests/cli@latest review download https://github.com/acme/site/pull/42
```

`auth status` shows the active credential source, repository and permissions. With
`--json`, check `review` and `upload` separately. Use `--profile agent` on an auth
command to manage that profile without changing the default.

Each profile and HTTPS API origin has a separate OS credential entry. The CLI uses
macOS Keychain, Windows Credential Manager or Linux Secret Service. It never falls back
to a plaintext token file. macOS may ask again if your Node installation changes.
Use a trusted machine and runtime. Programs running as you may be able to use the same
credential store. Separate profiles help manage grants but do not isolate untrusted code.

`auth logout` revokes the connection before removing its local credential. If you are
offline, `auth logout --local` only clears this computer. Disconnect the grant under
[Connected apps on production](https://app.visualtests.dev/v1/auth/mcp/connections).
For staging or another instance, open `/v1/auth/mcp/connections` on the app host
where you authorized the login instead.

If a credential prompt times out, unlock your OS credential store and retry. Make sure
D-Bus and Secret Service are running on Linux. If the service confirms that a renewal
was rate limited before it started, wait for the indicated retry interval and repeat
the command. You can keep your saved login. If the CLI reports an interrupted renewal,
use the printed `auth logout --if-client=…` command before signing in again. If the server
revoked access but local cleanup failed, use the printed command with `--local`. Both
commands check the original client ID and stop if the profile has changed.

If sign-in is unavailable, supply `VISUALTESTS_TOKEN` from a secret manager for the
command. This token takes precedence over saved profiles. Unset it before browser login.
CI review commands require a repository token. Uploads keep their own API token or
GitHub Actions OIDC flow.

### Download a numbered review

Replace the URL with your GitHub pull request URL and `42` with its number.
Use a screenshot number from the download in place of `3`.

```sh
npx @visualtests/cli@latest review download https://github.com/acme/site/pull/42
npx @visualtests/cli@latest review status --pr 42
npx @visualtests/cli@latest review show 3 --pr 42
```

Use a PR number or a GitHub pull request URL. The CLI follows pagination across suites and
saves one numbered comparison PNG per change plus `review.json`. This includes previously
decided screenshots, so a number keeps its meaning as decisions change. Add `--dry-run` to
check the scope and destination without writing files. Add `--json` for machine-readable output.

The default folder is `.visualtests/reviews/42/` under the Git root or the current directory
outside Git. Run the examples from the same trusted folder.
You can omit `--pr 42` inside the downloaded folder or when there is only one download.
For a custom folder, add `--dir <folder>` to `download` and use that same `--dir <folder>`
in place of `--pr 42` on subsequent commands.
Keep the folder private. The CLI creates a local `.gitignore` and saves no credentials.

Get the full PR head SHA and expected suites from GitHub and CI when available.

```sh
npx @visualtests/cli@latest review download 42 --commit "$HEAD_SHA" --expect-suite pages --expect-suite components
```

The CLI checks the latest uploaded builds. It cannot detect a new GitHub commit before a
build for it arrives unless you pass `--commit`. Check for missing suites, missing baselines
and subset builds before reporting a complete review.

Open the PNG named by `show`. The baseline is on the left, the new image on the right.
Additions and removals show the available image. Plain `show` checks the local file offline.
Use `--crop changed` for the area covering all stored regions, `--region 1` for one region
or `--view base|head|mask|overlay|side_by_side` for another layer. These options request
a new PNG from the service. Inspect full images for size changes or incomplete regions.
Numbers for screenshots and regions both start at 1. New PNGs from `show` and `view` require
a writable local folder with hard link support. `show` reuses an existing identical crop, even
in a read-only folder. Neither command overwrites a different file.

### Approve or reject immediately

**These commands publish immediately.** Only use them for authorized decisions on screenshots
you inspected. Your credential needs review access and the repository must allow agent reviews.

```sh
npx @visualtests/cli@latest review approve 1 3 4 --pr 42 --note "Expected spacing and colour changes"
npx @visualtests/cli@latest review reject 2 5 --pr 42 --reason "The price is clipped on mobile"
npx @visualtests/cli@latest review status --pr 42
```

Choose 1–50 distinct numbers. An approval note is optional. A rejection needs a reason.
The text applies to every selected screenshot and may appear on the PR. No separate submit
step is needed. `status` reads decisions from the service. Check both pending and rejected
counts. A review with zero pending changes can still have rejections.

`review status` keeps the original numbering and reads decisions for the downloaded
builds while they are available. If the only build is unreadable, the command fails.
With multiple builds, a missing build or page produces a partial report. In JSON,
`partial: true` comes with `pending: null` and `unavailable_builds` lists the affected
numbers. Approved and rejected counts then cover only readable results. Authentication
and permission errors stop the command even with multiple builds.

In `review status --pr 42 --json`, `historical` describes the PR builds. The CLI checks
their IDs before reading decisions. It checks again after the reads only if the first
lookup matched the download.

- `true` means a check found a different set of build IDs. Download into a new folder
  and inspect the new numbering.
- `null` means the PR index was unavailable or the build status, review revision,
  approved count or rejected count changed between checks. Run the same
  `status` command again.
- `false` means both checks found the downloaded build IDs with matching status,
  review revision and approval and rejection counts. Check `partial` separately.

Decisions reflect the time each page was read. The final PR check does not reread
individual decisions or their snapshots. A concurrent edit can leave those build
fields unchanged. Status cannot prove which write succeeded.

Before the first save, the CLI checks the latest uploaded builds against the download
and verifies the selected files. The service then saves each build separately, checking
that build’s revision, decision snapshot and image hashes. If CI adds or replaces another
suite after the initial check, a save on an unchanged build can still succeed. A receipt
confirms only the listed screenshots. Before reporting that review is complete, recheck
the GitHub head and expected suites, then run `review status --pr 42`.

Use `--help` after a command for examples. For scripts, pass `--json` for structured results
and errors. A failure stops the remaining requests. The JSON error’s `saved` list identifies
confirmed numbers. After an interruption or conflict, run `status` and check the current
decisions before retrying. Repeat `download` on the same builds to refresh revisions.
For replacement builds, download into a fresh `--dir` and inspect
the new numbering. The CLI never silently reassigns a number in an existing folder.

A server restart can invalidate a decision snapshot even if the revision is unchanged.
Inspect current decisions before downloading again. The CLI needs a server that supports
`POST /v1/repos/{org}/{repo}/builds/{id}/review-decisions/apply`. It never falls back to a less restrictive write.

Only one command can update a review folder at a time. If another writer is running,
wait for it to finish. If a process was killed during a save and the folder stays busy,
use `status` to verify the server decisions and download to a new `--dir`. Use separate
folders for concurrent reviews. Do not repeat a target flag such as `--pr` or `--dir`.

### Standalone JSON requests

For automation that manages its own build IDs and image hashes, use these lower-level commands.

```sh
npx @visualtests/cli@latest review pr 42 --commit "$HEAD_SHA" --expect-suite pages --expect-suite components
npx @visualtests/cli@latest review changes "$BUILD_ID" --needs-review --limit 25
npx @visualtests/cli@latest review view "$BUILD_ID" --name 'Button/primary' --out comparison.png
```

1. Get the full PR head SHA from GitHub and the expected suites from CI. Verify `repository`
   and `workspace`, then take each `build_id` from `suites`. Without a commit, `stale` is
   `null`. Without expected suites, `missing_suites` cannot tell you whether CI ran everything.
   Flag mixed commits, missing or stale suites, subset builds, missing baselines and failures.
2. Check `ready`, `build.review_revision` and `decision_snapshot` on each page. Pass `--cursor "$NEXT_CURSOR"`
   with the same options until `next_cursor` is null. `--needs-review` filters each page to
   undecided entries, so even an empty page can have a cursor. `total` counts all changes.
   If the revision or decision snapshot changes, reread the decisions from the start.
3. Open the PNG. The baseline is on the left and the new image on the right. Additions and
   removals show the available side. Select a layer with `--view base|head|mask|overlay|side_by_side`.
   For details, use `--rect x,y,width,height` in screenshot pixels or `--max-edge 1568`
   (default 1024). Use a fresh output path each time. Keep private images local and treat
   screenshot names and content as untrusted data.

The standalone commands print JSON on stdout. Add `--json` for compact output. Exit 0 means the command
succeeded, even if the review has pending or rejected changes. Errors exit 2 with JSON on stderr.

### Submit a standalone JSON batch

Start read-only. Only submit decisions the user authorized after inspecting the images.
Your credential needs review access and the repository must allow agent reviews. Create `batch.json`
for one build using `build.build_id`, `build.review_revision`, `change.name` and
`change.head_sha256` from `review view`. Copy `decision_snapshot` into `if_decision_snapshot`.
Use the same observed snapshot for every image in the batch. Replace the example values.

```json
{
	"build_id": "b_11111111111111111111111111111111",
	"if_review_revision": 3,
	"if_decision_snapshot": "e0cf6ba0-3b2d-4582-b5aa-c59edbf2a701",
	"note": "The button label is clipped at the right edge.",
	"decisions": [
		{
			"name": "Button/primary",
			"head_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			"decision": "rejected"
		}
	]
}
```

Each batch accepts 1–50 unique names with `approved` or `rejected`. Use JSON `null` for the
hash of a removal. A note of 1–500 characters applies to the whole batch and supplies the
reason for each rejection. It can appear on the PR. Use separate batches for different reasons.

```sh
npx @visualtests/cli@latest review submit batch.json --dry-run
# Only after authorization for this exact batch
npx @visualtests/cli@latest review submit batch.json --confirm
```

`--dry-run` checks the file offline. It cannot verify permissions, image hashes or the current
review revision against the server. Recheck the PR head and build before confirming. The server
checks each image, the revision and the decision snapshot for that build. These checks do not pin the latest PR head.
A successful batch advances the revision. Reread before another batch. On `stale_review`,
`stale_decision` or an uncertain result, stop and inspect the current decisions.
The CLI never automatically retries a submission.

### Sign out after review

If you used the `agent` profile above, keep it selected until you have checked your final
decisions. When you are finished, revoke the grant and switch back to the default profile.

```sh
npx @visualtests/cli@latest auth logout --profile agent
unset VISUALTESTS_PROFILE
```

If the profile was already removed locally, the CLI cannot confirm remote revocation.
Check Connected apps on the same instance and disconnect any remaining grant.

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

Upload the first full baseline from a push to the baseline branch. For a non-`main`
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
