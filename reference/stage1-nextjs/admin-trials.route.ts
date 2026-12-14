import { createHash } from "node:crypto";
import { z } from "zod";
import { isAdmin } from "@/lib/auth";
import { getDb } from "@/lib/db/client";
import {
  DuplicateTrigger,
  findStudentByTriggerKey,
  NoActiveCro,
  startOnboardingTx,
  UnknownCro,
} from "@/lib/services/onboarding";
import { contactsSchema } from "@/lib/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = contactsSchema.extend({
  cro_id: z.string().uuid().nullish(),
  idempotency_key: z.string().min(8).max(100).optional(),
});

const json = (body: unknown, status = 200) => Response.json(body, { status });

export async function POST(req: Request) {
  if (!isAdmin(req)) return json({ error: "unauthorized" }, 401);

  let body: z.infer<typeof bodySchema>;
  try {
    body = bodySchema.parse(await req.json());
  } catch (e) {
    return json({ error: "invalid request", issues: e instanceof z.ZodError ? e.issues : undefined }, 400);
  }

  // The admin UI sends one key per form render, so a double click replays the same key.
  // Without a key we derive one from the person, so the same student+parent never gets two trials.
  const key =
    req.headers.get("idempotency-key") ??
    body.idempotency_key ??
    "derived:" + createHash("sha256").update(`${body.student_name.toLowerCase()}|${body.parent_phone}`).digest("hex").slice(0, 32);
  const triggerKey = `trial:${key}`;

  try {
    const { studentId } = await getDb().transaction((tx) =>
      startOnboardingTx(tx, {
        trigger: { type: "TRIAL", key: triggerKey },
        contacts: body,
        croId: body.cro_id,
        actor: "admin",
      }),
    );
    return json({ status: "created", studentId }, 201);
  } catch (e) {
    if (e instanceof DuplicateTrigger) {
      return json({ status: "duplicate", studentId: await findStudentByTriggerKey(triggerKey) });
    }
    if (e instanceof UnknownCro) return json({ error: e.message }, 400);
    if (e instanceof NoActiveCro) return json({ error: e.message }, 503);
    console.error("[admin-trials] unexpected failure", e);
    return json({ error: "internal error" }, 500);
  }
}
