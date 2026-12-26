import { createMemoryDreaming } from '../agent-memory/dreaming.js';
import type { MemoryChangedEvent } from '../agent-memory/contracts.js';
import { createMemoryProjectResolver } from '../agent-memory/project-resolution.js';
import type { createDesktopActivity } from '../desktop-host/work.js';
import { readSessionActivity, type SessionStateReader } from '../desktop-update-idle.js';
import type { GlobalMessageStreamHub } from '../event-stream/global-hub.js';
import { createProjectIdFromPath } from '../projects/project-id.js';
import { measureMemoryIndex } from '../session-knowledge/runtime.js';
import { readSessionModel } from '../session-warming/runtime.js';
import type { createSettingsRuntime } from '../settings/settings-runtime.js';
import { isRecord } from '../shared/guards.js';
import { maintenanceHistory } from './history.js';
import { createIdleMaintenance } from './runtime.js';

type Dreaming = Parameters<typeof createMemoryDreaming>[0];
type Maintenance = Parameters<typeof createIdleMaintenance>[0];
type Queue = { hasLiveWork: () => boolean };
type LoadableQueue = Queue & { load: () => Promise<void> };

interface Options extends Pick<Dreaming, 'agentMemoryRuntime' | 'hiddenSessions' | 'chatsScope' | 'resolveSessionDefaults' | 'isAutoModel' | 'buildOpenCodeUrl'>,
  Pick<Maintenance, 'isWarm' | 'isLead' | 'trusted' | 'client' | 'quiet' | 'readArchiveOverlay' | 'runInArchiveQueue' | 'synced'> {
  getOpenCodeAuthHeaders: () => Record<string, string>;
  projects: Parameters<typeof createMemoryProjectResolver>[0];
  dataDir: string;
  memoryEnabled: () => Promise<boolean>;
  notify: (event: MemoryChangedEvent) => void;
  settings: Pick<ReturnType<typeof createSettingsRuntime>, 'readAuthoritativeSettings' | 'subscribeSettingsChanges'>;
  hub: Pick<GlobalMessageStreamHub, 'subscribeEvent' | 'subscribeStatus'>;
  desktopWork: Pick<ReturnType<typeof createDesktopActivity>, 'isReady' | 'readJobs'>;
  ready: () => boolean;
  sessionRuntime: SessionStateReader;
  messageQueueRuntime: LoadableQueue;
  autoReviewRuntime: LoadableQueue;
  sessionAssistRuntime: Queue;
  sessionGoalRuntime: Queue;
  workflowRuntime: { hasLiveRun: () => boolean };
  scheduledTasksRuntime: { getStatus: () => { runningScheduledTasksCount: number; queuedScheduledTasksCount: number } };
}

const triggers = new Set([
  'idleMaintenanceDailyLimit', 'smartDreamingEnabled', 'idleCompactionEnabled',
  'agentMemoryToolEnabled', 'agentMemoryDreamingModel', 'agentMemoryDreamingVariant',
]);

export function composeMemoryMaintenance(options: Options) {
  const { desktopWork, hub, settings, agentMemoryRuntime, notify, buildOpenCodeUrl, getOpenCodeAuthHeaders } = options;
  const resolveMemoryProjectId = createMemoryProjectResolver(options.projects);
  const history = maintenanceHistory({ dataDir: options.dataDir, memory: agentMemoryRuntime, memoryEnabled: options.memoryEnabled, notify });
  const idle = createIdleMaintenance({
    ...options,
    history,
    settings: settings.readAuthoritativeSettings,
    projectOf: async (directory) => {
      const id = await resolveMemoryProjectId(directory);
      const projects = await options.projects.listProjectPaths();
      return projects?.some((root) => createProjectIdFromPath(root) === id) ? id : '';
    },
    readModel: (id, directory) => readSessionModel({ fetchImpl: fetch, buildOpenCodeUrl, getOpenCodeAuthHeaders }, id, directory),
    idle: async () => {
      if (!options.ready() || !desktopWork.isReady()) return false;
      const { messageQueueRuntime, autoReviewRuntime, sessionAssistRuntime, sessionGoalRuntime, workflowRuntime } = options;
      await Promise.all([messageQueueRuntime.load(), autoReviewRuntime.load()]);
      const tasks = options.scheduledTasksRuntime.getStatus();
      if (tasks.runningScheduledTasksCount !== 0 || tasks.queuedScheduledTasksCount !== 0
        || messageQueueRuntime.hasLiveWork() || autoReviewRuntime.hasLiveWork() || sessionAssistRuntime.hasLiveWork()
        || sessionGoalRuntime.hasLiveWork() || workflowRuntime.hasLiveRun() || readSessionActivity(options.sessionRuntime) !== 'idle') return false;
      const jobs = await desktopWork.readJobs();
      if (!jobs || jobs.length) return false;
      const active = await options.client().session.active({ signal: AbortSignal.timeout(5000) });
      return options.ready() && desktopWork.isReady() && isRecord(active) && Object.keys(active).length === 0;
    },
  });
  const organizer = createMemoryDreaming({
    agentMemoryRuntime, buildOpenCodeUrl, getOpenCodeAuthHeaders,
    hiddenSessions: options.hiddenSessions,
    ...(options.chatsScope !== undefined && { chatsScope: options.chatsScope }),
    resolveSessionDefaults: options.resolveSessionDefaults,
    ...(options.isAutoModel && { isAutoModel: options.isAutoModel }),
    organize: idle.organize,
    readSettings: settings.readAuthoritativeSettings,
    resolveProjectId: resolveMemoryProjectId,
    measureIndex: measureMemoryIndex,
    emitMemoryChanged: notify,
    isDirectoryTrusted: (directory) => options.trusted(directory).catch(() => false),
    memorySyncReady: options.synced,
  });

  const unsubscribe = [
    hub.subscribeEvent(({ payload }) => idle.observe(payload)),
    hub.subscribeStatus(({ type }) => {
      if (type === 'disconnect' || type === 'error') idle.clear();
    }),
    settings.subscribeSettingsChanges(({ changedKeys }) => {
      if (changedKeys.some((key) => triggers.has(key))) idle.clear();
    }),
  ];

  return {
    resolveMemoryProjectId,
    registerRoutes: history.registerRoutes,
    start: organizer.start,
    stop() {
      for (const detach of unsubscribe) detach();
      idle.stop();
      organizer.stop();
    },
  };
}
