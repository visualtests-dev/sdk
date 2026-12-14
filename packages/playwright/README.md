# @visualtests/playwright

Deterministic screenshots for visualtests, from Playwright tests or from Ladle stories. Capture
writes each screenshot as a PNG with a small sidecar file beside it (its name, ignore regions and
browser details); `visualtests upload <dir>` sends them. Capture writes locally. It can fetch images
again to detect animation. Playwright's sharding and retries work as usual.

Upload the whole suite, though: a build is the suite's complete set. Playwright empties
`test-results` at the start of every run, so after a run of only some tests (`--last-failed`,
`--grep`) it holds only their screenshots, and a build uploaded from it reports every other
screenshot as removed. Re-run the whole suite before uploading. An empty first build always fails.
An entirely empty sharded build fails pending review if it would remove even one screenshot.
It passes against an already empty baseline.
By default, partial runs that remove at least 20 screenshots and more than 10% of the reference
also require approval. For a deliberate cleanup, pass `--allow-removals` on every shard to skip
the removal hold.

Every screenshot is:

- **stabilised:** before each screenshot the SDK hides the caret and samples Web Animations,
  CSS animations and transitions in the document, open shadow roots and reachable iframes.
  Scroll-driven animations stay live. Effects on a pseudo-element also stay live
  when it animates its size or flex sizing. The stability check still compares those pixels.
  Finished effects and effects with zero playback rate keep their current frame. For other effects,
  finite animations show their end state and infinite animations show the underlying styles.
  Each sample is a snapshot. Between sampling and Playwright taking the screenshot,
  a new animation can appear mid-motion and a cancelled animation can still appear at
  its sampled position. Wait for asynchronous changes to finish before capture or
  disable those animations in your test fixture.
  Application animations keep their playback rates. The SDK reads underlying styles
  synchronously and reattaches the original effects before layout callbacks run.
  Callbacks can still finish or cancel an animation. Use a new page if cleanup fails.
  Before the readiness waits, SVG SMIL loaders pause at frame zero and finite SMIL animations
  pause at their end state.
  Seekable videos pause at frame zero. Paused videos without autoplay can keep their poster
  or stay unloaded with `preload="none"`. Load the video before capture if the frame matters.
  Live streams need a decoded current frame. The SDK waits for fonts and for images in the capture.
  It temporarily makes relevant lazy images eager, including offscreen images for a full-page
  screenshot. Fonts and images get up to 10 s (`assetTimeout`), with a separate budget of the same
  size for videos and animated images. Scrolling and sampling animation endpoints take place
  outside that budget. Expired waits are recorded in the sidecar. If image load handlers reveal
  other content, assert that the final content has loaded before capture. The SDK restores temporary changes
  even when capture fails. If both fail, the capture error is the `cause` of an `AggregateError`
  that also includes the cleanup error;
- **masked:** `mask` elements are painted over and `ignore` elements left visible; both are
  measured in the capture state and become ignore rectangles in image pixels (scroll offset and
  device scale factor included) that the comparison skips;
- **checked:** the SDK captures twice and flags a capture as `unstable` if the image size or
  region boundaries change, or if a pixel outside `ignore` changes by more than the default
  comparison threshold. This tolerates small rendering differences without altering the saved PNG.
  An unreadable pair of different PNGs also counts as unstable. The SDK saves the last PNG
  even when it detects motion. With `checkStability: false`, it captures once and skips the comparison.
- **described:** capture evidence records the browser and page viewport, the Node runner,
  and any renderer host details you supply.

Install it with the CLI that uploads its screenshots, `pnpm add -D @visualtests/playwright
@visualtests/cli` (or `npm install -D`). `@playwright/test` (>= 1.50) is a peer dependency. Install
the browser once with `pnpm exec playwright install chromium`.

## In Playwright tests

```ts
// tests/visual.spec.ts
import { expect, test } from "@playwright/test";
import { screenshot } from "@visualtests/playwright";

test("pricing page", async ({ page }, testInfo) => {
	await page.goto("/pricing");
	await expect(page.getByRole("row", { name: /Pro plan/ })).toBeVisible();
	await screenshot(page, "pages/pricing", {
		testInfo,
		fullPage: true,
		mask: [".live-chat", page.getByTestId("avatar")], // painted over and ignored
		ignore: [".carousel"], // ignored, left visible
	});
});
```

