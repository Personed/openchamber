import { z } from 'zod';

export const githubAppModeSchema = z.enum(['read', 'development']);
export type GitHubAppMode = z.infer<typeof githubAppModeSchema>;
export const githubAppProfileSchema = z.enum(['clone', 'contents-read', 'contents-write', 'pull-write', 'issue-write', 'ci-read', 'pull-read', 'issue-read']);
export type GitHubAppProfile = z.infer<typeof githubAppProfileSchema>;
export const githubAppPermissionSchema = z.record(z.string(), z.enum(['read', 'write']));
type Permissions = z.infer<typeof githubAppPermissionSchema>;

export type GitHubAppGrantIdentity = {
  appId: number; userId: number; grantEpoch: string; mode: GitHubAppMode;
};

const readPermissions = { contents: 'read', metadata: 'read' } as const;
const developmentPermissions = {
  contents: 'write', metadata: 'read', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'read', statuses: 'read',
} as const;
export const manifestPermissions = (mode: GitHubAppMode): Permissions => mode === 'development' ? developmentPermissions : readPermissions;

const profiles = {
  clone: readPermissions,
  'contents-read': readPermissions,
  'contents-write': { metadata: 'read', contents: 'write' },
  'pull-write': { metadata: 'read', contents: 'read', pull_requests: 'write' },
  'pull-read': { metadata: 'read', contents: 'read', pull_requests: 'read' },
  'issue-write': { metadata: 'read', issues: 'write' },
  'issue-read': { metadata: 'read', issues: 'read' },
  'ci-read': { metadata: 'read', contents: 'read', checks: 'read', actions: 'read', statuses: 'read' },
} as const;

export const profilePermissions = (profile: GitHubAppProfile): Permissions => profiles[githubAppProfileSchema.parse(profile)];

export const matchesPermissions = (actual: Permissions, expected: Permissions, implicitMetadata = false) => {
  const normalized: Permissions = implicitMetadata && actual.metadata === undefined ? { ...actual, metadata:'read' } : actual;
  return Object.keys(normalized).length === Object.keys(expected).length
    && Object.entries(expected).every(([key, level]) => normalized[key] === level);
};
