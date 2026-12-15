import { afterEach, describe, expect, it } from 'vitest';
import { renderAdminPage } from '../src/admin-ui/html.js';

const originalNodeEnv = process.env.NODE_ENV;
const originalSimulatorFlag = process.env.ENABLE_ADMIN_SIMULATORS;

function renderPage(): string {
  return renderAdminPage({
    title: 'Admin',
    body: '<h1>Admin page</h1>',
    admin: { id: 'admin-id', email: 'admin@example.test' },
    csrfToken: 'csrf-token',
  });
}

describe('admin simulator navigation', () => {
  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalSimulatorFlag === undefined) delete process.env.ENABLE_ADMIN_SIMULATORS;
    else process.env.ENABLE_ADMIN_SIMULATORS = originalSimulatorFlag;
  });

  it('shows the link in production when admin simulators are explicitly enabled', () => {
    process.env.NODE_ENV = 'production';
    process.env.ENABLE_ADMIN_SIMULATORS = 'true';

    expect(renderPage()).toContain('<a href="/admin/simulators">Simulators</a>');
  });

  it('hides the link in production when the enable flag is unset', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_ADMIN_SIMULATORS;

    expect(renderPage()).not.toContain('<a href="/admin/simulators">Simulators</a>');
  });
});
