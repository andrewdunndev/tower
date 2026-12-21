import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { type Attention, compose, digestState, type Item, NONE } from "../src/mail.ts";
import { attention } from "../src/self.ts";
import { all, makeConfig, reset } from "./util.ts";

beforeEach(reset);

const z = (d: number, h: number, m: number) => Date.UTC(2026, 10, d, h, m);
const row = { check: "", at: z(28, 12, 0), key: "digest", kind: "digest", since: null, reason: null } as const;
const item = (title: string, first: number, last: number, n: number, open: boolean): Item => ({
	title,
	n,
	first,
	last,
	open,
});
const report = (items: Item[], extra: Partial<Attention> = {}): Attention => ({
	...NONE,
	items,
	need: items.filter((i) => i.open).length,
	up: 14,
	total: 14,
	closed: items.filter((i) => !i.open).length,
	sent: 24,
	...extra,
});
const render = (config: ReturnType<typeof makeConfig>, a: Attention) => compose(config, [row], a) as [string, string];

const detroit = makeConfig(undefined, { timezone: "America/Detroit", title: "Example status" });
const items = [
	item("host-a never-started/root/backup.timer failed", z(28, 3, 10), z(28, 11, 55), 1, true),
	item("host-b 79.15923326535332% used", z(27, 21, 55), z(28, 11, 55), 1, true),
	item("svc-x logged 109 warnings", z(27, 13, 30), z(28, 11, 55), 6, true),
	item("host-c mesh-cert.service failed", z(27, 18, 25), z(28, 0, 20), 3, false),
	item("host-a api-server unhealthy", z(27, 15, 20), z(27, 15, 20), 1, false),
	item("db-1 logged 51 warnings", z(27, 10, 0), z(27, 12, 0), 2, false),
	item("web-1 logged 191 warnings", z(27, 9, 0), z(27, 9, 0), 1, false),
	item("agent logged 122 warnings", z(27, 8, 0), z(27, 8, 0), 3, false),
];

