export const bundledOpenCodeSourceFingerprint = () => 'builtin-pi';

export const isBundledOpenCodeServerCurrent = () => true;

export const ensureBundledOpenCodeServer = () => null;

export const bundledOpenCodeServerEnv = () => ({});

export const devOpenCodeEnv = (callerEnv) => (
  callerEnv.OPENCODE_BINARY ? { OPENCODE_BINARY: callerEnv.OPENCODE_BINARY } : {}
);
