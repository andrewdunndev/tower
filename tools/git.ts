import { spawnSync } from "node:child_process";

/** What a deploy reads from an instance directory, as git pathspecs. */
export const INSTANCE_FILES = ["tower.json", ":(glob)notes/*.md", "theme.css", "favicon.svg"];

export function git(dir: string, ...args: string[]): { ok: boolean; out: string; error: string } {
	const r = spawnSync("git", ["-C", dir, ...args], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
	});
	const error = r.error?.message ?? r.stderr.trim().split("\n")[0];
	return { ok: r.status === 0, out: r.stdout ?? "", error };
}

export type Checkout = { commit: string; dirty: boolean } | { error: string };

/** The commit checked out at `dir`; dirty when `files`, or without them anything not ignored, differ from it. */
export function checkout(dir: string, files?: string[]): Checkout {
	const head = git(dir, "rev-parse", "--verify", "HEAD");
	if (!head.ok) return { error: head.error };
	const status = git(
		dir,
		"status",
		"--porcelain",
		"--untracked-files=all",
		...(files ? ["--ignored", "--", ...files] : []),
	);
	if (!status.ok) return { error: status.error };
	return { commit: head.out.trim(), dirty: status.out !== "" };
}

const ref = (c: { commit: string; dirty: boolean }) => (c.dirty ? `${c.commit}-dirty` : c.commit);

/** The `wrangler deploy` flags that record what a version was built from; plan.ts reads them back. */
export function versionFlags(instance: string, tower: string): string[] {
	const config = checkout(instance, INSTANCE_FILES);
	const code = checkout(tower);
	return [
		...("commit" in config ? ["--tag", ref(config)] : []),
		...("commit" in code ? ["--message", `tower ${ref(code)}`] : []),
	];
}

/** Reads a ref versionFlags wrote; null for anything else. */
export function parseRef(text: unknown): { commit: string; dirty: boolean } | null {
	const m = /^([0-9a-f]{40}|[0-9a-f]{64})(-dirty)?$/.exec(typeof text === "string" ? text : "");
	return m && { commit: m[1], dirty: m[2] !== undefined };
}
