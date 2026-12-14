import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { getDb, withTx, type Tx } from '../db/client.js';
import { loadConfig, saveConfigKey, type Config } from '../domain/config.js';
import { loadQuestions, factsSetForAnswer } from '../domain/decision/persistence.js';
import { nextQuestion, validateQuestionGraph } from '../domain/decision/index.js';
import type { DecisionAnswer, DecisionQuestion } from '../domain/decision/types.js';
import { render } from '../domain/notifications/render.js';
import { escapeHtml, renderAdminPage } from '../admin-ui/html.js';
import { adminPutSchema, upsertQuestion } from './questions.js';

const configKeys = ['reminder_interval_minutes','max_reminders','quiet_hours','token_ttl_hours','channel_order','retry','escalation','stuck_threshold_hours'] as const;
type EditableConfigKey = typeof configKeys[number];
const configFieldSchema = z.object({
  reminder_interval_minutes: z.coerce.number().int().positive(),
  max_reminders: z.coerce.number().int().nonnegative(),
  quiet_timezone: z.string().min(1),
  quiet_from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  quiet_until: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  token_ttl_hours: z.coerce.number().positive(),
  channel_order: z.string().transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean)),
  retry: z.string().transform((value, ctx) => parseJson(value, ctx)),
  escalation: z.string().transform((value, ctx) => parseJson(value, ctx)),
  stuck_threshold_hours: z.string().transform((value, ctx) => parseJson(value, ctx)),
  _csrf: z.string().optional(),
}).strict().transform(({quiet_timezone,quiet_from,quiet_until,...values}) => ({...values,quiet_hours:{timezone:quiet_timezone,send_from:quiet_from,send_until:quiet_until}}));
const templateFormSchema = z.object({ key: z.string().min(1), channel: z.enum(['SMS','WHATSAPP','EMAIL']), subject: z.string().max(500).optional().or(z.literal('')), body: z.string().min(1).max(10000), action: z.enum(['preview','save']), _csrf: z.string().optional() }).strict();
const questionFormSchema = z.object({ questions: z.string().min(2).max(100000), sample_answers: z.string().max(10000).optional(), action: z.enum(['validate','preview','save']), _csrf: z.string().optional() }).strict();
const templateVariables: Record<string, string> = {
  student_name: 'Sample Student', student_phone: '+919000000002', parent_name: 'Sample Parent', parent_phone: '+919000000003',
  parent_email: 'parent@example.test', cro_name: 'Sample CRO', cro_phone: '+919000000004', cro_email: 'cro@example.test',
  link: 'https://example.test/parent/sample-token', ttl_hours: '72', reminder_no: '1', max_reminders: '6', trigger: 'trial',
  apk_url: 'https://example.test/app.apk', escalation_no: '1', completed_at: '2026-12-15 10:00 IST',
};

