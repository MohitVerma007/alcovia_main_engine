import { createHmac } from 'node:crypto';
import { getEnv } from '../src/config/env.js';

async function main(): Promise<void> {
  const [paymentId, eventId, baseUrl] = process.argv.slice(2);
  if (!paymentId || !eventId || !baseUrl) {
    throw new Error('Usage: node --env-file=.env --import tsx scripts/send-mock-payment.ts <paymentId> <eventId> <baseUrl>');
  }
  const env = getEnv();
  const body = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          notes: {
            student_name: 'Demo Student',
            student_phone: '9876500001',
            parent_name: 'Demo Parent',
            parent_phone: '9876500002',
            parent_email: 'parent@example.test',
          },
        },
      },
    },
  });
  const signature = createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET).update(body).digest('hex');
  const response = await fetch(new URL('/api/webhooks/payment', baseUrl), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-razorpay-signature': signature,
      'x-razorpay-event-id': eventId,
    },
    body,
  });
  console.log(response.status, await response.text());
  if (!response.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error('Mock payment request failed:', error);
  process.exitCode = 1;
});
