import { useUIStore } from '@/stores/useUIStore';
import { getChatsRoot } from '@/lib/chatDirectories';
import type { SettingsSearchItem } from './search';

export const SESSION_DEFAULTS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: 'sessions.default-model',
    page: 'sessions',
    titleKey: 'settings.openchamber.defaults.field.defaultModel',
    keywords: ['model', 'provider', 'new sessions', 'thinking', 'reasoning', 'variant'],
  },
  {
    id: 'sessions.fallback-model',
    page: 'sessions',
    titleKey: 'settings.openchamber.defaults.field.fallbackModel',
    descriptionKey: 'settings.openchamber.defaults.field.fallbackModelInfo',
    keywords: ['fallback', 'backup', 'usage limit', 'quota', 'rate limit', 'model', 'thinking'],
    isAvailable: (ctx) => !ctx.isVSCode,
  },
  {
    id: 'sessions.default-agent',
    page: 'sessions',
    titleKey: 'settings.openchamber.defaults.field.defaultAgent',
    keywords: ['agent', 'new sessions'],
  },
  {
    id: 'sessions.title-model',
    page: 'sessions',
    titleKey: 'settings.openchamber.defaults.titleModel.title',
    descriptionKey: 'settings.openchamber.defaults.titleModel.description',
    keywords: ['title', 'session title', 'title agent', 'naming', 'name', 'rename', 'model', 'override'],
    isAvailable: (ctx) => !ctx.isVSCode,
  },
  {
    id: 'sessions.chats-default-model',
    page: 'sessions',
    titleKey: 'settings.openchamber.defaults.field.chatsDefaultModel',
    keywords: ['chats', 'chat', 'model', 'provider', 'thinking', 'reasoning', 'variant', 'no project'],
    isAvailable: (ctx) => !ctx.isVSCode && getChatsRoot() !== null,
  },
  {
    id: 'sessions.chats-default-agent',
    page: 'sessions',
    titleKey: 'settings.openchamber.defaults.field.chatsDefaultAgent',
    keywords: ['chats', 'chat', 'agent', 'no project'],
    isAvailable: (ctx) => !ctx.isVSCode && getChatsRoot() !== null,
  },
  {
    id: 'sessions.smart-dreaming',
    page: 'sessions',
    titleKey: 'settings.maintenance.dream',
    descriptionKey: 'settings.maintenance.dreamInfo',
    keywords: ['smart', 'dreaming', 'memory', 'idle', 'learn'],
    isAvailable: (ctx) => !ctx.isVSCode && useUIStore.getState().agentMemoryFeatureAvailable,
  },
  {
    id: 'sessions.idle-compaction',
    page: 'sessions',
    titleKey: 'settings.maintenance.compact',
    descriptionKey: 'settings.maintenance.compactInfo',
    keywords: ['smart', 'compact', 'context', 'idle', 'compaction'],
    isAvailable: (ctx) => !ctx.isVSCode,
  },
  {
    id: 'sessions.maintenance-limit',
    page: 'sessions',
    titleKey: 'settings.maintenance.limit',
    descriptionKey: 'settings.maintenance.description',
    keywords: ['daily', 'budget', 'maintenance', 'idle'],
    isAvailable: (ctx) => !ctx.isVSCode,
  },
  {
    id: 'sessions.maintenance-history',
    page: 'sessions',
    titleKey: 'settings.maintenance.title',
    descriptionKey: 'gitView.history.title',
    keywords: ['history', 'approve', 'undo', 'dreaming', 'maintenance'],
    isAvailable: (ctx) => !ctx.isVSCode,
  },
];
