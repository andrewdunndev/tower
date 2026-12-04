export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export const MAX_KEYS = 100;

export const CONCURRENCY = 6;
export const SKEW_MS = 2000;
export const DB_MARGIN_MS = 5000;

const STALE_INTERVALS = 3;
const CRON_SLACK_MS = MINUTE_MS;
export const allowance = (every: number) => STALE_INTERVALS * every + CRON_SLACK_MS;
