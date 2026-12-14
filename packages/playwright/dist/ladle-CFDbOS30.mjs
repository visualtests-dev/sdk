import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { chromium } from "@playwright/test";
import { z } from "zod";
import { arch, platform, release } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
// ../shared/src/billing.ts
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
z.object({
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
		message: z.string().nullable()
	}),
	/** Whether the Stripe customer portal (receipts, saved cards) can be opened: after the first purchase. */
	portal: z.boolean(),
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
z.object({ pack: z.string().min(1).max(100) });
z.object({ url: z.url() });
z.object({
	credits: z.number().int().positive().max(1e8),
	/** Why, for the ledger: a partner, a pilot, a goodwill credit. */
	reason: z.string().trim().min(3).max(500),
	/**
	* When the grant's credits expire: this many months from now (12 unless said, as a purchase's
	* do), or `"never"`, which has to be asked for.
	*/
	expires_after_months: z.union([z.number().int().min(1).max(120), z.literal("never")]).default(12)
});
z.object({
	org: z.object({
		id: z.string(),
		slug: z.string()
	}),
	entry: CreditEntrySchema,
	balance: z.number().int()
});
z.object({
	id: z.string().min(1),
	type: z.string().min(1),
	data: z.object({ object: z.record(z.string(), z.unknown()) })
});
z.object({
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
	/** The gzipped footer of a pack. 1,000 entries compress to a few tens of KB. */
	maxFooterBytes: 1048576,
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
const ScreenshotEntrySchema = z.object({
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
});
/**
* Where a pull request build's result goes on GitHub. `head_sha` is the pull request's head commit
* (`pull_request.head.sha` in the event), which the check run is posted on: on a `pull_request` run
* the rendered commit is the merge commit GitHub creates, which the pull request doesn't show.
*/
const GitHubContextSchema = z.object({
	head_sha: CommitShaSchema,
	pr: z.number().int().positive()
});
z.object({
	suite: SuiteSchema,
	allow_mass_removal: z.boolean().optional(),
	commit: CommitShaSchema,
	branch: BranchSchema,
	base_branch: BranchSchema.optional(),
	/** The pull request; `github.pr` sets it too. */
	pr: z.number().int().positive().optional(),
	/** First-parent ancestors of the rendered commit, nearest first. */
	ancestors: z.array(CommitShaSchema).max(LIMITS.maxAncestors).default([]),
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
}).refine((build) => build.rerun_of === void 0 || build.nonce !== void 0 && build.nonce !== build.rerun_of, {
	message: "rerun_of needs a nonce of this build's own, other than the one it names",
	path: ["rerun_of"]
});
z.object({ screenshots: z.array(ScreenshotEntrySchema).max(LIMITS.screenshotsPerBuild).refine((entries) => new Set(entries.map((entry) => entry.name)).size === entries.length, "names must be unique") });
z.object({
	version: z.literal(1),
	images: z.array(z.object({
		sha256: Sha256Schema,
		offset: z.number().int().nonnegative(),
		length: z.number().int().positive(),
		width: z.number().int().positive(),
		height: z.number().int().positive()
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
/** Where one image lives: a byte range in a pack. */
const LocationSchema = z.object({
	sha256: Sha256Schema,
	key: z.string(),
	offset: z.number().int().nonnegative(),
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
const ENTRY_STATUSES = [
	"unchanged",
	"changed",
	"added",
	"removed"
];
const ResultEntrySchema = z.object({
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
	/** The 32 largest changed regions, largest first. */
	regions: z.array(RegionSchema).optional(),
	/** The 1-bit change mask, at the head's size. Only for changed pairs. */
	mask: LocationSchema.optional(),
	/** The head's 400 px wide thumbnail. */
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
	decisions: z.array(ReviewDecisionSchema).min(1).max(MAX_DECISIONS_PER_REVIEW).refine((items) => new Set(items.map((item) => item.name)).size === items.length, "names must be unique"),
	/** Why, for the audit trail and the pull request comment. */
	note: z.string().min(1).max(500).optional(),
	/**
	* Audit labels the caller declares: where the decisions were made and by which client. Who
	* decided always comes from the credential; the MCP server sets these itself for its agents.
	*/
	via: z.enum(REVIEW_VIA).optional(),
	client: z.string().min(1).max(200).optional()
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
	z.object({ code: z.literal("no_ancestors_sent") }),
	z.object({
		code: z.literal("no_ancestor_builds"),
		ancestors_checked: z.number().int().positive()
	}),
	z.object({ code: z.literal("ancestors_too_old") })
]);
/** A build as the API returns it. */
const BuildSchema = z.object({
	id: z.string(),
	number: z.number().int().positive(),
	suite: z.string(),
	commit: z.string(),
	branch: z.string(),
	base_branch: z.string().nullable(),
	pr: z.number().int().positive().nullable(),
	/** The pull request's head commit, where its check run is; null without `github` at create. */
	head_sha: z.string().nullable(),
	status: z.enum(BUILD_STATUSES),
	/** Why a build failed, when it did. */
	error: z.string().nullable(),
	week: z.string(),
	reference_build_id: z.string().nullable(),
	/** Absent with a reference or when an older build recorded no reason. */
	reference_reason: ReferenceReasonSchema.optional(),
	shards: z.number().int().positive(),
	shards_registered: z.array(z.number().int().nonnegative()),
	shards_finalized: z.array(z.number().int().nonnegative()),
	/** A CI re-run's link to the previous attempt's build; null (or absent) for any other build. */
	rerun: RerunSchema.nullable().optional(),
	counts: CountsSchema,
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
/** An image the browser can load: a signed, cacheable URL. */
const ImageViewSchema = z.object({
	sha256: z.string(),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	url: z.string()
});
/** One results entry as the review UI sees it. */
const ScreenshotViewSchema = DecisionViewSchema.extend({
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
	/** The change mask and the head's thumbnail, as signed URLs like the images'. */
	mask_url: z.string().optional(),
	thumb_url: z.string().optional(),
	fingerprint: z.string().optional(),
	changed_pixels: z.number().int().nonnegative().optional(),
	changed_ratio: z.number().min(0).max(1).optional(),
	size_changed: z.boolean().optional(),
	error: z.string().optional()
});
const ScreenshotPageSchema = z.object({
	build: BuildSchema,
	/** False until the build has results; poll the build and ask again. */
	ready: z.boolean(),
	entries: z.array(ScreenshotViewSchema),
	next_cursor: z.string().nullable(),
	/** Entries that match the filter, across every page. */
	total: z.number().int().nonnegative(),
	/** When the image URLs stop working, in seconds since the epoch. */
	urls_expire_at: z.number().int().nullable()
});
const ReviewResultSchema = z.object({
	build: BuildSchema,
	decisions: z.array(DecisionViewSchema)
});
/** A pull request's latest build in one suite. */
const SuiteSummarySchema = z.object({
	suite: z.string(),
	build: BuildSchema,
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
const PullViewSchema = z.object({
	pr: z.number().int().positive(),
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
	* requested); null before the base branch has one. It may be older than `REFERENCE_MAX_AGE_WEEKS`,
	* when new builds no longer compare with it.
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
	builds: z.number().int().nonnegative(),
	screenshots: z.number().int().nonnegative(),
	changes: z.number().int().nonnegative()
});
/** A UTC calendar day, `YYYY-MM-DD`. */
const DaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const UsageDaySchema = UsageTotalsSchema.extend({ day: DaySchema });
z.object({
	org: z.object({
		id: z.string(),
		slug: z.string(),
		name: z.string()
	}),
	repositories: z.number().int().nonnegative(),
	/** This UTC calendar month so far; `start` is its first day. */
	month: UsageTotalsSchema.extend({ start: DaySchema }),
	all_time: UsageTotalsSchema,
	/** This month's screenshots against the free monthly allowance. */
	free: z.object({
		allowance: z.number().int().nonnegative(),
		used: z.number().int().nonnegative(),
		remaining: z.number().int().nonnegative(),
		over: z.number().int().nonnegative()
	}),
	/** Pull requests built in the last `INBOX_DAYS` whose latest build of some suite awaits review. */
	pulls_awaiting_review: z.number().int().nonnegative(),
	/** Slugs of repositories whose pull requests couldn't be read just now: not in `pulls_awaiting_review`. */
	unavailable_repositories: z.array(z.string()),
	/** The last `USAGE_SERIES_DAYS` UTC days, oldest first, today last; days without builds are zeros. */
	daily: z.array(UsageDaySchema)
});
/** One pull request in the organization's inbox. */
const OrgPullSchema = z.object({
	repo: z.object({
		id: z.string(),
		slug: z.string(),
		full_name: z.string()
	}),
	pr: z.number().int().positive(),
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
	progress: ReviewProgressSchema
});
z.object({
	pulls: z.array(OrgPullSchema),
	/** Pass as `cursor` for the next page; null on the last. */
	next_cursor: z.string().nullable(),
	/** Slugs of repositories whose pull requests couldn't be read just now: missing from this page. */
	unavailable_repositories: z.array(z.string())
});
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
	auto_accept_base_branch: z.boolean(),
	/**
	* Whether agents may approve or reject this suite's changes through MCP (`review_screenshots`).
	* Off by default; a person turns it on. Agents can always read.
	*/
	agent_reviews: z.boolean()
});
const SuiteSettingsPatchSchema = SuiteSettingsSchema.partial().strict();
/**
* One unit of diff work. With a base, the pair is compared; without one (an added screenshot),
* the head is only thumbnailed. `thumb` asks for the head's thumbnail, unless one is stored.
*/
const DiffPairSchema = z.object({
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
	/**
	* The build's ISO week, which named the packs a consumer wrote before images had objects of
	* their own. Read by nothing now; still sent, so a consumer from before reads new messages.
	*/
	week: z.string(),
	settings: DiffSettingsSchema.extend({ key: z.string() }),
	pairs: z.array(DiffPairSchema).min(1).max(25)
});
z.object({
	base_sha256: Sha256Schema.nullable(),
	head_sha256: Sha256Schema,
	outcome: z.enum([
		"unchanged",
		"changed",
		"error"
	]),
	changed_pixels: z.number().int().nonnegative(),
	changed_ratio: z.number().min(0).max(1),
	size_changed: z.boolean(),
	regions: z.array(RegionSchema),
	fingerprint: z.string().nullable(),
	/** SHA-256 of the mask PNG, which the consumer stored with this message's results. */
	mask_sha256: Sha256Schema.nullable(),
	error: z.string().nullable()
});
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
	role: z.enum(["owner", "admin"])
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
	free_allowance: z.enum(FREE_ALLOWANCE_STATES)
});
z.union([z.object({ org: OrgSlugSchema }), z.object({ new_org: z.object({
	slug: OrgSlugSchema,
	name: z.string().trim().min(1).max(100)
}) })]);
z.object({
	installation: InstallationViewSchema,
	/** `claimed` the first time an account, installation and organization link; otherwise `unavailable`. */
	free_allowance: z.enum(["claimed", "unavailable"])
});
z.record(z.string(), z.unknown());
z.object({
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
z.object({ repositories: z.array(z.object({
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
	/** Context around a region's box when cropping to it, in pixels. */
	regionPad: 48,
	/** Images in one MCP tool result. */
	imagesPerCall: 3
};
/** One rendered PNG, base64 in JSON so the same contract serves MCP over HTTP and stdio. */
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
const buildId = {
	schema: z.string().regex(/^b_[0-9a-f]{32}$/, "a build id: b_ and 32 hex digits"),
	description: "The build's id, `b_` and 32 hex digits.",
	invalid: {
		code: "build_not_found",
		message: (raw) => `no build ${raw} in this repository`
	}
};
z.string().regex(/^(0|[1-9][0-9]{0,2})$/).transform(Number);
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
z.object({ ok: z.literal(true) });
const BuildListSchema = z.array(BuildSchema);
z.object({ 
/** The SHA-256 of every image the repository doesn't hold (docs/retention.md): upload these. */
missing: z.array(Sha256Schema) });
z.object({
	/** False when every image in the pack was already stored (a retry). */
	stored: z.boolean(),
	images: z.number().int().positive()
});
z.object({
	build: BuildSchema,
	/**
	* The page the build is reviewed on: its pull request's, or the build's own. Optional because
	* services from before it was added don't send it.
	*/
	review_url: z.url().optional()
});
z.object({ signed_out: z.literal(true) });
const RoleSchema = z.enum([
	"viewer",
	"member",
	"admin",
	"owner"
]);
const BillingKindSchema = z.enum(["self_serve", "enterprise"]);
z.object({
	user: z.object({
		id: z.string(),
		login: z.string(),
		email: z.string().nullable(),
		name: z.string().nullable(),
		github_user_id: z.string().nullable(),
		workos_user_id: z.string().nullable()
	}),
	organizations: z.array(z.object({
		id: z.string(),
		slug: z.string(),
		name: z.string(),
		billing: BillingKindSchema,
		/** The WorkOS organization holding this organization's SSO connections. */
		workos_org_id: z.string().nullable(),
		role: RoleSchema,
		repositories: z.array(z.object({
			id: z.string(),
			slug: z.string(),
			full_name: z.string(),
			enabled: z.boolean()
		}))
	}))
});
z.object({
	billing: BillingKindSchema,
	/** The WorkOS organization holding this organization's SSO connections; null unlinks it. */
	workos_org_id: z.string().regex(/^org_[0-9A-Za-z]{1,64}$/).nullable().optional()
});
z.object({
	id: z.string(),
	slug: z.string(),
	billing: BillingKindSchema,
	workos_org_id: z.string().nullable()
});
z.object({ 
/** True approves the organization for early access; false withdraws it. */
approved: z.boolean() });
z.object({
	id: z.string(),
	slug: z.string(),
	approved: z.boolean(),
	/** When it was first approved (ISO 8601); null when it isn't. */
	approved_at: z.string().nullable()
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
z.object({
	org: z.string().regex(/^[a-z0-9-]{1,40}$/),
	/** "owner/name", as GitHub would report it. */
	repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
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
z.object({
	org_id: z.string(),
	repo_id: z.string(),
	github_repository_id: z.string(),
	/** The only place the token's secret ever appears. */
	token: z.string()
});
z.object({
	repositories: z.number().int().nonnegative(),
	objects: z.number().int().nonnegative()
});
const buildsList = {
	id: "builds.list",
	method: "GET",
	path: "/v1/builds",
	summary: "Builds, newest first.",
	access: "credential",
	query: {
		suite: queryString("Only this suite."),
		branch: queryString("Only this branch."),
		before: lenientInteger("Only builds numbered below this, for paging.", (n) => n > 0),
		limit: lenientInteger("At most this many (1 to 100, default 20).", () => true)
	},
	response: BuildListSchema,
	status: [200],
	errors: []
};
const buildsGet = {
	id: "builds.get",
	method: "GET",
	path: "/v1/builds/{id}",
	summary: "One build.",
	access: "credential",
	params: { id: buildId },
	response: BuildSchema,
	status: [200],
	errors: []
};
const buildsResults = {
	id: "builds.results",
	method: "GET",
	path: "/v1/builds/{id}/results",
	summary: "Every screenshot of a completed build and how it compares with the reference.",
	access: "credential",
	params: { id: buildId },
	response: ResultsSchema,
	status: [200],
	errors: ["results_not_ready"]
};
const MAX_SCREENSHOT_PAGE = 1e3;
const buildsScreenshots = {
	id: "builds.screenshots",
	method: "GET",
	path: "/v1/builds/{id}/screenshots",
	summary: "A page of a build's screenshots for review: results entries, their decisions and signed image URLs. Not ready (`ready: false`) until the build has results.",
	access: "credential",
	params: { id: buildId },
	query: {
		cursor: queryString("The `next_cursor` of the previous page."),
		limit: {
			schema: z.string().regex(/^[1-9][0-9]{0,3}$/).transform(Number).pipe(z.number().max(MAX_SCREENSHOT_PAGE)).optional(),
			description: `Entries per page, 1 to ${MAX_SCREENSHOT_PAGE} (default 200).`,
			invalid: {
				code: "bad_limit",
				message: () => `limit must be 1 to ${MAX_SCREENSHOT_PAGE}`
			}
		},
		status: {
			schema: z.string().transform((raw) => raw.split(",")).pipe(z.array(z.enum(ENTRY_STATUSES))).optional(),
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
		name: queryString("Only the screenshot with this name (a page of at most one entry).")
	},
	response: ScreenshotPageSchema,
	status: [200],
	errors: ["images_unavailable"]
};
const buildsReview = {
	id: "builds.review",
	method: "POST",
	path: "/v1/builds/{id}/review",
	summary: "Approve, reject or clear (null) decisions on a build's changes, in one batch.",
	access: "review",
	params: { id: buildId },
	body: ReviewRequestSchema,
	response: ReviewResultSchema,
	status: [200],
	errors: [
		"stale_decision",
		"not_reviewable",
		"superseded",
		"agent_reviews_off"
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
	path: "/v1/session",
	summary: "Who this credential is, for the UI: its organization and repository by name, and its scopes.",
	access: "credential",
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
	response: z.array(PullViewSchema),
	status: [200],
	errors: []
};
const baselinesList = {
	id: "baselines.list",
	method: "GET",
	path: "/v1/baselines",
	summary: "Each suite's base branch: the build pull requests compare with, and its newest builds.",
	access: "credential",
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
const suitesSettingsGet = {
	id: "suites.settings.get",
	method: "GET",
	path: "/v1/suites/{suite}/settings",
	summary: "A suite's comparison settings: the defaults until someone changes them.",
	access: "credential",
	params: { suite },
	response: SuiteSettingsSchema,
	status: [200],
	errors: []
};
const suitesSettingsPut = {
	id: "suites.settings.put",
	method: "PUT",
	path: "/v1/suites/{suite}/settings",
	summary: "Change some of a suite's comparison settings. New builds use them; builds already created keep theirs. A person must own or administer the organization; only a person changes agent_reviews, never a token or an agent.",
	access: "review",
	params: { suite },
	body: SuiteSettingsPatchSchema,
	response: SuiteSettingsSchema,
	status: [200],
	errors: []
};
z.enum(["true", "false"]).optional().transform((value) => value === "true"), z.string().regex(/^(\d{1,15}):([\w-]{1,64}):([1-9]\d{0,9})$/).optional(), lenientInteger("Pull requests per page, 1 to 50 (default 20).", (n) => n >= 1 && n <= 50);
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
inRepository(buildsList, "repos.builds.list"), inRepository(buildsGet, "repos.builds.get"), inRepository(buildsResults, "repos.builds.results"), inRepository(buildsScreenshots, "repos.builds.screenshots"), inRepository(buildsReview, "repos.builds.review"), inRepository(buildsRender, "repos.builds.render"), inRepository(sessionGet, "repos.session.get"), inRepository(pullsList, "repos.pulls.list"), inRepository(pullsGet, "repos.pulls.get"), inRepository(baselinesList, "repos.baselines.list"), z.string(), inRepository(suitesSettingsGet, "repos.suites.settings.get"), inRepository(suitesSettingsPut, "repos.suites.settings.put");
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
const ScreenshotSidecarSchema = SidecarEntrySchema.extend({
	version: z.literal(2),
	/**
	* The screenshot's name. The Playwright fixture writes into Playwright's per-test output
	* folder, whose path isn't the name; without one, the name is the PNG's path.
	*/
	name: ScreenshotNameSchema.optional(),
	/** The PNG this describes; upload refuses a pair that doesn't match (an interrupted capture). */
	sha256: Sha256Schema.optional(),
	test: SidecarTestSchema.optional()
});
z.object({
	version: z.literal(1),
	screenshots: z.record(ScreenshotNameSchema, SidecarEntrySchema)
});
// src/rects.ts
/**
* Turn element boxes into ignore rectangles in image pixels: offset by the scroll position for a
* full-page capture, scaled by the device scale factor, rounded outwards so the whole element is
* covered, and clipped to the image. Boxes entirely outside the image are dropped.
*/
function toIgnoreRects(boxes, frame) {
	const rects = [];
	for (const box of boxes) {
		const offsetX = frame.fullPage ? frame.scrollX : 0;
		const offsetY = frame.fullPage ? frame.scrollY : 0;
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
// src/sidecar.ts
/** The sidecar beside a screenshot: `<outDir>/<name>.png.visualtests.json`. */
function sidecarPath(outDir, name) {
	return join(outDir, `${name}.png${SIDECAR_SUFFIX}`);
}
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
async function writeScreenshot(outDir, name, bytes, entry, test) {
	const png = join(outDir, `${name}.png`);
	const sidecar = sidecarPath(outDir, name);
	await mkdir(dirname(png), { recursive: true });
	await clearCaseVariants(outDir, name, test);
	const tag = `${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	const pngTemp = `${png}.${tag}`;
	const sidecarTemp = `${sidecar}.${tag}`;
	const content = {
		version: 2,
		name,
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
	return png;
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
/** A sidecar's contents, or undefined when it's missing or isn't one. */
async function readSidecarFile(path) {
	try {
		return ScreenshotSidecarSchema.parse(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return;
	}
}
// src/agent.ts
/** Animations, transitions and the caret off; scrolling instant. */
const STABILIZE_CSS = `
*, *::before, *::after {
	animation-delay: 0s !important;
	animation-duration: 0s !important;
	animation-iteration-count: 1 !important;
	transition: none !important;
	caret-color: transparent !important;
	scroll-behavior: auto !important;
}
`;
/**
* Resolves once web fonts are loaded and every image has loaded (or failed). Lazy images are made
* eager first, or a full-page capture would wait for images that never load off-screen.
*/
const WAIT_FOR_ASSETS = `(async () => {
	await document.fonts.ready;
	const images = Array.from(document.images);
	for (const image of images) if (image.loading === "lazy") image.loading = "eager";
	await Promise.all(images.map((image) => image.complete
		? Promise.resolve()
		: new Promise((resolve) => {
			image.addEventListener("load", resolve, { once: true });
			image.addEventListener("error", resolve, { once: true });
		})));
	await Promise.all(images.map((image) => image.decode ? image.decode().catch(() => {}) : undefined));
	return true;
})()`;
/** `[scrollWidth, scrollHeight, innerWidth, innerHeight, devicePixelRatio, scrollX, scrollY]`. */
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
*   started would never deliver.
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
	function MessageChannel() {
		const channel = new Native();
		watch(channel.port1, channel.port2);
		watch(channel.port2, channel.port1);
		return channel;
	}
	MessageChannel.prototype = Native.prototype;
	window.MessageChannel = MessageChannel;
})();`;
/** The first error `WATCH_PAGE` recorded, uncaught ones first, or "". */
const FIRST_ERROR = `(window.__visualtestsUncaught || [])[0] || (window.__visualtestsErrors || [])[0] || ""`;
// src/stabilize.ts
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
* Get a page ready for a deterministic screenshot: animations, transitions and the caret off;
* the network idle; fonts and images loaded; and the layout the same size twice in a row.
* Waits that time out don't fail the capture: the result says which, and the double capture
* catches what they missed.
*/
async function stabilize(page, options = {}) {
	await page.addStyleTag({ content: STABILIZE_CSS });
	const networkIdle = await page.waitForLoadState("networkidle", { timeout: options.networkIdleTimeout ?? 5e3 }).then(() => true).catch(() => false);
	const assetsLoaded = await within(page.evaluate(WAIT_FOR_ASSETS), options.assetTimeout ?? 1e4);
	let previous = "";
	let layoutSettled = false;
	for (let check = 0; check < (options.layoutChecks ?? 20); check++) {
		const [width, height] = await geometry(page);
		const size = `${width}x${height}`;
		if (size === previous) {
			layoutSettled = true;
			break;
		}
		previous = size;
		await sleep(options.layoutInterval ?? 50);
	}
	return {
		networkIdle,
		assetsLoaded,
		layoutSettled
	};
}
function geometry(page) {
	return page.evaluate(PAGE_GEOMETRY);
}
/** Whether `promise` resolves within `ms`; it rejecting (the page closed, say) still throws. */
async function within(promise, ms) {
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(false), ms);
	});
	try {
		return await Promise.race([promise.then(() => true), timeout]);
	} finally {
		clearTimeout(timer);
	}
}
const FROZEN_TIME = "2026-01-01T00:00:00Z";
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
// src/screenshot.ts
/** Characters Windows doesn't allow in a file name; `/` separates folders everywhere. */
const NOT_ON_WINDOWS = /[:*?<>|\\"]/;
/**
* Take a deterministic screenshot: stabilise the page, turn `mask` and `ignore` elements into
* ignore rectangles, capture twice to detect instability, and write `<outDir>/<name>.png` plus
* its sidecar `<outDir>/<name>.png.visualtests.json`, which `visualtests upload <outDir>` reads.
*/
async function screenshot(page, name, options = {}) {
	if (!ScreenshotNameSchema.safeParse(name).success || name.split("/").some((part) => part === "." || part === "..")) throw new Error(`invalid screenshot name ${JSON.stringify(name)}: use printable path segments like "pages/home"`);
	const bad = NOT_ON_WINDOWS.exec(name)?.[0];
	if (bad !== void 0) throw new Error(`invalid screenshot name ${JSON.stringify(name)}: ${JSON.stringify(bad)} can't be in a file name on Windows (nor can : * ? < > | \\ or ")`);
	const outDir = options.outDir ?? "visualtests";
	const fullPage = options.fullPage ?? false;
	const stabilized = await stabilize(page, options);
	const mask = (options.mask ?? []).map((target) => locate(page, target));
	const boxes = await boxesOf([...mask, ...(options.ignore ?? []).map((target) => locate(page, target))]);
	const [, , innerWidth, innerHeight, scale, scrollX, scrollY] = await geometry(page);
	const capture = () => page.screenshot({
		fullPage,
		animations: "disabled",
		caret: "hide",
		scale: "device",
		mask
	});
	const first = await capture();
	const bytes = options.checkStability === false ? first : await capture();
	const unstable = !sameBytes(first, bytes);
	const ihdr = new DataView(bytes.buffer, bytes.byteOffset + 16, 8);
	const width = ihdr.getUint32(0);
	const height = ihdr.getUint32(4);
	const ignore = toIgnoreRects(boxes, {
		fullPage,
		scrollX,
		scrollY,
		scale,
		width,
		height
	});
	if (ignore.length > LIMITS.ignoreRectsPerScreenshot) throw new Error(`${name}: ${ignore.length} ignore rectangles; the service accepts ${LIMITS.ignoreRectsPerScreenshot}. Mask a common parent instead`);
	const meta = {
		...await captureMeta(page, innerWidth, innerHeight, scale),
		...options.meta
	};
	return {
		name,
		path: await writeScreenshot(outDir, name, bytes, {
			ignore,
			meta,
			...unstable ? { unstable } : {}
		}, options.test),
		width,
		height,
		ignore,
		meta,
		unstable,
		stabilized
	};
}
function locate(page, target) {
	return typeof target === "string" ? page.locator(target) : target;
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
function sameBytes(a, b) {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
/**
* What the comparison shows next to a changed screenshot when it differs from the reference's:
* browser and version, viewport, device scale factor and OS.
*/
async function captureMeta(page, width, height, scale) {
	const browser = page.context().browser();
	return {
		browser: browser ? browser.browserType().name() : "unknown",
		browser_version: browser ? browser.version() : "unknown",
		viewport: `${width}x${height}`,
		device_scale_factor: scale,
		os: platform(),
		os_version: release(),
		arch: arch()
	};
}
// src/serve.ts
const TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".webp": "image/webp",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".webmanifest": "application/manifest+json"
};
/**
* Serve a static build (such as `ladle build`'s output) on a free port on 127.0.0.1. `/` serves
* `index.html`; anything outside the directory or missing is a 404.
*/
async function serveStatic(dir) {
	const root = resolve(dir);
	const server = createServer((request, response) => {
		respond(root, request, response);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address();
	return {
		url: `http://127.0.0.1:${port}/`,
		close: () => new Promise((done) => {
			server.closeAllConnections();
			server.close(() => done());
		})
	};
}
/** Answers one request; never rejects, so the server's listener can ignore its promise. */
async function respond(root, request, response) {
	try {
		const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
		const path = normalize(join(root, pathname.endsWith("/") ? `${pathname}index.html` : pathname));
		if (!path.startsWith(root + sep)) throw new Error("outside the build");
		const body = await readFile(path);
		response.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
		response.end(body);
	} catch {
		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
	}
}
// src/ladle.ts
const DEFAULT_VIEWPORTS = [{
	name: "desktop",
	width: 1280,
	height: 800
}, {
	name: "mobile",
	width: 390,
	height: 844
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
	viewports: z.array(z.union([z.string(), z.object({
		name: z.string().regex(/^[\w.-]+$/),
		width: z.number().int().positive(),
		height: z.number().int().positive(),
		deviceScaleFactor: z.number().positive().optional()
	})])).min(1).optional(),
	/** Selectors painted over and ignored by the comparison. */
	mask: z.array(z.string()).optional(),
	/** Selectors ignored by the comparison but left visible. */
	ignore: z.array(z.string()).optional(),
	/** A selector that must be present before capture, for stories that load something themselves. */
	waitFor: z.string().optional(),
	/** Capture the viewport only, rather than the whole page. */
	fullPage: z.boolean().optional()
}).strict();
const MetaJsonSchema = z.object({ stories: z.record(z.string(), z.object({ meta: z.record(z.string(), z.unknown()).optional() })) });
/**
* Capture every Ladle story at every viewport into `<outDir>/stories/<story id>/<viewport>.png`,
* with the same stabilisation as `screenshot`, each with its sidecar `<viewport>.png.visualtests.json`.
*
* A story that throws, renders nothing, can't be found or never finishes rendering is reported in
* `failed` with the reason; the other stories are still captured.
*/
async function captureLadle(options) {
	if (!options.url === !options.buildDir) throw new Error("give exactly one of `url` and `buildDir`");
	const log = options.log ?? (() => {});
	const browser = options.browser ?? await chromium.launch();
	let server = null;
	try {
		server = options.buildDir ? await serveStatic(options.buildDir) : null;
		const base = server?.url ?? options.url;
		const stories = await listStories(base);
		const viewports = options.viewports ?? DEFAULT_VIEWPORTS;
		const result = {
			captured: [],
			skipped: [],
			failed: []
		};
		const tasks = [];
		for (const story of stories) {
			if (!selected(story.id, options.include, options.exclude)) continue;
			const parsed = StoryOptionsSchema.safeParse(story.options);
			if (!parsed.success) {
				result.failed.push({
					name: `stories/${story.id}`,
					error: `invalid meta.visualtests: ${z.prettifyError(parsed.error)}`
				});
				continue;
			}
			if (parsed.data.skip) {
				result.skipped.push(story.id);
				continue;
			}
			const chosen = storyViewports(parsed.data, viewports);
			if (typeof chosen === "string") {
				result.failed.push({
					name: `stories/${story.id}`,
					error: chosen
				});
				continue;
			}
			for (const viewport of chosen) tasks.push({
				id: story.id,
				options: parsed.data,
				viewport
			});
		}
		log(`Capturing ${tasks.length} screenshot(s) of ${stories.length} stories`);
		await rm(join(options.outDir, "stories"), {
			recursive: true,
			force: true
		});
		await pool(tasks, options.concurrency ?? 4, async (task) => {
			const name = `stories/${task.id}/${task.viewport.name}`;
			try {
				const shot = await captureStory(browser, base, name, task.id, task.options, task.viewport, options);
				result.captured.push(shot);
				log(`${shot.unstable ? "unstable " : ""}${name}`);
			} catch (error) {
				result.failed.push({
					name,
					error: error.message
				});
				log(`failed ${name}: ${error.message}`);
			}
		});
		const byName = (a, b) => a.name < b.name ? -1 : 1;
		result.captured.sort(byName);
		result.failed.sort(byName);
		return result;
	} finally {
		if (!options.browser) await browser.close();
		await server?.close();
	}
}
/** The stories in a Ladle's `meta.json`, with their `meta.visualtests` options. */
async function listStories(url) {
	const metaUrl = new URL("meta.json", url);
	const response = await fetch(metaUrl);
	if (!response.ok) throw new Error(`${metaUrl}: ${response.status}; is this a Ladle?`);
	const parsed = MetaJsonSchema.safeParse(await response.json().catch(() => null));
	if (!parsed.success) throw new Error(`${metaUrl}: not a Ladle meta.json`);
	return Object.entries(parsed.data.stories).map(([id, story]) => ({
		id,
		options: story.meta?.visualtests ?? {}
	})).sort((a, b) => a.id < b.id ? -1 : 1);
}
/** Whether a story id passes the include and exclude patterns (`*` matches anything). */
function selected(id, include, exclude) {
	const matches = (pattern) => new RegExp(`^${pattern.split("*").map(escapeRegExp).join(".*")}$`).test(id);
	if (include?.length && !include.some(matches)) return false;
	return !exclude?.some(matches);
}
function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** The story's viewports, or an error naming the unknown one. */
function storyViewports(story, viewports) {
	if (!story.viewports) return [...viewports];
	const chosen = [];
	for (const wanted of story.viewports) {
		if (typeof wanted !== "string") {
			chosen.push(wanted);
			continue;
		}
		const found = viewports.find((viewport) => viewport.name === wanted);
		if (!found) return `unknown viewport "${wanted}" in meta.visualtests.viewports (known: ${viewports.map((v) => v.name).join(", ")})`;
		chosen.push(found);
	}
	return chosen;
}
async function captureStory(browser, base, name, id, story, viewport, options) {
	const context = await browser.newContext({
		viewport: {
			width: viewport.width,
			height: viewport.height
		},
		deviceScaleFactor: viewport.deviceScaleFactor ?? 1
	});
	try {
		const page = await context.newPage();
		await watchStoryPage(page);
		if (options.freeze !== false) await freeze(page, options.freeze);
		const url = new URL(base);
		url.searchParams.set("story", id);
		url.searchParams.set("mode", "preview");
		await page.goto(url.toString());
		await waitForStory(page, id, story.waitFor, options.timeout ?? 15e3);
		return await screenshot(page, name, {
			outDir: options.outDir,
			fullPage: story.fullPage ?? true,
			mask: story.mask,
			ignore: story.ignore,
			checkStability: options.checkStability,
			meta: {
				story: id,
				viewport_name: viewport.name
			}
		});
	} finally {
		await context.close();
	}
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
* nothing), and one that doesn't finish in time.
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
	} catch {
		const pending = waitFor ? `, or "${waitFor}" never appeared` : "";
		throw new Error(`story ${id} didn't finish rendering within ${timeout} ms${pending}${await because()}`);
	}
	if (state === "not-found") throw new Error(`Ladle has no story ${id}`);
	if (state === "threw") throw new Error(`story ${id} threw${await because()}`);
	if (!await page.evaluate("document.querySelector(\"#ladle-root\")?.childElementCount ?? 0")) {
		const reason = await because();
		throw new Error(reason ? `story ${id} threw${reason}` : `story ${id} rendered nothing`);
	}
}
/** Run `work` over `items`, at most `limit` at a time. */
async function pool(items, limit, work) {
	let next = 0;
	const worker = async () => {
		while (next < items.length) await work(items[next++]);
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}
export { sidecarPath as _, selected as a, watchStoryPage as c, screenshot as d, FROZEN_TIME as f, readSidecarFile as g, stabilize as h, listStories as i, serveStatic as l, geometry as m, StoryOptionsSchema as n, storyViewports as o, freeze as p, captureLadle as r, waitForStory as s, DEFAULT_VIEWPORTS as t, captureMeta as u, writeScreenshot as v, toIgnoreRects as y };
