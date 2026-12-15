import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { STATUSES } from '../domain/state.js';
import { loadConfig } from '../domain/config.js';
import { escapeHtml, renderAdminPage } from '../admin-ui/html.js';
import { dbNow } from '../lib/clock.js';
import { loadStage6Context } from '../domain/engagement.js';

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
const outboxFilterSchema = z.object({
  status: z.enum(['PENDING', 'SENT', 'DELIVERED', 'FAILED', 'BOUNCED', 'INVALID_NUMBER', 'CANCELLED']).optional(),
  channel: z.enum(['SMS', 'WHATSAPP', 'EMAIL']).optional(),
  role: z.enum(['PARENT', 'STUDENT', 'CRO']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict().refine((v) => !v.from || !v.to || v.from <= v.to, 'from must not be after to');

interface NotificationRow {
  id: string; studentId: string; studentName: string; recipientRole: string; channel: string; recipient: string;
  templateKey: string; status: string; attempts: number; errorCode: string | null; errorMessage: string | null;
  fallbackOf: string | null; body: string; createdAt: Date; sentAt: Date | null;
}

interface AttentionRow {
  key: string; studentId: string; studentName: string; status: string; why: string; since: Date; action: string;
  notificationId: string | null;
}

function fallbackExplanation(row: NotificationRow, parent: NotificationRow | undefined): string {
  if (!parent) return '';
  const parentResult = parent.status === 'FAILED' ? `failed after ${parent.attempts} ${parent.attempts === 1 ? 'attempt' : 'attempts'}` : `ended ${parent.status.toLowerCase()}`;
  const childResult = row.status === 'DELIVERED' ? 'sent' : row.status.toLowerCase();
  const channelName = (channel: string) => channel === 'WHATSAPP' ? 'WhatsApp' : channel;
  return `${channelName(parent.channel)} ${parentResult}; ${channelName(row.channel)} ${childResult}.`;
}

function safeRenderedBody(body: string): string {
  return body.replace(/(\/parent\/)[A-Za-z0-9_-]{30,}(?=\b|[/?#\s]|$)/g, '$1[redacted token]');
}

async function loadAttentionRows(): Promise<AttentionRow[]> {
  const db = getDb();
  const [config, sourceRows, stuckRows] = await Promise.all([
    loadConfig(db),
    db<{ studentId: string; studentName: string; status: string; source: string; reason: string | null; notificationId: string | null; since: Date }[]>`
      SELECT v.student_id AS "studentId", v.name AS "studentName", v.status, v.source, v.reason,
             v.notification_id AS "notificationId",
             COALESCE(CASE WHEN v.source = 'NOTIFICATION' THEN n.failed_at ELSE s.attention_since END, n.created_at, s.status_changed_at) AS since
        FROM v_needs_attention v JOIN students s ON s.id = v.student_id
        LEFT JOIN notifications n ON n.id = v.notification_id
       ORDER BY since NULLS LAST, v.student_id, v.notification_id
    `,
    db<{ studentId: string; studentName: string; status: string; since: Date; seconds: number }[]>`
      SELECT s.id AS "studentId", s.name AS "studentName", s.status, s.status_changed_at AS since,
             extract(epoch FROM (virtual_now() - s.status_changed_at))::float8 AS seconds
        FROM students s
    `,
  ]);
  const items: AttentionRow[] = sourceRows.map((row) => {
    const reason = row.reason ?? '';
    if (row.source === 'NOTIFICATION') {
      const copy: Record<string, [string, string]> = {
        FAILED: ['Message delivery failed', 'Review the error and contact the family through another channel.'],
        BOUNCED: ['Email bounced', 'Verify the email address with the parent and update their contact details.'],
        INVALID_NUMBER: ['Phone number is invalid', 'Confirm the phone number with the parent before retrying.'],
      };
      const [why, action] = copy[reason] ?? ['Notification failed', 'Review the notification and contact details.'];
      return { key: `notification:${row.notificationId}`, studentId: row.studentId, studentName: row.studentName, status: row.status, why: `${why} (${reason})`, since: row.since, action, notificationId: row.notificationId };
    }
    const copy: Record<string, [string, string]> = {
      REMINDERS_EXHAUSTED: ['Parent reminders exhausted', 'Call the parent and confirm they received the onboarding link.'],
      DELIVERY_FAILED: ['All delivery channels failed', 'Call the parent to confirm their contact details and share the link.'],
      INVALID_CONTACT: ['Contact details need verification', 'Confirm the parent phone number or email before resending.'],
      STUCK: ['Student flagged as stuck', 'Review the current stage and contact the family to unblock onboarding.'],
    };
    const [why, action] = copy[reason] ?? ['Student needs attention', 'Review the student journey and contact the family.'];
    return { key: `student:${row.studentId}:${reason}`, studentId: row.studentId, studentName: row.studentName, status: row.status, why, since: row.since, action, notificationId: null };
  });
  const present = new Set(items.map((item) => item.key));
  for (const row of stuckRows) {
    const threshold = config.stuckThresholdHours[row.status];
    if (threshold === undefined || row.seconds <= threshold * 3600 || present.has(`student:${row.studentId}:STUCK`)) continue;
    items.push({ key: `stuck:${row.studentId}`, studentId: row.studentId, studentName: row.studentName, status: row.status,
      why: `Stuck in ${row.status.replaceAll('_', ' ')}`, since: row.since,
      action: 'Review the current stage and contact the family to unblock onboarding.', notificationId: null });
  }
  return items.sort((a, b) => a.since.getTime() - b.since.getTime() || a.key.localeCompare(b.key));
}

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
    <td><input type="checkbox" name="student_check" value="${escapeHtml(row.id)}" aria-label="Select ${escapeHtml(row.name)}"><br><a href="/admin/students/${encodeURIComponent(row.id)}">${escapeHtml(row.name)}</a><br><span class="muted">${escapeHtml(row.phone ?? 'No student phone')}</span></td>
    <td>${escapeHtml(row.parentName)}<br><span class="muted">${escapeHtml(row.parentPhone)} · ${escapeHtml(row.parentEmail)}</span></td>
    <td>${escapeHtml(row.croName)}</td>
    <td><span class="badge">${escapeHtml(row.stage.replaceAll('_', ' '))}</span><br><span class="muted">in stage for ${escapeHtml(duration(row.stageSeconds))}</span></td>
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
    <form id="bulk-automation" method="post" action="/admin/students/bulk-automation">${input.csrf ? `<input type="hidden" name="_csrf" value="${escapeHtml(input.csrf)}">` : ''}<input type="hidden" name="student_ids" value=""><div class="filters"><label>Selected students<select name="action"><option value="pause">Pause automation</option><option value="resume">Resume automation</option></select></label><button type="submit">Apply to selected</button></div>
    <div class="table-wrap"><table><thead><tr><th>Student</th><th>Parent</th><th>CRO</th><th>Stage</th><th>Automation</th><th>Attention</th><th>Last notification</th><th>Trigger</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="8">No students match these filters.</td></tr>'}</tbody></table></div></form>
    <script>document.getElementById('bulk-automation')?.addEventListener('submit',function(event){const form=event.currentTarget;const ids=[...form.querySelectorAll('input[name="student_check"]:checked')].map((item)=>item.value);form.querySelector('input[name="student_ids"]').value=ids.join(',');if(!ids.length){event.preventDefault();alert('Select at least one student.');}});</script>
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
      const [counts, countRows, rows, attentionRows] = await Promise.all([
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
        loadAttentionRows(),
      ]);
      const countMap = Object.fromEntries(counts.map(({ status, count }) => [status, count]));
      const body = pipelineBody({ rows, counts: countMap, total: countRows[0]?.total ?? 0, filters, csrf: request.adminSession!.csrfToken });
      return reply.type('text/html; charset=utf-8').send(renderAdminPage({ title: 'Pipeline', body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken, attentionCount: attentionRows.length }));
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
        id: string; name: string; phone: string | null; status: string; statusChangedAt: Date; stageSeconds: number; pausedSince: Date | null;
        automationPaused: boolean; needsAttention: boolean; attentionReason: string | null; triggerType: string; triggerKey: string;
        formSubmittedAt: Date | null; firstLaunchAt: Date | null; firstLoginAt: Date | null; onboardedAt: Date | null;
        parentName: string; parentPhone: string; parentEmail: string; croName: string; croEmail: string; croPhone: string | null;
      }[]>`
        SELECT s.id, s.name, s.phone, s.status, s.status_changed_at AS "statusChangedAt",
               extract(epoch FROM (virtual_now() - s.status_changed_at))::float8 AS "stageSeconds",
               s.automation_paused AS "automationPaused", paused.created_at AS "pausedSince",
               s.needs_attention AS "needsAttention", s.attention_reason AS "attentionReason",
               s.trigger_type AS "triggerType", s.trigger_key AS "triggerKey", s.form_submitted_at AS "formSubmittedAt",
               s.first_launch_at AS "firstLaunchAt", s.first_login_at AS "firstLoginAt", s.onboarded_at AS "onboardedAt",
               p.name AS "parentName", p.phone AS "parentPhone", p.email AS "parentEmail",
               c.name AS "croName", c.email AS "croEmail", c.phone AS "croPhone"
          FROM students s JOIN parents p ON p.id = s.parent_id JOIN cros c ON c.id = s.cro_id
          LEFT JOIN LATERAL (
            SELECT e.created_at FROM onboarding_events e
             WHERE e.student_id = s.id AND e.event_type = 'PAUSED'
               AND NOT EXISTS (SELECT 1 FROM onboarding_events resumed WHERE resumed.student_id = s.id AND resumed.event_type = 'RESUMED' AND resumed.id > e.id)
             ORDER BY e.id DESC LIMIT 1
          ) paused ON s.automation_paused = TRUE
         WHERE s.id = ${params.data.id}
      `;
      if (!student) return reply.code(404).type('text/html; charset=utf-8').send('Student not found');
      const [events, jobs, submission, answers, notifications, attentionRows, activities, stage6Context] = await Promise.all([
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
        db<NotificationRow[]>`
          SELECT n.id, n.student_id AS "studentId", s.name AS "studentName", n.recipient_role AS "recipientRole",
                 n.channel, n.recipient, n.template_key AS "templateKey", n.status, n.attempts,
                 n.error_code AS "errorCode", n.error_message AS "errorMessage", n.fallback_of AS "fallbackOf",
                 n.body, n.created_at AS "createdAt", n.sent_at AS "sentAt"
            FROM notifications n JOIN students s ON s.id = n.student_id
           WHERE n.student_id = ${student.id} ORDER BY n.created_at, n.id
        `,
        loadAttentionRows(),
        db<{kind:string;eventId:string|null;logDate:string|null;metadata:unknown;createdAt:Date}[]>`
          SELECT kind,event_id AS "eventId",log_date::text AS "logDate",metadata,created_at AS "createdAt"
            FROM activity_logs WHERE student_id=${student.id} ORDER BY created_at DESC,id DESC LIMIT 50
        `,
        (async () => loadStage6Context(db,student.id,await dbNow(db)))(),
      ]);
      const notificationsById = new Map(notifications.map((notification) => [notification.id, notification]));
      const notificationRows = notifications.map((notification) => {
        const parent = notification.fallbackOf ? notificationsById.get(notification.fallbackOf) : undefined;
        const explanation = fallbackExplanation(notification, parent);
        const resend = notification.status === 'FAILED' ? `<form method="post" action="/admin/notifications/${encodeURIComponent(notification.id)}/resend"><input type="hidden" name="_csrf" value="${escapeHtml(request.adminSession!.csrfToken)}"><button>Override: resend failed notification</button></form>` : '—';
        return `<tr id="notification-${escapeHtml(notification.id)}" class="${['FAILED', 'BOUNCED', 'INVALID_NUMBER'].includes(notification.status) ? 'failed' : ''}"><td>${escapeHtml(fmtDate(notification.createdAt))}</td><td>${escapeHtml(notification.recipientRole)} · ${escapeHtml(notification.channel)}<br>${escapeHtml(notification.recipient)}</td><td>${escapeHtml(notification.templateKey)}</td><td>${escapeHtml(notification.status)}</td><td>${notification.attempts}</td><td>${escapeHtml(notification.errorCode ?? notification.errorMessage ?? '—')}</td><td>${parent ? `Fallback of ${escapeHtml(parent.channel)} · ${escapeHtml(explanation)}` : notification.fallbackOf ? `Fallback of ${escapeHtml(notification.fallbackOf)}` : 'Original'}${notification.fallbackOf ? `<br><a href="#notification-${encodeURIComponent(notification.fallbackOf)}">View parent</a>` : ''}</td><td><pre>${escapeHtml(safeRenderedBody(notification.body))}</pre></td><td>${resend}</td></tr>`;
      }).join('');
      const fact = (label: string, value: unknown) => `<div class="card"><span class="muted">${label}</span><br><strong>${escapeHtml(value ?? '—')}</strong></div>`;
      const automationControl = `<section class="card"><h2>Automation controls</h2><p>${student.automationPaused ? `Paused since ${escapeHtml(fmtDate(student.pausedSince))}; jobs and notifications will resume when automation is resumed.` : 'Automation is running.'}</p>
        <form method="post" action="/admin/students/${encodeURIComponent(student.id)}/automation"><input type="hidden" name="_csrf" value="${escapeHtml(request.adminSession!.csrfToken)}"><input type="hidden" name="action" value="${student.automationPaused ? 'resume' : 'pause'}"><button>${student.automationPaused ? 'Resume automation' : 'Pause automation'}</button></form>
        <div class="filters"><form method="post" action="/admin/students/${encodeURIComponent(student.id)}/resend-parent"><input type="hidden" name="_csrf" value="${escapeHtml(request.adminSession!.csrfToken)}"><button>Override: resend parent form link</button></form>
        ${['APP_INSTALL_PENDING','APP_INSTALLED'].includes(student.status) ? `<form method="post" action="/admin/students/${encodeURIComponent(student.id)}/resend-apk"><input type="hidden" name="_csrf" value="${escapeHtml(request.adminSession!.csrfToken)}"><button>Override: resend APK link</button></form>` : ''}</div></section>`;
      const recentParents = stage6Context.recentParentNotifications.map((notification) => `<li>${escapeHtml(fmtDate(notification.createdAt))} · ${escapeHtml(notification.templateKey)} · ${escapeHtml(notification.channel)} · ${escapeHtml(notification.status)}</li>`).join('');
      const activityTimeline = activities.map((activity) => `<li><strong>${escapeHtml(activity.kind)}</strong>${activity.eventId ? ` · event ${escapeHtml(activity.eventId)}` : ''}${activity.logDate ? ` · ${escapeHtml(activity.logDate)}` : ''}<br><span class="muted">${escapeHtml(fmtDate(activity.createdAt))} · ${escapeHtml(jsonText(activity.metadata))}</span></li>`).join('');
      const stage6Panel = `<section class="card"><h2>Engagement and inactivity context</h2><div class="details">
        ${fact('Days inactive',stage6Context.daysInactive)}${fact('Last activity',stage6Context.lastActivityAt ? stage6Context.lastActivityLabel : 'No logged activity')}
        ${fact('Missed study logs · last 7 days',stage6Context.missedStudyLogs)}${fact('Missed sessions · last 7 days',stage6Context.missedSessions)}
        </div><h3>Last 3 parent notifications</h3><ul>${recentParents || '<li>None recorded.</li>'}</ul>
        <h3>Activity timeline</h3><ul class="timeline">${activityTimeline || '<li>No activity recorded.</li>'}</ul></section>`;
      const body = `<p><a href="/admin">← Back to pipeline</a></p><h1>${escapeHtml(student.name)}</h1>
        <section class="details">
          ${fact('Student ID', student.id)}${fact('Stage', student.status)}${fact('Time in stage', `in stage for ${duration(student.stageSeconds)}`)}
          ${fact('Stage changed at', fmtDate(student.statusChangedAt))}${fact('Automation', student.automationPaused ? `Paused since ${fmtDate(student.pausedSince)}` : 'Running')}
          ${fact('Attention', student.needsAttention ? student.attentionReason : 'None')}${fact('Trigger', `${student.triggerType} · ${student.triggerKey}`)}
          ${fact('Student phone', student.phone)}${fact('Parent', student.parentName)}${fact('Parent phone', student.parentPhone)}${fact('Parent email', student.parentEmail)}
          ${fact('CRO', student.croName)}${fact('CRO email', student.croEmail)}${fact('CRO phone', student.croPhone)}
          ${fact('Form submitted', fmtDate(student.formSubmittedAt))}${fact('First launch', fmtDate(student.firstLaunchAt))}
          ${fact('First login', fmtDate(student.firstLoginAt))}${fact('Onboarded', fmtDate(student.onboardedAt))}
        </section>
        ${automationControl}${stage6Panel}<section><h2>Stage timeline</h2><ul class="timeline">${events.map((event) => `<li><strong>${escapeHtml(event.eventType)}</strong> · ${escapeHtml(event.fromStatus ?? '—')} → ${escapeHtml(event.toStatus)}<br><span class="muted">${escapeHtml(event.actor)} · ${escapeHtml(fmtDate(event.createdAt))}</span></li>`).join('') || '<li>No events recorded.</li>'}</ul></section>
        <section><h2>Scheduled jobs</h2><div class="table-wrap"><table><thead><tr><th>Job</th><th>Seq</th><th>Run at</th><th>Original due</th><th>Status</th><th>Attempts</th><th>Last error</th></tr></thead><tbody>
          ${jobs.map((job) => `<tr><td>${escapeHtml(job.jobType)}</td><td>${job.sequenceNo}</td><td>${escapeHtml(fmtDate(job.runAt))}</td><td>${escapeHtml(fmtDate(job.originalDueAt))}</td><td>${escapeHtml(job.status)}</td><td>${job.attempts}</td><td>${escapeHtml(job.lastError ?? '—')}</td></tr>`).join('') || '<tr><td colspan="7">No jobs recorded.</td></tr>'}
        </tbody></table></div></section>
        <section><h2>Parent form submission</h2>${submission[0] ? `<div class="card"><p>Submitted ${escapeHtml(fmtDate(submission[0].submittedAt))} · student phone ${escapeHtml(submission[0].studentPhone ?? 'not provided')}</p><pre>${escapeHtml(jsonText(submission[0].data))}</pre></div>` : '<p class="muted">No form submission yet.</p>'}</section>
        <section><h2>Answers</h2><div class="table-wrap"><table><thead><tr><th>Question</th><th>Answer</th><th>Answered at</th></tr></thead><tbody>
          ${answers.map((answer) => `<tr><td>${escapeHtml(answer.text)}<br><span class="muted">${escapeHtml(answer.key)}</span></td><td><pre>${escapeHtml(jsonText(answer.answer))}</pre></td><td>${escapeHtml(fmtDate(answer.answeredAt))}</td></tr>`).join('') || '<tr><td colspan="3">No answers recorded.</td></tr>'}
        </tbody></table></div></section>
        <section id="notifications"><h2>Notification history</h2><p class="muted">Fallback rows reference the failed parent attempt and are shown in creation order.</p><div class="table-wrap"><table><thead><tr><th>Time</th><th>Recipient</th><th>Template</th><th>Status</th><th>Attempts</th><th>Error</th><th>Fallback chain</th><th>Rendered body</th><th>Action</th></tr></thead><tbody>
          ${notificationRows || '<tr><td colspan="9">No notifications recorded.</td></tr>'}
        </tbody></table></div></section>`;
      return reply.type('text/html; charset=utf-8').send(renderAdminPage({ title: student.name, body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken, attentionCount: attentionRows.length }));
    } catch (error) {
      request.log.error({ err: error }, 'Admin student detail query failed');
      return reply.code(500).type('text/html; charset=utf-8').send('Student details are temporarily unavailable');
    }
  });

  app.get('/admin/attention', async (_request, reply) => {
    try {
      const rows = await loadAttentionRows();
      const body = `<h1>Needs attention</h1><p class="muted">${rows.length} open items · oldest first</p><div class="table-wrap"><table><thead><tr><th>Student</th><th>Stage</th><th>Why</th><th>Since</th><th>Suggested action</th></tr></thead><tbody>
        ${rows.map((row) => `<tr><td><a href="/admin/students/${encodeURIComponent(row.studentId)}">${escapeHtml(row.studentName)}</a>${row.notificationId ? `<br><a href="/admin/students/${encodeURIComponent(row.studentId)}#notification-${encodeURIComponent(row.notificationId)}">View notification</a>` : ''}</td><td>${escapeHtml(row.status.replaceAll('_', ' '))}</td><td>${escapeHtml(row.why)}</td><td>${escapeHtml(fmtDate(row.since))}</td><td>${escapeHtml(row.action)}</td></tr>`).join('') || '<tr><td colspan="5">No open attention items.</td></tr>'}
        </tbody></table></div>`;
      return reply.type('text/html; charset=utf-8').send(renderAdminPage({ title: 'Needs attention', body, admin: _request.adminUser!, csrfToken: _request.adminSession!.csrfToken, attentionCount: rows.length }));
    } catch (error) {
      _request.log.error({ err: error }, 'Admin attention query failed');
      return reply.code(500).type('text/html; charset=utf-8').send('Attention list is temporarily unavailable');
    }
  });

  app.get('/admin/outbox', async (request, reply) => {
    const parsed = outboxFilterSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).type('text/html; charset=utf-8').send('Invalid outbox filters');
    const filters = parsed.data;
    try {
      const db = getDb();
      const [rows, attentionRows] = await Promise.all([
        db<NotificationRow[]>`
          SELECT n.id, n.student_id AS "studentId", s.name AS "studentName", n.recipient_role AS "recipientRole",
                 n.channel, n.recipient, n.template_key AS "templateKey", n.status, n.attempts,
                 n.error_code AS "errorCode", n.error_message AS "errorMessage", n.fallback_of AS "fallbackOf",
                 n.body, n.created_at AS "createdAt", n.sent_at AS "sentAt"
            FROM notifications n JOIN students s ON s.id = n.student_id
           WHERE (${filters.status ?? null}::text IS NULL OR n.status = ${filters.status ?? null})
             AND (${filters.channel ?? null}::text IS NULL OR n.channel = ${filters.channel ?? null})
             AND (${filters.role ?? null}::text IS NULL OR n.recipient_role = ${filters.role ?? null})
             AND (${filters.from ?? null}::date IS NULL OR n.created_at >= ${filters.from ?? null}::date)
             AND (${filters.to ?? null}::date IS NULL OR n.created_at < (${filters.to ?? null}::date + interval '1 day'))
           ORDER BY n.created_at DESC, n.id DESC
        `,
        loadAttentionRows(),
      ]);
      const map = new Map(rows.map((row) => [row.id, row]));
      const body = `<h1>Notification outbox</h1><form class="filters" method="get" action="/admin/outbox">
        <label>Status<select name="status"><option value="">All</option>${['PENDING','SENT','DELIVERED','FAILED','BOUNCED','INVALID_NUMBER','CANCELLED'].map((value) => `<option${selected(filters.status ?? '', value)}>${value}</option>`).join('')}</select></label>
        <label>Channel<select name="channel"><option value="">All</option>${['SMS','WHATSAPP','EMAIL'].map((value) => `<option${selected(filters.channel ?? '', value)}>${value}</option>`).join('')}</select></label>
        <label>Recipient role<select name="role"><option value="">All</option>${['PARENT','STUDENT','CRO'].map((value) => `<option${selected(filters.role ?? '', value)}>${value}</option>`).join('')}</select></label>
        <label>From<input type="date" name="from" value="${escapeHtml(filters.from ?? '')}"></label><label>To<input type="date" name="to" value="${escapeHtml(filters.to ?? '')}"></label><button type="submit">Filter</button>
      </form><p class="muted">${rows.length} notification records · rendered bodies shown as stored</p><div class="table-wrap"><table><thead><tr><th>Time</th><th>Student</th><th>Role</th><th>Channel / recipient</th><th>Template</th><th>Status</th><th>Attempts</th><th>Error</th><th>Fallback</th><th>Rendered body</th></tr></thead><tbody>
        ${rows.map((row) => {
          const parent = row.fallbackOf ? map.get(row.fallbackOf) : undefined;
          return `<tr class="${['FAILED','BOUNCED','INVALID_NUMBER'].includes(row.status) ? 'failed' : ''}"><td>${escapeHtml(fmtDate(row.createdAt))}</td><td><a href="/admin/students/${encodeURIComponent(row.studentId)}">${escapeHtml(row.studentName)}</a></td><td>${escapeHtml(row.recipientRole)}</td><td>${escapeHtml(row.channel)}<br>${escapeHtml(row.recipient)}</td><td>${escapeHtml(row.templateKey)}</td><td>${escapeHtml(row.status)}</td><td>${row.attempts}</td><td>${escapeHtml(row.errorCode ?? row.errorMessage ?? '—')}</td><td>${parent ? `${escapeHtml(parent.channel)} → ${escapeHtml(row.channel)} · ${escapeHtml(fallbackExplanation(row, parent))}` : row.fallbackOf ? `Parent ${escapeHtml(row.fallbackOf)}` : 'Original'}</td><td><pre>${escapeHtml(safeRenderedBody(row.body))}</pre></td></tr>`;
        }).join('') || '<tr><td colspan="10">No notifications match these filters.</td></tr>'}
      </tbody></table></div>`;
      return reply.type('text/html; charset=utf-8').send(renderAdminPage({ title: 'Outbox', body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken, attentionCount: attentionRows.length }));
    } catch (error) {
      request.log.error({ err: error }, 'Admin outbox query failed');
      return reply.code(500).type('text/html; charset=utf-8').send('Outbox is temporarily unavailable');
    }
  });
}
