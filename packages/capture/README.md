# @visualtests/capture

Capture Ladle or Storybook stories and write PNGs with visualtests sidecars. The command uses
Playwright to drive Chromium. It runs with Node 22 or later.

## Storybook

For CI, copy the [Storybook workflow](https://github.com/visualtests-dev/action/blob/main/examples/storybook.yml). One Action step captures and uploads after your build. The commands below preview the same suite locally.

In a project using Storybook 10 or 11, install the capture preview and upload CLI. Build Storybook,
inspect the screenshot names, and capture the suite.

```bash
pnpm add -D github:visualtests-dev/sdk#capture @visualtests/cli
pnpm exec storybook build
pnpm exec visualtests-capture storybook storybook-static --list --json
pnpm exec visualtests-capture install
pnpm exec visualtests-capture storybook storybook-static --out test-results/storybook
pnpm exec visualtests upload test-results/storybook --suite storybook --require-sidecars --dry-run --json
```

Pass your build directory if you changed Storybook's output path. Capture opens each story in
its own iframe page, waits for Storybook to finish rendering and running its `play` function, and
writes `stories/<story id>/<viewport>.png` and a sidecar. It skips docs, attached tests and stories
tagged `!test`. The default browser viewport is `desktop=1280x800`. Repeat `--viewport` to choose the capture sizes,
including desktop if you want to keep it. The viewport toolbar sets the preview size in the Storybook
UI. Capture uses the selected browser dimensions and takes viewport screenshots by default. Add
`--full-page` to include the scrollable page.

If your Storybook defines a string-valued `theme` global, give each setting a mode name.

```bash
pnpm exec visualtests-capture storybook storybook-static --out test-results/storybook \
  --viewport desktop=1280x800 \
  --viewport mobile=390x844 \
  --modes '{"light":{"theme":"light"},"dark":{"theme":"dark"}}'
```

Use string-valued globals your Storybook defines. Storybook converts numeric strings in URLs to numbers,
so use mode values such as `compact`. A named mode writes
`stories/<story id>/<mode>/<viewport>.png`, so the themes can share one suite. Capture checks the
globals used to render each story and reports a mismatch before replacing the existing suite.

Use `--include` and `--exclude` with story ID patterns
to define your suite. For a one-off filtered pull request run, pass `--subset` to
`visualtests upload` with the same suite name. Run the full suite on your default branch.

If you need to keep the screenshots as CI artifacts, use the [separate capture and upload workflow](https://github.com/visualtests-dev/sdk/blob/main/examples/storybook/visual.yml). A failed story makes capture exit with an error and preserves the previous completed output. For a deployed URL or a screenshot at a specific point in an interaction,
use the [Storybook Playwright recipe](https://visualtests.dev/docs/#storybook).

For a local capture that needs a closer look, run `visualtests diagnose <png>` with the CLI preview
from `github:visualtests-dev/sdk#cli`. It prints a command for the same story, viewport and mode
in a fresh directory when the sidecar has replay settings. To record them, run capture from a
directory that contains the Storybook build, such as the project root with `storybook-static/`
inside it. Run the replay command from the same directory with the original build available.
With `--json`, pass the returned `rerun_argv` to your process launcher.

## Ladle

For CI, copy the [Ladle workflow](https://github.com/visualtests-dev/action/blob/main/examples/ladle.yml).
It captures and uploads in one step after your build.

In an existing Ladle project, install the preview build from the public SDK mirror.

```bash
pnpm add -D github:visualtests-dev/sdk#capture github:visualtests-dev/sdk#cli
pnpm exec visualtests-capture install
pnpm exec ladle build --outDir ladle-build
pnpm exec visualtests-capture ladle ladle-build --out visualtests
pnpm exec visualtests upload visualtests --suite ladle --require-sidecars --dry-run --json
```

On Linux CI, use `visualtests-capture install --with-deps` to install Chromium's system
dependencies too. For a running Ladle, pass its URL to `ladle` in place of `ladle-build`.
To install with npm, use `npm install -D --allow-git=root github:visualtests-dev/sdk#capture github:visualtests-dev/sdk#cli`.
On npm 12, run `npm ci --allow-git=root` in CI so it can install the Git dependency. Use `npx`
to run the commands. The dry run validates the PNGs and sidecars and lists the screenshots without
a token or an upload. Check the suite and screenshot names before wiring up CI.

For separate steps, copy the [Ladle CLI workflow](https://github.com/visualtests-dev/sdk/blob/main/examples/ladle/visual.yml).
Keep the same suite in your local preview and CI. After the workflow lands, wait for an accepted
build on your default branch before trying a visible change on a pull request.

Every story in `meta.json` is captured at every selected viewport (default `desktop=1280x800`)
as `stories/<story id>/<viewport>`, full page. Options: `--viewport
name=WIDTHxHEIGHT[@SCALE]` (repeatable), `--include` and `--exclude` (story id patterns with `*`),
`--concurrency`, `--timeout`, `--no-stability-check`. The [Playwright SDK](https://github.com/visualtests-dev/sdk/tree/main/packages/playwright#ladle-stories) also exposes `captureLadle()` for existing Playwright projects.

If your existing Ladle suite includes phone captures, pass both `--viewport=desktop=1280x800`
and `--viewport=mobile=390x844` when upgrading the standalone CLI to keep that coverage.

Add `--list` to preview screenshot names from a build directory or running Ladle. For a local build, listing reads `meta.json` directly without starting a server.
It needs neither Chromium nor an output directory. With `--list --json`, a valid selection returns
`screenshots`, `skipped` story IDs and `failed` entries. An individual invalid capture appears
in `failed` and sets exit code 1. Other valid captures can still run.

Bad arguments, a filter matching no stories, or conflicting PNG and sidecar paths make the whole plan invalid.
For those failures, `--list --json` returns a top-level `error` and exits 2. Capture preserves the
previous output. An unsharded capture that selects zero screenshots also leaves the previous
output in place. Each directory name and final filename, including the sidecar suffix, must fit in 255 UTF-8 bytes.
Paths must remain distinct after normalization and Unicode case folding. Capture checks the longest
destination paths while staging the new suite.
A listing describes the metadata at the time it is read. Capture reads it again from the
server that renders the stories. Use a completed, version-specific build directory and keep
it unchanged throughout capture so that the assets match the story settings, including masks.
Include linked visual assets inside the build. Capture reports any requested link that resolves
outside the build and preserves the existing suite.

For a captured Ladle PNG, `visualtests diagnose` shows the story ID and the source file and line
from Ladle's `meta.json`, when available. Use the upload CLI from `github:visualtests-dev/sdk#cli`
for preview support. Run it from the original checkout to get a command that captures just that
story into a fresh temporary directory with the original viewport settings.

A story is captured once it has rendered: Ladle has set `data-storyloaded` **and** removed its
Suspense spinner (the attribute comes first, when the story module loads), React has no work
queued (the story renders a commit after the spinner goes), and the story's `waitFor` selector,
if it has one, is on the page. A story counts as having thrown when the page has an uncaught
error or unhandled rejection (not the browser's "ResizeObserver loop" notice), or when Ladle's
error boundary rendered nothing and React logged an error; one that renders nothing without an
error is reported as rendering nothing.

Upload after a successful capture. If a refresh fails, the previous `stories/` stays in place
and `captured` is empty. On the first run, successful stories remain available for diagnosis.

Capture reserves `<outDir>/.vt/` while rendering and publishing. If capture is interrupted, first
check that it has stopped. If `stories/` is missing and `.vt/old/` exists, move `.vt/old/` back
to `stories/`. Move the interrupted `.vt/` directory outside the output before retrying.

If the new suite was published but removing the backup failed, the CLI prints a cleanup warning.
A complete capture still exits 0 and the SDK returns its screenshots and `cleanupWarning`.
Keep the new `stories/` and move the remaining `.vt/` outside the output before uploading or retrying.

Stories can set options under `meta.visualtests` (Ladle reads `meta` statically, so use literals).
With no `--viewport` flags, a story can select either built-in name, `desktop` or `mobile` (390 × 844).
When you pass viewport flags, story names refer to the viewports you passed.

```tsx
export default {
	meta: { visualtests: { viewports: ["desktop"] } }, // names from the capture's list, or { name, width, height, deviceScaleFactor }
} satisfies StoryDefault;

Dashboard.meta = { visualtests: { mask: [".clock"], ignore: [".sparkline"], waitFor: ".chart[data-ready=true]" } };
Experimental.meta = { visualtests: { skip: "not ready" } };
Modal.meta = { visualtests: { fullPage: false } };
```

In this example the story sets `data-ready="true"` on the chart when its series have rendered.
If a tall story exceeds the 40-million-pixel limit, set `fullPage: false` to capture the viewport
or use a smaller viewport or device scale. Capture reports which story and viewport exceeded the limit.

A story that throws, renders nothing, isn't found, never finishes rendering, or has invalid
options is reported with the reason and the run exits 1; every other story is still captured.

### Shard Ladle in CI

Use `--shard <index>/<total>` in a CI matrix or pass `shard: { index, total }` to
`captureLadle`. After applying the filters, the capture hashes each story ID to assign all
its viewports to one shard. Every job should use the same build, filters, viewports and shard
total. Use a separate output directory per job if they share a filesystem.

```yaml
strategy:
  matrix:
    shardIndex: [1, 2, 3, 4]
steps:
  # After checkout, dependency setup and the Ladle build:
  - run: pnpm exec visualtests-capture ladle build --out visualtests --shard ${{ matrix.shardIndex }}/4
  - run: pnpm exec visualtests upload visualtests --suite components --shard $(( ${{ matrix.shardIndex }} - 1 )) --shards 4
```

Capture indexes start at 1 and upload indexes start at 0. Upload every shard, including an
empty one, so the server can complete the build. Use `--list --shard <index>/<total>` to
inspect a shard's screenshot names before capture.
