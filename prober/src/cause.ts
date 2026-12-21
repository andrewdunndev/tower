import type { Instance } from "../../tools/schema.ts";
import { MINUTE_MS } from "./limits.ts";

export interface Down {
	id: string;
	name: string;
	reason: string | null;
	since: number;
}

const WINDOW_MS = 10 * MINUTE_MS;

// What a failure reason says about the origin, and what checks failing that way together have in common.
// A reason that is not here, every heartbeat's included, names no cause.
const CAUSES = [
	{ reason: /^(?:HTTP 521$|connect failed: )/, label: "origin refused", look: "host, proxy or firewall" },
	{ reason: /^HTTP 52[56]$/, label: "origin TLS failed", look: "certificate or TLS proxy" },
	{ reason: /^(?:timeout|HTTP 52[23]|HTTP 530)$/, label: "no route to origin", look: "tunnel, network or host" },
	{ reason: /^HTTP 502$/, label: "service behind the proxy down", look: "the proxy's upstreams" },
];

const causeOf = (reason: string | null) => CAUSES.find((c) => c.reason.test(reason ?? ""));

// A lone timeout may be the app hanging, so it keeps its own name until another check shares it.
export function label(reason: string | null, together: boolean): string | undefined {
	return reason === "timeout" && !together ? reason : causeOf(reason)?.label;
}

export function hint(reason: string | null): string {
	if (reason === "timeout") return "tunnel or network down, or the app hangs";
	if (reason === "HTTP 522" || reason === "HTTP 523") return "the origin or its uplink is dark";
	if (reason === "HTTP 521") return "the host is up but refused the connection";
	if (reason === "HTTP 525" || reason === "HTTP 526") return "TLS between Cloudflare and the origin failed";
	if (reason === "HTTP 530") return "Cloudflare cannot reach the origin (tunnel connector down or origin DNS error)";
	if (reason === "HTTP 502") return "the origin behind the tunnel is down";
	return "";
}

export interface Group {
	label: string;
	look: string;
	since: number;
	checks: Down[];
}

export const near = (a: number, b: number) => Math.abs(a - b) <= WINDOW_MS;

// Two or more checks with one label that all went down within the window of the first, largest group first.
export function shared(down: Down[]): Group[] {
	const groups: Group[] = [];
	for (const d of [...down].sort((a, b) => a.since - b.since)) {
		const cause = causeOf(d.reason);
		if (!cause) continue;
		const group = groups.find((g) => g.label === cause.label && near(g.since, d.since));
		if (group) group.checks.push(d);
		else groups.push({ label: cause.label, look: cause.look, since: d.since, checks: [d] });
	}
	return groups.filter((g) => g.checks.length > 1).sort((a, b) => b.checks.length - a.checks.length);
}

// Whether a check's mail goes to this address. A mail names no check that is routed only elsewhere.
export function routed(config: Instance, id: string, address: string): boolean {
	const to = config.checks.find((c) => c.id === id)?.to ?? [config.alert.to];
	return to.some((a) => a.toLowerCase() === address.toLowerCase());
}

export async function downSet(db: D1Database, config: Instance): Promise<Down[]> {
	const { results } = await db
		.prepare(`SELECT "check" AS id, reason, since FROM state WHERE avail = 0`)
		.all<Omit<Down, "name">>();
	return results.flatMap((r) => {
		const check = config.checks.find((c) => c.id === r.id);
		return check ? [{ ...r, name: check.name }] : [];
	});
}