describe("digest body", () => {
	const [subject, text] = render(detroit, report(items, { need: 3 }));
	const lines = text.split("\n");

	it("keeps the subject contract and counts open items", () => {
		expect(subject).toBe("DIGEST: Example status 2026-11-28: 3 need attention");
		expect(lines[0]).toBe("Example status - Sat Nov 28 - 3 need attention");
	});

	it("lists open items before closed ones, each in its own section, newest first", () => {
		const open = text.indexOf("NEEDS ATTENTION");
		const done = text.indexOf("RESOLVED SINCE LAST DIGEST");
		expect(open).toBeGreaterThan(-1);
		expect(done).toBeGreaterThan(open);
		const head = text.slice(open, done);
		expect(head.indexOf("backup.timer")).toBeLessThan(head.indexOf("host-b"));
		expect(head.indexOf("host-b")).toBeLessThan(head.indexOf("svc-x"));
		expect(text.slice(done)).not.toContain("backup.timer");
		expect(head).not.toContain("mesh-cert");
	});

	it("states the zone once and shows times as weekday and 24-hour clock in it", () => {
		expect(lines[1]).toBe("Times EST.");
		expect(text.match(/Times /g)).toHaveLength(1);
		expect(text).toContain("- host-a never-started/root/backup.timer failed\n  open since Fri 22:10\n");
		expect(text).toContain("  fired 6x, open since Fri 08:30\n");
		expect(text).toContain("- host-a api-server unhealthy, Fri 10:20\n");
		expect(text).toContain("  3x, Fri 13:25-19:20\n");
		expect(text).not.toMatch(/\d\dZ/);
	});

	it("rounds a percent in a title to a whole number", () => {
		expect(text).toContain("- host-b 79% used\n  open since Fri 16:55\n");
		expect(text).not.toContain("79.159");
	});

	it("keeps every line under 64 characters, wrapping a long title", () => {
		const long = item(`${"slow-service ".repeat(12)}${"x".repeat(80)}`, z(28, 3, 10), z(28, 3, 10), 1, true);
		const [, wrapped] = render(detroit, report([long, ...items]));
		for (const l of [...lines, ...wrapped.split("\n")]) expect(l.length).toBeLessThan(64);
		expect(wrapped).toContain("\n  slow-service");
	});

	it("folds closed warning items into one line, biggest first, and keeps open ones apart", () => {
		expect(text).toContain("- Warnings logged: web-1 191, agent 122 (3x), db-1 51 (2x)\n");
		expect(text.match(/logged \d+ warnings/g)).toEqual(["logged 109 warnings"]);
		expect(text).toContain("- svc-x logged 109 warnings\n");
	});

	it("lists a failed item and its failed-for twin once, and counts it once", () => {
		const twins = [
			item("host-a y.service failed: sudo systemctl status y", z(28, 3, 10), z(28, 4, 0), 4, true),
			item("host-a y.service failed for 2 hours", z(28, 5, 10), z(28, 11, 0), 1, true),
			item("host-b z.service failed", z(27, 13, 0), z(27, 15, 0), 1, false),
			item("host-b z.service failed for 2 hours: sudo systemctl status z", z(27, 14, 0), z(27, 16, 0), 2, false),
		];
		const [s, t] = render(detroit, report(twins));
		expect(s).toBe("DIGEST: Example status 2026-11-28: 1 need attention");
		expect(t).toContain("- host-a y.service failed for 2 hours\n  fired 4x, open since Fri 22:10\n");
		expect(t).toContain("- host-b z.service failed for 2 hours\n  2x, Fri 08:00-11:00\n");
		expect(t.match(/y\.service|z\.service/g)).toHaveLength(2);
		expect(t).not.toContain("sudo");
	});

	it("keeps a title with only a command after its colon", () => {
		const [, t] = render(detroit, report([item(" : sudo x", z(28, 3, 10), z(28, 3, 10), 1, true)]));
		expect(t).toContain("NEEDS ATTENTION\n- : sudo x\n  open since Fri 22:10\n");
	});

	it("keeps an open item apart from a closed twin", () => {
		const apart = [
			item("y.service failed", z(28, 3, 10), z(28, 3, 10), 1, false),
			item("y.service failed for 2 hours", z(28, 5, 10), z(28, 5, 10), 1, true),
		];
		const [, t] = render(detroit, report(apart));
		expect(t.match(/y\.service/g)).toHaveLength(2);
	});

	it("ends with the summary", () => {
		expect(text.endsWith("Mail: 24 sent, 0 dead\n")).toBe(true);
		expect(lines.at(-3)).toBe("14/14 checks up - 5 relay keys fired and closed");
	});

	it("defaults to UTC, so other instances read the same zone as before", () => {
		const [, utc] = render(makeConfig(undefined, { title: "Example status" }), report(items));
		expect(utc).toContain("Times UTC.\n");
		expect(utc).toContain("open since Sat 03:10\n");
	});

	it("says all up with no open sections when nothing needs attention", () => {
		const [s, t] = render(detroit, report(items.slice(3)));
		expect(s).toBe("DIGEST: Example status 2026-11-28: all up");
		expect(t).not.toContain("NEEDS ATTENTION");
		expect(t).toContain("RESOLVED SINCE LAST DIGEST");
	});
});

describe("digest identity", () => {
	const config = makeConfig([{ id: "web", type: "http", name: "Web", url: "https://www.example.com/" }], {
		relays: [
			{ id: "telemetry", name: "Telemetry", token_sha256: "a".repeat(64), digest_only: true, grace: "7d" },
			{ id: "other", name: "Other", token_sha256: "b".repeat(64), digest_only: true, grace: "7d" },
		],
	});
	const open = (relay: string, key: string, title: string) =>
		env.DB.prepare(`INSERT INTO relay_keys (relay, "key", title, since, seen) VALUES (?1, ?2, ?3, 1000, 1000)`)
			.bind(relay, key, title)
			.run();
	const fired = (relay: string, key: string, title: string, n: number) =>
		env.DB.prepare(
			`INSERT INTO relay_fired (relay, "key", title, n, first_at, last_at) VALUES (?1, ?2, ?3, ?4, 1000, 2000)`,
		)
			.bind(relay, key, title, n)
			.run();

	it("counts a key that is both open and in the tally once", async () => {
		await open("telemetry", "k1", "disk full");
		await fired("telemetry", "k1", "disk full", 2);
		const a = await attention(env.DB, config);
		expect(a.items).toHaveLength(1);
		expect(a.items[0]).toMatchObject({ n: 2, open: true });
		expect(a.need).toBe(1);
	});

	it("lists an open key whose tally was already sent, once, with its open time", async () => {
		await open("telemetry", "k1", "disk full");
		const a = await attention(env.DB, config);
		expect(a.items).toEqual([{ title: "disk full", n: 0, first: 1000, last: 1000, open: true, ref: "telemetry\0k1" }]);
		expect(a.need).toBe(1);
	});

	it("drops a title's command before clipping a long title", async () => {
		const held = `${"a".repeat(108)} full`;
		const gone = `${"b".repeat(108)} gone`;
		await open("telemetry", "k1", `${held}: sudo systemctl status y`);
		await fired("telemetry", "k2", `${gone}: sudo systemctl status z`, 1);
		const titles = (await attention(env.DB, config)).items.map((i) => i.title);
		expect(titles.sort()).toEqual([held, gone]);
	});

	it("keeps the same key on two relays as two items", async () => {
		await open("telemetry", "k1", "disk full");
		await open("other", "k1", "disk full");
		expect((await attention(env.DB, config)).need).toBe(2);
	});

	it("tells two different keys apart even when their titles read alike", async () => {
		await open("telemetry", "k1", "unit failed");
		await open("telemetry", "k2", "unit failed for 2 hours");
		expect((await all("SELECT count(*) AS n FROM relay_keys"))[0]).toEqual({ n: 2 });
		expect((await attention(env.DB, config)).need).toBe(2);
	});
});

