import path from 'node:path';
import type { Request, Response } from '../shared/http-contracts.js';
import { asNonEmptyString, isNumber, isRecord, isString } from '../shared/object-guards.js';
import { buildLocationInfo, toJsonObject, type SessionWireModelRef } from './contracts.js';
import type { PiModelsAndAuthRuntime } from './models-and-auth.js';

export const handleModelsAndAuthHttpRequest = async (
  runtime: PiModelsAndAuthRuntime,
  req: Request,
  res: Response,
  pathname: string,
): Promise<boolean> => {
  const directory = req.query && isString(req.query.directory) && req.query.directory.trim()
    ? path.resolve(req.query.directory.trim())
    : (isString(req.headers?.['x-opencode-directory'])
        ? path.resolve(decodeURIComponent(req.headers['x-opencode-directory']))
        : runtime.defaultDirectory);
  const location = { directory: buildLocationInfo(directory).directory };

  if (req.method === 'GET' && pathname === '/api/provider') {
    await runtime.syncConfigProviders(directory);
    const configured = await runtime.getConfiguredProviderSet();
    const providers = runtime.modelRuntime.getProviders()
      .filter((p) => runtime.isProviderEnabled(p.id))
      .map((p) => runtime.toWireProvider(p, configured));
    res.json({ location, data: providers });
    return true;
  }

  const providerMatch = pathname.match(/^\/api\/provider\/([^/]+)$/);
  if (req.method === 'GET' && providerMatch) {
    await runtime.syncConfigProviders(directory);
    const providerID = decodeURIComponent(providerMatch[1] ?? '');
    const provider = runtime.modelRuntime.getProvider(providerID);
    if (!provider || !runtime.isProviderEnabled(providerID)) {
      res.status(404).json({ error: `Provider ${providerID} not found` });
      return true;
    }
    const configured = await runtime.getConfiguredProviderSet();
    res.json({ location, data: runtime.toWireProvider(provider, configured) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/model') {
    await runtime.syncConfigProviders(directory);
    const configured = await runtime.getConfiguredProviderSet();
    const explicitOpenCode = await runtime.hasExplicitOpenCodeKey();
    const rawTypes = req.query?.types;
    const typeFilter = Array.isArray(rawTypes)
      ? new Set(rawTypes.filter(isString))
      : (isString(rawTypes) ? new Set(rawTypes.split(',').map((s) => s.trim()).filter(Boolean)) : null);
    const wireModels = runtime.modelRuntime
      .getAllModels()
      .filter((m) => runtime.isProviderEnabled(m.provider))
      .map((m) => runtime.toWireModel(m, configured, explicitOpenCode))
      .filter((m) => !typeFilter || (isString(m.type) && typeFilter.has(m.type)));
    res.json({ location, data: wireModels });
    return true;
  }

  if (req.method === 'POST' && (pathname === '/api/model/refresh' || pathname === '/api/provider/refresh')) {
    await runtime.syncConfigProviders(directory);
    const body = isRecord(req.body) ? req.body : {};
    const providers = Array.isArray(body.providers)
      ? body.providers.filter(isString)
      : undefined;
    const refreshOptions: Parameters<typeof runtime.refreshCatalog>[1] = {
      force: body.force !== false,
    };
    if (providers && providers.length > 0) refreshOptions.providers = providers;
    const result = await runtime.refreshCatalog(directory, refreshOptions);
    res.json({ location, data: result });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/model/default') {
    await runtime.syncConfigProviders(directory);
    const configured = await runtime.getConfiguredProviderSet();
    const explicitOpenCode = await runtime.hasExplicitOpenCodeKey();
    const chosen = await runtime.pickDefaultModel(explicitOpenCode, configured);
    res.json({
      location,
      data: chosen ? runtime.toWireModel(chosen, configured, explicitOpenCode) : null,
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/integration') {
    await runtime.syncConfigProviders(directory);
    const integrations = await Promise.all(
      runtime.modelRuntime.getProviders().map((p) => runtime.toWireIntegration(p)),
    );
    res.json({ location, data: integrations });
    return true;
  }

  const integrationMatch = pathname.match(/^\/api\/integration\/([^/]+)$/);
  if (req.method === 'GET' && integrationMatch) {
    await runtime.syncConfigProviders(directory);
    const integrationID = decodeURIComponent(integrationMatch[1] ?? '');
    const provider = runtime.modelRuntime.getProvider(integrationID);
    if (!provider) {
      res.status(404).json({ error: `Integration ${integrationID} not found` });
      return true;
    }
    res.json({ location, data: await runtime.toWireIntegration(provider) });
    return true;
  }

  const connectKeyMatch = pathname.match(/^\/api\/integration\/([^/]+)\/connect\/key$/);
  if (req.method === 'POST' && connectKeyMatch) {
    const integrationID = decodeURIComponent(connectKeyMatch[1] ?? '');
    const body = isRecord(req.body) ? req.body : {};
    const key = asNonEmptyString(body.key) ?? (isRecord(body.answer) ? asNonEmptyString(body.answer.apiKey) : null);
    if (!key) {
      res.status(400).json({ error: 'key is required' });
      return true;
    }
    await runtime.setProviderApiKey(integrationID, key, directory);
    res.status(204).end();
    return true;
  }

  const connectExtMatch = pathname.match(/^\/api\/integration\/([^/]+)\/connect\/external$/);
  if (req.method === 'POST' && connectExtMatch) {
    res.status(204).end();
    return true;
  }

  const oauthStartMatch = pathname.match(/^\/api\/integration\/([^/]+)\/connect\/oauth$/);
  if (req.method === 'POST' && oauthStartMatch) {
    const integrationID = decodeURIComponent(oauthStartMatch[1] ?? '');
    const provider = runtime.modelRuntime.getProvider(integrationID);
    if (!provider?.auth.oauth) {
      res.status(400).json({ error: `Provider ${integrationID} does not support OAuth` });
      return true;
    }
    const body = isRecord(req.body) ? req.body : {};
    const attempt = runtime.startOAuthAttempt(
      integrationID,
      asNonEmptyString(body.methodID) ?? 'oauth',
      directory,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    res.json({
      location,
      data: {
        attemptID: attempt.attemptID,
        integrationID: attempt.integrationID,
        methodID: attempt.methodID,
        url: attempt.url ?? '',
        instructions: attempt.instructions,
      },
    });
    return true;
  }

  const oauthStatusMatch = pathname.match(/^\/api\/integration\/([^/]+)\/connect\/oauth\/([^/]+)$/);
  if (oauthStatusMatch) {
    const attemptID = decodeURIComponent(oauthStatusMatch[2] ?? '');
    if (req.method === 'GET') {
      const attempt = runtime.getOAuthAttempt(attemptID);
      if (!attempt) {
        res.status(404).json({ error: 'OAuth attempt not found' });
        return true;
      }
      res.json({
        location,
        data: {
          status: attempt.status,
          url: attempt.url,
          instructions: attempt.instructions,
          error: attempt.error,
        },
      });
      return true;
    }
    if (req.method === 'DELETE') {
      runtime.cancelOAuthAttempt(attemptID);
      res.status(204).end();
      return true;
    }
  }

  const oauthCompleteMatch = pathname.match(/^\/api\/integration\/([^/]+)\/connect\/oauth\/([^/]+)\/complete$/);
  if (req.method === 'POST' && oauthCompleteMatch) {
    const attemptID = decodeURIComponent(oauthCompleteMatch[2] ?? '');
    const attempt = runtime.getOAuthAttempt(attemptID);
    if (!attempt) {
      res.status(404).json({ error: 'OAuth attempt not found' });
      return true;
    }
    const body = isRecord(req.body) ? req.body : {};
    if (isString(body.code) && attempt.resolveInput) {
      attempt.resolveInput(body.code);
    }
    await attempt.promise;
    if (attempt.status === 'failed') {
      res.status(400).json({ error: attempt.error || 'OAuth failed' });
      return true;
    }
    res.status(204).end();
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/credential') {
    res.json({ location, data: await runtime.listWireCredentials() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/credential') {
    const body = isRecord(req.body) ? req.body : {};
    const integrationID = asNonEmptyString(body.integrationID);
    const value = isRecord(body.value) ? body.value : null;
    if (!integrationID || !value) {
      res.status(400).json({ error: 'integrationID and value are required' });
      return true;
    }
    if (value.type === 'key' && isString(value.key)) {
      await runtime.setProviderApiKey(integrationID, value.key, directory);
    }
    const creds = await runtime.listWireCredentials();
    const created = creds.find((c) => c.integrationID === integrationID) ?? {
      id: `cred_${integrationID}`,
      integrationID,
      label: asNonEmptyString(body.label) ?? integrationID,
      active: true,
      value: toJsonObject(value),
    };
    res.json({ location, data: created });
    return true;
  }

  const credActivateMatch = pathname.match(/^\/api\/credential\/([^/]+)\/activate$/);
  if (req.method === 'POST' && credActivateMatch) {
    const credentialID = decodeURIComponent(credActivateMatch[1] ?? '');
    const providerID = credentialID.startsWith('cred_') ? credentialID.slice(5) : credentialID;
    if (!(await runtime.hasCredential(providerID))) {
      res.status(404).json({ error: 'Credential not found' });
      return true;
    }
    res.status(204).end();
    return true;
  }

  const credMatch = pathname.match(/^\/api\/credential\/([^/]+)$/);
  if (credMatch) {
    const credentialID = decodeURIComponent(credMatch[1] ?? '');
    const providerID = credentialID.startsWith('cred_') ? credentialID.slice(5) : credentialID;
    if (req.method === 'PATCH') {
      const body = isRecord(req.body) ? req.body : {};
      const label = asNonEmptyString(body.label);
      if (!label) {
        res.status(400).json({ error: 'label is required' });
        return true;
      }
      if (!(await runtime.setCredentialLabel(providerID, label, directory))) {
        res.status(404).json({ error: 'Credential not found' });
        return true;
      }
      res.status(204).end();
      return true;
    }
    if (req.method === 'DELETE') {
      await runtime.removeProviderCredential(providerID, directory);
      res.status(204).end();
      return true;
    }
  }

  if (req.method === 'POST' && pathname === '/api/experimental/generate/text') {
    const body = isRecord(req.body) ? req.body : {};
    const prompt = asNonEmptyString(body.prompt);
    if (!prompt) {
      res.status(400).json({ error: 'prompt is required' });
      return true;
    }
    const modelObj = isRecord(body.model) && isString(body.model.providerID) && isString(body.model.id)
      ? body.model
      : null;
    const modelRef: SessionWireModelRef | null = modelObj
      ? (() => {
          const ref: SessionWireModelRef = {
            providerID: String(modelObj.providerID),
            id: String(modelObj.id),
          };
          if (isString(modelObj.variant) && modelObj.variant) ref.variant = modelObj.variant;
          return ref;
        })()
      : null;
    const genInput: Parameters<PiModelsAndAuthRuntime['generateText']>[0] = { prompt, model: modelRef };
    const sys = asNonEmptyString(body.system);
    if (sys) genInput.system = sys;
    if (isNumber(body.maxOutputTokens)) genInput.maxTokens = body.maxOutputTokens;
    const result = await runtime.generateText(genInput);
    res.json({ data: result });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/experimental/generate/decisions') {
    const body = isRecord(req.body) ? req.body : {};
    const modelObj = isRecord(body.model) ? body.model : null;
    if (!modelObj || !isString(modelObj.providerID) || !isString(modelObj.id)) {
      res.status(400).json({ error: 'model is required' });
      return true;
    }
    const inputParts = Array.isArray(body.input) ? body.input.filter(isRecord).map(toJsonObject) : [];
    const questions = Array.isArray(body.questions) ? body.questions.filter(isRecord).map(toJsonObject) : [];
    const modelRef: SessionWireModelRef = {
      providerID: modelObj.providerID,
      id: modelObj.id,
    };
    if (isString(modelObj.variant) && modelObj.variant) modelRef.variant = modelObj.variant;
    const result = await runtime.generateDecisions({
      model: modelRef,
      input: inputParts,
      questions,
    });
    res.json({ data: result });
    return true;
  }

  return false;
};
