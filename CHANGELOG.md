# Changelog

Each release of the SDK's packages on npm, newest first. Builds between releases carry a
prerelease version (`0.1.1-dev.g<commit>`) and install only from this repository's branches.

## @visualtests/cli 0.1.1 (2026-12-14)

- **Empty shards finish cleanly.** In a sharded run (`--shards` above 1), a shard that took no screenshots now finalizes its part of the build, free, instead of leaving the build waiting. A single-shard run with no screenshots still stops with an error. `--require-sidecars` uploads only screenshots the SDK captured, so Playwright's own failure screenshots are never uploaded by mistake.
- **Baselines are protected from partial runs.** A build that would remove at least 20 screenshots and more than the suite's removal limit (10% of its baseline by default) is held until someone approves the removals. An intentional bulk removal can be allowed explicitly.
- **Uploads ride out blips.** Uploads and the GitHub OIDC token request retry transient failures with backoff and jitter, and honor `Retry-After`, waiting at most 30 seconds.
- **Clearer errors.** When the API can't be reached, the error names the URL and the cause. A blank `VISUALTESTS_API` is treated as unset, and signed URLs never appear in diagnostics.
- The `visualtests` command's `bin` entry is written the way npm expects, so publishing no longer warns.

## @visualtests/playwright 0.1.1 (2026-12-14)

- Works with the CLI's new `--require-sidecars` option: every screenshot it captures carries the sidecar file that marks it as a visualtests capture.
- The `visualtests-capture` command's `bin` entry is written the way npm expects, so publishing no longer warns.

## @visualtests/cli 0.1.0 (2026-12-13)

- First release on npm.

## @visualtests/playwright 0.1.0 (2026-12-13)

- First release on npm.
