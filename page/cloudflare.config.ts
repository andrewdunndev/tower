import { bindings, defineConfig, triggers } from "cf/config";
import tower from "../.tower/tower.json" with { type: "json" };
import * as prober from "../prober/src/index.ts" with { type: "cf-worker" };

const compatibilityDate = "2026-10-01";

export default defineConfig({
	worker: {
		name: `${tower.name}-page`,
		entrypoint: "src/worker.ts",
		compatibilityDate,
		workersDev: false,
		previewUrls: false,
		observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
		triggers: [triggers.fetch({ pattern: `${tower.domain}/*` }), triggers.scheduled({ schedule: "* * * * *" })],
		env: {
			TOWER: bindings.worker({
				worker: { name: `${tower.name}-prober`, compatibilityDate, entrypoint: prober },
				exportName: "Tower",
			}),
		},
	},
});