describe("timezone", () => {
	it("rejects a name Intl does not know", () => {
		expect(() => makeConfig(undefined, { timezone: "Mars/Olympus" })).toThrow();
		expect(makeConfig(undefined, { timezone: "America/Detroit" }).timezone).toBe("America/Detroit");
		expect(makeConfig().timezone).toBe("UTC");
	});
});

describe("digest on change", () => {
	const seenOf = (a: Attention) => JSON.parse(digestState(a).seen) as string[];
	const open = (title: string, first: number, ref = title) => ({ ...item(title, first, first, 0, true), ref });

	it("sends the first digest, then not again while the same things need attention", () => {
		const a = report([open("Backup failed", z(26, 2, 0))], { lines: ["DOWN: Web"] });
		expect(digestState(a).send).toBe(true);
		const again = { ...a, seen: seenOf(a), sent: 99 };
		expect(digestState(again).send).toBe(false);
	});

	it("sends when something new opens, when a key closes and when a line clears", () => {
		const base = report([open("Backup failed", z(26, 2, 0))], { lines: ["DOWN: Web"] });
		const seen = seenOf(base);
		const opened = report([open("Backup failed", z(26, 2, 0)), open("Disk full", z(28, 1, 0))], {
			lines: ["DOWN: Web"],
			seen,
		});
		expect(digestState(opened).send).toBe(true);
		const closed = report([open("Backup failed", z(26, 2, 0)), item("Gone", z(27, 1, 0), z(27, 2, 0), 1, false)], {
			lines: ["DOWN: Web"],
			seen,
		});
		expect(digestState(closed).send).toBe(true);
		const cleared = report([open("Backup failed", z(26, 2, 0))], { seen });
		expect(digestState(cleared).send).toBe(true);
	});

	it("tells an open key by its ref, so a changed title is not new", () => {
		const a = report([open("12 failed deliveries", z(26, 2, 0), "relay\0k1")]);
		const b = report([open("14 failed deliveries", z(26, 2, 0), "relay\0k1")], { seen: seenOf(a) });
		expect(digestState(b).send).toBe(false);
	});

	it("lists new items first, then standing items each with its age in days", () => {
		const stale = open("Archive backup failed", z(26, 2, 0), "r\0old");
		const fresh = open("Disk full", z(28, 8, 0), "r\0new");
		const a = report([stale, fresh], { seen: ["I:r\0old"] });
		const [, text] = render(detroit, a);
		expect(text).toContain("NEEDS ATTENTION\nNEW\n- Disk full\n");
		expect(text.indexOf("Disk full")).toBeLessThan(text.indexOf("STANDING"));
		expect(text).toMatch(/STANDING\n- Archive backup failed\n {2}open since .*, day 3\n/);
		expect(text).not.toMatch(/Disk full\n.*day \d/);
	});

	it("adds no labels when everything is new or everything is standing", () => {
		const only = report([open("Disk full", z(28, 8, 0), "r\0new")]);
		expect(render(detroit, only)[1]).not.toMatch(/NEW|STANDING/);
		const standing = { ...only, seen: ["I:r\0new"] };
		expect(render(detroit, standing)[1]).not.toMatch(/NEW|STANDING/);
	});
});
