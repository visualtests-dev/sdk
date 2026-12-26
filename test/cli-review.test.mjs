// Also run against a clean tarball install by passing its CLI entry point.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { startReviewEmulator } from "./review-emulator.mjs";

const cli = process.argv[2]
	? resolve(process.argv[2])
	: join(import.meta.dirname, "../packages/cli/bin/visualtests.js");
const run = promisify(execFile);
await test("the emulator rejects missing credentials, unknown PRs and writes", async (t) => {
	const api = await startReviewEmulator();
	t.after(api.close);
	const { VISUALTESTS_API: origin, VISUALTESTS_TOKEN: token } = api.env;
	const headers = { authorization: `Bearer ${token}` };
	assert.equal((await fetch(`${origin}/v1/credential-context`)).status, 401);
	assert.equal((await fetch(`${origin}/v1/repos/acme/site/pull-requests/43`, { headers })).status, 404);
	assert.equal((await fetch(`${origin}/v1/repos/acme/site/pull-requests/42`, { method: "POST", headers })).status, 403);
});
await test("review files round-trip through a long Unicode path with spaces", async (t) => {
	const api = await startReviewEmulator();
	t.after(api.close);
	const root = await mkdtemp(join(tmpdir(), "visualtests review "));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, ...Array(8).fill("test review component directory"), "決済 – café");
	assert(dir.length > 260);
	const review = async (...args) => {
		const { stdout } = await run(process.execPath, [cli, "review", ...args, "--dir", dir, "--json"], {
			cwd: root,
			env: { ...api.env, CI: "true", SystemRoot: process.env.SystemRoot },
			timeout: 15000,
		});
		return JSON.parse(stdout);
	};
	const downloaded = await review("download", "42");
	assert.equal(downloaded.total, 1);
	assert.equal(downloaded.screenshots[0].name, "Checkout/カード – primary");
	assert.deepEqual((await readdir(dir)).sort(), [".gitignore", "001.png", "review.json"]);
	const image = join(dir, "001.png");
	const bytes = await readFile(image);
	const manifest = await readFile(join(dir, "review.json"), "utf8");
	assert(!manifest.includes(api.env.VISUALTESTS_TOKEN));
	assert.equal(JSON.parse(manifest).screenshots[0].png_sha256, createHash("sha256").update(bytes).digest("hex"));
	assert.equal((await review("show", "1")).file, image);
	// Exercise exclusive creation with a hard link and manifest replacement on refresh.
	const view = await review("show", "1", "--view", "head");
	assert.deepEqual(await readFile(view.file), bytes);
	await review("download", "42");
	assert.equal((await review("status")).pending, 1);
	await writeFile(image, "edited");
	await assert.rejects(review("show", "1"), /differs from the downloaded comparison/);
	assert.equal(await readFile(image, "utf8"), "edited");
});
