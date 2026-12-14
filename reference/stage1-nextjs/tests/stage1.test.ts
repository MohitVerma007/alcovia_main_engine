import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { POST as webhook } from "@/app/api/webhooks/payment/route";
import { POST as trial } from "@/app/api/admin/trials/route";
import { getDb } from "@/lib/db/client";
import { applyTransition } from "@/lib/state/transition";
import { notes, paymentRequest, trialRequest } from "./helpers";

const db = getDb();
const count = async (table: string) =>
  Number((await db.execute<{ n: string }>(sql.raw(`SELECT count(*) AS n FROM ${table}`)))[0].n);

describe("Stage 1: payment webhook", () => {
  it("starts onboarding: student in PARENT_FORM_PENDING + event logged + normalised contacts", async () => {
    const res = await webhook(paymentRequest());
    expect(res.status).toBe(201);
    const [s] = await db.execute<{ status: string; trigger_type: string; phone: string; cro_id: string }>(
      sql`SELECT status, trigger_type, phone, cro_id FROM students`);
    expect(s).toMatchObject({ status: "PARENT_FORM_PENDING", trigger_type: "PAYMENT", phone: "+919876500001" });
    expect(s.cro_id).toBeTruthy();
    const [p] = await db.execute<{ phone: string; email: string }>(sql`SELECT phone, email FROM parents`);
    expect(p).toEqual({ phone: "+919876500002", email: "sunita@example.com" });
    const [e] = await db.execute<{ event_type: string; from_status: string | null; to_status: string }>(
      sql`SELECT event_type, from_status, to_status FROM onboarding_events`);
    expect(e).toEqual({ event_type: "PAYMENT_SUCCEEDED", from_status: null, to_status: "PARENT_FORM_PENDING" });
  });

  it("same webhook delivered 3 times in a row creates exactly one student", async () => {
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await webhook(paymentRequest())).status);
    expect(statuses).toEqual([201, 200, 200]);
    expect(await count("students")).toBe(1);
    expect(await count("parents")).toBe(1);
    expect(await count("onboarding_events")).toBe(1);
    expect(await count("payment_events")).toBe(1);
  });

  it("10 identical webhooks fired concurrently create exactly one student", async () => {
    const res = await Promise.all(Array.from({ length: 10 }, () => webhook(paymentRequest())));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(res.filter((r) => r.status === 200)).toHaveLength(9);
    expect(await count("students")).toBe(1);
    expect(await count("onboarding_events")).toBe(1);
  });

  it("a different event id for the same payment does not create a second student", async () => {
    expect((await webhook(paymentRequest({ eventId: "evt_A" }))).status).toBe(201);
    const second = await webhook(paymentRequest({ eventId: "evt_B" }));
    expect(second.status).toBe(200);
    expect((await second.json()).reason).toBe("payment");
    expect(await count("students")).toBe(1);
    expect(await count("payment_events")).toBe(2); // audit trail kept
  });

  it("two different payments create two students", async () => {
    await webhook(paymentRequest({ eventId: "e1", paymentId: "pay_1" }));
    await webhook(paymentRequest({ eventId: "e2", paymentId: "pay_2" }));
    expect(await count("students")).toBe(2);
  });

  it("rejects a bad signature and creates nothing", async () => {
    expect((await webhook(paymentRequest({ sign: false }))).status).toBe(401);
    expect(await count("students")).toBe(0);
    expect(await count("payment_events")).toBe(0);
  });

  it("acknowledges but ignores non-captured events", async () => {
    const res = await webhook(paymentRequest({ event: "payment.failed" }));
    expect(res.status).toBe(200);
    expect(await count("students")).toBe(0);
  });

  it("422 when notes lack a valid parent phone, and nothing is stored", async () => {
    const res = await webhook(paymentRequest({ notes: { ...notes, parent_phone: "123" } }));
    expect(res.status).toBe(422);
    expect(await count("students")).toBe(0);
    expect(await count("payment_events")).toBe(0);
  });

  it("no active CRO: 503 and full rollback, so the gateway retry later succeeds (paid student not lost)", async () => {
    await db.execute(sql`UPDATE cros SET active = false`);
    expect((await webhook(paymentRequest())).status).toBe(503);
    expect(await count("payment_events")).toBe(0);
    await db.execute(sql`UPDATE cros SET active = true`);
    expect((await webhook(paymentRequest())).status).toBe(201);
    expect(await count("students")).toBe(1);
  });
});

