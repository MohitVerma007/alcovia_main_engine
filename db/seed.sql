-- Default config, message templates and a demo CRO. Safe to re-run on an empty config/template set.
INSERT INTO automation_configs (key, value) VALUES
 ('reminder_interval_minutes', '240'),
 ('max_reminders',             '6'),
 ('quiet_hours',               '{"timezone":"Asia/Kolkata","send_from":"08:00","send_until":"20:00"}'),
 ('token_ttl_hours',           '72'),
 ('channel_order',             '["WHATSAPP","SMS","EMAIL"]'),
 ('retry',                     '{"max_attempts":3,"backoff_minutes":[1,5,30]}'),
 ('escalation',                '{"notify_cro":true,"repeat_every_hours":24,"max_escalations":3}'),
 ('stuck_threshold_hours',     '{"PARENT_FORM_PENDING":24,"APP_INSTALL_PENDING":24,"APP_INSTALLED":12,"QUESTIONS_IN_PROGRESS":24}'),
 ('mock_provider',             '{"WHATSAPP":"ok","SMS":"ok","EMAIL":"ok"}'),
 ('stage6',                    '{"study_log_nudge_student_at":"18:00","study_log_nudge_parent_after_hours":4,"inactivity_days":3}')
ON CONFLICT (key) DO NOTHING;

-- One body per template, copied to all three channels (admin can edit each channel later). Subject is used by EMAIL only.
INSERT INTO message_templates (key, channel, subject, body)
SELECT t.key, ch.channel, t.subject, t.body
FROM (VALUES
 ('PARENT_FORM_LINK',     'Complete {{student_name}}''s Alcovia onboarding',
  'Hi {{parent_name}}, welcome to Alcovia! Please complete {{student_name}}''s onboarding form: {{link}} (link valid for {{ttl_hours}} hours)'),
 ('PARENT_FORM_REMINDER', 'Reminder: {{student_name}}''s onboarding form is pending',
  'Hi {{parent_name}}, a gentle reminder ({{reminder_no}} of {{max_reminders}}) to complete {{student_name}}''s Alcovia onboarding form: {{link}}'),
 ('CRO_NEW_STUDENT',      'New student in onboarding: {{student_name}}',
  'New student {{student_name}} entered onboarding ({{trigger}}). Parent: {{parent_name}}, {{parent_phone}}, {{parent_email}}.'),
 ('CRO_FORM_REMINDER',    'Parent form still pending: {{student_name}}',
  'Parent of {{student_name}} has not completed the onboarding form. Reminder {{reminder_no}} of {{max_reminders}} sent to {{parent_name}}.'),
 ('CRO_ESCALATION',       'Action needed: {{student_name}}''s parent is unresponsive',
  '{{student_name}}''s parent {{parent_name}} ({{parent_phone}}) has not completed the form after {{max_reminders}} reminders. Please call them. (Escalation {{escalation_no}})'),
 ('APP_LINK',             'Get started with Alcovia',
  'Hi {{parent_name}}, download Alcovia for {{student_name}} here: {{apk_url}}'),
 ('APP_REMINDER',         'Install Alcovia for {{student_name}}',
  'Hi {{parent_name}}, please install Alcovia for {{student_name}}: {{apk_url}} (reminder {{reminder_no}} of {{max_reminders}})'),
 ('CRO_APP_REMINDER',     'App installation pending: {{student_name}}',
  '{{student_name}} has not launched Alcovia yet. Reminder {{reminder_no}} of {{max_reminders}}.'),
 ('CRO_FORM_COMPLETED',   'Parent form completed: {{student_name}}',
  '{{parent_name}} completed the onboarding form for {{student_name}}. APK link sent to the family.')
) AS t(key, subject, body)
CROSS JOIN (VALUES ('WHATSAPP'),('SMS'),('EMAIL')) AS ch(channel)
ON CONFLICT (key, channel) DO NOTHING;

INSERT INTO cros (name, email, phone)
SELECT 'Demo CRO', 'cro@alcovia.test', '+919000000001'
WHERE NOT EXISTS (SELECT 1 FROM cros);
