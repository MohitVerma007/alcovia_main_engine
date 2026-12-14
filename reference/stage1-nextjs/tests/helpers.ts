import { createHmac } from "node:crypto";

export const SECRET = "test_webhook_secret";
export const ADMIN = { authorization: "Bearer test_admin_key" };

export const notes = {
  student_name: "Rahul Sharma",
  student_phone: "9876500001",
  parent_name: "Sunita Sharma",
  parent_phone: "98765 00002",
  parent_email: "Sunita@Example.com",
};

export function paymentRequest(opts: { eventId?: string; paymentId?: string; event?: string; notes?: object; sign?: boolean } = {}) {
  const body = JSON.stringify({
    event: opts.event ?? "payment.captured",
    payload: { payment: { entity: { id: opts.paymentId ?? "pay_001", notes: opts.notes ?? notes } } },
  });
  const sig = opts.sign === false ? "bad" : createHmac("sha256", SECRET).update(body).digest("hex");
  return new Request("http://localhost/api/webhooks/payment", {
    method: "POST",
    headers: { "x-razorpay-signature": sig, "x-razorpay-event-id": opts.eventId ?? "evt_001", "content-type": "application/json" },
    body,
  });
}

export function trialRequest(body: object = notes, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/admin/trials", {
    method: "POST",
    headers: { ...ADMIN, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
