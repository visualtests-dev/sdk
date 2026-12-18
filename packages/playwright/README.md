# @visualtests/playwright

Deterministic screenshots for visualtests, from Playwright tests or from Ladle stories. Capture
writes each screenshot as a PNG with a small sidecar file beside it (its name, ignore regions and
browser details); `visualtests upload <dir>` sends them. Capture writes locally. It can fetch images
again to detect animation. Playwright's sharding and retries work as usual.

A full upload describes the entire suite. Playwright clears the default `test-results` directory
when a filtered run starts. If projects set separate `outputDir` values, upload only the selected
projects' output. If you selected several projects, collect their captures and sidecars in a fresh
directory. For `--last-failed`, keep the previous run's `.last-run.json` in place.
To review a filtered run on a pull request, add `--subset` to the upload and use the usual suite
name. Check `visualtests upload --help` for `--subset`. If your npm version lacks the flag, install
the CLI preview from `github:visualtests-dev/sdk#cli`. The subset compares the screenshots you
submitted with the same reference a full upload would use.
Names outside the selection are skipped, and new names still appear as additions.

Keep the full test run and upload on the default branch to maintain the suite's baseline.
If you require a full-suite check on pull requests, keep running that full job there too. Subset
reviews have their own link and GitHub check. When sharding, use the same mode on every shard.
An empty subset fails. Use `--allow-removals` only for intentional removals from a full suite.
See the [subset builds guide](https://visualtests.dev/docs/#subset-builds) for examples and review coverage.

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
pnpm exec visualtests upload test-results --suite pages --require-sidecars --dry-run --json
```

The dry run validates the artifacts and lists the selected screenshots without a token or an
upload. Once the plan matches the intended suite, use the GitHub Action or omit both dry-run
flags when you are ready to upload. If capture reports an image over the upload limits, choose a
smaller capture area, viewport or device scale.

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

Install [`@visualtests/capture`](https://github.com/visualtests-dev/sdk/tree/main/packages/capture)
for the `visualtests-capture ladle` command. From an existing Playwright project, you can also call
`captureLadle({ buildDir, outDir })` or pass `url` for a running Ladle. `captureLadle()` defaults to
desktop and mobile viewports. Set `viewports` to choose your own sizes. The capture guide covers
story selection and sharding for both entry points.
An unsharded capture that selects zero screenshots throws and keeps the previous output directory.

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
