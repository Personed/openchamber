import React from 'react';
import { I18nProvider } from '@/lib/i18n';
import { IdleMaintenanceSettings } from '@/components/sections/openchamber/IdleMaintenanceSettings';

const base = { at: 1760000000000, sessionId: 'demo_project', kind: 'compact', status: 'done' };
const rows = [
  { ...base, id: 'c', context: { before: 90000, limit: 100000, growth: 12000, after: 20500 } },
  { ...base, id: 'b', kind: 'dream', status: 'saved', consolidated: true,
    saved: { scope: 'project', title: 'Test runner', body: 'Run the tests with Bun.\nKeep the lockfile frozen.' } },
  { ...base, id: 'a', kind: 'dream', status: 'empty', duplicate: true },
  { ...base, id: 'older', context: { before: 50000, limit: 100000, growth: 0 } },
];
const fallback = window.fetch.bind(window);
window.fetch = (input, init) => {
  const pathname = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
  if (pathname === '/api/idle-maintenance') return Promise.resolve(Response.json(rows));
  if (pathname.startsWith('/api/')) return Promise.resolve(Response.json({}));
  return fallback(input, init);
};
function View() {
  return <I18nProvider><div className="@container p-4 bg-background text-foreground"><IdleMaintenanceSettings /></div></I18nProvider>;
}
export default {
  Component: View,
  theme: 'dark',
  viewport: [760, 890],
  steps: [
    { click: '[data-settings-item="sessions.maintenance-history"] > button' },
    { text: 'Test runner' },
    { text: '69,500' },
  ],
};
