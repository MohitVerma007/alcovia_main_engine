import { sql } from "drizzle-orm";
import type { Tx } from "@/lib/db/client";
import { onboardingEvents } from "@/lib/db/schema";

export const STATUSES = [
  "PARENT_FORM_PENDING",
  "APP_INSTALL_PENDING",
  "APP_INSTALLED",
  "QUESTIONS_IN_PROGRESS",
  "ONBOARDED",
  "ACTIVE",
] as const;
export type Status = (typeof STATUSES)[number];

/** Forward-only transitions. Entry events (payment / trial) have no "from" and live in onboarding.ts. */
export const TRANSITIONS = {
  FORM_SUBMITTED: { from: ["PARENT_FORM_PENDING"], to: "APP_INSTALL_PENDING" },
  APP_LAUNCHED: { from: ["APP_INSTALL_PENDING"], to: "APP_INSTALLED" },
  FIRST_LOGIN: { from: ["APP_INSTALL_PENDING", "APP_INSTALLED"], to: "QUESTIONS_IN_PROGRESS" },
  QUESTIONS_COMPLETED: { from: ["QUESTIONS_IN_PROGRESS"], to: "ONBOARDED" },
  MONITORING_STARTED: { from: ["ONBOARDED"], to: "ACTIVE" },
} as const satisfies Record<string, { from: readonly Status[]; to: Status }>;
export type TransitionEvent = keyof typeof TRANSITIONS;

export type TransitionResult = { applied: false } | { applied: true; from: Status; to: Status };

/**
 * Atomic conditional transition: only moves the student if they are currently in an allowed
 * "from" state. Locks the row, so concurrent duplicates (double submit, retried ping) result in
 * exactly one `applied: true`. The status change and its onboarding_events row are written in the
 * caller's transaction, so the admin stage can never drift from the event log.
 */
export async function applyTransition(
  tx: Tx,
  studentId: string,
  event: TransitionEvent,
  actor: string,
  metadata: Record<string, unknown> = {},
): Promise<TransitionResult> {
  const { from, to } = TRANSITIONS[event];
  const fromList = sql.join(from.map((f) => sql`${f}`), sql`, `);

  const rows = await tx.execute<{ from_status: Status }>(sql`
    WITH old AS (SELECT status FROM students WHERE id = ${studentId} FOR UPDATE)
    UPDATE students s
       SET status = ${to}, status_changed_at = virtual_now(), updated_at = virtual_now()
      FROM old
     WHERE s.id = ${studentId} AND s.status IN (${fromList})
 RETURNING old.status AS from_status
  `);
  if (rows.length === 0) return { applied: false };

  const fromStatus = rows[0].from_status;
  await tx.insert(onboardingEvents).values({
    studentId,
    eventType: event,
    fromStatus,
    toStatus: to,
    actor,
    metadata,
  });
  return { applied: true, from: fromStatus, to };
}
