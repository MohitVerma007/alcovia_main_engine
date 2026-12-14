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

-- Stage 5 demo decision tree. Rules choose the next question; fact gates prevent contradictions.
INSERT INTO questions (key, text, answer_type, options, is_start, priority, show_if, sets_facts, next_rules, content_blocks)
VALUES
 ('preparing_for_exam', 'Are you preparing for an exam?', 'SINGLE_CHOICE',
  '[{"value":"yes","label":"Yes"},{"value":"no","label":"No"}]', TRUE, 10, '{}',
  '{"yes":{"exam_prep":true},"no":{"exam_prep":false}}',
  '[{"when":{"fact":"exam_prep","op":"eq","value":true},"next":"exam_name"},{"when":{"fact":"exam_prep","op":"eq","value":false},"next":"interest_area"}]',
  '[{"id":"exam-welcome","text":"We will tailor your plan to your exam goal.","show_if":{"fact":"exam_prep","op":"eq","value":true}}]'),
 ('exam_name', 'Which exam are you preparing for?', 'TEXT', '[]', FALSE, 20,
  '{"fact":"exam_prep","op":"eq","value":true}', '{}', '[{"default":"exam_target_year"}]',
  '[{"id":"exam-tips","text":"We will include focused exam practice.","show_if":{"fact":"exam_prep","op":"eq","value":true}}]'),
 ('exam_target_year', 'What year is your exam?', 'NUMBER', '[]', FALSE, 30,
  '{"fact":"exam_prep","op":"eq","value":true}', '{}', '[{"default":"interest_area"}]', '[]'),
 ('interest_area', 'Which area interests you most?', 'SINGLE_CHOICE',
  '[{"value":"business","label":"Business"},{"value":"art","label":"Art"},{"value":"sports","label":"Sports"},{"value":"tech","label":"Technology"}]', FALSE, 40, '{}',
  '{"business":{"interest":"business"},"art":{"interest":"art"},"sports":{"interest":"sports"},"tech":{"interest":"tech"}}',
  '[{"when":{"fact":"interest","op":"eq","value":"business"},"next":"business_stage"},{"default":"daily_study_hours"}]',
  '[{"id":"no-exam-pressure","text":"There is no exam pressure; we will focus on what interests you.","show_if":{"fact":"exam_prep","op":"eq","value":false}}]'),
 ('business_stage', 'What stage are you at with your business idea?', 'SINGLE_CHOICE',
  '[{"value":"exploring","label":"Exploring"},{"value":"building","label":"Building"},{"value":"launched","label":"Already launched"}]', FALSE, 50,
  '{"fact":"interest","op":"eq","value":"business"}',
  '{"exploring":{"business_stage":"exploring"},"building":{"business_stage":"building"},"launched":{"business_stage":"launched"}}',
  '[{"default":"daily_study_hours"}]',
  '[{"id":"business-tips","text":"We will include practical business examples.","show_if":{"fact":"interest","op":"eq","value":"business"}}]'),
 ('daily_study_hours', 'How many hours can you study on a typical day?', 'NUMBER', '[]', FALSE, 60, '{}', '{}',
  '[{"default":"learning_style"}]', '[]'),
 ('learning_style', 'How do you like to learn?', 'SINGLE_CHOICE',
  '[{"value":"visual","label":"Visual explanations"},{"value":"practice","label":"Practice questions"},{"value":"discussion","label":"Discussion"}]', FALSE, 70, '{}',
  '{"visual":{"learning_style":"visual"},"practice":{"learning_style":"practice"},"discussion":{"learning_style":"discussion"}}',
  '[{"default":"goals"}]', '[]'),
 ('goals', 'What would you like to achieve?', 'TEXT', '[]', FALSE, 80, '{}', '{}', '[]', '[]')
ON CONFLICT (key) DO UPDATE SET
  text = EXCLUDED.text, answer_type = EXCLUDED.answer_type, options = EXCLUDED.options,
  is_start = EXCLUDED.is_start, priority = EXCLUDED.priority, show_if = EXCLUDED.show_if,
  sets_facts = EXCLUDED.sets_facts, next_rules = EXCLUDED.next_rules,
  content_blocks = EXCLUDED.content_blocks, active = TRUE, version = questions.version + 1,
  updated_at = virtual_now();

INSERT INTO automation_configs (key, value) VALUES
 ('onboarding_summary_blocks', '[{"id":"exam-summary","text":"Your plan will include exam preparation.","show_if":{"fact":"exam_prep","op":"eq","value":true}},{"id":"business-summary","text":"Your plan will include business examples.","show_if":{"fact":"interest","op":"eq","value":"business"}},{"id":"no-exam-summary","text":"Your plan is focused on your interests, without exam pressure.","show_if":{"fact":"exam_prep","op":"eq","value":false}}]')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = virtual_now();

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
  '{{parent_name}} completed the onboarding form for {{student_name}}. APK link sent to the family.'),
 ('STUDY_LOG_NUDGE_STUDENT', 'Log today’s study session',
  'Hi {{student_name}}, add a quick study log in Alcovia today to keep your learning plan on track.'),
 ('STUDY_LOG_NUDGE_PARENT', 'Study log missing for {{student_name}}',
  'Hi {{parent_name}}, {{student_name}} has not added a study log today. Please remind them to log their study session in Alcovia.'),
 ('SESSION_MISSED_STUDENT', 'Missed {{session_type}} session',
  'Hi {{student_name}}, we noticed you missed {{session_name}} ({{session_type}}) on {{session_date}}. Open Alcovia to plan your next session.'),
 ('SESSION_MISSED_PARENT', '{{student_name}} missed a session',
  'Hi {{parent_name}}, {{student_name}} missed {{session_name}} ({{session_type}}) on {{session_date}}. Please check in with them.'),
 ('SESSION_MISSED_CRO', 'Missed session follow-up: {{student_name}}',
  '{{student_name}} missed {{session_name}} ({{session_type}}) on {{session_date}}. Please follow up with the family.'),
 ('INACTIVITY_ESCALATION', 'Student inactive: {{student_name}}',
  '{{student_name}} has been inactive for {{days_inactive}} days. Last activity: {{last_activity_at}}. Missed study logs (7 days): {{missed_study_logs}}. Missed sessions (7 days): {{missed_sessions}}. Recent parent notifications: {{parent_notification_history}}. Escalation {{escalation_no}} of {{max_escalations}}.')
) AS t(key, subject, body)
CROSS JOIN (VALUES ('WHATSAPP'),('SMS'),('EMAIL')) AS ch(channel)
ON CONFLICT (key, channel) DO NOTHING;

INSERT INTO cros (name, email, phone)
SELECT 'Demo CRO', 'cro@alcovia.test', '+919000000001'
WHERE NOT EXISTS (SELECT 1 FROM cros);
