import { defineConfig } from 'vitest/config';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgres://alcovia:alcovia@localhost:5432/alcovia_test';
process.env.PAYMENT_WEBHOOK_SECRET ??= 'test-payment-secret';
process.env.ADMIN_API_KEY ??= 'test-admin-key';
process.env.SESSION_SECRET ??= 'test-session-secret';
process.env.TOKEN_SECRET ??= 'test-token-secret';
process.env.APP_API_KEY ??= 'test-app-key';
process.env.APP_BASE_URL ??= 'http://localhost:3000';
process.env.APK_URL ??= 'http://localhost:3000/download/alcovia.apk';

export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 20_000,
    include: ['tests/**/*.test.ts'],
    setupFiles: ['./tests/setup.ts'],
  },
});
