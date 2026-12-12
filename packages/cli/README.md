# @visualtests/cli

The `visualtests` command uploads a directory of screenshots (and the `visualtests.json` sidecar
`@visualtests/playwright` writes) to visualtests, then waits for the comparison.

```bash
visualtests upload visualtests --suite pages
```

Only images that visualtests doesn't already have are sent, packed into a few requests. The exit
code is 0 when the build is done, 1 when it failed (or, with `--fail-on-changes`, needs review), and
2 for bad usage or an error.

## In GitHub Actions

Upload with the job's GitHub OIDC token: no secret to store. The repository must be enrolled in
visualtests through its GitHub App.

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: actions/checkout@v4
    with:
      fetch-depth: 50 # the ancestors visualtests compares against
  # … install dependencies and run your Playwright tests …
  - name: Upload screenshots
    run: |
      export VISUALTESTS_TOKEN="$(curl -sSf -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
        "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=visualtests" | jq -r .value)"
      pnpm exec visualtests upload visualtests --suite pages --api "$VISUALTESTS_API"
```

On a pull request the CLI reads the pull request and its head commit from the event, so the check
run and comment land on the pull request. Shards of one job (`--shard`, `--shards`) join one build.

Run `visualtests --help` for every option.
