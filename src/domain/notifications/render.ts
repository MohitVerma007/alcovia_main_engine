import type { Sql, Tx } from '../../db/client.js';

export type TemplateChannel = 'SMS' | 'WHATSAPP' | 'EMAIL';
export type TemplateVars = Record<string, unknown>;

export interface MessageTemplate {
  key: string;
  channel: TemplateChannel;
  subject: string | null;
  body: string;
}

export class MissingTemplate extends Error {
  constructor(key: string, channel: TemplateChannel) {
    super(`Active message template not found: ${key} (${channel})`);
    this.name = 'MissingTemplate';
  }
}

export class MissingTemplateVariable extends Error {
  constructor(variable: string) {
    super(`Template variable is missing: ${variable}`);
    this.name = 'MissingTemplateVariable';
  }
}

export function render(template: string, vars: TemplateVars): string {
  return template.replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (_match, name: string) => {
    if (!Object.hasOwn(vars, name) || vars[name] === undefined || vars[name] === null) {
      throw new MissingTemplateVariable(name);
    }
    return String(vars[name]);
  });
}

export async function loadTemplate(q: Sql | Tx, key: string, channel: TemplateChannel): Promise<MessageTemplate> {
  const [template] = await q<MessageTemplate[]>`
    SELECT key, channel, subject, body
      FROM message_templates
     WHERE key = ${key} AND channel = ${channel} AND active = TRUE
     LIMIT 1
  `;
  if (!template) throw new MissingTemplate(key, channel);
  return template;
}

export async function renderTemplate(
  q: Sql | Tx,
  key: string,
  channel: TemplateChannel,
  vars: TemplateVars,
): Promise<{ subject: string | null; body: string }> {
  const template = await loadTemplate(q, key, channel);
  return {
    subject: template.subject === null ? null : render(template.subject, vars),
    body: render(template.body, vars),
  };
}
