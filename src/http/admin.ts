import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { STATUSES } from '../domain/state.js';
import { escapeHtml, renderAdminPage } from '../admin-ui/html.js';

const pageSize = 50;
const filterSchema = z.object({
  stage: z.enum(STATUSES).optional(),
  attention: z.enum(['any', 'yes', 'no']).default('any'),
  paused: z.enum(['any', 'yes', 'no']).default('any'),
  trigger: z.enum(['any', 'PAYMENT', 'TRIAL']).default('any'),
  search: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
}).strict();
const studentParamSchema = z.object({ id: z.string().uuid() }).strict();

interface PipelineRow {
  id: string;
  name: string;
  phone: string | null;
  parentName: string;
  parentPhone: string;
  parentEmail: string;
  croName: string;
  stage: string;
  stageSeconds: number;
  automationPaused: boolean;
  needsAttention: boolean;
  attentionReason: string | null;
  lastNotificationStatus: string | null;
  triggerType: string;
}

function duration(seconds: number): string {
  const totalMinutes = Math.max(0, Math.floor(seconds / 60));
  if (totalMinutes < 1) return 'less than a minute';
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function fmtDate(value: Date | null): string {
  return value ? value.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC') : '—';
}

function queryString(filters: z.infer<typeof filterSchema>, page: number): string {
  const params = new URLSearchParams();
  if (filters.stage) params.set('stage', filters.stage);
  if (filters.attention !== 'any') params.set('attention', filters.attention);
  if (filters.paused !== 'any') params.set('paused', filters.paused);
  if (filters.trigger !== 'any') params.set('trigger', filters.trigger);
  if (filters.search) params.set('search', filters.search);
  params.set('page', String(page));
  return `/admin?${params.toString()}`;
}

function selected(value: string, option: string): string {
  return value === option ? ' selected' : '';
}

function pipelineBody(input: {
  rows: PipelineRow[];
  counts: Record<string, number>;
  total: number;
  filters: z.infer<typeof filterSchema>;
  csrf: string;
}): string {
  const { filters } = input;
  const funnel = STATUSES.map((status) => `<a href="${queryString({ ...filters, stage: status }, 1)}"><span>${escapeHtml(status.replaceAll('_', ' '))}</span><b>${input.counts[status] ?? 0}</b></a>`).join('');
  const rows = input.rows.map((row) => `<tr>
    <td><a href="/admin/students/${encodeURIComponent(row.id)}">${escapeHtml(row.name)}</a><br><span class="muted">${escapeHtml(row.phone ?? 'No student phone')}</span></td>
    <td>${escapeHtml(row.parentName)}<br><span class="muted">${escapeHtml(row.parentPhone)} · ${escapeHtml(row.parentEmail)}</span></td>
    <td>${escapeHtml(row.croName)}</td>
    <td><span class="badge">${escapeHtml(row.stage.replaceAll('_', ' '))}</span><br><span class="muted">stuck for ${escapeHtml(duration(row.stageSeconds))}</span></td>
    <td>${row.automationPaused ? 'Paused' : 'Running'}</td>
    <td>${row.needsAttention ? `<span class="badge alert">${escapeHtml(row.attentionReason ?? 'Needs attention')}</span>` : '—'}</td>
    <td>${escapeHtml(row.lastNotificationStatus ?? '—')}</td>
    <td>${escapeHtml(row.triggerType)}</td>
  </tr>`).join('');
  const stageOptions = [`<option value="">All stages</option>`, ...STATUSES.map((status) => `<option value="${status}"${filters.stage === status ? ' selected' : ''}>${escapeHtml(status.replaceAll('_', ' '))}</option>`)].join('');
  const start = input.total === 0 ? 0 : (filters.page - 1) * pageSize + 1;
  const end = Math.min(filters.page * pageSize, input.total);
  const previous = filters.page > 1 ? `<a href="${queryString(filters, filters.page - 1)}">Previous</a>` : '<span class="muted">Previous</span>';
  const next = end < input.total ? `<a href="${queryString(filters, filters.page + 1)}">Next</a>` : '<span class="muted">Next</span>';

  return `<h1>Pipeline</h1><p class="muted">${input.total} students · sorted by longest time in stage</p>
    <section class="funnel" aria-label="Student counts by stage">${funnel}</section>
    <form class="filters" method="get" action="/admin">
      <label>Stage<select name="stage">${stageOptions}</select></label>
      <label>Attention<select name="attention"><option value="any"${selected(filters.attention, 'any')}>Any</option><option value="yes"${selected(filters.attention, 'yes')}>Needs attention</option><option value="no"${selected(filters.attention, 'no')}>No attention</option></select></label>
      <label>Automation<select name="paused"><option value="any"${selected(filters.paused, 'any')}>Any</option><option value="yes"${selected(filters.paused, 'yes')}>Paused</option><option value="no"${selected(filters.paused, 'no')}>Running</option></select></label>
      <label>Trigger<select name="trigger"><option value="any"${selected(filters.trigger, 'any')}>Any trigger</option><option value="PAYMENT"${selected(filters.trigger, 'PAYMENT')}>Payment</option><option value="TRIAL"${selected(filters.trigger, 'TRIAL')}>Trial</option></select></label>
      <label>Search<input name="search" value="${escapeHtml(filters.search)}" placeholder="Student, parent, phone, email"></label>
      <button type="submit">Filter</button>
    </form>
    <div class="table-wrap"><table><thead><tr><th>Student</th><th>Parent</th><th>CRO</th><th>Stage</th><th>Automation</th><th>Attention</th><th>Last notification</th><th>Trigger</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="8">No students match these filters.</td></tr>'}</tbody></table></div>
    <div class="pagination">${previous}<span>Showing ${start}–${end} of ${input.total}</span>${next}</div>`;
}

function jsonText(value: unknown): string {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function registerAdminPageRoutes(app: FastifyInstance): void {
  app.get('/admin', async (request, reply) => {
    const parsed = filterSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).type('text/html; charset=utf-8').send('Invalid pipeline filters');
    const filters = parsed.data;
    const stage = filters.stage ?? null;
    const attention = filters.attention === 'any' ? null : filters.attention === 'yes';
    const paused = filters.paused === 'any' ? null : filters.paused === 'yes';
    const trigger = filters.trigger === 'any' ? null : filters.trigger;
    const search = filters.search || null;
    try {
      const db = getDb();
      const [counts, countRows, rows] = await Promise.all([
        db<{ status: string; count: number }[]>`SELECT status, count(*)::int AS count FROM students GROUP BY status`,
        db<{ total: number }[]>`
          SELECT count(*)::int AS total FROM students s
            JOIN parents p ON p.id = s.parent_id JOIN cros c ON c.id = s.cro_id
           WHERE (${stage}::text IS NULL OR s.status = ${stage})
             AND (${attention}::boolean IS NULL OR s.needs_attention = ${attention})
             AND (${paused}::boolean IS NULL OR s.automation_paused = ${paused})
             AND (${trigger}::text IS NULL OR s.trigger_type = ${trigger})
             AND (${search}::text IS NULL OR concat_ws(' ', s.name, s.phone, p.name, p.phone, p.email, c.name) ILIKE ('%' || ${search} || '%'))
        `,
        db<PipelineRow[]>`
          SELECT s.id, s.name, s.phone, p.name AS "parentName", p.phone AS "parentPhone", p.email AS "parentEmail",
                 c.name AS "croName", s.status AS stage,
                 extract(epoch FROM (virtual_now() - s.status_changed_at))::float8 AS "stageSeconds",
                 s.automation_paused AS "automationPaused", s.needs_attention AS "needsAttention",
                 s.attention_reason AS "attentionReason", latest.status AS "lastNotificationStatus", s.trigger_type AS "triggerType"
            FROM students s JOIN parents p ON p.id = s.parent_id JOIN cros c ON c.id = s.cro_id
            LEFT JOIN LATERAL (
              SELECT n.status FROM notifications n WHERE n.student_id = s.id
               ORDER BY n.created_at DESC, n.id DESC LIMIT 1
            ) latest ON TRUE
           WHERE (${stage}::text IS NULL OR s.status = ${stage})
             AND (${attention}::boolean IS NULL OR s.needs_attention = ${attention})
             AND (${paused}::boolean IS NULL OR s.automation_paused = ${paused})
             AND (${trigger}::text IS NULL OR s.trigger_type = ${trigger})
             AND (${search}::text IS NULL OR concat_ws(' ', s.name, s.phone, p.name, p.phone, p.email, c.name) ILIKE ('%' || ${search} || '%'))
           ORDER BY s.status_changed_at ASC, s.id
           LIMIT ${pageSize} OFFSET ${(filters.page - 1) * pageSize}
        `,
      ]);
      const countMap = Object.fromEntries(counts.map(({ status, count }) => [status, count]));
      const body = pipelineBody({ rows, counts: countMap, total: countRows[0]?.total ?? 0, filters, csrf: request.adminSession!.csrfToken });
      return reply.type('text/html; charset=utf-8').send(renderAdminPage({ title: 'Pipeline', body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken }));
    } catch (error) {
      request.log.error({ err: error }, 'Admin pipeline query failed');
      return reply.code(500).type('text/html; charset=utf-8').send('Pipeline is temporarily unavailable');
    }
  });

  app.get('/admin/students/:id', async (request, reply) => {
    const params = studentParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).type('text/html; charset=utf-8').send('Student not found');
    try {
      const db = getDb();
      const [student] = await db<{
        id: string; name: string; phone: string | null; status: string; statusChangedAt: Date; stageSeconds: number;
        automationPaused: boolean; needsAttention: boolean; attentionReason: string | null; triggerType: string; triggerKey: string;
        formSubmittedAt: Date | null; firstLaunchAt: Date | null; firstLoginAt: Date | null; onboardedAt: Date | null;
        parentName: string; parentPhone: string; parentEmail: string; croName: string; croEmail: string; croPhone: string | null;
      }[]>`
        SELECT s.id, s.name, s.phone, s.status, s.status_changed_at AS "statusChangedAt",
               extract(epoch FROM (virtual_now() - s.status_changed_at))::float8 AS "stageSeconds",
               s.automation_paused AS "automationPaused", s.needs_attention AS "needsAttention", s.attention_reason AS "attentionReason",
               s.trigger_type AS "triggerType", s.trigger_key AS "triggerKey", s.form_submitted_at AS "formSubmittedAt",
               s.first_launch_at AS "firstLaunchAt", s.first_login_at AS "firstLoginAt", s.onboarded_at AS "onboardedAt",
               p.name AS "parentName", p.phone AS "parentPhone", p.email AS "parentEmail",
               c.name AS "croName", c.email AS "croEmail", c.phone AS "croPhone"
          FROM students s JOIN parents p ON p.id = s.parent_id JOIN cros c ON c.id = s.cro_id
         WHERE s.id = ${params.data.id}
      `;
      if (!student) return reply.code(404).type('text/html; charset=utf-8').send('Student not found');
      const [events, jobs, submission, answers] = await Promise.all([
        db<{ eventType: string; fromStatus: string | null; toStatus: string; actor: string; createdAt: Date }[]>`
          SELECT event_type AS "eventType", from_status AS "fromStatus", to_status AS "toStatus", actor, created_at AS "createdAt"
            FROM onboarding_events WHERE student_id = ${student.id} ORDER BY id
        `,
        db<{ jobType: string; sequenceNo: number; runAt: Date; originalDueAt: Date; status: string; attempts: number; lastError: string | null }[]>`
          SELECT job_type AS "jobType", sequence_no AS "sequenceNo", run_at AS "runAt", original_due_at AS "originalDueAt",
                 status, attempts, last_error AS "lastError"
            FROM scheduled_jobs WHERE student_id = ${student.id} ORDER BY run_at, created_at, id
        `,
        db<{ studentPhone: string | null; data: unknown; submittedAt: Date }[]>`
          SELECT student_phone AS "studentPhone", data, submitted_at AS "submittedAt"
            FROM parent_form_submissions WHERE student_id = ${student.id}
        `,
        db<{ key: string; text: string; answer: unknown; answeredAt: Date }[]>`
          SELECT question.key, question.text, answer.answer, answer.answered_at AS "answeredAt"
            FROM student_answers answer JOIN questions question ON question.id = answer.question_id
           WHERE answer.student_id = ${student.id} ORDER BY answer.answer_order
        `,
      ]);
      const fact = (label: string, value: unknown) => `<div class="card"><span class="muted">${label}</span><br><strong>${escapeHtml(value ?? '—')}</strong></div>`;
      const body = `<p><a href="/admin">← Back to pipeline</a></p><h1>${escapeHtml(student.name)}</h1>
        <section class="details">
          ${fact('Student ID', student.id)}${fact('Stage', student.status)}${fact('Time in stage', `stuck for ${duration(student.stageSeconds)}`)}
          ${fact('Stage changed at', fmtDate(student.statusChangedAt))}${fact('Automation', student.automationPaused ? 'Paused' : 'Running')}
          ${fact('Attention', student.needsAttention ? student.attentionReason : 'None')}${fact('Trigger', `${student.triggerType} · ${student.triggerKey}`)}
          ${fact('Student phone', student.phone)}${fact('Parent', student.parentName)}${fact('Parent phone', student.parentPhone)}${fact('Parent email', student.parentEmail)}
          ${fact('CRO', student.croName)}${fact('CRO email', student.croEmail)}${fact('CRO phone', student.croPhone)}
          ${fact('Form submitted', fmtDate(student.formSubmittedAt))}${fact('First launch', fmtDate(student.firstLaunchAt))}
          ${fact('First login', fmtDate(student.firstLoginAt))}${fact('Onboarded', fmtDate(student.onboardedAt))}
        </section>
        <section><h2>Stage timeline</h2><ul class="timeline">${events.map((event) => `<li><strong>${escapeHtml(event.eventType)}</strong> · ${escapeHtml(event.fromStatus ?? '—')} → ${escapeHtml(event.toStatus)}<br><span class="muted">${escapeHtml(event.actor)} · ${escapeHtml(fmtDate(event.createdAt))}</span></li>`).join('') || '<li>No events recorded.</li>'}</ul></section>
        <section><h2>Scheduled jobs</h2><div class="table-wrap"><table><thead><tr><th>Job</th><th>Seq</th><th>Run at</th><th>Original due</th><th>Status</th><th>Attempts</th><th>Last error</th></tr></thead><tbody>
          ${jobs.map((job) => `<tr><td>${escapeHtml(job.jobType)}</td><td>${job.sequenceNo}</td><td>${escapeHtml(fmtDate(job.runAt))}</td><td>${escapeHtml(fmtDate(job.originalDueAt))}</td><td>${escapeHtml(job.status)}</td><td>${job.attempts}</td><td>${escapeHtml(job.lastError ?? '—')}</td></tr>`).join('') || '<tr><td colspan="7">No jobs recorded.</td></tr>'}
        </tbody></table></div></section>
        <section><h2>Parent form submission</h2>${submission[0] ? `<div class="card"><p>Submitted ${escapeHtml(fmtDate(submission[0].submittedAt))} · student phone ${escapeHtml(submission[0].studentPhone ?? 'not provided')}</p><pre>${escapeHtml(jsonText(submission[0].data))}</pre></div>` : '<p class="muted">No form submission yet.</p>'}</section>
        <section><h2>Answers</h2><div class="table-wrap"><table><thead><tr><th>Question</th><th>Answer</th><th>Answered at</th></tr></thead><tbody>
          ${answers.map((answer) => `<tr><td>${escapeHtml(answer.text)}<br><span class="muted">${escapeHtml(answer.key)}</span></td><td><pre>${escapeHtml(jsonText(answer.answer))}</pre></td><td>${escapeHtml(fmtDate(answer.answeredAt))}</td></tr>`).join('') || '<tr><td colspan="3">No answers recorded.</td></tr>'}
        </tbody></table></div></section>`;
      return reply.type('text/html; charset=utf-8').send(renderAdminPage({ title: student.name, body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken }));
    } catch (error) {
      request.log.error({ err: error }, 'Admin student detail query failed');
      return reply.code(500).type('text/html; charset=utf-8').send('Student details are temporarily unavailable');
    }
  });
}
