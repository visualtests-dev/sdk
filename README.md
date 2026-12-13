# @visualtests/cli

The `visualtests` command uploads a directory of screenshots to visualtests, then waits for the
comparison.

```bash
pnpm add -D @visualtests/cli   # or: npm install -D @visualtests/cli
pnpm exec visualtests upload test-results --suite pages
```

Where `@visualtests/playwright` captured, each screenshot is a PNG with a
`<file>.png.visualtests.json` sidecar beside it, giving its name, ignore regions and browser
details; only those PNGs are uploaded, so Playwright's own failure screenshots in `test-results`
aren't. A name two different tests took (or names differing only in case) fails the upload, naming
both tests; of a retried test, the last attempt counts. A directory without sidecars (another
tool's PNGs) is uploaded whole, each PNG named by its path without `.png`.

It talks to `https://api.visualtests.dev` unless `--api` or `$VISUALTESTS_API` says otherwise.

Only images that visualtests doesn't already have are sent, packed into a few requests. The exit
code is 0 when the build is done, 1 when it failed (or, with `--fail-on-changes`, needs review), and
2 for bad usage or an error.

## In GitHub Actions

Give the job `id-token: write` and the CLI uploads with the job's GitHub OIDC token, which it asks
GitHub for itself: no secret to store, and no token step. The repository must be enrolled in
visualtests through its GitHub App. Elsewhere, set `VISUALTESTS_TOKEN` (or `--token`) to an API
token.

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
shallow, and the build may find no reference to compare with.

On a pull request the CLI reads the pull request and its head commit from the event, so the check
run and comment land on the pull request. A pull request from a fork gets no OIDC token from
GitHub (nor secrets), so it can't upload; its screenshots are compared once the change is on a
branch of the repository.

Shards of one job join one build. `--shard` is counted from 0 and Playwright's `--shard=i/n` from
1, so a shard uploads with `--shard $((i - 1)) --shards n`. The last shard to upload waits for the
result; the others say which shards the build still waits for. A re-run starts a new build;
re-running only the failed jobs is fine, because shards whose jobs don't upload again are reused
from the previous attempt's build a few minutes after the last one that does. Outside GitHub
Actions, give every shard the
same `--nonce`; jobs of a matrix that upload the same suite without sharding it need a `--suite`
each.

Elsewhere the branch comes from GitLab, Buildkite, Jenkins or CircleCI's variables, else git; on
a detached HEAD with none of them, pass `--branch`.

The CLI waits up to 10 minutes for the result (`--timeout <minutes>`). If the build is still
running then, it prints where to find it and exits 0, or 2 with `--fail-on-changes`, since the
result isn't known.

Run `visualtests --help` for every option.

## Early access

visualtests is in early access: [request access](https://github.com/visualtests-dev/sdk/issues/new?template=early-access.yml)
for your organization's repositories.
