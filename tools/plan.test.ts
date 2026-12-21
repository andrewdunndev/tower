import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { git, versionFlags } from "./git.ts";
import { plan, type Run, SQL } from "./plan.ts";
import { root } from "./stage.ts";

const OLD = "a".repeat(64);
const NEW = "b".repeat(64);
const ID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const NOTE = "---\ntitle: T\nkind: incident\nstart: 2026-01-01T00:00:00Z\n---\n";
const MIGRATIONS = ["0001_init.sql", "0002_more.sql"];

type Check = Record<string, unknown>;
const web = { id: "web", type: "http", name: "Web", url: "https://www.example.com/", contains: "ok" };
const job = { id: "job", type: "heartbeat", name: "Job", every: "1d", grace: "1h", token_sha256: OLD };

function put(dir: string, checks: Check[] = [web, job]) {
	const config = {
		name: "demo",
		title: "Demo",
		domain: "status.example.com",
		alert: { from: "tower@example.com", to: "oncall@example.com" },
		checks,
	};
	writeFileSync(join(dir, "tower.json"), `${JSON.stringify(config, null, "\t")}\n`);
}

function commit(dir: string, message: string): string {
	git(dir, "add", "-A");
	const who = ["-c", "user.name=Example", "-c", "user.email=dev@example.com", "-c", "commit.gpgsign=false"];
	const r = git(dir, ...who, "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", message);
	if (!r.ok) throw new Error(r.error);
	return git(dir, "rev-parse", "HEAD").out.trim();
}

const made: string[] = [];
const scratch = () => {
	const dir = mkdtempSync(join(tmpdir(), "tower-plan-"));
	made.push(dir);
	return dir;
};

