import { describe, expect, it, vi } from "vitest";
import { compose, message, mime, sendMail } from "../src/mail.ts";
import { MINUTE, makeConfig, T0, web } from "./util.ts";

describe("mime", () => {
	it("keeps headers on single lines and separates the body with CRLF", () => {
		const raw = mime("tower@example.com", "oncall@example.com", "DOWN: Web\r\nBcc: x@example.com", "one\ntwo é\nthree");
		const [head, body] = raw.split("\r\n\r\n");
		expect(head.split("\r\n")).toContain("Subject: DOWN: Web Bcc: x@example.com");
		expect(head).not.toMatch(/\n(?!\S)/);
		expect(body).toBe("one\r\ntwo e\r\nthree");
		expect(raw.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
	});

	it("drops emoji and other non-ASCII instead of printing a question mark", () => {
		const raw = mime(
			"tower@example.com",
			"oncall@example.com",
			"DOWN: caf\u00e9 \u2705 \u{1f6a8}",
			"caf\u00e9 \u2705\n\u{1f6a8} x",
		);
		const [head, body] = raw.split("\r\n\r\n");
		expect(head).toContain("Subject: DOWN: cafe  ");
		expect(raw).not.toContain("?");
		expect(body).toBe("cafe \r\n x");
	});

	it("keeps every line of a down message under 998 characters, whatever the check type", () => {
		const long = "x".repeat(5000);
		const checks = [
			{ id: "w", type: "http", name: long, url: `https://example.com/${long}` },
			{ id: "w", type: "tcp", name: long, host: long, port: 25 },
			{ id: "w", type: "dns", name: long, query: long, record: "A" },
			{ id: "w", type: "tls", name: long, host: long },
		];
		for (const check of checks) {
			const [subject, text] = message(check as never, { at: 0, key: "", kind: "down", since: 0, reason: long });
			const raw = mime("tower@example.com", "oncall@example.com", subject, text);
			for (const l of raw.split("\r\n")) expect(l.length).toBeLessThanOrEqual(998);
		}
	});
});

describe("relay mail", () => {
	const config = makeConfig([web], {
		relays: [{ id: "alerts", name: "Alerts", token_sha256: "a".repeat(64), grace: "15m" }],
	});
	const row = (key: string, kind: "firing" | "resolved" | "stale", title: string, check = "alerts") => ({
		check,
		key,
		kind,
		at: T0,
		since: kind === "firing" ? null : T0 - MINUTE,
		reason: JSON.stringify({ title, description: "disk", source_url: "https://x.example/a" }),
	});

	const local = { ...config, timezone: "America/Detroit" };
	const alert = (kind: "firing" | "resolved", title: string, description?: string) =>
		compose(local, [
			{ ...row("k", kind, title), at: Date.UTC(2026, 11, 13, 7, 20), reason: JSON.stringify({ title, description }) },
		]) ?? ["", ""];
	const sent = [
		'Group: "host:a, unit:user/x/y.service"',
		"1 exceeds 0",
		"Time Range (UTC): [Dec 13 7:15:00 AM - Dec 13 7:20:00 AM)",
		"A unit has stayed failed for two hours; restarts gave up.",
		"Action: Run the status command and read the last log lines.",
		"Subsystem: service",
		"Source: host units",
	].join("\n");
	const title = "host-a user/x/y.service failed for 2 hours: sudo systemctl status y.service";

	it("sorts the description into sections under the title and local time", () => {
		expect(alert("firing", title, sent)).toEqual([
			"host-a user/x/y.service failed for 2 hours",
			`host-a user/x/y.service failed for 2 hours
Fired Sun Dec 13 02:20 EST

WHY
A unit has stayed failed for two hours; restarts gave up.

ACTION
Run the status command and read the last log lines.

COMMAND
sudo systemctl status y.service

DETAILS
- Group: "host:a, unit:user/x/y.service"
- 1 exceeds 0
- Subsystem: service
- Source: host units
`,
		]);
	});

	it("says a resolve plainly", () => {
		const [, text] = alert("resolved", "Disk full", 'Group: "host:a" - The alert has been resolved.');
		expect(text).toBe(
			'Disk full\nResolved Sun Dec 13 02:20 EST\n\nDETAILS\n- Group: "host:a" - The alert has been resolved.\n',
		);
	});

	it("shows a description it cannot sort in full, and only title and time without one", () => {
		const prose = `The disk is nearly full.\n${"word ".repeat(20).trim()}\nSee the runbook: it has the steps.`;
		const [, text] = alert("firing", "Disk full", prose);
		expect(text).toBe(
			`Disk full\nFired Sun Dec 13 02:20 EST\n\nWHY\nThe disk is nearly full.\n${"word ".repeat(12).trim()}\n${"word ".repeat(8).trim()}\nSee the runbook: it has the steps.\n`,
		);
		expect(alert("firing", "Disk full")).toEqual(["Disk full", "Disk full\nFired Sun Dec 13 02:20 EST\n"]);
	});

	it("puts a command from the description under COMMAND, unwrapped", () => {
		const command = `sudo journalctl -u y.service ${"--no-pager ".repeat(8).trim()}`;
		for (const description of [command, `Command: ${command}`, `Action: ${command}`, `Action: Read: ${command}`]) {
			const [, text] = alert("firing", "Disk full", description);
			expect(text).toContain(`\nCOMMAND\n${command}\n`);
		}
		expect(alert("firing", "Disk full", `Action: Read: ${command}`)[1]).toContain("\nACTION\nRead\n");
	});

	it("lists the title's command once and keeps the sender's repeated lines", () => {
		const description = "sudo x\nsudo a\nAction: sudo x\nsudo b\nsudo a";
		expect(alert("firing", "A failed: sudo x", description)[1]).toBe(
			"A failed\nFired Sun Dec 13 02:20 EST\n\nCOMMAND\nsudo x\nsudo a\nsudo b\nsudo a\n",
		);
	});

	it("takes a shell prompt off a command", () => {
		const [, text] = alert("firing", "Disk full", "$ sudo systemctl restart y.service");
		expect(text).toContain("\nCOMMAND\nsudo systemctl restart y.service\n");
	});

	it("lists a falls-below threshold line under DETAILS", () => {
		const [, text] = alert("firing", "Disk full", "Free space 4% falls below the threshold of 10%");
		expect(text).toContain("\nDETAILS\n- Free space 4% falls below the threshold of 10%\n");
	});

	it("keeps the whole title when nothing readable comes before its command", () => {
		for (const title of [" : sudo x", "\n: sudo x", "\u0414\u0438\u0441\u043a: sudo x"]) {
			const [subject, text] = alert("firing", title);
			const header = mime("a@example.com", "b@example.com", subject, text).split("\r\n")[2];
			expect(header).toMatch(/^Subject: +: sudo x$/);
			expect(text).toMatch(/^.*: sudo x\nFired /);
		}
		const [, summary] = compose(config, [row("a", "firing", " : sudo x"), row("b", "firing", "B is down")]) ?? [];
		expect(summary).toBe("FIRING\n- : sudo x\n- B is down\n");
		const [stale] = compose(config, [row("a", "stale", "\n: sudo x")]) ?? [];
		expect(stale).toBe("STOPPED REPORTING: Alerts:  : sudo x");
	});

	it("labels a stopped-reporting row with tower's own text", () => {
		const [stale, body] = compose(config, [row("k1", "stale", "Disk full")]) ?? [];
		expect(stale).toBe("STOPPED REPORTING: Alerts: Disk full");
		expect(body).toContain("No report within 15 minutes");
		expect(body).toContain("Key: k1");
	});

	it("groups a summary by state, one bullet per key, when more than one row is pending", () => {
		const [subject, text] =
			compose(config, [
				row("a", "firing", "A is down"),
				row("b", "firing", "B is down"),
				row("a", "resolved", "A is down"),
				row("c", "stale", "C is quiet"),
			]) ?? [];
		expect(subject).toBe("ALERTS: Alerts: 3 changed");
		expect(text).toBe("FIRING\n- B is down\n\nRESOLVED\n- A is down\n\nSTOPPED REPORTING\n- C is quiet\n");
	});

	it("drops a title's command from subjects and lists it unwrapped under the item", () => {
		const command = `sudo systemctl restart ${"y".repeat(60)}.service`;
		const [, summary] =
			compose(config, [row("a", "firing", `A failed: ${command}`), row("b", "firing", "B is down")]) ?? [];
		expect(summary).toBe(`FIRING\n- A failed\n  ${command}\n- B is down\n`);
		const [stale] = compose(config, [row("a", "stale", `A failed: ${command}`)]) ?? [];
		expect(stale).toBe("STOPPED REPORTING: Alerts: A failed");
	});

	it("caps a summary at 50 bullets and counts the rest", () => {
		const rows = Array.from({ length: 53 }, (_, i) => row(`k${i}`, "firing", `Item ${i}`));
		const [, text] = compose(config, rows) ?? [];
		expect(text?.match(/^- /gm)).toHaveLength(50);
		expect(text?.endsWith("- Item 49\n\nand 3 more\n")).toBe(true);
	});

	it("keeps every mime line under the header limit for a maximal title and description", () => {
		const long = "t".repeat(900);
		const [subject, text] =
			compose(config, [
				{ ...row("k", "firing", long), reason: JSON.stringify({ title: long, description: "d".repeat(4000) }) },
			]) ?? [];
		for (const l of mime("a@example.com", "b@example.com", subject ?? "", text ?? "").split("\r\n")) {
			expect(l.length).toBeLessThanOrEqual(998);
		}
	});

	it("skips an owner that is neither a check, a relay nor tower", () => {
		expect(compose(config, [row("k", "firing", "x", "ghost")])).toBeNull();
	});
});

describe("sendMail", () => {
	const alert = { from: "tower@example.com", to: "oncall@example.com" };
	const failing = (code?: string) => ({
		send: async () => {
			throw Object.assign(new Error("boom"), { code });
		},
	});

	it("maps a thrown error to retry or permanent by its code, and logs the code", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const expected = {
			E_RATE_LIMIT_EXCEEDED: "retry",
			E_DAILY_LIMIT_EXCEEDED: "retry",
			E_INTERNAL_SERVER_ERROR: "retry",
			E_DELIVERY_FAILED: "retry",
			E_RECIPIENT_NOT_ALLOWED: "permanent",
			E_SENDER_NOT_VERIFIED: "permanent",
			E_UNKNOWN: "permanent",
		};
		for (const [code, result] of Object.entries(expected)) {
			expect(await sendMail(failing(code), alert, "s", "t")).toBe(result);
			expect(log.mock.calls.at(-1)?.join(" ")).toContain(code);
		}
		log.mockRestore();
	});

	it("retries an error without a code and reports a good send", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await sendMail(failing(), alert, "s", "t")).toBe("retry");
		log.mockRestore();
		expect(await sendMail({ send: async () => ({ messageId: "x" }) }, alert, "s", "t")).toBe("sent");
	});
});
