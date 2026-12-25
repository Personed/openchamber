import type { SettingsSearchItem } from './search';

export const PROJECT_DATA_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: 'projects.github-autonomy',
    page: 'projects',
    titleKey: 'settings.githubAutonomy.title',
    keywords: ['github', 'autonomy', 'approval', 'pull request', 'CI', 'branches'],
    isAvailable: (ctx) => !ctx.isVSCode,
  },
  {
    id: 'projects.notes-todos.repository',
    page: 'projects',
    titleKey: 'settings.projects.notesTodos.inRepository',
    descriptionKey: 'settings.projects.notesTodos.inRepositoryDescription',
    keywords: ['notes', 'todos', 'repository', 'git', 'sync', '.openchamber', 'notes-todos.json'],
    isAvailable: (ctx) => !ctx.isVSCode,
  },
];
