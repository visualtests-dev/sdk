import { Browser, Fixtures, Locator, Page, PlaywrightTestArgs, PlaywrightTestOptions, PlaywrightWorkerArgs, PlaywrightWorkerOptions, TestInfo, expect } from "@playwright/test";
import { z } from "zod";
/** Bytes on an ordinary ArrayBuffer, which is what Web Crypto, Blob and R2 accept. */
type Bytes = Uint8Array<ArrayBuffer>;
/** Null represents a non-finite caller setting (for example, unlimited layout checks). */
declare const CaptureWaitSettingsSchema: z.ZodObject<{
  networkIdleTimeout: z.ZodNullable<z.ZodNumber>;
  assetTimeout: z.ZodNullable<z.ZodNumber>;
  layoutChecks: z.ZodNullable<z.ZodNumber>;
  layoutInterval: z.ZodNullable<z.ZodNumber>;
  settleMs: z.ZodNullable<z.ZodNumber>;
  settleTimeout: z.ZodNullable<z.ZodNumber>;
}, z.core.$strip>;
type CaptureWaitSettings = Record<keyof z.infer<typeof CaptureWaitSettingsSchema>, number>;
declare const CaptureEvidenceSchema: z.ZodObject<{
  version: z.ZodLiteral<1>;
  target: z.ZodEnum<{
    full_page: "full_page";
    locator: "locator";
    viewport: "viewport";
  }>;
  width: z.ZodNumber;
  height: z.ZodNumber;
  geometry: z.ZodOptional<z.ZodObject<{
    document_origin_css: z.ZodNullable<z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>>;
    device_scale_factor: z.ZodNumber;
  }, z.core.$strip>>;
  frames_sampled: z.ZodUnion<readonly [z.ZodLiteral<1>, z.ZodLiteral<2>]>;
  readiness: z.ZodObject<{
    checked: z.ZodArray<z.ZodEnum<{
      assets: "assets";
      domSettle: "domSettle";
      layout: "layout";
      media: "media";
      networkIdle: "networkIdle";
    }>>;
    settings: z.ZodOptional<z.ZodObject<{
      networkIdleTimeout: z.ZodNullable<z.ZodNumber>;
      assetTimeout: z.ZodNullable<z.ZodNumber>;
      layoutChecks: z.ZodNullable<z.ZodNumber>;
      layoutInterval: z.ZodNullable<z.ZodNumber>;
      settleMs: z.ZodNullable<z.ZodNumber>;
      settleTimeout: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strip>>;
    timed_out: z.ZodArray<z.ZodEnum<{
      assets: "assets";
      domSettle: "domSettle";
      layout: "layout";
      media: "media";
      networkIdle: "networkIdle";
    }>>;
    unmet: z.ZodOptional<z.ZodArray<z.ZodEnum<{
      assets: "assets";
      domSettle: "domSettle";
      layout: "layout";
      media: "media";
      networkIdle: "networkIdle";
    }>>>;
    application: z.ZodLiteral<"unknown">;
    unstabilized_frames: z.ZodOptional<z.ZodNumber>;
    unfrozen_images: z.ZodOptional<z.ZodNumber>;
  }, z.core.$strip>;
  motion: z.ZodEnum<{
    geometry_changed: "geometry_changed";
    ignored_only: "ignored_only";
    none: "none";
    outside_ignore: "outside_ignore";
    unavailable: "unavailable";
    unchecked: "unchecked";
  }>;
  external_media: z.ZodOptional<z.ZodArray<z.ZodObject<{
    origin: z.ZodString;
    type: z.ZodEnum<{
      iframe: "iframe";
      image: "image";
      video: "video";
    }>;
  }, z.core.$strip>>>;
}, z.core.$strip>;
type CaptureEvidence = z.infer<typeof CaptureEvidenceSchema>;
declare const LadleCaptureSchema: z.ZodObject<{
  story: z.ZodString;
  location: z.ZodOptional<z.ZodObject<{
    file: z.ZodString;
    line: z.ZodNumber;
  }, z.core.$strip>>;
  replay: z.ZodOptional<z.ZodObject<{
    source: z.ZodUnion<readonly [z.ZodString, z.ZodString]>;
    viewports: z.ZodOptional<z.ZodArray<z.ZodString>>;
    timeout: z.ZodOptional<z.ZodNumber>;
    single_frame: z.ZodOptional<z.ZodLiteral<true>>;
  }, z.core.$strip>>;
}, z.core.$strip>;
type LadleCapture = z.infer<typeof LadleCaptureSchema>;
declare const CaptureRerunSchema: z.ZodObject<{
  config: z.ZodNullable<z.ZodString>;
  file: z.ZodString;
  line: z.ZodNumber;
  project: z.ZodString;
  title_path: z.ZodArray<z.ZodString>;
  untagged: z.ZodOptional<z.ZodLiteral<true>>;
}, z.core.$strip>;
type CaptureRerun = z.infer<typeof CaptureRerunSchema>;
/** What a capture records about one screenshot besides its pixels. */
declare const SidecarEntrySchema: z.ZodObject<{
  ignore: z.ZodDefault<z.ZodArray<z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>>>;
  meta: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>>>;
  unstable: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strip>;
type SidecarEntry = z.infer<typeof SidecarEntrySchema>;
/** The Playwright test that wrote a screenshot. Kept out of what is uploaded. */
declare const SidecarTestSchema: z.ZodObject<{
  id: z.ZodString;
  title: z.ZodString;
  retry: z.ZodNumber;
  repeat: z.ZodNumber;
}, z.core.$strip>;
type SidecarTest = z.infer<typeof SidecarTestSchema>;
declare const ScreenshotSidecarSchema: z.ZodObject<{
  ignore: z.ZodDefault<z.ZodArray<z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>>>;
  meta: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>>>;
  unstable: z.ZodOptional<z.ZodBoolean>;
  version: z.ZodLiteral<2>;
  name: z.ZodOptional<z.ZodString>;
  sha256: z.ZodOptional<z.ZodString>;
  test: z.ZodOptional<z.ZodObject<{
    id: z.ZodString;
    title: z.ZodString;
    retry: z.ZodNumber;
    repeat: z.ZodNumber;
  }, z.core.$strip>>;
  capture_evidence: z.ZodOptional<z.ZodObject<{
    version: z.ZodLiteral<1>;
    target: z.ZodEnum<{
      full_page: "full_page";
      locator: "locator";
      viewport: "viewport";
    }>;
    width: z.ZodNumber;
    height: z.ZodNumber;
    geometry: z.ZodOptional<z.ZodObject<{
      document_origin_css: z.ZodNullable<z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>>;
      device_scale_factor: z.ZodNumber;
    }, z.core.$strip>>;
    frames_sampled: z.ZodUnion<readonly [z.ZodLiteral<1>, z.ZodLiteral<2>]>;
    readiness: z.ZodObject<{
      checked: z.ZodArray<z.ZodEnum<{
        assets: "assets";
        domSettle: "domSettle";
        layout: "layout";
        media: "media";
        networkIdle: "networkIdle";
      }>>;
      settings: z.ZodOptional<z.ZodObject<{
        networkIdleTimeout: z.ZodNullable<z.ZodNumber>;
        assetTimeout: z.ZodNullable<z.ZodNumber>;
        layoutChecks: z.ZodNullable<z.ZodNumber>;
        layoutInterval: z.ZodNullable<z.ZodNumber>;
        settleMs: z.ZodNullable<z.ZodNumber>;
        settleTimeout: z.ZodNullable<z.ZodNumber>;
      }, z.core.$strip>>;
      timed_out: z.ZodArray<z.ZodEnum<{
        assets: "assets";
        domSettle: "domSettle";
        layout: "layout";
        media: "media";
        networkIdle: "networkIdle";
      }>>;
      unmet: z.ZodOptional<z.ZodArray<z.ZodEnum<{
        assets: "assets";
        domSettle: "domSettle";
        layout: "layout";
        media: "media";
        networkIdle: "networkIdle";
      }>>>;
      application: z.ZodLiteral<"unknown">;
      unstabilized_frames: z.ZodOptional<z.ZodNumber>;
      unfrozen_images: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>;
    motion: z.ZodEnum<{
      geometry_changed: "geometry_changed";
      ignored_only: "ignored_only";
      none: "none";
      outside_ignore: "outside_ignore";
      unavailable: "unavailable";
      unchecked: "unchecked";
    }>;
    external_media: z.ZodOptional<z.ZodArray<z.ZodObject<{
      origin: z.ZodString;
      type: z.ZodEnum<{
        iframe: "iframe";
        image: "image";
        video: "video";
      }>;
    }, z.core.$strip>>>;
  }, z.core.$strip>>;
  rerun: z.ZodOptional<z.ZodObject<{
    config: z.ZodNullable<z.ZodString>;
    file: z.ZodString;
    line: z.ZodNumber;
    project: z.ZodString;
    title_path: z.ZodArray<z.ZodString>;
    untagged: z.ZodOptional<z.ZodLiteral<true>>;
  }, z.core.$strip>>;
  ladle: z.ZodCatch<z.ZodOptional<z.ZodObject<{
    story: z.ZodString;
    location: z.ZodOptional<z.ZodObject<{
      file: z.ZodString;
      line: z.ZodNumber;
    }, z.core.$strip>>;
    replay: z.ZodOptional<z.ZodObject<{
      source: z.ZodUnion<readonly [z.ZodString, z.ZodString]>;
      viewports: z.ZodOptional<z.ZodArray<z.ZodString>>;
      timeout: z.ZodOptional<z.ZodNumber>;
      single_frame: z.ZodOptional<z.ZodLiteral<true>>;
    }, z.core.$strip>>;
  }, z.core.$strip>>>;
}, z.core.$strip>;
type ScreenshotSidecar = z.infer<typeof ScreenshotSidecarSchema>;
/** `[x, y, width, height]` in pixels. */
declare const RectSchema: z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>;
type Rect = z.infer<typeof RectSchema>;
/** An element's box in CSS pixels, relative to the viewport (what `locator.boundingBox()` returns). */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Frame {
  /** The page was captured whole, from its top-left corner, rather than the visible viewport. */
  fullPage: boolean;
  /** Element bounds relative to the main viewport, when capturing a locator. */
  crop?: Pick<Box, "x" | "y">;
  scrollX: number;
  scrollY: number;
  /** Image pixels per CSS pixel: the device scale factor. */
  scale: number;
  /** The captured image's size in pixels. */
  width: number;
  height: number;
}
/** Top-left corner of the PNG in document CSS pixels. Playwright snaps locator edges
 * within 0.001 CSS px of an integer and encloses the rest in whole CSS pixels. */
export declare function documentOrigin(frame: Pick<Frame, "fullPage" | "scrollX" | "scrollY" | "crop">): [number, number];
/**
 * Turn element boxes into ignore rectangles in image pixels: offset by the scroll position for a
 * full-page capture, scaled by the device scale factor, rounded outwards so the whole element is
 * covered, and clipped to the image. Boxes entirely outside the image are dropped.
 */
export declare function toIgnoreRects(boxes: readonly Box[], frame: Frame): Rect[];
/** A CSS selector (or any Playwright selector), or a locator. */
type Target = string | Locator;
/** Wait stages that can hit their deadline during stabilisation. */
type StabilizeWait = "networkIdle" | "assets" | "media" | "layout" | "domSettle";
interface AnimatedImageReport {
  /** Sanitized image source (query string, fragment and credentials removed). */
  src: string;
  /** Whether the SDK froze the image to frame 0 for capture. */
  frozen: boolean;
}
interface StabilizeOptions {
  /** How long to wait for the network to go idle before capturing anyway (default 5 s). */
  networkIdleTimeout?: number;
  /** Budget per stage, first for fonts and images, then for video and animated images (default 10 s each). */
  assetTimeout?: number;
  /** How many times to check the layout size before capturing anyway (default 20). */
  layoutChecks?: number;
  /** The pause between layout checks (default 50 ms). */
  layoutInterval?: number;
  /**
   * Opt-in fallback for JavaScript-driven animations: wait until the target DOM (and its open
   * shadow roots) has had no mutations for this many milliseconds. Default 0 (off), so already-ready
   * components pay no fixed delay.
   */
  settleMs?: number;
  /** Maximum time to wait for `settleMs` quietness before capturing anyway (default 5 s). */
  settleTimeout?: number;
  /** Limit the `settleMs` mutation observer to this element and its open shadow roots (default document). */
  settleTarget?: Target;
}
interface Stabilized {
  /** Effective options for the checks recorded below. */
  settings: CaptureWaitSettings;
  /** The network went idle within the timeout. */
  networkIdle: boolean;
  /** Web fonts and images (including in open shadow roots and child frames) loaded within the timeout. */
  assetsLoaded: boolean;
  /** Videos were ready and the locator stayed within the inspected image bounds. */
  mediaSettled: boolean;
  /** The page had the same size on two consecutive checks. */
  layoutSettled: boolean;
  /** The target DOM went quiet for `settleMs` within `settleTimeout` (`true` when `settleMs` is off). */
  domSettled: boolean;
  /** Animated images (GIF, APNG, animated WebP) found on the page. */
  animatedImages: AnimatedImageReport[];
  /** Child frames that could not be stabilised (detached or unreachable). */
  unstabilizedFrames: string[];
  /** Waits that hit their deadline (`[]` when every wait completed). */
  timedOut: StabilizeWait[];
}
type Geometry = [scrollWidth: number, scrollHeight: number, innerWidth: number, innerHeight: number, devicePixelRatio: number, scrollX: number, scrollY: number];
/** Strip credentials, query strings, fragments and data payloads from a URL before reporting it. */
export declare function sanitizeUrl(raw: string): string;
/**
 * Get a page ready for a deterministic screenshot: animations, transitions and the caret off
 * (in the document, open shadow roots and reachable child frames); SVG SMIL paused (frame 0 for
 * indefinite loaders, end state for finite animations); videos paused at frame 0; animated images
 * frozen to frame 0 or reported; network idle; fonts and images loaded; layout settled; and an
 * optional target-scoped DOM quiet wait.
 *
 * Waits that time out don't fail the capture: the result says which (`timedOut`), and the double
 * capture catches what they missed. Call `restore(page)` afterwards (`screenshot` does this automatically)
 * to remove temporary styles and resume paused media/timelines.
 */
export declare function stabilize(page: Page, options?: StabilizeOptions): Promise<Stabilized>;
/**
 * Restore temporary capture-only changes applied by `stabilize`: adopted stylesheets in the
 * document, open shadow roots and child frames; SVG SMIL timelines and paused state; videos;
 * frozen animated images; and any active quiet-wait observer.
 */
export declare function restore(page: Page): Promise<void>;
export declare function geometry(page: Page): Promise<Geometry>;
interface FreezeOptions {
  /** What `Date` returns (default 2026-01-01T00:00:00Z). */
  time?: number | string | Date;
  /** Also stop timers (`setTimeout`, `setInterval`, `requestAnimationFrame`) at `time`. */
  timers?: boolean;
  /** Seed for `Math.random`; `false` leaves it random (default 1). */
  random?: number | false;
}
export declare const FROZEN_TIME = "2026-01-01T00:00:00Z";
/**
 * Freeze the sources of nondeterminism a page reads: `Date` (and, with `timers`, the timers too)
 * through Playwright's clock, and `Math.random` with a seeded generator. Call it before
 * `page.goto`: scripts that already ran have already read the clock.
 */
export declare function freeze(page: Page, options?: FreezeOptions): Promise<void>;
type Meta = NonNullable<SidecarEntry["meta"]>;
interface ScreenshotOptions extends StabilizeOptions {
  /** Where PNGs and their `.png.visualtests.json` sidecars go (default `visualtests`). */
  outDir?: string;
  /** Capture the whole scrollable page rather than the viewport (default false). */
  fullPage?: boolean;
  /** Capture this single element with Playwright, scrolling it into view. */
  target?: Target;
  /** Elements painted over before capture and ignored by the comparison: clocks, avatars, ads. */
  mask?: readonly Target[];
  /** Elements ignored by the comparison but left visible. */
  ignore?: readonly Target[];
  /** Capture twice and mark the screenshot `unstable` for geometry changes or visible motion outside `ignore` (default true). */
  checkStability?: boolean;
  /** Extra metadata recorded with the screenshot. */
  meta?: Meta;
  /**
   * The Playwright test taking it, recorded in the sidecar so `visualtests upload` can refuse a
   * name two tests took. The fixture sets it.
   */
  test?: SidecarTest;
}
interface CaptureResult {
  name: string;
  /** The PNG's path. */
  path: string;
  width: number;
  height: number;
  ignore: Rect[];
  meta: Meta;
  unstable: boolean;
  stabilized: Stabilized;
  evidence: CaptureEvidence;
}
/**
 * Take a deterministic screenshot: establish capture state before reading geometry, turn `mask`
 * and `ignore` elements into ignore rectangles, capture twice to detect instability outside
 * declared ignore regions, restore temporary capture-only changes, and write `<outDir>/<name>.png`
 * plus its sidecar `<outDir>/<name>.png.visualtests.json`.
 */
export declare function screenshot(page: Page, name: string, options?: ScreenshotOptions): Promise<CaptureResult>;
/** The fixture can also attach the already-masked samples to the runner's report on a warning. */
declare function captureScreenshot(page: Page, name: string, options: ScreenshotOptions & {
  ladle?: LadleCapture;
}, report?: {
  rerun?: CaptureRerun;
  images?: boolean;
  attach: TestInfo["attach"];
}, diskName?: string): Promise<CaptureResult>;
/** Format unfrozen animated images for sidecar metadata, advising the caller to mask them. */
export declare function formatAnimatedImagesMeta(images: readonly AnimatedImageReport[]): string | undefined;
/**
 * What the comparison shows next to a changed screenshot when it differs from the reference's:
 * browser and version, viewport, device scale factor and OS.
 */
export declare function captureMeta(page: Page, width: number, height: number, scale: number): Promise<Meta>;
export interface Visualtests {
  /** `screenshot(page, name, options)` for this test's page, into the test's output folder. */
  screenshot(name: string, options?: Omit<ScreenshotOptions, "outDir" | "test">): Promise<CaptureResult>;
}
export interface VisualtestsOptions {
  /** Attach warning frames to the Playwright report. False keeps the diagnostic record only. */
  visualtestsReportImages?: boolean;
  /**
   * Freeze `Date` and `Math.random` (and timers, if asked) on every test's page as it's made, so
   * before any hook or test navigates it; `false` to not.
   */
  visualtestsFreeze: FreezeOptions | false;
}
export interface VisualtestsFixtures extends VisualtestsOptions {
  visualtests: Visualtests;
}
/**
 * The fixture's setup: freeze the page (unless `visualtestsFreeze` is false; the fixtures freeze it
 * earlier, when the page is made), then hand the test a `screenshot` bound to it, writing into
 * `outDir`: the fixture gives the test's own output folder (`testInfo.outputDir`), which
 * Playwright empties at the start of a run, so screenshots of removed tests never linger.
 */
export declare function setupVisualtests(page: Page, options: VisualtestsOptions & {
  outDir: string;
  project?: string;
  test?: SidecarTest;
}, report?: Parameters<typeof captureScreenshot>[3]): Promise<Visualtests>;
/**
 * The test taking screenshots, recorded in each sidecar. Its title (project, file, describes,
 * test) names the test across retries and `--repeat-each` repeats, whose `testId`s differ, and
 * Playwright refuses two tests with the same title, so `visualtests upload` compares titles.
 */
export declare function testOf(testInfo: Pick<TestInfo, "testId" | "titlePath" | "retry" | "repeatEachIndex"> & {
  project: {
    name: string;
  };
}): SidecarTest;
/**
 * The folder in a test's screenshot names: its project's name when the config has several
 * projects, which run the same tests (say desktop and mobile) and would otherwise take the same
 * names.
 */
export declare function projectFolder(testInfo: Pick<TestInfo, "config" | "project">): string | undefined;
/**
 * `@playwright/test`'s `test` with a `visualtests` fixture:
 *
 * ```ts
 * import { test } from "@visualtests/playwright";
 * test("home", async ({ page, visualtests }) => {
 *   await page.goto("/");
 *   await visualtests.screenshot("pages/home", { mask: [".clock"] });
 * });
 * ```
 */
export declare const test: import("@playwright/test").TestType<PlaywrightTestArgs & PlaywrightTestOptions & VisualtestsFixtures, PlaywrightWorkerArgs & PlaywrightWorkerOptions>;
/** The fixture definitions `test` is extended with, for composing into another `test.extend`. */
export declare function fixtures(): Fixtures<VisualtestsFixtures, object, PlaywrightTestArgs & PlaywrightTestOptions, PlaywrightWorkerArgs & PlaywrightWorkerOptions>;
export interface Viewport {
  name: string;
  width: number;
  height: number;
  /** Device pixels per CSS pixel (default 1). */
  deviceScaleFactor?: number;
}
export declare const DEFAULT_VIEWPORTS: readonly Viewport[];
/**
 * What a story can set under `meta.visualtests`, in the story file:
 *
 * ```tsx
 * export default { meta: { visualtests: { viewports: ["desktop"] } } } satisfies StoryDefault;
 * Clock.meta = { visualtests: { mask: [".clock"], waitFor: ".chart svg" } };
 * Broken.meta = { visualtests: { skip: "flaky until #12 lands" } };
 * ```
 *
 * Ladle reads `meta` statically, so it must be a literal.
 */
export declare const StoryOptionsSchema: z.ZodObject<{
  skip: z.ZodOptional<z.ZodUnion<readonly [z.ZodBoolean, z.ZodString]>>;
  viewports: z.ZodOptional<z.ZodArray<z.ZodUnion<readonly [z.ZodString, z.ZodObject<{
    name: z.ZodString;
    width: z.ZodNumber;
    height: z.ZodNumber;
    deviceScaleFactor: z.ZodOptional<z.ZodNumber>;
  }, z.core.$strip>]>>>;
  mask: z.ZodOptional<z.ZodArray<z.ZodString>>;
  ignore: z.ZodOptional<z.ZodArray<z.ZodString>>;
  waitFor: z.ZodOptional<z.ZodString>;
  fullPage: z.ZodOptional<z.ZodBoolean>;
  settleMs: z.ZodOptional<z.ZodNumber>;
  settleTimeout: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
export type StoryOptions = z.infer<typeof StoryOptionsSchema>;
export interface LadleStory {
  id: string;
  location?: LadleCapture["location"];
  options: StoryOptions;
}
export interface CaptureLadleOptions {
  /** A running Ladle (`ladle serve` or `ladle preview`). Give this or `buildDir`. */
  url?: string;
  /** The output of `ladle build`, served on a free local port for the capture. */
  buildDir?: string;
  /** Where PNGs and their sidecars go. `<outDir>/stories` is replaced. */
  outDir: string;
  /** Every story is captured at each, unless it names its own (default desktop and mobile). */
  viewports?: readonly Viewport[];
  /** Story id patterns to capture, `*` matching anything (default all). */
  include?: readonly string[];
  /** Story id patterns to leave out. */
  exclude?: readonly string[];
  /** Pages captured at once (default 4). */
  concurrency?: number;
  /** How long a story may take to render (default 15 s). */
  timeout?: number;
  /** Use this browser instead of launching Chromium. */
  browser?: Browser;
  /** What to freeze; `false` freezes nothing (default: `Date` and `Math.random`). */
  freeze?: FreezeOptions | false;
  /** Capture twice and mark differing screenshots unstable (default true). */
  checkStability?: boolean;
  log?: (line: string) => void;
}
export interface StoryFailure {
  /** `stories/<story id>/<viewport>`, or `stories/<story id>` when the story's options are invalid. */
  name: string;
  error: string;
}
export interface CaptureLadleResult {
  /** New captures are live, but the staging directory needs manual cleanup before upload. */
  cleanupWarning?: string;
  captured: CaptureResult[];
  /** Story ids skipped through `meta.visualtests.skip`. */
  skipped: string[];
  failed: StoryFailure[];
}
/**
 * Capture every Ladle story at every viewport into `<outDir>/stories/<story id>/<viewport>.png`,
 * with the same stabilisation as `screenshot`, each with its sidecar `<viewport>.png.visualtests.json`.
 *
 * A story that throws, renders nothing, can't be found or never finishes rendering is reported in
 * `failed` with the reason. A failed refresh preserves the old suite. A first capture keeps successful stories.
 */
export declare function captureLadle(options: CaptureLadleOptions): Promise<CaptureLadleResult>;
type StorySelection = Pick<CaptureLadleOptions, "viewports" | "include" | "exclude">;
type PlanOptions = StorySelection & Pick<CaptureLadleOptions, "url" | "buildDir">;
/** Preview the screenshot names using the same discovery and selection as capture, without opening a browser. */
export declare function listLadleCaptures(options: PlanOptions): Promise<{
  screenshots: string[];
  skipped: string[];
  failed: StoryFailure[];
}>;
/** The stories in a Ladle's `meta.json`, with their `meta.visualtests` options. */
export declare function listStories(url: string): Promise<LadleStory[]>;
/** Whether a story id passes the include and exclude patterns (`*` matches anything). */
export declare function selected(id: string, include?: readonly string[], exclude?: readonly string[]): boolean;
/** The story's viewports, or an error naming the unknown one. */
export declare function storyViewports(story: StoryOptions, viewports: readonly Viewport[]): Viewport[] | string;
/**
 * Record, from before the page's own scripts run, what `waitForStory` needs to tell a rendered
 * story from one still rendering or one that threw. Call it before `page.goto`.
 */
export declare function watchStoryPage(page: Page): Promise<void>;
/**
 * Wait until Ladle has rendered the story: `data-storyloaded` set, its Suspense spinner gone (the
 * attribute comes first) and React with nothing left queued (the story renders a commit after the
 * spinner goes), plus the story's own `waitFor` selector. Throws a clear error for a story Ladle
 * can't find, one that threw (uncaught, or caught by Ladle's error boundary, which then renders
 * nothing), and one that doesn't finish in time.
 *
 * Telling a story that threw, or hasn't rendered yet, from a finished one needs `watchStoryPage`
 * before the page loaded; without it, this waits for the attribute and the spinner only.
 */
export declare function waitForStory(page: Page, id: string, waitFor: string | undefined, timeout: number): Promise<void>;
export interface StaticServer {
  url: string;
  /** A requested asset whose resolved path is outside this build. */
  readonly refusedAsset?: string;
  close: () => Promise<void>;
}
/**
 * Serve a static build (such as `ladle build`'s output) on a free port on 127.0.0.1. `/` serves
 * `index.html`; anything outside the directory or missing is a 404.
 */
export declare function serveStatic(dir: string): Promise<StaticServer>;
/** The sidecar beside a screenshot: `<outDir>/<name>.png.visualtests.json`. */
export declare function sidecarPath(outDir: string, name: string): string;
/**
 * Write `<outDir>/<name>.png` and its sidecar `<name>.png.visualtests.json`, which names it and,
 * from the Playwright fixture, the test that took it. Nothing is shared between screenshots, so
 * parallel writers need no lock; which test took a name is checked by `visualtests upload`,
 * which sees every test's output (the fixture writes into each test's own output folder).
 *
 * Both files are written in full to temporary files in the same directory, then renamed into
 * place, so neither is ever seen half-written. The sidecar goes first: one whose PNG never arrived
 * describes nothing, and upload ignores it; and because it records the PNG's SHA-256, upload
 * refuses a new sidecar beside an older PNG (a capture stopped between the two renames) rather
 * than apply the wrong ignore regions.
 */
export declare function writeScreenshot(outDir: string, name: string, bytes: Bytes, entry: SidecarEntry, test?: SidecarTest): Promise<string>;
/** A sidecar's contents, or undefined when it's missing or isn't one. */
export declare function readSidecarFile(path: string): Promise<ScreenshotSidecar | undefined>;
export { type AnimatedImageReport, type CaptureResult, type FreezeOptions, type Geometry, type Meta, type ScreenshotOptions, type StabilizeOptions, type StabilizeWait, type Stabilized, type Target, expect };