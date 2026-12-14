# @visualtests/playwright

Deterministic screenshots for visualtests, from Playwright tests or from Ladle stories. Capture
writes each screenshot as a PNG with a small sidecar file beside it (its name, ignore regions and
browser details); `visualtests upload <dir>` sends them. Capture never touches the network, so
Playwright's sharding and retries work as usual.

Upload the whole suite, though: a build is the suite's complete set. Playwright empties
`test-results` at the start of every run, so after a run of only some tests (`--last-failed`,
`--grep`) it holds only their screenshots, and a build uploaded from it reports every other
screenshot as removed. Re-run the whole suite before uploading. By default, a build that removes
at least 20 screenshots and more than 10% of its reference fails until the changes are approved.
For a deliberate cleanup, upload a new build with `--allow-removals`.

Every screenshot is:

- **stabilised:** animations, transitions and the caret off (injected CSS plus Playwright's
  `animations: "disabled"`); then up to 5 s for the network to go idle (`networkIdleTimeout`), up
  to 10 s for web fonts and images to load (`assetTimeout`; lazy images made eager), and the page
  the same size on two consecutive checks. A wait that runs out doesn't fail the capture: the
  result's `stabilized` says which, and the double capture below catches what moved;
- **frozen** when you ask (the fixture and `captureLadle` do by default): `Date` fixed through
  `page.clock`, `Math.random` seeded, and optionally timers stopped. The fixture freezes every
  test's `page` as it's made, so before a `beforeEach` hook or the test navigates;
- **masked:** `mask` elements are painted over and `ignore` elements left visible; both become
  ignore rectangles in image pixels (scroll offset and device scale factor included) that the
  comparison skips;
- **checked:** captured twice; if the two differ, it's marked `unstable` and the reviewer sees it;
- **described:** browser and version, viewport, device scale factor, OS and architecture are
  recorded, so a comparison can show when the environment changed.

Install it with the CLI that uploads its screenshots, `pnpm add -D @visualtests/playwright
@visualtests/cli` (or `npm install -D`). `@playwright/test` (>= 1.50) is a peer dependency. Install
the browser once with `pnpm exec playwright install chromium`.

## In Playwright tests

```ts
// tests/visual.spec.ts
import { expect, test } from "@visualtests/playwright";

test("pricing page", async ({ page, visualtests }) => {
	await page.goto("/pricing");
	await expect(page.getByRole("row", { name: /Pro plan/ })).toBeVisible();
	await visualtests.screenshot("pages/pricing", {
		fullPage: true,
		mask: [".live-chat", page.getByTestId("avatar")], // painted over and ignored
		ignore: [".carousel"], // ignored, left visible
	});
});
```

Here the Pro plan row appears when pricing data has loaded. Use a Playwright assertion for the
content your own test needs to see. A loading screen can look identical in two successive captures.

```ts
// playwright.config.ts: options for the fixture
import { defineConfig } from "@playwright/test";
import type { VisualtestsOptions } from "@visualtests/playwright";

export default defineConfig<VisualtestsOptions>({
	use: {
		visualtestsFreeze: { time: "2026-01-01T00:00:00Z" }, // or false; { timers: true } stops timers too
	},
});
```

```bash
pnpm exec playwright test
pnpm exec visualtests upload test-results --suite pages
```

Each screenshot goes into its test's own output folder under `test-results` (Playwright's
`testInfo.outputDir`), as `<name>.png` with `<name>.png.visualtests.json` beside it, as it's
taken: workers share no file, there is no `afterAll` to forget, and since Playwright empties
`test-results` at the start of a run, screenshots of removed tests never linger. Upload reads only
the PNGs that have a sidecar, so Playwright's own failure screenshots and traces there are left
alone. Set Playwright's `outputDir` to move the folder.

With several projects (say `desktop` and `mobile`), which run the same tests, each project's
screenshot names start with its name (`mobile/pages/pricing`). With one project, names are used as
given.

A name belongs to one test. Upload refuses a name two different tests took, and names differing
only in case, which macOS and Windows store as one file; it names both tests. A retried test leaves
each attempt's screenshot, and its last attempt counts; with `--repeat-each`, the last repeat.
Names are file paths: `: * ? < > | \ "` and control characters are refused, since Windows can't put
them in a file name.

Without the fixture: `screenshot(page, name, options)`, `stabilize(page)` and `freeze(page)` (call
`freeze` before `page.goto`). Compose the fixture into your own with `test.extend(fixtures())`.

