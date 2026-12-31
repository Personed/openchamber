import type { Request, Response } from '../shared/http-contracts.js';
import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isRecord, isString } from '../shared/object-guards.js';
import type { PiEventHub } from './events.js';
import { checkPluginUpdates, listPluginInventory, updatePluginPackages } from './plugin-discovery.js';
import { listWebSearchProviders, runWebSearch } from './websearch-tool.js';

export const handlePluginAndWebSearchRequest = async (
  req: Request,
  res: Response,
  pathname: string,
  directory: string,
  location: JsonObject,
  deps: { authPath: string; events: PiEventHub },
): Promise<boolean> => {
  if (req.method === 'GET' && pathname === '/api/plugin') {
    res.json({ location, data: listPluginInventory(directory) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/plugin/check') {
    const target = isRecord(req.body) ? asNonEmptyString(req.body.target) ?? undefined : undefined;
    res.json({ location, data: await checkPluginUpdates(directory, { target }) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/plugin/update') {
    const targets = isRecord(req.body) && Array.isArray(req.body.targets)
      ? req.body.targets.filter((target): target is string => isString(target) && target.length > 0)
      : [];
    try {
      await updatePluginPackages(targets);
    } catch (error) {
      res.status(503).json({ error: error instanceof Error ? error.message : String(error) });
      return true;
    }
    deps.events.emit('plugin.updated', {}, { directory });
    res.status(204).end();
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/websearch/provider') {
    res.json({ location, data: listWebSearchProviders({ directory, authPath: deps.authPath }) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/websearch') {
    const body = isRecord(req.body) ? req.body : {};
    const query = asNonEmptyString(body.query);
    if (!query) {
      res.status(400).json({ error: 'query is required' });
      return true;
    }
    try {
      const outcome = await runWebSearch(query, {
        directory,
        authPath: deps.authPath,
        providerID: asNonEmptyString(body.providerID) ?? undefined,
      });
      res.json({ location, data: outcome });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  return false;
};
