import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { getEnv } from '../config/env.js';
import { closeDb, getDb } from '../db/client.js';
import { runTick } from './tick.js';
import { registerReminderHandlers } from '../domain/jobs/handlers/reminders.js';
import { registerStudyLogHandler } from '../domain/jobs/handlers/study-log.js';
import { registerInactivityHandler } from '../domain/jobs/handlers/inactivity.js';

async function main(): Promise<void> {
  registerReminderHandlers();
  registerStudyLogHandler();
  registerInactivityHandler();
  const env = getEnv();
  const workerId = `${hostname()}:${process.pid}`;
  let stopping = false;
  let wakePoll: (() => void) | undefined;
  const stop = (signal: NodeJS.Signals): void => {
    console.info(JSON.stringify({ event: 'worker_stop_requested', signal, workerId }));
    stopping = true;
    wakePoll?.();
  };
  const onSigterm = (): void => stop('SIGTERM');
  const onSigint = (): void => stop('SIGINT');
  process.once('SIGTERM', onSigterm);
  process.once('SIGINT', onSigint);

  try {
    while (!stopping) {
      try {
        const summary = await runTick(getDb(), { workerId });
        console.info(JSON.stringify({ event: 'worker_tick_complete', workerId, ...summary }));
      } catch (error) {
        console.error(JSON.stringify({
          event: 'worker_tick_error', workerId,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
      if (stopping) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakePoll = undefined;
          resolve();
        }, env.WORKER_POLL_SECONDS * 1000);
        wakePoll = () => {
          clearTimeout(timer);
          wakePoll = undefined;
          resolve();
        };
      });
    }
  } finally {
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
    await closeDb();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error('Worker stopped unexpectedly:', error);
    process.exitCode = 1;
  });
}
