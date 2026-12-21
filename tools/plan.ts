import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { checkout, git, INSTANCE_FILES, parseRef } from "./git.ts";
import { load, root, StageError } from "./stage.ts";

// This tool only reads: wrangler runs through the four calls in `cloudflare`, and git through read commands.

export type Run = (args: string[]) => { status: number | null; stdout: string; stderr: string; error?: Error };
type Ref = NonNullable<ReturnType<typeof parseRef>>;
type Base = { source: string; config?: Ref; tower?: Ref };

const DAY_MS = 86_400_000;
// prober/src/run.ts marks a check id missing from the config with a `gone:<id>` meta row and deletes its history 7 days later.
export const SQL = `SELECT name FROM d1_migrations; SELECT "check" AS id, (SELECT value FROM meta WHERE key = 'gone:' || "check") AS gone FROM state`;

const deploymentShape = z.object({ versions: z.array(z.object({ version_id: z.guid() })).min(1) });
const versionShape = z.object({
	id: z.guid(),
	metadata: z.object({ created_on: z.string(), source: z.string().nullish() }),
	annotations: z.record(z.string(), z.unknown()).nullish(),
});
const d1Shape = z.tuple([
	z.object({ results: z.array(z.object({ name: z.string() })) }),
	z.object({ results: z.array(z.object({ id: z.string(), gone: z.coerce.number().nullable() })) }),
]);
type Version = z.output<typeof versionShape>;

class ReadError extends Error {}

/** Shows control characters instead of sending them to the terminal; replaced, not dropped, so a change made of them still shows. */
const printable = (text: string) => text.replace(/[^\P{Cc}\n\t]/gu, "\ufffd");

