import type { connect } from "cloudflare:sockets";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tick } from "../../prober/src/run.ts";
import { status } from "../../prober/src/status.ts";
import { all, MINUTE, mailbox, makeConfig, reset, T0 } from "../../prober/test/util.ts";
import favicon from "../../test/fixture/favicon.svg?raw";
import example from "../../test/fixture/tower.json";
import { instanceSchema } from "../../tools/schema.ts";

// The page worker serves no assets under test, so read what the build wrote, keyed by the URL the page links.
const built = Object.fromEntries(
	Object.entries(
		import.meta.glob("../.cloudflare/output/v1/workers/default/assets/_astro/*.{css,svg}", {
			query: "?raw",
			import: "default",
			eager: true,
		}),
	).map(([path, text]) => [path.replace(/^.*\/assets/, ""), text as string]),
);

const pages = env as unknown as { PAGE: Fetcher; STUB: Fetcher };
const answer = (body: string) => pages.STUB.fetch("https://stub.test/", { method: "POST", body });
// The page caches 200s per origin, so each test gets its own host.
const get = (path: string, host: string) => pages.PAGE.fetch(`https://${host}.example.com${path}`);

describe("the built page", () => {
	it("answers 503 and says so when the prober is unavailable", async () => {
		await answer("");
		const res = await get("/", "unavailable");
		expect(res.status).toBe(503);
		expect(await res.text()).toContain("status unavailable");
		const health = await get("/healthz", "unavailable");
		expect(health.status).toBe(503);
		expect(await health.text()).toBe("unavailable");
		expect(health.headers.get("cache-control")).toBe("no-store");
		const api = await get("/api/status", "unavailable");
		expect(api.status).toBe(503);
		expect(await api.json()).toEqual({ error: "status unavailable" });
	});

	describe("with a healthy prober", () => {
		it("shows a note's text and none of its raw HTML, under a CSP", async () => {
			await reset();
			const config = { ...instanceSchema.parse(example), maintenance: [] };
			await answer(JSON.stringify(await status(env.DB, config, Date.parse("2026-09-10T00:00:00Z"), null)));
			const res = await get("/", "note");
			const body = await res.text();
			expect(res.status).toBe(200);
			expect(body).toContain("A bad release was rolled back.");
			expect(body).not.toContain("alert('note')");
			expect(body).not.toContain("onerror");
			expect(body).not.toMatch(/<script[^>]*>[^<]*alert/);
			expect(res.headers.get("content-security-policy")).toBeTruthy();
		});

		it("shows the instance title, header image and icon", async () => {
			await reset();
			const config = { ...instanceSchema.parse(example), maintenance: [] };
			await answer(JSON.stringify(await status(env.DB, config, Date.parse("2026-09-10T00:00:00Z"), null)));
			const body = await (await get("/", "look")).text();
			expect(body).toContain("<title>Example Status</title>");
			expect(body).toContain('<span class="mark">Example Status</span>');
			const icon = /<link rel="icon" href="([^"]+\.svg)"/.exec(body)?.[1];
			expect(icon).toBeTruthy();
			expect(body).toContain(`<img class="logo" src="${icon}"`);
			expect(built[icon as string]).toBe(favicon);
			const sheet = /<link rel="stylesheet" href="([^"]+\.css)"/.exec(body)?.[1];
			expect(sheet).toBeTruthy();
			expect(built[sheet as string]).toMatch(/--up:#(336699|369)[;}]/);
		});

		it("banners a failing self-check and delayed alert mail, and only then", async () => {
			await reset();
			const config = { ...instanceSchema.parse(example), maintenance: [] };
			const now = Date.parse("2026-09-10T00:00:00Z");
			const base = await status(env.DB, config, now, null);
			const iso = (ms: number) => new Date(ms).toISOString();
			await answer(JSON.stringify({ ...base, last_run: iso(now) }));
			const quiet = await (await get("/", "banner-quiet")).text();
			expect(quiet).not.toContain("Self-check failing");
			expect(quiet).not.toContain("Alert mail delayed");

			await answer(
				JSON.stringify({
					...base,
					last_run: iso(now),
					self: [{ name: "Cloudflare API token", since: iso(now - 3600_000) }],
					outbox_oldest_unsent_at: iso(now - 6 * 60_000),
				}),
			);
			const loud = await (await get("/", "banner-loud")).text();
			expect(loud).toContain("Self-check failing: Cloudflare API token, since Sep 9, 23:00 UTC.");
			expect(loud).toContain("Alert mail delayed since Sep 9, 23:54 UTC.");

			await answer(JSON.stringify({ ...base, last_run: iso(now), outbox_oldest_unsent_at: iso(now - 4 * 60_000) }));
			expect(await (await get("/", "banner-fresh")).text()).not.toContain("Alert mail delayed");
		});

		it("banners a stale prober from the field the prober sets, and a missing field is not stale", async () => {
			await reset();
			const config = { ...instanceSchema.parse(example), maintenance: [] };
			const now = Date.parse("2026-09-10T00:00:00Z");
			const { stale: _, ...rest } = await status(env.DB, config, now, null);
			const iso = (ms: number) => new Date(ms).toISOString();
			const render = async (body: object, host: string) => {
				await answer(JSON.stringify(body));
				return (await get("/", host)).text();
			};
			const old = iso(now - 20 * 60_000);
			expect(await render({ ...rest, last_run: old, stale: true }, "stale-on")).toContain(
				"No probe has run since Sep 9, 23:40 UTC.",
			);
			expect(await render({ ...rest, last_run: old, stale: false }, "stale-off")).not.toContain("No probe has run");
			expect(await render({ ...rest, last_run: old }, "stale-missing")).not.toContain("No probe has run");
		});

		it("banners a stuck public check and shows nothing of a private one, a target, a reason or the alert address", async () => {
			await reset();
			const tls = (id: string, name: string, pub: boolean) => ({
				id,
				type: "tls",
				name,
				host: `${id}.leak.test`,
				zone: "leak.test",
				every: "1m",
				public: pub,
			});
			const config = makeConfig([tls("shown", "Shown", true), tls("hidden", "Hidden", false)]);
			const { runEnv } = mailbox();
			const unavailable = (async () => new Response("{}", { status: 503 })) as typeof fetch;
			for (let k = 0; k <= 4; k++)
				await tick({ ...runEnv, CF_API_TOKEN: "tok" }, config, T0 + k * MINUTE, T0 + k * MINUTE, unavailable);
			const data = await status(env.DB, config, T0 + 4 * MINUTE, null);
			expect(data.self.map((s) => s.name)).toEqual(["results for Shown"]);
			await answer(JSON.stringify(data));
			const html = await (await get("/", "stuck")).text();
			expect(html).toContain("Self-check failing: results for Shown");
			const [{ reason }] = await all<{ reason: string }>(`SELECT reason FROM state LIMIT 1`);
			for (const leak of [reason, "oncall@example.com", "leak.test", "Hidden"]) {
				expect(JSON.stringify(data)).not.toContain(leak);
				expect(html).not.toContain(leak);
			}
		});

		it("serves /healthz as 200 ok with no-store and no redirect", async () => {
			await answer("{}");
			const res = await pages.PAGE.fetch("https://health.example.com/healthz", { redirect: "manual" });
			expect(res.status).toBe(200);
			expect(await res.text()).toBe("ok");
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(res.headers.get("location")).toBeNull();
			expect((await pages.PAGE.fetch("https://health.example.com/healthz", { method: "POST" })).status).toBe(405);
		});

		it("serves /api/status with names only", async () => {
			await reset();
			const window = {
				title: "Database upgrade",
				start: new Date(T0).toISOString(),
				end: new Date(T0 + 3600_000).toISOString(),
				checks: ["api"],
			};
			const config = { ...instanceSchema.parse(example), maintenance: [window] };
			const leaky = (async (input: RequestInfo | URL) => {
				throw new Error(`connect ECONNREFUSED ${String(input)}`);
			}) as typeof fetch;
			const leakyConnect = ((address: { hostname: string; port: number }) => {
				throw new Error(`connect ECONNREFUSED ${address.hostname}:${address.port}`);
			}) as unknown as typeof connect;
			for (let i = 0; i < 3; i++)
				await tick(mailbox().runEnv, config, T0 + i * 60_000, T0 + i * 60_000, leaky, leakyConnect);
			await answer(JSON.stringify(await status(env.DB, config, T0 + 180_000, null)));

			const res = await get("/api/status", "api");
			const body = await res.text();
			expect(res.status).toBe(200);
			expect(JSON.parse(body).incidents).toHaveLength(2);
			expect(JSON.parse(body).maintenance).toEqual([
				{ title: "Database upgrade", checks: ["API"], starts: window.start, ends: window.end },
			]);
			const forbidden = config.checks.flatMap((c) => {
				const fields = ["url", "host", "query", "zone", "token_sha256"] as const;
				const values = fields.flatMap((f) => (f in c ? [String((c as Record<string, unknown>)[f])] : []));
				return [`"${c.id}"`, ...values, ...(c.type === "http" ? [new URL(c.url).host] : [])];
			});
			expect(forbidden).toContain("https://www.example.com/");
			for (const needle of forbidden) expect(body).not.toContain(needle);
			expect(body).not.toContain("ECONNREFUSED");
		});
	});
});