function parseJson(value: string, ctx: z.RefinementCtx): unknown {
  try { return JSON.parse(value) as unknown; }
  catch { ctx.addIssue({ code: 'custom', message: 'Enter valid JSON' }); return z.NEVER; }
}
function page(request: FastifyRequest, title: string, body: string): string {
  return renderAdminPage({ title, body, admin: request.adminUser!, csrfToken: request.adminSession!.csrfToken });
}
function csrf(request: FastifyRequest): string { return `<input type="hidden" name="_csrf" value="${escapeHtml(request.adminSession!.csrfToken)}">`; }
function jsonText(value: unknown): string { return JSON.stringify(value, null, 2); }
function alert(errors: string[]): string { return errors.length ? `<div role="alert"><strong>Please fix:</strong><ul>${errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul></div>` : ''; }
function configValue(config: Config, key: EditableConfigKey): unknown {
  switch (key) {
    case 'reminder_interval_minutes': return config.reminderIntervalMinutes;
    case 'max_reminders': return config.maxReminders;
    case 'quiet_hours': return { timezone: config.quietHours.timezone, send_from: config.quietHours.sendFrom, send_until: config.quietHours.sendUntil };
    case 'token_ttl_hours': return config.tokenTtlHours;
    case 'channel_order': return config.channelOrder;
    case 'retry': return { max_attempts: config.retry.maxAttempts, backoff_minutes: config.retry.backoffMinutes };
    case 'escalation': return { notify_cro: config.escalation.notifyCro, repeat_every_hours: config.escalation.repeatEveryHours, max_escalations: config.escalation.maxEscalations };
    case 'stuck_threshold_hours': return config.stuckThresholdHours;
  }
}
function configForm(request: FastifyRequest, config: Config, metadata: { key: string; email: string | null; updated_at: Date }[], errors: string[] = []): string {
  const meta = new Map(metadata.map((row) => [row.key, row]));
  const field = (key: EditableConfigKey, label: string, help: string, value: unknown, type = 'text') => {
    const updated = meta.get(key);
    const stamp = updated ? `Last updated by ${escapeHtml(updated.email ?? 'unknown')} at ${escapeHtml(updated.updated_at.toISOString())}` : 'Seed default';
    return `<label>${label}<input name="${key}" type="${type}" value="${escapeHtml(value)}" required><small>${help} ${stamp}</small></label>`;
  };
  const quietUpdated = meta.get('quiet_hours');
  const quietStamp = quietUpdated ? `Last updated by ${escapeHtml(quietUpdated.email ?? 'unknown')} at ${escapeHtml(quietUpdated.updated_at.toISOString())}` : 'Seed default';
  const [qh] = [config.quietHours];
  return `<h1>Configuration</h1>${alert(errors)}<form method="post" action="/admin/config" class="filters">
    ${csrf(request)}${field('reminder_interval_minutes','Reminder interval (minutes)','Default 240 minutes (4 hours); cadence starts after the actual send time.',config.reminderIntervalMinutes,'number')}
    ${field('max_reminders','Maximum reminders','Default 6; roughly two days in 08:00–20:00 windows before escalation.',config.maxReminders,'number')}
    <fieldset><legend>Quiet hours</legend><label>Timezone<select name="quiet_timezone">${['Asia/Kolkata','UTC','America/New_York','Europe/London'].map((zone) => `<option value="${zone}"${zone===qh.timezone?' selected':''}>${zone}</option>`).join('')}</select></label><label>Send from<input name="quiet_from" type="time" value="${escapeHtml(qh.sendFrom)}" required></label><label>Send until<input name="quiet_until" type="time" value="${escapeHtml(qh.sendUntil)}" required></label><small>Default Asia/Kolkata, 08:00–20:00; messages outside this window wait for morning. ${quietStamp}</small></fieldset>
    ${field('token_ttl_hours','Parent link TTL (hours)','Default 72 hours; long enough for a parent to complete the form.',config.tokenTtlHours,'number')}
    ${field('channel_order','Channel order (comma separated)','Default WHATSAPP,SMS,EMAIL; phone fallbacks follow this order.',config.channelOrder.join(','))}
    ${field('retry','Retry JSON','Default 3 attempts with 1, 5, then 30 minute backoff.',jsonText({max_attempts:config.retry.maxAttempts,backoff_minutes:config.retry.backoffMinutes}))}
    ${field('escalation','Escalation JSON','Default CRO notification every 24 hours, up to 3; puts persistent cases in human hands.',jsonText({notify_cro:config.escalation.notifyCro,repeat_every_hours:config.escalation.repeatEveryHours,max_escalations:config.escalation.maxEscalations}))}
    ${field('stuck_threshold_hours','Stuck thresholds JSON','Defaults: parent/app install 24h, app installed 12h, questions 24h; highlights stalled students.',jsonText(config.stuckThresholdHours))}
    <button type="submit">Save configuration</button></form>`;
}
async function writeAudit(tx: Tx, adminId: string, action: string, target: string, before: unknown, after: unknown): Promise<void> {
  await tx`INSERT INTO admin_audit (admin_id, action, target, before, after) VALUES (${adminId}, ${action}, ${target}, ${before === null ? null : tx.json(before as Parameters<Tx['json']>[0])}, ${after === null ? null : tx.json(after as Parameters<Tx['json']>[0])})`;
}
function templateValidation(key: string, subject: string, body: string): string[] {
  const errors: string[] = [];
  for (const text of [subject, body]) for (const match of text.matchAll(/{{\s*([a-zA-Z0-9_]+)\s*}}/g)) {
    if (!Object.hasOwn(templateVariables, match[1]!)) errors.push(`Unknown template variable: {{${match[1]}}}`);
  }
  if (key === 'PARENT_FORM_LINK' && !/{{\s*link\s*}}/.test(body)) errors.push('PARENT_FORM_LINK body must include {{link}}');
  return errors;
}
function templatePreview(subject: string, body: string): string {
  try { return `<section class="card"><h2>Live preview</h2>${subject ? `<p><strong>${escapeHtml(render(subject, templateVariables))}</strong></p>` : ''}<pre>${escapeHtml(render(body, templateVariables))}</pre></section>`; }
  catch (error) { return alert([error instanceof Error ? error.message : 'Preview could not be rendered']); }
}
function questionsPreview(questions: DecisionQuestion[], rawAnswers: unknown): string[] {
  const answersObj = (rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers)) ? rawAnswers as Record<string, unknown> : {};
  const answers: DecisionAnswer[] = [];
  const path: string[] = [];
  for (let count = 0; count < questions.length; count++) {
    const next = nextQuestion({ questions, answers, justAnswered: answers.at(-1)?.question_key });
    if (next.done) break;
    path.push(next.question.key);
    if (!Object.hasOwn(answersObj, next.question.key)) break;
    const answer = answersObj[next.question.key];
    answers.push({ question_key: next.question.key, answer, facts_set: factsSetForAnswer(next.question, answer) });
  }
  return path;
}