function setup() {
	const repo = scratch();
	const instance = join(repo, "status");
	mkdirSync(join(instance, "notes"), { recursive: true });
	put(instance);
	git(repo, "init", "--quiet");
	const config = commit(repo, "config");
	const tower = scratch();
	mkdirSync(join(tower, "prober/migrations"), { recursive: true });
	for (const m of MIGRATIONS) writeFileSync(join(tower, "prober/migrations", m), "");
	git(tower, "init", "--quiet");
	return { repo, instance, config, tower, code: commit(tower, "tower one") };
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const version = (annotations: object | undefined, id = ID, created_on = "2026-01-02T03:04:05Z") => ({
	id,
	metadata: { created_on, source: "wrangler" },
	annotations,
});
const tagged = (config: string, code: string) => version({ "workers/tag": config, "workers/message": `tower ${code}` });

type State = { id: string; gone: string | null }[];
type Live = {
	view?: object;
	list?: object[];
	applied?: string[];
	state?: State;
	fail?: Partial<Record<string, { stdout?: string; stderr?: string }>>;
};
const calls: string[][] = [];

/** wrangler, answering from `live`; `fail` is keyed by subcommand, or by worker name. */
function wrangler(live: Live): Run {
	return (args) => {
		calls.push(args);
		const failure = live.fail?.[args.slice(0, 2).join(" ")] ?? live.fail?.[args[args.indexOf("--name") + 1]];
		if (failure) return { status: 1, stdout: "", stderr: "", ...failure };
		const answers: Record<string, unknown> = {
			"deployments status": { versions: [{ version_id: ID, percentage: 100 }] },
			"versions view": live.view,
			"versions list": live.list ?? [live.view],
			"d1 execute": [
				{ results: (live.applied ?? MIGRATIONS).map((name) => ({ name })), success: true },
				{ results: live.state ?? ["web", "job"].map((id) => ({ id, gone: null })), success: true },
			],
		};
		return { status: 0, stdout: JSON.stringify(answers[args.slice(0, 2).join(" ")]), stderr: "" };
	};
}
const offline: Run = () => {
	throw new Error("wrangler was called");
};

describe("versionFlags", () => {
	it("tags with the instance commit and names the tower commit", () => {
		const s = setup();
		expect(versionFlags(s.instance, s.tower)).toEqual(["--tag", s.config, "--message", `tower ${s.code}`]);
	});

	it("marks edits to deployed files, tracked, untracked or ignored, and nothing else", () => {
		const s = setup();
		writeFileSync(join(s.instance, "README.md"), "not deployed");
		writeFileSync(join(s.instance, "notes/.DS_Store"), "not deployed");
		expect(versionFlags(s.instance, s.tower)[1]).toBe(s.config);
		writeFileSync(join(s.repo, ".gitignore"), "theme.css\n");
		writeFileSync(join(s.instance, "theme.css"), ":root {}");
		expect(versionFlags(s.instance, s.tower)[1]).toBe(`${s.config}-dirty`);
		rmSync(join(s.instance, "theme.css"));
		put(s.instance, [web]);
		expect(versionFlags(s.instance, s.tower)[1]).toBe(`${s.config}-dirty`);
	});

	it("marks an untracked note when git is set not to show untracked files", () => {
		const s = setup();
		git(s.repo, "config", "status.showUntrackedFiles", "no");
		writeFileSync(join(s.instance, "notes/new.md"), NOTE);
		expect(versionFlags(s.instance, s.tower)[1]).toBe(`${s.config}-dirty`);
	});

	it("leaves the tag out for an instance outside git", () => {
		const s = setup();
		const outside = scratch();
		put(outside);
		expect(versionFlags(outside, s.tower)).toEqual(["--message", `tower ${s.code}`]);
	});
});

describe("plan against the live version", () => {
	it("says No changes when config, tower and D1 match what is live", () => {
		const s = setup();
		const { text, ok } = plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		expect(text).toBe(
			`Against demo-prober; demo-page: config ${s.config.slice(0, 12)}, tower ${s.code.slice(0, 12)}\n\nNo changes.\n`,
		);
		expect(ok).toBe(true);
	});

	it("prints the exact config diff, with token hashes masked", () => {
		const s = setup();
		put(s.instance, [
			{ ...web, contains: "fine" },
			{ ...job, token_sha256: NEW },
		]);
		commit(s.repo, "edit");
		const { text, ok } = plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		const body = text.split("\n").filter((l) => !l.startsWith("index "));
		expect(body).toEqual([
			`Against demo-prober; demo-page: config ${s.config.slice(0, 12)}, tower ${s.code.slice(0, 12)}`,
			"diff --git a/tower.json b/tower.json",
			"--- a/tower.json",
			"+++ b/tower.json",
			"@@ -12,7 +12,7 @@",
			' \t\t\t"type": "http",',
			' \t\t\t"name": "Web",',
			' \t\t\t"url": "https://www.example.com/",',
			'-\t\t\t"contains": "ok"',
			'+\t\t\t"contains": "fine"',
			" \t\t},",
			" \t\t{",
			' \t\t\t"id": "job",',
			"@@ -20,7 +20,7 @@",
			' \t\t\t"name": "Job",',
			' \t\t\t"every": "1d",',
			' \t\t\t"grace": "1h",',
			'-\t\t\t"token_sha256": "(changed)"',
			'+\t\t\t"token_sha256": "(changed)"',
			" \t\t}",
			" \t]",
			" }",
			"",
			"A deploy applies the changes above.",
			"",
		]);
		expect(ok).toBe(true);
	});

	it("never prints a hash on a context line either", () => {
		const s = setup();
		put(s.instance, [web, { ...job, grace: "2h" }]);
		commit(s.repo, "edit");
		const { text } = plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		expect(text).toContain(' \t\t\t"token_sha256": "(unchanged)"');
		expect(text).not.toContain(OLD);
	});

	it("lists tower commits added, and removed when the live tower is newer", () => {
		const s = setup();
		writeFileSync(join(s.tower, "a"), "");
		const next = commit(s.tower, "tower two");
		const up = plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower).text;
		expect(up).toMatch(/^ {2}> \w+ tower two$/m);
		expect(up).not.toContain("No changes");
		git(s.tower, "checkout", "--quiet", s.code);
		const down = plan(s.instance, wrangler({ view: tagged(s.config, next) }), undefined, s.tower).text;
		expect(down).toMatch(/^ {2}< \w+ tower two$/m);
		expect(down).not.toContain("No changes");
	});

	it("lists pending migrations, new check ids and removed ones", () => {
		const s = setup();
		const live = {
			view: tagged(s.config, s.code),
			applied: ["0001_init.sql"],
			state: [
				{ id: "web", gone: null },
				{ id: "edge", gone: null },
			],
		};
		const { text } = plan(s.instance, wrangler(live), undefined, s.tower);
		expect(text).toContain("D1: pending migration 0002_more.sql\n");
		expect(text).not.toContain("0001_init.sql");
		expect(text).toContain("D1: check job is new and starts with no history\n");
		expect(text).toContain("D1: check edge is removed; its history is deleted 7 days after the deploy\n");
		expect(text).not.toContain("No changes");
	});

	it("does not count an id the prober already marked as removed", () => {
		const s = setup();
		const state = ["web", "job", "edge"].map((id) => ({
			id,
			gone: id === "edge" ? String(Date.parse("2026-01-02T00:00:00Z")) : null,
		}));
		const { text } = plan(s.instance, wrangler({ view: tagged(s.config, s.code), state }), undefined, s.tower);
		expect(text).toContain("D1: check edge is already removed; its history is deleted on 2026-01-09\n\nNo changes.\n");
	});

	it("compares each Worker with its own version", () => {
		const s = setup();
		put(s.instance, [web]);
		const next = commit(s.repo, "drop job");
		const run = wrangler({});
		const split: Run = (args) =>
			args[1] === "view"
				? {
						status: 0,
						stderr: "",
						stdout: JSON.stringify(tagged(args.includes("demo-page") ? s.config : next, s.code)),
					}
				: run(args);
		const { text } = plan(s.instance, split, undefined, s.tower);
		expect(text).toContain(`Against demo-prober: config ${next.slice(0, 12)}`);
		expect(text).toContain(`Against demo-page: config ${s.config.slice(0, 12)}`);
		expect(text).toMatch(/^-\t\t\t"id": "job",$/m);
	});
});

