/**
 * SB Git — Actions schedule scheduler (Tim SB Git Parity, A-4).
 *
 * The in-process scheduler for `on: schedule` (cron) workflows. Ticks
 * every minute (default), scans every repo, and asks
 * triggerScheduleRuns() to create one run per due workflow per UTC
 * minute slot. No cron daemon, no new dependency: setInterval + a
 * Postgres advisory lock so two backend instances (or a slow scan
 * overlapping the next tick) never schedule the same slot twice.
 *
 * Knobs (env):
 *  - ACTIONS_SCHEDULE_ENABLED=0 — disable the scheduler entirely
 *    (E2E runs that do not test scheduling, or deployments that run
 *    scheduling elsewhere).
 *  - ACTIONS_SCHEDULER_INTERVAL_MS — tick interval, default 60000.
 *    Shorter intervals are safe: the per-slot dedupe in
 *    triggerScheduleRuns() means extra ticks in one minute are
 *    no-ops, and the advisory lock serialises overlapping ticks.
 *
 * A tick failure (DB down, a repo's bare dir missing, ...) is logged
 * and never crashes the server — the next tick retries. Invalid cron
 * expressions are logged as warnings with the workflow path and the
 * reason; they are also surfaced by the workflows list endpoint as
 * `schedule_errors`, so a bad cron is never silent.
 */
import { pool } from "./collab-shared";
import { listAllTriggerRepos, triggerScheduleRuns } from "./actions-trigger";

/** Advisory lock key for the scheduler tick (cf. domain-sync 727271). */
export const SCHEDULER_LOCK_KEY = 727272;

export const SCHEDULER_ENABLED_DEFAULT = true;
export const SCHEDULER_INTERVAL_MS_DEFAULT = 60_000;

export function schedulerEnabled(): boolean {
  const v = (process.env.ACTIONS_SCHEDULE_ENABLED || "").toLowerCase();
  if (v === "0" || v === "false") return false;
  return SCHEDULER_ENABLED_DEFAULT;
}

export function schedulerIntervalMs(): number {
  const n = Number(process.env.ACTIONS_SCHEDULER_INTERVAL_MS || SCHEDULER_INTERVAL_MS_DEFAULT);
  return Number.isFinite(n) && n >= 5_000 ? n : SCHEDULER_INTERVAL_MS_DEFAULT;
}

export interface ScheduleTickResult {
  repos: number;
  runs: number;
  invalid: string[];
  skippedLock: boolean;
}

/**
 * One scheduling tick at `now`: scan all repos, create due runs.
 * Exported so tests and the E2E script can drive it directly.
 * Best-effort per repo: one repo failing never blocks the others.
 */
export async function runScheduledTick(now: Date): Promise<ScheduleTickResult> {
  const client = await pool.connect();
  try {
    const locked = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [SCHEDULER_LOCK_KEY]);
    if (!locked.rows[0]?.locked) {
      return { repos: 0, runs: 0, invalid: [], skippedLock: true };
    }
    try {
      const repos = await listAllTriggerRepos();
      let runs = 0;
      const invalid: string[] = [];
      for (const repo of repos) {
        try {
          const r = await triggerScheduleRuns(repo, now);
          runs += r.created.length;
          invalid.push(...r.invalid.map((e) => `${repo.owner}/${repo.name}: ${e}`));
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn(`[actions-scheduler] repo ${repo.owner}/${repo.name} failed: ${(err as Error).message}`);
        }
      }
      for (const e of invalid) {
        // eslint-disable-next-line no-console
        console.warn(`[actions-scheduler] invalid cron skipped: ${e}`);
      }
      return { repos: repos.length, runs, invalid, skippedLock: false };
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [SCHEDULER_LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

/**
 * Start the interval scheduler. Returns the timer (or null when
 * disabled) so the caller can stop it. A tick never throws: errors
 * are logged inside runScheduledTick / here.
 */
export function startActionsScheduler(): NodeJS.Timeout | null {
  if (!schedulerEnabled()) {
    // eslint-disable-next-line no-console
    console.log("[actions-scheduler] disabled (ACTIONS_SCHEDULE_ENABLED=0)");
    return null;
  }
  const intervalMs = schedulerIntervalMs();
  // eslint-disable-next-line no-console
  console.log(`[actions-scheduler] started, tick every ${intervalMs}ms (UTC minute slots)`);
  const timer = setInterval(() => {
    void runScheduledTick(new Date()).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[actions-scheduler] tick failed: ${(err as Error).message}`);
    });
  }, intervalMs);
  // Deliberately NOT unref'd: the scheduler must keep ticking as long
  // as the server process lives (the HTTP listener keeps the loop
  // alive anyway; unref would risk a quiet process never scheduling).
  return timer;
}
