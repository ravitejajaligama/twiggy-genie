import { config } from "./config.ts";

const EVERY_MS = 10 * 60_000;
/** 02:30 to 04:30 in India. Render's free plan has 750 hours a month and January has 744, so a short nap leaves room for deploys. */
const QUIET_UTC_HOURS = [21, 22];

/**
 * Render's free plan stops a service after 15 minutes without a visitor, and whoever comes next can meet an error page.
 * So the service visits itself through its public address. The health check does not touch the database,
 * which therefore still sleeps. .github/workflows/keep-awake.yml wakes the service up again after the nap.
 */
export function keepAwake(url = config.publicUrl): () => void {
  if (!url) return () => {};
  const timer = setInterval(() => {
    const now = new Date();
    if (now > config.keepAwakeUntil || QUIET_UTC_HOURS.includes(now.getUTCHours())) return;
    fetch(`${url}/api/health`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.body?.cancel(), (error) => console.error("keep awake:", error.message));
  }, EVERY_MS);
  return () => clearInterval(timer);
}
