import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { label, shared } from "../src/cause.ts";
import { type RunEnv, tick } from "../src/run.ts";
import { status } from "../src/status.ts";
import { all, MINUTE, mailbox, makeConfig, reset, T0 } from "./util.ts";

beforeEach(reset);

const DAY = 1440 * MINUTE;
const REFUSED = "proxy request failed, cannot connect to the specified address";
const iso = (t: number) => new Date(t).toISOString();
const site = (id: string, extra: object = {}) => ({
	id,
	type: "http",
	name: `${id}.example.com`,
	url: `https://${id}.example.com/`,
	expect_status: 200,
	...extra,
});
const beat = (id: string) => ({
	id,
	type: "heartbeat",
	name: `${id} job`,
	every: "1m",
	grace: "2m",
	token_sha256: "a".repeat(64),
});
const edge = { id: "edge", type: "tcp", name: "edge.example.com", host: "edge.example.com", port: 443 };

// Answers each site by its id: an HTTP status, or "timeout". Anything not named is up.
type Answers = Record<string, number | "timeout">;
const answer = (answers: Answers) =>
	(async (input: RequestInfo | URL) => {
		const a = answers[new URL(String(input)).hostname.split(".")[0]] ?? 200;
		if (a === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
		return new Response("", { status: a });
	}) as typeof fetch;
const connects = (up: boolean) =>
	(() => {
		if (!up) throw new Error(REFUSED);
		return { opened: Promise.resolve({}), close: async () => {} };
	}) as unknown as Parameters<typeof tick>[5];

function harness() {
	const { runEnv, box } = mailbox();
	const reads = { n: 0, failing: false };
	const DB = new Proxy(env.DB, {
		get(target, key) {
			if (key === "prepare")
				return (sql: string) => {
					if (/FROM state WHERE avail = 0/.test(sql)) {
						reads.n++;
						if (reads.failing) throw new Error("D1 is unavailable");
					}
					return target.prepare(sql);
				};
			const v = Reflect.get(target, key);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
	const run = (config: ReturnType<typeof makeConfig>, minute: number, answers: Answers = {}, tcp = true) => {
		reads.n = 0;
		const t = T0 + minute * MINUTE;
		return tick({ ...runEnv, DB } as RunEnv, config, t, t, answer(answers), connects(tcp));
	};
	const mails = () => box.subjects.map((s, i) => [s, box.bodies[i].replace(/\r\n/g, "\n")]);
	return { box, reads, run, mails };
}

describe("a host outage", () => {
	const sites = ["a", "b", "c", "d", "e"];
	const beats = ["w", "x", "y", "z"];
	const config = makeConfig(
		[...sites, "f", "g", "h", "i"].map((id) => site(id) as object).concat(edge, beats.map(beat)),
		{ digest: "12:04" },
	);
	const down = (code: number) => Object.fromEntries(sites.map((id) => [id, code]));
	const names = "a.example.com, b.example.com, c.example.com, d.example.com, e.example.com, edge.example.com";

	it("names one likely cause in both mails and the digest, and reads the down set once a drain", async () => {
		const { box, reads, run, mails } = harness();
		await run(config, 0);
		for (const m of [1, 2]) await run(config, m, down(521), false);
		expect(box.sends).toBe(0);
		expect(reads.n).toBe(0);

		await run(config, 3, down(521), false);
		const at = iso(T0 + 3 * MINUTE);
		expect(mails()).toEqual([
			[
				`DOWN: 6 checks, origin refused: ${names}`,
				[
					`Likely one cause: 6 checks, origin refused, down together since ${at}.`,
					"Look at what they share (host, proxy or firewall), not at each app. The other 8 checks are up.",
					"",
					...sites.map(
						(id) =>
							`${id}.example.com (https://${id}.example.com/): HTTP 521: the host is up but refused the connection. Detected ${at}.`,
					),
					`edge.example.com (edge.example.com:443): connect failed: ${REFUSED}. Detected ${at}.`,
					"",
				].join("\n"),
			],
		]);
		expect(reads.n).toBe(1);

		await run(config, 4, down(521), false);
		expect(mails().slice(1)).toEqual([
			[
				"DOWN: 4 checks: w job, x job, y job, z job",
				[
					`Likely one cause: 6 checks, origin refused, down together since ${at}: ${names}.`,
					"Look at what they share (host, proxy or firewall), not at each app. The other 4 checks are up.",
					"",
					...beats.map((id) => `${id} job: heartbeat missed its deadline. Detected ${iso(T0 + 4 * MINUTE)}.`),
					"",
				].join("\n"),
			],
			[
				"DIGEST: Example 2026-10-08: 10 need attention",
				[
					"Example - Thu Oct 8 - 10 need attention",
					"Times UTC.",
					"",
					"NEEDS ATTENTION",
					...sites.flatMap((id) => [
						`- DOWN: ${id}.example.com`,
						"  origin refused (HTTP 521) since Thu 12:03, with 5 others",
					]),
					"- DOWN: edge.example.com",
					"  origin refused (connect failed) since Thu 12:03, with 5",
					"  others",
					...beats.flatMap((id) => [`- DOWN: ${id} job`, "  heartbeat missed its deadline since Thu 12:04"]),
					"",
					"4/14 checks up - 0 relay keys fired and closed",
					"Mail: 2 sent, 0 dead",
					"",
				].join("\n"),
			],
		]);
		expect(reads.n).toBe(1);

		const open = JSON.stringify(await status(env.DB, config, T0 + 4 * MINUTE, null));
		expect(open).not.toMatch(/521|refused|connect failed|missed its deadline/);
	});

	it("keeps the cause of a check that has passed once and is not up yet", async () => {
		const { run, mails } = harness();
		await run(config, 0);
		for (const m of [1, 2, 3]) await run(config, m, down(521), false);
		await run(config, 4);
		const [, [, text], [, digest]] = mails();
		expect(text).toContain(`Likely one cause: 6 checks, origin refused, down together since`);
		expect(digest).toContain("- DOWN: a.example.com\n  origin refused (HTTP 521) since Thu 12:03, with 5 others\n");
		await run(config, 5);
		expect(await all(`SELECT avail, reason FROM state WHERE "check" = 'a'`)).toEqual([{ avail: 1, reason: null }]);
	});

	it("does not send the digest again when only the reason changed", async () => {
		const { box, run } = harness();
		await run(config, 0);
		for (const m of [1, 2, 3, 4]) await run(config, m, down(521), false);
		expect(box.sends).toBe(3);
		await run(config, 4 + DAY / MINUTE, down(522), false);
		expect(await all(`SELECT DISTINCT reason FROM state WHERE "check" = 'a'`)).toEqual([{ reason: "HTTP 522" }]);
		expect(box.sends).toBe(3);
		expect(await all("SELECT * FROM outbox")).toEqual([]);
	});

	it("still mails, without the context, when the down set cannot be read", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const { box, reads, run } = harness();
		reads.failing = true;
		await run(config, 0);
		for (const m of [1, 2, 3]) await run(config, m, down(521), false);
		expect(box.subjects).toEqual([`DOWN: 6 checks: ${names}`]);
		expect(box.bodies[0]).toMatch(/^a\.example\.com \(/);
		expect(await all("SELECT * FROM outbox")).toEqual([]);
		log.mockRestore();
	});
});

describe("a lone failure", () => {
	const config = makeConfig(
		["a", "b", "c", "d"].map((id) => site(id)),
		{ digest: "12:04" },
	);
	const fail = async (a: number | "timeout") => {
		const h = harness();
		await h.run(config, 0);
		for (const m of [1, 2, 3, 4]) await h.run(config, m, { a });
		return h.mails();
	};

	it("names the cause and says the rest are up, in the mail and the digest", async () => {
		expect(await fail(525)).toEqual([
			[
				"DOWN: a.example.com, origin TLS failed",
				[
					`a.example.com (https://a.example.com/) is down, detected ${iso(T0 + 3 * MINUTE)}.`,
					"Last failure: HTTP 525: TLS between Cloudflare and the origin failed.",
					"Only this check is down; the other 3 are up: look at this service, not the host.",
					`Up since ${iso(T0)}.`,
					"",
				].join("\n"),
			],
			[
				"DIGEST: Example 2026-10-08: 1 need attention",
				[
					"Example - Thu Oct 8 - 1 need attention",
					"Times UTC.",
					"",
					"NEEDS ATTENTION",
					"- DOWN: a.example.com",
					"  origin TLS failed (HTTP 525) since Thu 12:03",
					"",
					"3/4 checks up - 0 relay keys fired and closed",
					"Mail: 1 sent, 0 dead",
					"",
				].join("\n"),
			],
		]);
	});

	it("does not blame the route for a timeout only one check has", async () => {
		const [[subject, text], [, digest]] = await fail("timeout");
		expect(subject).toBe("DOWN: a.example.com, timeout");
		expect(text).toContain("Last failure: timeout: tunnel or network down, or the app hangs.\n");
		expect(digest).toContain("- DOWN: a.example.com\n  timeout since Thu 12:03\n");
	});

	it("gives no cause for a reason that names none", async () => {
		const [[subject, text], [, digest]] = await fail(500);
		expect(subject).toBe("DOWN: a.example.com");
		expect(text).toContain("Last failure: HTTP 500.\nOnly this check is down; the other 3 are up.\n");
		expect(digest).toContain("- DOWN: a.example.com\n  HTTP 500 since Thu 12:03\n");
	});
});

describe("checks that fell apart", () => {
	const quick = (id: string) => site(id, { down_after: 1 });
	const config = makeConfig(["a", "b", "c", "d"].map(quick));

	it("shares a cause at 10 minutes apart and not at 11", async () => {
		for (const [gap, alike] of [
			[10, true],
			[11, false],
		] as const) {
			await reset();
			const { run, mails } = harness();
			await run(config, 0);
			await run(config, 1, { a: 521 });
			await run(config, 1 + gap, { a: 521, b: 521 });
			const [subject, text] = mails()[1];
			expect(subject).toBe("DOWN: b.example.com, origin refused");
			expect(text.split("\n\n")[0]).toBe(
				alike
					? `Likely one cause: 2 checks, origin refused, down together since ${iso(T0 + MINUTE)}: a.example.com, b.example.com.\nLook at what they share (host, proxy or firewall), not at each app. The other 2 checks are up.`
					: `b.example.com (https://b.example.com/) is down, detected ${iso(T0 + 12 * MINUTE)}.\nLast failure: HTTP 521: the host is up but refused the connection.\nAlso down: a.example.com. The other 2 checks are up.\nUp since ${iso(T0)}.\n`,
			);
		}
	});

	it("does not share a cause between two different ones", async () => {
		const { run, mails } = harness();
		await run(config, 0);
		await run(config, 1, { a: 521, b: 525 });
		const [subject, text] = mails()[0];
		expect(subject).toBe("DOWN: 2 checks: a.example.com, b.example.com");
		expect(text.split("\n\n")[0]).toBe("The other 2 checks are up.");
	});

	it("counts and names the checks that share when others fell in the same mail", async () => {
		const { run, mails } = harness();
		await run(config, 0);
		await run(config, 1, { a: 500, b: "timeout", c: 522 });
		const [subject, text] = mails()[0];
		expect(subject).toBe("DOWN: 3 checks, 2 no route to origin: a.example.com, b.example.com, c.example.com");
		expect(text).toContain(`since ${iso(T0 + MINUTE)}: b.example.com, c.example.com.\n`);
		expect(text).toContain("The other check is up.\n");
	});

	it("reads the down set once for two addresses in one drain", async () => {
		const routed = makeConfig([quick("a"), { ...quick("b"), to: "b@example.com" }, quick("c")]);
		const { box, reads, run } = harness();
		await run(routed, 0);
		await run(routed, 1, { a: 521, b: 521 });
		expect(box.to).toEqual(["oncall@example.com", "b@example.com"]);
		expect(reads.n).toBe(1);
	});

	it("drops a down check that is no longer in the config", async () => {
		const { run, mails } = harness();
		await run(config, 0);
		await run(config, 1, { a: 521 });
		const without = makeConfig(["b", "c", "d"].map(quick), { digest: "12:02" });
		await run(without, 2, { b: 521 });
		expect(await all("SELECT avail FROM state WHERE \"check\" = 'a'")).toEqual([{ avail: 0 }]);
		const [, [subject, text], [, digest]] = mails();
		expect(subject).toBe("DOWN: b.example.com, origin refused");
		expect(text).toContain("Only this check is down; the other 2 are up");
		expect(digest).toContain("NEEDS ATTENTION\n- DOWN: b.example.com\n  origin refused (HTTP 521) since Thu 12:02\n\n");
		expect(digest).toContain("\n2/3 checks up");
	});

	it("measures the window from the first check, so a chain does not stretch it", () => {
		const fell = [0, 8, 16].map((m) => ({ id: `${m}`, name: `${m}`, reason: "HTTP 521", since: m * MINUTE }));
		expect(shared(fell).map((g) => g.checks.map((d) => d.id))).toEqual([["0", "8"]]);
	});
});

describe("checks routed to different addresses", () => {
	const quick = (id: string, extra: object = {}) => site(id, { down_after: 1, ...extra });
	const vault = quick("vault", { name: "Vault", public: false, to: "b@example.com" });
	const checks = [quick("a"), vault, quick("c"), quick("d")];
	const none = /vault/i;

	it("counts a private check in a shared cause without naming it to the other address", async () => {
		const { box, run, mails } = harness();
		const config = makeConfig(checks);
		await run(config, 0);
		await run(config, 1, { a: 521, c: 521, vault: 521 });
		const at = iso(T0 + MINUTE);
		expect(box.to).toEqual(["oncall@example.com", "b@example.com"]);
		const [[subject, text], [other, hers]] = mails();
		expect(subject).toBe("DOWN: 2 checks, origin refused: a.example.com, c.example.com");
		expect(text.split("\n\n")[0]).toBe(
			`Likely one cause: 3 checks, origin refused, down together since ${at}: a.example.com, c.example.com and 1 other.\nLook at what they share (host, proxy or firewall), not at each app. The other check is up.`,
		);
		expect(`${subject}${text}`).not.toMatch(none);
		expect(other).toBe("DOWN: Vault, origin refused");
		expect(hers).toContain(`since ${at}: Vault and 2 others.\n`);
		expect(`${other}${hers}`).not.toMatch(/[acd]\.example\.com/);
	});

	it("counts it beside an unrelated failure, and keeps its reason out", async () => {
		const { run, mails } = harness();
		const config = makeConfig([...checks, quick("e", { to: "b@example.com" })]);
		await run(config, 0);
		await run(config, 1, { vault: 521, e: 521 });
		await run(config, 2, { vault: 521, e: 521, a: 500 });
		const [subject, text] = mails()[1];
		expect(subject).toBe("DOWN: a.example.com");
		expect(text).toContain("Last failure: HTTP 500.\n2 other checks are down too. The other 2 checks are up.\n");
		expect(`${subject}${text}`).not.toMatch(/vault|e\.example\.com \(|521|refused/i);
	});

	it("counts it in the digest, which still sends only when the down checks change", async () => {
		const { box, run, mails } = harness();
		const config = makeConfig(checks, { digest: "12:02" });
		await run(config, 0);
		await run(config, 1, { a: 521, vault: 521 });
		await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('self:stuck:vault', ?1)`).bind(String(T0)).run();
		await env.DB.prepare(`UPDATE state SET slot = 9e15, last_conclusive = 0 WHERE "check" = 'vault'`).run();
		await run(config, 2, { a: 521 });
		const [subject, text] = mails()[2];
		expect(subject).toBe("DIGEST: Example 2026-10-08: 3 need attention");
		expect(text).toContain(
			"NEEDS ATTENTION\n- DOWN: a.example.com\n  origin refused (HTTP 521) since Thu 12:01, with 1 other\n- 1 other check is down\n- SELF-CHECK: results for 1 other check\n\n",
		);
		expect(text).not.toMatch(none);
		const [{ value }] = await all<{ value: string }>("SELECT value FROM meta WHERE key = 'digest_seen'");
		expect(JSON.parse(value)).toContain("L:DOWN: Vault");
		await run(config, 2 + DAY / MINUTE, { a: 521 });
		expect(box.sends).toBe(3);
	});
});

describe("label", () => {
	it("maps each reason to its cause and leaves the rest alone", () => {
		const labels: Record<string, string[]> = {
			"origin refused": ["HTTP 521", `connect failed: ${REFUSED}`],
			"origin TLS failed": ["HTTP 525", "HTTP 526"],
			"no route to origin": ["timeout", "HTTP 522", "HTTP 523", "HTTP 530"],
			"service behind the proxy down": ["HTTP 502"],
		};
		for (const [cause, reasons] of Object.entries(labels))
			for (const reason of reasons) expect(label(reason, true), reason).toBe(cause);
		for (const reason of [
			null,
			"heartbeat missed its deadline",
			"heartbeat reported failure",
			"HTTP 500",
			"HTTP 5210",
			"fetch failed: connect failed: x",
			"missing expected text",
		])
			expect(label(reason, true), String(reason)).toBeUndefined();
	});
});
