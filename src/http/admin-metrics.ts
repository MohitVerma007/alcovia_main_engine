import type { FastifyInstance } from 'fastify';
import { getDb } from '../db/client.js';
import { escapeHtml, renderAdminPage } from '../admin-ui/html.js';

interface MetricCard {
  label: string;
  value: string;
  definition: string;
}

function percentage(numerator: number, denominator: number): string {
  return denominator === 0 ? '—' : `${(100 * numerator / denominator).toFixed(1)}% (${numerator}/${denominator})`;
}

function duration(seconds: number | null): string {
  if (seconds === null) return '—';
  const minutes = Math.round(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainingMinutes = minutes % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${remainingMinutes}m`;
  return `${remainingMinutes}m`;
}

function renderMetricCards(cards: MetricCard[]): string {
  return cards.map((card) => `<article class="card"><h2>${escapeHtml(card.label)}</h2><p><strong>${escapeHtml(card.value)}</strong></p><p class="muted">${escapeHtml(card.definition)}</p></article>`).join('');
}

export function registerAdminMetricsRoutes(app: FastifyInstance): void {
  app.get('/admin/metrics', async (request, reply) => {
    try {
      const db = getDb();
      const [paymentToForm] = await db<{ medianSeconds: number | null; p90Seconds: number | null }[]>`
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (form_submitted_at-created_at)))::float8 AS "medianSeconds",
               percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM (form_submitted_at-created_at)))::float8 AS "p90Seconds"
          FROM students WHERE trigger_type='PAYMENT' AND form_submitted_at IS NOT NULL
      `;
      const [formLogin] = await db<{ forms: number; logins: number }[]>`
        SELECT count(*)::int AS forms,
               count(*) FILTER (WHERE first_login_at IS NOT NULL AND first_login_at >= form_submitted_at)::int AS logins
          FROM students WHERE form_submitted_at IS NOT NULL
      `;
      const [reminders] = await db<{ completedForms: number; reminderJobs: number }[]>`
        SELECT (SELECT count(*)::int FROM students WHERE form_submitted_at IS NOT NULL) AS "completedForms",
               (SELECT count(*)::int FROM scheduled_jobs j JOIN students s ON s.id=j.student_id
                 WHERE s.form_submitted_at IS NOT NULL AND j.job_type='PARENT_FORM_REMINDER' AND j.status='DONE') AS "reminderJobs"
      `;
      const sendRates = await db<{ channel: string; attempted: number; failed: number }[]>`
        SELECT channel,
               count(*) FILTER (WHERE attempts>0 AND status IN ('DELIVERED','FAILED','BOUNCED','INVALID_NUMBER'))::int AS attempted,
               count(*) FILTER (WHERE attempts>0 AND status IN ('FAILED','BOUNCED','INVALID_NUMBER'))::int AS failed
          FROM notifications GROUP BY channel ORDER BY channel
      `;
      const [stuck] = await db<{ count: number }[]>`
        SELECT count(*)::int AS count FROM students s JOIN automation_configs c ON c.key='stuck_threshold_hours'
         WHERE c.value ? s.status
           AND virtual_now()-s.status_changed_at > ((c.value->>s.status)::double precision * interval '1 hour')
      `;
      const [escalation] = await db<{ total: number; escalated: number }[]>`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM scheduled_jobs j WHERE j.student_id=s.id AND j.job_type='CRO_ESCALATION' AND j.status='DONE'
               ))::int AS escalated
          FROM students s
      `;
      const conversion = await db<{ triggerType: string; total: number; converted: number }[]>`
        SELECT trigger_type AS "triggerType", count(*)::int AS total,
               count(*) FILTER (WHERE first_login_at IS NOT NULL)::int AS converted
          FROM students GROUP BY trigger_type ORDER BY trigger_type
      `;

      const cards: MetricCard[] = [
        { label: 'Payment → form completion', value: `Median ${duration(paymentToForm?.medianSeconds ?? null)} · p90 ${duration(paymentToForm?.p90Seconds ?? null)}`,
          definition: 'Elapsed time from a PAYMENT student created_at timestamp to form_submitted_at, among paid students who submitted the form.' },
        { label: 'Form → first login', value: percentage(formLogin?.logins ?? 0, formLogin?.forms ?? 0),
          definition: 'Students with first_login_at divided by students with form_submitted_at. First login is the authoritative activation signal.' },
        { label: 'Reminders per completed form', value: reminders?.completedForms
          ? (reminders.reminderJobs / reminders.completedForms).toFixed(2) : '—',
          definition: 'DONE PARENT_FORM_REMINDER jobs for students with a submitted form, divided by completed forms.' },
        { label: 'Students over stuck threshold', value: String(stuck?.count ?? 0),
          definition: 'Current students whose virtual time in stage exceeds the configured threshold for that stage; same threshold rule as Needs attention.' },
        { label: 'CRO escalation rate', value: percentage(escalation?.escalated ?? 0, escalation?.total ?? 0),
          definition: 'Students with at least one DONE CRO_ESCALATION job divided by all students created from payment or trial triggers.' },
        ...conversion.map((row) => ({
          label: `${row.triggerType === 'PAYMENT' ? 'Paid' : 'Trial'} first-login conversion`,
          value: percentage(row.converted, row.total),
          definition: `Students of this trigger type with first_login_at, divided by all ${row.triggerType.toLowerCase()} students.`,
        })),
      ];
      const rates = sendRates.map((row) => `<tr><td>${escapeHtml(row.channel)}</td><td>${escapeHtml(percentage(row.failed, row.attempted))}</td><td>${row.failed} failed of ${row.attempted} terminal delivery outcomes</td></tr>`).join('');
      const body = `<h1>Operational metrics</h1><p class="muted">Metrics are computed from the current database and virtual clock. Empty denominators display as an em dash.</p>
        <section class="details">${renderMetricCards(cards)}</section>
        <section><h2>Failed-send rate by channel</h2><p>Definition: terminal FAILED, BOUNCED or INVALID_NUMBER notification rows divided by terminal DELIVERED or failed rows with at least one attempt. PENDING and CANCELLED rows are excluded.</p>
        <div class="table-wrap"><table><thead><tr><th>Channel</th><th>Failure rate</th><th>Outcomes</th></tr></thead><tbody>${rates || '<tr><td colspan="3">No delivery outcomes yet.</td></tr>'}</tbody></table></div></section>`;
      return reply.type('text/html; charset=utf-8').send(renderAdminPage({
        title: 'Operational metrics', body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken,
      }));
    } catch (error) {
      request.log.error({ err: error }, 'Admin metrics query failed');
      return reply.code(500).type('text/html; charset=utf-8').send('Metrics are temporarily unavailable');
    }
  });
}