Here the Pro plan row appears when pricing data has loaded. Use a Playwright assertion for the
content your own test needs to see. A loading screen can look identical in two successive captures.

To capture one component, pass its Playwright locator or selector as `target`.

```ts
await screenshot(page, "components/plan", { testInfo, target: page.getByTestId("pro-plan") });
```

Playwright scrolls the element into view and captures its bounds. A missing target waits up to
your Playwright timeout, and a target matching several elements raises a strictness error.
During a reveal, intersection callbacks can still find the original animation on the element.
They may also see temporary effects in `getAnimations()`. If a callback starts asynchronous
work, scroll to the target and wait for that work to finish before calling `screenshot()`.
Choose either `target` or `fullPage: true`. Mask and ignore rectangles are clipped to the crop.
If their measured coordinates change during an element capture, the capture fails and asks you
to wait for the layout to settle. A portal outside the element's bounds falls outside the image.
An overlay covering the element appears as it does on screen.

Use Playwright's clock when a test needs a fixed date. Set both the date and seeded randomness
with `await freeze(page, { time: chosenDate })` before navigation. Ladle applies deterministic time and randomness
when it creates its story pages.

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

If a mask or ignore region moves while Playwright takes the saved frame, the SDK marks
that capture unstable and omits the uncertain rectangles from its sidecar.

Run one capture at a time per page. Use separate pages for parallel captures.

For animated GIF, APNG and WebP images, the SDK tries to show frame zero during capture.
It leaves a responsive image unfrozen if the replacement would change its intrinsic size.
It inspects up to 64 distinct image URLs and 32 MiB of response bodies per capture, divided
across frames. The browser can block the fetch or the replacement. Check
`stabilized.animatedImages` locally for unfrozen images. Only the count and masking advice
go into `meta.animated_images`. When bytes are unavailable, only `.gif` and `.apng` suffixes
trigger that advice. Choose a mask explicitly for other moving images, including an unreadable
animated `.webp` or an APNG served as `.png`.

Pass `testInfo` in Playwright tests to keep project, retry and rerun metadata. In a standalone
script, omit it and set `outDir` if you want a directory other than `visualtests`. The optional
`visualtests` fixture passes the test metadata automatically. Compose it with your own test
using `test.extend(fixtures())`.

### Upgrading capture scripts

Replace manual `stabilize(page)` and `restore(page)` calls with `screenshot(page, name, { testInfo })`
in tests. In standalone scripts, pass `outDir`. Run setup and readiness assertions before capture.
For direct Playwright screenshots, manage browser state with your own fixture. Replace
`setupVisualtests` and `visualtestsFreeze` with an explicit `freeze(page, { time })` call when
the test needs a fixed clock and seeded randomness.

Remove the old network, layout and DOM quiet options. Remove `settleMs` and `settleTimeout`
from Ladle story metadata and rebuild the bundle before capture or replay. Use the story's
`waitFor` selector when it needs to signal that it has finished rendering.

### Remote browsers

The Node runner and the renderer can run on different machines. Capture evidence records the
runner's OS, OS release, and Node binary architecture. Playwright supplies the browser name and
version, and the page supplies the viewport and device scale factor. The renderer host is unknown
unless the code provisioning the browser supplies its details.

If your browser image or provider configuration gives you the renderer's OS, pass it with the capture.

```ts
await screenshot(page, "pages/pricing", {
	rendererEnvironment: { os: "linux", arch: "x64" },
});
```

`os` is required when supplying renderer details. Include `os_release` and `arch` when known. Omit
unknown values.
The recorded browser, viewport, runner, and declared renderer details go into the sidecar.
They travel with the screenshot at upload and appear in the diagnostic JSON when Playwright
attaches a capture warning. Use the same option with
`visualtests.screenshot(name, options)` or the programmatic `captureLadle(options)`.

Rerun diagnostics show runner and renderer changes separately. Matching reported renderer details
and capture settings let the Tests page compare rerun bytes. If the renderer is unknown, the
same-commit rerun is marked incomparable. Visual review still compares the captured images.

### Diagnose a capture

Capture saves readiness and stability evidence beside the PNG. When a wait times out or
motion falls outside an ignore region, the Playwright report includes the diagnostic record
and the sampled, masked images. Set `reportImages: false` on the capture call or
`use: { visualtestsReportImages: false }` for the fixture to leave samples out of published reports.
The diagnostic JSON and local PNG are still available. Ignore regions leave pixels
visible. Use `mask` to cover sensitive elements before capture.
Use the CLI's `diagnose` command on the PNG to inspect the same record offline, including the
test identity. Version 2 of the diagnostic JSON puts the environment under
`capture_evidence.environment`. From the original checkout, the CLI prepares a rerun with isolated
temporary output.
A stable empty chart still needs the application's own readiness assertion.

