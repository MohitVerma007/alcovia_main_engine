import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { safeEqual } from "@/lib/auth";
import { getDb } from "@/lib/db/client";
import { paymentEvents } from "@/lib/db/schema";
import {
  DuplicateTrigger,
  findStudentByTriggerKey,
  NoActiveCro,
  startOnboardingTx,
} from "@/lib/services/onboarding";
import { contactsSchema } from "@/lib/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROVIDER = "razorpay";

// Razorpay-shaped payload. Student/parent details travel in payment `notes` (assumption: set at checkout).
const bodySchema = z.object({
  event: z.string(),
  payload: z.object({
    payment: z.object({ entity: z.object({ id: z.string().min(1), notes: z.record(z.string(), z.unknown()).default({}) }) }),
  }),
});

const json = (body: unknown, status = 200) => Response.json(body, { status });

export async function POST(req: Request) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) return json({ error: "webhook secret not configured" }, 500);

  // 1. Authenticity: HMAC over the RAW body, constant-time compare.
  const raw = await req.text();
  const expected = createHmac("sha256", secret).update(raw).digest("hex");
  const given = req.headers.get("x-razorpay-signature") ?? "";
  if (!safeEqual(expected, given)) return json({ error: "invalid signature" }, 401);

  const eventId = req.headers.get("x-razorpay-event-id");
  if (!eventId) return json({ error: "missing x-razorpay-event-id" }, 400);

  let parsed: z.infer<typeof bodySchema>;
  try {
    parsed = bodySchema.parse(JSON.parse(raw));
  } catch {
    return json({ error: "malformed payload" }, 400);
  }
  // Only a captured payment starts onboarding; everything else is acknowledged and ignored.
  if (parsed.event !== "payment.captured") return json({ status: "ignored", event: parsed.event });

  const payment = parsed.payload.payment.entity;
  const contacts = contactsSchema.safeParse(payment.notes);
  if (!contacts.success) return json({ error: "payment notes missing valid student/parent details", issues: contacts.error.issues }, 422);

  // Two layers of dedupe: the gateway event id (retries of the same webhook) and the payment id
  // (different events about the same payment, e.g. authorized then captured).
  const triggerKey = `payment:${PROVIDER}:${payment.id}`;
  const db = getDb();

  try {
    const result = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(paymentEvents)
        .values({ provider: PROVIDER, eventId, payload: JSON.parse(raw), signatureOk: true })
        .onConflictDoNothing({ target: [paymentEvents.provider, paymentEvents.eventId] })
        .returning({ id: paymentEvents.id });
      if (inserted.length === 0) return { status: "duplicate" as const, reason: "event" };

      const { studentId } = await startOnboardingTx(tx, {
        trigger: { type: "PAYMENT", key: triggerKey },
        contacts: contacts.data,
        actor: "system:payment-webhook",
        metadata: { gatewayEventId: eventId, paymentId: payment.id },
      });
      await tx.update(paymentEvents).set({ studentId }).where(eq(paymentEvents.id, inserted[0].id));
      return { status: "created" as const, studentId };
    });
    return json(result, result.status === "created" ? 201 : 200);
  } catch (e) {
    if (e instanceof DuplicateTrigger) {
      // Same payment arrived under a new event id. Keep an audit row linked to the existing student.
      const studentId = await findStudentByTriggerKey(triggerKey);
      await db
        .insert(paymentEvents)
        .values({ provider: PROVIDER, eventId, payload: JSON.parse(raw), signatureOk: true, studentId })
        .onConflictDoNothing({ target: [paymentEvents.provider, paymentEvents.eventId] });
      return json({ status: "duplicate", reason: "payment", studentId });
    }
    if (e instanceof NoActiveCro) {
      // 5xx on purpose: the whole transaction rolled back, so the gateway retries and nothing is lost.
      console.error("[payment-webhook] no active CRO; asking gateway to retry", { eventId });
      return json({ error: "no active CRO" }, 503);
    }
    console.error("[payment-webhook] unexpected failure", e);
    return json({ error: "internal error" }, 500);
  }
}
