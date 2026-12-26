import { constants, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { t as RECORD_SCREENSHOT } from "./record-D1DnItfJ.mjs";
const AiFindingSchema = z.strictObject({
	verdict: z.enum([
		"aligned",
		"misaligned",
		"mixed",
		"insufficient_context"
	]),
	evidence: z.string().trim().min(1).max(400)
});
const AiAnalysisStateSchema = z.object({ status: z.enum([
	"pending",
	"unavailable",
	"stale"
]) });
const AiVerdictSchema = z.object({
	status: z.literal("analyzed"),
	verdict: AiFindingSchema.shape.verdict
});
z.discriminatedUnion("status", [AiAnalysisStateSchema, AiVerdictSchema]);
const AiAnalysisSchema = z.discriminatedUnion("status", [AiAnalysisStateSchema, AiVerdictSchema.extend({ evidence: AiFindingSchema.shape.evidence })]);
const AiCoverageSchema = z.object({
	eligible: z.number().int().nonnegative(),
	analyzed: z.number().int().nonnegative(),
	flagged: z.number().int().nonnegative(),
	processing: z.boolean().optional(),
	pending: z.number().int().nonnegative()
});
const AiSettingsUpdateSchema = z.strictObject({
	enabled: z.boolean(),
	suites: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)).max(250),
	revision: z.number().int().nonnegative()
});
const AiSettingsSchema = z.object({
	...AiSettingsUpdateSchema.shape,
	available: z.boolean()
});
const AutoTopUpAmount = z.number().int().min(2500).max(99999999);
const AutoTopUpSetupSchema = z.object({
	amount: AutoTopUpAmount,
	threshold: z.number().int().positive().max(1e7),
	monthly_limit: AutoTopUpAmount
});
z.discriminatedUnion("action", [
	AutoTopUpSetupSchema.extend({ action: z.literal("enable") }),
	z.object({ action: z.literal("disable") }),
	z.object({
		action: z.literal("activate"),
		consent_id: z.uuid()
	})
]);
const AutoTopUpStatusSchema = z.discriminatedUnion("status", [AutoTopUpSetupSchema.extend({ status: z.enum([
	"setup",
	"enabled",
	"paused",
	"off"
]) }), AutoTopUpSetupSchema.extend({
	status: z.literal("ready"),
	consent_id: z.uuid()
})]);
/**
* Billing's API shapes (docs/billing.md): an organization's month against its free allowance, its
* paid credits, the packs for sale, and the staff grant. Credits are screenshots: one pays for one
* screenshot registered in a build.
*/
/** `YYYY-MM-DD`, a UTC day. */
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Count = z.number().int().nonnegative();
/** A credit pack for sale: one Stripe price, by its lookup key (`infra/stripe/catalog.json`). */
const CreditPackSchema = z.object({
	/** The price's lookup key, e.g. `credits_small_v3`: what a checkout names. */
	id: z.string(),
	credits: z.number().int().positive(),
	/** In the currency's smallest unit (cents). */
	amount: z.number().int().positive(),
	currency: z.string()
});
const CreditEntrySchema = z.object({
	kind: z.enum([
		"purchase",
		"grant",
		"refund",
		"dispute",
		"expiry"
	]),
	/** The change to the paid balance: positive for purchases and grants, negative for reversals and expiry. */
	credits: z.number().int(),
	created_at: z.number().int(),
	/** A grant's reason, or what a reversal was for. */
	reason: z.string().nullable()
});
/**
* Paid credits from one purchase or grant: a lot. Each expires on its own date (a purchase 12 months
* after it was bought, a grant when staff chose, or never), and builds use the lot closest to
* expiry first.
*/
const CreditLotSchema = z.object({
	kind: z.enum(["purchase", "grant"]),
	/** What the lot started with. */
	credits: z.number().int().positive(),
	/** What is left of it: refunds, use and expiry take it down. */
	remaining: Count,
	created_at: z.number().int(),
	/** When what is left expires; null for a grant that never does. */
	expires_at: z.number().int().nullable(),
	/** A purchase's pack, or a grant's reason. */
	reason: z.string().nullable()
});
const BillingSummarySchema = z.object({
	org: z.object({
		id: z.string(),
		slug: z.string(),
		name: z.string()
	}),
	/** This UTC calendar month: screenshots charged so far, split into free and paid. */
	month: z.object({
		start: Day,
		/** The first day of next month, when the free allowance starts again. */
		resets: Day,
		screenshots: Count,
		free: Count,
		paid: Count
	}),
	/**
	* The monthly free allowance: 10,000 screenshots while the organization keeps the GitHub App
	* installation it claimed the allowance with active, otherwise none.
	*/
	free: z.object({
		eligible: z.boolean(),
		allowance: Count,
		remaining: Count
	}),
	/** Paid credits left. Negative when builds already under way used more than there was: the next pack pays that first. */
	balance: z.number().int(),
	/** Free and paid screenshots left this month; a build is refused when this can't cover it. */
	available: z.number().int(),
	/** The person may buy packs and open the payment portal: an owner or admin. */
	can_manage: z.boolean(),
	/** Whether packs can be bought here, and if not, why. */
	checkout: z.object({
		available: z.boolean(),
		message: z.string().nullable(),
		/** Server time in Unix milliseconds, used when starting a Checkout attempt. */
		server_time_ms: Count.optional()
	}),
	/** Whether the Stripe customer portal (receipts, saved cards) can be opened: after the first purchase. */
	portal: z.boolean(),
	auto_top_up: AutoTopUpStatusSchema.nullable().optional(),
	packs: z.array(CreditPackSchema),
	/** The lots with credits left, the one used next first: the soonest to expire. */
	lots: z.array(CreditLotSchema),
	/**
	* Paid credits that expire within 30 days (the first reminder) and when the first of them do,
	* and `overdue`: credits past their expiry that the daily job hasn't written off yet (it does
	* at its next run with a quiet ledger). Null when there are neither.
	*/
	expiring_soon: z.object({
		credits: Count,
		first_expires_at: z.number().int().nullable(),
		overdue: Count
	}).nullable(),
	/** Whether the buyer is emailed before credits expire here: false where billing email is off. */
	reminders: z.boolean(),
	/** The latest purchases, grants, reversals and expiries, newest first. */
	entries: z.array(CreditEntrySchema)
});
const CheckoutAttemptRequestSchema = z.object({
	pack: z.string().min(1).max(100),
	/** Server-aligned Unix milliseconds, then a random UUID v4. */
	attempt_id: z.string().regex(/^[0-9]{13}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
});
/** A Stripe-hosted page to send the browser to: Checkout, or the customer portal. */
const RedirectSchema = z.object({ url: z.url() });
const StripeEventSchema = z.object({
	id: z.string().min(1),
	type: z.string().min(1),
	data: z.object({ object: z.record(z.string(), z.unknown()) })
});
const StripeReceiptSchema = z.object({
	/** False for a redelivery of an event already applied. */
	applied: z.boolean(),
	event: z.string()
});
// ../shared/src/limits.ts
/** Hard limits that protect the service regardless of plan. See issue #1, "Limits". */
const LIMITS = {
	screenshotsPerBuild: 5e3,
	maxWidth: 4096,
	/** Work grows per row too: a 1 px wide image as tall as maxPixels allows costs seconds of CPU. */
	maxHeight: 65536,
	maxPixels: 4e7,
	maxPngBytes: 26214400,
	imagesPerPack: 1e3,
	maxPackBytes: 50331648,
	/** Includes the first request. Retries also consume ingress, even if the pack was already stored. */
	packAttemptsPerImage: 8,
	maxJsonBodyBytes: 65536,
	/** Includes JSON escaping and base64url expansion of scoped page filters. */
	maxPageCursorLength: 4096,
	maxRegistrationBytes: 33554432,
	maxMcpBodyBytes: 524288,
	maxGithubWebhookBytes: 26214400,
	maxStripeWebhookBytes: 1048576,
	/** The bounded JSON manifest precedes the PNGs. 1,000 entries fit in this cap. */
	maxPackManifestBytes: 131072,
	ignoreRectsPerScreenshot: 32,
	maxShards: 64,
	maxAncestors: 200,
	/** A build that has not finalized by then expires. */
	finalizeDeadlineMs: 216e5,
	/**
	* A build still diffing this long after it finalized completes anyway: pairs not compared by
	* then are errors, which ask for review. The diff consumer's worst case is about 25 minutes:
	* a 25-pair message splits on each second attempt (25, 13, 7, 4, 2, 1: five failed attempts and
	* five 30 s retry delays), the one pair is tried six times (max_retries 5, five 30 s delays),
	* and the dead-letter consumer tries six more times (five 30 s delays): 17 attempts of at most a
	* minute (the 60 s CPU limit) plus 7.5 minutes of delays. An hour more than doubles that, and
	* also catches a message dropped unparsed or a dead letter that couldn't be recorded.
	*/
	diffDeadlineMs: 36e5,
	/**
	* A re-run build (`rerun_of`) takes the shards that haven't registered from the previous attempt
	* once nothing has registered or finalized for its settle window: at least this, plus how long
	* the previous attempt's shards took to arrive, at most `rerunSettleMaxMs`.
	*/
	rerunSettleMinMs: 3e5,
	rerunSettleMaxMs: 18e5
};
// ../shared/src/bytes.ts
/** SHA-256 of some bytes, as lowercase hex. */
async function sha256Hex(bytes) {
	return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
function toHex(bytes) {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}
// ../shared/src/diagnostics.ts
/** Bounded observations made by the capture SDK. Application-specific readiness is known by the test. */
const CAPTURE_WAITS = [
	"networkIdle",
	"assets",
	"media",
	"layout",
	"domSettle"
];
const waits = z.array(z.enum(CAPTURE_WAITS)).max(CAPTURE_WAITS.length).refine((stages) => new Set(stages).size === stages.length);
/** Null represents a non-finite caller setting (for example, unlimited layout checks). */
const CaptureWaitSettingsSchema = z.object({
	networkIdleTimeout: z.number().nullable(),
	assetTimeout: z.number().nullable(),
	layoutChecks: z.number().nullable(),
	layoutInterval: z.number().nullable(),
	settleMs: z.number().nullable(),
	settleTimeout: z.number().nullable()
});
const motion = z.enum([
	"unchecked",
	"none",
	"ignored_only",
	"outside_ignore",
	"geometry_changed",
	"unavailable"
]);
const ExternalMediaSchema = z.object({
	origin: z.string().max(255).refine((value) => {
		const url = URL.parse(value);
		return url !== null && (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
	}),
	type: z.enum([
		"image",
		"video",
		"iframe"
	])
});
const environmentValue = z.string().regex(/^[\w.+-]{1,128}$/);
const reportedEnvironmentValue = environmentValue.refine((value) => value.toLowerCase() !== "unknown", "Omit unknown environment details");
const RendererEnvironmentSchema = z.object({
	os: reportedEnvironmentValue,
	os_release: reportedEnvironmentValue.optional(),
	arch: reportedEnvironmentValue.optional()
});
const CaptureBrowserSchema = z.object({
	name: reportedEnvironmentValue,
	version: reportedEnvironmentValue
});
const CaptureEnvironmentSchema = z.object({
	browser: CaptureBrowserSchema.nullable(),
	viewport: z.object({
		width: z.number().int().positive(),
		height: z.number().int().positive(),
		device_scale_factor: z.number().positive()
	}),
	runner: z.object({
		os: environmentValue,
		os_release: environmentValue.nullable(),
		arch: environmentValue
	}),
	/** Renderer host details supplied by the caller that provisions the browser. */
	renderer: RendererEnvironmentSchema.nullable()
});
const CaptureEvidenceSchema = z.object({
	version: z.literal(1),
	target: z.enum([
		"viewport",
		"full_page",
		"locator"
	]),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	environment: CaptureEnvironmentSchema.optional(),
	geometry: z.object({
		document_origin_css: z.tuple([z.number(), z.number()]).nullable(),
		device_scale_factor: z.number().positive()
	}).optional(),
	frames_sampled: z.union([z.literal(1), z.literal(2)]),
	readiness: z.object({
		checked: waits,
		settings: CaptureWaitSettingsSchema.optional(),
		timed_out: waits,
		/** Checks that returned without reaching their readiness condition or deadline. */
		unmet: waits.optional(),
		application: z.literal("unknown"),
		unstabilized_frames: z.number().int().positive().optional(),
		unfrozen_images: z.number().int().positive().optional()
	}).refine((record) => [...record.timed_out, ...record.unmet ?? []].every((stage) => record.checked.includes(stage))),
	motion,
	external_media: z.array(ExternalMediaSchema).max(8).optional()
}).refine((record) => record.frames_sampled === 1 ? record.motion === "unchecked" || record.motion === "geometry_changed" : record.motion !== "unchecked");
/** Rerun from the original working directory. Paths and titles stay local by default. */
const text = z.string().min(1).max(1024).regex(/^[^\p{Cc}]+$/u);
const relativeFile = text.refine((value) => !/^(?:\/|[a-z]:)|\\|(?:^|\/)\.\.(?:\/|$)/i.test(value));
const resourceReference = /(?:\/\/\S|(?:data|blob):|[a-z][a-z\d+.-]*:\S|[?&][^\s=]+=)/i;
/** Ladle source locations are relative to the project that built meta.json. */
const localPath = relativeFile.refine((path) => !/[:?#&]|\/\//.test(path));
const viewportSpec = z.string().regex(/^[\w.-]+=\d+x\d+(?:@\d+(?:\.\d+)?)?$/);
const storyId = relativeFile.regex(/^[^*:?"<>|]+$/).refine((id) => !resourceReference.test(id));
const LadleLocationSchema = z.object({
	file: localPath,
	line: z.number().int().positive()
});
const LadleReplaySchema = z.object({
	/** A checkout-relative build directory or a local development server origin. */
	source: z.union([localPath, z.string().regex(/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/)]),
	viewports: z.array(viewportSpec).max(128).optional(),
	timeout: z.number().min(1).optional(),
	single_frame: z.literal(true).optional()
});
const LadleCaptureSchema = z.object({
	story: storyId,
	location: LadleLocationSchema.optional(),
	replay: LadleReplaySchema.optional()
});
const storybookModeName = z.string().regex(/^[\w-][\w.-]*$/, "mode names may use letters, numbers, underscores, hyphens and non-leading dots");
const storybookGlobals = z.record(z.string().regex(/^[\w-]+$/, "global names may use letters, numbers, underscores and hyphens"), z.string().regex(/^[\w -]+$/, "global values may use letters, numbers, spaces, underscores and hyphens").refine((value) => !/^-?\d+$/.test(value), "Storybook converts numeric strings in URLs to numbers. Use a non-numeric global value.")).refine((globals) => Object.keys(globals).length > 0, "each mode needs at least one Storybook global");
z.record(storybookModeName, storybookGlobals);
const StorybookReplaySchema = z.object({
	source: localPath,
	viewport: viewportSpec,
	mode: z.object({
		name: storybookModeName,
		globals: storybookGlobals
	}).optional(),
	timeout: z.number().min(1).max(0x7fffffff).optional(),
	single_frame: z.boolean(),
	full_page: z.boolean()
});
const StorybookCaptureSchema = z.object({
	story: storyId,
	replay: StorybookReplaySchema.optional()
});
const CaptureRerunSchema = z.object({
	config: relativeFile.nullable(),
	file: relativeFile,
	line: z.number().int().positive(),
	project: z.string().max(256).regex(/^[^\p{Cc}]*$/u),
	title_path: z.array(text).min(1).max(40),
	/** Known empty tag set, so an exact grep cannot also match title or tag text from another test. */
	untagged: z.literal(true).optional()
});
/** Suppress all replay fields together when a private URL could be disclosed by the selector. */
const ReportableCaptureRerunSchema = CaptureRerunSchema.refine((rerun) => {
	const paths = [rerun.file, rerun.config ?? rerun.file];
	return paths.every((path) => !/[:?#]/.test(path)) && [
		...paths,
		rerun.project,
		...rerun.title_path
	].every((value) => !resourceReference.test(value));
}, "a replay selector must not contain URLs or signed resource parameters");
// ../shared/src/schemas.ts
const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "must be a lowercase hex SHA-256");
const CommitShaSchema = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "must be a full git commit SHA");
/** A suite name: its own set of baselines, e.g. "pages" or "components". */
const SuiteSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "lowercase letters, digits, '.', '_' and '-'");
/** A screenshot name, e.g. "pages/home/desktop". Printable, no leading or trailing slash. */
const ScreenshotNameSchema = z.string().min(1).max(300).regex(/^[^\s/\p{Cc}][^\p{Cc}]*$/u, "printable characters, not starting with '/' or whitespace").refine((name) => !name.endsWith("/"), "must not end with '/'");
const BranchSchema = z.string().min(1).max(255);
/** `[x, y, width, height]` in pixels. */
const RectSchema = z.tuple([
	z.number().int().nonnegative(),
	z.number().int().nonnegative(),
	z.number().int().positive(),
	z.number().int().positive()
]);
/** Selectors containing URLs, non-portable paths or oversized titles are useful only in the local report. */
const SharedCaptureRerunSchema = ReportableCaptureRerunSchema.refine((rerun) => JSON.stringify(rerun).length <= 2048, "selectors shared with reviewers must fit in 2048 characters");
/** The public subset of a capture sidecar. Frame files stay local. The test selector is optional. */
const captureFields = {
	/** An opaque hash of the local Playwright project, available independently of replay sharing. */
	capture_project: Sha256Schema.optional(),
	capture_evidence: CaptureEvidenceSchema.optional(),
	rerun_selector: SharedCaptureRerunSchema.optional()
};
/** A diagnostic record describes the stored PNG, in the crop and device scale of that capture. */
function captureSizeMatches(shot) {
	const evidence = shot.capture_evidence;
	return evidence === void 0 || evidence.width === shot.width && evidence.height === shot.height;
}
const ScreenshotEntrySchema = z.object({
	...captureFields,
	name: ScreenshotNameSchema,
	sha256: Sha256Schema,
	width: z.number().int().min(1).max(LIMITS.maxWidth),
	height: z.number().int().min(1).max(LIMITS.maxHeight),
	ignore: z.array(RectSchema).max(LIMITS.ignoreRectsPerScreenshot).default([]),
	meta: z.record(z.string().max(64), z.union([
		z.string().max(256),
		z.number(),
		z.boolean()
	])).optional()
}).refine(captureSizeMatches, "capture evidence dimensions must match the PNG");
/**
* Where a pull request build's result goes on GitHub. `head_sha` is the pull request's head commit
* (`pull_request.head.sha` in the event), which the check run is posted on: on a `pull_request` run
* the rendered commit is the merge commit GitHub creates, which the pull request doesn't show.
*/
const GitHubContextSchema = z.object({
	head_sha: CommitShaSchema,
	pr: z.number().int().positive(),
	/** The pull request's title (`pull_request.title` in the event), shown in the review UI's lists. */
	title: z.string().trim().min(1).max(256).optional(),
	/**
	* When GitHub last updated the pull request as the event saw it (`pull_request.updated_at`, ms):
	* the newest title wins, whether it came with an upload or the `pull_request` webhook. Without it,
	* the title is kept only while none is recorded.
	*/
	title_at: z.number().int().nonnegative().optional()
});
const ForkPreviewSettingsSchema = z.object({ allow_fork_previews: z.boolean() });
const ForkPreviewRequestSchema = z.strictObject({
	repository: z.string().max(200).regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/),
	run: z.number().int().positive(),
	attempt: z.number().int().positive(),
	pr: z.number().int().positive(),
	suite: SuiteSchema,
	head: CommitShaSchema,
	artifact: z.number().int().positive(),
	proof: Sha256Schema
});
const ForkPreviewReceiptSchema = z.object({ token: z.string().regex(new RegExp(`^vtfork_[A-Za-z0-9._-]+$`)) });
const CreateBuildSchema = z.object({
	suite: SuiteSchema,
	mode: z.enum(["full", "subset"]).optional(),
	allow_mass_removal: z.boolean().optional(),
	commit: CommitShaSchema,
	branch: BranchSchema,
	base_branch: BranchSchema.optional(),
	/** The pull request; `github.pr` sets it too. */
	pr: z.number().int().positive().optional(),
	/** First-parent ancestors of the rendered commit, nearest first. */
	ancestors: z.array(CommitShaSchema).max(LIMITS.maxAncestors).default([]),
	/** Restrict standalone reference candidates to captures on this build's branch. */
	ancestor_scope: z.literal("same_branch").optional(),
	shards: z.number().int().min(1).max(LIMITS.maxShards).default(1),
	/** The same nonce joins the same build, so a re-run shard doesn't start a new one. */
	nonce: z.string().min(1).max(200).optional(),
	/**
	* The nonce of the previous attempt's build, when this build is a CI re-run (GitHub Actions
	* attempt N names attempt N-1's). Shards that don't upload to this build within its settle
	* window are reused from that build (docs/github.md, "Re-runs").
	*/
	rerun_of: z.string().min(1).max(200).optional(),
	/** For a pull request build: the head commit its check run goes on. */
	github: GitHubContextSchema.optional(),
	/**
	* How many screenshots this upload will register (this shard's, when sharded). A new build
	* is refused up front when this month's free allowance and the paid credits can't cover
	* them (`402 credits_exhausted`); without it, when nothing is left (docs/billing.md).
	*/
	screenshots: z.number().int().min(1).max(LIMITS.screenshotsPerBuild).optional()
}).refine((build) => build.github === void 0 || build.pr === void 0 || build.pr === build.github.pr, {
	message: "pr and github.pr name different pull requests",
	path: ["github", "pr"]
}).refine((build) => build.ancestor_scope === void 0 || build.pr === void 0 && build.github === void 0, {
	message: "ancestor_scope is only available outside pull requests",
	path: ["ancestor_scope"]
}).refine((build) => build.rerun_of === void 0 || build.nonce !== void 0 && build.nonce !== build.rerun_of, {
	message: "rerun_of needs a nonce of this build's own, other than the one it names",
	path: ["rerun_of"]
}).refine((build) => build.mode !== "subset" || !build.allow_mass_removal, {
	message: "allow_mass_removal is only available for full builds",
	path: ["allow_mass_removal"]
});
/**
* A screenshot as registered: within the pixel limit too, which is refused here rather than when
* its bytes arrive. Only registration checks it: manifests stored before it still parse.
*/
const RegisteredEntrySchema = ScreenshotEntrySchema.superRefine(({ width, height }, ctx) => {
	if (width * height > LIMITS.maxPixels) ctx.addIssue({
		code: "custom",
		message: `${width}x${height} is over the ${LIMITS.maxPixels} pixel limit`
	});
});
const RegisterShardSchema = z.object({ screenshots: z.array(RegisteredEntrySchema).max(LIMITS.screenshotsPerBuild).refine((entries) => new Set(entries.map((entry) => entry.name)).size === entries.length, "names must be unique") });
z.object({
	version: z.literal(2),
	images: z.array(z.object({
		sha256: Sha256Schema,
		length: z.number().int().min(33).max(LIMITS.maxPngBytes)
	})).min(1).max(LIMITS.imagesPerPack)
});
const BUILD_STATUSES = [
	"pending",
	"uploaded",
	"diffing",
	"completing",
	"passed",
	"changes_requested",
	"accepted",
	"rejected",
	"expired",
	"failed",
	"superseded"
];
/** Where one image is stored. */
const LocationSchema = z.object({
	sha256: Sha256Schema,
	key: z.string(),
	length: z.number().int().positive(),
	width: z.number().int().positive(),
	height: z.number().int().positive()
});
z.object({
	version: z.literal(1),
	build_id: z.string(),
	shard: z.number().int().nonnegative(),
	screenshots: z.array(ScreenshotEntrySchema)
});
/** A connected group of changed pixels: its bounding box and how many pixels changed. */
const RegionSchema = z.object({
	x: z.number().int().nonnegative(),
	y: z.number().int().nonnegative(),
	w: z.number().int().positive(),
	h: z.number().int().positive(),
	pixels: z.number().int().positive()
});
z.object({
	version: z.literal(1),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	regions: z.array(RegionSchema).min(1).max(128)
}).refine(({ width, height, regions }) => regions.every(({ x, y, w, h, pixels }) => x + w <= width && y + h <= height && pixels <= w * h), {
	path: ["regions"],
	message: "Region dimensions and pixel counts must fit the image"
});
const ENTRY_STATUSES = [
	"unchanged",
	"changed",
	"added",
	"removed"
];
const comparisonAge = z.number().int().min(1).max(20);
const historyCount = z.number().int().min(0).max(20);
const RecentComparisonsSchema = z.object({
	compared: historyCount,
	changes: z.array(z.object({
		age: comparisonAge,
		fingerprint: z.string().optional()
	})).max(20),
	unstable: z.array(comparisonAge).max(20)
});
const SameCommitCaptureSchema = z.object({
	previous_build_id: z.string(),
	previous_build_number: z.number().int().positive(),
	outcome: z.enum([
		"same_bytes",
		"different_bytes",
		"incomparable"
	])
});
/** Current test names and their base-branch history, without image locations or diff data. */
const TestSummarySchema = z.object({
	name: z.string(),
	compared: historyCount,
	/** Ages of changes, newest first. Age 1 is the latest successful comparison. */
	changes: z.array(comparisonAge).max(20),
	/** Largest number of matching diffs, or zero if none repeated. */
	repeated: historyCount,
	unstable: historyCount,
	external_media: CaptureEvidenceSchema.shape.external_media,
	same_commit_capture: SameCommitCaptureSchema.optional()
});
const TestListSchema = z.array(TestSummarySchema);
const ResultEntrySchema = z.object({
	...captureFields,
	same_commit_capture: SameCommitCaptureSchema.optional(),
	recent_comparisons: RecentComparisonsSchema.optional(),
	name: z.string(),
	status: z.enum(ENTRY_STATUSES),
	head: LocationSchema.nullable(),
	base: LocationSchema.nullable(),
	ignore: z.array(RectSchema).default([]),
	meta: z.record(z.string(), z.union([
		z.string(),
		z.number(),
		z.boolean()
	])).optional(),
	/** Up to 32 reported change regions, largest first. Nearby components can share a box. */
	regions: z.array(RegionSchema).optional(),
	/** The 1-bit change mask, at the head's size. Only for changed pairs. */
	mask: LocationSchema.optional(),
	/** Optional, versioned navigation geometry for this comparison. */
	region_detail: LocationSchema.optional(),
	/** Absent for legacy results, null for unavailable geometry, zero for a known empty list. */
	region_count: z.number().int().nonnegative().nullable().optional(),
	/** The stored preview of the head, with its actual encoded dimensions. */
	thumb: LocationSchema.optional(),
	/** Equal for identical changes on different screenshots (`fp1_…`); see diff-core's NOTES.md. */
	fingerprint: z.string().optional(),
	changed_pixels: z.number().int().nonnegative().optional(),
	changed_ratio: z.number().min(0).max(1).optional(),
	size_changed: z.boolean().optional(),
	/** Why the pair could not be compared. The screenshot then counts as changed, to be reviewed. */
	error: z.string().optional()
});
const ResultsSchema = z.object({
	version: z.literal(1),
	build_id: z.string(),
	reference_build_id: z.string().nullable(),
	entries: z.array(ResultEntrySchema)
});
const CountsSchema = z.object({
	unchanged: z.number().int().nonnegative(),
	changed: z.number().int().nonnegative(),
	added: z.number().int().nonnegative(),
	removed: z.number().int().nonnegative()
});
const DECISIONS = ["approved", "rejected"];
/** Annotations use original screenshot pixels. A single pixel is a pin. */
const MAX_COMMENT_LENGTH = 2e3;
const ReviewerSubjectSchema = z.string().startsWith("user:").min(6).max(200);
const CommentInput = {
	id: z.uuid(),
	text: z.string().trim().min(1).max(MAX_COMMENT_LENGTH)
};
const StartAnnotationSchema = z.strictObject({
	kind: z.literal("start"),
	rect: RectSchema.optional().describe("Omit to comment on the whole screenshot."),
	...CommentInput
});
const ReplyAnnotationSchema = z.strictObject({
	kind: z.literal("reply"),
	thread: z.uuid(),
	...CommentInput
});
const ResolveAnnotationSchema = z.strictObject({
	kind: z.literal("resolve"),
	thread: z.uuid(),
	resolved: z.boolean()
});
z.discriminatedUnion("kind", [
	StartAnnotationSchema.extend({ rect: RectSchema }),
	ReplyAnnotationSchema,
	ResolveAnnotationSchema
]);
const CommentSession = { if_reviewer: ReviewerSubjectSchema };
const StartDiscussionSchema = StartAnnotationSchema.omit({ kind: true }).extend(CommentSession);
const ReplyDiscussionSchema = ReplyAnnotationSchema.omit({
	kind: true,
	thread: true
}).extend(CommentSession);
const ResolveDiscussionSchema = ResolveAnnotationSchema.omit({
	kind: true,
	thread: true
}).extend(CommentSession);
z.discriminatedUnion("kind", [
	StartAnnotationSchema.extend(CommentSession),
	ReplyAnnotationSchema.extend(CommentSession),
	ResolveAnnotationSchema.extend(CommentSession)
]);
const AnnotationThreadSchema = z.object({
	id: z.uuid(),
	rect: RectSchema,
	whole_screenshot: z.literal(true).optional().describe("When present, this thread has no image marker. Ignore rect."),
	resolved: z.boolean(),
	comments: z.array(z.object({
		...CommentInput,
		author: z.string(),
		author_id: z.string(),
		created_at: z.number().int()
	})).min(1)
});
const AnnotationsSchema = z.array(AnnotationThreadSchema);
/** Only screenshots with discussions. A lone thread can be opened directly. */
const AnnotationSummarySchema = z.object({
	name: ScreenshotNameSchema,
	open: z.number().int().nonnegative(),
	total: z.number().int().positive(),
	thread: z.uuid().nullable()
});
const AnnotationSummariesSchema = z.array(AnnotationSummarySchema);
const MAX_DECISIONS_PER_REVIEW = 1e3;
const ReviewDecisionSchema = z.object({
	name: ScreenshotNameSchema,
	/** The head the reviewer saw; null for a removed screenshot, which has none. */
	head_sha256: Sha256Schema.nullable(),
	/** null clears an earlier decision. */
	decision: z.enum(DECISIONS).nullable(),
	reason: z.string().max(500).optional()
});
/** Where a decision was made: the review UI, the CLI, an agent through MCP, or the API directly. */
const REVIEW_VIA = [
	"ui",
	"cli",
	"mcp",
	"api"
];
const ReviewRequestSchema = z.object({
	/** Match the build's review_revision (zero if absent). A successful conditional batch always advances it once. */
	if_review_revision: z.number().int().nonnegative().optional(),
	decisions: z.array(ReviewDecisionSchema).max(MAX_DECISIONS_PER_REVIEW).refine((items) => new Set(items.map((item) => item.name)).size === items.length, "names must be unique"),
	/** Why, for the audit trail and the pull request comment. */
	note: z.string().min(1).max(500).optional(),
	/**
	* Audit labels the caller declares: where the decisions were made and by which client. Who
	* decided always comes from the credential; the MCP server sets these itself for its agents.
	*/
	via: z.enum(REVIEW_VIA).optional(),
	client: z.string().min(1).max(200).optional()
}).refine(({ decisions, if_review_revision }) => decisions.length > 0 || if_review_revision !== void 0, {
	path: ["decisions"],
	message: "an empty review requires if_review_revision"
}).meta({
	if: { required: ["if_review_revision"] },
	else: { properties: { decisions: { minItems: 1 } } }
});
/** Both pins are required on routes that protect the entire observed decision. */
const SnapshotReviewRequestSchema = ReviewRequestSchema.safeExtend({
	if_review_revision: ReviewRequestSchema.shape.if_review_revision.unwrap(),
	if_decision_snapshot: z.string().min(1).max(200)
});
/** Applying decisions always sends the original snapshot and a stable request ID. */
const ApplyReviewRequestSchema = SnapshotReviewRequestSchema.safeExtend({ operation_id: z.uuid() });
const BrowserApplyReviewRequestSchema = ApplyReviewRequestSchema.safeExtend({ if_reviewer: ReviewerSubjectSchema });
/** A browser edit also belongs to the signed-in account that produced it. */
const SessionReviewRequestSchema = SnapshotReviewRequestSchema.safeExtend({
	/** Fresh per browser batch. A read can confirm the commit after a lost response. */
	operation_id: z.uuid().optional(),
	if_reviewer: ReviewerSubjectSchema
});
/**
* A re-run build's link to the previous attempt (`rerun_of` at create). Shards that don't register
* by `settles_at` are filled from `build_id` (`inherited_shards`): their screenshots as that build
* registered them, compared with this build's reference.
*/
const RerunSchema = z.object({
	/** The previous attempt's build, or null when none matched (`refused` says why). */
	build_id: z.string().nullable(),
	build_number: z.number().int().positive().nullable(),
	/** Shards taken from the previous attempt, because their jobs didn't upload to this build. */
	inherited_shards: z.array(z.number().int().nonnegative()),
	/** While shards are missing: when they will be taken from the previous attempt. */
	settles_at: z.number().int().nullable(),
	/** Why no shard can be taken from the previous attempt; the build then waits for every shard. */
	refused: z.string().nullable()
});
const ReferenceReasonSchema = z.discriminatedUnion("code", [
	z.object({
		code: z.literal("first_build_of_suite"),
		other_suites: z.array(SuiteSchema).max(5),
		suggested_suite: SuiteSchema.optional()
	}),
	z.object({
		code: z.literal("no_ancestors_sent"),
		fixed_base_branch: BranchSchema.optional()
	}),
	z.object({
		code: z.literal("no_ancestor_builds"),
		ancestors_checked: z.number().int().positive()
	})
]);
/** A caller-reported, versioned SDK identifier for diagnostics. */
const SdkClientSchema = z.string().max(128).regex(/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*@[0-9A-Za-z][0-9A-Za-z.+-]*$/);
/** A build as the API returns it. */
const BuildSchema = z.object({
	ai_findings: z.array(z.object({
		name: ScreenshotNameSchema,
		result: AiAnalysisSchema
	})).optional(),
	ai_coverage: AiCoverageSchema.optional(),
	id: z.string(),
	number: z.number().int().positive(),
	suite: z.string(),
	commit: z.string(),
	branch: z.string(),
	base_branch: z.string().nullable(),
	pr: z.number().int().positive().nullable(),
	/** The pull request's head commit, where its check run is; null without `github` at create. */
	head_sha: z.string().nullable(),
	/** The SDK that created the build, when it identified itself. */
	client: SdkClientSchema.optional(),
	status: z.enum(BUILD_STATUSES),
	/** Present only for an explicitly selected upload. */
	mode: z.literal("subset").optional(),
	/** Uploaded by untrusted fork CI. Scoped to its own pull request preview. */
	fork_preview: z.literal(true).optional(),
	/** Full reference size for a completed subset, when it had a reference. */
	reference_screenshots: z.number().int().nonnegative().optional(),
	/** Why a build failed, when it did. */
	error: z.string().nullable(),
	reference_build_id: z.string().nullable(),
	/** Absent with a reference or when an older build recorded no reason. */
	reference_reason: ReferenceReasonSchema.optional(),
	shards: z.number().int().positive(),
	shards_registered: z.array(z.number().int().nonnegative()),
	shards_finalized: z.array(z.number().int().nonnegative()),
	/** A CI re-run's link to the previous attempt's build; null (or absent) for any other build. */
	rerun: RerunSchema.nullable().optional(),
	counts: CountsSchema,
	/** Advances on a decision change or an accepted conditional batch. Absent before the first edit or on older builds. */
	review_revision: z.number().int().nonnegative().optional(),
	/** Decisions on this build's changes, approved automatically or by a reviewer. */
	review: z.object({
		approved: z.number().int().nonnegative(),
		rejected: z.number().int().nonnegative()
	}),
	/** Diff work planned for the build, and how much is done. */
	diffs_planned: z.number().int().nonnegative(),
	diffs_done: z.number().int().nonnegative(),
	created_at: z.number().int(),
	finalized_at: z.number().int().nullable(),
	completed_at: z.number().int().nullable()
});
/** One screenshot's current decision. */
const DecisionViewSchema = z.object({
	name: z.string(),
	decision: z.enum(DECISIONS).nullable(),
	source: z.enum(["user", "auto"]).nullable(),
	reason: z.string().nullable(),
	decided_by: z.string().nullable(),
	decided_at: z.number().int().nullable(),
	/** The audit trail of the decision, when one was recorded: where, which client, and the note. */
	via: z.enum(REVIEW_VIA).nullable().optional(),
	client: z.string().nullable().optional(),
	note: z.string().nullable().optional()
});
/** An image the browser can load from an authenticated or signed URL. */
const ImageViewSchema = z.object({
	sha256: z.string(),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	url: z.string()
});
/** One results entry as the review UI sees it. */
const ScreenshotViewSchema = DecisionViewSchema.extend({
	/** Display label only when the capture identifies its tool. The uploader can be a different client. */
	capture_tool: z.string().min(1).max(64).optional(),
	ai_analysis: AiAnalysisSchema.optional(),
	...captureFields,
	status: z.enum(ENTRY_STATUSES),
	head: ImageViewSchema.nullable(),
	base: ImageViewSchema.nullable(),
	ignore: z.array(RectSchema),
	meta: z.record(z.string(), z.union([
		z.string(),
		z.number(),
		z.boolean()
	])).optional(),
	/** From the diff engine, as on results entries: see `ResultEntrySchema`. */
	regions: z.array(RegionSchema).optional(),
	/** URLs for the change mask and the head's thumbnail. */
	mask_url: z.string().optional(),
	region_count: ResultEntrySchema.shape.region_count,
	/** A full-page preview. Older clients fall back to the head for cropped previews. */
	thumb_url: z.string().optional(),
	/** A top crop, with the number of rows covered in the original screenshot. */
	thumb_crop: z.object({
		url: z.string(),
		source_height: z.number().int().positive()
	}).optional(),
	fingerprint: z.string().optional(),
	changed_pixels: z.number().int().nonnegative().optional(),
	changed_ratio: z.number().min(0).max(1).optional(),
	size_changed: z.boolean().optional(),
	error: z.string().optional()
});
/** Match pending image hints only when the account lookup did not rotate the session. */
const ImageLinksRequestSchema = z.object({ names: z.array(ScreenshotNameSchema).min(1).max(32) }).extend({ preload: z.literal(true).optional() });
const ReviewImagesSchema = ScreenshotViewSchema.pick({
	name: true,
	head: true,
	base: true,
	mask_url: true,
	region_count: true,
	regions: true,
	thumb_url: true,
	thumb_crop: true
});
const ImageLinksSchema = z.object({
	entries: z.array(ReviewImagesSchema).min(1).max(32),
	urls_expire_at: z.number().int().positive()
}).pick({ entries: true });
const summaryImage = ImageViewSchema.omit({ url: true }).nullable();
const ScreenshotSummarySchema = ScreenshotViewSchema.pick({
	ai_analysis: true,
	name: true,
	status: true,
	decision: true,
	fingerprint: true,
	error: true,
	changed_pixels: true,
	changed_ratio: true,
	size_changed: true
}).extend({
	head: summaryImage,
	base: summaryImage,
	regions: z.array(RegionSchema).max(5).optional(),
	region_count: z.number().int().nonnegative().optional()
});
const BuildSummarySchema = z.object({
	build: BuildSchema,
	decision_snapshot: z.string().optional(),
	entries: z.array(ScreenshotSummarySchema).max(2 * LIMITS.screenshotsPerBuild)
});
const ScreenshotPageSchema = z.object({
	build: BuildSchema,
	/** Opaque identity of the shared decisions read with this page. Absent on older Workers. */
	decision_snapshot: z.string().min(1).optional(),
	/** False until the build has results; poll the build and ask again. */
	ready: z.boolean(),
	entries: z.array(ScreenshotViewSchema),
	next_cursor: z.string().nullable(),
	/** Entries that match the filter, across every page. */
	total: z.number().int().nonnegative(),
	/** When the image URLs stop working, in seconds since the epoch. */
	urls_expire_at: z.number().int().nullable(),
	image_access: z.literal("authenticated").optional()
});
/** HTTP list shape. Image references always point to an authenticated endpoint. */
const RepositoryScreenshotPageSchema = ScreenshotPageSchema.omit({
	entries: true,
	urls_expire_at: true,
	image_access: true
}).extend({
	items: z.array(ScreenshotViewSchema),
	last_operation_id: z.uuid().optional()
});
/** Only immutable fields used to group, navigate and compare. No access tokens or private locations. */
const ReviewCatalogEntrySchema = ScreenshotViewSchema.pick({
	capture_tool: true,
	name: true,
	status: true,
	meta: true,
	regions: true,
	region_count: true,
	fingerprint: true,
	changed_pixels: true,
	changed_ratio: true
}).extend({
	head: summaryImage,
	base: summaryImage,
	has_mask: z.boolean(),
	capture_environment: CaptureEvidenceSchema.shape.environment
});
/** Sparse decisions on a page of immutable renders. An absent name is undecided. */
const ReviewDecisionPageSchema = ScreenshotPageSchema.pick({
	/** The serving API supports authenticated download paths for catalog images. */
	image_access: true,
	build: true,
	ready: true,
	next_cursor: true,
	total: true
}).extend({
	/** The last immutable name covered by this sparse overlay, independent of its opaque cursor. */
	window_end: ScreenshotNameSchema.nullable(),
	decision_snapshot: z.string().min(1),
	/** Present only for the caller's last committed operation at this build revision. */
	last_operation_id: z.uuid().optional(),
	analysis: z.array(z.object({
		name: ScreenshotNameSchema,
		result: AiAnalysisSchema
	})).optional(),
	decisions: z.array(DecisionViewSchema)
});
const ReviewCatalogPageSchema = ReviewDecisionPageSchema.extend({ entries: z.array(ReviewCatalogEntrySchema) });
const ReviewResultSchema = z.object({
	build: BuildSchema,
	operation_id: z.uuid().optional(),
	decisions: z.array(DecisionViewSchema),
	/** A session receipt pins the next batch to the decisions just written. */
	decision_snapshot: z.string().min(1).optional()
});
const ApplyReviewResultSchema = ReviewResultSchema.required({ decision_snapshot: true }).required({ operation_id: true });
/** A pull request's latest build in one suite. */
const SuiteSummarySchema = z.object({
	suite: z.string(),
	build: BuildSchema,
	/** Newest build with results, including mass-removal holds beyond the history window. */
	latest_result_number: z.number().int().positive().nullable(),
	/** Earlier builds of this suite in the pull request, newest first. */
	history: z.array(z.object({
		id: z.string(),
		number: z.number().int().positive(),
		status: z.enum(BUILD_STATUSES),
		commit: z.string()
	}))
});
const ReviewProgressSchema = z.object({
	/** Changed, added and removed screenshots across the latest builds. */
	to_review: z.number().int().nonnegative(),
	approved: z.number().int().nonnegative(),
	rejected: z.number().int().nonnegative(),
	undecided: z.number().int().nonnegative()
});
const PullStateSchema = z.enum([
	"open",
	"merged",
	"closed"
]);
const PullViewSchema = z.object({
	pr: z.number().int().positive(),
	state: PullStateSchema.optional(),
	title: z.string().nullable().optional(),
	branch: z.string(),
	commit: z.string(),
	updated_at: z.number().int(),
	suites: z.array(SuiteSummarySchema),
	progress: ReviewProgressSchema
});
/**
* One suite's base branch: its builds without a pull request on the suite's `base_branch` setting
* (or, with none set, the branch its base-branch builds were uploaded as, `main` by default), which
* pull requests are compared with.
*/
const BaselineViewSchema = z.object({
	suite: z.string(),
	/** The suite's base branch. */
	branch: z.string(),
	/**
	* The newest base-branch build a pull request can compare with (passed, accepted or with changes
	* requested), or null if none is eligible.
	*/
	baseline: BuildSchema.nullable(),
	/** The newest `BASELINE_RECENT` base-branch builds, whatever their status, newest first. */
	recent: z.array(BuildSchema)
});
/**
* Organization-wide reads (`/v1/orgs/{org}/…`). Usage is summed from the usage database; pull
* requests are asked of each repository's Durable Object and merged. A repository whose object
* didn't answer is named in `unavailable_repositories`, and the rest is answered without it.
*
* Screenshots are the screenshots each build registered, counted once when its last shard
* finalizes, on that UTC day; changes are its changed, added and removed screenshots, counted when
* it completes. Billing will read the same counters.
*/
const UsageTotalsSchema = z.object({
	ai_analyzed: z.number().int().nonnegative().optional(),
	builds: z.number().int().nonnegative(),
	screenshots: z.number().int().nonnegative(),
	changes: z.number().int().nonnegative()
});
/** A UTC calendar day, `YYYY-MM-DD`. */
const DaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const UsageDaySchema = UsageTotalsSchema.extend({ day: DaySchema });
/** A repository of the organization, as organization-wide reads name it. */
const OrgRepoRefSchema = z.object({
	id: z.string(),
	slug: z.string(),
	full_name: z.string()
});
/** A build, as the overview names it: where it ran and when. */
const OrgBuildRefSchema = z.object({
	repo: OrgRepoRefSchema,
	id: z.string(),
	suite: z.string(),
	/** Its pull request; null for a branch build. */
	pr: z.number().int().positive().nullable(),
	branch: z.string(),
	created_at: z.number().int(),
	mode: BuildSchema.shape.mode
});
const OrgSummarySchema = z.object({
	/** The usage-only read skips live repository activity. */
	usage_only: z.literal(true).optional(),
	org: z.object({
		id: z.string(),
		slug: z.string(),
		name: z.string()
	}),
	repositories: z.number().int().nonnegative(),
	/**
	* This UTC calendar month so far; `start` is its first day. `repositories`: how many of the
	* organization's repositories built this month.
	*/
	month: UsageTotalsSchema.extend({
		start: DaySchema,
		repositories: z.number().int().nonnegative()
	}),
	all_time: UsageTotalsSchema,
	/** A completed upload included screenshots, even if the usage copy is still being retried. */
	has_screenshot_history: z.boolean().optional(),
	/** This month's screenshots against the free monthly allowance. */
	free: z.object({
		allowance: z.number().int().nonnegative(),
		used: z.number().int().nonnegative(),
		remaining: z.number().int().nonnegative(),
		over: z.number().int().nonnegative()
	}),
	/** The paid credit ledger balance, excluding free screenshots. */
	credit_balance: z.number().int(),
	/** Pull requests built in the last `INBOX_DAYS` whose latest build of some suite awaits review. */
	pulls_awaiting_review: z.number().int().nonnegative(),
	/** Slugs of repositories whose pull requests couldn't be read just now: not in `pulls_awaiting_review`. */
	unavailable_repositories: z.array(z.string()),
	/** The last `USAGE_SERIES_DAYS` UTC days, oldest first, today last; days without builds are zeros. */
	daily: z.array(UsageDaySchema),
	/**
	* The organization's newest build among the repositories that answered, of any branch or pull
	* request; null before the first.
	*/
	last_build: OrgBuildRefSchema.nullable()
});
/** Usage reads the ledger and daily rollups. It never fans out to repository objects. */
const OrgUsageSchema = OrgSummarySchema.pick({
	org: true,
	repositories: true,
	month: true,
	all_time: true,
	free: true,
	credit_balance: true,
	daily: true
});
/** Live activity confirms new uploads before their counters are copied to the ledger. */
const OrgActivitySchema = OrgSummarySchema.pick({
	has_screenshot_history: true,
	pulls_awaiting_review: true,
	unavailable_repositories: true,
	last_build: true
});
/** One pull request in the organization's inbox. */
const OrgPullSchema = z.object({
	repo: OrgRepoRefSchema,
	pr: z.number().int().positive(),
	/** Its title on GitHub, when an upload or a webhook has said it; null until then. */
	title: z.string().nullable(),
	branch: z.string(),
	commit: z.string(),
	/** When its latest build was created. */
	updated_at: z.number().int(),
	/** Some suite's latest build has changes nobody has decided on. */
	awaiting_review: z.boolean(),
	suites: z.array(z.object({
		suite: z.string(),
		build_id: z.string(),
		number: z.number().int().positive(),
		status: z.enum(BUILD_STATUSES)
	})),
	progress: ReviewProgressSchema,
	/** Screenshots in its suites' latest builds, unchanged ones included. */
	screenshots: z.number().int().nonnegative(),
	/**
	* When it was accepted: its latest builds are all accepted or passed, with at least one accepted,
	* and this is when the last of them got there. Null otherwise.
	*/
	accepted_at: z.number().int().nullable(),
	/** When the last decision was made on fully reviewed latest builds. Returned for completed reviews. */
	review_finished_at: z.number().int().optional()
});
const OrgPullPageSchema = z.object({
	pulls: z.array(OrgPullSchema),
	/** Confirms the inbox read considered only open pull requests. */
	open_only: z.literal(true).optional(),
	/** Pass as `cursor` for the next page; null on the last. */
	next_cursor: z.string().nullable(),
	/** Slugs of repositories whose pull requests couldn't be read just now: missing from this page. */
	unavailable_repositories: z.array(z.string())
});
const OrganizationInboxViews = [
	"recent",
	"awaiting",
	"accepted",
	"completed"
];
const OrganizationInboxSchema = OrgPullPageSchema.omit({
	pulls: true,
	open_only: true
}).extend({ items: z.array(OrgPullSchema) });
OrganizationInboxSchema.extend({ items: z.array(OrgPullSchema.required({ review_finished_at: true })) });
OrgPullPageSchema.extend({ pulls: z.array(OrgPullSchema.required({ review_finished_at: true })) });
/** Who a credential is, for the UI's header and links. */
const SessionViewSchema = z.object({
	org: z.object({
		id: z.string(),
		slug: z.string()
	}),
	repo: z.object({
		id: z.string(),
		slug: z.string(),
		full_name: z.string()
	}),
	scopes: z.array(z.enum(["upload", "review"]))
});
z.object({ error: z.object({
	code: z.string(),
	message: z.string(),
	details: z.unknown().optional()
}) });
/** The settings that change what a comparison finds, so they are part of its cache key. */
const DiffSettingsSchema = z.object({
	threshold: z.number().min(0).max(1),
	include_antialiasing: z.boolean(),
	min_cluster_pixels: z.number().int().min(0).max(LIMITS.maxPixels),
	max_changed_ratio: z.number().min(0).max(1)
});
/** One suite's settings: the comparison settings, plus how its builds are accepted. */
const SuiteSettingsSchema = DiffSettingsSchema.extend({
	max_removed_ratio: z.number().min(0).max(1),
	base_branch: z.string().min(1).max(255),
	auto_accept_base_branch: z.boolean()
});
const SuiteSettingsViewSchema = SuiteSettingsSchema.extend({
	repository_agent_reviews: z.boolean(),
	/** Compatibility for older readers. The repository policy controls all suites. */
	agent_reviews: z.boolean().optional()
});
const SuiteSettingsPatchSchema = SuiteSettingsSchema.partial().extend({ base_branch: SuiteSettingsSchema.shape.base_branch.nullable().optional() }).strict();
const RepositoryAgentReviewsSchema = z.object({ agent_reviews: z.boolean() });
const RepositoryAgentReviewsUpdateSchema = RepositoryAgentReviewsSchema.extend({ all_suites: z.literal(true).optional() }).strict();
const AwaitingReviewStatusSchema = z.enum(["action_required", "in_progress"]);
const RepositoryCheckSettingsSchema = z.object({ awaiting_review_status: AwaitingReviewStatusSchema });
const RepositoryCheckSettingsUpdateSchema = RepositoryCheckSettingsSchema.strict();
const RepositorySuitesSchema = z.object({
	agent_reviews: z.boolean(),
	suites: z.array(z.object({
		suite: SuiteSchema,
		base_branch: SuiteSettingsSchema.shape.base_branch,
		fixed_base_branch: SuiteSettingsSchema.shape.base_branch.nullable().optional(),
		/** Compatibility for older readers. Mirrors the repository policy. */
		agent_reviews: z.boolean().optional()
	}))
});
/**
* One unit of diff work. With a base, the pair is compared; without one (an added screenshot),
* the head is only thumbnailed. `thumb` asks for the head's thumbnail, unless one is stored.
*/
const DiffPairSchema = z.object({
	/** Repository-issued settings/ignore key, echoed in the receipt. Empty for thumbnail-only work. */
	comparison_key: z.string(),
	name: z.string(),
	base: LocationSchema.nullable(),
	head: LocationSchema,
	ignore: z.array(RectSchema).max(LIMITS.ignoreRectsPerScreenshot),
	thumb: z.boolean()
});
z.object({
	version: z.literal(1),
	org: z.string(),
	repo: z.string(),
	build: z.string(),
	/** Unique per message. A split message's halves are `<chunk>.0` and `<chunk>.1`. */
	chunk: z.string().regex(/^c_[0-9a-f]{32}(\.[01])*$/),
	settings: DiffSettingsSchema,
	pairs: z.array(DiffPairSchema).min(1).max(25)
});
z.object({
	/** The comparison identity from the queued pair. */
	comparison_key: DiffPairSchema.shape.comparison_key,
	base_sha256: Sha256Schema.nullable(),
	head_sha256: Sha256Schema,
	/** This pair supplied a thumbnail. Several results in the same receipt can share a head. */
	produced_thumbnail: z.literal(true).optional(),
	outcome: z.enum([
		"unchanged",
		"changed",
		"error"
	]),
	changed_pixels: z.number().int().nonnegative(),
	changed_ratio: z.number().min(0).max(1),
	size_changed: z.boolean(),
	fingerprint: z.string().nullable(),
	/** SHA-256 of the mask PNG, which the consumer stored with this message's results. */
	mask_sha256: Sha256Schema.nullable(),
	region_detail_sha256: Sha256Schema.optional(),
	region_count: z.number().int().nonnegative().nullable().optional(),
	error: z.string().nullable()
});
// ../shared/src/api/organization-management.ts
const AssignableRoleSchema = z.enum([
	"viewer",
	"member",
	"admin"
]);
const RoleSchema = z.enum([...AssignableRoleSchema.options, "owner"]);
const Id = z.string().min(1).max(128);
const OrganizationMembersSchema = z.object({
	mode: z.enum([
		"invite",
		"directory",
		"unavailable"
	]),
	roles: z.array(AssignableRoleSchema),
	members: z.array(z.object({
		id: Id,
		name: z.string().nullable(),
		email: z.email(),
		role: RoleSchema.nullable(),
		directory_managed: z.boolean(),
		editable: z.boolean()
	})),
	invitations: z.array(z.object({
		id: Id,
		email: z.email(),
		role: RoleSchema.nullable(),
		state: z.enum(["pending", "expired"]),
		editable: z.boolean()
	}))
});
z.discriminatedUnion("action", [
	z.object({
		action: z.literal("invite"),
		email: z.email().max(254),
		role: AssignableRoleSchema
	}),
	z.object({
		action: z.literal("resend"),
		id: Id
	}),
	z.object({
		action: z.literal("cancel"),
		id: Id
	}),
	z.object({
		action: z.literal("role"),
		id: Id,
		role: AssignableRoleSchema
	}),
	z.object({
		action: z.literal("remove"),
		id: Id
	})
]);
const ApiKeyScopeSchema = z.enum(["upload", "review"]);
const CreateApiKeySchema = z.object({
	name: z.string().trim().min(1).max(80),
	repository: z.string().min(1).max(128),
	scopes: z.array(ApiKeyScopeSchema).min(1).max(2)
});
const ApiKeySchema = z.object({
	id: Id,
	name: z.string().nullable(),
	repository: z.string(),
	creator: z.string(),
	scopes: z.array(ApiKeyScopeSchema),
	created_at: z.number().int(),
	last_used_at: z.number().int().nullable()
});
const ApiKeysSchema = z.object({ keys: z.array(ApiKeySchema) });
const CreatedApiKeySchema = z.object({
	key: ApiKeySchema,
	secret: z.string()
});
const ManagementResultSchema = z.object({ ok: z.literal(true) });
const RepositoryReviewersSchema = z.object({ reviewers: z.array(z.object({
	id: z.uuid(),
	login: z.string(),
	github_id: z.string(),
	repository: z.string().nullable(),
	created_at: z.number().int()
})) });
/** Optimistic precondition only. The server still checks the live installation and admin. */
const ReviewerBindingSchema = z.object({
	installation_id: Id,
	github_home_revision: z.number().int().nonnegative()
});
const ReviewerLookupSchema = z.object({ login: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/) });
const ReviewerIdentitySchema = z.object({ github_id: z.string().regex(/^[1-9][0-9]{0,19}$/) });
z.discriminatedUnion("action", [ReviewerLookupSchema.extend({
	...ReviewerIdentitySchema.shape,
	action: z.literal("invite"),
	id: z.uuid(),
	repository: Id,
	repository_id: Id,
	reviewer_binding: ReviewerBindingSchema
}), z.object({
	action: z.literal("revoke"),
	id: z.uuid()
})]);
// ../shared/src/github.ts
/** A GitHub id (installation, account, repository), as a decimal string. */
const GitHubIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/, "a GitHub id: decimal digits");
const OrgSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "lowercase letters, digits and '-'");
const INSTALLATION_STATES = [
	"active",
	"suspended",
	"deleted"
];
/**
* Whether linking this installation would claim the monthly free allowance (issue #1, "Free
* allowance eligibility"): each GitHub account, installation and organization claims it once.
* `claimed`: this installation's claim belongs to the organization it is linked to.
*/
const FREE_ALLOWANCE_STATES = [
	"available",
	"claimed",
	"unavailable"
];
/** A repository the installation can reach, and whether it is enrolled with us. */
const InstallationRepositorySchema = z.object({
	github_id: z.string(),
	full_name: z.string(),
	/** Our repository, once the installation is linked: its organization and slug, for links. */
	enrolled: z.object({
		org: z.string(),
		repo: z.string(),
		enabled: z.boolean()
	}).nullable()
});
/** An organization the signed-in person can link an installation to (they own or administer it). */
const LinkableOrganizationSchema = z.object({
	slug: z.string(),
	name: z.string(),
	role: RoleSchema
});
/** What the enrolment page shows for one installation. */
const InstallationViewSchema = z.object({
	id: z.string(),
	account: z.object({
		login: z.string(),
		type: z.enum(["User", "Organization"])
	}),
	state: z.enum(INSTALLATION_STATES),
	/** Where on GitHub to change which repositories the app can reach. */
	manage_url: z.string(),
	/** The organization it is linked to, or null while unlinked. */
	org: z.object({
		slug: z.string(),
		name: z.string()
	}).nullable(),
	repositories: z.array(InstallationRepositorySchema),
	/** Where the person may link it: organizations they own or administer. */
	organizations: z.array(LinkableOrganizationSchema),
	/** A new organization's slug and name, from the GitHub account, if the person makes one. */
	suggested: z.object({
		slug: z.string(),
		name: z.string()
	}),
	free_allowance: z.enum(FREE_ALLOWANCE_STATES),
	/** Direct GitHub sessions can confirm single-destination workspace setup. */
	direct_setup: z.literal(true).optional()
});
/** Link to an existing organization, or create one with the defaults returned by the service. */
const LinkInstallationSchema = z.union([z.object({ org: OrgSlugSchema }), z.object({ new_org: z.object({
	slug: OrgSlugSchema,
	name: z.string().trim().min(1).max(100)
}) })]);
const LinkResultSchema = z.object({
	installation: InstallationViewSchema,
	/** `claimed` the first time an account, installation and organization link; otherwise `unavailable`. */
	free_allowance: z.enum(["claimed", "unavailable"])
});
/** A webhook delivery GitHub sent, as received. Its body is whatever GitHub sent. */
const WebhookPayloadSchema = z.record(z.string(), z.unknown());
const WebhookReceiptSchema = z.object({
	/** False for events the service doesn't act on; they are acknowledged and dropped. */
	queued: z.boolean(),
	delivery: z.string()
});
/** One call the recording fake GitHub received (`GITHUB_MODE=fake`). */
const GitHubCallSchema = z.object({
	seq: z.number().int().positive(),
	at: z.number().int(),
	method: z.enum(["POST", "PATCH"]),
	/** The REST path, as the real client would call it. */
	path: z.string(),
	/** The JSON body sent. */
	body: z.record(z.string(), z.unknown()),
	/** The status the fake answered with. */
	status: z.number().int(),
	/** The id of the check run or comment it created or updated. */
	id: z.number().int().nullable()
});
const GitHubLogSchema = z.object({ repositories: z.array(z.object({
	org: z.string(),
	repo: z.string(),
	full_name: z.string(),
	calls: z.array(GitHubCallSchema)
})) });
// ../shared/src/render.ts
/**
* Rendered images for agents (the MCP server's `view_screenshot`, issue #6 §4): a crop around a
* change, drawn by diff-core's `render`, small enough for a model's context.
*/
/**
* - `overlay`: the head faded, with changed pixels in a tint colour;
* - `side_by_side`: base on the left, head on the right;
* - `head`, `base`: one image as it is;
* - `mask`: the change mask (changed pixels white).
*/
const RENDER_VIEWS = [
	"overlay",
	"side_by_side",
	"head",
	"base",
	"mask"
];
const RENDER_LIMITS = {
	/** The long edge by default: about 1,400 visual tokens, under the models' 1,568 px tier. */
	defaultMaxEdge: 1024,
	/** The most a caller may ask for. */
	maxEdge: 1568,
	/** A rendered PNG larger than this is rendered again, smaller. */
	maxPngBytes: 1048576,
	/** Aggregate original or rendered comparison bytes, before base64. */
	maxInlinePngBytes: 786432,
	/** Context around a region's box when cropping to it, in pixels. */
	regionPad: 48,
	/** Images in one MCP tool result. */
	imagesPerCall: 3
};
/** One rendered PNG, encoded as base64 for the MCP tool result. */
const RenderSchema = z.object({
	name: z.string(),
	view: z.enum(RENDER_VIEWS),
	mime_type: z.literal("image/png"),
	/** The PNG, base64. */
	data: z.string(),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	bytes: z.number().int().positive(),
	/** The crop actually drawn, `[x, y, w, h]` in head pixels (clamped to the image); null for the whole image. */
	rect: z.tuple([
		z.number().int(),
		z.number().int(),
		z.number().int(),
		z.number().int()
	]).nullable(),
	/** The size of the image the crop was taken from (the head's, or the base's for `base`). */
	source: z.object({
		width: z.number().int().positive(),
		height: z.number().int().positive()
	})
});
const RenderComparisonSchema = z.object({
	images: z.array(RenderSchema).min(1).max(RENDER_LIMITS.imagesPerCall),
	unavailable: z.array(z.object({
		view: z.enum([
			"base",
			"head",
			"mask"
		]),
		status: z.union([z.literal(404), z.literal(422)]),
		code: z.enum(["image_not_found", "render_failed"]),
		message: z.string()
	})).max(RENDER_LIMITS.imagesPerCall)
});
/** `"x,y,w,h"`, four non-negative integers with a positive width and height. */
function parseRect(raw) {
	const parts = raw.split(",");
	if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9][0-9]{0,5})$/.test(part))) return null;
	const [x, y, w, h] = parts.map(Number);
	return w > 0 && h > 0 ? [
		x,
		y,
		w,
		h
	] : null;
}
// ../shared/src/api/permissions.ts
/** Stable product permissions for a person's membership in an organization. */
const PermissionSchema = z.enum([
	"builds:read",
	"reviews:decide",
	"comments:write",
	"suites:configure",
	"members:manage",
	"api-keys:manage",
	"billing:manage",
	"sso:configure",
	"installations:link",
	"github:replay"
]);
// ../shared/src/api/endpoints.ts
const SignInOrganizationsSchema = z.object({
	attempt: z.string(),
	organizations: z.array(z.object({
		id: z.string(),
		name: z.string()
	}))
});
const SignInOptionsSchema = z.object({ github_direct_fallback: z.boolean() });
const buildId = {
	schema: z.string().regex(/^b_[0-9a-f]{32}$/, "a build id: b_ and 32 hex digits"),
	description: "The build's id, `b_` and 32 hex digits.",
	invalid: {
		code: "build_not_found",
		message: (raw) => `no build ${raw} in this repository`
	}
};
const shard = {
	schema: z.string().regex(/^(0|[1-9][0-9]{0,2})$/).transform(Number),
	description: "The shard's index, from 0.",
	invalid: {
		code: "bad_shard",
		message: () => "shard must be an integer"
	}
};
const suite = {
	schema: SuiteSchema,
	description: "The suite's name.",
	invalid: {
		code: "bad_suite",
		message: () => "not a suite name"
	}
};
/** Can't reject anything; the `invalid` answer is never sent. */
const NEVER_INVALID = {
	code: "bad_request",
	message: () => "invalid query"
};
/** A query string, as given. */
const queryString = (description) => ({
	schema: z.string().optional(),
	description,
	invalid: NEVER_INVALID
});
/** A query number that is ignored, not rejected, when it doesn't parse. */
const lenientInteger = (description, check) => ({
	schema: z.coerce.number().int().refine(check).optional().catch(void 0),
	description,
	invalid: NEVER_INVALID
});
const HealthSchema = z.object({ ok: z.literal(true) });
const BuildListSchema = z.array(BuildSchema);
const IngestEvidenceKindSchema = z.enum(["changed", "removed"]);
const IngestEvidenceEntrySchema = ResultEntrySchema.pick({
	name: true,
	status: true,
	changed_pixels: true,
	changed_ratio: true,
	region_count: true,
	size_changed: true,
	error: true
}).extend({ status: IngestEvidenceKindSchema });
const IngestStatusSchema = BuildSchema.omit({
	ai_findings: true,
	ai_coverage: true,
	review_revision: true
}).extend({ evidence: z.object({
	entries: z.array(IngestEvidenceEntrySchema).max(10),
	has_more: z.boolean()
}).nullable().optional() });
const RegisterResultSchema = z.object({ 
/** The SHA-256 of every image the repository doesn't hold (docs/retention.md): upload these. */
missing: z.array(Sha256Schema) });
const UploadPackResultSchema = z.object({
	/** False when every image in the pack was already stored (a retry). */
	stored: z.boolean(),
	images: z.number().int().positive()
});
const FinalizeResultSchema = z.object({
	build: BuildSchema,
	/**
	* The page the build is reviewed on: its pull request's, or the build's own. Present when
	* the directory can supply the repository’s names.
	*/
	review_url: z.url().optional()
});
const LogoutResultSchema = z.object({ signed_out: z.literal(true) });
const BillingKindSchema = z.enum(["self_serve", "enterprise"]);
const OrganizationClosurePreviewSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("assistance_required") }),
	z.object({ status: z.literal("sign_in_required") }),
	z.object({
		status: z.literal("eligible"),
		organization_id: z.string(),
		slug: z.string(),
		name: z.string(),
		repositories: z.number().int().nonnegative(),
		confirmation: z.string()
	})
]);
const OrganizationDeparturePreviewSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("assistance_required") }),
	z.object({ status: z.literal("sign_in_required") }),
	z.object({
		status: z.literal("eligible"),
		organization_id: z.string(),
		confirmation: z.string()
	})
]);
/** The signed-in person: who they are, their organizations and roles, and each one's repositories. */
const MeSchema = z.object({
	/** The GitHub App for this environment, when configured. */
	github_app_slug: z.string().optional(),
	/** The upload origin when it is configured separately from the browser app. */
	api_url: z.url().optional(),
	user: z.object({
		id: z.string(),
		login: z.string(),
		email: z.string().nullable(),
		name: z.string().nullable(),
		github_user_id: z.string().nullable(),
		workos_user_id: z.string().nullable()
	}),
	/** An omitted organization may be temporarily unverifiable. */
	organizations_complete: z.literal(false).optional(),
	organizations: z.array(z.object({
		id: z.string(),
		slug: z.string(),
		name: z.string(),
		billing: BillingKindSchema,
		/** The WorkOS organization holding this organization's SSO connections. */
		workos_org_id: z.string().nullable(),
		role: RoleSchema,
		permissions: PermissionSchema.array().optional(),
		repository_only: z.literal(true).optional(),
		can_manage_reviewers: z.literal(true).optional(),
		/** Missing repositories may still be accessible by their exact path. */
		repositories_complete: z.literal(false).optional(),
		repositories: z.array(z.object({
			id: z.string(),
			slug: z.string(),
			full_name: z.string(),
			enabled: z.boolean(),
			reviewer_binding: ReviewerBindingSchema.optional()
		}))
	}))
});
const RepositorySetupSchema = z.object({
	access_url: z.string().nullable(),
	repositories: z.array(z.object({
		slug: z.string(),
		full_name: z.string(),
		connected_at: z.number().int(),
		/** GitHub's latest repository update, when available from the installation listing. */
		updated_at: z.number().int().nullable(),
		/** Last UTC day with a finalized upload containing screenshots. */
		last_build_day: z.string().nullable()
	}))
});
/** `/v1/repos/{org}/{repo}`: a repository a credential can't use is answered as if it didn't exist. */
const SlugSchema = z.string().regex(/^[\w.-]{1,100}$/);
const repositoryParams = {
	org: {
		schema: SlugSchema,
		description: "The organization's slug.",
		invalid: {
			code: "repository_not_found",
			message: (raw) => `no organization ${raw}`
		}
	},
	repo: {
		schema: SlugSchema,
		description: "The repository's slug within the organization.",
		invalid: {
			code: "repository_not_found",
			message: (raw) => `no repository ${raw}`
		}
	}
};
const DevRepositorySchema = z.object({
	org: z.string().regex(/^[a-z0-9-]{1,40}$/),
	/** "owner/name", as GitHub would report it. */
	repo: z.string().regex(/^[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/),
	/** The GitHub repository id an OIDC token's `repository_id` claim would carry. */
	github_repository_id: z.string().regex(/^[0-9]{1,20}$/).optional(),
	scopes: z.array(z.enum(["upload", "review"])).default(["upload", "review"]),
	/**
	* Link the repository to this GitHub App installation, recorded as if its webhook had arrived and
	* it had been enrolled, so pull request builds get check runs and a comment (from the recording
	* fake GitHub, under `GITHUB_MODE=fake`).
	*/
	installation: z.object({
		id: GitHubIdSchema,
		account_id: GitHubIdSchema,
		account_login: z.string()
	}).optional(),
	/**
	* Credits granted to a new organization, so local builds aren't refused for want of them
	* (docs/billing.md). An organization that already exists keeps what it has. 0 grants none.
	*/
	credits: z.number().int().nonnegative().max(1e9).default(1e8),
	/**
	* People in the organization besides `dev`, each with a role, as if invited: local users with a
	* made-up GitHub identity, whom the fake AuthKit lists. A viewer to sign in as, say. Under the
	* fake AuthKit (and no real GitHub sign-in), adding any approves the organization for early
	* access, so they're admitted. A
	* role given again replaces the last.
	*/
	members: z.array(z.object({
		login: z.string().regex(/^[a-z0-9-]{1,39}$/),
		role: RoleSchema
	})).max(20).default([])
});
const DevRepositoryCreatedSchema = z.object({
	org_id: z.string(),
	repo_id: z.string(),
	github_repository_id: z.string(),
	review_url: z.url(),
	/** The only place the token's secret ever appears. */
	token: z.string()
});
const installation = {
	schema: GitHubIdSchema,
	description: "The GitHub App installation's id, as GitHub's setup URL passes it.",
	invalid: {
		code: "installation_not_found",
		message: (raw) => `no installation ${raw}`
	}
};
/** Days of usage a dev organization is given, as if its repository had built on them (`just seed`). */
const DevUsageSchema = z.object({ days: z.array(UsageDaySchema.refine((row) => {
	const at = Date.parse(`${row.day}T00:00:00Z`);
	return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === row.day;
}, {
	message: "not a calendar day",
	path: ["day"]
})).max(62).refine((days) => new Set(days.map((row) => row.day)).size === days.length, "days must be unique") });
const DevResetResultSchema = z.object({
	repositories: z.number().int().nonnegative(),
	objects: z.number().int().nonnegative()
});
const readBuilds = { name: "builds:read" };
const readComments = {
	name: "builds:read",
	browserOnly: true,
	message: "Sign in to read comments."
};
const buildsList = {
	id: "builds.list",
	method: "GET",
	path: "/v1/builds",
	summary: "Builds, newest first.",
	access: "credential",
	permission: readBuilds,
	response: BuildListSchema,
	status: [200],
	errors: []
};
const buildsGet = {
	id: "builds.get",
	method: "GET",
	path: "/v1/builds/{id}",
	summary: "One build in the named repository.",
	access: "credential",
	permission: readBuilds,
	params: { id: buildId },
	response: BuildSchema,
	status: [200],
	errors: [
		"pr_mismatch",
		"ref_mismatch",
		"build_not_found"
	]
};
const buildsResults = {
	id: "builds.results",
	method: "GET",
	path: "/v1/builds/{id}/results",
	summary: "Every screenshot of a completed build and how it compares with the reference.",
	access: "credential",
	permission: readBuilds,
	params: { id: buildId },
	response: ResultsSchema,
	status: [200],
	errors: ["results_not_ready"]
};
const buildsTests = {
	...buildsResults,
	id: "builds.tests",
	path: "/v1/builds/{id}/tests",
	summary: "Active screenshots in a build and their recent comparison history on the base branch.",
	response: TestListSchema
};
const MAX_SCREENSHOT_PAGE = 1e3;
const buildsScreenshots = {
	id: "builds.screenshots",
	method: "GET",
	path: "/v1/builds/{id}/screenshots",
	summary: "A page of a build's screenshots for review: results entries, their decisions and signed image URLs. Not ready (`ready: false`) until the build has results.",
	access: "credential",
	permission: readBuilds,
	params: { id: buildId },
	query: {
		cursor: {
			schema: z.string().max(LIMITS.maxPageCursorLength).optional(),
			description: "The opaque next_cursor of the previous page with the same filters.",
			invalid: {
				code: "bad_request",
				message: () => "invalid page cursor"
			}
		},
		limit: {
			schema: z.string().regex(/^[1-9][0-9]{0,3}$/).transform(Number).pipe(z.number().max(MAX_SCREENSHOT_PAGE)).optional(),
			description: `Entries per page, 1 to ${MAX_SCREENSHOT_PAGE} (default 200).`,
			invalid: {
				code: "bad_limit",
				message: () => `limit must be 1 to ${MAX_SCREENSHOT_PAGE}`
			}
		},
		status: {
			schema: z.string().transform((raw) => [...new Set(raw.split(","))].sort()).pipe(z.array(z.enum(ENTRY_STATUSES))).optional(),
			description: `Only these statuses, comma separated: ${ENTRY_STATUSES.join(", ")}.`,
			invalid: {
				code: "bad_status",
				message: () => `status must be a comma-separated list of ${ENTRY_STATUSES.join(", ")}`
			}
		},
		changed_only: {
			schema: z.string().optional().transform((raw) => raw === "1" || raw === "true"),
			description: "`true` (or `1`) leaves unchanged screenshots out.",
			invalid: NEVER_INVALID
		},
		name: queryString("Only the screenshot with this name (a page of at most one entry)."),
		include_regions: {
			schema: z.string().transform((raw) => raw === "1" || raw === "true").optional(),
			description: "Load change regions for this page and cap the page at 50 entries. Exact-name reads also load regions.",
			invalid: NEVER_INVALID
		}
	},
	response: ScreenshotPageSchema,
	status: [200],
	errors: ["images_unavailable"]
};
const buildsImage = {
	id: "builds.image",
	method: "GET",
	path: "/v1/builds/{id}/images/{sha256}",
	summary: "Stream one original PNG from the build's published comparison.",
	access: "credential",
	permission: readBuilds,
	params: {
		id: buildId,
		sha256: {
			schema: Sha256Schema,
			description: "Expected SHA-256 of the image.",
			invalid: {
				code: "bad_image_url",
				message: () => "invalid image SHA-256"
			}
		}
	},
	query: {
		name: {
			schema: ScreenshotNameSchema,
			description: "Exact name of the screenshot in the build.",
			invalid: {
				code: "bad_image_url",
				message: () => "an exact screenshot name is required"
			}
		},
		layer: {
			schema: z.enum([
				"head",
				"base",
				"mask",
				"thumb"
			]),
			description: "Screenshot layer to download.",
			invalid: {
				code: "bad_image_url",
				message: () => "invalid image layer"
			}
		}
	},
	response: z.undefined(),
	responseContentType: "image/png",
	status: [200],
	errors: [
		"bad_image_url",
		"results_not_ready",
		"screenshot_not_found",
		"image_not_found"
	]
};
const buildsReview = {
	id: "builds.review",
	method: "POST",
	path: "/v1/builds/{id}/review",
	summary: "Approve, reject or clear (null) decisions in one batch. Supply if_review_revision to match and advance the build's review_revision (zero if absent), even when the verdict is unchanged. An empty batch requires if_review_revision and advances only the revision, preserving decision authors and timestamps.",
	access: "review",
	permission: { name: "reviews:decide" },
	params: { id: buildId },
	body: ReviewRequestSchema,
	jsonBodyLimit: 5242880,
	response: ReviewResultSchema,
	status: [200],
	errors: [
		"stale_decision",
		"stale_review",
		"not_reviewable",
		"superseded",
		"agent_reviews_off",
		"review_unavailable"
	]
};
const renderInvalid = (what) => ({
	code: "bad_render",
	message: () => what
});
const buildsRender = {
	id: "builds.render",
	method: "GET",
	path: "/v1/builds/{id}/render",
	summary: `One screenshot of a completed build drawn for an agent: cropped to \`rect\` and scaled to fit \`max_edge\` (at most ${RENDER_LIMITS.maxEdge} px), as a base64 PNG.`,
	access: "credential",
	permission: readBuilds,
	params: { id: buildId },
	query: {
		name: {
			schema: ScreenshotNameSchema,
			description: "The screenshot's name.",
			invalid: {
				code: "screenshot_not_found",
				message: (raw) => `no screenshot ${raw} in this build`
			}
		},
		view: {
			schema: z.enum(RENDER_VIEWS).default("overlay"),
			description: `What to draw: ${RENDER_VIEWS.join(", ")} (default overlay).`,
			invalid: renderInvalid(`view must be one of ${RENDER_VIEWS.join(", ")}`)
		},
		rect: {
			schema: z.string().transform(parseRect).pipe(z.tuple([
				z.number(),
				z.number(),
				z.number(),
				z.number()
			])).optional(),
			description: "The crop, `x,y,w,h` in head pixels; the whole image when left out.",
			invalid: renderInvalid("rect must be x,y,w,h: four integers, w and h positive")
		},
		max_edge: {
			schema: z.string().regex(/^[1-9][0-9]{0,3}$/).transform(Number).pipe(z.number().max(RENDER_LIMITS.maxEdge)).optional(),
			description: `The output's long edge at most, 1 to ${RENDER_LIMITS.maxEdge} (default ${RENDER_LIMITS.defaultMaxEdge}).`,
			invalid: renderInvalid(`max_edge must be 1 to ${RENDER_LIMITS.maxEdge}`)
		}
	},
	response: RenderSchema,
	status: [200],
	errors: [
		"results_not_ready",
		"screenshot_not_found",
		"image_not_found",
		"render_failed"
	]
};
const sessionGet = {
	id: "session.get",
	method: "GET",
	path: "/v1/credential-context",
	summary: "Who this credential is, for the UI: its organization and repository by name, and its scopes.",
	access: "credential",
	permission: readBuilds,
	response: SessionViewSchema,
	status: [200],
	errors: ["repository_not_found"]
};
const pullsList = {
	id: "pulls.list",
	method: "GET",
	path: "/v1/pulls",
	summary: "Pull requests with builds, most recently built first.",
	access: "credential",
	permission: readBuilds,
	response: z.array(PullViewSchema),
	status: [200],
	errors: []
};
const pullsSearch = {
	...pullsList,
	id: "pulls.search",
	path: "/v1/pulls/search",
	summary: "Search pull requests with builds by GitHub state, number, title or branch.",
	access: "session",
	permission: {
		...readBuilds,
		browserOnly: true,
		message: "Sign in to search pull requests."
	},
	query: {
		state: {
			schema: PullStateSchema.optional(),
			description: "Only pull requests in this GitHub state. Omit to show all states.",
			invalid: {
				code: "bad_request",
				message: () => "state must be open, merged or closed"
			}
		},
		q: queryString("Search for a pull request by number, title or branch.")
	},
	response: z.array(PullViewSchema),
	status: [200],
	errors: ["bad_request", "forbidden"]
};
const baselinesList = {
	id: "baselines.list",
	method: "GET",
	path: "/v1/baselines",
	summary: "Each suite's base branch: the build pull requests compare with, and its newest builds.",
	access: "credential",
	permission: readBuilds,
	response: z.array(BaselineViewSchema),
	status: [200],
	errors: []
};
const pullsGet = {
	id: "pulls.get",
	method: "GET",
	path: "/v1/pulls/{pr}",
	summary: "One pull request: the latest build of each suite and the review's progress.",
	access: "credential",
	permission: readBuilds,
	params: { pr: {
		schema: z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number),
		description: "The pull request's number.",
		invalid: {
			code: "pull_not_found",
			message: (raw) => `no pull request ${raw}`
		}
	} },
	response: PullViewSchema,
	status: [200],
	errors: ["pull_not_found"]
};
const suiteCollection = {
	id: "suites.list",
	method: "GET",
	path: "/v1/suites",
	summary: "Suites with full builds, their base branches, and the repository-wide agent review policy.",
	access: "credential",
	permission: readBuilds,
	response: RepositorySuitesSchema,
	status: [200],
	errors: [],
	response: z.object({ suites: z.array(RepositorySuitesSchema.shape.suites.element.omit({ agent_reviews: true })) }),
	summary: "Suites with builds and their base branches."
};
const configureSuites = {
	name: "suites:configure",
	browserOnly: true,
	message: "Only the organization's owners and admins signed in from the browser can change these settings."
};
const settingsSession = { if_reviewer: SessionReviewRequestSchema.shape.if_reviewer.optional().describe("Require this signed-in user (user:<id>) before changing settings.") };
const repositoryAgentReviewsPut = {
	id: "suites.agentReviews.put",
	method: "PUT",
	path: "/v1/suites/agent-reviews",
	summary: "Turn agent reviews on or off across the repository as an owner or admin signed in from the browser. Applies to all suites.",
	access: "review",
	permission: configureSuites,
	body: RepositoryAgentReviewsUpdateSchema.extend(settingsSession),
	response: RepositoryAgentReviewsSchema,
	status: [200],
	errors: ["all_suites_confirmation_required", "session_changed"]
};
const repositoryAiSettingsGet = {
	id: "repository.aiSettings.get",
	method: "GET",
	path: "/v1/settings/ai-analysis",
	summary: "Read the repository’s AI analysis preview settings.",
	access: "review",
	permission: configureSuites,
	response: AiSettingsSchema,
	status: [200],
	errors: []
};
const repositoryAiSettingsPut = {
	...repositoryAiSettingsGet,
	id: "repository.aiSettings.put",
	method: "PUT",
	summary: "Opt this repository and its selected suites into the AI analysis preview.",
	body: AiSettingsUpdateSchema.extend(settingsSession),
	errors: ["stale_ai_settings", "session_changed"]
};
const repositoryCheckSettingsGet = {
	id: "repository.checkSettings.get",
	method: "GET",
	path: "/v1/settings/checks",
	summary: "Read how the repository reports checks awaiting visual review.",
	access: "credential",
	permission: readBuilds,
	response: RepositoryCheckSettingsSchema,
	status: [200],
	errors: []
};
const repositoryCheckSettingsPut = {
	...repositoryCheckSettingsGet,
	id: "repository.checkSettings.put",
	method: "PUT",
	summary: "Set how new builds report checks awaiting visual review. Requires a browser owner or admin.",
	access: "review",
	permission: configureSuites,
	body: RepositoryCheckSettingsUpdateSchema.extend(settingsSession),
	errors: ["session_changed"]
};
const forkPreviewSettingsGet = {
	...repositoryCheckSettingsGet,
	id: "repository.forkPreviews.get",
	path: "/v1/settings/fork-previews",
	summary: "Whether this repository accepts preview uploads from fork pull requests.",
	response: ForkPreviewSettingsSchema
};
const forkPreviewSettingsPut = {
	...forkPreviewSettingsGet,
	id: "repository.forkPreviews.put",
	method: "PUT",
	summary: "Allow or stop preview uploads from fork pull requests. Requires a browser owner or admin.",
	access: "review",
	permission: configureSuites,
	body: ForkPreviewSettingsSchema.extend(settingsSession).strict(),
	errors: ["session_changed", "not_found"]
};
const suitesSettingsGet = {
	id: "suites.settings.get",
	method: "GET",
	path: "/v1/suites/{suite}/settings",
	summary: "A suite's saved comparison settings and the repository-wide agent review policy.",
	access: "credential",
	permission: readBuilds,
	params: { suite },
	response: SuiteSettingsViewSchema,
	status: [200],
	errors: []
};
const suitesSettingsPut = {
	id: "suites.settings.put",
	method: "PUT",
	path: "/v1/suites/{suite}/settings",
	summary: "Change a suite's comparison settings as an owner or admin signed in from the browser. New builds use them; existing builds keep their comparison settings.",
	access: "review",
	permission: configureSuites,
	params: { suite },
	body: SuiteSettingsPatchSchema.extend(settingsSession),
	response: SuiteSettingsSchema,
	status: [200],
	errors: ["session_changed"]
};
/** `/ui-api/orgs/{org}`: an organization the signed-in person isn't a member of is answered as if it didn't exist. */
const organizationParams = { org: {
	schema: SlugSchema,
	description: "The organization's slug.",
	invalid: {
		code: "organization_not_found",
		message: (raw) => `no organization ${raw}`
	}
} };
const membersManage = {
	name: "members:manage",
	fresh: true,
	membershipUnavailable: "management_unavailable"
};
const apiKeysManage = {
	name: "api-keys:manage",
	fresh: true,
	membershipUnavailable: "management_unavailable"
};
const billingManage = {
	name: "billing:manage",
	fresh: true,
	membershipUnavailable: "billing_unavailable"
};
const orgsBilling = {
	id: "orgs.billing",
	method: "GET",
	path: "/ui-api/orgs/{org}/billing",
	summary: "An organization's billing: this month's screenshots against the free allowance, paid credits left, the packs for sale, and the latest purchases and grants.",
	access: "session",
	permission: null,
	params: organizationParams,
	response: BillingSummarySchema,
	status: [200],
	errors: ["organization_not_found"]
};
const orgsBillingCheckoutAttempt = {
	id: "orgs.billing.checkoutAttempt",
	method: "POST",
	path: "/ui-api/orgs/{org}/billing/checkout-sessions",
	summary: "Start or retry one Checkout attempt for a credit pack: a Stripe Checkout page to send the browser to. The credits arrive with Stripe's webhook once the payment succeeds. Owners and admins only.",
	access: "session",
	permission: billingManage,
	params: organizationParams,
	body: CheckoutAttemptRequestSchema,
	response: RedirectSchema,
	status: [200],
	errors: [
		"organization_not_found",
		"forbidden",
		"unknown_pack",
		"checkout_attempt_expired",
		"checkout_attempt_changed",
		"checkout_attempt_pending",
		"checkout_outcome_unknown",
		"billing_unavailable"
	]
};
const orgsBillingPortal = {
	id: "orgs.billing.portal",
	method: "POST",
	path: "/ui-api/orgs/{org}/billing/portal-sessions",
	summary: "Open the Stripe customer portal (receipts and saved cards) for an organization that has bought credits. Owners and admins only.",
	access: "session",
	permission: billingManage,
	params: organizationParams,
	response: RedirectSchema,
	status: [200],
	errors: [
		"organization_not_found",
		"forbidden",
		"no_billing_customer",
		"billing_unavailable"
	]
};
const organizationManagementErrors = [
	"organization_not_found",
	"organization_suspended",
	"forbidden",
	"management_unavailable"
];
const orgsMembers = {
	id: "orgs.members",
	method: "GET",
	path: "/ui-api/orgs/{org}/members",
	summary: "List an organization's managed members. Owners and admins only.",
	access: "session",
	permission: membersManage,
	params: organizationParams,
	response: OrganizationMembersSchema.omit({ invitations: true }),
	status: [200],
	errors: organizationManagementErrors
};
const membershipErrors = [
	...organizationManagementErrors,
	"not_found",
	"membership_conflict"
];
const memberId = {
	schema: z.string().min(1).max(128),
	description: "Membership identifier for this organization.",
	invalid: {
		code: "not_found",
		message: () => "No such member or invitation."
	}
};
const orgsInvitations = {
	...orgsMembers,
	id: "orgs.invitations",
	path: "/ui-api/orgs/{org}/invitations",
	summary: "List outstanding organization invitations.",
	response: OrganizationMembersSchema.pick({
		mode: true,
		invitations: true
	})
};
const orgsInvite = {
	...orgsInvitations,
	id: "orgs.invitations.create",
	method: "POST",
	summary: "Invite a person to an organization.",
	body: z.object({
		email: z.email().max(254),
		role: AssignableRoleSchema
	}),
	response: ManagementResultSchema,
	errors: membershipErrors
};
const orgsCancelInvitation = {
	...orgsInvite,
	id: "orgs.invitations.cancel",
	method: "DELETE",
	path: "/ui-api/orgs/{org}/invitations/{invitation}",
	params: {
		...organizationParams,
		invitation: memberId
	},
	summary: "Cancel an organization invitation.",
	body: void 0
};
const orgsResendInvitation = {
	...orgsCancelInvitation,
	id: "orgs.invitations.resend",
	method: "POST",
	path: "/ui-api/orgs/{org}/invitations/{invitation}/resend",
	summary: "Resend a pending organization invitation."
};
const orgsChangeRole = {
	...orgsInvite,
	id: "orgs.members.role",
	method: "PATCH",
	path: "/ui-api/orgs/{org}/members/{member}",
	params: {
		...organizationParams,
		member: memberId
	},
	summary: "Change a member's role in this organization.",
	body: z.object({ role: AssignableRoleSchema })
};
const orgsRemoveMember = {
	...orgsChangeRole,
	id: "orgs.members.remove",
	method: "DELETE",
	summary: "Remove a member from this organization.",
	body: void 0
};
const orgsReviewers = {
	id: "orgs.reviewers",
	method: "GET",
	path: "/ui-api/orgs/{org}/reviewer-grants",
	summary: "List external reviewers invited to individual repositories in this GitHub workspace.",
	access: "session",
	permission: membersManage,
	params: organizationParams,
	response: RepositoryReviewersSchema,
	status: [200],
	errors: organizationManagementErrors
};
const orgsReviewersResolve = {
	id: "orgs.reviewers.resolve",
	method: "POST",
	path: "/ui-api/orgs/{org}/github-reviewer-lookups",
	summary: "Resolve a personal GitHub username before starting an invitation. Does not grant access.",
	access: "session",
	permission: membersManage,
	params: organizationParams,
	body: ReviewerLookupSchema,
	response: ReviewerIdentitySchema,
	status: [200],
	errors: [...organizationManagementErrors, "not_found"]
};
const repositoryManagementParams = {
	...organizationParams,
	repo: repositoryParams.repo
};
const repoInviteReviewer = {
	id: "repos.reviewers.invite",
	method: "POST",
	path: "/ui-api/repos/{org}/{repo}/reviewer-grants",
	summary: "Invite a resolved GitHub account to review this repository.",
	access: "session",
	permission: membersManage,
	params: repositoryManagementParams,
	body: ReviewerLookupSchema.extend({
		...ReviewerIdentitySchema.shape,
		id: z.uuid(),
		repository_id: z.string().min(1).max(128),
		reviewer_binding: ReviewerBindingSchema
	}),
	response: ManagementResultSchema.extend({ already_granted_to: ReviewerIdentitySchema.shape.github_id.optional() }),
	status: [200],
	errors: membershipErrors
};
const orgsRevokeReviewer = {
	...orgsReviewers,
	id: "orgs.reviewers.revoke",
	method: "DELETE",
	path: "/ui-api/orgs/{org}/reviewer-grants/{grant}",
	summary: "Revoke a reviewer grant in this organization, including grants to repositories no longer visible.",
	params: {
		...organizationParams,
		grant: {
			schema: z.uuid(),
			description: "Reviewer grant identifier.",
			invalid: {
				code: "not_found",
				message: () => "No such reviewer grant."
			}
		}
	},
	response: ManagementResultSchema,
	errors: membershipErrors
};
const orgsApiKeys = {
	id: "orgs.api-keys",
	method: "GET",
	path: "/ui-api/orgs/{org}/api-keys",
	summary: "List active repository API keys without secrets. Owners and admins only.",
	access: "session",
	permission: apiKeysManage,
	params: organizationParams,
	response: ApiKeysSchema,
	status: [200],
	errors: organizationManagementErrors
};
const orgsApiKeysCreate = {
	id: "repos.api-keys.create",
	method: "POST",
	path: "/ui-api/repos/{org}/{repo}/api-keys",
	summary: "Create a repository API key and return its secret once. Owners and admins only.",
	access: "session",
	permission: apiKeysManage,
	params: repositoryManagementParams,
	body: CreateApiKeySchema.omit({ repository: true }),
	response: CreatedApiKeySchema,
	status: [201],
	errors: [
		...organizationManagementErrors,
		"repository_not_found",
		"repository_disabled"
	]
};
const orgsApiKeysRevoke = {
	id: "orgs.api-keys.revoke",
	method: "DELETE",
	path: "/ui-api/orgs/{org}/api-keys/{key}",
	summary: "Revoke a repository API key. Owners and admins only.",
	access: "session",
	permission: apiKeysManage,
	params: {
		...organizationParams,
		key: {
			schema: z.string().regex(/^tok[a-z0-9]+$/),
			description: "API key identifier.",
			invalid: {
				code: "not_found",
				message: () => "No such API key."
			}
		}
	},
	response: ManagementResultSchema,
	status: [200],
	errors: [...organizationManagementErrors, "not_found"]
};
const orgsSsoPortal = {
	id: "orgs.sso.portal",
	method: "POST",
	path: "/ui-api/orgs/{org}/sso/portal-sessions",
	summary: "Open WorkOS SSO setup for a linked Enterprise organization. Owners and admins only.",
	access: "session",
	permission: {
		name: "sso:configure",
		fresh: true,
		membershipUnavailable: "sso_unavailable"
	},
	params: organizationParams,
	response: RedirectSchema,
	status: [200],
	errors: [
		"organization_not_found",
		"forbidden",
		"sso_unavailable"
	]
};
const orgsBillingAutoTopUp = {
	id: "orgs.billing.auto-top-up",
	method: "PUT",
	path: "/ui-api/orgs/{org}/billing/auto-top-up",
	summary: "Activate verified automatic top-up settings or turn them off.",
	access: "session",
	permission: billingManage,
	params: organizationParams,
	body: z.discriminatedUnion("action", [z.object({ action: z.literal("disable") }), z.object({
		action: z.literal("activate"),
		consent_id: z.uuid()
	})]),
	response: ManagementResultSchema,
	status: [200],
	errors: [
		"organization_not_found",
		"forbidden",
		"billing_unavailable",
		"top_up_setup_changed"
	]
};
const orgsPaymentSetup = {
	...orgsBillingAutoTopUp,
	id: "orgs.billing.payment-method-setup",
	method: "POST",
	path: "/ui-api/orgs/{org}/billing/payment-method-setup-sessions",
	summary: "Create a provider session to collect a card for automatic top-up.",
	body: AutoTopUpSetupSchema,
	response: RedirectSchema,
	errors: [
		"organization_not_found",
		"forbidden",
		"no_billing_customer",
		"billing_unavailable",
		"bad_request",
		"top_up_enabled"
	]
};
const orgsUsage = {
	id: "orgs.usage",
	method: "GET",
	path: "/ui-api/orgs/{org}/usage",
	summary: "Recorded organization usage and available credits without live repository reads.",
	access: "session",
	permission: readBuilds,
	params: organizationParams,
	response: OrgUsageSchema,
	status: [200],
	errors: ["organization_not_found"]
};
const orgsActivity = {
	...orgsUsage,
	id: "orgs.activity",
	path: "/ui-api/orgs/{org}/activity",
	summary: "Live repository activity, including the newest build and first upload history.",
	response: OrgActivitySchema,
	errors: ["organization_not_found", "wrong_object"]
};
const orgsPulls = {
	id: "orgs.pulls",
	method: "GET",
	path: "/ui-api/orgs/{org}/review-inbox",
	summary: "The organization's inbox: recent, awaiting, accepted, or completed pull requests.",
	access: "session",
	permission: readBuilds,
	params: organizationParams,
	query: {
		view: {
			schema: z.enum(OrganizationInboxViews).default("recent"),
			description: "Choose one set of pull requests and its ordering.",
			invalid: {
				code: "bad_request",
				message: () => "Unknown review inbox view."
			}
		},
		repo: {
			schema: SlugSchema.optional(),
			description: "Limit the list to a listed, enabled repository by its slug within this organization.",
			invalid: {
				code: "bad_request",
				message: () => "repo must be a repository slug"
			}
		},
		cursor: {
			schema: z.string().max(480).regex(/^[A-Za-z0-9_-]+$/).optional(),
			description: "Opaque next_cursor returned for this organization, view and repository filter.",
			invalid: {
				code: "bad_request",
				message: () => "Invalid review inbox cursor."
			}
		},
		limit: lenientInteger("Pull requests per page, 1 to 50 (default 20).", (n) => n >= 1 && n <= 50)
	},
	response: OrganizationInboxSchema,
	status: [200],
	errors: [
		"bad_request",
		"organization_not_found",
		"wrong_object"
	]
};
/** The same endpoint under `/v1/repos/{org}/{repo}`, which a person's session can call. */
function inRepository(endpoint, id) {
	return {
		...endpoint,
		id,
		path: `/v1/repos/{org}/{repo}${endpoint.path.slice(3)}`,
		params: {
			...repositoryParams,
			...endpoint.params
		}
	};
}
/** Browser sessions use named repository routes with the same projections as automation. */
function inBrowserRepository(endpoint, id, path) {
	return {
		...inRepository(endpoint, id),
		access: "session",
		path: `/ui-api/repos/{org}/{repo}${path ?? endpoint.path.slice(3)}`
	};
}
const boundedText = (description) => ({
	schema: z.string().max(256).optional(),
	description,
	invalid: {
		code: "bad_request",
		message: () => "filter is longer than 256 characters"
	}
});
const pageQuery = (max) => ({
	cursor: {
		schema: z.string().max(LIMITS.maxPageCursorLength).optional(),
		description: "Opaque next_cursor from this list with the same filters.",
		invalid: {
			code: "bad_request",
			message: () => "invalid cursor"
		}
	},
	limit: {
		schema: z.string().regex(/^[1-9][0-9]{0,2}$/).transform(Number).pipe(z.number().max(max)).optional(),
		description: `Maximum page size (1 to ${max}).`,
		invalid: {
			code: "bad_limit",
			message: () => `limit must be 1 to ${max}`
		}
	}
});
const buildCollection = {
	...buildsList,
	query: {
		...pageQuery(100),
		suite: boundedText("Only this suite."),
		branch: boundedText("Only this branch."),
		status: {
			schema: BuildSchema.shape.status.optional(),
			description: "Only this build status.",
			invalid: {
				code: "bad_request",
				message: () => "invalid build status"
			}
		}
	},
	response: z.object({
		items: BuildListSchema,
		next_cursor: z.string().nullable()
	}),
	errors: ["bad_request", "bad_limit"]
};
const pullCollection = {
	...pullsList,
	path: "/v1/pull-requests",
	summary: "Pull requests with builds in newest-build order. Search by public PR number and branch.",
	query: {
		...pageQuery(50),
		q: boundedText("Search public PR number or branch.")
	},
	response: z.object({
		items: z.array(PullViewSchema),
		next_cursor: z.string().nullable()
	}),
	errors: ["bad_request", "bad_limit"]
};
const screenshotQuery = buildsScreenshots.query;
const screenshotCollection = {
	...buildsScreenshots,
	summary: "A bounded page of screenshots with decisions and authenticated image references.",
	query: screenshotQuery,
	response: RepositoryScreenshotPageSchema,
	errors: ["stale_review", "bad_request"]
};
const reviewApply = {
	...buildsReview,
	path: "/v1/builds/{id}/review-decisions/apply",
	summary: "Apply a review batch using the original screenshot renders, revision, decision snapshot and operation ID.",
	body: ApplyReviewRequestSchema,
	response: ApplyReviewResultSchema
};
const annotations = {
	path: "/v1/repos/{org}/{repo}/builds/{id}/annotations",
	access: "session",
	params: {
		...repositoryParams,
		id: buildId
	},
	query: { name: {
		schema: ScreenshotNameSchema,
		description: "The screenshot in this build.",
		invalid: {
			code: "bad_request",
			message: () => "A valid screenshot name is required."
		}
	} },
	response: AnnotationsSchema,
	status: [200],
	errors: [
		"repository_disabled",
		"wrong_object",
		"forbidden"
	]
};
const discussionThread = {
	schema: z.uuid(),
	description: "The discussion thread ID.",
	invalid: {
		code: "not_found",
		message: () => "No such discussion thread."
	}
};
const annotationUpdate = {
	...annotations,
	permission: {
		name: "comments:write",
		browserOnly: true,
		message: "Sign in as a reviewer to comment."
	},
	method: "POST",
	errors: [
		...annotations.errors,
		"screenshot_not_found",
		"not_found",
		"annotation_conflict"
	]
};
const signInOrganizations = {
	id: "auth.signInOrganizations",
	method: "GET",
	path: "/ui-api/sign-in/organization-choices",
	summary: "List organizations offered for the current sign-in attempt.",
	access: "public",
	query: { attempt: queryString("The attempt named in the browser's organization picker URL.") },
	response: SignInOrganizationsSchema,
	status: [200],
	errors: [
		"login_expired",
		"sign_in_unavailable",
		"cross_origin"
	]
};
const currentEndpoints = {
	"repos.builds.page": inRepository(buildCollection, "repos.builds.page"),
	"ui.builds.page": inBrowserRepository(buildCollection, "ui.builds.page"),
	"repos.pulls.page": inRepository(pullCollection, "repos.pulls.page"),
	"ui.pulls.page": {
		...inBrowserRepository(pullCollection, "ui.pulls.page"),
		summary: "Search pull requests by number, title, branch or state in the signed-in repository.",
		query: {
			...pullCollection.query,
			state: pullsSearch.query.state
		}
	},
	"repos.pulls.detail": inRepository({
		...pullsGet,
		path: "/v1/pull-requests/{pr}"
	}, "repos.pulls.detail"),
	"ui.pulls.detail": inBrowserRepository(pullsGet, "ui.pulls.detail", "/pull-requests/{pr}"),
	"ui.builds.get": inBrowserRepository({
		...buildsGet,
		oidc: void 0
	}, "ui.builds.get"),
	"ui.baselines.list": inBrowserRepository(baselinesList, "ui.baselines.list"),
	"ui.suites.list": inBrowserRepository(suiteCollection, "ui.suites.list"),
	"ui.builds.test-history": {
		...inBrowserRepository(buildsTests, "ui.builds.test-history", "/builds/{id}/test-history"),
		query: pageQuery(200),
		response: z.object({
			items: TestListSchema,
			next_cursor: z.string().nullable()
		}),
		errors: [
			"results_not_ready",
			"bad_request",
			"bad_limit"
		]
	},
	"repos.builds.screenshot-page": inRepository(screenshotCollection, "repos.builds.screenshot-page"),
	"ui.builds.screenshot-page": inBrowserRepository(screenshotCollection, "ui.builds.screenshot-page"),
	"ui.builds.image": inBrowserRepository(buildsImage, "ui.builds.image"),
	"ui.builds.preloaded-image": inBrowserRepository(buildsImage, "ui.builds.preloaded-image", "/builds/{id}/preloaded-images/{sha256}"),
	"ui.builds.review-catalog": {
		...inBrowserRepository(screenshotCollection, "ui.builds.review-catalog", "/builds/{id}/review-catalog"),
		response: ReviewCatalogPageSchema,
		errors: [
			"results_not_ready",
			"bad_request",
			"stale_review"
		]
	},
	"ui.builds.review-decisions": {
		...inBrowserRepository(screenshotCollection, "ui.builds.review-decisions", "/builds/{id}/review-decisions"),
		response: ReviewDecisionPageSchema,
		errors: [
			"results_not_ready",
			"bad_request",
			"stale_review"
		]
	},
	"ui.builds.image-references": {
		...inBrowserRepository(screenshotCollection, "ui.builds.image-references", "/builds/{id}/image-references/resolve"),
		method: "POST",
		summary: "Resolve authenticated images and geometry for visible screenshots.",
		body: ImageLinksRequestSchema,
		response: ImageLinksSchema,
		errors: ["results_not_ready", "screenshot_not_found"]
	},
	"repos.review.apply": inRepository(reviewApply, "repos.review.apply"),
	"ui.review.apply": {
		...inBrowserRepository(reviewApply, "ui.review.apply"),
		permission: {
			name: "reviews:decide",
			browserOnly: true
		},
		body: BrowserApplyReviewRequestSchema,
		errors: [
			...reviewApply.errors,
			"session_changed",
			"repository_not_found",
			"repository_disabled",
			"auth_unavailable",
			"wrong_object"
		]
	},
	"ui.discussions.summary": {
		...annotations,
		id: "ui.discussions.summary",
		method: "GET",
		permission: readComments,
		path: "/ui-api/repos/{org}/{repo}/builds/{id}/discussion-summary",
		query: void 0,
		summary: "Screenshot discussion counts and first open thread.",
		response: AnnotationSummariesSchema,
		errors: [...annotations.errors, "build_not_found"]
	},
	"ui.discussions.list": {
		...annotations,
		id: "ui.discussions.list",
		method: "GET",
		permission: readComments,
		path: "/ui-api/repos/{org}/{repo}/builds/{id}/discussion-threads",
		summary: "List discussion threads on one screenshot."
	},
	"ui.discussions.start": {
		...annotationUpdate,
		id: "ui.discussions.start",
		path: "/ui-api/repos/{org}/{repo}/builds/{id}/discussion-threads",
		summary: "Start a whole-screenshot or region discussion, acting as the expected account.",
		body: StartDiscussionSchema,
		errors: [
			...annotationUpdate.errors,
			"session_changed",
			"annotation_unavailable"
		]
	},
	"ui.discussions.reply": {
		...annotationUpdate,
		id: "ui.discussions.reply",
		path: "/ui-api/repos/{org}/{repo}/builds/{id}/discussion-threads/{thread}/replies",
		params: {
			...annotationUpdate.params,
			thread: discussionThread
		},
		summary: "Reply once to a thread as the expected account.",
		body: ReplyDiscussionSchema,
		errors: [...annotationUpdate.errors, "session_changed"]
	},
	"ui.discussions.resolve": {
		...annotationUpdate,
		id: "ui.discussions.resolve",
		method: "PATCH",
		path: "/ui-api/repos/{org}/{repo}/builds/{id}/discussion-threads/{thread}",
		params: {
			...annotationUpdate.params,
			thread: discussionThread
		},
		summary: "Set a discussion's resolved state as the expected account.",
		body: ResolveDiscussionSchema,
		errors: [...annotationUpdate.errors, "session_changed"]
	},
	"ui.settings.ai.get": inBrowserRepository(repositoryAiSettingsGet, "ui.settings.ai.get"),
	"ui.settings.ai.put": inBrowserRepository(repositoryAiSettingsPut, "ui.settings.ai.put"),
	"ui.settings.checks.get": inBrowserRepository(repositoryCheckSettingsGet, "ui.settings.checks.get", "/settings/github-checks"),
	"ui.settings.checks.put": inBrowserRepository(repositoryCheckSettingsPut, "ui.settings.checks.put", "/settings/github-checks"),
	"ui.settings.fork-previews.get": inBrowserRepository(forkPreviewSettingsGet, "ui.settings.fork-previews.get"),
	"ui.settings.fork-previews.put": inBrowserRepository(forkPreviewSettingsPut, "ui.settings.fork-previews.put"),
	"ui.settings.agent-reviews.get": {
		...inBrowserRepository(suiteCollection, "ui.settings.agent-reviews.get", "/settings/agent-reviews"),
		response: RepositoryAgentReviewsSchema,
		summary: "The repository-wide agent review policy."
	},
	"ui.settings.agent-reviews.put": inBrowserRepository(repositoryAgentReviewsPut, "ui.settings.agent-reviews.put", "/settings/agent-reviews"),
	"ui.suites.settings.get": inBrowserRepository({
		...suitesSettingsGet,
		response: SuiteSettingsSchema
	}, "ui.suites.settings.get"),
	"ui.suites.settings.patch": inBrowserRepository({
		...suitesSettingsPut,
		method: "PATCH"
	}, "ui.suites.settings.patch"),
	"repos.builds.screenshot-render": inRepository({
		...buildsRender,
		path: "/v1/builds/{id}/screenshot-render"
	}, "repos.builds.screenshot-render"),
	"repos.mcp.build-summary": {
		id: "repos.mcp.build-summary",
		internal: true,
		method: "GET",
		path: "/v1/repos/{org}/{repo}/builds/{id}/mcp/summary",
		access: "credential",
		permission: readBuilds,
		params: {
			...repositoryParams,
			id: buildId
		},
		summary: "Unsigned screenshot summaries in name order. Review includes changes, decisions, and region counts when available. Comparison includes unchanged rows and omits review details.",
		query: { view: {
			schema: z.enum(["review", "comparison"]).default("review"),
			description: "review (default) or comparison. Decision is always null for comparison.",
			invalid: {
				code: "bad_request",
				message: () => "view must be review or comparison"
			}
		} },
		response: BuildSummarySchema,
		status: [200],
		errors: ["results_not_ready", "build_not_found"]
	},
	"health.get": {
		id: "health.get",
		method: "GET",
		path: "/v1/health",
		summary: "Liveness check.",
		access: "public",
		response: HealthSchema,
		status: [200],
		errors: []
	},
	"builds.create": {
		id: "builds.create",
		method: "POST",
		path: "/v1/ingest/builds",
		summary: "Create a build, or join the build its nonce already names.",
		access: "upload",
		body: CreateBuildSchema,
		response: BuildSchema,
		status: [201],
		errors: [
			"fork_preview_no_baseline",
			"nonce_conflict",
			"pr_mismatch",
			"ref_mismatch",
			"credits_exhausted",
			"organization_suspended",
			"intake_paused",
			"too_many_pending_builds",
			"registration_unavailable",
			"invalid"
		]
	},
	"builds.forkPreview.authorize": {
		id: "builds.forkPreview.authorize",
		method: "POST",
		path: "/v1/ingest/fork-preview-grants",
		summary: "Request a short-lived credential for a fork PR preview in an active GitHub Actions run.",
		access: "public",
		body: ForkPreviewRequestSchema,
		jsonBodyLimit: 2048,
		response: ForkPreviewReceiptSchema,
		status: [200],
		errors: [
			"fork_previews_off",
			"fork_proof_pending",
			"forbidden",
			"github_unavailable",
			"request_rate_limited"
		]
	},
	"ingest.builds.status": {
		id: "ingest.builds.status",
		method: "GET",
		path: "/v1/ingest/builds/{id}/status",
		summary: "Upload status for one authorized build, with optional bounded change evidence and no image access.",
		access: "upload",
		params: { id: buildId },
		query: { evidence: {
			schema: IngestEvidenceKindSchema.optional(),
			description: "First changed or removed names in the published comparison for CI reporting.",
			invalid: {
				code: "bad_request",
				message: () => "evidence must be changed or removed"
			}
		} },
		response: IngestStatusSchema,
		status: [200],
		errors: [
			"pr_mismatch",
			"ref_mismatch",
			"build_not_found"
		]
	},
	"builds.get": {
		...buildsGet,
		internal: true,
		summary: "One build for older upload clients. GitHub Actions OIDC can poll its own pull request or ref.",
		oidc: true
	},
	"legacy.ingest.results": {
		...buildsResults,
		id: "legacy.ingest.results",
		internal: true
	},
	"legacy.ingest.screenshots": {
		...buildsScreenshots,
		id: "legacy.ingest.screenshots",
		summary: "Screenshot page for installed upload clients, with authenticated image references.",
		internal: true,
		errors: [
			"bad_request",
			"stale_review",
			"repository_not_found"
		]
	},
	"session.get": sessionGet,
	"repos.builds.get": inRepository(buildsGet, "repos.builds.get"),
	"repos.builds.image": inRepository(buildsImage, "repos.builds.image"),
	"ui.builds.github.replay": {
		id: "ui.builds.github.replay",
		method: "POST",
		path: "/ui-api/repos/{org}/{repo}/builds/{id}/github-publication/replay",
		summary: "Queue parked GitHub updates for a build as an owner or admin signed in from the browser.",
		access: "session",
		permission: {
			name: "github:replay",
			browserOnly: true
		},
		params: {
			...repositoryParams,
			id: buildId
		},
		response: z.object({ queued: z.boolean() }),
		status: [200],
		errors: [
			"build_not_found",
			"wrong_object",
			"repository_disabled",
			"auth_unavailable",
			"github_unavailable"
		]
	},
	"repos.mcp.render-comparison": {
		id: "repos.mcp.render-comparison",
		internal: true,
		method: "GET",
		path: "/v1/repos/{org}/{repo}/builds/{id}/mcp/render-comparison",
		summary: "Render the available before, after and mask images of one screenshot. Missing layers are reported separately.",
		access: "credential",
		permission: readBuilds,
		params: {
			...repositoryParams,
			id: buildId
		},
		query: {
			name: buildsRender.query.name,
			originals: {
				schema: z.string().optional().transform((raw) => raw === "true"),
				description: "Prefer originals when the PNGs fit the comparison response budget.",
				invalid: NEVER_INVALID
			}
		},
		response: RenderComparisonSchema,
		status: [200],
		errors: [
			"results_not_ready",
			"screenshot_not_found",
			"image_not_found",
			"render_failed"
		]
	},
	"ui.repos.get": {
		...sessionGet,
		id: "ui.repos.get",
		path: "/ui-api/repos/{org}/{repo}",
		summary: "The signed-in person's access to the named repository.",
		params: repositoryParams
	},
	"repos.baselines.list": inRepository(baselinesList, "repos.baselines.list"),
	"shards.register": {
		id: "shards.register",
		method: "PUT",
		path: "/v1/ingest/builds/{id}/shards/{shard}/manifest",
		summary: "Register a shard's screenshots; the response lists the images still to upload.",
		access: "upload",
		params: {
			id: buildId,
			shard
		},
		body: RegisterShardSchema,
		jsonBodyLimit: LIMITS.maxRegistrationBytes,
		response: RegisterResultSchema,
		status: [200],
		errors: [
			"build_not_found",
			"build_closed",
			"shard_finalized",
			"shard_inherited",
			"too_many_screenshots",
			"nonce_conflict",
			"manifest_budget_exceeded",
			"credits_exhausted",
			"registration_unavailable",
			"pr_mismatch",
			"ref_mismatch"
		]
	},
	"packs.upload": {
		id: "packs.upload",
		method: "POST",
		path: "/v1/ingest/builds/{id}/packs",
		summary: "Upload a length-prefixed JSON manifest and its PNGs. Each PNG is verified by SHA-256 and stored separately.",
		access: "upload",
		params: { id: buildId },
		upload: {
			contentType: "application/octet-stream",
			headers: { "x-pack-length": {
				schema: z.string(),
				description: "Exact pack size in bytes.",
				invalid: {
					code: "length_required",
					message: () => "send the exact X-Pack-Length"
				}
			} }
		},
		response: UploadPackResultSchema,
		status: [201, 200],
		errors: [
			"length_required",
			"build_closed",
			"bad_pack",
			"build_upload_budget_exceeded",
			"registration_required",
			"pr_mismatch",
			"ref_mismatch"
		]
	},
	"shards.finalize": {
		id: "shards.finalize",
		method: "POST",
		path: "/v1/ingest/builds/{id}/shards/{shard}/finalize",
		summary: "Close a shard; when the last one closes, the build completes.",
		access: "upload",
		params: {
			id: buildId,
			shard
		},
		response: FinalizeResultSchema,
		status: [200],
		errors: [
			"build_closed",
			"shard_finalized",
			"shard_not_registered",
			"images_missing",
			"nonce_conflict",
			"pr_mismatch",
			"ref_mismatch"
		]
	},
	"auth.signInOptions": {
		id: "auth.signInOptions",
		method: "GET",
		path: "/ui-api/sign-in/options",
		access: "public",
		summary: "Check whether native GitHub sign-in is offered alongside the default sign-in methods.",
		response: SignInOptionsSchema,
		status: [200],
		errors: []
	},
	"auth.signInOrganizations": signInOrganizations,
	"auth.logout": {
		id: "auth.logout",
		method: "POST",
		path: "/ui-api/sign-out",
		summary: "Sign out: end the session at WorkOS and clear the session cookie.",
		access: "public",
		response: LogoutResultSchema,
		status: [200],
		errors: ["cross_origin", "session_changed"]
	},
	"me.leave": {
		id: "me.leave",
		method: "POST",
		path: "/ui-api/me/leave",
		summary: "Remove the signed-in person's reviewed workspace grant.",
		access: "session",
		body: z.strictObject({
			organization_id: z.string().min(1).max(256),
			confirmation: z.string().min(1).max(4096)
		}),
		response: ManagementResultSchema,
		status: [200],
		errors: [
			"cross_origin",
			"session_changed",
			"membership_conflict",
			"management_unavailable"
		]
	},
	"me.close-organization": {
		id: "me.close-organization",
		method: "POST",
		path: "/ui-api/me/close-organization",
		summary: "Permanently close access to the confirmed personal workspace. Records are retained.",
		access: "session",
		permission: null,
		body: z.strictObject({
			organization_id: z.string().min(1).max(256),
			slug: z.string().min(1).max(100),
			confirmation: z.string().min(1).max(4096)
		}),
		response: ManagementResultSchema,
		status: [200],
		errors: [
			"cross_origin",
			"session_changed",
			"forbidden",
			"membership_conflict",
			"management_unavailable"
		]
	},
	"me.get": {
		id: "me.get",
		method: "GET",
		path: "/ui-api/me",
		summary: "The signed-in person, their organizations, roles and permissions, and each one's repositories.",
		access: "session",
		response: MeSchema,
		status: [200],
		errors: ["sign_in_unavailable"]
	},
	"stripe.webhook": {
		id: "stripe.webhook",
		internal: true,
		method: "POST",
		path: "/v1/stripe/webhook",
		summary: "Stripe's webhook events. Signed with Stripe-Signature (HMAC-SHA256 of the timestamp and the raw body); applied once per event id.",
		access: "public",
		body: StripeEventSchema,
		jsonBodyLimit: LIMITS.maxStripeWebhookBytes,
		response: StripeReceiptSchema,
		status: [200],
		errors: [
			"bad_stripe_signature",
			"webhook_too_large",
			"billing_unavailable",
			"payment_not_recorded"
		]
	},
	"github.webhooks": {
		id: "github.webhooks",
		internal: true,
		method: "POST",
		path: "/v1/github/webhooks",
		summary: "GitHub's webhook deliveries. Signed with X-Hub-Signature-256 (HMAC-SHA256 of the raw body); queued under X-GitHub-Delivery and acknowledged at once.",
		access: "public",
		body: WebhookPayloadSchema,
		jsonBodyLimit: LIMITS.maxGithubWebhookBytes,
		response: WebhookReceiptSchema,
		status: [202],
		errors: [
			"bad_webhook_signature",
			"webhook_too_large",
			"github_unavailable"
		]
	},
	"github.installations.get": {
		id: "github.installations.get",
		method: "GET",
		path: "/ui-api/github/installations/{installation}",
		summary: "A GitHub App installation the signed-in person installed or owns: its account, repositories, and the organizations it can be linked to.",
		access: "session",
		params: { installation },
		response: InstallationViewSchema,
		status: [200],
		errors: [
			"github_identity_required",
			"installation_not_found",
			"installation_not_yours",
			"github_unavailable",
			"session_changed"
		]
	},
	"github.installations.link": {
		id: "github.installations.link",
		method: "POST",
		path: "/ui-api/github/installations/{installation}/link",
		summary: "Link an installation to one of the person's organizations (or a new one), enrol its repositories, and claim the free allowance if this account, installation and organization never have.",
		access: "session",
		params: { installation },
		body: LinkInstallationSchema,
		response: LinkResultSchema,
		status: [200],
		errors: [
			"github_identity_required",
			"installation_not_found",
			"installation_not_yours",
			"installation_inactive",
			"installation_linked",
			"workos_signup_pending",
			"github_unavailable",
			"auth_unavailable",
			"intake_paused",
			"forbidden",
			"organization_not_found",
			"org_slug_taken"
		]
	},
	"orgs.usage": orgsUsage,
	"orgs.activity": orgsActivity,
	"orgs.setup": {
		id: "orgs.setup",
		method: "GET",
		path: "/ui-api/orgs/{org}/setup",
		summary: "Enabled repositories visible to this person and when they last sent a build.",
		access: "session",
		permission: readBuilds,
		params: organizationParams,
		response: RepositorySetupSchema,
		status: [200],
		errors: ["organization_not_found"]
	},
	"orgs.pulls": orgsPulls,
	"orgs.billing": orgsBilling,
	"orgs.billing.checkoutAttempt": orgsBillingCheckoutAttempt,
	"orgs.billing.portal": orgsBillingPortal,
	"orgs.reviewers": orgsReviewers,
	"orgs.reviewers.resolve": orgsReviewersResolve,
	"repos.reviewers.invite": repoInviteReviewer,
	"orgs.reviewers.revoke": orgsRevokeReviewer,
	"orgs.departure-preview": {
		id: "orgs.departure-preview",
		method: "GET",
		path: "/ui-api/orgs/{org}/departure-preview",
		summary: "Review whether the signed-in person can leave this workspace.",
		access: "session",
		permission: null,
		params: organizationParams,
		response: OrganizationDeparturePreviewSchema,
		status: [200],
		errors: [
			"organization_not_found",
			"cross_origin",
			"session_changed",
			"forbidden",
			"management_unavailable"
		]
	},
	"orgs.closure-preview": {
		id: "orgs.closure-preview",
		method: "GET",
		path: "/ui-api/orgs/{org}/closure-preview",
		summary: "Review an eligible personal workspace before closing access.",
		access: "session",
		permission: null,
		params: organizationParams,
		response: OrganizationClosurePreviewSchema,
		status: [200],
		errors: [
			"organization_not_found",
			"cross_origin",
			"session_changed",
			"forbidden",
			"management_unavailable"
		]
	},
	"orgs.members": orgsMembers,
	"orgs.invitations": orgsInvitations,
	"orgs.invitations.create": orgsInvite,
	"orgs.invitations.cancel": orgsCancelInvitation,
	"orgs.invitations.resend": orgsResendInvitation,
	"orgs.members.role": orgsChangeRole,
	"orgs.members.remove": orgsRemoveMember,
	"orgs.api-keys": orgsApiKeys,
	"repos.api-keys.create": orgsApiKeysCreate,
	"orgs.api-keys.revoke": orgsApiKeysRevoke,
	"orgs.sso.portal": orgsSsoPortal,
	"orgs.billing.auto-top-up": orgsBillingAutoTopUp,
	"orgs.billing.payment-method-setup": orgsPaymentSetup,
	"repos.suites.list": inRepository(suiteCollection, "repos.suites.list"),
	"dev.repositories.create": {
		id: "dev.repositories.create",
		method: "POST",
		path: "/v1/dev/repositories",
		summary: "Create (or reuse) an organization and repository, and issue a new API token for it.",
		access: "public",
		body: DevRepositorySchema,
		response: DevRepositoryCreatedSchema,
		status: [201],
		errors: [],
		dev: true
	},
	"dev.repository.agentReviews.put": {
		id: "dev.repository.agentReviews.put",
		method: "PUT",
		path: "/v1/dev/settings/agent-reviews",
		summary: "Change the repository agent review policy in local development with an API token.",
		access: "review",
		body: RepositoryAgentReviewsUpdateSchema,
		response: RepositoryAgentReviewsSchema,
		status: [200],
		errors: ["all_suites_confirmation_required"],
		dev: true
	},
	"dev.suites.settings.put": {
		id: "dev.suites.settings.put",
		method: "PUT",
		path: "/v1/dev/suites/{suite}/settings",
		summary: "Change a suite's comparison settings for a local repository with an API token.",
		access: "review",
		params: { suite },
		body: SuiteSettingsPatchSchema,
		response: SuiteSettingsSchema,
		status: [200],
		errors: [],
		dev: true
	},
	"dev.builds.expire": {
		id: "dev.builds.expire",
		method: "POST",
		path: "/v1/dev/builds/{id}/expire",
		summary: "Expire a pending build now, as the finalize deadline would.",
		access: "upload",
		params: { id: buildId },
		response: BuildSchema,
		status: [200],
		errors: ["build_closed"],
		dev: true
	},
	"dev.usage.put": {
		id: "dev.usage.put",
		method: "PUT",
		path: "/v1/dev/usage",
		summary: "Record days of usage for the token's repository before today, as if it had built on them, so the overview has a history.",
		access: "upload",
		body: DevUsageSchema,
		response: z.object({ days: z.number().int().nonnegative() }),
		status: [200],
		errors: [],
		dev: true
	},
	"dev.github.log": {
		id: "dev.github.log",
		method: "GET",
		path: "/v1/dev/github/log",
		summary: "Every call the recording fake GitHub received, per repository (GITHUB_MODE=fake).",
		access: "public",
		response: GitHubLogSchema,
		status: [200],
		errors: [],
		dev: true
	},
	"dev.reset": {
		id: "dev.reset",
		method: "POST",
		path: "/v1/dev/reset",
		summary: "Delete every organization, repository, build and stored object.",
		access: "public",
		response: DevResetResultSchema,
		status: [200],
		errors: [
			"intake_paused",
			"management_unavailable",
			"wrong_object"
		],
		dev: true
	}
};
/** Previous upload wire URLs for already-installed clients. New clients use /v1/ingest. */
function previousUpload(endpoint, id, method, path) {
	const { id: _id, method: _method, path: _path, internal: _internal, ...contract } = endpoint;
	return {
		...contract,
		id,
		path,
		method,
		internal: true
	};
}
({ ...currentEndpoints }), previousUpload(currentEndpoints["builds.create"], "legacy.ingest.create", "POST", "/v1/builds"), previousUpload(currentEndpoints["builds.forkPreview.authorize"], "legacy.ingest.fork-preview", "POST", "/v1/builds/fork-previews"), previousUpload(currentEndpoints["shards.register"], "legacy.ingest.register", "POST", "/v1/builds/{id}/shards/{shard}"), previousUpload(currentEndpoints["packs.upload"], "legacy.ingest.pack", "PUT", "/v1/builds/{id}/packs"), previousUpload(currentEndpoints["shards.finalize"], "legacy.ingest.finalize", "POST", "/v1/builds/{id}/shards/{shard}/finalize");
forkPreviewSettingsPut.body, repositoryAgentReviewsPut.body, repositoryCheckSettingsPut.body, suitesSettingsPut.body;
Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ c >>> 1 : c >>> 1;
	return c >>> 0;
});
// ../shared/src/sidecar.ts
/** What a capture records about one screenshot besides its pixels. */
const SidecarEntrySchema = z.object({
	/** Rectangles the comparison ignores, in image pixels. */
	ignore: z.array(RectSchema).max(LIMITS.ignoreRectsPerScreenshot).default([]),
	/** Capture metadata: browser and version, viewport, device scale factor, OS. */
	meta: ScreenshotEntrySchema.shape.meta,
	/** Two captures of the same page differed. */
	unstable: z.boolean().optional()
});
/**
* The file beside each screenshot: `<file>.png` is described by `<file>.png.visualtests.json` in
* the same directory. `visualtests upload` pairs the two and never uploads the JSON; when a
* directory has any, it uploads only the PNGs that have one, under the name the sidecar gives.
*/
const SIDECAR_SUFFIX = ".visualtests.json";
/** A directory with this marker contains an unpublished Cypress capture set. */
const CYPRESS_CAPTURE_MARKER = ".visualtests-cypress-in-progress";
/** The Playwright test that wrote a screenshot. Kept out of what is uploaded. */
const SidecarTestSchema = z.object({
	/** Playwright's `testId`; it differs between `--repeat-each` repeats. */
	id: z.string(),
	/**
	* The project and title path: one test across its retries and repeats, and unique in a run
	* (Playwright refuses two tests with the same title in one file). Upload compares this.
	*/
	title: z.string(),
	retry: z.number().int().nonnegative(),
	repeat: z.number().int().nonnegative()
});
SidecarEntrySchema.extend({
	version: z.literal(2),
	/**
	* The screenshot's name. The Playwright fixture writes into Playwright's per-test output
	* folder, whose path isn't the name; without one, the name is the PNG's path.
	*/
	name: ScreenshotNameSchema.optional(),
	/** The PNG this describes; upload refuses a pair that doesn't match (an interrupted capture). */
	sha256: Sha256Schema.optional(),
	test: SidecarTestSchema.optional(),
	capture_evidence: CaptureEvidenceSchema.optional(),
	rerun: CaptureRerunSchema.optional(),
	/** Local Ladle story identity and capture settings. Never uploaded. */
	ladle: LadleCaptureSchema.optional().catch(void 0),
	/** Local Storybook story identity and capture settings. Never uploaded. */
	storybook: StorybookCaptureSchema.optional().catch(void 0)
});
// src/selection.ts
/** Match captures to Cypress tests and keep only the final passing attempt for each. */
function selectCaptures(recorded, runs) {
	if (!recorded.length) return [];
	const tests = /* @__PURE__ */ new Map();
	for (const { spec, tests: specTests } of runs) for (const test of specTests) {
		const key = testKey(spec.relative, test.title);
		const matches = tests.get(key) ?? [];
		matches.push(test);
		tests.set(key, matches);
	}
	const named = /* @__PURE__ */ new Map();
	for (const capture of recorded) {
		const { spec, titlePath, retry } = capture;
		const [test, duplicate] = tests.get(testKey(spec, titlePath)) ?? [];
		if (!test || duplicate) throw new Error(`Could not match the capture to one Cypress test. Give "${titlePath.join(" > ")}" in ${spec} a unique title path`);
		if (test.state !== "passed" || retry !== test.attempts.findLastIndex((attempt) => attempt.state === "passed")) continue;
		const key = capture.name.toLowerCase();
		const previous = named.get(key);
		if (previous) throw new Error(`Cypress screenshots "${previous.name}" (${captureLocation(previous)}) and "${capture.name}" (${captureLocation(capture)}) have conflicting names. Give each cy.visualScreenshot() a unique name. Names are compared case-insensitively.`);
		named.set(key, capture);
	}
	return [...named.values()];
}
function captureLocation({ spec, titlePath }) {
	return `${spec}: ${titlePath.join(" > ")}`;
}
function testKey(spec, titlePath) {
	return JSON.stringify([spec, titlePath]);
}
// src/index.ts
/** Register the recording task and return the callback for Cypress's after:run. */
function registerVisualtests(on, { projectRoot }) {
	const captures = [];
	on("task", { [RECORD_SCREENSHOT](capture) {
		ScreenshotNameSchema.parse(capture.name);
		captures.push(capture);
		return null;
	} });
	return async function markCaptures(results) {
		const recorded = captures.splice(0);
		if (!results || !("totalFailed" in results) || results.totalFailed !== 0) return;
		const { screenshotsFolder, trashAssetsBeforeRuns } = results.config;
		if (!trashAssetsBeforeRuns) throw new Error("Visualtests requires trashAssetsBeforeRuns: true so old Cypress captures cannot be uploaded");
		if (screenshotsFolder === false) throw new Error("Visualtests requires Cypress's screenshotsFolder to be enabled");
		await publishCaptures(resolve(projectRoot, screenshotsFolder), selectCaptures(recorded, results.runs));
	};
}
/** Stage beside the published directory, then make the complete set visible in one rename. */
async function publishCaptures(folder, captures) {
	await mkdir(folder, { recursive: true });
	const workspace = await mkdtemp(join(folder, ".visualtests-cypress-"));
	const staging = join(workspace, "captures");
	try {
		await writeFile(join(workspace, CYPRESS_CAPTURE_MARKER), "");
		await mkdir(staging);
		for (const [index, { name, path }] of captures.entries()) {
			const png = join(staging, `${index}.png`);
			await copyFile(path, png, constants.COPYFILE_FICLONE);
			const sidecar = {
				version: 2,
				name,
				sha256: await sha256Hex(await readFile(png))
			};
			await writeFile(`${png}${SIDECAR_SUFFIX}`, `${JSON.stringify(sidecar)}\n`);
		}
		const published = join(folder, "visualtests-captures");
		await rename(staging, published);
	} finally {
		await rm(staging, {
			force: true,
			recursive: true
		});
		await rm(workspace, {
			force: true,
			recursive: true
		});
	}
}
export { registerVisualtests };