### Fix a noisy capture

Run `diagnose` on the PNG and compare the two frames when the Playwright report has them.
`geometry_changed` means the image dimensions or a mask or ignore boundary moved.
`outside_ignore` means pixels changed visibly outside the recorded ignore regions.

- For a view that renders in stages, assert the expected row, image or chart state before capture.
  A loading screen can hold still in both frames.
- For a timer-driven view, install the [Playwright clock](https://playwright.dev/docs/clock)
  before navigation. If your test fixture configures the clock, have it pause timers or turn
  off its clock setup before installing your own. Use `runFor` with the clock paused to reach
  a known state, assert what the view shows and capture there. If a CSS transition still causes
  motion, disable that transition in the test fixture.
- When a remote response varies between runs, [route that request](https://playwright.dev/docs/mock)
  to a fixture or use a versioned asset. Assert that it rendered and keep its pixels in the comparison.

If moving content is outside the scope of the test, ignore its stable container. An ignore region
that follows a moving element can itself trigger `geometry_changed`.

The two-frame check covers one page load. Rerun from a fresh page with the same browser, viewport
and inputs, then make a deliberate visual change and check that the comparison shows it.
Run the full suite again before uploading after a filtered rerun.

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

Add `--list` to preview screenshot names from a build directory or running Ladle. For a local build, listing reads `meta.json` directly without starting a server.
It needs neither Chromium nor an output directory. With `--list --json`, a valid selection returns
`screenshots`, `skipped` story IDs and `failed` entries. An individual invalid capture appears
in `failed` and sets exit code 1. Other valid captures can still run.

A filter matching no stories or conflicting PNG and sidecar paths makes the whole plan invalid.
In this case `--list --json` returns a top-level `error` and exits 2. Capture preserves the
previous output. Each directory name and final filename, including the sidecar suffix, must fit in 255 UTF-8 bytes.
Paths must remain distinct after normalization and Unicode case folding. Capture checks the longest
destination paths while staging the new suite.
A listing describes the metadata at the time it is read. Capture reads it again from the
server that renders the stories. Use a completed, version-specific build directory and keep
it unchanged throughout capture so that the assets match the story settings, including masks.
Include linked visual assets inside the build. Capture reports any requested link that resolves
outside the build and preserves the existing suite.

For a captured Ladle PNG, `visualtests diagnose` shows the story ID and the source file and line
from Ladle's `meta.json`, when available. Run it from the original checkout to get a command that
captures just that story into a fresh temporary directory, using the original viewport settings.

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
	"meta": { "viewport": "1280x800" },
	"capture_evidence": {
		"version": 1,
		"target": "viewport",
		"width": 1280,
		"height": 800,
		"frames_sampled": 2,
		"readiness": { "checked": ["assets", "media"], "timed_out": [], "application": "unknown" },
		"motion": "outside_ignore",
		"environment": {
			"browser": { "name": "chromium", "version": "160.0.8195.19" },
			"viewport": { "width": 1280, "height": 800, "device_scale_factor": 1 },
			"runner": { "os": "darwin", "os_release": "25.6.0", "arch": "arm64" },
			"renderer": { "os": "linux", "arch": "x64" }
		}
	},
	"unstable": true,
	"test": { "id": "4b1e…", "title": "pricing.spec.ts › pricing", "retry": 0, "repeat": 0 }
}
```

The schema is `ScreenshotSidecarSchema` in `@visualtests/shared`. `visualtests upload` uploads
the PNG as `name` (its path under the directory when there is none), applies `ignore` and `meta`,
shares capture evidence, and sends `unstable` as `meta.unstable`. `sha256` is the PNG's: upload refuses a sidecar beside
another image, which a capture stopped between writing the two leaves. `test` (written by the
fixture) is for the checks on names and isn't uploaded. Each file is written whole to a temporary
file and renamed into place, the sidecar first, so neither is ever seen half-written.

When a directory has no sidecars, upload sends every PNG under it, named by its path, and still
reads the single `visualtests.json` (version 1) that earlier versions of this package wrote.