### Sharded in CI

Playwright's shards are counted from 1 and the upload's from 0. Each shard uploads its own
screenshots, and the shards of one job join one build:

```yaml
strategy:
  matrix:
    shardIndex: [1, 2, 3, 4]
steps:
  - uses: actions/checkout@v5
    with:
      fetch-depth: 201 # the last 200 commits, among which the build finds its reference
  # … install dependencies …
  - run: pnpm exec playwright test --shard=${{ matrix.shardIndex }}/4
  - run: pnpm exec visualtests upload test-results --suite pages --shard $(( ${{ matrix.shardIndex }} - 1 )) --shards 4
```

The last shard to upload waits for the result. A re-run starts a new build: re-running only the
failed jobs is fine, because shards whose jobs don't upload again are reused from the previous
attempt's build a few minutes after the last one that does.

## Ladle stories

```bash
pnpm exec ladle build
pnpm exec visualtests-capture ladle build --out visualtests     # a build directory, served locally
pnpm exec visualtests-capture ladle http://localhost:61000 --out visualtests   # or a running Ladle
pnpm exec visualtests upload visualtests --suite components
```

Every story in `meta.json` is captured at every viewport (default `desktop=1280x800` and
`mobile=390x844`) as `stories/<story id>/<viewport>`, full page. Options: `--viewport
name=WIDTHxHEIGHT[@SCALE]` (repeatable), `--include` and `--exclude` (story id patterns with `*`),
`--concurrency`, `--timeout`, `--no-stability-check`. From code: `captureLadle({ buildDir | url,
outDir, viewports, include, exclude, concurrency })`.

A story is captured once it has rendered: Ladle has set `data-storyloaded` **and** removed its
Suspense spinner (the attribute comes first, when the story module loads), React has no work
queued (the story renders a commit after the spinner goes), and the story's `waitFor` selector,
if it has one, is on the page. A story counts as having thrown when the page has an uncaught
error or unhandled rejection (not the browser's "ResizeObserver loop" notice), or when Ladle's
error boundary rendered nothing and React logged an error; one that renders nothing without an
error is reported as rendering nothing.

Stories can set options under `meta.visualtests` (Ladle reads `meta` statically, so use literals):

```tsx
export default {
	meta: { visualtests: { viewports: ["desktop"] } }, // names from the capture's list, or { name, width, height, deviceScaleFactor }
} satisfies StoryDefault;

Dashboard.meta = { visualtests: { mask: [".clock"], ignore: [".sparkline"], waitFor: ".chart[data-ready=true]" } };
Experimental.meta = { visualtests: { skip: "not ready" } };
Modal.meta = { visualtests: { fullPage: false } };
```

In this example the story sets `data-ready="true"` on the chart when its series have rendered.

A story that throws, renders nothing, isn't found, never finishes rendering, or has invalid
options is reported with the reason and the run exits 1; every other story is still captured.

## Why a separate binary

`visualtests-capture` lives in this package rather than as `visualtests capture-ladle`, so the
upload CLI stays free of Playwright and its browsers: CI jobs that only upload, and users of other
capture tools, don't install them. Capturing and uploading stay separate steps either way.

## Sidecar format

Each `<file>.png` has its own `<file>.png.visualtests.json` beside it:

```json
{
	"version": 2,
	"name": "pages/pricing",
	"sha256": "9f2c…",
	"ignore": [[182, 114, 87, 16]],
	"meta": {
		"browser": "chromium",
		"browser_version": "160.0.8195.19",
		"viewport": "1280x800",
		"device_scale_factor": 1,
		"os": "linux",
		"os_version": "6.8.0",
		"arch": "x64"
	},
	"unstable": true,
	"test": { "id": "4b1e…", "title": "pricing.spec.ts › pricing", "retry": 0, "repeat": 0 }
}
```

The schema is `ScreenshotSidecarSchema` in `@visualtests/shared`. `visualtests upload` uploads
the PNG as `name` (its path under the directory when there is none), applies `ignore` and `meta`,
and sends `unstable` as `meta.unstable`. `sha256` is the PNG's: upload refuses a sidecar beside
another image, which a capture stopped between writing the two leaves. `test` (written by the
fixture) is for the checks on names and isn't uploaded. Each file is written whole to a temporary
file and renamed into place, the sidecar first, so neither is ever seen half-written.

When a directory has no sidecars, upload sends every PNG under it, named by its path, and still
reads the single `visualtests.json` (version 1) that earlier versions of this package wrote.
