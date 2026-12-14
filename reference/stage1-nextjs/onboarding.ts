import { eq, sql } from "drizzle-orm";
import { getDb, type Tx } from "@/lib/db/client";
import { onboardingEvents, parents, students } from "@/lib/db/schema";
import type { Contacts } from "@/lib/validate";
import { kickoffParentOnboarding } from "./reminders";

export type Trigger = { type: "PAYMENT" | "TRIAL"; key: string };

export type StartInput = {
  trigger: Trigger;
  contacts: Contacts;
  croId?: string | null;
  actor: string;
  metadata?: Record<string, unknown>;
};

/** Thrown inside a transaction when this trigger already started onboarding. Rolls the tx back. */
export class DuplicateTrigger extends Error {
  constructor(public triggerKey: string) {
    super(`onboarding already started for ${triggerKey}`);
  }
}
export class NoActiveCro extends Error {
  constructor() {
    super("no active CRO available");
  }
}
export class UnknownCro extends Error {
  constructor() {
    super("cro_id not found or inactive");
  }
}

/** Least-loaded active CRO (students not yet ACTIVE). Ties broken by oldest CRO. */
async function pickCro(tx: Tx): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT c.id FROM cros c
    LEFT JOIN students s ON s.cro_id = c.id AND s.status <> 'ACTIVE'
    WHERE c.active
    GROUP BY c.id
    ORDER BY count(s.id), c.created_at
    LIMIT 1`);
  if (rows.length === 0) throw new NoActiveCro();
  return rows[0].id;
}

async function resolveCro(tx: Tx, croId?: string | null): Promise<string> {
  if (!croId) return pickCro(tx);
  const rows = await tx.execute<{ id: string }>(sql`SELECT id FROM cros WHERE id = ${croId} AND active`);
  if (rows.length === 0) throw new UnknownCro();
  return croId;
}

/**
 * The ONE entry point for both triggers (payment webhook, admin trial).
 * Runs inside the caller's transaction so the trigger record (payment_events row / admin request)
 * and the student are committed together: a crash can never record an event without its student.
 *
 * Idempotency: students.trigger_key is UNIQUE. A second call with the same key inserts nothing and
 * throws DuplicateTrigger, which the caller turns into "already done".
 */
export async function startOnboardingTx(tx: Tx, input: StartInput): Promise<{ studentId: string }> {
  const { trigger, contacts, actor } = input;
  const croId = await resolveCro(tx, input.croId);

  const [parent] = await tx
    .insert(parents)
    .values({ name: contacts.parent_name, phone: contacts.parent_phone, email: contacts.parent_email })
    .returning({ id: parents.id });

  const inserted = await tx
    .insert(students)
    .values({
      name: contacts.student_name,
      phone: contacts.student_phone ?? null,
      parentId: parent.id,
      croId,
      triggerType: trigger.type,
      triggerKey: trigger.key,
    })
    .onConflictDoNothing({ target: students.triggerKey })
    .returning({ id: students.id });

  if (inserted.length === 0) throw new DuplicateTrigger(trigger.key);
  const studentId = inserted[0].id;

  await tx.insert(onboardingEvents).values({
    studentId,
    eventType: trigger.type === "PAYMENT" ? "PAYMENT_SUCCEEDED" : "TRIAL_GRANTED",
    fromStatus: null,
    toStatus: "PARENT_FORM_PENDING",
    actor,
    metadata: { triggerKey: trigger.key, ...(input.metadata ?? {}) },
  });

  // Stage 2, same transaction: if anything here fails the student is not created either, so the trigger is retried whole.
  await kickoffParentOnboarding(tx, studentId);
  return { studentId };
}

export async function findStudentByTriggerKey(key: string): Promise<string | null> {
  const [row] = await getDb().select({ id: students.id }).from(students).where(eq(students.triggerKey, key));
  return row?.id ?? null;
}
