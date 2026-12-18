import { Browser, Fixtures, Locator, Page, PlaywrightTestArgs, PlaywrightTestOptions, PlaywrightWorkerArgs, PlaywrightWorkerOptions, TestInfo, expect } from "@playwright/test";
import { z } from "zod";
declare const RendererEnvironmentSchema: z.ZodObject<{
  os: z.ZodString;
  os_release: z.ZodOptional<z.ZodString>;
  arch: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
type RendererEnvironment = z.infer<typeof RendererEnvironmentSchema>;
declare const CaptureEvidenceSchema: z.ZodObject<{
  version: z.ZodLiteral<1>;
  target: z.ZodEnum<{
    full_page: "full_page";
    locator: "locator";
    viewport: "viewport";
  }>;
  width: z.ZodNumber;
  height: z.ZodNumber;
  environment: z.ZodOptional<z.ZodObject<{
    browser: z.ZodNullable<z.ZodObject<{
      name: z.ZodString;
      version: z.ZodString;
    }, z.core.$strip>>;
    viewport: z.ZodObject<{
      width: z.ZodNumber;
      height: z.ZodNumber;
      device_scale_factor: z.ZodNumber;
    }, z.core.$strip>;
    runner: z.ZodObject<{
      os: z.ZodString;
      os_release: z.ZodNullable<z.ZodString>;
      arch: z.ZodString;
    }, z.core.$strip>;
    renderer: z.ZodNullable<z.ZodObject<{
      os: z.ZodString;
      os_release: z.ZodOptional<z.ZodString>;
      arch: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
  }, z.core.$strip>>;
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
/** What a capture records about one screenshot besides its pixels. */
declare const SidecarEntrySchema: z.ZodObject<{
  ignore: z.ZodDefault<z.ZodArray<z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>>>;
  meta: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodString, z.ZodNumber, z.ZodBoolean]>>>;
  unstable: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strip>;
type SidecarEntry = z.infer<typeof SidecarEntrySchema>;
/** `[x, y, width, height]` in pixels. */
declare const RectSchema: z.ZodTuple<[z.ZodNumber, z.ZodNumber, z.ZodNumber, z.ZodNumber], null>;
type Rect = z.infer<typeof RectSchema>;
/** A CSS selector (or any Playwright selector), or a locator. */
type Target = string | Locator;
/** Wait stages that can hit their deadline during stabilisation. */
type StabilizeWait = "assets" | "media";
interface AnimatedImageReport {
  /** Sanitized image source (query string, fragment and credentials removed). */
  src: string;
  /** Whether the SDK froze the image to frame 0 for capture. */
  frozen: boolean;
}
interface StabilizeOptions {
  /** Budget per stage, first for fonts and images, then for video and animated images (default 10 s each). */
  assetTimeout?: number;
}
interface Stabilized {
  assetTimeout: number;
  /** Web fonts and images (including in open shadow roots and child frames) loaded within the timeout. */
  assetsLoaded: boolean;
  /** Videos were ready and the locator stayed within the inspected image bounds. */
  mediaSettled: boolean;
  /** Animated images (GIF, APNG, animated WebP) found on the page. */
  animatedImages: AnimatedImageReport[];
  /** Child frames that could not be stabilised (detached or unreachable). */
  unstabilizedFrames: string[];
  /** Waits that hit their deadline (`[]` when every wait completed). */
  timedOut: StabilizeWait[];
}
interface FreezeOptions {
  /** What `Date` returns (default 2026-01-01T00:00:00Z). */
  time?: number | string | Date;
  /** Also stop timers (`setTimeout`, `setInterval`, `requestAnimationFrame`) at `time`. */
  timers?: boolean;
  /** Seed for `Math.random`; `false` leaves it random (default 1). */
  random?: number | false;
}
/**
 * Freeze the sources of nondeterminism a page reads: `Date` (and, with `timers`, the timers too)
 * through Playwright's clock, and `Math.random` with a seeded generator. Call it before
 * `page.goto`: scripts that already ran have already read the clock.
 */
export declare function freeze(page: Page, options?: FreezeOptions): Promise<void>;
type Meta = NonNullable<SidecarEntry["meta"]>;
interface CaptureOptions extends StabilizeOptions {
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
  /** Host details supplied by the caller that provisions the browser. */
  rendererEnvironment?: RendererEnvironment;
  /** Extra metadata recorded with the screenshot. */
  meta?: Meta;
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
declare const ViewportSchema: z.ZodObject<{
  name: z.ZodString;
  width: z.ZodNumber;
  height: z.ZodNumber;
  deviceScaleFactor: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
type Viewport = z.infer<typeof ViewportSchema>;
interface StoryMode {
  name: string;
  globals: Record<string, string>;
}
interface StoryShard {
  /** One-based index, as in Playwright's --shard. */
  index: number;
  total: number;
}
interface CaptureStoriesOptions {
  /** A running story preview. Give this or `buildDir`. */
  url?: string;
  /** A static build, served on a free local port for the capture. */
  buildDir?: string;
  /** Where PNGs and their sidecars go. `<outDir>/stories` is replaced. */
  outDir: string;
  /** Capture the whole page unless the adapter or story selects a viewport crop. */
  fullPage?: boolean;
  modes?: readonly StoryMode[];
  /** Each story is captured at these sizes unless it specifies its own. Defaults to desktop=1280x800. */
  viewports?: readonly Viewport[];
  /** Story id patterns to capture, `*` matching anything (default all). */
  include?: readonly string[];
  /** Story id patterns to leave out. */
  exclude?: readonly string[];
  /** Assign whole stories to one of the upload's shards after filtering. */
  shard?: StoryShard;
  /** Pages captured at once (default 4). */
  concurrency?: number;
  /** How long a story may take to render (default 15 s). */
  timeout?: number;
  /** Use this browser instead of launching Chromium. */
  browser?: Browser;
  /** Host details for a caller-provided browser. */
  rendererEnvironment?: RendererEnvironment;
  /** What to freeze; `false` freezes nothing (default: `Date` and `Math.random`). */
  freeze?: FreezeOptions | false;
  /** Capture twice and mark differing screenshots unstable (default true). */
  checkStability?: boolean;
  log?: (line: string) => void;
}
interface StoryFailure {
  /** `stories/<story id>/<viewport>`, or `stories/<story id>` when the story's options are invalid. */
  name: string;
  error: string;
}
interface CaptureStoriesResult {
  /** New captures are live, but the staging directory needs manual cleanup before upload. */
  cleanupWarning?: string;
  captured: CaptureResult[];
  /** Story IDs opted out through Ladle metadata or Storybook tags. */
  skipped: string[];
  failed: StoryFailure[];
}
type CaptureLadleOptions = Omit<CaptureStoriesOptions, "modes">;
type CaptureTestInfo = Pick<TestInfo, "attach" | "outputDir" | "file" | "line" | "tags" | "titlePath" | "testId" | "retry" | "repeatEachIndex"> & {
  config: {
    configFile?: string;
    projects: readonly unknown[];
  };
  project: {
    name: string;
  };
};
interface ScreenshotOptions extends CaptureOptions {
  /** Uses the test's output directory and records its project, retry and rerun metadata. */
  testInfo?: CaptureTestInfo;
  /** Attach sampled frames with warnings in the Playwright report. Defaults to true. */
  reportImages?: boolean;
}
interface Visualtests {
  /** `screenshot(page, name, options)` for this test's page, into the test's output folder. */
  screenshot(name: string, options?: Omit<CaptureOptions, "outDir">): Promise<CaptureResult>;
}
interface VisualtestsOptions {
  /** Attach warning frames to the Playwright report. False keeps the diagnostic record only. */
  visualtestsReportImages?: boolean;
}
interface VisualtestsFixtures extends VisualtestsOptions {
  visualtests: Visualtests;
}
/** Capture with Playwright's metadata when called from a test, or to a local directory from a script. */
export declare function screenshot(page: Page, name: string, { testInfo, reportImages, ...options }?: ScreenshotOptions): Promise<CaptureResult>;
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
/** Capture Ladle stories from an existing Playwright project. */
export declare function captureLadle(options: CaptureLadleOptions): Promise<CaptureStoriesResult>;
export { type CaptureLadleOptions, type CaptureStoriesResult as CaptureLadleResult, type CaptureResult, type FreezeOptions, type StoryShard as LadleShard, type RendererEnvironment, type ScreenshotOptions, type Target, type Visualtests, type VisualtestsOptions, expect };