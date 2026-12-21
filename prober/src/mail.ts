import { EmailMessage } from "cloudflare:email";
import type { Check, Instance } from "../../tools/schema.ts";
import { type Down, type Group, hint, label, near, routed, shared } from "./cause.ts";
import { DAY_MS, MINUTE_MS } from "./limits.ts";

export interface Pending {
	at: number;
	key: string;
	kind: "down" | "up" | "firing" | "resolved" | "stale" | "digest";
	since: number | null;
	reason: string | null;
}

export const SEND_TIMEOUT_MS = 10_000;

const clip = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}...` : s);
const line = (s: string) => s.replace(/[\r\n]+/g, " ");
const strip = (s: string, newlines: boolean) =>
	s.normalize("NFKD").replace(newlines ? /[^\x20-\x7e\n]/g : /[^\x20-\x7e]/g, "");
const ascii = (s: string) => strip(line(s), false);

// A title may end in ': sudo ...': the command to paste, kept apart from the words.
export function untail(title: string): [string, string?] {
	const s = line(title);
	const found = /^(.+?):\s+(sudo\s.+)$/.exec(s);
	// A name that would be blank in an ascii subject keeps the whole title instead.
	return found && ascii(found[1]).trim() ? [found[1], found[2]] : [s];
}

function target(c: Check): string {
	switch (c.type) {
		case "http":
			return ` (${clip(c.url)})`;
		case "tcp":
			return ` (${clip(c.host)}:${c.port})`;
		case "dns":
			return ` (${clip(c.query)} ${c.record})`;
		case "tls":
			return ` (${clip(c.host)})`;
		case "heartbeat":
			return "";
	}
}

const others = (n: number) => (n === 1 ? "1 other check is" : `${n} other checks are`);

interface Around {
	group?: Group;
	text: string;
}

// What else is down as this DOWN mail goes out: the likely shared cause, if any, and how many checks are up.
// Checks routed only to another address are counted, never named.
function around(config: Instance, items: [Check, Pending][], down: Down[], to: string): Around {
	const mailed = new Map(items.map(([c, p]) => [c.id, p]));
	// The mail quotes the reason at detection, so its checks are grouped by that one.
	const set = down.map((d) => ({ ...d, reason: mailed.get(d.id)?.reason ?? d.reason }));
	const mine = (d: Down) => mailed.has(d.id) || routed(config, d.id, to);
	// A cause none of whose checks may be named would tell this address why they are down.
	const groups = shared(set).filter((g) => g.checks.some(mine));
	const group =
		groups.find((g) => g.checks.some((d) => mailed.has(d.id))) ??
		groups.find((g) => g.checks.some((d) => items.some(([, p]) => near(d.since, p.at))));
	const named = new Set([...mailed.keys(), ...(group?.checks ?? []).map((d) => d.id)]);
	const also = set.filter((d) => !named.has(d.id));
	const up = config.checks.length - named.size - also.length;
	const names = (ds: Down[]) => ds.map((d) => clip(line(d.name))).join(", ");
	const seen = also.filter(mine);
	const unseen = also.length - seen.length;
	if (named.size === 1 && also.length === 0) {
		if (up === 0) return { text: "" };
		const rest = up === 1 ? "the other is up" : `the other ${up} are up`;
		const look = label(items[0][1].reason, false) ? ": look at this service, not the host" : "";
		return { text: `Only this check is down; ${rest}${look}.` };
	}
	const rest = [
		...(seen.length ? [`Also down: ${names(seen)}.`] : []),
		...(unseen ? [`${others(unseen)} down too.`] : []),
		up === 0 ? "Every check is down." : up === 1 ? "The other check is up." : `The other ${up} checks are up.`,
	].join(" ");
	if (!group) return { text: rest };
	const same = group.checks.length === mailed.size && group.checks.every((d) => mailed.has(d.id));
	const since = new Date(group.since).toISOString();
	const shown = group.checks.filter(mine);
	const more = group.checks.length - shown.length;
	const list = `${names(shown)}${more ? ` and ${more} other${more > 1 ? "s" : ""}` : ""}`;
	return {
		group,
		text: `Likely one cause: ${group.checks.length} checks, ${group.label}, down together since ${since}${same ? "" : `: ${list}`}.\nLook at what they share (${group.look}), not at each app. ${rest}`,
	};
}

export function message(check: Check, p: Pending, { group, text }: Around = { text: "" }): [string, string] {
	const name = clip(check.name);
	const at = new Date(p.at).toISOString();
	const since = p.since === null ? null : new Date(p.since).toISOString();
	if (p.kind === "up") {
		const span = since ? `Down since ${since}, up ${at}.` : `Up ${at}.`;
		return [`UP: ${name}`, `${name}${target(check)} is back.\n${span}\n`];
	}
	const why = [p.reason && clip(p.reason), hint(p.reason)].filter(Boolean).join(": ");
	const cause = label(p.reason, group?.checks.some((d) => d.id === check.id) ?? false);
	return [
		`DOWN: ${name}${cause ? `, ${cause}` : ""}`,
		`${group ? `${text}\n\n` : ""}${name}${target(check)} is down, detected ${at}.\nLast failure: ${why}.\n${text && !group ? `${text}\n` : ""}${since ? `Up since ${since}.\n` : ""}`,
	];
}

function transitions(config: Instance, items: [Check, Pending][], down: Down[] | null, to: string): [string, string] {
	const up = items[0][1].kind === "up";
	const { group, text } = up || !down ? { text: "" } : around(config, items, down, to);
	if (items.length === 1) return message(...items[0], { group, text });
	const names = items.map(([c]) => clip(line(c.name)));
	const lines = items.map(([check, p]) => {
		const at = new Date(p.at).toISOString();
		const since = p.since === null ? null : new Date(p.since).toISOString();
		const name = `${clip(check.name)}${target(check)}`;
		if (up) return `${name}: ${since ? `down since ${since}, up ${at}` : `up ${at}`}.`;
		const why = [p.reason && clip(p.reason), hint(p.reason)].filter(Boolean).join(": ");
		return `${name}: ${why}. Detected ${at}.`;
	});
	const n = items.filter(([c]) => group?.checks.some((d) => d.id === c.id)).length;
	const cause = group && n > 0 ? `, ${n < items.length ? `${n} ` : ""}${group.label}` : "";
	return [
		clip(`${up ? "UP" : "DOWN"}: ${items.length} checks${cause}: ${names.join(", ")}`),
		`${text ? `${text}\n\n` : ""}${lines.join("\n")}\n`,
	];
}

type Relay = Instance["relays"][number];

const LABEL = { firing: "FIRING", resolved: "RESOLVED", stale: "STOPPED REPORTING" } as const;
const SUMMARY_LINES = 50;

function detail(reason: string | null): { title: string; description?: string } {
	try {
		return { title: "", ...JSON.parse(reason ?? "") };
	} catch {
		return { title: "" };
	}
}

const COMMAND = /^(?:Command:\s*(?=\S)|(?:\$\s+)?(?=sudo\s))(.+)$/;
const LABEL_LINE = /^[A-Z][\w-]*(?: [\w()-]+)?: /;
const THRESHOLD = /^-?\d.*\bexceeds\b|\bfalls below the threshold\b/;

// Sorts a description's lines into sections. Only the UTC time range is dropped: the local time replaces it.
function sections(description: string, titled?: string): string[] {
	const why: string[] = [];
	const action: string[] = [];
	const details: string[] = [];
	const commands: string[] = titled ? [titled] : [];
	// The title's command is listed once; the sender's own repeats are steps and stay.
	const add = (c: string) => {
		if (c !== titled) commands.push(c);
	};
	for (const raw of description.split(/\r\n|\r|\n/)) {
		const l = raw.replace(/\t/g, " ").trim();
		if (!l || l.startsWith("Time Range (UTC):")) continue;
		const command = COMMAND.exec(l);
		const act = /^Action:\s*(.+)$/.exec(l)?.[1];
		const words = (s: string) => s.replace(/\s+/g, " ");
		if (command) add(command[1]);
		else if (act) {
			const [text, tail] = untail(act);
			const alone = COMMAND.exec(text);
			if (alone) add(alone[1]);
			else action.push(...wrap("", words(text), ""));
			if (tail) add(tail);
		} else if (LABEL_LINE.test(l) || THRESHOLD.test(l)) details.push(...wrap("- ", words(l)));
		else why.push(...wrap("", words(l), ""));
	}
	const all: [string, string[]][] = [
		["WHY", why],
		["ACTION", action],
		["COMMAND", commands],
		["DETAILS", details],
	];
	return all.flatMap(([heading, lines]) => (lines.length ? ["", heading, ...lines] : []));
}

function relayMessage(config: Instance, relay: Relay, p: Pending): [subject: string, text: string] {
	const { title, description } = detail(p.reason);
	const [name, command] = untail(title);
	if (p.kind !== "stale") {
		const c = clock(config.timezone);
		const when = `${p.kind === "resolved" ? "Resolved" : "Fired"} ${c.full(p.at)} ${c.zone(p.at)}`;
		const out = [...wrap("", name, ""), when, ...sections(description ?? "", command)];
		return [name, `${out.join("\n")}\n`];
	}
	const at = new Date(p.at).toISOString();
	const since = p.since === null ? null : new Date(p.since).toISOString();
	const when = `No report within ${Math.round(relay.grace / MINUTE_MS)} minutes, closed ${at}.${since ? `\nFiring since ${since}.` : ""}`;
	return [`${LABEL.stale}: ${clip(relay.name)}: ${clip(name)}`, `${title}\n${when}\nKey: ${p.key}\n`];
}

function relaySummary(relay: Relay, rows: Pending[]): [subject: string, text: string] {
	const latest = new Map(rows.map((r) => [r.key, r]));
	const shown = [...latest.values()].slice(0, SUMMARY_LINES);
	const out: string[] = [];
	for (const [kind, heading] of Object.entries(LABEL)) {
		const group = shown.filter((r) => r.kind === kind);
		if (!group.length) continue;
		if (out.length) out.push("");
		out.push(heading);
		for (const r of group) {
			const [name, command] = untail(detail(r.reason).title);
			out.push(...wrap("- ", clip(name)));
			if (command) out.push(`  ${command}`);
		}
	}
	if (latest.size > SUMMARY_LINES) out.push("", `and ${latest.size - SUMMARY_LINES} more`);
	return [`ALERTS: ${clip(relay.name)}: ${latest.size} changed`, `${out.join("\n")}\n`];
}

export interface Item {
	title: string;
	n: number;
	first: number;
	last: number;
	open: boolean;
	ref?: string;
}

export interface Attention {
	lines: string[];
	// The down checks, in the order of their DOWN lines, which come first in `lines`.
	down: Down[];
	// Indexes of the lines about a check routed only to another address: counted, not named.
	elsewhere: number[];
	items: Item[];
	need: number;
	up: number;
	total: number;
	closed: number;
	sent: number;
	dead: number;
	// What the last sent digest listed as needing attention (see `needs`); null before any was sent.
	seen?: string[] | null;
}

export const NONE: Attention = {
	lines: [],
	down: [],
	elsewhere: [],
	items: [],
	need: 0,
	up: 0,
	total: 0,
	closed: 0,
	sent: 0,
	dead: 0,
};

const WIDTH = 63;
const ITEM_LINES = 50;
const WARNING = /^(.+) logged (\d+) warnings?$/;

// Wraps at spaces to under 64 characters; a word too long for a line is split.
function wrap(head: string, text: string, rest = "  "): string[] {
	const out: string[] = [];
	let cur = head;
	for (let w of text.split(" ")) {
		for (;;) {
			const bare = cur.length === (out.length ? rest.length : head.length);
			const sep = bare ? "" : " ";
			if (cur.length + sep.length + w.length <= WIDTH) {
				cur += sep + w;
				break;
			}
			if (!bare) {
				out.push(cur);
				cur = rest;
				continue;
			}
			const cut = WIDTH - cur.length;
			out.push(cur + w.slice(0, cut));
			cur = rest;
			w = w.slice(cut);
			if (w === "") break;
		}
	}
	if (cur.length > (out.length ? rest.length : head.length)) out.push(cur);
	return out;
}

// A percent reads as a whole number; any other long float keeps two decimals.
const round = (s: string) =>
	s
		.replace(/(\d+\.\d+)%/g, (_, n) => `${Math.round(Number(n))}%`)
		.replace(/\d+\.\d{4,}/g, (n) => String(Number(Number(n).toFixed(2))));

function clock(zone: string) {
	const stamp = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
		weekday: "short",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const parts = (t: number) => Object.fromEntries(stamp.formatToParts(t).map((p) => [p.type, p.value]));
	const time = (t: number) => {
		const p = parts(t);
		return { day: `${p.year}-${p.month}-${p.day}`, wd: p.weekday, hm: `${p.hour}:${p.minute}` };
	};
	const date = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric" });
	const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" });
	return {
		at: (t: number) => {
			const p = time(t);
			return `${p.wd} ${p.hm}`;
		},
		span: (a: number, b: number) => {
			const x = time(a);
			const y = time(b);
			if (x.day !== y.day) return `${x.wd} ${x.hm}-${y.wd} ${y.hm}`;
			return x.hm === y.hm ? `${x.wd} ${x.hm}` : `${x.wd} ${x.hm}-${y.hm}`;
		},
		date: (t: number) => date.format(t).replace(",", ""),
		full: (t: number) => `${date.format(t).replace(",", "")} ${time(t).hm}`,
		zone: (t: number) => name.formatToParts(t).find((p) => p.type === "timeZoneName")?.value ?? zone,
	};
}

function body(config: Instance, p: Pending, a: Attention): string[] {
	const c = clock(config.timezone);
	const text = (i: Item) => round(clip(line(i.title), 120));
	const bullet = (title: string, timing?: string) => [...wrap("- ", title), ...(timing ? wrap("  ", timing) : [])];
	const open = a.items.filter((i) => i.open).sort((x, y) => y.first - x.first);
	const closed = a.items.filter((i) => !i.open).sort((x, y) => y.last - x.last);
	const warnings = closed.filter((i) => WARNING.test(text(i)));
	const resolved = closed.filter((i) => !WARNING.test(text(i)));
	const out = [`${clip(config.title)} - ${c.date(p.at)} - ${a.need === 0 ? "all up" : `${a.need} need attention`}`];
	out.push(`Times ${c.zone(p.at)}.`);
	if (a.lines.length || open.length) {
		const seen = new Set(a.seen ?? []);
		const fresh = (key: string) => !seen.has(key);
		const added = open.filter((i) => fresh(`I:${i.ref ?? i.title}`));
		const standing = open.filter((i) => !fresh(`I:${i.ref ?? i.title}`));
		const groups = shared(a.down);
		const cause = (d: Down) => {
			const more = (groups.find((g) => g.checks.includes(d))?.checks.length ?? 1) - 1;
			// Only the kind of a long reason: 'connect failed', not the runtime's message.
			const reason = d.reason?.split(":")[0] ?? "down";
			const name = label(d.reason, more > 0) ?? reason;
			return `${name === reason ? reason : `${name} (${reason})`} since ${c.at(d.since)}${more ? `, with ${more} other${more > 1 ? "s" : ""}` : ""}`;
		};
		const lines = a.lines.map((text, i) => ({
			text: line(text),
			cause: a.down[i] && cause(a.down[i]),
			elsewhere: a.elsewhere.includes(i),
		}));
		const brought = lines.filter((l) => fresh(`L:${l.text}`));
		const old = lines.filter((l) => !fresh(`L:${l.text}`));
		const labeled = (brought.length > 0 || added.length > 0) && (old.length > 0 || standing.length > 0);
		const age = (i: Item) => `day ${Math.floor((p.at - i.first) / DAY_MS) + 1}`;
		const emit = (ls: typeof lines, items: Item[], aged: boolean) => {
			for (const l of ls) if (!l.elsewhere) out.push(...bullet(clip(l.text, 300), l.cause));
			const unseen = ls.filter((l) => l.elsewhere);
			const fell = unseen.filter((l) => l.cause).length;
			const stuck = unseen.length - fell;
			if (fell) out.push(`- ${others(fell)} down`);
			if (stuck) out.push(`- SELF-CHECK: results for ${stuck} other check${stuck > 1 ? "s" : ""}`);
			for (const i of items.slice(0, ITEM_LINES))
				out.push(
					...bullet(
						text(i),
						`${i.n > 1 ? `fired ${i.n}x, ` : ""}open since ${c.at(i.first)}${aged ? `, ${age(i)}` : ""}`,
					),
				);
			if (items.length > ITEM_LINES) out.push(`  and ${items.length - ITEM_LINES} more`);
		};
		out.push("", "NEEDS ATTENTION");
		if (labeled) out.push("NEW");
		emit(brought, added, false);
		if (labeled) out.push("STANDING");
		emit(old, standing, true);
	}
	if (resolved.length || warnings.length) {
		out.push("", "RESOLVED SINCE LAST DIGEST");
		for (const i of resolved.slice(0, ITEM_LINES)) {
			const lone = i.n <= 1 && c.span(i.first, i.last).length <= 9;
			out.push(
				...(lone
					? bullet(`${text(i)}, ${c.span(i.first, i.last)}`)
					: bullet(text(i), `${i.n > 1 ? `${i.n}x, ` : ""}${c.span(i.first, i.last)}`)),
			);
		}
		if (resolved.length > ITEM_LINES) out.push(`  and ${resolved.length - ITEM_LINES} more`);
		if (warnings.length) {
			const names = warnings
				.map((i) => ({ m: text(i).match(WARNING) as RegExpMatchArray, n: i.n }))
				.sort((x, y) => Number(y.m[2]) - Number(x.m[2]))
				.map(({ m, n }) => `${m[1]} ${m[2]}${n > 1 ? ` (${n}x)` : ""}`);
			out.push(...wrap("- ", `Warnings logged: ${names.join(", ")}`));
		}
	}
	out.push("", ...wrap("", `${a.up}/${a.total} checks up - ${a.closed} relay keys fired and closed`));
	out.push(`Mail: ${a.sent} sent, ${a.dead} dead`);
	return out;
}

const LASTED = /^(.+ failed) for \d+ (?:minutes?|hours?|days?)$/;

// Drops title commands, and lists "X failed" and "X failed for 2 hours" once when both are open or both closed.
function fold(a: Attention): Attention {
	const items = a.items.map((i) => ({ ...i, title: untail(i.title)[0] }));
	const twins = new Set<Item>();
	let need = a.need;
	for (const long of items) {
		const short = LASTED.exec(long.title)?.[1];
		const twin = items.find((i) => i.title === short && i.open === long.open && !twins.has(i));
		if (!twin) continue;
		twins.add(twin);
		long.n = Math.max(long.n, twin.n);
		long.first = Math.min(long.first, twin.first);
		long.last = Math.max(long.last, twin.last);
		if (long.open) need--;
	}
	return { ...a, need, items: items.filter((i) => !twins.has(i)) };
}

// What a digest lists as needing attention, one string per down check or self-check line and per open key.
function needs(a: Attention): string[] {
	return [...a.lines.map((l) => `L:${line(l)}`), ...a.items.filter((i) => i.open).map((i) => `I:${i.ref ?? i.title}`)];
}

// A digest is worth sending when a key closed since the last one, or what needs attention differs from it.
export function digestState(report: Attention): { send: boolean; seen: string } {
	const now = needs(fold(report)).sort();
	const before = [...(report.seen ?? [])].sort();
	const send =
		report.seen == null ||
		report.items.some((i) => !i.open) ||
		now.length !== before.length ||
		now.some((n, i) => n !== before[i]);
	return { send, seen: JSON.stringify(now) };
}

function digest(config: Instance, p: Pending, report: Attention): [string, string] {
	const a = fold(report);
	const day = new Date(p.at).toISOString().slice(0, 10);
	const title = `DIGEST: ${clip(config.title)} ${day}`;
	return [`${title}: ${a.need === 0 ? "all up" : `${a.need} need attention`}`, `${body(config, p, a).join("\n")}\n`];
}

export function compose(
	config: Instance,
	rows: (Pending & { check: string })[],
	report = NONE,
	down: Down[] | null = null,
	to = config.alert.to,
): [string, string] | null {
	const latest = rows[rows.length - 1];
	const check = config.checks.find((c) => c.id === latest.check);
	if (check) {
		const newest = new Map(rows.map((r) => [r.check, r]));
		return transitions(
			config,
			[...newest.values()].flatMap((r) => {
				const c = config.checks.find((x) => x.id === r.check);
				return c ? [[c, r] as [Check, Pending]] : [];
			}),
			down,
			to,
		);
	}
	const relay = config.relays.find((r) => r.id === latest.check);
	if (relay) return rows.length > 1 ? relaySummary(relay, rows) : relayMessage(config, relay, latest);
	return latest.check === "" && latest.kind === "digest" ? digest(config, latest, report) : null;
}

export function mime(from: string, to: string, subject: string, text: string): string {
	const domain = line(from).split("@").pop();
	return [
		`From: ${line(from)}`,
		`To: ${line(to)}`,
		`Subject: ${ascii(subject)}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${crypto.randomUUID()}@${domain}>`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=us-ascii",
		"Content-Transfer-Encoding: 7bit",
		"",
		strip(text, true)
			.replace(/[^\n]{900}(?=[^\n])/g, "$&\n")
			.replace(/\n/g, "\r\n"),
	].join("\r\n");
}

type Sent = "sent" | "retry" | "permanent";

const TRANSIENT = new Set([
	"E_RATE_LIMIT_EXCEEDED",
	"E_DAILY_LIMIT_EXCEEDED",
	"E_INTERNAL_SERVER_ERROR",
	"E_DELIVERY_FAILED",
]);

export async function sendMail(
	email: Pick<SendEmail, "send">,
	alert: { from: string; to: string },
	subject: string,
	text: string,
): Promise<Sent> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("send timed out")), SEND_TIMEOUT_MS);
	});
	try {
		await Promise.race([
			email.send(new EmailMessage(alert.from, alert.to, mime(alert.from, alert.to, subject, text))),
			limit,
		]);
		return "sent";
	} catch (e) {
		const { code, message } = e as { code?: string; message: string };
		console.error("tower: mail failed:", code, message);
		return code === undefined || TRANSIENT.has(code) ? "retry" : "permanent";
	} finally {
		clearTimeout(timer);
	}
}