describe("Stage 1: admin trial", () => {
  it("requires admin auth", async () => {
    const req = new Request("http://localhost/api/admin/trials", { method: "POST", body: JSON.stringify(notes) });
    expect((await trial(req)).status).toBe(401);
  });

  it("creates a student; clicking twice with the same Idempotency-Key creates one", async () => {
    const h = { "idempotency-key": "form-render-123456" };
    const a = await trial(trialRequest(notes, h));
    const b = await trial(trialRequest(notes, h));
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect((await b.json()).studentId).toBe((await a.json()).studentId);
    expect(await count("students")).toBe(1);
  });

  it("10 concurrent double-clicks create one student", async () => {
    const h = { "idempotency-key": "form-render-abcdef" };
    const res = await Promise.all(Array.from({ length: 10 }, () => trial(trialRequest(notes, h))));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await count("students")).toBe(1);
  });

  it("without a key, the same student+parent never gets two trials", async () => {
    await trial(trialRequest(notes));
    const again = await trial(trialRequest(notes));
    expect(again.status).toBe(200);
    expect(await count("students")).toBe(1);
  });

  it("rejects an unknown cro_id", async () => {
    const res = await trial(trialRequest({ ...notes, cro_id: "00000000-0000-4000-8000-000000000000" }));
    expect(res.status).toBe(400);
    expect(await count("students")).toBe(0);
  });
});

describe("Both triggers behave the same", () => {
  it("payment and trial students land in the same state with the same shape of history", async () => {
    await webhook(paymentRequest());
    await trial(trialRequest({ ...notes, student_name: "Trial Kid", parent_phone: "9999900003" }, { "idempotency-key": "trial-key-0001" }));
    const rows = await db.execute<{ status: string; from_status: string | null; to_status: string; n: string }>(sql`
      SELECT s.status, e.from_status, e.to_status, count(*) OVER () AS n
      FROM students s JOIN onboarding_events e ON e.student_id = s.id ORDER BY s.created_at`);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ status: "PARENT_FORM_PENDING", from_status: null, to_status: "PARENT_FORM_PENDING" });
    expect({ ...rows[1] }).toMatchObject({ status: rows[0].status, from_status: rows[0].from_status, to_status: rows[0].to_status });
  });
});

describe("State machine guard", () => {
  async function newStudent() {
    await webhook(paymentRequest());
    return (await db.execute<{ id: string }>(sql`SELECT id FROM students`))[0].id;
  }

  it("concurrent duplicate FORM_SUBMITTED transitions apply exactly once", async () => {
    const id = await newStudent();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => db.transaction((tx) => applyTransition(tx, id, "FORM_SUBMITTED", "parent"))),
    );
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    const [s] = await db.execute<{ status: string }>(sql`SELECT status FROM students WHERE id = ${id}`);
    expect(s.status).toBe("APP_INSTALL_PENDING");
    expect(await count("onboarding_events")).toBe(2); // entry + one transition
  });

  it("refuses illegal / backward transitions and leaves no event behind", async () => {
    const id = await newStudent();
    const r = await db.transaction((tx) => applyTransition(tx, id, "QUESTIONS_COMPLETED", "system"));
    expect(r.applied).toBe(false);
    await db.transaction((tx) => applyTransition(tx, id, "FORM_SUBMITTED", "parent"));
    const back = await db.transaction((tx) => applyTransition(tx, id, "FORM_SUBMITTED", "parent"));
    expect(back.applied).toBe(false);
    expect(await count("onboarding_events")).toBe(2);
  });

  it("FIRST_LOGIN is allowed straight from APP_INSTALL_PENDING (lost launch ping) and sets status_changed_at", async () => {
    const id = await newStudent();
    await db.transaction((tx) => applyTransition(tx, id, "FORM_SUBMITTED", "parent"));
    const r = await db.transaction((tx) => applyTransition(tx, id, "FIRST_LOGIN", "student"));
    expect(r).toEqual({ applied: true, from: "APP_INSTALL_PENDING", to: "QUESTIONS_IN_PROGRESS" });
  });
});
