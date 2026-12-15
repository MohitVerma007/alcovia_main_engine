import { simulatorsEnabled } from '../admin/simulators.js';

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
}

export interface AdminIdentity {
  id: string;
  email: string;
}

export function renderAdminPage(input: {
  title: string;
  body: string;
  admin: AdminIdentity;
  csrfToken: string;
  attentionCount?: number;
  simulatorsEnabled?: boolean;
}): string {
  const title = escapeHtml(input.title);
  const email = escapeHtml(input.admin.email);
  const csrf = escapeHtml(input.csrfToken);
  const attentionCount = input.attentionCount ?? 0;
  const simulatorsOn = input.simulatorsEnabled ?? simulatorsEnabled();
  const simulatorLink = simulatorsOn
    ? '<a href="/admin/simulators">Simulators</a>' : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Alcovia admin</title><style>
    :root{color-scheme:light;--ink:#17212b;--muted:#596674;--line:#d8dee5;--blue:#1859a9;--panel:#f5f7f9}*{box-sizing:border-box}body{margin:0;color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}header{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.85rem max(1rem,calc((100vw - 1250px)/2));border-bottom:1px solid var(--line);background:#fff}header strong{font-size:1.1rem}.who{display:flex;align-items:center;gap:.75rem;color:var(--muted)}nav{display:flex;flex-wrap:wrap;gap:.25rem;padding:.55rem max(1rem,calc((100vw - 1250px)/2));background:var(--panel);border-bottom:1px solid var(--line)}nav a,nav span{padding:.45rem .65rem;color:var(--blue);text-decoration:none;border-radius:4px}nav a:hover{background:#e4edf8}nav .soon{color:var(--muted)}.nav-count{display:inline-block;min-width:1.3rem;padding:0 .35rem;border-radius:99px;background:#ffeadf;color:#8c3518;text-align:center}main{max-width:1250px;margin:1.5rem auto;padding:0 1rem}h1{margin:.1rem 0 1rem;font-size:1.7rem}h2{font-size:1.15rem}.funnel{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0}.funnel a,.funnel span{padding:.6rem .8rem;border:1px solid var(--line);border-radius:6px;color:inherit;text-decoration:none;background:#fff}.funnel b{display:block;font-size:1.25rem}.filters{display:flex;flex-wrap:wrap;align-items:end;gap:.75rem;padding:1rem;background:var(--panel);border-radius:6px;margin:1rem 0}.filters label{display:grid;gap:.25rem;color:var(--muted)}input,select,button{font:inherit;padding:.45rem .55rem;border:1px solid #9ca8b4;border-radius:4px;background:white;color:var(--ink)}button{cursor:pointer;background:#173f70;color:white;border-color:#173f70}table{width:100%;border-collapse:collapse;background:#fff}th,td{text-align:left;padding:.65rem .55rem;border-bottom:1px solid var(--line);vertical-align:top}th{background:var(--panel);font-size:.85rem}td a{color:var(--blue)}.table-wrap{overflow-x:auto}.badge{display:inline-block;padding:.1rem .45rem;border-radius:99px;background:#e8edf2}.badge.alert{background:#ffeadf;color:#8c3518}.muted{color:var(--muted)}.failed{background:#fff0ed}.pagination{display:flex;justify-content:space-between;align-items:center;margin:1rem 0}.details{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:.7rem}.card{padding:.85rem;border:1px solid var(--line);border-radius:6px;background:#fff}.timeline{list-style:none;padding:0}.timeline li{padding:.6rem 0;border-bottom:1px solid var(--line)}pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;font:inherit}.logout{border:0;padding:0;background:none;color:var(--blue);text-decoration:underline;cursor:pointer}@media(max-width:650px){header{align-items:flex-start;flex-direction:column}th,td{padding:.5rem}.hide-small{display:none}}
  </style></head><body><header><strong>Alcovia · Operations</strong><div class="who"><span>${email}</span><form method="post" action="/admin/logout"><input type="hidden" name="_csrf" value="${csrf}"><button class="logout" type="submit">Sign out</button></form></div></header>
  <nav aria-label="Admin navigation"><a href="/admin">Pipeline</a><a href="/admin/attention">Needs attention <b class="nav-count" data-attention-count>${attentionCount}</b></a><a href="/admin/outbox">Outbox</a><a href="/admin/metrics">Metrics</a><a href="/admin/trials">Grant trial</a><a href="/admin/controls">Controls</a>${simulatorLink}<a href="/admin/config">Config</a><a href="/admin/templates">Templates</a><a href="/admin/questions">Questions</a><a href="/admin/audit">Audit</a></nav><main>${input.body}</main></body></html>`;
}