export function registerAdminEditorRoutes(app: FastifyInstance): void {
  app.get('/admin/config', async (request, reply) => {
    const [config, metadata] = await Promise.all([
      loadConfig(getDb()), getDb()<{key:string;email:string|null;updated_at:Date}[]>`SELECT c.key,u.email,c.updated_at FROM automation_configs c LEFT JOIN admin_users u ON u.id=c.updated_by WHERE c.key=ANY(${getDb().array([...configKeys])}::text[])`,
    ]);
    return reply.type('text/html; charset=utf-8').send(page(request, 'Configuration', configForm(request, config, metadata)));
  });
  app.post('/admin/config', async (request, reply) => {
    const parsed = configFieldSchema.safeParse(request.body);
    const errors = parsed.success ? [] : parsed.error.issues.map((item) => `${item.path.join('.')}: ${item.message}`);
    if (parsed.success) {
      try {
        await withTx(async (tx) => {
          const before = await loadConfig(tx);
          for (const key of configKeys) await saveConfigKey(tx, key, parsed.data[key], request.adminUser!.id);
          const after = await loadConfig(tx);
          await writeAudit(tx, request.adminUser!.id, 'config.update', 'automation_configs', before, after);
        });
        return reply.code(303).redirect('/admin/config');
      } catch (error) {
        if (error instanceof ZodError) errors.push(...error.issues.map((item) => `${item.path.join('.')}: ${item.message}`));
        else { request.log.error({ err: error }, 'Admin config update failed'); return reply.code(500).send('Configuration could not be saved'); }
      }
    }
    const [config, metadata] = await Promise.all([loadConfig(getDb()), getDb()<{key:string;email:string|null;updated_at:Date}[]>`SELECT c.key,u.email,c.updated_at FROM automation_configs c LEFT JOIN admin_users u ON u.id=c.updated_by WHERE c.key=ANY(${getDb().array([...configKeys])}::text[])`]);
    return reply.code(400).type('text/html; charset=utf-8').send(page(request, 'Configuration', configForm(request, config, metadata, errors)));
  });

  app.get('/admin/templates', async (request, reply) => {
    const templates = await getDb()<{key:string;channel:string;subject:string|null;body:string}[]>`SELECT key,channel,subject,body FROM message_templates ORDER BY key,channel`;
    const links = templates.map((t) => `<li><a href="/admin/templates?key=${encodeURIComponent(t.key)}&channel=${t.channel}">${escapeHtml(t.key)} · ${t.channel}</a></li>`).join('');
    const query = request.query as { key?: string; channel?: string };
    const current = templates.find((t) => t.key === query.key && t.channel === query.channel) ?? templates[0];
    const form = current ? `<form method="post" action="/admin/templates" class="filters">${csrf(request)}<input type="hidden" name="key" value="${escapeHtml(current.key)}"><input type="hidden" name="channel" value="${escapeHtml(current.channel)}"><label>Subject<input name="subject" value="${escapeHtml(current.subject ?? '')}"></label><label>Body<textarea name="body" required rows="6" cols="80">${escapeHtml(current.body)}</textarea></label><button name="action" value="preview">Preview</button><button name="action" value="save">Save template</button></form>` : '<p>No templates found.</p>';
    const cheatsheet = Object.keys(templateVariables).map((name) => `{{${name}}}`).join(', ');
    return reply.type('text/html; charset=utf-8').send(page(request, 'Templates', `<h1>Message templates</h1><p>Variables: ${escapeHtml(cheatsheet)}</p><div class="details"><section class="card"><h2>Templates</h2><ul>${links}</ul></section><section class="card"><h2>${escapeHtml(current ? `${current.key} · ${current.channel}` : 'Editor')}</h2>${form}</section></div>`));
  });
  app.post('/admin/templates', async (request, reply) => {
    const parsed = templateFormSchema.safeParse(request.body);
    const errors = parsed.success ? templateValidation(parsed.data.key, parsed.data.subject ?? '', parsed.data.body) : parsed.error.issues.map((item) => `${item.path.join('.')}: ${item.message}`);
    let preview = '';
    if (parsed.success && !errors.length) {
      preview = templatePreview(parsed.data.subject ?? '', parsed.data.body);
      if (parsed.data.action === 'save') {
        try {
          await withTx(async (tx) => {
            const [before] = await tx<{key:string;channel:string;subject:string|null;body:string}[]>`SELECT key,channel,subject,body FROM message_templates WHERE key=${parsed.data.key} AND channel=${parsed.data.channel} FOR UPDATE`;
            if (!before) throw new Error('Template not found');
            const after = { key: before.key, channel: before.channel, subject: parsed.data.subject || null, body: parsed.data.body };
            await tx`UPDATE message_templates SET subject=${after.subject},body=${after.body},updated_at=virtual_now() WHERE key=${before.key} AND channel=${before.channel}`;
            await writeAudit(tx, request.adminUser!.id, 'template.update', `${before.key}:${before.channel}`, before, after);
          });
          return reply.code(303).redirect(`/admin/templates?key=${encodeURIComponent(parsed.data.key)}&channel=${parsed.data.channel}`);
        } catch (error) { request.log.error({ err: error }, 'Admin template update failed'); return reply.code(500).send('Template could not be saved'); }
      }
    }
    const templates = await getDb()<{key:string;channel:string;subject:string|null;body:string}[]>`SELECT key,channel,subject,body FROM message_templates ORDER BY key,channel`;
    const current = parsed.success ? templates.find((t) => t.key === parsed.data.key && t.channel === parsed.data.channel) : templates[0];
    const body = `<h1>Message templates</h1>${alert(errors)}${preview}<p><a href="/admin/templates">Return to template list</a></p>${current ? `<form method="post" action="/admin/templates">${csrf(request)}<input type="hidden" name="key" value="${escapeHtml(current.key)}"><input type="hidden" name="channel" value="${escapeHtml(current.channel)}"><label>Subject<input name="subject" value="${escapeHtml(parsed.success ? parsed.data.subject ?? '' : current.subject ?? '')}"></label><label>Body<textarea name="body" rows="6" cols="80">${escapeHtml(parsed.success ? parsed.data.body : current.body)}</textarea></label><button name="action" value="preview">Preview</button><button name="action" value="save">Save template</button></form>` : ''}`;
    return reply.code(errors.length ? 400 : 200).type('text/html; charset=utf-8').send(page(request, 'Templates', body));
  });

  app.get('/admin/questions', async (request, reply) => {
    const questions = publicQuestions(await loadQuestions(getDb()));
    return reply.type('text/html; charset=utf-8').send(page(request, 'Question tree', questionEditor(request, questions, [], [], '')));
  });
  app.post('/admin/questions', async (request, reply) => {
    const parsed = questionFormSchema.safeParse(request.body);
    const errors: string[] = [];
    const warnings: string[] = [];
    let questions: DecisionQuestion[] = [];
    let path: string[] = [];
    if (!parsed.success) errors.push(...parsed.error.issues.map((item) => `${item.path.join('.')}: ${item.message}`));
    else {
      try {
        const decoded = JSON.parse(parsed.data.questions) as unknown;
        const validated = adminPutSchema.safeParse(Array.isArray(decoded) ? { questions: decoded } : decoded);
        if (!validated.success) errors.push(...validated.error.issues.map((item) => `${item.path.join('.')}: ${item.message}`));
        else {
          questions = validated.data.questions;
          const graph = validateQuestionGraph(questions);
          errors.push(...graph.errors); warnings.push(...graph.warnings);
          if (parsed.data.action === 'preview') {
            let answers: unknown = {};
            try { answers = JSON.parse(parsed.data.sample_answers || '{}') as unknown; }
            catch { errors.push('sample_answers: Enter valid JSON object'); }
            if (!errors.length) path = questionsPreview(questions, answers);
          }
          if (parsed.data.action === 'save' && !errors.length) {
            try {
              await withTx(async (tx) => {
                const before = await loadQuestions(tx);
                for (const question of questions) await upsertQuestion(tx, question);
                await tx`UPDATE questions SET active=FALSE,version=version+1,updated_at=virtual_now() WHERE NOT (key=ANY(${tx.array(questions.map(({key})=>key))}::text[])) AND active=TRUE`;
                const after = await loadQuestions(tx);
                await writeAudit(tx, request.adminUser!.id, 'questions.update', 'question_tree', before, after);
              });
              return reply.code(303).redirect('/admin/questions');
            } catch (error) { request.log.error({ err: error }, 'Question tree save failed'); return reply.code(500).send('Question tree could not be saved'); }
          }
        }
      } catch { errors.push('questions: Enter valid JSON'); }
    }
    if (!questions.length) questions = publicQuestions(await loadQuestions(getDb()));
    const code = errors.length ? (errors.some((item) => item.includes('Cycle detected') || item.includes('unreachable') || item.includes('start question')) ? 422 : 400) : 200;
    return reply.code(code).type('text/html; charset=utf-8').send(page(request, 'Question tree', questionEditor(request, questions, errors, warnings, parsed.success ? parsed.data.sample_answers ?? '' : '', path)));
  });

  app.get('/admin/audit', async (request, reply) => {
    const rows = await getDb()<{id:string;email:string;action:string;target:string;before:unknown;after:unknown;at:Date}[]>`SELECT a.id,u.email,a.action,a.target,a.before,a.after,a.at FROM admin_audit a JOIN admin_users u ON u.id=a.admin_id ORDER BY a.at DESC,a.id DESC LIMIT 200`;
    const table = rows.map((r) => `<tr><td>${escapeHtml(r.at.toISOString())}</td><td>${escapeHtml(r.email)}</td><td>${escapeHtml(r.action)}</td><td>${escapeHtml(r.target)}</td><td><pre>${escapeHtml(jsonText(r.before))}</pre></td><td><pre>${escapeHtml(jsonText(r.after))}</pre></td></tr>`).join('');
    return reply.type('text/html; charset=utf-8').send(page(request, 'Admin audit', `<h1>Admin audit</h1><p>Latest 200 configuration, template and question-tree changes.</p><div class="table-wrap"><table><thead><tr><th>At</th><th>Admin</th><th>Action</th><th>Target</th><th>Before</th><th>After</th></tr></thead><tbody>${table}</tbody></table></div>`));
  });
}

