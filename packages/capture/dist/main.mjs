import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, extname, join, normalize, relative, resolve, sep } from "node:path";
import { parseArgs, toUSVString } from "node:util";
import { z } from "zod";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { caseFold } from "unicode-case-folding";
import { arch, platform, release } from "node:os";
import { decode } from "@jimp/pngjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { createServer } from "node:http";
import { lstatSync } from "node:fs";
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
const viewportSpec$1 = z.string().regex(/^[\w.-]+=\d+x\d+(?:@\d+(?:\.\d+)?)?$/);
const storyId = relativeFile.regex(/^[^*:?"<>|]+$/).refine((id) => !resourceReference.test(id));
const LadleLocationSchema = z.object({
	file: localPath,
	line: z.number().int().positive()
});
const LadleReplaySchema = z.object({
	/** A checkout-relative build directory or a local development server origin. */
	source: z.union([localPath, z.string().regex(/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/)]),
	viewports: z.array(viewportSpec$1).max(128).optional(),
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
const StorybookModesSchema = z.record(storybookModeName, storybookGlobals);
const StorybookReplaySchema = z.object({
	source: localPath,
	viewport: viewportSpec$1,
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
/** Keep each metadata-derived label or diagnostic on one terminal line. JSON keeps the raw value. */
function displayLine(value) {
	return value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
const MOTION_NOTE = {
	unchecked: "The capture sampled one frame. Motion was not checked.",
	none: "The sampled frames match: no pixel differs by more than the default comparison threshold.",
	ignored_only: "Only pixels within the recorded ignore regions changed visibly.",
	outside_ignore: "Pixels changed visibly outside the recorded ignore regions.",
	geometry_changed: "The capture dimensions or ignore boundaries changed during sampling.",
	unavailable: "The two frames could not be compared. The capture is marked unstable."
};
function describeCaptureEvidence(evidence) {
	if (!evidence) return "Readiness checks and sampled motion are unavailable for this capture.";
	const { checked, timed_out, unmet, unfrozen_images, unstabilized_frames } = evidence.readiness;
	const lines = [];
	if (checked.length) {
		lines.push(`Checked ${checked.join(", ")}.`);
		if (timed_out.length) lines.push(`Waits that timed out: ${timed_out.join(", ")}.`);
		if (unmet?.length) lines.push(`Readiness conditions left unmet: ${unmet.join(", ")}.`);
		if (!timed_out.length && !unmet?.length) lines.push("All recorded waits completed.");
	} else lines.push("No readiness checks were recorded.");
	if (unstabilized_frames) lines.push(`Child frames left unstabilized: ${unstabilized_frames}.`);
	if (unfrozen_images) lines.push(`Animated images left unfrozen: ${unfrozen_images}.`);
	return [
		...lines,
		"Application readiness is unknown.",
		MOTION_NOTE[evidence.motion]
	].join(" ");
}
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
/** The design's defaults (issue #1, the `settings` table). */
const DEFAULT_SUITE_SETTINGS = {
	threshold: .1,
	include_antialiasing: false,
	min_cluster_pixels: 0,
	max_changed_ratio: 0,
	base_branch: "main",
	max_removed_ratio: .1,
	auto_accept_base_branch: true
};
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
// ../shared/src/capture-report.ts
/** The same observations and replay identity in the local report and the repository's MCP response. */
function captureDiagnostics(evidence, rerun) {
	return {
		capture_evidence: evidence ?? null,
		explanation: describeCaptureEvidence(evidence),
		rerun: ReportableCaptureRerunSchema.safeParse(rerun).data ?? null,
		rerun_argv: null
	};
}
/** The local CLI and Playwright attachment use the same view. User metadata may contain URLs or secrets. */
function captureReport(sidecar, fallbackName) {
	return {
		version: 2,
		name: sidecar.name ?? fallbackName,
		sha256: sidecar.sha256 ?? null,
		ignore: sidecar.ignore,
		...captureDiagnostics(sidecar.capture_evidence, sidecar.rerun)
	};
}
const SIGNATURE = [
	137,
	80,
	78,
	71,
	13,
	10,
	26,
	10
];
/**
* Read and check a PNG's IHDR header from its first 33 bytes.
*
* This is the only parsing the upload path does: enough to reject anything that is not a PNG
* the diff engine will accept, before any of it is stored.
*/
function readPngHeader(bytes) {
	if (bytes.length < 33) return {
		ok: false,
		error: "too short to be a PNG"
	};
	for (const [i, byte] of SIGNATURE.entries()) if (bytes[i] !== byte) return {
		ok: false,
		error: "not a PNG"
	};
	const view = new DataView(bytes.buffer, bytes.byteOffset, 33);
	const chunkType = new TextDecoder("latin1").decode(bytes.subarray(12, 16));
	if (view.getUint32(8) !== 13 || chunkType !== "IHDR") return {
		ok: false,
		error: "missing IHDR"
	};
	const header = {
		width: view.getUint32(16),
		height: view.getUint32(20),
		bitDepth: view.getUint8(24),
		colorType: view.getUint8(25),
		interlaced: view.getUint8(28) !== 0
	};
	const problem = headerProblem(header);
	return problem === null ? {
		ok: true,
		header
	} : {
		ok: false,
		error: problem
	};
}
function headerProblem({ width, height, interlaced }) {
	if (width === 0 || height === 0) return "empty image";
	if (width > LIMITS.maxWidth) return `${width} px wide, over the ${LIMITS.maxWidth} px limit`;
	if (height > LIMITS.maxHeight) return `${height} px tall, over the ${LIMITS.maxHeight} px limit`;
	if (width * height > LIMITS.maxPixels) return `${width}x${height} is over the ${LIMITS.maxPixels} pixel limit`;
	if (interlaced) return "interlaced PNGs are not supported";
	return null;
}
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
/** Presence in a capture workspace means its staged files are unsafe to upload. */
const LADLE_CAPTURE_MARKER = ".visualtests-ladle-in-progress";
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
// ../playwright/src/agent.ts
/** Bounded origins for media intersecting the captured surface. */
function externalMediaSource(crop, fullPage, limit) {
	return `(({ crop, fullPage, limit }) => {
	${WALK_ROOTS}
	const found = [];
	const seen = new Set();
	const scan = (doc, face) => {
		for (const element of walkRoots(doc).elements) {
			if (found.length >= limit) break;
			const tag = element.tagName;
			if (tag !== "IMG" && tag !== "VIDEO" && tag !== "IFRAME") continue;
			const box = element.getBoundingClientRect();
			if (box.width <= 0 || box.height <= 0 || doc.defaultView.getComputedStyle(element).visibility !== "visible") continue;
			const left = Math.max(box.left, face.left);
			const top = Math.max(box.top, face.top);
			const right = Math.min(box.right, face.right);
			const bottom = Math.min(box.bottom, face.bottom);
			if (left >= right || top >= bottom) continue;

			const frozen = doc.defaultView.__visualtestsCapture?.images.get(element);
			const source = tag === "IMG" ? (frozen && element.currentSrc === frozen.installed ? frozen.current : element.currentSrc)
				: tag === "VIDEO" ? ((element.readyState < 2 && element.getAttribute("poster")) || element.currentSrc)
				: element.getAttribute("src");
			const type = tag === "IMG" ? "image" : tag === "VIDEO" ? "video" : "iframe";
			if (source) {
				let url;
				try { url = new URL(source, doc.baseURI); } catch { continue; }
				if ((url.protocol === "https:" || url.protocol === "http:") &&
					url.origin !== location.origin && url.origin.length <= 255) {
					const key = type + ":" + url.origin;
					if (!seen.has(key)) {
						seen.add(key);
						found.push({ origin: url.origin, type });
					}
				}
			}
			if (tag === "IFRAME" && element.contentDocument) {
				// Child viewport coordinates exclude the frame's border.
				const displayWidth = Math.max(1, element.offsetWidth);
				const displayHeight = Math.max(1, element.offsetHeight);
				const sx = displayWidth / box.width;
				const sy = displayHeight / box.height;
				scan(element.contentDocument, {
					left: Math.max(0, (left - box.left) * sx - element.clientLeft),
					top: Math.max(0, (top - box.top) * sy - element.clientTop),
					right: Math.min(element.clientWidth, (right - box.left) * sx - element.clientLeft),
					bottom: Math.min(element.clientHeight, (bottom - box.top) * sy - element.clientTop),
				});
			}
		}
	};
	scan(document, fullPage
		? { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity }
		: { left: crop?.x ?? 0, top: crop?.y ?? 0, right: crop ? crop.x + crop.width : innerWidth,
			bottom: crop ? crop.y + crop.height : innerHeight });
	return found;
	})(${JSON.stringify({
		crop,
		fullPage,
		limit
	})})`;
}
/** Changing animation durations or disabling transitions would fire application callbacks. */
const STABILIZE_CSS = `
*, *::before, *::after {
	caret-color: transparent !important;
	scroll-behavior: auto !important;
}
`;
const AFTER_RENDER = `new Promise(resolve => {
	const state = window.__visualtestsCapture;
	state.cancelRenderWait?.();
	const finish = (rendered) => {
		observer.disconnect();
		if (state.cancelRenderWait === cancel) state.cancelRenderWait = null;
		resolve(rendered);
	};
	const cancel = () => finish(false);
	const observer = new IntersectionObserver(() => finish(true));
	state.cancelRenderWait = cancel;
	observer.observe(document.documentElement);
})`;
/** Shared browser-side helper: walk a root and every nested open ShadowRoot. */
const WALK_ROOTS = `
const walkRoots = (root) => {
	const roots = [root];
	const elements = [];
	const visit = (node) => {
		const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
		let el = walker.nextNode();
		while (el) {
			elements.push(el);
			if (el.shadowRoot) {
				roots.push(el.shadowRoot);
				visit(el.shadowRoot);
			}
			el = walker.nextNode();
		}
	};
	if (root.shadowRoot) {
		roots.push(root.shadowRoot);
		visit(root.shadowRoot);
	}
	visit(root);
	return { roots, elements };
};
`;
/** Shared browser-side helper: initialize or fetch per-frame capture state. */
const CAPTURE_STATE = `
const getState = () => {
	if (!window.__visualtestsCapture) {
		window.__visualtestsCapture = {
			id: captureId,
			sheet: null,
			roots: [],
			webAnimations: new Map(),
			loading: new Map(),
			checkedImages: new WeakSet(),
			assets: new AbortController(),
			media: new AbortController(),
			svgs: new Map(),
			videos: new Map(),
			images: new Map(),
			bgs: new Map(),
			animated: new Map(),
		};
	}
	return window.__visualtestsCapture;
};
`;
/**
* Pure ES2020 helper: parse SMIL clock values and decide the target seek time for an `<svg>`
* given its SMIL element descriptors (`{ tag, begin, end, dur, repeatCount, repeatDur }`) and its
* current time. Returns `null` when nothing should be sought (e.g. only event-triggered items).
* Exported as source so unit tests exercise the exact code sent to the browser.
*/
const SMIL_TARGET_TIME = `(() => {
	const parseSmilClock = (raw) => {
		if (!raw) return null;
		const s = raw.trim();
		if (!s || s === "indefinite") return null;
		const colon = /^([+-]?)(?:(\\d+):)?(\\d+):(\\d+(?:\\.\\d+)?)$/.exec(s);
		if (colon) {
			const sign = colon[1] === "-" ? -1 : 1;
			const h = colon[2] ? Number(colon[2]) : 0;
			const m = Number(colon[3]);
			const sec = Number(colon[4]);
			return sign * (h * 3600 + m * 60 + sec);
		}
		const unit = /^([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+))(ms|s|min|h)?$/.exec(s);
		if (!unit) return null;
		const val = Number(unit[1]);
		const u = unit[2] || "s";
		if (u === "ms") return val / 1000;
		if (u === "min") return val * 60;
		if (u === "h") return val * 3600;
		return val;
	};
	return (anims, originalTime) => {
		let hasIndefinite = false;
		let hasFinite = false;
		let maxFiniteEnd = 0;
		for (const anim of anims) {
			const repeatCountAttr = (anim.repeatCount || "").trim();
			const repeatDurAttr = (anim.repeatDur || "").trim();
			const durAttr = (anim.dur || "").trim();
			let begin = 0;
			let hasNumericBegin = !anim.begin;
			if (anim.begin) {
				let found = null;
				for (const part of anim.begin.split(";")) {
					const parsed = parseSmilClock(part);
					if (parsed !== null) found = found === null ? parsed : Math.max(found, parsed);
				}
				if (found !== null) {
					begin = found;
					hasNumericBegin = true;
				}
			}
			if (!hasNumericBegin) continue;
			const dur = durAttr === "indefinite" ? Infinity : parseSmilClock(durAttr) ?? (anim.tag === "set" ? 0 : null);
			if (dur === null) continue;
			const count = repeatCountAttr === "indefinite" ? Infinity : Number(repeatCountAttr);
			if (repeatCountAttr && !(count > 0)) continue;
			const repeatDur = repeatDurAttr === "indefinite" ? Infinity : parseSmilClock(repeatDurAttr);
			// A repeat duration alone defines the active duration. With both constraints the shorter wins.
			let total = repeatCountAttr ? dur * count : dur;
			if (repeatDur !== null && repeatDur >= 0) total = repeatCountAttr ? Math.min(total, repeatDur) : repeatDur;
			for (const part of (anim.end || "").split(";")) {
				const end = parseSmilClock(part);
				if (end !== null && end >= begin) total = Math.min(total, end - begin);
			}
			if (!Number.isFinite(total)) {
				hasIndefinite = true;
				continue;
			}
			const end = Math.max(0, begin + total);
			hasFinite = true;
			if (end > maxFiniteEnd) maxFiniteEnd = end;
		}
		if (hasIndefinite) return maxFiniteEnd;
		if (hasFinite) return Math.max(originalTime, maxFiniteEnd);
		return null;
	};
})()`;
/**
* Pure ES2020 helper: inspect raw image bytes for multi-frame GIF (87a/89a), APNG (`acTL` with
* `num_frames > 1` before `IDAT`), or animated WebP (`VP8X` animation bit or `ANIM`/`ANMF`).
* Returns the MIME type if animated, or `null` for static/unknown buffers.
* Exported as source so unit tests exercise the exact code sent to the browser.
*/
const DETECT_ANIMATED_IMAGE = `(buf) => {
	// GIF87a / GIF89a: animated if more than one image descriptor (0x2c)
	if (buf.length >= 14 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
		&& (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) {
		let pos = 13;
		if (buf[10] & 0x80) pos += 3 * (1 << ((buf[10] & 7) + 1));
		let frames = 0;
		const skipSubBlocks = () => {
			while (pos < buf.length && buf[pos] > 0) pos += 1 + buf[pos];
			pos++;
		};
		while (pos < buf.length) {
			const b = buf[pos++];
			if (b === 0x3b) break;
			if (b === 0x21) { pos++; skipSubBlocks(); continue; }
			if (b === 0x2c) {
				frames++;
				if (frames > 1) return "image/gif";
				if (pos + 9 > buf.length) break;
				const packed = buf[pos + 8];
				pos += 9;
				if (packed & 0x80) pos += 3 * (1 << ((packed & 7) + 1));
				pos++; // LZW min code size
				skipSubBlocks();
				continue;
			}
			break;
		}
		return null;
	}
	// APNG: PNG signature with acTL chunk (num_frames > 1) before IDAT
	if (buf.length >= 33 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		let pos = 8;
		while (pos + 12 <= buf.length) {
			const len = view.getUint32(pos);
			const type = view.getUint32(pos + 4);
			if (type === 0x6163544c && len >= 8 && pos + 12 + len <= buf.length) {
				if (view.getUint32(pos + 8) > 1) return "image/png";
			}
			if (type === 0x49444154 || type === 0x49454e44) break;
			pos += 12 + len;
		}
		return null;
	}
	// Animated WebP: RIFF....WEBP with VP8X animation flag (0x02) or ANIM/ANMF chunks
	if (buf.length >= 16 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
		&& buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
		const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
		let pos = 12;
		while (pos + 8 <= buf.length) {
			const fourcc = String.fromCharCode(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
			const size = view.getUint32(pos + 4, true);
			if (fourcc === "VP8X" && size >= 1 && pos + 8 < buf.length && (buf[pos + 8] & 0x02)) return "image/webp";
			if (fourcc === "ANIM" || fourcc === "ANMF") return "image/webp";
			pos += 8 + size + (size & 1);
		}
		return null;
	}
	return null;
}`;
/** Track the selected resource, including a new source on a reused video element. */
const VIDEO_STATE = `
const videoSource = video => JSON.stringify([video.getAttribute("src"), ...Array.from(video.querySelectorAll("source"), s => s.getAttribute("src"))]);
const sameVideo = (video, saved) => saved.source === videoSource(video) && saved.stream === video.srcObject &&
	(!saved.currentSrc || saved.currentSrc === video.currentSrc);
const hasVideoSource = video => Boolean(video.currentSrc || video.getAttribute("src") || video.querySelector("source[src]"));
const showsPoster = (video, saved) => saved.wasPaused && !saved.autoplay && video.readyState === 0 &&
	(video.preload === "none" || Boolean(video.poster));
const videoIsReady = (video, saved) => {
	if (!saved || !sameVideo(video, saved) || !video.paused) return false;
	if (video.srcObject) return !video.error && video.readyState >= 2;
	if (!hasVideoSource(video)) return true;
	return !video.error && (showsPoster(video, saved) || (!video.seeking && video.currentTime === 0 && video.readyState >= 2));
};
const pauseVideo = (video, state) => {
	if (!state.videos.has(video)) {
		state.videos.set(video, {
			source: videoSource(video), currentSrc: video.currentSrc, stream: video.srcObject,
			autoplay: video.autoplay, wasPaused: video.paused, currentTime: video.currentTime,
		});
	}
	const saved = state.videos.get(video);
	if (!sameVideo(video, saved)) return null;
	video.autoplay = false;
	video.pause();
	return saved;
};
`;
const INTERSECTS_CROP = `
const overlaps = (start, end, min, max) =>
	start === end ? start >= min && start <= max : start < max && end > min;
const intersectsCrop = (el) => !crop || Array.from(el.getClientRects()).some(r =>
	overlaps(r.left, r.right, crop.x, crop.x + crop.width) &&
	overlaps(r.top, r.bottom, crop.y, crop.y + crop.height));
`;
const RESTORE_ANIMATIONS = `
for (const saved of state.webAnimations.values()) {
	if (saved.base) saved.base.effect = null;
	if (saved.frame) saved.frame.effect = null;
}
state.webAnimations.clear();
`;
/**
* Apply capture-only stabilisation in the current frame:
* - Adopt `STABILIZE_CSS` into `document` and every open shadow root (nested and dynamically added).
* - Freeze animations before measuring geometry. Show the end state of finite effects and the
*   underlying styles for infinite ones without finishing or cancelling the application's animations.
*   Leave sizing animations on pseudo-elements to the browser because CSS Typed OM cannot read them.
* - Pause SVG SMIL animations: reproducible frame 0 for indefinite animations, intended end state
*   for finite animations, recording each SVG's original time and paused state for restoration.
*
* Safe to call repeatedly. Each pass sees newly attached shadow roots, animations, SVGs and videos.
*/
const APPLY_CAPTURE_STATE = `(async () => {
	${WALK_ROOTS}
	${CAPTURE_STATE}
	${VIDEO_STATE}
	${INTERSECTS_CROP}
	const smilTargetTime = ${SMIL_TARGET_TIME};
	const state = getState();
	// Rebuild synchronously in the browser's composite order. A listener may have
	// cancelled an effect or inserted a CSS animation underneath a script animation.
	${RESTORE_ANIMATIONS}
	const { roots, elements } = walkRoots(document);

	if (!state.sheet) {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(${JSON.stringify(STABILIZE_CSS)});
		state.sheet = sheet;
	}
	const stacks = new Map();
	for (const root of roots) {
		if (!state.roots.includes(root)) {
			root.adoptedStyleSheets = [...root.adoptedStyleSheets, state.sheet];
			state.roots.push(root);
		}
		if (mode === "prepare" || typeof root.getAnimations !== "function") continue;
		for (const animation of root.getAnimations()) {
			const { effect, playbackRate } = animation;
			const target = effect?.target;
			if (!target) continue;
			const scroll = typeof ScrollTimeline !== "undefined" && animation.timeline instanceof ScrollTimeline;
			const fixed = playbackRate === 0 || animation.playState === "finished";
			// Even briefly changing a fixed transition's target loses its priority over !important.
			if (fixed && typeof CSSTransition !== "undefined" && animation instanceof CSSTransition) continue;
			if (!stacks.has(target)) stacks.set(target, new Map());
			stacks.get(target).set(animation, { animation, saved: { effect, playbackRate, target }, scroll, fixed });
		}
	}
	// Sample parents first so even the resolved-style fallback sees their final size.
	for (const element of elements) {
		if (!stacks.has(element)) continue;
		// Chromium omits transition property values once the target is detached.
		const layers = Array.from(stacks.get(element).values());
		for (const layer of layers) layer.keys = layer.saved.effect.getKeyframes();
		// A pseudo-element's resolved width can bake in shrink and min/max clamping.
		// Keep all effects on that pseudo-element together and leave its layout live.
		const sizeProperties = ${JSON.stringify([
	"width",
	"height",
	"inlineSize",
	"blockSize",
	"minWidth",
	"maxWidth",
	"minHeight",
	"maxHeight",
	"minInlineSize",
	"maxInlineSize",
	"minBlockSize",
	"maxBlockSize",
	"flex",
	"flexBasis",
	"flexGrow",
	"flexShrink"
])};
		const live = new Set(layers
			.filter(({ saved, keys }) => saved.effect.pseudoElement &&
				keys.some(key => sizeProperties.some(property => property in key)))
			.map(({ saved }) => saved.effect.pseudoElement));
		const stack = layers.filter(({ saved }) => !live.has(saved.effect.pseudoElement));
		if (!stack.some(layer => !layer.scroll && !layer.fixed)) continue;
		// Read the underlying style without counting additive motion twice. Reattach
		// synchronously so layout callbacks can find and finish their own animations.
		// Changing their playback rate to zero would make finish() throw.
		try {
			for (const { saved } of stack) saved.effect.target = null;
			for (const { animation, saved, keys } of stack) {
				state.webAnimations.set(animation, saved);
				const { effect, target } = saved;
				const style = getComputedStyle(target, effect.pseudoElement);
				// A resolved size already includes flex shrink. Reusing it as a
				// keyframe shrinks the item twice or pins it to a sibling's old size.
				const computed = effect.pseudoElement ? null : target.computedStyleMap?.();
				const values = {};
				for (const { offset, computedOffset, easing, composite, ...properties } of keys) {
					for (const name in properties) {
						if (name === "width" || name === "height" || name === "inlineSize" || name === "blockSize") {
							const property = name.replace("Size", "-size");
							values[name] = computed?.get(property)?.toString() ?? style[name];
						} else values[name] = name.startsWith("--") ? style.getPropertyValue(name) : style[name];
					}
				}
				// A single keyframe interpolates from the original effect. Even at
				// the endpoint a transform of "none" can become an identity matrix.
				saved.base = new Animation(new KeyframeEffect(target, [values, values], {
					duration: 1, fill: "both", pseudoElement: effect.pseudoElement,
				}));
				saved.base.currentTime = 1;
			}
		} finally {
			for (const { saved } of stack) saved.effect.target = saved.target;
		}
		for (const { animation, saved, scroll, fixed, keys } of stack) {
			const { effect, target, playbackRate } = saved;
			// Seeking a CSS animation can fire animationend even at playback rate zero.
			// Sample a separate effect with no application listeners or CSS event bindings.
			const { endTime } = effect.getComputedTiming();
			if (!scroll && !fixed && !Number.isFinite(endTime)) continue;
			const { composite, iterationComposite, pseudoElement } = effect;
			const frame = new Animation(new KeyframeEffect(
				target, keys, { ...effect.getTiming(), composite, iterationComposite, pseudoElement }
			), scroll ? animation.timeline : document.timeline);
			saved.frame = frame;
			frame.playbackRate = playbackRate;
			if (scroll) {
				frame.rangeStart = animation.rangeStart;
				frame.rangeEnd = animation.rangeEnd;
				if (animation.startTime !== null) frame.startTime = animation.startTime;
				else if (animation.playState === "paused") frame.currentTime = animation.currentTime;
				else frame.play();
			} else {
				// Keep the direction: at time zero a reverse no-fill effect is inactive.
				frame.currentTime = fixed ? animation.currentTime : playbackRate < 0 ? 0 : endTime;
			}
		}
	}

	const smilSelector = "animate, animateTransform, animateMotion, set";
	for (const el of elements) {
		if (el instanceof SVGSVGElement && el.ownerSVGElement === null && typeof el.pauseAnimations === "function") {
			const anims = el.querySelectorAll(smilSelector);
			if (anims.length > 0 && !state.svgs.has(el)) {
				const saved = { wasPaused: el.animationsPaused(), originalTime: el.getCurrentTime() };
				state.svgs.set(el, saved);
				const descriptors = Array.from(anims, (anim) => ({
					tag: anim.tagName.toLowerCase(),
					begin: anim.getAttribute("begin"),
					end: anim.getAttribute("end"),
					dur: anim.getAttribute("dur"),
					repeatCount: anim.getAttribute("repeatCount"),
					repeatDur: anim.getAttribute("repeatDur"),
				}));
				const targetTime = smilTargetTime(descriptors, saved.originalTime);
				el.pauseAnimations();
				if (targetTime !== null) el.setCurrentTime(targetTime);
			}
		}
	}
	// Chromium can report endpoint styles while the compositor still shows
	// the previous frame. Only a sample with animations needs a render wait.
	if (mode === "sample") {
		if (state.webAnimations.size && !(await ${AFTER_RENDER})) return false;
		// A resize callback can move a prepared video as the sampled frame paints.
		const videos = walkRoots(document).elements.filter(el => checkMedia && el.tagName === "VIDEO");
		if (videos.some(el => !state.videos.has(el) && intersectsCrop(el))) return "media-unprepared";
		if (videos.some(el => state.videos.has(el) && !videoIsReady(el, state.videos.get(el)))) return "media-unsettled";
	}
	return true;
})()`;
/** Undo only the attributes we still own. The application may have updated its picture while we sampled it. */
const RESTORE_IMAGE = `
const restoreImage = (img, saved) => {
	for (const [source, srcset] of saved.sources) {
		if (!source.hasAttribute("srcset")) source.setAttribute("srcset", srcset);
	}
	if (saved.srcset !== null && !img.hasAttribute("srcset")) img.setAttribute("srcset", saved.srcset);
	if (img.getAttribute("src") !== saved.installed) return;
	if (saved.src === null) img.removeAttribute("src");
	else img.setAttribute("src", saved.src);
};
`;
/**
* Restore everything `APPLY_CAPTURE_STATE` and `FREEZE_ANIMATED_IMAGES`
* changed in this frame. Safe to call when nothing was applied or after partial failures.
*/
const restoreCapture = (id) => `(() => {
	${RESTORE_IMAGE}
	${VIDEO_STATE}
	const state = window.__visualtestsCapture;
	if (!state || state.id !== ${JSON.stringify(id)}) return;
	state.assets.abort();
	state.media.abort();
	state.cancelRenderWait?.();
	if (state.sheet) {
		for (const root of state.roots) {
			try {
				root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== state.sheet);
			} catch {}
		}
	}
	${RESTORE_ANIMATIONS}
	delete window.__visualtestsCapture;
	for (const [svg, saved] of state.svgs) {
		try {
			svg.setCurrentTime(saved.originalTime);
			if (!saved.wasPaused) svg.unpauseAnimations();
		} catch {}
	}
	for (const [video, saved] of state.videos) {
		try {
			const resume = sameVideo(video, saved) && video.paused && !video.autoplay;
			if (saved.autoplay) video.autoplay = true;
			if (!resume) continue;
			if (!saved.stream && Number.isFinite(saved.currentTime)) video.currentTime = saved.currentTime;
			if (!saved.wasPaused) video.play().catch(() => {});
		} catch {}
	}
	for (const [image, loading] of state.loading) {
		if (image.getAttribute("loading") === "eager") image.setAttribute("loading", loading);
	}
	for (const [img, saved] of state.images) {
		try {
			restoreImage(img, saved);
		} catch {}
	}
	for (const [el, saved] of state.bgs) {
		try {
			if (el.style.getPropertyValue("background-image") !== saved.installed || el.style.getPropertyPriority("background-image") !== "important") continue;
			if (saved.value) el.style.setProperty("background-image", saved.value, saved.priority);
			else el.style.removeProperty("background-image");
		} catch {}
	}
	return true;
})()`;
const WAIT_FOR_FONTS = "(async () => { await document.fonts.ready; })()";
/**
* Resolves once every image (including inside open shadow roots) has
* loaded (or failed) within the capture. Full-page captures also load offscreen lazy images.
*/
function waitForAssets(crop) {
	return `(async () => {
	const crop = ${JSON.stringify(crop)};
	${INTERSECTS_CROP}
	${WALK_ROOTS}
	const state = window.__visualtestsCapture;
	if (!state) return;
	const { signal } = state.assets;
	if (signal.aborted) return;
	const images = walkRoots(document).elements.filter((el) => el.tagName === "IMG" && intersectsCrop(el));
	for (const image of images) {
		state.checkedImages.add(image);
		if (image.loading !== "lazy") continue;
		state.loading.set(image, image.getAttribute("loading"));
		image.loading = "eager";
	}
	await Promise.all(images.map((image) => image.complete
		? Promise.resolve()
		: new Promise((resolve) => {
			image.addEventListener("load", resolve, { once: true, signal });
			image.addEventListener("error", resolve, { once: true, signal });
			signal.addEventListener("abort", resolve, { once: true });
		})));
	if (signal.aborted) return;
	await Promise.all(images.map((image) => image.decode ? image.decode().catch(() => {}) : undefined));
	return true;
})()`;
}
/**
* Pause relevant `<video>` elements (including in open shadow roots), seek to frame 0 (unless it is a paused,
* non-autoplaying video that hasn't loaded because of `preload="none"` or `poster`), and wait for
* `seeked` and `readyState >= 2` (HAVE_CURRENT_DATA) so frame 0 is decoded.
*/
const WAIT_FOR_MEDIA = `(async () => {
	const { signal } = state.media;
	const videos = walkRoots(document).elements.filter((el) => el.tagName === "VIDEO" &&
		(newOnly ? !state.videos.has(el) && intersectsCrop(el) :
			el.readyState >= (metadataOnly ? 1 : 2) || (!metadataOnly && intersectsCrop(el))));
	const waitEvent = (el, events) => new Promise((resolve) => {
		const done = () => {
			signal.removeEventListener("abort", done);
			for (const name of events) el.removeEventListener(name, done);
			resolve();
		};
		signal.addEventListener("abort", done, { once: true });
		for (const name of events) el.addEventListener(name, done, { once: true });
	});
	const ready = await Promise.all(videos.map(async (video) => {
		const saved = pauseVideo(video, state);
		if (!saved) return false;
		// A live stream has no frame zero to seek. It needs a decoded frame at its paused position.
		if (video.srcObject) return videoIsReady(video, saved);
		if (!hasVideoSource(video)) return true;
		if (video.error) return false;
		if (showsPoster(video, saved)) return true;
		if (video.readyState === 0) {
			await waitEvent(video, ["loadedmetadata", "loadeddata", "canplay", "error", "emptied"]);
		}
		if (signal.aborted || !sameVideo(video,saved) || video.error || video.readyState === 0) return false;
		// The application can move the playhead while positioning the capture. Recheck
		// on each pass without seeking again when the video is already at zero.
		if (video.currentTime !== 0) {
			const seeked = waitEvent(video, ["seeked", "error", "emptied"]);
			video.currentTime = 0;
			await seeked;
		}
		if (!signal.aborted && !video.error && (video.seeking || video.readyState < 2)) {
			await waitEvent(video, ["loadeddata", "canplay", "seeked", "error", "emptied"]);
		}
		return videoIsReady(video, saved);
	}));
	return ready.every(Boolean);
})()`;
/**
* Detect animated images (GIF, APNG, animated WebP) in `<img>` elements and CSS `background-image`
* (including inside open shadow roots). Fetchable animated images are temporarily frozen to frame 0
* via `ImageDecoder` / `createImageBitmap` + canvas, and restored by `restoreCapture`.
* Unfetchable cross-origin `.gif`/`.apng` URLs are reported with `frozen: false`.
* Node's `sanitizeUrl` strips credentials, query strings and fragments from returned URLs;
* `data:` URLs are truncated to their header here so payloads aren't sent across CDP.
*/
const FREEZE_ANIMATED_IMAGES = `(async () => {
	${RESTORE_IMAGE}
	const detectAnimated = ${DETECT_ANIMATED_IMAGE};
	const { signal } = state.media;
	const active = () => !signal.aborted && window.__visualtestsCapture === state;
	const { elements } = walkRoots(document);

	const trimData = (raw) => {
		if (!/^data:/i.test(raw)) return raw;
		const comma = raw.indexOf(",");
		return comma > 0 ? raw.slice(0, Math.min(comma, 48)) : "data:";
	};

	const decodeFirstFrame = async (buf, type) => {
		if (typeof ImageDecoder === "function") {
			try {
				const decoder = new ImageDecoder({ data: buf, type });
				await decoder.tracks.ready;
				const { image } = await decoder.decode({ frameIndex: 0 });
				const canvas = document.createElement("canvas");
				canvas.width = image.displayWidth;
				canvas.height = image.displayHeight;
				canvas.getContext("2d").drawImage(image, 0, 0);
				image.close();
				decoder.close();
				return canvas.toDataURL("image/png");
			} catch {}
		}
		try {
			const bitmap = await createImageBitmap(new Blob([buf], { type }));
			const canvas = document.createElement("canvas");
			canvas.width = bitmap.width;
			canvas.height = bitmap.height;
			canvas.getContext("2d").drawImage(bitmap, 0, 0);
			bitmap.close();
			return canvas.toDataURL("image/png");
		} catch {
			return null;
		}
	};

	// Limit unique inspections and streamed bytes, including responses without Content-Length.
	const read = async (url) => {
		if (!active() || requestsLeft <= 0 || bytesLeft <= 0) return null;
		requestsLeft--;
		const res = await fetch(url, { signal });
		if (!res.ok || Number(res.headers.get("content-length")) > bytesLeft) {
			await res.body?.cancel();
			return null;
		}
		if (!res.body) return null;
		const reader = res.body.getReader();
		const chunks = [];
		let size = 0;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!active() || value.byteLength > bytesLeft) {
				await reader.cancel();
				return null;
			}
			bytesLeft -= value.byteLength;
			size += value.byteLength;
			chunks.push(value);
		}
		const result = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			result.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return result;
	};

	const cache = new Map();
	const inspect = (url) => {
		if (cache.has(url)) return cache.get(url);
		const promise = (async () => {
			const src = trimData(url);
			const unknown = /\\.(gif|apng)$/i.test(src.split(/[?#]/)[0]) ? { src, dataUrl: null } : null;
			const buf = await read(url).catch(() => null);
			if (!buf || !active()) return unknown;
			const type = detectAnimated(buf);
			if (!type) return null;
			const dataUrl = await decodeFirstFrame(buf, type);
			if (!dataUrl || !active()) return { src, dataUrl: null };
			// A page can load the original but disallow data: images. Check in this document.
			const probe = new Image();
			probe.src = dataUrl;
			try {
				await probe.decode();
				return { src, dataUrl, width: probe.naturalWidth, height: probe.naturalHeight };
			} catch {
				return { src, dataUrl: null };
			}
		})();
		cache.set(url, promise);
		return promise;
	};
	const report = (src, frozen) => state.animated.set(src + "|" + frozen, { src, frozen });

	// The root paints the whole canvas. With a transparent root the body can paint it instead.
	const root = getComputedStyle(document.documentElement);
	const canvas = root.backgroundImage === "none" && root.backgroundColor === "rgba(0, 0, 0, 0)"
		? document.body : document.documentElement;
	const tasks = [];
	for (const el of elements) {
		// Include backgrounds on ancestors and overlapping siblings as well as descendants.
		if (el !== canvas && !intersectsCrop(el)) continue;
		if (el.tagName === "IMG" && el.complete && el.naturalWidth > 0 && el.currentSrc && !state.images.has(el)) {
			tasks.push((async () => {
				const current = el.currentSrc;
				const src = el.getAttribute("src");
				const srcset = el.getAttribute("srcset");
				const picture = el.closest("picture");
				const sources = Array.from(picture?.querySelectorAll("source[srcset]") ?? [],
					source => [source, source.getAttribute("srcset")]);
				const info = await inspect(current);
				if (!info || !active() || !el.isConnected || el.currentSrc !== current ||
					el.getAttribute("src") !== src || el.getAttribute("srcset") !== srcset ||
					el.closest("picture") !== picture || sources.some(([source, value]) => source.getAttribute("srcset") !== value)) return;
				// A density descriptor can give the selected resource a different intrinsic CSS size.
				if (!info.dataUrl || el.naturalWidth !== info.width || el.naturalHeight !== info.height) return report(info.src, false);
				const saved = { src, srcset, sources, current, installed: info.dataUrl };
				state.images.set(el, saved);
				for (const [source] of sources) source.removeAttribute("srcset");
				el.removeAttribute("srcset");
				el.src = info.dataUrl;
				try {
					await el.decode();
					if (active() && el.currentSrc === info.dataUrl) report(info.src, true);
				} catch {
					if (!active()) return;
					restoreImage(el, saved);
					state.images.delete(el);
					report(info.src, false);
				}
			})());
		}
		if (!state.bgs.has(el)) {
			const bg = getComputedStyle(el).backgroundImage;
			if (bg && bg !== "none" && bg.includes("url(")) {
				const urls = [];
				const re = /url\\((?:"([^"]+)"|'([^']+)'|([^)]+))\\)/g;
				let m;
				while ((m = re.exec(bg)) !== null) {
					const raw = m[1] || m[2] || m[3];
					if (raw) urls.push({ token: m[0], raw });
				}
				if (urls.length > 0) {
					tasks.push((async () => {
						const layers = await Promise.all(urls.map(async item => ({...item, info: await inspect(item.raw)})));
						if (!active() || !el.isConnected) return;
						const current = getComputedStyle(el).backgroundImage;
						let nextBg = bg;
						for (const {token,info} of layers) {
							if (info?.dataUrl) nextBg = nextBg.replace(token, 'url("' + info.dataUrl + '")');
						}
						const install = current === bg && nextBg !== bg;
						if (install) {
							const saved = {
								value: el.style.getPropertyValue("background-image"),
								priority: el.style.getPropertyPriority("background-image"),
							};
							el.style.setProperty("background-image", nextBg, "important");
							saved.installed = el.style.getPropertyValue("background-image");
							state.bgs.set(el, saved);
						}
						for (const {token, info} of layers) {
							if (info && current.includes(token)) report(info.src, install && Boolean(info.dataUrl));
						}
					})());
				}
			}
		}
	}
	await Promise.all(tasks);
	return Array.from(state.animated.values());
})()`;
/** An evaluation queued on a slow frame may execute during a later capture. */
function forCapture(id, script) {
	return `(() => {
		const captureId = ${JSON.stringify(id)};
		if (window.__visualtestsCapture?.id !== captureId) throw new Error("Capture no longer active");
		return ${script};
	})()`;
}
function applyCapture(id, mode, crop, checkMedia) {
	return `(() => {
		const captureId = ${JSON.stringify(id)};
		const mode = ${JSON.stringify(mode)};
		const checkMedia = ${JSON.stringify(checkMedia)};
		const crop = ${JSON.stringify(crop)};
		if (window.__visualtestsCapture && window.__visualtestsCapture.id !== captureId) return false;
		return ${APPLY_CAPTURE_STATE};
	})()`;
}
function prepareVideos(crop, mode) {
	return `(async () => {
	const crop = ${JSON.stringify(crop)};
	const metadataOnly = ${mode === "metadata"};
	const newOnly = ${mode === "new"};
	${INTERSECTS_CROP}
	${WALK_ROOTS}
	${VIDEO_STATE}
	const state = window.__visualtestsCapture;
	return ${WAIT_FOR_MEDIA};
})()`;
}
function prepareImages(requests, bytes, crop) {
	return `(async () => {
		${WALK_ROOTS}
		const state = window.__visualtestsCapture;
		const crop = ${JSON.stringify(crop)};
		${INTERSECTS_CROP}
		let requestsLeft = ${requests};
		let bytesLeft = ${bytes};
		return ${FREEZE_ANIMATED_IMAGES};
	})()`;
}
function assetsCovered(crop) {
	return `(() => {
	const crop = ${JSON.stringify(crop)};
	${INTERSECTS_CROP}
	${WALK_ROOTS}
	const { checkedImages } = window.__visualtestsCapture;
	return !walkRoots(document).elements.some(el =>
		el.tagName === "IMG" && !el.complete && !checkedImages.has(el) && intersectsCrop(el));
})()`;
}
const STOP_ASSETS = "window.__visualtestsCapture.assets.abort()";
const STOP_MEDIA = `(() => {
	const state = window.__visualtestsCapture;
	state.media.abort();
	return Array.from(state.animated.values());
})()`;
const PAGE_GEOMETRY = `(() => {
	const root = document.documentElement;
	return [root.scrollWidth, root.scrollHeight, window.innerWidth, window.innerHeight,
		window.devicePixelRatio, window.scrollX, window.scrollY];
})()`;
/** Replaces `Math.random` with a seeded generator (mulberry32), before any page script runs. */
function seededRandom(seed) {
	return `(() => {
	let state = ${seed >>> 0};
	Math.random = function random() {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
})();`;
}
/**
* Ladle's state for the current story: "ready", "threw", "not-found", or false while it is still
* loading. "threw" and the pending-message check need `WATCH_PAGE`.
*
* Ladle sets `data-storyloaded` when the stories module is evaluated, which is *before* React
* replaces its Suspense fallback (the `.ladle-ring-wrapper`) with the story, and the story itself
* renders a commit later still: Ladle's args provider renders nothing until an effect has run.
* Between those commits the page looks finished with nothing in it. Ready therefore also means
* the spinner is gone, React has nothing queued, and, if the story asked for it, its own
* `waitFor` selector is present.
*/
function ladleStoryState(waitFor) {
	return `(() => {
	if ((window.__visualtestsUncaught || []).length) return "threw";
	if (document.querySelector(".ladle-error-content")) return "not-found";
	if (!document.documentElement.hasAttribute("data-storyloaded")) return false;
	if (document.querySelector(".ladle-ring-wrapper")) return false;
	if (window.__visualtestsPendingMessages && window.__visualtestsPendingMessages() > 0) return false;
	${waitFor ? `if (!document.querySelector(${JSON.stringify(waitFor)})) return false;` : ""}
	return "ready";
})()`;
}
/**
* What `ladleStoryState` was still waiting for, and the page's viewport, for the error a story
* that never became ready reports: `{ viewport: "390x844", unmet: [...] }`.
*/
function ladleStoryUnmet(waitFor) {
	return `(() => {
	const unmet = [];
	if (!document.documentElement.hasAttribute("data-storyloaded")) unmet.push("Ladle never set data-storyloaded");
	if (document.querySelector(".ladle-ring-wrapper")) unmet.push("Ladle's spinner was still showing");
	const pending = window.__visualtestsPendingMessages ? window.__visualtestsPendingMessages() : 0;
	if (pending > 0) unmet.push("React still had " + pending + " queued message" + (pending === 1 ? "" : "s"));
	${waitFor ? `if (!document.querySelector(${JSON.stringify(waitFor)})) unmet.push(${JSON.stringify(`"${waitFor}" never appeared`)});` : ""}
	return { viewport: innerWidth + "x" + innerHeight, unmet };
})()`;
}
/**
* An init script that records, before any page script runs, what `ladleStoryState` reads:
*
* - Uncaught errors and unhandled rejections, in the page, as they happen (not the browser's
*   "ResizeObserver loop" notices, which nothing threw). Playwright's
*   `pageerror` reaches Node on its own schedule; recorded here, an error thrown while the story
*   rendered is seen by the same check that would otherwise call the story ready.
* - What the page passes to `console.error`, where React reports errors an error boundary caught.
*   An Error argument is recorded as its message; Playwright's console event would give the
*   unformatted template (`%o`) instead.
* - How many `MessageChannel` messages are posted but not yet delivered. React's scheduler runs
*   each render, commit and effect as such a message, and an update made in an effect is queued
*   as one before the page can do anything else, so none pending means React has finished what
*   it was asked to do. Only messages to a port with an `onmessage` handler count: a port never
*   started would never deliver. Playwright's clock (`page.clock`, which `freeze` installs) waits
*   one hop on a channel of its own after each fake timer it runs. With a fast interval that kept
*   the count above zero under load. That one channel, made by the clock's `postTask` while it runs
*   a timer, is not counted; every channel the page makes, even during a timer, is.
*/
const WATCH_PAGE = `(() => {
	const uncaught = (window.__visualtestsUncaught = []);
	const describe = (value) => (value instanceof Error ? value.message : String(value));
	window.addEventListener("error", (event) => {
		// A ResizeObserver whose callback resized what it observes leaves notifications for the next
		// frame, and the browser reports that as an error event: a notice, not something that threw.
		if (/^ResizeObserver loop/.test(event.message)) return;
		uncaught.push(describe(event.error ?? event.message));
	});
	window.addEventListener("unhandledrejection", (event) => uncaught.push(describe(event.reason)));

	const original = console.error;
	const logged = (window.__visualtestsErrors = []);
	console.error = function (...args) {
		const error = args.find((arg) => arg instanceof Error);
		logged.push(error ? String(error) : args.map(String).join(" "));
		return original.apply(this, args);
	};

	const Native = window.MessageChannel;
	let pending = 0;
	window.__visualtestsPendingMessages = () => pending;
	const watch = (from, to) => {
		let queued = 0;
		const post = from.postMessage;
		from.postMessage = function (...args) {
			if (typeof to.onmessage === "function") {
				queued++;
				pending++;
			}
			return post.apply(this, args);
		};
		// Added before the page's own handler, so it runs first.
		to.addEventListener("message", () => {
			if (queued) {
				queued--;
				pending--;
			}
		});
	};
	// Playwright's clock makes one channel, from its postTask, while it runs a fake timer.
	let clockChannel = false;
	function MessageChannel() {
		const channel = new Native();
		const clock = window.__pwClock && window.__pwClock.controller;
		if (!clockChannel && clock && clock._duringTick && /\\bpostTask\\b/.test(String(new Error().stack))) {
			clockChannel = true;
			return channel;
		}
		watch(channel.port1, channel.port2);
		watch(channel.port2, channel.port1);
		return channel;
	}
	MessageChannel.prototype = Native.prototype;
	window.MessageChannel = MessageChannel;
})();`;
/** The first error `WATCH_PAGE` recorded, uncaught ones first, or "". */
const FIRST_ERROR = `(window.__visualtestsUncaught || [])[0] || (window.__visualtestsErrors || [])[0] || ""`;
// ../playwright/src/png.ts
/** Restrict @jimp/pngjs to the bounded, non-interlaced 8-bit formats used for screenshots.
* Its synchronous decoder caps inflation at the scanline size for non-interlaced images. */
function decodePng(bytes) {
	if (bytes.length > LIMITS.maxPngBytes) return null;
	const header = readPngHeader(bytes);
	if (!header.ok || header.header.bitDepth !== 8 || ![
		0,
		2,
		4,
		6
	].includes(header.header.colorType)) return null;
	try {
		const { width, height, data } = decode(bytes);
		return {
			width,
			height,
			rgba: data
		};
	} catch {
		return null;
	}
}
function sameBytes(a, b) {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
function sameRects(a, b) {
	const keys = (rects) => rects.map((rect) => rect.join(",")).sort().join(";");
	return keys(a) === keys(b);
}
const Y = [
	2989,
	5866,
	1145
];
const I = [
	5960,
	-2742,
	-3218
];
const Q = [
	2115,
	-5226,
	3111
];
const WEIGHTS = [
	5053,
	2990,
	1957
];
function weighted(dr, dg, db) {
	const y = Y[0] * dr + Y[1] * dg + Y[2] * db;
	const i = I[0] * dr + I[1] * dg + I[2] * db;
	const q = Q[0] * dr + Q[1] * dg + Q[2] * db;
	return WEIGHTS[0] * y * y + WEIGHTS[1] * i * i + WEIGHTS[2] * q * q;
}
const MAX_DELTA = Math.max(weighted(255, 255, 255), weighted(255, 255, -255), weighted(255, -255, 255), weighted(255, -255, -255));
/**
* `threshold_limit`: a pixel is changed when its delta is strictly greater. The engine holds the
* threshold as an `f32`, so round it the same way. Every delta near the limit is far below 2⁵³, so
* the comparison is exact.
*/
const THRESHOLD = Math.fround(DEFAULT_SUITE_SETTINGS.threshold);
const LIMIT = Math.floor(THRESHOLD * THRESHOLD * MAX_DELTA);
/** `over_white`: composite one 8-bit channel with alpha `a` onto white, rounding to nearest. */
const overWhite = (c, a) => Math.floor((c * a + 255 * (255 - a) + 127) / 255);
/** Whether the pixel at byte offset `i` would count as changed between `a` and `b`. */
function pixelChanged(a, b, i) {
	if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3]) return false;
	const aa = a[i + 3];
	const ba = b[i + 3];
	return weighted(overWhite(a[i], aa) - overWhite(b[i], ba), overWhite(a[i + 1], aa) - overWhite(b[i + 1], ba), overWhite(a[i + 2], aa) - overWhite(b[i + 2], ba)) > LIMIT;
}
/** Whether two decoded PNGs differ visibly at any pixel outside `ignore` rectangles. */
function pixelsDifferOutside(a, b, ignore) {
	if (a.width !== b.width || a.height !== b.height) return true;
	const { width, height } = a;
	const regions = [...ignore].sort(([left], [right]) => left - right);
	for (let y = 0; y < height; y++) {
		let cursor = 0;
		for (const [x, top, w, h] of regions) {
			if (y < top || y >= top + h) continue;
			for (const end = Math.min(x, width); cursor < end; cursor++) if (pixelChanged(a.rgba, b.rgba, (y * width + cursor) * 4)) return true;
			cursor = Math.max(cursor, x + w);
		}
		for (; cursor < width; cursor++) if (pixelChanged(a.rgba, b.rgba, (y * width + cursor) * 4)) return true;
	}
	return false;
}
/** Classify the two samples once. Identical PNG bytes never require a decode. */
function frameMotion(first, second, ignore) {
	if (sameBytes(first, second)) return "none";
	const a = decodePng(first);
	const b = decodePng(second);
	if (!a || !b) return "unavailable";
	if (a.width !== b.width || a.height !== b.height) return "geometry_changed";
	if (pixelsDifferOutside(a, b, ignore)) return "outside_ignore";
	return pixelsDifferOutside(a, b, []) ? "ignored_only" : "none";
}
// ../playwright/src/rects.ts
/** Top-left corner of the PNG in document CSS pixels. Playwright snaps locator edges
* within 0.001 CSS px of an integer and encloses the rest in whole CSS pixels. */
function documentOrigin(frame) {
	if (frame.crop) return [Math.floor(frame.crop.x + frame.scrollX + .001), Math.floor(frame.crop.y + frame.scrollY + .001)];
	return frame.fullPage ? [0, 0] : [frame.scrollX, frame.scrollY];
}
/**
* Turn element boxes into ignore rectangles in image pixels: offset by the scroll position for a
* full-page capture, scaled by the device scale factor, rounded outwards so the whole element is
* covered, and clipped to the image. Boxes entirely outside the image are dropped.
*/
function toIgnoreRects(boxes, frame) {
	const [originX, originY] = documentOrigin(frame);
	const offsetX = frame.scrollX - originX;
	const offsetY = frame.scrollY - originY;
	const rects = [];
	for (const box of boxes) {
		const left = Math.max(0, Math.floor((box.x + offsetX) * frame.scale));
		const top = Math.max(0, Math.floor((box.y + offsetY) * frame.scale));
		const right = Math.min(frame.width, Math.ceil((box.x + offsetX + box.width) * frame.scale));
		const bottom = Math.min(frame.height, Math.ceil((box.y + offsetY + box.height) * frame.scale));
		if (right > left && bottom > top) rects.push([
			left,
			top,
			right - left,
			bottom - top
		]);
	}
	return rects;
}
// ../playwright/src/sidecar.ts
/** The sidecar beside a screenshot: `<outDir>/<name>.png.visualtests.json`. */
function sidecarPath(outDir, name) {
	return join(outDir, `${name}.png${SIDECAR_SUFFIX}`);
}
async function writeCapture(outDir, name, bytes, entry, test, logicalName = name) {
	const png = join(outDir, `${name}.png`);
	const sidecar = sidecarPath(outDir, name);
	const directory = dirname(png);
	await mkdir(directory, { recursive: true });
	await clearCaseVariants(outDir, name, test);
	const token = randomBytes(12).toString("base64url");
	const pngTemp = join(directory, `.p${token}.tmp`);
	const sidecarTemp = join(directory, `.s${token}.tmp`);
	const content = {
		version: 2,
		name: logicalName,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		...entry,
		...test ? { test } : {}
	};
	try {
		await writeFile(sidecarTemp, `${JSON.stringify(content, null, "	")}\n`);
		await writeFile(pngTemp, bytes);
		await rename(sidecarTemp, sidecar);
		await rename(pngTemp, png);
	} finally {
		await rm(sidecarTemp, { force: true });
		await rm(pngTemp, { force: true });
	}
	return {
		path: png,
		sidecar: content
	};
}
/**
* A name differing only in case is one file on macOS and Windows, so this screenshot would land on
* the other one. In a test's own output folder the other is this test's: refused. Elsewhere (Ladle's
* `--out`, `screenshot()` on its own) it is left from an earlier capture: removed, with its PNG.
*/
async function clearCaseVariants(outDir, name, test) {
	for (const other of await namesLike(outDir, name)) {
		if (other === name) continue;
		if (test) throw new Error(`screenshot "${name}" differs only in case from "${other}", which this test took: macOS and Windows store them as one file; rename one`);
		await rm(join(outDir, `${other}.png`), { force: true });
		await rm(sidecarPath(outDir, other), { force: true });
	}
}
/**
* The names on disk equal to `name` ignoring case, each path segment matched separately: on a
* case-sensitive file system `Pages/home` and `pages/home` can both exist.
*/
async function namesLike(outDir, name) {
	const segments = name.split("/");
	let found = [""];
	for (const [index, segment] of segments.entries()) {
		const last = index === segments.length - 1;
		const next = /* @__PURE__ */ new Set();
		for (const prefix of found) for (const entry of await readdir(join(outDir, prefix), { withFileTypes: true })) {
			const stem = last ? screenshotStem(entry.name) : entry.isDirectory() ? entry.name : void 0;
			if (stem?.toLowerCase() === segment.toLowerCase()) next.add(prefix ? `${prefix}/${stem}` : stem);
		}
		found = [...next];
	}
	return found;
}
/** `home` for `home.png` and `home.png.visualtests.json`; undefined for any other file. */
function screenshotStem(file) {
	return /^(.+)\.png(\.visualtests\.json)?$/.exec(file)?.[1];
}
// ../playwright/src/stabilize.ts
const ignoreError = () => {};
/** Strip credentials, query strings, fragments and data payloads from a URL before reporting it. */
function sanitizeUrl(raw) {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol === "data:") return `data:${parsed.pathname.split(/[;,]/, 1)[0].slice(0, 43)}`;
		return parsed.origin === "null" ? `${parsed.protocol}${parsed.pathname}` : `${parsed.origin}${parsed.pathname}`;
	} catch {
		return raw.split(/[?#]/)[0];
	}
}
const active = /* @__PURE__ */ new WeakMap();
const CLEANUP_MS = 250;
const RESTORE_MS = 1e3;
async function stabilizeCapture(page, options, target, crop, fullPage = true) {
	if (active.has(page)) throw new Error("This page already has an active capture. Finish the active capture or use a new page.");
	const id = randomUUID();
	active.set(page, id);
	try {
		return await prepare(page, id, options, target, crop, fullPage);
	} catch (error) {
		return restoreAfterFailure(page, error);
	}
}
/** Keep the original error and its stack even if cleanup needs a retry. */
async function restoreAfterFailure(page, error) {
	try {
		await restore(page);
	} catch (cleanup) {
		throw new AggregateError([error, cleanup], `${String(error)}. ${String(cleanup)}`, { cause: error });
	}
	throw error;
}
async function prepare(page, id, options, target, readCrop, fullPage) {
	const failedFrames = /* @__PURE__ */ new Set();
	const assetTimeout = options.assetTimeout ?? 1e4;
	if (!Number.isFinite(assetTimeout) || assetTimeout <= 0 || assetTimeout > 0x7fffffff) throw new Error("assetTimeout must be a positive duration no greater than 2147483647 ms");
	const main = page.mainFrame();
	const captureCrop = async () => await readCrop?.() ?? (fullPage ? void 0 : await viewportBox(page));
	const apply = (mode, crop) => runOnFrames(page, failedFrames, async (frame) => {
		const checkMedia = !crop || await frameIntersects(frame, page, crop);
		const applied = await withinValue(frame.evaluate(applyCapture(id, mode, frame === main ? crop : void 0, checkMedia)), Math.max(CLEANUP_MS, assetTimeout));
		if (!applied) throw new Error("Could not prepare the frame for capture");
		return applied;
	});
	const stop = async (script) => Promise.all(page.frames().map((frame) => withinValue(frame.evaluate(forCapture(id, script)), CLEANUP_MS).catch(ignoreError)));
	await apply("prepare");
	const position = async () => {
		if (!target) return;
		await apply("preview");
		if (!await target.isVisible()) {
			await target.waitFor({ state: "attached" });
			await apply("preview");
			await target.waitFor({ state: "visible" });
		}
		await target.scrollIntoViewIfNeeded();
		if (!await withinValue(target.evaluate(forCapture(id, "new Promise(resolve => {\n	const state = window.__visualtestsCapture;\n	state.cancelRenderWait?.();\n	const finish = (rendered) => {\n		observer.disconnect();\n		if (state.cancelRenderWait === cancel) state.cancelRenderWait = null;\n		resolve(rendered);\n	};\n	const cancel = () => finish(false);\n	const observer = new IntersectionObserver(() => finish(true));\n	state.cancelRenderWait = cancel;\n	observer.observe(document.documentElement);\n})")), Math.max(CLEANUP_MS, assetTimeout))) throw new Error("Timed out waiting for the capture target's scroll to settle");
	};
	let mediaBudget = assetTimeout;
	const withinMedia = async (work) => {
		const started = performance.now();
		const result = await withinValue(work, mediaBudget);
		mediaBudget = Math.max(0, mediaBudget - (performance.now() - started));
		return result;
	};
	const seekVideos = async (crop, mode) => {
		if (mode !== "new") await apply("prepare");
		return (await withinMedia(runOnFrames(page, failedFrames, async (frame) => {
			if (crop && !await frameIntersects(frame, page, crop)) return true;
			const scope = frame === main ? crop : void 0;
			return frame.evaluate(forCapture(id, prepareVideos(scope, mode)));
		})))?.every(Boolean);
	};
	const initialVideo = target ? await seekVideos(void 0, "metadata") : true;
	const cancelled = initialVideo === void 0 ? await stop(STOP_MEDIA) : void 0;
	const fontStarted = performance.now();
	const fontsReady = await within(main.evaluate(forCapture(id, WAIT_FOR_FONTS)), assetTimeout);
	const assetBudget = Math.max(0, assetTimeout - (performance.now() - fontStarted));
	await position();
	const video = cancelled ? void 0 : await seekVideos(await captureCrop(), "crop");
	let mediaSettled = initialVideo === true && video === true;
	let mediaTimedOut = video === void 0;
	const sample = async () => {
		await position();
		let ready = await apply("sample", await captureCrop());
		if (!mediaTimedOut && ready.includes("media-unprepared")) {
			const prepared = await seekVideos(await captureCrop(), "new");
			mediaTimedOut = prepared === void 0;
			ready = await apply("sample", await captureCrop());
			return prepared === true && ready.every((result) => result === true);
		}
		return ready.every((result) => result === true);
	};
	mediaSettled = await sample() && mediaSettled;
	const assetCrop = await captureCrop();
	const checkedAssets = await documentCrop(page, assetCrop);
	const assetsLoaded = fontsReady && await within(runOnFrames(page, failedFrames, async (frame) => {
		if (assetCrop && !await frameIntersects(frame, page, assetCrop)) return;
		if (frame !== main) await frame.evaluate(forCapture(id, "(async () => { await document.fonts.ready; })()"));
		await frame.evaluate(forCapture(id, waitForAssets(frame === main ? assetCrop : void 0)));
	}), assetBudget);
	if (!assetsLoaded) await stop(STOP_ASSETS);
	const crop = await captureCrop();
	const inspected = await documentCrop(page, crop);
	const frames = page.frames();
	const inspect = async (frame) => {
		if (crop && !await frameIntersects(frame, page, crop)) return [];
		const images = prepareImages(Math.floor(64 / frames.length), Math.floor(33554432 / frames.length), frame === main ? crop : void 0);
		return frame.evaluate(forCapture(id, images));
	};
	const mediaReports = mediaTimedOut ? void 0 : await withinMedia(runOnFrames(page, failedFrames, inspect, frames));
	const reports = mediaReports ?? cancelled ?? await stop("(() => {\n	const state = window.__visualtestsCapture;\n	state.media.abort();\n	return Array.from(state.animated.values());\n})()");
	mediaTimedOut = !mediaReports;
	const refreshSample = async () => {
		stabilized.mediaSettled = await sample() && stabilized.mediaSettled;
		stabilized.unstabilizedFrames = [...failedFrames].sort();
		if (mediaTimedOut && !stabilized.timedOut.includes("media")) {
			stabilized.timedOut.push("media");
			await stop(STOP_MEDIA);
		}
	};
	const beforeSample = async () => {
		await refreshSample();
		const area = await captureCrop();
		return (await runOnFrames(page, failedFrames, async (frame) => {
			if (area && !await frameIntersects(frame, page, area)) return true;
			return frame.evaluate(forCapture(id, assetsCovered(frame === main ? area : void 0)));
		})).every(Boolean);
	};
	const animatedByKey = /* @__PURE__ */ new Map();
	for (const list of reports) {
		if (!list) continue;
		for (const item of list) {
			const src = sanitizeUrl(item.src);
			animatedByKey.set(`${src}|${item.frozen}`, {
				src,
				frozen: item.frozen
			});
		}
	}
	const animatedImages = [...animatedByKey.values()].sort((a, b) => a.src.localeCompare(b.src));
	const timedOut = [];
	if (!assetsLoaded) timedOut.push("assets");
	if (!mediaReports) timedOut.push("media");
	const stabilized = {
		assetTimeout,
		assetsLoaded,
		mediaSettled,
		animatedImages,
		unstabilizedFrames: [...failedFrames].sort(),
		timedOut
	};
	if (!readCrop) await refreshSample();
	return {
		stabilized,
		beforeSample,
		inspected,
		assetCrop: checkedAssets
	};
}
async function documentCrop(page, crop) {
	if (!crop) return void 0;
	const [, , , , , scrollX, scrollY] = await geometry(page);
	return {
		...crop,
		x: crop.x + scrollX,
		y: crop.y + scrollY
	};
}
async function viewportBox(page) {
	const [, , width, height] = await geometry(page);
	return {
		x: 0,
		y: 0,
		width,
		height
	};
}
async function frameIntersects(frame, page, crop) {
	if (frame === page.mainFrame()) return true;
	const element = await frame.frameElement();
	try {
		const box = await element.boundingBox();
		return !!box && box.x < crop.x + crop.width && box.x + box.width > crop.x && box.y < crop.y + crop.height && box.y + box.height > crop.y;
	} finally {
		await element.dispose();
	}
}
/**
* Restore temporary capture-only changes applied by `stabilize`: adopted stylesheets in the
* document, open shadow roots and child frames; SVG SMIL timelines and paused state; videos;
* and frozen animated images.
*/
async function restore(page) {
	const id = active.get(page);
	if (!id) return;
	const script = restoreCapture(id);
	const cleanup = page.frames().map(async (frame) => {
		try {
			await frame.evaluate(script);
			return true;
		} catch {
			return frame.isDetached();
		}
	});
	if (!(await withinValue(Promise.all(cleanup), RESTORE_MS))?.every(Boolean)) throw new Error("Could not confirm capture cleanup. Use a new page before capturing again.");
	if (active.get(page) === id) active.delete(page);
}
function geometry(page) {
	return page.evaluate(PAGE_GEOMETRY);
}
async function runOnFrames(page, failed, run, frames = page.frames()) {
	const main = page.mainFrame();
	const results = [];
	await Promise.all(frames.map(async (frame) => {
		if (frame === main) {
			results.push(await run(frame));
			return;
		}
		try {
			results.push(await run(frame));
		} catch {
			failed.add(sanitizeUrl(frame.url()));
		}
	}));
	return results;
}
/** Whether `promise` resolves within `ms`; it rejecting (the page closed, say) still throws. */
async function within(promise, ms) {
	return await withinValue(promise.then(() => true), ms) === true;
}
/**
* `promise`'s value if it resolves within `ms`, or `undefined` on timeout; rejections before the
* deadline still throw, while late rejections after timeout are swallowed so they don't become
* unhandled rejections when the page closes.
*/
async function withinValue(promise, ms) {
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(void 0), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}
/**
* Freeze the sources of nondeterminism a page reads: `Date` (and, with `timers`, the timers too)
* through Playwright's clock, and `Math.random` with a seeded generator. Call it before
* `page.goto`: scripts that already ran have already read the clock.
*/
async function freeze(page, options = {}) {
	const time = options.time ?? "2026-01-01T00:00:00Z";
	if (options.timers) {
		await page.clock.install({ time });
		await page.clock.pauseAt(time);
	} else await page.clock.setFixedTime(time);
	if (options.random !== false) await page.addInitScript({ content: seededRandom(options.random ?? 1) });
}
// ../playwright/src/screenshot.ts
/** Characters Windows doesn't allow in a file name; `/` separates folders everywhere. */
const NOT_ON_WINDOWS = /[:*?<>|\\"]/;
function screenshotNameError(name) {
	if (!ScreenshotNameSchema.safeParse(name).success || name.split("/").some((part) => part === "." || part === "..")) return `invalid screenshot name ${JSON.stringify(name)}: use printable path segments like "pages/home"`;
	const bad = NOT_ON_WINDOWS.exec(name)?.[0];
	if (bad !== void 0) return `invalid screenshot name ${JSON.stringify(name)}: ${JSON.stringify(bad)} can't be in a file name on Windows (nor can : * ? < > | \\ or ")`;
}
/** The fixture can also attach the already-masked samples to the runner's report on a warning. */
async function captureScreenshot(page, name, options, report, diskName = name) {
	const nameError = screenshotNameError(name);
	if (nameError) throw new Error(nameError);
	const outDir = options.outDir ?? "visualtests";
	const fullPage = options.fullPage ?? false;
	const renderer = RendererEnvironmentSchema.nullable().parse(options.rendererEnvironment ?? null);
	const surface = captureSurface(page, name, fullPage, options.target);
	const { stabilized, beforeSample, inspected, assetCrop } = await stabilizeCapture(page, options, surface.target, surface.bounds, fullPage);
	let saved;
	let first;
	let motion;
	let assetsChecked = true;
	try {
		const mask = (options.mask ?? []).map((target) => locate(page, target));
		const ignored = (options.ignore ?? []).map((target) => locate(page, target));
		const hasRegions = mask.length + ignored.length > 0;
		const measure = async (beforeScreenshot) => {
			const crop = await surface.bounds(beforeScreenshot || hasRegions);
			const masks = await boxesOf(mask);
			const boxes = await boxesOf(ignored);
			const [, , iw, ih, dpr, scrollX, scrollY] = await geometry(page);
			const observed = surface.target ? crop : {
				x: 0,
				y: 0,
				width: iw,
				height: ih
			};
			const documentBox = observed && {
				...observed,
				x: observed.x + scrollX,
				y: observed.y + scrollY
			};
			if (!sameCrop(inspected, documentBox)) stabilized.mediaSettled = false;
			assetsChecked &&= sameCrop(assetCrop, documentBox);
			return {
				masks,
				boxes,
				iw,
				ih,
				dpr,
				scrollX,
				scrollY,
				crop
			};
		};
		const sample = async () => {
			assetsChecked = await beforeSample() && assetsChecked;
			const before = await measure(true);
			const externalMedia = await externalMediaInCapture(page, before.crop ?? null, fullPage);
			const bytes = await surface.screenshot(mask);
			const png = readPngHeader(bytes);
			if (!png.ok) {
				const fix = fullPage ? "Set fullPage: false to capture the viewport (for Ladle, set it in the story's meta.visualtests), or reduce the viewport or device scale." : "Reduce the viewport, target size or device scale.";
				await writeCapture(outDir, diskName, bytes, { ignore: [] }, options.test, name);
				throw new Error(`${name}: ${png.error}. ${fix}`);
			}
			const { width, height } = png.header;
			if (bytes.length > LIMITS.maxPngBytes) {
				await writeCapture(outDir, diskName, bytes, { ignore: [] }, options.test, name);
				throw new Error(`${name}: ${width}x${height} PNG is ${bytes.length} bytes, over the ${LIMITS.maxPngBytes} byte limit. Capture a smaller area or reduce the device scale.`);
			}
			const rects = (measurement) => {
				const { masks, boxes, scrollX, scrollY, dpr } = measurement;
				const frame = {
					fullPage,
					scrollX,
					scrollY,
					crop: measurement.crop,
					scale: dpr,
					width,
					height
				};
				const painted = toIgnoreRects(masks, frame);
				const ignore = [...painted, ...toIgnoreRects(boxes, frame)];
				checkIgnoreLimit(name, ignore);
				return {
					masks: painted,
					ignore
				};
			};
			const { masks, ignore } = rects(before);
			const after = fullPage && !hasRegions ? before : await measure(false);
			const finalRects = rects(after);
			const moved = !sameRects(masks, finalRects.masks) || !sameRects(ignore, finalRects.ignore);
			const start = documentOrigin({
				...before,
				fullPage
			}), end = documentOrigin({
				...after,
				fullPage
			});
			const origin = before.crop && !after.crop || start[0] !== end[0] || start[1] !== end[1] ? null : start;
			if (moved && before.crop) throw new Error(`${name}: mask or ignore coordinates changed during element capture; wait for the layout to settle`);
			return {
				bytes,
				width,
				height,
				masks,
				ignore: moved ? [] : ignore,
				moved,
				origin,
				externalMedia,
				innerWidth: before.iw,
				innerHeight: before.ih,
				scale: before.dpr
			};
		};
		first = await sample();
		saved = options.checkStability === false ? first : await sample();
		if (first.moved || saved.moved || !sameRects(first.masks, saved.masks) || !sameRects(first.ignore, saved.ignore)) motion = "geometry_changed";
		else motion = first === saved ? "unchecked" : frameMotion(first.bytes, saved.bytes, saved.ignore);
	} catch (error) {
		return restoreAfterFailure(page, error);
	}
	await restore(page);
	const { bytes, width, height, ignore, innerWidth, innerHeight, scale, origin } = saved;
	const animatedMeta = formatAnimatedImagesMeta(stabilized.animatedImages);
	const meta = {
		viewport: `${innerWidth}x${innerHeight}`,
		...animatedMeta ? { animated_images: animatedMeta } : {},
		...options.meta
	};
	const unmet = [];
	if (!assetsChecked && stabilized.assetsLoaded) unmet.push("assets");
	if (!stabilized.mediaSettled && !stabilized.timedOut.includes("media")) unmet.push("media");
	const evidence = {
		version: 1,
		target: surface.kind,
		width,
		height,
		environment: captureEnvironment(page, innerWidth, innerHeight, scale, renderer),
		geometry: {
			document_origin_css: origin,
			device_scale_factor: scale
		},
		frames_sampled: first === saved ? 1 : 2,
		readiness: {
			checked: ["assets", "media"],
			unmet: unmet.length ? unmet : void 0,
			settings: {
				assetTimeout: stabilized.assetTimeout,
				networkIdleTimeout: null,
				layoutChecks: null,
				layoutInterval: null,
				settleMs: null,
				settleTimeout: null
			},
			timed_out: stabilized.timedOut,
			application: "unknown",
			unstabilized_frames: stabilized.unstabilizedFrames.length || void 0,
			unfrozen_images: stabilized.animatedImages.filter((image) => !image.frozen).length || void 0
		},
		motion,
		...saved.externalMedia.length ? { external_media: saved.externalMedia } : {}
	};
	const unstable = motion === "outside_ignore" || motion === "geometry_changed" || motion === "unavailable";
	const { path, sidecar } = await writeCapture(outDir, diskName, bytes, {
		ignore,
		meta,
		capture_evidence: evidence,
		ladle: options.ladle,
		storybook: options.storybook,
		rerun: report?.rerun,
		...unstable ? { unstable } : {}
	}, options.test, name);
	if (report && (unstable || stabilized.timedOut.length || unmet.length || evidence.readiness.unstabilized_frames || evidence.readiness.unfrozen_images)) {
		await report.attach(`${name} capture diagnostics`, {
			body: JSON.stringify(captureReport(sidecar, name)),
			contentType: "application/json"
		});
		if (report.images !== false) {
			if (evidence.frames_sampled === 2) await report.attach(`${name} first frame`, {
				body: Buffer.from(first.bytes.buffer, first.bytes.byteOffset, first.bytes.byteLength),
				contentType: "image/png"
			});
			await report.attach(`${name} captured frame`, {
				body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
				contentType: "image/png"
			});
		}
	}
	return {
		name,
		path,
		width,
		height,
		ignore,
		meta,
		unstable,
		stabilized,
		evidence
	};
}
function checkIgnoreLimit(name, ignore) {
	if (ignore.length > LIMITS.ignoreRectsPerScreenshot) throw new Error(`${name}: ${ignore.length} ignore rectangles; the service accepts ${LIMITS.ignoreRectsPerScreenshot}. Mask a common parent instead`);
}
/** Format unfrozen animated images for sidecar metadata, advising the caller to mask them. */
function formatAnimatedImagesMeta(images) {
	const unfrozen = images.filter((image) => !image.frozen);
	if (unfrozen.length === 0) return void 0;
	return `mask: ${unfrozen.length} unfrozen animated image(s)`;
}
function locate(page, target) {
	return typeof target === "string" ? page.locator(target) : target;
}
/** An unbounded inspection has no locator crop to compare. */
function sameCrop(before, after) {
	return !before || !!after && before.x === after.x && before.y === after.y && before.width === after.width && before.height === after.height;
}
function externalMediaInCapture(page, crop, fullPage) {
	return page.evaluate(externalMediaSource(crop, fullPage, 8));
}
/** Where Playwright takes the PNG and, for a locator, where its crop lies in the viewport. */
function captureSurface(page, name, fullPage, selector) {
	const target = selector === void 0 ? void 0 : locate(page, selector);
	if (target && fullPage) throw new Error(`${name}: target and fullPage cannot be used together`);
	if (target && target.page() !== page) throw new Error(`${name}: capture target belongs to another page`);
	return {
		target,
		kind: target ? "locator" : fullPage ? "full_page" : "viewport",
		async bounds(required = true) {
			if (!target) return void 0;
			const box = required ? await target.boundingBox() : await observedBox(target);
			if (!box && required) throw new Error(`${name}: capture target is no longer visible`);
			return box ?? void 0;
		},
		screenshot(mask) {
			const options = {
				animations: "allow",
				caret: "hide",
				scale: "device",
				mask
			};
			return target ? target.screenshot(options) : page.screenshot({
				...options,
				fullPage
			});
		}
	};
}
/** Read the current match without waiting for a vanished locator to reappear. */
async function observedBox(locator) {
	const elements = await locator.elementHandles();
	try {
		const [only] = elements;
		return only && elements.length === 1 ? await only.boundingBox() : null;
	} finally {
		await Promise.all(elements.map((element) => element.dispose()));
	}
}
/** The boxes of every visible element the locators match, in viewport CSS pixels. */
async function boxesOf(locators) {
	const boxes = [];
	for (const locator of locators) for (const element of await locator.all()) {
		const box = await element.boundingBox();
		if (box) boxes.push(box);
	}
	return boxes;
}
function captureEnvironment(page, width, height, scale, renderer) {
	const browser = page.context().browser();
	return {
		browser: browser ? CaptureBrowserSchema.safeParse({
			name: browser.browserType().name(),
			version: browser.version()
		}).data ?? null : null,
		viewport: {
			width,
			height,
			device_scale_factor: scale
		},
		runner: {
			os: platform(),
			os_release: RendererEnvironmentSchema.shape.os_release.safeParse(release()).data ?? null,
			arch: arch()
		},
		renderer
	};
}
// ../playwright/src/serve.ts
const TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".webm": "video/webm",
	".mp4": "video/mp4",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".webmanifest": "application/manifest+json"
};
/**
* Serve a static build (such as `ladle build`'s output) on a free port on 127.0.0.1. `/` serves
* `index.html`; anything outside the directory or missing is a 404.
*/
async function serveStatic(dir) {
	const root = await realpath(resolve(dir));
	let refusedAsset;
	const pending = /* @__PURE__ */ new Set();
	const server = createServer((request, response) => {
		const task = respond(root, request, response, (pathname) => {
			refusedAsset = pathname;
		});
		pending.add(task);
		task.finally(() => pending.delete(task));
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address();
	return {
		get refusedAsset() {
			return refusedAsset;
		},
		url: `http://127.0.0.1:${port}/`,
		close: async () => {
			await new Promise((done) => {
				server.close(() => done());
				server.closeAllConnections();
			});
			await Promise.all(pending);
		}
	};
}
/** Answers one request; never rejects, so the server's listener can ignore its promise. */
async function respond(root, request, response, refuse) {
	try {
		const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
		const asset = join(root, pathname.endsWith("/") ? `${pathname}index.html` : pathname);
		const withinBuild = (path) => {
			if (!path.startsWith(root + sep)) {
				refuse(pathname);
				throw new Error("outside the build");
			}
			return path;
		};
		const path = withinBuild(await realpath(withinBuild(asset)));
		const body = await readFile(path);
		response.writeHead(200, { "content-type": TYPES[extname(asset)] ?? "application/octet-stream" });
		response.end(body);
	} catch {
		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
	}
}
// ../playwright/src/story-output.ts
/** Stage on the destination volume. Both ".vt/new" and ".vt/old" are as short as "stories",
* including the separator, so a suite that fits at its final path also fits while it is moved. */
async function publishStorySuite(outDir, render, allowPartialFirstCapture = false) {
	const live = join(outDir, "stories");
	const work = join(outDir, ".vt");
	const stage = join(work, "new");
	const backup = join(work, "old");
	await mkdir(dirname(live), { recursive: true });
	await mkdir(work);
	let state = "staging";
	try {
		await writeFile(join(work, LADLE_CAPTURE_MARKER), "");
		await mkdir(stage);
		const complete = await render(stage);
		const previous = lstatSync(live, { throwIfNoEntry: false });
		if (!complete && (previous || !allowPartialFirstCapture)) return { published: false };
		if (previous) {
			await rename(live, backup);
			state = "backed-up";
		}
		try {
			await rename(stage, live);
		} catch (error) {
			if (previous) {
				await rename(backup, live);
				state = "staging";
			}
			throw error;
		}
		state = "published";
	} finally {
		if (state === "staging") {
			await rm(stage, {
				recursive: true,
				force: true
			});
			await rm(work, {
				recursive: true,
				force: true
			});
		}
	}
	try {
		await rm(backup, {
			recursive: true,
			force: true
		});
		await rm(work, {
			recursive: true,
			force: true
		});
		return { published: true };
	} catch (error) {
		return {
			published: true,
			cleanupWarning: `Published ${live}. Cleanup of ${work} failed: ${error.message}. Move the remaining workspace outside the output before retrying or uploading.`
		};
	}
}
// ../playwright/src/story-capture.ts
const ViewportSchema = z.object({
	name: z.string().regex(/^[\w.-]+$/),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	/** Device pixels per CSS pixel (default 1). */
	deviceScaleFactor: z.number().positive().optional()
});
function viewportSpec({ name, width, height, deviceScaleFactor }) {
	return `${name}=${width}x${height}${deviceScaleFactor === void 0 ? "" : `@${deviceScaleFactor}`}`;
}
const DEFAULT_VIEWPORTS = [{
	name: "desktop",
	width: 1280,
	height: 800
}];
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
const StoryOptionsSchema = z.object({
	/** Don't capture this story; a string says why. */
	skip: z.union([z.boolean(), z.string()]).optional(),
	/** Viewport names from the capture's list, or viewports of the story's own. */
	viewports: z.array(z.union([z.string(), ViewportSchema])).min(1).optional(),
	/** Selectors painted over and ignored by the comparison. */
	mask: z.array(z.string()).optional(),
	/** Selectors ignored by the comparison but left visible. */
	ignore: z.array(z.string()).optional(),
	/** A selector that must be present before capture, for stories that load something themselves. */
	waitFor: z.string().optional(),
	/** Capture the viewport only, rather than the whole page. */
	fullPage: z.boolean().optional()
}).strict();
async function runStoryCapture(options, launchBrowser, adapter) {
	const log = options.log ?? (() => {});
	checkSource(options);
	const concurrency = options.concurrency ?? 4;
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");
	const browser = options.browser ?? await launchBrowser();
	let server;
	try {
		server = options.buildDir ? await serveStatic(options.buildDir) : void 0;
		const base = server?.url ?? options.url;
		const { tasks, skipped, failed, storyCount, matchingCount } = planStories(await loadStories(base, adapter), options, adapter.defaultNamedViewports);
		if (options.shard) {
			const { index, total } = options.shard;
			log(`${adapter.name} shard ${index}/${total}: ${storyCount} of ${matchingCount} matching stories`);
		}
		const result = {
			captured: [],
			skipped,
			failed
		};
		if (!tasks.length) {
			if (failed.length) return result;
			if (!options.shard) throw new Error("No screenshots are selected. Check the story filters and skips.");
		}
		log(`Capturing ${tasks.length} screenshot(s) of ${storyCount} stories`);
		const publication = await publishStorySuite(options.outDir, async (stage) => {
			await checkDestinationLengths(options.outDir, stage, tasks);
			await pool(tasks, concurrency, async (task) => {
				const { name } = task;
				let shot;
				try {
					shot = await captureStory(browser, base, task, {
						...options,
						outDir: stage
					}, adapter);
				} catch (error) {
					result.failed.push({
						name,
						error: error.message
					});
					log(`failed ${name}: ${error.message}`);
					return;
				}
				result.captured.push({
					...shot,
					path: join(options.outDir, `${name}.png`)
				});
				log(`${shot.unstable ? "unstable " : ""}${name}`);
			});
			if (server) {
				await server.close();
				const refused = server.refusedAsset;
				server = void 0;
				if (refused) throw new Error(`${adapter.name} requested ${JSON.stringify(refused)}, which resolves outside the build. Include the asset in the build directory.`);
			}
			return result.failed.length === 0;
		}, adapter.allowPartialFirstCapture);
		if (publication.cleanupWarning) result.cleanupWarning = publication.cleanupWarning;
		if (!publication.published) {
			result.captured = [];
			log("Capture stopped before publishing the stories directory.");
		}
		const byName = (a, b) => a.name < b.name ? -1 : 1;
		result.captured.sort(byName);
		result.failed.sort(byName);
		return result;
	} finally {
		await server?.close();
		if (!options.browser) await browser.close();
	}
}
function checkSource(options) {
	if (!options.url === !options.buildDir) throw new Error("give exactly one of `url` and `buildDir`");
}
async function loadStories(url, source) {
	const index = new URL(source.indexFile, url);
	const response = await fetch(index);
	if (!response.ok) throw new Error(`${index}: ${response.status}; is this a ${source.name}?`);
	return source.parseIndex(await response.text(), index.href);
}
/** List screenshot names without starting a browser or serving a local build. */
async function listStoryCaptures(options, source) {
	checkSource(options);
	const file = join(options.buildDir ?? "", source.indexFile);
	const { tasks, skipped, failed } = planStories(options.buildDir ? source.parseIndex(new TextDecoder().decode(await readFile(file)), file) : await loadStories(options.url, source), options, source.defaultNamedViewports);
	return {
		screenshots: tasks.map(({ name }) => name).sort(),
		skipped,
		failed
	};
}
function validateStoryShard({ index, total }) {
	if (!(Number.isInteger(index) && Number.isInteger(total) && index >= 1 && index <= total && total <= LIMITS.maxShards)) throw new Error(`expected a shard index from 1 through total, with total at most ${LIMITS.maxShards}`);
}
function storyShard(id, total) {
	let hash = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(id)) hash = Math.imul(hash ^ byte, 16777619);
	return (hash >>> 0) % total + 1;
}
function planStories(stories, options, defaultNamedViewports = DEFAULT_VIEWPORTS) {
	const viewports = options.viewports ?? DEFAULT_VIEWPORTS;
	const namedViewports = options.viewports ?? defaultNamedViewports;
	const modes = options.modes ?? [void 0];
	const skipped = [];
	const failed = [];
	const tasks = [];
	const paths = [];
	const matching = stories.filter(({ id }) => selected(id, options.include, options.exclude));
	if (!matching.length && (options.include?.length || options.exclude?.length)) throw new Error("no stories match the include/exclude filters. Run --list without filters to see available story IDs.");
	const { shard } = options;
	if (shard) validateStoryShard(shard);
	let storyCount = 0;
	for (const story of matching) {
		const onShard = !shard || storyShard(story.id, shard.total) === shard.index;
		if (onShard) storyCount++;
		const parsed = StoryOptionsSchema.safeParse(story.options);
		if (!parsed.success) {
			if (onShard) failed.push({
				name: `stories/${story.id}`,
				error: `invalid meta.visualtests: ${z.prettifyError(parsed.error)}`
			});
			continue;
		}
		if (parsed.data.skip) {
			if (onShard) skipped.push(story.id);
			continue;
		}
		const chosen = storyViewports(parsed.data, viewports, namedViewports);
		if (typeof chosen === "string") {
			if (onShard) failed.push({
				name: `stories/${story.id}`,
				error: chosen
			});
			continue;
		}
		for (const { viewport, mode } of modes.flatMap((mode) => chosen.map((viewport) => ({
			viewport,
			mode
		})))) {
			const name = `stories/${story.id}/${mode ? `${mode.name}/` : ""}${viewport.name}`;
			const tooLong = `${name}.png${SIDECAR_SUFFIX}`.split("/").some((part) => Buffer.byteLength(part) > 255);
			const error = screenshotNameError(name) ?? (tooLong ? "PNG and sidecar path components must each fit in 255 UTF-8 bytes" : void 0);
			if (error) {
				if (onShard) failed.push({
					name,
					error
				});
				continue;
			}
			paths.push({ name });
			if (onShard) tasks.push({
				...story,
				name,
				options: parsed.data,
				viewport,
				mode
			});
		}
	}
	checkOutputPaths(paths);
	return {
		tasks,
		skipped,
		failed,
		storyCount,
		matchingCount: matching.length
	};
}
/** Check every planned file before capture can replace the previous output. */
function checkOutputPaths(tasks) {
	const files = /* @__PURE__ */ new Map();
	for (const { name } of tasks) {
		const png = `${name}.png`;
		const key = outputPathKey(png);
		const previous = files.get(key);
		if (previous !== void 0) throw new Error(`duplicate screenshot path "${png}" conflicts with "${previous}"`);
		files.set(key, png);
		files.set(key + SIDECAR_SUFFIX, png + SIDECAR_SUFFIX);
	}
	for (const path of files.values()) for (let parent = dirname(normalize(path)); parent !== "."; parent = dirname(parent)) {
		const file = files.get(outputPathKey(parent));
		if (file !== void 0) throw new Error(`planned file "${file}" is also required as a directory for "${path}"`);
	}
}
/** Probe the longest final paths on the capture host. POSIX counts bytes and Windows counts UTF-16 units.
* The temporary files share the sidecar's directory and fit within its path length. */
async function checkDestinationLengths(outDir, stage, tasks) {
	let longestByBytes = "";
	let longestByUnits = "";
	let maxBytes = 0;
	for (const { name } of tasks) {
		const path = sidecarPath(outDir, name);
		const bytes = Buffer.byteLength(path);
		if (bytes > maxBytes) {
			maxBytes = bytes;
			longestByBytes = path;
		}
		if (path.length > longestByUnits.length) longestByUnits = path;
	}
	if (!longestByUnits) return;
	const stories = join(outDir, "stories");
	for (const target of /* @__PURE__ */ new Set([longestByBytes, longestByUnits])) {
		const path = join(stage, relative(stories, target));
		await mkdir(dirname(path), { recursive: true });
		try {
			await lstat(path);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
}
function outputPathKey(destination) {
	const path = toUSVString(normalize(destination));
	return caseFold(path.normalize("NFD")).replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFD");
}
/** Whether a story id passes the include and exclude patterns (`*` matches anything). */
function selected(id, include, exclude) {
	const matches = (pattern) => matchesStoryPattern(id, pattern);
	if (include?.length && !include.some(matches)) return false;
	return !exclude?.some(matches);
}
function matchesStoryPattern(id, pattern) {
	const firstWildcard = pattern.indexOf("*");
	if (firstWildcard === -1) return id === pattern;
	const prefix = pattern.slice(0, firstWildcard);
	const suffix = pattern.slice(pattern.lastIndexOf("*") + 1);
	const end = id.length - suffix.length;
	if (prefix.length > end || !id.startsWith(prefix) || !id.endsWith(suffix)) return false;
	const middle = id.slice(prefix.length, end);
	let from = 0;
	for (const part of pattern.split("*").slice(1, -1)) {
		const index = middle.indexOf(part, from);
		if (index === -1) return false;
		from = index + part.length;
	}
	return true;
}
/** The story's viewports, or an error naming the unknown one. */
function storyViewports(story, viewports, namedViewports = viewports) {
	if (!story.viewports) return [...viewports];
	const chosen = [];
	for (const wanted of story.viewports) {
		if (typeof wanted !== "string") {
			chosen.push(wanted);
			continue;
		}
		const found = namedViewports.find((viewport) => viewport.name === wanted);
		if (!found) return `unknown viewport "${wanted}" in meta.visualtests.viewports (known: ${namedViewports.map((v) => v.name).join(", ")})`;
		chosen.push(found);
	}
	return chosen;
}
async function captureStory(browser, base, task, options, adapter) {
	const { id, name, viewport, mode, options: story } = task;
	const context = await browser.newContext({
		viewport: {
			width: viewport.width,
			height: viewport.height
		},
		deviceScaleFactor: viewport.deviceScaleFactor ?? 1
	});
	try {
		const page = await context.newPage();
		await adapter.watchPage?.(page);
		if (options.freeze !== false) await freeze(page, options.freeze);
		const details = await adapter.openStory(page, base, task, options.timeout ?? 15e3);
		return await captureScreenshot(page, name, {
			outDir: options.outDir,
			fullPage: story.fullPage ?? options.fullPage ?? true,
			mask: story.mask,
			ignore: story.ignore,
			checkStability: options.checkStability,
			rendererEnvironment: options.rendererEnvironment,
			meta: {
				story: id,
				viewport_name: viewport.name,
				...mode && { mode: mode.name }
			},
			...details
		}, void 0, name.slice(8));
	} finally {
		await context.close();
	}
}
/** Run `work` over `items`, at most `limit` at a time. */
async function pool(items, limit, work) {
	let next = 0;
	const worker = async () => {
		while (next < items.length) await work(items[next++]);
	};
	const results = await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	for (const result of results) if (result.status === "rejected") throw result.reason;
}
// ../playwright/src/ladle.ts
const MetaJsonSchema = z.object({ stories: z.record(z.string(), z.object({
	meta: z.record(z.string(), z.unknown()).optional(),
	filePath: z.unknown().optional(),
	locStart: z.unknown().optional()
})) });
const LADLE_NAMED_VIEWPORTS = [...DEFAULT_VIEWPORTS, {
	name: "mobile",
	width: 390,
	height: 844
}];
const ladleSource = {
	name: "Ladle",
	indexFile: "meta.json",
	parseIndex: parseStories,
	defaultNamedViewports: LADLE_NAMED_VIEWPORTS
};
/** Capture the Ladle story suite. A failed refresh preserves the previous suite. */
function runLadleCapture(options, launchBrowser) {
	return runStoryCapture({
		...options,
		modes: void 0
	}, launchBrowser, {
		...ladleSource,
		watchPage: watchStoryPage,
		allowPartialFirstCapture: true,
		async openStory(page, base, story, timeout) {
			const url = new URL(base);
			url.searchParams.set("story", story.id);
			url.searchParams.set("mode", "preview");
			await page.goto(url.toString());
			await waitForStory(page, story.id, story.options.waitFor, timeout);
			const replay = ladleReplay(options, story.options);
			return { ladle: LadleCaptureSchema.safeParse({
				story: story.id,
				location: story.location,
				replay
			}).data };
		}
	});
}
function listLadleCaptures(options) {
	return listStoryCaptures(options, ladleSource);
}
function parseStories(text, source) {
	let meta;
	try {
		meta = JSON.parse(text);
	} catch {}
	const parsed = MetaJsonSchema.safeParse(meta);
	if (!parsed.success) throw new Error(`${source}: not a Ladle meta.json`);
	return Object.entries(parsed.data.stories).map(([id, story]) => ({
		id,
		options: story.meta?.visualtests ?? {},
		location: LadleLocationSchema.safeParse({
			file: story.filePath,
			line: story.locStart
		}).data
	})).sort((a, b) => a.id < b.id ? -1 : 1);
}
function ladleReplay(options, story) {
	const customCrop = options.fullPage === false && story.fullPage === void 0;
	if (options.browser || options.freeze !== void 0 || customCrop) return void 0;
	const source = options.buildDir ? normalize(relative(process.cwd(), options.buildDir)).split(sep).join("/") : options.url;
	return LadleReplaySchema.safeParse({
		source,
		viewports: (options.viewports ?? (story.viewports ? LADLE_NAMED_VIEWPORTS : DEFAULT_VIEWPORTS)).map(viewportSpec),
		timeout: options.timeout,
		single_frame: options.checkStability === false || void 0
	}).data;
}
/**
* Record, from before the page's own scripts run, what `waitForStory` needs to tell a rendered
* story from one still rendering or one that threw. Call it before `page.goto`.
*/
async function watchStoryPage(page) {
	await page.addInitScript({ content: WATCH_PAGE });
}
/**
* Wait until Ladle has rendered the story: `data-storyloaded` set, its Suspense spinner gone (the
* attribute comes first) and React with nothing left queued (the story renders a commit after the
* spinner goes), plus the story's own `waitFor` selector. Throws a clear error for a story Ladle
* can't find, one that threw (uncaught, or caught by Ladle's error boundary, which then renders
* nothing), and one that doesn't finish in time, naming its viewport and what was still unmet. Any
* other failure (the page closed, navigated away or couldn't be evaluated) is rethrown unchanged.
*
* Telling a story that threw, or hasn't rendered yet, from a finished one needs `watchStoryPage`
* before the page loaded; without it, this waits for the attribute and the spinner only.
*/
async function waitForStory(page, id, waitFor, timeout) {
	const because = async () => {
		const first = await page.evaluate(FIRST_ERROR);
		return first ? `: ${first.split("\n")[0]}` : "";
	};
	let state;
	try {
		state = await (await page.waitForFunction(ladleStoryState(waitFor), void 0, {
			timeout,
			polling: 50
		})).jsonValue();
	} catch (error) {
		if (Object(error).name !== "TimeoutError") throw error;
		const { viewport, unmet } = await page.evaluate(ladleStoryUnmet(waitFor));
		const waiting = unmet.join(", ") || "ready only after the deadline";
		throw new Error(`story ${id} didn't finish rendering within ${timeout} ms at ${viewport}: ${waiting}${await because()}`);
	}
	if (state === "not-found") throw new Error(`Ladle has no story ${id}`);
	if (state === "threw") throw new Error(`story ${id} threw${await because()}`);
	if (!await page.evaluate("document.querySelector(\"#ladle-root\")?.childElementCount ?? 0")) {
		const reason = await because();
		throw new Error(reason ? `story ${id} threw${reason}` : `story ${id} rendered nothing`);
	}
}
// ../playwright/src/storybook.ts
const StoryIndexSchema = z.object({
	v: z.literal(5),
	entries: z.record(z.string(), z.object({
		id: z.string().min(1),
		type: z.enum(["story", "docs"]),
		subtype: z.string().optional(),
		tags: z.array(z.string()).optional()
	}))
});
function parseIndex(text, source) {
	let index;
	try {
		index = JSON.parse(text);
	} catch {
		throw new Error(`${source}: not a Storybook index.json`);
	}
	const parsed = StoryIndexSchema.safeParse(index);
	if (!parsed.success) throw new Error(`${source}: expected a Storybook v5 story index from a Storybook 10 or 11 build`);
	const stories = Object.values(parsed.data.entries).filter(({ type, subtype }) => type === "story" && subtype !== "test").map(({ id, tags }) => ({
		id,
		options: { skip: tags !== void 0 && !tags.includes("test") }
	}));
	if (!stories.length) throw new Error(`${source}: no Storybook stories found`);
	return stories;
}
const source = {
	name: "Storybook",
	indexFile: "index.json",
	parseIndex
};
function parseStorybookModes(text) {
	let value;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("--modes must be JSON, for example {\"dark\":{\"theme\":\"dark\"}}");
	}
	const parsed = StorybookModesSchema.safeParse(value);
	if (!parsed.success) throw new Error(`Invalid --modes. ${z.prettifyError(parsed.error).replaceAll("\n", " ")}`);
	const modes = Object.entries(parsed.data);
	if (!modes.length) throw new Error("add at least one named mode to --modes");
	return modes.map(([name, globals]) => ({
		name,
		globals
	}));
}
function listStorybookCaptures(options) {
	return listStoryCaptures(options, source);
}
function runStorybookCapture(options, launchBrowser) {
	const fullPage = options.fullPage ?? false;
	const build = options.buildDir && !options.browser && options.freeze === void 0 ? normalize(relative(process.cwd(), options.buildDir)).split(sep).join("/") : void 0;
	return runStoryCapture({
		...options,
		fullPage
	}, launchBrowser, {
		...source,
		async openStory(page, base, { id, mode, viewport }, timeout) {
			await openStory(page, base, id, timeout, mode);
			const replay = StorybookReplaySchema.safeParse({
				source: build,
				viewport: viewportSpec(viewport),
				mode,
				timeout,
				single_frame: options.checkStability === false,
				full_page: fullPage
			}).data;
			return { storybook: StorybookCaptureSchema.safeParse({
				story: id,
				replay
			}).data };
		}
	});
}
function storyState(id) {
	return `(() => {
		const channel = window.__STORYBOOK_ADDONS_CHANNEL__;
		const last = event => channel?.last?.(event)?.[0];
		const problem = last("storyThrewException") ?? last("playFunctionThrewException") ?? last("storyErrored");
		if (problem) return { error: String(problem.message || problem.title || problem).split("\\n")[0] };
		if (last("unhandledErrorsWhilePlaying")) return { error: "an unhandled error occurred during play" };
		if (last("storyMissing") === ${JSON.stringify(id)}) return { error: "Storybook could not find the story" };
		const finished = last("storyFinished");
		if (finished?.storyId !== ${JSON.stringify(id)}) return false;
		if (finished.status !== "success") return { error: "Storybook reported an unsuccessful story" };
		const root = document.getElementById("storybook-root");
		if (!root?.childElementCount && !root?.textContent?.trim()) {
			// A story can put all of its visible content in a portal outside the preview root.
			const visibleOutsideRoot = Array.from(document.body.querySelectorAll("*")).some(element => {
				if (element.closest("#storybook-root, #storybook-docs, .sb-wrapper")) return false;
				if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
				const { width, height } = element.getBoundingClientRect();
				return width > 0 && height > 0;
			});
			if (!visibleOutsideRoot) return { error: "the story rendered nothing" };
		}
		return { globals: last("globalsUpdated")?.globals };
	})()`;
}
function checkStorybookGlobals(mode, globals) {
	if (!globals) throw new Error(`Storybook did not report the globals for mode ${JSON.stringify(mode.name)}`);
	for (const [key, requested] of Object.entries(mode.globals)) {
		const actual = globals[key];
		if (actual === requested) continue;
		const effect = actual === void 0 ? "did not set it" : `used ${JSON.stringify(actual)}`;
		throw new Error(`Storybook mode ${JSON.stringify(mode.name)} requested ${key}=${JSON.stringify(requested)}, but the preview ${effect}. Check the global name and any story-level overrides.`);
	}
}
async function openStory(page, base, id, timeout, mode) {
	const url = new URL("iframe.html", base);
	url.searchParams.set("id", id);
	url.searchParams.set("viewMode", "story");
	if (mode) {
		const globals = Object.entries(mode.globals).map(([key, value]) => `${key}:${value}`);
		url.searchParams.set("globals", globals.join(";"));
	}
	const started = performance.now();
	if (!(await page.goto(url.href, {
		waitUntil: "commit",
		timeout
	}))?.ok()) throw new Error("could not load Storybook iframe.html from the build");
	const options = {
		timeout: Math.max(1, timeout - (performance.now() - started)),
		polling: 50
	};
	const state = await (await page.waitForFunction(storyState(id), void 0, options)).jsonValue();
	if (state.error) throw new Error(state.error);
	if (mode) checkStorybookGlobals(mode, state.globals);
}
// src/cli.ts
const lists = {
	ladle: listLadleCaptures,
	storybook: listStorybookCaptures
};
const storyRunners = {
	ladle: runLadleCapture,
	storybook: runStorybookCapture
};
const CAPTURE_USAGE = `Usage:
  visualtests-capture ladle <url|build dir> --out <dir> [options]
  visualtests-capture ladle <url|build dir> --list [--json] [options]
  visualtests-capture storybook <build dir> --out <dir> [options]
  visualtests-capture storybook <build dir> --list [--json] [options]
  visualtests-capture install [--with-deps]

Install the bundled Playwright version's Chromium headless shell before capturing.
Use --with-deps to also install its system dependencies on CI.

Captures each selected story at every viewport into <dir>/stories/<story id>/<viewport>.png, each
with a <viewport>.png.visualtests.json sidecar. Upload the directory with
\`visualtests upload <dir> --suite <name>\`.

  <url>                  a running Ladle (ladle serve / ladle preview)
  <build dir>            the output of \`ladle build\` or \`storybook build\`, served locally

Options:
  --out <dir>            capture output directory; its stories/ folder is replaced
  --list                 preview selected screenshot names without capturing or writing files
  --json                 print the list or error as JSON (with --list)
  --viewport <spec>      name=WIDTHxHEIGHT[@SCALE], repeatable
                         (default desktop=1280x800)
  --include <pattern>    story ids to capture, * matches anything; repeatable
  --exclude <pattern>    story ids to leave out; repeatable
  --shard <i>/<n>        capture one 1-based shard of the selected stories
  --concurrency <n>      pages captured at once (default 4)
  --timeout <ms>         how long a story may take to render (default 15000)
  --no-stability-check   capture once instead of twice
  --modes <json>         Storybook only: named sets of globals, e.g. {"dark":{"theme":"dark"}}
  --full-page            Storybook only: capture the full page. Default: capture the viewport.

Exit codes: 0 every story captured, 1 a story failed, 2 bad usage or error.
`;
/** `name=WIDTHxHEIGHT[@SCALE]`, e.g. `tablet=768x1024@2`. */
function parseViewport(spec) {
	const match = /^([\w.-]+)=(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/.exec(spec);
	if (!match) throw new Error(`bad --viewport ${JSON.stringify(spec)}: expected name=WIDTHxHEIGHT[@SCALE]`);
	const [, name, width, height, scale] = match;
	const viewport = ViewportSchema.safeParse({
		name,
		width: Number(width),
		height: Number(height),
		...scale ? { deviceScaleFactor: Number(scale) } : {}
	});
	if (!viewport.success) throw new Error(`bad --viewport ${JSON.stringify(spec)}: viewport dimensions and scale must be positive and finite`);
	return viewport.data;
}
function parseShard(spec) {
	const match = /^(\d+)\/(\d+)$/.exec(spec);
	if (!match) throw new Error("expected --shard <index>/<total>");
	const shard = {
		index: Number(match[1]),
		total: Number(match[2])
	};
	validateStoryShard(shard);
	return shard;
}
const MAX_TIMER_DELAY_MS = 0x7fffffff;
function parseCaptureArgs(argv) {
	const { values, positionals } = parseArgs({
		args: [...argv],
		allowPositionals: true,
		options: {
			out: { type: "string" },
			list: { type: "boolean" },
			json: { type: "boolean" },
			viewport: {
				type: "string",
				multiple: true
			},
			include: {
				type: "string",
				multiple: true
			},
			exclude: {
				type: "string",
				multiple: true
			},
			shard: { type: "string" },
			concurrency: {
				type: "string",
				default: "4"
			},
			timeout: {
				type: "string",
				default: "15000"
			},
			"no-stability-check": { type: "boolean" },
			modes: { type: "string" },
			"full-page": { type: "boolean" },
			help: {
				type: "boolean",
				short: "h"
			}
		}
	});
	if (values.help) return null;
	const [command, source] = positionals;
	if (command !== "ladle" && command !== "storybook" || !source || !values.out && !values.list) throw new Error("expected a Ladle or Storybook source with --out or --list");
	if (positionals.length !== 2) throw new Error("expected one Ladle URL or build directory, or one Storybook build directory");
	if (values.json && !values.list) throw new Error("--json requires --list");
	const concurrency = Number(values.concurrency);
	const timeout = Number(values.timeout);
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer");
	if (!(timeout >= 1 && timeout <= MAX_TIMER_DELAY_MS)) throw new Error(`--timeout must be between 1 and ${MAX_TIMER_DELAY_MS} ms`);
	const isUrl = /^https?:\/\//i.test(source);
	if (command === "storybook" && isUrl) throw new Error("Storybook capture needs a local build directory from `storybook build`");
	if (command === "ladle" && (values.modes !== void 0 || values["full-page"])) throw new Error("--modes and --full-page are Storybook options");
	if (isUrl && !URL.canParse(source)) throw new Error("invalid Ladle URL: expected an absolute HTTP or HTTPS URL");
	return {
		format: command,
		options: {
			...isUrl ? { url: new URL(source).href } : { buildDir: source },
			...values.viewport ? { viewports: values.viewport.map(parseViewport) } : {},
			include: values.include,
			exclude: values.exclude,
			...values.shard === void 0 ? {} : { shard: parseShard(values.shard) },
			concurrency,
			timeout,
			checkStability: !values["no-stability-check"],
			...values.modes !== void 0 && { modes: parseStorybookModes(values.modes) },
			...values["full-page"] && { fullPage: true }
		},
		outDir: values.list ? void 0 : values.out,
		json: values.json === true
	};
}
async function runCaptureCli(argv, deps) {
	let capture;
	try {
		if (argv[0] === "install") {
			const { values } = parseArgs({
				args: argv.slice(1),
				options: {
					"with-deps": { type: "boolean" },
					help: {
						type: "boolean",
						short: "h"
					}
				}
			});
			if (values.help) {
				deps.out(CAPTURE_USAGE);
				return 0;
			}
			return deps.installChromium(values["with-deps"] === true);
		}
		const parsed = parseCaptureArgs(argv);
		if (!parsed) {
			deps.out(CAPTURE_USAGE);
			return 0;
		}
		capture = parsed;
	} catch (error) {
		const endOfOptions = argv.indexOf("--");
		const flags = endOfOptions === -1 ? argv : argv.slice(0, endOfOptions);
		const message = error.message;
		if (flags.includes("--list") && flags.includes("--json")) deps.out(JSON.stringify({ error: message }));
		else deps.err(`${message}\n\n${CAPTURE_USAGE}`);
		return 2;
	}
	const { format, json, outDir } = capture;
	const options = {
		...capture.options,
		log: deps.out
	};
	let result;
	try {
		if (outDir === void 0) {
			const plan = await lists[format](options);
			if (json) deps.out(JSON.stringify(plan));
			else {
				for (const name of plan.screenshots) deps.out(displayLine(name));
				for (const id of plan.skipped) deps.err(`skipped ${displayLine(id)}`);
				for (const failure of plan.failed) deps.err(displayLine(`failed ${failure.name}: ${failure.error}`));
			}
			return plan.failed.length ? 1 : 0;
		}
		result = await deps.capture(format, {
			...options,
			outDir
		});
	} catch (error) {
		const message = error.message;
		if (json) deps.out(JSON.stringify({ error: message }));
		else deps.err(displayLine(`error: ${message}`));
		return 2;
	}
	const unstable = result.captured.filter((shot) => shot.unstable).length;
	deps.out(`Captured ${result.captured.length} screenshot(s) into ${outDir} (${unstable} unstable, ${result.skipped.length} stories skipped, ${result.failed.length} failed)`);
	if (result.cleanupWarning) deps.err(displayLine(`warning: ${result.cleanupWarning}`));
	for (const failure of result.failed) deps.err(displayLine(`failed ${failure.name}: ${failure.error}`));
	return result.failed.length ? 1 : 0;
}
// src/main.ts
process.exitCode = await runCaptureCli(process.argv.slice(2), {
	capture: (format, options) => storyRunners[format](options, async () => (await import("playwright")).chromium.launch()),
	installChromium: (withDeps) => {
		const require = createRequire(import.meta.url);
		const manifest = require.resolve("playwright/package.json");
		const { bin } = require(manifest);
		const args = [
			join(dirname(manifest), bin.playwright),
			"install",
			"--only-shell",
			"chromium"
		];
		if (withDeps) args.push("--with-deps");
		const result = spawnSync(process.execPath, args, { stdio: "inherit" });
		if (result.error) throw result.error;
		return result.status ?? 1;
	},
	out: (line) => console.log(line),
	err: (line) => console.error(line)
});
export {};
