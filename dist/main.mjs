import { parseArgs } from "node:util";
import { r as captureLadle } from "./ladle-DCpJ_CV6.mjs";
// src/cli.ts
const CAPTURE_USAGE = `Usage:
  visualtests-capture ladle <url|build dir> --out <dir> [options]

Captures every Ladle story at every viewport into <dir>/stories/<story id>/<viewport>.png, each
with a <viewport>.png.visualtests.json sidecar. Upload the directory with
\`visualtests upload <dir> --suite <name>\`.

  <url>                  a running Ladle (ladle serve / ladle preview)
  <build dir>            the output of \`ladle build\`, served locally for the capture

Options:
  --out <dir>            output directory (required); its stories/ folder is replaced
  --viewport <spec>      name=WIDTHxHEIGHT[@SCALE], repeatable
                         (default desktop=1280x800 and mobile=390x844)
  --include <pattern>    story ids to capture, * matches anything; repeatable
  --exclude <pattern>    story ids to leave out; repeatable
  --concurrency <n>      pages captured at once (default 4)
  --timeout <ms>         how long a story may take to render (default 15000)
  --no-stability-check   capture once instead of twice

Exit codes: 0 every story captured, 1 a story failed, 2 bad usage or error.
`;
/** `name=WIDTHxHEIGHT[@SCALE]`, e.g. `tablet=768x1024@2`. */
function parseViewport(spec) {
	const match = /^([\w.-]+)=(\d+)x(\d+)(?:@(\d+(?:\.\d+)?))?$/.exec(spec);
	if (!match) throw new Error(`bad --viewport ${JSON.stringify(spec)}: expected name=WIDTHxHEIGHT[@SCALE]`);
	const [, name, width, height, scale] = match;
	return {
		name,
		width: Number(width),
		height: Number(height),
		...scale ? { deviceScaleFactor: Number(scale) } : {}
	};
}
async function runCaptureCli(argv, deps) {
	let options;
	try {
		const { values, positionals } = parseArgs({
			args: [...argv],
			allowPositionals: true,
			options: {
				out: { type: "string" },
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
				concurrency: {
					type: "string",
					default: "4"
				},
				timeout: {
					type: "string",
					default: "15000"
				},
				"no-stability-check": { type: "boolean" },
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
		const [command, source] = positionals;
		if (command !== "ladle" || !source || !values.out) throw new Error("expected `ladle <url|build dir> --out <dir>`");
		const concurrency = Number(values.concurrency);
		const timeout = Number(values.timeout);
		if (!(concurrency >= 1) || !(timeout >= 1)) throw new Error("--concurrency and --timeout must be positive numbers");
		options = {
			.../^https?:\/\//.test(source) ? { url: source } : { buildDir: source },
			outDir: values.out,
			...values.viewport ? { viewports: values.viewport.map(parseViewport) } : {},
			include: values.include,
			exclude: values.exclude,
			concurrency,
			timeout,
			checkStability: !values["no-stability-check"],
			log: deps.out
		};
	} catch (error) {
		deps.err(`${error.message}\n\n${CAPTURE_USAGE}`);
		return 2;
	}
	let result;
	try {
		result = await deps.captureLadle(options);
	} catch (error) {
		deps.err(`error: ${error.message}`);
		return 2;
	}
	const unstable = result.captured.filter((shot) => shot.unstable).length;
	deps.out(`Captured ${result.captured.length} screenshot(s) into ${options.outDir} (${unstable} unstable, ${result.skipped.length} stories skipped, ${result.failed.length} failed)`);
	for (const failure of result.failed) deps.err(`failed ${failure.name}: ${failure.error}`);
	return result.failed.length ? 1 : 0;
}
// src/main.ts
process.exitCode = await runCaptureCli(process.argv.slice(2), {
	captureLadle,
	out: (line) => console.log(line),
	err: (line) => console.error(line)
});
export {};