function questionEditor(request: FastifyRequest, questions: DecisionQuestion[], errors: string[], warnings: string[], sampleAnswers: string, path: string[] = []): string {
  const simple = questions.map((q) => `<article class="card"><h2>${escapeHtml(q.priority)} · ${escapeHtml(q.key)}${q.active === false ? ' (inactive)' : ''}</h2><p>${escapeHtml(q.text)} <span class="badge">${escapeHtml(q.answer_type)}</span>${q.is_start ? ' · start' : ''}</p></article>`).join('');
  const graph = validateQuestionGraph(questions);
  const currentErrors = errors.length ? errors : [];
  const messages = [...currentErrors, ...warnings.map((w) => `Warning: ${w}`)];
  return `<h1>Question tree editor</h1>${alert(messages)}<section class="details">${simple}</section><form method="post" action="/admin/questions" class="card">${csrf(request)}<p>Edit the ordered tree as JSON. Simple fields (text, answer_type, is_start and priority) are at the top of each question; advanced conditions and content remain structured data.</p><label>Question tree JSON<textarea name="questions" rows="30" cols="120" required>${escapeHtml(jsonText(questions))}</textarea></label><label>Sample answers JSON (question key → answer)<textarea name="sample_answers" rows="3" cols="80">${escapeHtml(sampleAnswers || '{"preparing_for_exam":"yes","exam_name":"Sample exam","exam_target_year":2027}')}</textarea></label><button name="action" value="validate">Validate tree</button><button name="action" value="preview">Preview path</button><button name="action" value="save">Save tree</button></form>${path.length ? `<section class="card"><h2>Read-only path preview</h2><p>${path.map(escapeHtml).join(' → ')}</p></section>` : ''}<details><summary>Current graph check</summary><p>${graph.errors.length ? escapeHtml(graph.errors.join('; ')) : 'No graph errors.'}</p><p>${graph.warnings.length ? escapeHtml(graph.warnings.join('; ')) : 'No warnings.'}</p></details>`;
}

function publicQuestions(questions: (DecisionQuestion & { id?: string; version?: number; updated_at?: Date })[]): DecisionQuestion[] {
  return questions.map(({ key,text,answer_type,options,is_start,priority,show_if,sets_facts,next_rules,content_blocks,active }) =>
    ({ key,text,answer_type,options,is_start,priority,show_if,sets_facts,next_rules,content_blocks,active }));
}
