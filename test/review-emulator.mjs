// Small read-only fixture for exercising the CLI without a Visualtests account.
// Only the routes needed for PR 42 are served. No upstream requests or writes.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// A 2 x 2 solid PNG. Names from the API must never become local paths.
const data = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGOwCZjyH4QZYAwAR1QIfVBgty4AAAAASUVORK5CYII=";
const png = Buffer.from(data, "base64");
const sha256 = createHash("sha256").update(png).digest("hex");
const size = { width: 2, height: 2 };
const name = "Checkout/カード – primary";
const build = {
	id: `b_${"1".repeat(32)}`,
	number: 1,
	suite: "pages",
	commit: "a".repeat(40),
	branch: "checkout",
	base_branch: "main",
	pr: 42,
	head_sha: null,
	status: "changes_requested",
	error: null,
	reference_build_id: `b_${"2".repeat(32)}`,
	shards: 1,
	shards_registered: [0],
	shards_finalized: [0],
	counts: { added: 1, changed: 0, removed: 0, unchanged: 0 },
	review: { approved: 0, rejected: 0 },
	review_revision: 0,
	diffs_planned: 0,
	diffs_done: 0,
	created_at: 1,
	finalized_at: 2,
	completed_at: 3,
};
const session = {
	org: { id: "org_1", slug: "acme" },
	repo: { id: "repo_1", slug: "site", full_name: "acme/site" },
	scopes: [],
};
const pull = {
	pr: build.pr,
	commit: build.commit,
	branch: build.branch,
	updated_at: 3,
	suites: [{ suite: build.suite, build, history: [], latest_result_number: 1 }],
	progress: { to_review: 1, approved: 0, rejected: 0, undecided: 1 },
};
const repository = "/v1/repos/acme/site";
const buildPath = `${repository}/builds/${build.id}`;
const page = {
	build,
	ready: true,
	total: 1,
	next_cursor: null,
	decision_snapshot: "example-snapshot",
	items: [
		{
			name,
			status: "added",
			head: { ...size, sha256, url: `${buildPath}/images/${sha256}?name=${encodeURIComponent(name)}&layer=head` },
			base: null,
			ignore: [],
			decision: null,
			reason: null,
			source: null,
			decided_at: null,
			decided_by: null,
		},
	],
};
const render = {
	name,
	view: "head",
	mime_type: "image/png",
	data,
	bytes: png.length,
	...size,
	source: size,
	rect: null,
};

export async function startReviewEmulator() {
	const token = randomUUID();
	const server = createServer((req, res) => {
		const json = (value, status = 200) =>
			res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
		if (req.headers.authorization !== `Bearer ${token}`)
			return json({ error: { code: "unauthorized", message: "Missing test token" } }, 401);
		if (req.method !== "GET") return json({ error: { code: "forbidden", message: "This fixture is read-only" } }, 403);
		const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
		if (pathname === "/v1/credential-context") return json(session);
		if (pathname === `${repository}/pull-requests/42`) return json(pull);
		if (pathname === buildPath) return json(build);
		if (pathname === `${buildPath}/screenshots` && (!searchParams.has("name") || searchParams.get("name") === name))
			return json(page);
		if (
			pathname === `${buildPath}/screenshot-render` &&
			searchParams.get("name") === name &&
			searchParams.get("view") === "head"
		)
			return json(render);
		return json({ error: { code: "not_found", message: "No matching review fixture" } }, 404);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		env: { VISUALTESTS_API: `http://127.0.0.1:${server.address().port}`, VISUALTESTS_TOKEN: token },
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	};
}
