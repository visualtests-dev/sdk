# @visualtests/cli

The `visualtests` command uploads a directory of screenshots (and the `visualtests.json` sidecar
`@visualtests/playwright` writes) to visualtests, then waits for the comparison.

```bash
pnpm exec visualtests upload visualtests --suite pages
```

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
      fetch-depth: 50 # the ancestors visualtests compares against
  # … install dependencies and run your Playwright tests …
  - run: pnpm exec visualtests upload visualtests --suite pages
```

On a pull request the CLI reads the pull request and its head commit from the event, so the check
run and comment land on the pull request. Shards of one job (`--shard`, `--shards`) join one build.

Run `visualtests --help` for every option.

## Early access

visualtests is in early access: [request access](https://github.com/visualtests-dev/sdk/issues/new?template=early-access.yml)
for your organization's repositories.
