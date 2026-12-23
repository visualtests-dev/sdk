# Changelog

Each release of the SDK's packages on npm, newest first. Builds between releases carry a
prerelease version (`0.1.1-dev.g<commit>`) and install only from this repository's branches.

## @visualtests/cli 0.2.0 (2026-12-23)

- Review pull requests from a terminal or coding agent with a repository token. Use
  `review download` to save numbered comparisons, `review show` to inspect a screenshot
  or crop, and `review status` to check decisions on the downloaded builds.
- `review approve` and `review reject` publish immediately for one or more screenshot
  numbers. Saves are separate per build. After an interruption, check the confirmed
  numbers and run `review status` before retrying. See the [review guide](packages/cli#review-a-pull-request).
- `diagnose` identifies Storybook captures and can prepare a local rerun when the
  sidecar includes the replay settings.
- Upload summaries omit the region count when change outlines are unavailable.

## @visualtests/cypress 0.1.0 (2026-12-15)

- First Cypress SDK release. Capture a page or element by name with `cy.visualScreenshot()`.
- Keep the final passing attempt's captures available for an explicit CLI or GitHub Action upload.
  Cypress's ordinary screenshots and failure images stay available for debugging.

## @visualtests/capture 0.1.0 (2026-12-15)

- First npm release of the standalone Ladle capture CLI. Capture a static Ladle build or a running
  Ladle instance and write PNGs and Visualtests sidecars at desktop and mobile sizes. Run `visualtests-capture install`
  to set up matching Chromium. Capture runs without `@playwright/test`.
- Use `--list --json` to check the screenshot names before capture. Filter by story or split the
  suite across CI jobs with `--shard`. Set story-specific viewports, masks, and readiness selectors
  in Ladle metadata.
- A failed refresh preserves the previous complete capture so you can diagnose the failure before
  uploading again.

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
