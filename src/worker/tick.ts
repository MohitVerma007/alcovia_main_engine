import type { Sql } from '../db/client.js';
import { claimJobs, LeaseLost, processJob } from '../domain/jobs/engine.js';
import { deliverDue } from '../domain/notifications/deliver.js';
import { startMonitoringSweep, sweepStuckStudents } from '../domain/engagement.js';

export interface TickOptions {
  workerId: string;
}

export interface TickResult {
  jobsProcessed: number;
  notificationsProcessed: number;
  rounds: number;
}

const MAX_ROUNDS = 20;

/** Drains durable work until idle or the bounded round cap. */
export async function runTick(sql: Sql, options: TickOptions): Promise<TickResult> {
  if (!options.workerId.trim()) throw new TypeError('Worker id is required');
  await sweepStuckStudents(sql);
  await startMonitoringSweep(sql);
  const result: TickResult = { jobsProcessed: 0, notificationsProcessed: 0, rounds: 0 };
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const jobs = await claimJobs(sql, options.workerId);
    for (const job of jobs) {
      try {
        await processJob(sql, job, options.workerId);
      } catch (error) {
        if (!(error instanceof LeaseLost)) throw error;
      }
      result.jobsProcessed += 1;
    }
    const notifications = await deliverDue(sql);
    result.notificationsProcessed += notifications;
    result.rounds = round + 1;
    if (jobs.length === 0 && notifications === 0) break;
  }
  return result;
}