/** Instance files that are symlinks: a deploy reads the target, git records only the link. */
function symlinks(instance: string): string[] {
	const isLink = (file: string) =>
		lstatSync(join(instance, file), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
	const notes = existsSync(join(instance, "notes")) && !isLink("notes") ? readdirSync(join(instance, "notes")) : [];
	return [
		...["tower.json", "theme.css", "favicon.svg", "notes"],
		...notes.filter((f) => f.endsWith(".md")).map((f) => `notes/${f}`),
	].filter(isLink);
}

/** wrangler's own words for a failure, without colours, its log path or anything that could be a credential. */
function wranglerError(r: ReturnType<Run>): string {
	let text = r.error?.message ?? r.stderr;
	try {
		const { error } = JSON.parse(r.stdout);
		text = [error.text, ...(error.notes ?? []).map((n: { text: string }) => n.text)].join("\n");
	} catch {
		// Only `d1 execute --json` reports its error as JSON.
	}
	for (const [key, value] of Object.entries(process.env)) {
		if (value && value.length >= 8 && /TOKEN|KEY|SECRET|PASSWORD/i.test(key)) text = text.replaceAll(value, "(hidden)");
	}
	return text
		.replace(new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*m`, "g"), "")
		.replace(/Bearer\s+\S+/gi, "Bearer (hidden)")
		.replace(/[\w-]{37,}/g, "(hidden)")
		.split("\n")
		.map((l) => l.replace(/^\W*\[ERROR\]\s*/, "").trim())
		.filter((l) => l && !/Logs were written to|--temporary/.test(l))
		.join(" ")
		.slice(0, 500);
}

function cloudflare(run: Run) {
	function read<T extends z.ZodType>(shape: T, ...args: string[]): z.output<T> {
		const r = run([...args, "--json"]);
		if (r.status !== 0) throw new ReadError(wranglerError(r) || "wrangler failed without a message");
		try {
			return shape.parse(JSON.parse(r.stdout));
		} catch {
			throw new ReadError(`unexpected output from wrangler ${args.slice(0, 2).join(" ")}`);
		}
	}
	return {
		deployment: (worker: string) => read(deploymentShape, "deployments", "status", "--name", worker),
		version: (worker: string, id: string) => read(versionShape, "versions", "view", id, "--name", worker),
		versions: (worker: string) => read(z.array(versionShape), "versions", "list", "--name", worker),
		database: (name: string) => read(d1Shape, "d1", "execute", name, "--remote", "--command", SQL),
	};
}

const tagOf = (v: Version) => parseRef(v.annotations?.["workers/tag"]) ?? undefined;
const towerOf = (v: Version) => {
	const message = v.annotations?.["workers/message"];
	return (typeof message === "string" && parseRef(message.replace(/^tower /, ""))) || undefined;
};
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const short = (r: Ref) => r.commit.slice(0, 12);

/** Token hashes, and tokens pasted where a hash belongs, never print. */
const maskHashes = (line: string) => line.replace(/[0-9a-f]{64,}/gi, /^[+-]/.test(line) ? "(changed)" : "(unchanged)");

export function plan(instance: string, run: Run, from?: string, tower = root): { text: string; ok: boolean } {
	const { data } = load(instance).parsed;
	const lines: string[] = [];
	let changed = false;
	let certain = true;
	let ok = true;
	let fresh = false;
	const say = (line: string) => void lines.push(line);
	const change = (line: string) => {
		changed = true;
		say(line);
	};
	const doubt = (line: string) => {
		certain = false;
		say(line);
	};
	const fail = (line: string) => {
		ok = false;
		doubt(line);
	};

	const config = checkout(instance, INSTANCE_FILES);
	const code = checkout(tower);
	if ("error" in config) {
		(from === undefined ? doubt : fail)(
			`No config diff: ${instance} is not in a git checkout with a commit (${config.error}). Keep the instance in git to get one.`,
		);
	} else if (config.dirty) {
		doubt("The instance has uncommitted edits: the diff includes them, and a deploy now would be tagged -dirty.");
	}
	for (const file of symlinks(instance)) {
		doubt(
			`${file} is a symlink: a deploy reads its target, but git records only the link, so edits to it do not show.`,
		);
	}
	if ("error" in code) doubt(`No tower log: ${tower} is not in a git checkout with a commit (${code.error}).`);
	else if (code.dirty) doubt("The tower checkout has uncommitted edits, which a deploy now would include.");

	function live(worker: string): Base[] {
		try {
			return api.deployment(worker).versions.map(({ version_id }) => {
				const v = api.version(worker, version_id);
				const base = { source: worker, config: tagOf(v), tower: towerOf(v) };
				if (base.config) return base;
				const trigger = v.annotations?.["workers/triggered_by"] ?? v.metadata.source ?? "unknown";
				doubt(
					`${worker}: the live version ${v.id} has no commit tag (source: ${trigger}, created ${v.metadata.created_on}), so what is live is not known.`,
				);
				const last = api
					.versions(worker)
					.filter(tagOf)
					.sort((a, b) => b.metadata.created_on.localeCompare(a.metadata.created_on))[0];
				if (!last) {
					say(`${worker}: none of its recent versions has one. Name the deployed commit with --from <commit>.`);
					return base;
				}
				return {
					source: `${worker}, newest tagged version, not the live one`,
					config: tagOf(last),
					tower: base.tower ?? towerOf(last),
				};
			});
		} catch (e) {
			if (!(e instanceof ReadError)) throw e;
			if (/\[code: (10007|10090)\]/.test(e.message)) {
				if (worker === workers[0]) fresh = true;
				change(`${worker}: not in this account yet; the deploy creates it.`);
			} else fail(`${worker}: could not read the live version: ${e.message}`);
			return [];
		}
	}

	function named(rev: string): Base[] {
		const [configRev, towerRev] = rev.split(":");
		const resolve = (dir: string, r: string) => {
			const found = git(dir, "rev-parse", "--verify", "--quiet", "--end-of-options", `${r}^{commit}`);
			const commit = found.ok ? parseRef(found.out.trim()) : null;
			if (!commit) fail(`${r}: no such commit in the clone at ${dir}. Fetch it, or check the name.`);
			return commit ?? undefined;
		};
		if (!towerRev) doubt("tower: not compared. Name the deployed commit too: --from <commit>:<tower commit>.");
		return [
			{
				source: "--from",
				config: "error" in config ? undefined : resolve(instance, configRev),
				tower: towerRev && !("error" in code) ? resolve(tower, towerRev) : undefined,
			},
		];
	}

	const api = cloudflare(run);
	const workers = [`${data.name}-prober`, `${data.name}-page`, ...(data.outside ? [`${data.name}-outside`] : [])];
	const bases = new Map<string, Base>();
	for (const base of from === undefined ? workers.flatMap(live) : named(from)) {
		const key = JSON.stringify([base.config, base.tower]);
		const same = bases.get(key);
		bases.set(key, { ...base, source: same ? `${same.source}; ${base.source}` : base.source });
	}

	for (const base of bases.values()) {
		if (!base.config && !base.tower) continue;
		say("");
		say(
			`Against ${base.source}: config ${base.config ? short(base.config) : "unknown"}, tower ${base.tower ? short(base.tower) : "unknown"}`,
		);
		if (base.config?.dirty || base.tower?.dirty) {
			doubt("That deploy included uncommitted edits, which are in no commit: the diff may miss them.");
		}
		if (base.tower && !("error" in code)) towerLog(base.tower, code);
		else if (!base.tower && from === undefined) doubt("tower: that version does not name its tower commit.");
		if (base.config && !("error" in config)) configDiff(base.config);
	}

	function inClone(dir: string, what: string, r: Ref): boolean {
		if (git(dir, "cat-file", "-e", `${r.commit}^{commit}`).ok) return true;
		fail(
			`${what}: commit ${r.commit} is not in this clone, so there is no diff. Fetch it; if that does not help, it was deployed before it was pushed.`,
		);
		return false;
	}

	function towerLog(was: Ref, now: Ref) {
		if (was.commit === now.commit || !inClone(tower, "tower", was)) return;
		const log = git(tower, "log", "--no-color", "--format=%m %h %s", "--left-right", `${was.commit}...${now.commit}`);
		if (!log.ok) return fail(`tower: git log failed: ${log.error}`);
		change(`tower: ${short(was)} -> ${short(now)} (> added, < removed)`);
		for (const line of log.out.split("\n").filter(Boolean)) say(`  ${line}`);
	}

	function configDiff(was: Ref) {
		if (!inClone(instance, "config", was)) return;
		const diff = git(
			instance,
			...["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--relative", was.commit, "--", ...INSTANCE_FILES],
		);
		const untracked = git(instance, "ls-files", "--others", "--", ...INSTANCE_FILES);
		if (!diff.ok || !untracked.ok) return fail(`config: git diff failed: ${diff.error || untracked.error}`);
		if (diff.out) change(diff.out.trimEnd().split("\n").map(maskHashes).join("\n"));
		for (const file of untracked.out.split("\n").filter(Boolean)) change(`untracked, deployed as it is: ${file}`);
	}

	function database() {
		let rows: z.output<typeof d1Shape>;
		try {
			rows = api.database(data.name);
		} catch (e) {
			if (!(e instanceof ReadError)) throw e;
			return fail(`D1: could not read the database: ${e.message}`);
		}
		const [applied, state] = rows.map((r) => r.results) as [{ name: string }[], { id: string; gone: number | null }[]];
		const done = new Set(applied.map((m) => m.name));
		for (const file of readdirSync(join(tower, "prober/migrations")).sort()) {
			if (file.endsWith(".sql") && !done.has(file)) change(`D1: pending migration ${file}`);
		}
		const known = new Set(state.map((s) => s.id));
		const ids = new Set(data.checks.map((c) => c.id));
		for (const id of ids) if (!known.has(id)) change(`D1: check ${id} is new and starts with no history`);
		for (const { id, gone } of state) {
			if (ids.has(id)) continue;
			if (gone === null) change(`D1: check ${id} is removed; its history is deleted 7 days after the deploy`);
			else say(`D1: check ${id} is already removed; its history is deleted on ${day(gone + 7 * DAY_MS)}`);
		}
	}

	say("");
	if (from !== undefined) say("Cloudflare and D1 were not read.");
	else if (fresh) say("D1: not read; the first deploy creates the database and applies every migration.");
	else database();

	say("");
	if (changed) say("A deploy applies the changes above.");
	if (!certain) say("This plan is incomplete, for the reasons above.");
	else if (!changed) say("No changes.");
	return {
		text: printable(
			`${lines
				.join("\n")
				.replace(/\n{3,}/g, "\n\n")
				.trim()}\n`,
		),
		ok,
	};
}

const wrangler: Run = (args) =>
	spawnSync(join(root, "node_modules/.bin/wrangler"), args, {
		cwd: join(root, "prober"),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 60_000,
		env: { ...process.env, WRANGLER_LOG: "log", WRANGLER_LOG_SANITIZE: "true" },
	});

function main() {
	let instance: string | undefined;
	let from: string | undefined;
	try {
		const args = parseArgs({ allowPositionals: true, options: { from: { type: "string" } } });
		if (args.positionals.length === 1) [instance] = args.positionals;
		from = args.values.from;
	} catch (e) {
		console.error(printable((e as Error).message));
	}
	if (!instance) {
		console.error("usage: node tools/plan.ts <instance-dir> [--from <commit>[:<tower commit>]]");
		process.exit(1);
	}
	try {
		const { text, ok } = plan(instance, wrangler, from);
		process.stdout.write(text);
		process.exitCode = ok ? 0 : 1;
	} catch (e) {
		const error = e as Error;
		console.error(printable(e instanceof StageError ? e.message : (error.stack ?? error.message)));
		process.exit(1);
	}
}

if (import.meta.main) main();
