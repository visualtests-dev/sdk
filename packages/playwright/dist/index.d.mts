import { Browser, Fixtures, Locator, Page, PlaywrightTestArgs, PlaywrightTestOptions, PlaywrightWorkerArgs, PlaywrightWorkerOptions, TestInfo, expect } from "@playwright/test";
import { z } from "zod";
/** `[x, y, width, height]` in pixels. */
declare const RectSchema: z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>;
type Rect = z.infer<typeof RectSchema>;
declare const SidecarEntrySchema: z.ZodObject<{
  ignore: z.ZodDefault<z.ZodArray<z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>>>;
  meta: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>>>;
  unstable: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strip>;
type SidecarEntry = z.infer<typeof SidecarEntrySchema>;
declare const SidecarSchema: z.ZodObject<{
  version: z.ZodLiteral<1>;
  screenshots: z.ZodRecord<z.ZodString, z.ZodObject<{
    ignore: z.ZodDefault<z.ZodArray<z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>>>;
    meta: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>>>;
    unstable: z.ZodOptional<z.ZodBoolean>;
  }, z.core.$strip>>;
}, z.core.$strip>;
type Sidecar = z.infer<typeof SidecarSchema>;
interface LockOptions {
  /**
   * A merge holds the lock for milliseconds, so a lock held by the same owner for this long
   * (default 10 s) was left by a process that crashed, and is taken over.
   */
  staleMs?: number;
}
/** Who is writing a screenshot: one test of one test run. */
export interface Owner {
  /** The test run; entries a different run left behind don't count. */
  run: string;
  /** The test, the same across its retries (Playwright's `testId`). */
  test: string;
  /** How to name the test in an error. */
  title: string;
}
export interface MergeOptions extends LockOptions {
  /** Refuse names another test of the same run already wrote, or that differ from one only in case. */
  owner?: Owner;
}
/** Which test of the run wrote each name, kept beside the sidecar; `visualtests upload` ignores it. */
export declare const OWNERS_FILE = ".visualtests-owners.json";
/**
 * Merge entries into `<dir>/visualtests.json`, replacing entries of the same name.
 *
 * Playwright runs tests in several worker processes that all write the same sidecar, so the
 * read-modify-write happens under a lock file (created exclusively, so one writer has it), and the
 * file is replaced by a rename, so a reader never sees half of it.
 */
export declare function mergeSidecar(dir: string, entries: Readonly<Record<string, SidecarEntry>>, options?: MergeOptions): Promise<Sidecar>;
/** The sidecar in a directory, or an empty one when there is none yet. */
export declare function readSidecar(dir: string): Promise<Sidecar>;
export interface StabilizeOptions {
  /** How long to wait for the network to go idle before capturing anyway (default 5 s). */
  networkIdleTimeout?: number;
  /** How long to wait for fonts and images before capturing anyway (default 10 s). */
  assetTimeout?: number;
  /** How many times to check the layout size before capturing anyway (default 20). */
  layoutChecks?: number;
  /** The pause between layout checks (default 50 ms). */
  layoutInterval?: number;
}
export interface Stabilized {
  /** The network went idle within the timeout. */
  networkIdle: boolean;
  /** Web fonts and images loaded (or failed) within the timeout. */
  assetsLoaded: boolean;
  /** The page had the same size on two consecutive checks. */
  layoutSettled: boolean;
}
export type Geometry = [scrollWidth: number, scrollHeight: number, innerWidth: number, innerHeight: number, devicePixelRatio: number, scrollX: number, scrollY: number];
/**
 * Get a page ready for a deterministic screenshot: animations, transitions and the caret off;
 * the network idle; fonts and images loaded; and the layout the same size twice in a row.
 * Waits that time out don't fail the capture: the result says which, and the double capture
 * catches what they missed.
 */
export declare function stabilize(page: Page, options?: StabilizeOptions): Promise<Stabilized>;
export declare function geometry(page: Page): Promise<Geometry>;
export interface FreezeOptions {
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
export type Meta = NonNullable<SidecarEntry["meta"]>;
/** A CSS selector (or any Playwright selector), or a locator. */
export type Target = string | Locator;
export interface ScreenshotOptions extends StabilizeOptions {
  /** Where PNGs and the `visualtests.json` sidecar go (default `visualtests`). */
  outDir?: string;
  /** Capture the whole scrollable page rather than the viewport (default false). */
  fullPage?: boolean;
  /** Elements painted over before capture and ignored by the comparison: clocks, avatars, ads. */
  mask?: readonly Target[];
  /** Elements ignored by the comparison but left visible. */
  ignore?: readonly Target[];
  /** Capture twice and mark the screenshot `unstable` when the two differ (default true). */
  checkStability?: boolean;
  /** Extra metadata recorded with the screenshot. */
  meta?: Meta;
  /**
   * Record the entry here instead of merging it into the sidecar on disk at once. Used by
   * `captureLadle`, which writes one sidecar at the end.
   */
  record?: (name: string, entry: SidecarEntry) => void;
  /**
   * The test taking it, so a name another test of the same run took (or one differing only in
   * case) fails instead of overwriting it. The Playwright fixture sets it.
   */
  owner?: Owner;
}
export interface CaptureResult {
  name: string;
  /** The PNG's path. */
  path: string;
  width: number;
  height: number;
  ignore: Rect[];
  meta: Meta;
  unstable: boolean;
  stabilized: Stabilized;
}
/**
 * Take a deterministic screenshot: stabilise the page, turn `mask` and `ignore` elements into
 * ignore rectangles, capture twice to detect instability, and write `<outDir>/<name>.png` plus
 * its entry in `<outDir>/visualtests.json`, which `visualtests upload <outDir>` reads.
 */
export declare function screenshot(page: Page, name: string, options?: ScreenshotOptions): Promise<CaptureResult>;
/**
 * What the comparison shows next to a changed screenshot when it differs from the reference's:
 * browser and version, viewport, device scale factor and OS.
 */
export declare function captureMeta(page: Page, width: number, height: number, scale: number): Promise<Meta>;
export interface Visualtests {
  /** `screenshot(page, name, options)` for this test's page, into `visualtestsDir`. */
  screenshot(name: string, options?: Omit<ScreenshotOptions, "outDir" | "record" | "owner">): Promise<CaptureResult>;
}
export interface VisualtestsOptions {
  /** Where screenshots and the sidecar go (default `visualtests`); upload it with `visualtests upload`. */
  visualtestsDir: string;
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
 * earlier, when the page is made), then hand the test a `screenshot` bound to it. Each
 * screenshot's entry is merged into the sidecar under a lock as it is taken, so parallel workers,
 * retries and crashed runs all leave a consistent `visualtests.json`.
 */
export declare function setupVisualtests(page: Page, options: VisualtestsOptions & {
  project?: string;
  owner?: Owner;
}): Promise<Visualtests>;
/**
 * The test taking screenshots, for `screenshot`'s collision check. Playwright's workers are child
 * processes of the run's runner process, so its pid names the run; a retry keeps the `testId`.
 */
export declare function ownerOf(testInfo: Pick<TestInfo, "testId" | "titlePath">, run?: string): Owner;
/**
 * The folder a test's screenshots go under: its project's name when the config has several
 * projects, which run the same tests (say desktop and mobile) and would otherwise write the same
 * names over each other.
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
}, z.core.$strict>;
export type StoryOptions = z.infer<typeof StoryOptionsSchema>;
export interface LadleStory {
  id: string;
  options: StoryOptions;
}
export interface CaptureLadleOptions {
  /** A running Ladle (`ladle serve` or `ladle preview`). Give this or `buildDir`. */
  url?: string;
  /** The output of `ladle build`, served on a free local port for the capture. */
  buildDir?: string;
  /** Where PNGs and the sidecar go. `<outDir>/stories` is replaced. */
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
  captured: CaptureResult[];
  /** Story ids skipped through `meta.visualtests.skip`. */
  skipped: string[];
  failed: StoryFailure[];
}
/**
 * Capture every Ladle story at every viewport into `<outDir>/stories/<story id>/<viewport>.png`,
 * with the same stabilisation as `screenshot`, and write `<outDir>/visualtests.json`.
 *
 * A story that throws, renders nothing, can't be found or never finishes rendering is reported in
 * `failed` with the reason; the other stories are still captured.
 */
export declare function captureLadle(options: CaptureLadleOptions): Promise<CaptureLadleResult>;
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
  scrollX: number;
  scrollY: number;
  /** Image pixels per CSS pixel: the device scale factor. */
  scale: number;
  /** The captured image's size in pixels. */
  width: number;
  height: number;
}
/**
 * Turn element boxes into ignore rectangles in image pixels: offset by the scroll position for a
 * full-page capture, scaled by the device scale factor, rounded outwards so the whole element is
 * covered, and clipped to the image. Boxes entirely outside the image are dropped.
 */
export declare function toIgnoreRects(boxes: readonly Box[], frame: Frame): Rect[];
export interface StaticServer {
  url: string;
  close: () => Promise<void>;
}
/**
 * Serve a static build (such as `ladle build`'s output) on a free port on 127.0.0.1. `/` serves
 * `index.html`; anything outside the directory or missing is a 404.
 */
export declare function serveStatic(dir: string): Promise<StaticServer>;
export { type LockOptions, expect };