describe("plan never says No changes when it cannot know", () => {
	const unsure = (r: { text: string }) => {
		expect(r.text).toContain("This plan is incomplete, for the reasons above.");
		expect(r.text).not.toContain("No changes");
	};

	it("an untagged live version: names its source and time and uses the newest tagged one", () => {
		const s = setup();
		const view = version({ "workers/triggered_by": "secret" });
		const list = [
			version({ "workers/tag": "v1.2.3" }, OTHER, "2026-01-01T12:00:00Z"),
			{ ...tagged(s.config, s.code), id: OTHER, metadata: { created_on: "2026-01-01T00:00:00Z" } },
			version({ "workers/tag": "f".repeat(40) }, OTHER, "2025-12-01T00:00:00Z"),
			view,
		];
		const r = plan(s.instance, wrangler({ view, list }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain(
			`demo-prober: the live version ${ID} has no commit tag (source: secret, created 2026-01-02T03:04:05Z), so what is live is not known.`,
		);
		expect(r.text).toContain(
			`Against demo-prober, newest tagged version, not the live one; demo-page, newest tagged version, not the live one: config ${s.config.slice(0, 12)}`,
		);
		expect(r.ok).toBe(true);
	});

	it("no tagged version at all: points at --from", () => {
		const s = setup();
		const r = plan(s.instance, wrangler({ view: version(undefined) }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain(
			"demo-page: none of its recent versions has one. Name the deployed commit with --from <commit>.",
		);
	});

	it("a live commit missing from the clone", () => {
		const s = setup();
		const gone = "c".repeat(40);
		for (const view of [tagged(gone, s.code), tagged(s.config, gone)]) {
			const r = plan(s.instance, wrangler({ view }), undefined, s.tower);
			unsure(r);
			expect(r.text).toContain(`commit ${gone} is not in this clone, so there is no diff.`);
			expect(r.ok).toBe(false);
		}
	});

	it("a dirty instance, even when its content equals what is live", () => {
		const s = setup();
		put(s.instance, [web]);
		commit(s.repo, "drop job");
		put(s.instance);
		const r = plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain("The instance has uncommitted edits");
		expect(r.text).not.toContain("diff --git");
	});

	it("an untracked or ignored note", () => {
		const s = setup();
		writeFileSync(join(s.repo, ".git/info/exclude"), "b.md\n");
		for (const f of ["a.md", "b.md"]) writeFileSync(join(s.instance, "notes", f), NOTE);
		const r = plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain("untracked, deployed as it is: notes/a.md\nuntracked, deployed as it is: notes/b.md\n");
	});

	it("a symlinked instance file, which it names", () => {
		for (const file of ["tower.json", "theme.css", "favicon.svg", "notes", "notes/a.md"]) {
			const s = setup();
			const target = join(scratch(), "target");
			writeFileSync(join(s.instance, "notes/a.md"), NOTE);
			for (const f of ["theme.css", "favicon.svg"]) writeFileSync(join(s.instance, f), "");
			renameSync(join(s.instance, file), target);
			symlinkSync(target, join(s.instance, file));
			const config = commit(s.repo, "link");
			const r = plan(s.instance, wrangler({ view: tagged(config, s.code) }), undefined, s.tower);
			unsure(r);
			expect(r.text.match(/^.* is a symlink:/gm)).toEqual([`${file} is a symlink:`]);
		}
	});

	it("a version deployed from a dirty tree", () => {
		const s = setup();
		const r = plan(s.instance, wrangler({ view: tagged(`${s.config}-dirty`, s.code) }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain("That deploy included uncommitted edits");
	});

	it("a dirty tower checkout", () => {
		const s = setup();
		writeFileSync(join(s.tower, "a"), "");
		const r = plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain("The tower checkout has uncommitted edits");
	});

	it("an instance outside git: still compares tower and D1", () => {
		const s = setup();
		const outside = scratch();
		put(outside, [web]);
		const view = version({ "workers/message": `tower ${s.code}` });
		const r = plan(outside, wrangler({ view }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain(`No config diff: ${outside} is not in a git checkout with a commit`);
		expect(r.text).toContain("D1: check job is removed; its history is deleted 7 days after the deploy");
		expect(r.ok).toBe(true);
	});

	it("an instance taken out of git after a tagged deploy", () => {
		const s = setup();
		const outside = scratch();
		put(outside);
		const r = plan(outside, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain("Keep the instance in git to get one.");
	});

	it("each failed Cloudflare read, in wrangler's words", () => {
		const s = setup();
		const view = tagged(s.config, s.code);
		const stderr =
			'\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mA request to the Cloudflare API failed.\u001b[0m\n\n  Authentication error [code: 10000]\n\n🪵  Logs were written to "/tmp/x.log"\n';
		for (const call of ["deployments status", "versions view", "versions list"]) {
			const seen = call === "versions list" ? version(undefined) : view;
			const r = plan(s.instance, wrangler({ view: seen, fail: { [call]: { stderr } } }), undefined, s.tower);
			unsure(r);
			expect(r.text).toContain(
				"demo-prober: could not read the live version: A request to the Cloudflare API failed. Authentication error [code: 10000]\n",
			);
			expect(r.ok).toBe(false);
		}
		const stdout = JSON.stringify({ error: { text: "D1 said no", notes: [{ text: "[code: 7500]" }] } });
		const r = plan(s.instance, wrangler({ view, fail: { "d1 execute": { stdout } } }), undefined, s.tower);
		unsure(r);
		expect(r.text).toContain("D1: could not read the database: D1 said no [code: 7500]\n");
		expect(r.ok).toBe(false);
	});

	it("output of another shape, or none", () => {
		const s = setup();
		for (const stdout of ["", "{}", "[]", '{"versions":[]}']) {
			const r = plan(s.instance, () => ({ status: 0, stdout, stderr: "" }), undefined, s.tower);
			unsure(r);
			expect(r.text).toContain("unexpected output from wrangler deployments status");
			expect(r.text).toContain("unexpected output from wrangler d1 execute");
			expect(r.ok).toBe(false);
		}
	});
});

describe("plan and credentials", () => {
	it("hides every credential in an error wrangler passes on", () => {
		const s = setup();
		vi.stubEnv("CLOUDFLARE_API_TOKEN", "short-token");
		const secret = "Zz9_".repeat(10);
		const stderr = `✘ [ERROR] bad short-token, Authorization: Bearer abc.def, from .env ${secret}`;
		const fail = {
			"deployments status": { stderr },
			"d1 execute": { stdout: JSON.stringify({ error: { text: stderr } }) },
		};
		const { text } = plan(s.instance, wrangler({ fail }), undefined, s.tower);
		expect(text).toContain("live version: bad (hidden), Authorization: Bearer (hidden) from .env (hidden)");
		for (const leak of ["short-token", "abc.def", secret]) expect(text).not.toContain(leak);
	});
});

describe("plan and control characters", () => {
	const raw = /[^\P{Cc}\n\t]/u;

	it("replaces them from every source, so a CR-only change still shows", () => {
		const s = setup();
		const text = readFileSync(join(s.instance, "tower.json"), "utf8");
		writeFileSync(join(s.instance, "tower.json"), text.replace('"Demo",', '"Demo"\r,'));
		commit(s.repo, "carriage return");
		writeFileSync(join(s.tower, "a"), "");
		commit(s.tower, "subject \u001b]0;title\u0007");
		const state = [{ id: "edge\u001b[2J\u009b", gone: null }];
		const { text: out } = plan(s.instance, wrangler({ view: tagged(s.config, s.code), state }), undefined, s.tower);
		expect(out).not.toMatch(raw);
		expect(out).toContain('+\t"title": "Demo"\ufffd,\n');
		expect(out).toContain("subject \ufffd]0;title\ufffd");
		expect(out).toContain("check edge\ufffd[2J\ufffd is removed");
		const stderr = "\u001b]52;c;eA==\u0007 failed";
		const failed = plan(s.instance, wrangler({ fail: { "deployments status": { stderr } } }), undefined, s.tower);
		expect(failed.text).toContain("\ufffd]52;c;eA==\ufffd failed");
		expect(failed.text).not.toMatch(raw);
	});

	it("replaces them in errors on the command line", () => {
		const s = setup();
		const cli = (...args: string[]) => spawnSync("node", [join(root, "tools/plan.ts"), ...args], { encoding: "utf8" });
		const flag = cli(s.instance, "--\u001b[2Jx");
		writeFileSync(join(s.instance, "tower.json"), "\u001b[2J");
		const config = cli(s.instance, "--from", "HEAD");
		for (const r of [flag, config]) {
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("\ufffd[2J");
			expect(r.stderr).not.toMatch(raw);
		}
	});
});

describe("plan, first deploy", () => {
	const stderr = "✘ [ERROR] A request failed.\n\n  This Worker does not exist on your account. [code: 10007]";

	it("says which Workers the deploy creates and leaves D1 alone", () => {
		const s = setup();
		const r = plan(s.instance, wrangler({ fail: { "deployments status": { stderr } } }), undefined, s.tower);
		expect(r.text).toBe(
			"demo-prober: not in this account yet; the deploy creates it.\ndemo-page: not in this account yet; the deploy creates it.\n\nD1: not read; the first deploy creates the database and applies every migration.\n\nA deploy applies the changes above.\n",
		);
		expect(r.ok).toBe(true);
	});

	it("still reads D1 when only another Worker is missing", () => {
		const s = setup();
		const live = { view: tagged(s.config, s.code), applied: [], fail: { "demo-page": { stderr } } };
		const { text } = plan(s.instance, wrangler(live), undefined, s.tower);
		expect(text).toContain("demo-page: not in this account yet");
		expect(text).toContain("D1: pending migration 0001_init.sql");
	});
});

describe("plan --from", () => {
	it("compares with named commits and never calls wrangler", () => {
		const s = setup();
		const same = plan(s.instance, offline, `${s.config}:${s.code}`, s.tower);
		expect(same.text).toContain("Cloudflare and D1 were not read.\n\nNo changes.\n");
		expect(same.ok).toBe(true);
		put(s.instance, [web]);
		commit(s.repo, "drop job");
		const r = plan(s.instance, offline, `HEAD~1:${s.code}`, s.tower);
		expect(r.text).toMatch(/^-\t\t\t"id": "job",$/m);
		expect(r.text).not.toContain("No changes");
	});

	it("does not say No changes without a tower commit, for an unknown commit or outside git", () => {
		const s = setup();
		const half = plan(s.instance, offline, s.config, s.tower);
		expect(half.text).toContain("tower: not compared.");
		const unknown = plan(s.instance, offline, `nope:${s.code}`, s.tower);
		expect(unknown.text).toContain("nope: no such commit in the clone");
		const outside = scratch();
		put(outside);
		const bare = plan(outside, offline, `${s.config}:${s.code}`, s.tower);
		expect(bare.text).toContain("No config diff:");
		for (const r of [half, unknown, bare]) expect(r.text).not.toContain("No changes");
		expect([half.ok, unknown.ok, bare.ok]).toEqual([true, false, false]);
	});

	it("fails on a name that is not one commit", () => {
		const s = setup();
		for (const from of ["^HEAD:HEAD", "HEAD:^HEAD"]) {
			const r = plan(s.instance, offline, from, s.tower);
			expect(r.text).toContain("^HEAD: no such commit in the clone");
			expect(r.text).not.toContain("No changes");
			expect(r.ok).toBe(false);
		}
	});

	it("runs from the command line with no credential and an empty home", () => {
		const s = setup();
		const env = { PATH: process.env.PATH, HOME: scratch() };
		const cli = (...args: string[]) =>
			spawnSync("node", [join(root, "tools/plan.ts"), ...args], { encoding: "utf8", env });
		const r = cli(s.instance, "--from", s.config);
		expect(r.stdout).toContain("Cloudflare and D1 were not read.");
		expect([r.status, r.stderr]).toEqual([0, ""]);
		expect(cli(s.instance, "--dry-run").status).toBe(1);
		writeFileSync(join(s.instance, "tower.json"), "{}");
		const bad = cli(s.instance, "--from", s.config);
		expect(bad.status).toBe(1);
		expect(bad.stderr).toContain("tower.json: name: required.");
	});
});

describe("plan only reads", () => {
	it("runs four wrangler commands and none that writes", () => {
		const s = setup();
		calls.length = 0;
		plan(s.instance, wrangler({ view: tagged(s.config, s.code) }), undefined, s.tower);
		plan(s.instance, wrangler({ view: version(undefined) }), undefined, s.tower);
		expect([...new Set(calls.map((c) => c.slice(0, 2).join(" ")))].sort()).toEqual([
			"d1 execute",
			"deployments status",
			"versions list",
			"versions view",
		]);
		for (const c of calls.filter((c) => c[0] === "d1")) {
			expect(c).toEqual(["d1", "execute", "demo", "--remote", "--command", SQL, "--json"]);
		}
	});

	it("sends D1 only SELECTs, which run on the real schema opened read-only", () => {
		const file = join(scratch(), "d1.sqlite");
		const db = new DatabaseSync(file);
		const dir = join(root, "prober/migrations");
		for (const m of readdirSync(dir).sort()) db.exec(readFileSync(join(dir, m), "utf8"));
		db.exec(`CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT);
			INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');
			INSERT INTO state ("check", avail, degraded, fails, passes, since, slot) VALUES ('web', 1, 0, 0, 0, 0, 0), ('edge', 1, 0, 0, 0, 0, 0);
			INSERT INTO meta (key, value) VALUES ('gone:edge', '1000')`);
		db.close();
		const ro = new DatabaseSync(file, { readOnly: true });
		const [migrations, state, ...rest] = SQL.split("; ");
		expect(rest).toEqual([]);
		expect(ro.prepare(migrations).all()).toEqual([{ name: "0001_init.sql" }]);
		expect(ro.prepare(state).all()).toEqual(
			expect.arrayContaining([
				{ id: "web", gone: null },
				{ id: "edge", gone: "1000" },
			]),
		);
		ro.close();
	});
});
