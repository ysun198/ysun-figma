#!/usr/bin/env node
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  bridgeStateDirectory,
  connectionPath,
  writePrivateJson,
  readNativeBuild,
} = require('./state.cjs');
const {
  BRIDGE_RUNTIME_VERSION,
  BRIDGE_PROTOCOL_VERSION,
  formatBridgeError,
} = require('../shared/core.js');
const { createArtifacts, validName } = require('./artifacts.cjs');
const { resolveTarget, targetIdentity, sameFile } = require('./targets.cjs');
const {
  createExecution,
  MAX_RUN_MS,
  TERMINAL_STATES,
  resolved,
} = require('./execution.cjs');
const { fileList } = require('./file-list.cjs');
const PROTOCOL_VERSION = BRIDGE_PROTOCOL_VERSION;
const GRANT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const PACKAGE_VERSION = require('../../package.json').version;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = require('./native-profiles.cjs').relayPort();
const CLIENT_LEASE_MS = 45_000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const ALLOWED_ORIGINS = new Set([
  'null',
  'https://figma.com',
  'https://www.figma.com',
]);
const NO_VALUE = Symbol('no-value');
function safeEqual(a, b) {
  const x = Buffer.from(a || ''),
    y = Buffer.from(b || '');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function problem(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}
function publicClient(client, now, expectedNativeBuild) {
  const value = Object.fromEntries(
    [
      'id',
      'instanceId',
      'fileName',
      'fileKey',
      'editorType',
      'pageName',
      'pageId',
      'selection',
      'selectionCount',
      'documentId',
      'pluginId',
      'runtimeVersion',
      'nativeBuild',
      'documentRevision',
      'startedAt',
      'lastSeenAt',
      'expiresAt',
    ].map((key) => [key, client[key]]),
  );
  return {
    ...value,
    needsPluginUpdate:
      value.runtimeVersion !== BRIDGE_RUNTIME_VERSION ||
      !!(expectedNativeBuild && value.nativeBuild !== expectedNativeBuild),
    connected:
      !client.suspended &&
      now - value.lastSeenAt <= CLIENT_LEASE_MS &&
      now < value.expiresAt,
  };
}

function summarizeStatus(
  state,
  { scope = 'connected', clientId, fileKey } = {},
) {
  if (!['connected', 'all'].includes(scope))
    throw new Error('status scope must be connected or all');
  if (scope === 'all' && (clientId || fileKey))
    throw new Error('choose all history or one connected file');
  const selected =
    clientId || fileKey
      ? resolveTarget({ clientId, fileKey }, state.clients).clientId
      : null;
  const visible = state.clients
    .filter(
      (client) => client.connected && (!selected || client.id === selected),
    )
    .map(targetIdentity);
  const jobCounts = state.jobCounts || {};
  if (!state.jobCounts)
    for (const job of state.jobs)
      jobCounts[job.status] = (jobCounts[job.status] || 0) + 1;
  const unresolved = state.jobs.filter((j) => !resolved(j));
  const jobs = unresolved
    .filter(
      (j) =>
        scope === 'all' ||
        (j.target && visible.some((target) => sameFile(j.target, target))),
    )
    .map((j) => ({
      id: j.id,
      kind: j.kind,
      status: j.status,
      target: j.target,
      createdAt: j.createdAt,
      startedAt: j.startedAt,
      ...(j.status === 'queued' ? { expiresAt: j.expiresAt } : {}),
      ...(j.options
        ? { readOnly: j.options.readOnly, rootId: j.options.rootId }
        : {}),
      finishedAt: j.finishedAt,
      reconciledAt: j.reconciledAt,
      error: typeof j.error === 'string' ? j.error.slice(0, 280) : j.error,
      errorTruncated: typeof j.error === 'string' && j.error.length > 280,
    }));
  return {
    protocolVersion: state.protocolVersion,
    version: state.version,
    runtimeVersion: state.runtimeVersion,
    clients: selected
      ? state.clients.filter((client) => client.id === selected)
      : state.clients,
    jobsScope: { scope, ...(selected ? { clientId: selected } : {}) },
    scopedUnresolvedJobCount: jobs.length,
    jobs,
    globalUnresolvedJobCount: unresolved.length,
    jobCount: Object.values(jobCounts).reduce((sum, count) => sum + count, 0),
    jobCounts,
    jobsTruncated: false,
  };
}
function createBridgeServer(options = {}) {
  const host = options.host || DEFAULT_HOST;
  if (host !== DEFAULT_HOST)
    throw new Error('the bridge must bind to IPv4 loopback');
  const port = options.port === undefined ? DEFAULT_PORT : options.port;
  const token = options.token || crypto.randomBytes(32).toString('base64url');
  const now = options.now || Date.now;
  const expectedNativeBuild = options.nativeBuild ?? readNativeBuild();
  if (
    expectedNativeBuild !== null &&
    !/^[a-f0-9]{64}$/.test(expectedNativeBuild)
  )
    throw new Error('Invalid expected native build identity');
  const clientStatus = (client) =>
    publicClient(client, now(), expectedNativeBuild);
  const clients = new Map(),
    sessions = new Map(),
    pairings = new Map();
  let grants = new Map();
  let execution, externalJobs;
  let desktop;
  let admittedRequests = 0;
  const catalog = require('./catalog.cjs').createCatalog(options.catalogPath);
  let catalogWorker = null;
  const grantPath =
    options.databasePath &&
    path.join(path.dirname(options.databasePath), 'authorizations.json');
  const artifactDirectory =
    options.artifactDirectory ||
    (options.databasePath
      ? path.join(path.dirname(options.databasePath), 'artifacts')
      : require('node:os').tmpdir() +
        '/figma-artifacts-' +
        crypto.randomUUID());
  const artifacts = createArtifacts(artifactDirectory);
  function storeGrant(id, value) {
    const next = new Map(grants);
    if (value) next.set(id, value);
    else next.delete(id);
    if (grantPath)
      writePrivateJson(grantPath, {
        protocolVersion: PROTOCOL_VERSION,
        grants: [...next.values()],
      });
    grants = next;
  }
  function metadata(client, body) {
    if (
      typeof body.nativeBuild === 'string' &&
      /^[a-f0-9]{64}$/.test(body.nativeBuild)
    )
      client.nativeBuild = body.nativeBuild;
    if (
      Number.isSafeInteger(body.documentRevision) &&
      body.documentRevision >= 0
    )
      client.documentRevision = body.documentRevision;
    for (const key of ['fileName', 'pageName', 'pageId', 'instanceId'])
      if (
        typeof body[key] === 'string' &&
        body[key].trim() &&
        body[key].length <= 1000
      )
        client[key] = body[key].trim();
    if (
      typeof body.fileKey === 'string' &&
      (!body.fileKey || /^[A-Za-z0-9]{6,100}$/.test(body.fileKey))
    )
      client.fileKey = body.fileKey;
    if (['figma', 'figjam', 'dev', 'slides', 'buzz'].includes(body.editorType))
      client.editorType = body.editorType;
    if (Array.isArray(body.selection)) {
      client.selection = body.selection
        .filter((id) => typeof id === 'string' && id.length <= 100)
        .slice(0, 100);
      client.selectionCount =
        Number.isSafeInteger(body.selectionCount) &&
        body.selectionCount >= client.selection.length
          ? body.selectionCount
          : client.selection.length;
    }
  }
  function authorize(client, grantToken) {
    for (const [secret, session] of sessions)
      if (session.clientId === client.id) sessions.delete(secret);
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    client.expiresAt = now() + SESSION_TTL_MS;
    client.lastSeenAt = now();
    client.suspended = false;
    clients.set(client.id, client);
    sessions.set(sessionToken, {
      clientId: client.id,
      expiresAt: client.expiresAt,
    });
    notifyChange();
    return {
      protocolVersion: PROTOCOL_VERSION,
      token: sessionToken,
      ...(grantToken ? { grantToken } : {}),
      client: clientStatus(client),
      expiresAt: client.expiresAt,
      recovery: execution.recovery(client.id),
    };
  }
  const changes = new EventEmitter();
  changes.setMaxListeners(100);
  let changePending = false;
  function notifyChange() {
    if (changePending) return;
    changePending = true;
    queueMicrotask(() => {
      changePending = false;
      if (ready) maintain();
      changes.emit('change');
    });
  }
  let pairingFailures = { count: 0, since: now() };
  function restoreGrants() {
    if (grantPath && fs.existsSync(grantPath)) {
      const stored = JSON.parse(fs.readFileSync(grantPath, 'utf8'));
      if (
        stored.protocolVersion !== PROTOCOL_VERSION ||
        !Array.isArray(stored.grants)
      )
        throw new Error('unsupported authorization store');
      for (const grant of stored.grants)
        if (grant.expiresAt > now()) grants.set(grant.client.id, grant);
    }
  }
  let nextCleanup = 0,
    nextAssetCleanup = 0,
    cleanupTimer;
  const activeClients = () =>
    [...clients.values()].filter((client) => clientStatus(client).connected);
  function createPairing() {
    cleanup();
    if (pairings.size >= 10)
      throw problem(429, 'too many pending pairing codes');
    const code = crypto.randomBytes(16).toString('hex'),
      expiresAt = now() + PAIRING_TTL_MS;
    pairings.set(code, expiresAt);
    notifyChange();
    return { code, expiresAt };
  }
  function cleanup() {
    let next = execution.cleanup(clients, externalJobs?.isRunning);
    if (now() >= nextAssetCleanup)
      nextAssetCleanup = artifacts.cleanupAssets(now(), execution.assetIds());
    next = Math.min(next, nextAssetCleanup);
    for (const [secret, session] of sessions)
      if (now() >= session.expiresAt) sessions.delete(secret);
      else next = Math.min(next, session.expiresAt);
    for (const [code, expiry] of pairings)
      if (now() >= expiry) pairings.delete(code);
      else next = Math.min(next, expiry);
    for (const [id, client] of clients)
      if (now() >= client.expiresAt) clients.delete(id);
      else next = Math.min(next, client.expiresAt);
    clearTimeout(cleanupTimer);
    nextCleanup = next;
    if (Number.isFinite(next))
      cleanupTimer = setTimeout(maintain, Math.max(1, next - now())).unref();
  }
  function maintain() {
    try {
      cleanup();
    } catch (error) {
      options.onError?.(error);
      cleanupTimer = setTimeout(maintain, 60000).unref();
    }
  }
  // Call immediately after the initial synchronous read. There is no await
  // between checking the ledger and subscribing, including on disconnect.
  function waitForChange(event, read, timeoutMs, res) {
    return new Promise((resolve, reject) => {
      let complete = false;
      const finish = (value, error) => {
        if (complete) return;
        complete = true;
        clearTimeout(timer);
        changes.off(event, check);
        res.off('close', disconnected);
        if (error) reject(error);
        else resolve(value);
      };
      const check = () => {
        try {
          const value = read();
          if (value !== NO_VALUE) finish(value);
        } catch (error) {
          finish(null, error);
        }
      };
      const disconnected = () => finish(NO_VALUE);
      const timer = setTimeout(() => finish(NO_VALUE), timeoutMs);
      res.on('close', disconnected);
      changes.on(event, check);
    });
  }
  function send(res, status, body) {
    if (res.destroyed) return;
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
  }
  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES)
        throw problem(413, 'request body exceeds 5 MB');
      chunks.push(chunk);
    }
    try {
      const value = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString('utf8'))
        : {};
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error();
      return value;
    } catch {
      throw problem(400, 'expected a JSON object');
    }
  }
  function claimNextJob(client) {
    const state = clientStatus(client);
    if (
      clients.get(client.id) !== client ||
      !state.connected ||
      state.needsPluginUpdate
    )
      return NO_VALUE;
    return (
      execution.claim(targetIdentity(catalog.decorate([client])[0])) || NO_VALUE
    );
  }

  let ready = false,
    maintenance = false;
  function authorizeRequest(req) {
    const authorization = req.headers.authorization || '';
    const supplied = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';
    const admin = safeEqual(supplied, token);
    const session = sessions.get(supplied);
    if (!admin && (!session || now() >= session.expiresAt))
      throw problem(401, 'invalid or expired bridge session');
    const requireAdmin = () => {
      if (!admin)
        throw problem(403, 'this operation requires the local MCP credential');
    };
    const requireClient = (id) => {
      if (!session || (id && id !== session.clientId))
        throw problem(403, 'this operation belongs to another client');
      if (sessions.get(supplied) !== session || now() >= session.expiresAt)
        throw problem(401, 'session was rotated or expired');
      return clients.get(session.clientId);
    };
    return { admin, session, supplied, requireAdmin, requireClient };
  }

  async function pairClientRoute({ req, res }) {
    const body = await readJson(req);
    if (now() - pairingFailures.since > 60000)
      pairingFailures = { count: 0, since: now() };
    if (pairingFailures.count >= 20)
      throw problem(429, 'too many pairing attempts; retry after one minute');
    if (body.runtimeVersion !== BRIDGE_RUNTIME_VERSION)
      throw problem(
        409,
        `plugin runtime is outdated; expected ${BRIDGE_RUNTIME_VERSION}`,
      );
    if (
      !/^[A-Za-z0-9_-]{8,100}$/.test(body.clientId || '') ||
      typeof body.fileName !== 'string' ||
      !body.fileName.trim()
    )
      throw problem(400, 'clientId and fileName are required');
    const expiry = pairings.get(body.code);
    if (!expiry || now() >= expiry) {
      pairingFailures.count++;
      throw problem(401, 'invalid or expired pairing code');
    }
    const grantToken = crypto.randomBytes(32).toString('base64url');
    const client = {
      id: body.clientId,
      fileName: body.fileName.trim(),
      pageName: String(body.pageName || ''),
      pluginId: String(body.pluginId || ''),
      runtimeVersion: BRIDGE_RUNTIME_VERSION,
      startedAt: now(),
      lastSeenAt: now(),
      expiresAt: now() + SESSION_TTL_MS,
    };
    if (
      typeof body.documentId === 'string' &&
      /^[a-f0-9]{32}$/.test(body.documentId)
    )
      client.documentId = body.documentId;
    metadata(client, body);
    storeGrant(client.id, {
      hash: crypto.createHash('sha256').update(grantToken).digest('hex'),
      client: { ...client },
      expiresAt: now() + GRANT_TTL_MS,
    });
    pairings.delete(body.code);
    return send(res, 200, authorize(client, grantToken));
  }

  async function resumeClientRoute({ req, res }) {
    const body = await readJson(req),
      grant = grants.get(body.clientId);
    if (body.runtimeVersion !== BRIDGE_RUNTIME_VERSION)
      throw problem(409, 'update the plugin before reconnecting');
    const hash = crypto
      .createHash('sha256')
      .update(String(body.grantToken || ''))
      .digest('hex');
    if (!grant || grant.expiresAt <= now() || !safeEqual(hash, grant.hash))
      throw problem(
        401,
        'authorization was revoked or expired; enter a new pairing code',
      );
    if (grant.client.documentId && body.documentId !== grant.client.documentId)
      throw problem(403, 'authorization belongs to another document');
    const existing = clients.get(body.clientId);
    if (
      existing &&
      clientStatus(existing).connected &&
      body.instanceId &&
      existing.instanceId &&
      existing.instanceId !== body.instanceId
    )
      throw problem(
        409,
        'this document is already connected in another plugin window; close that window first',
      );
    const client = { ...(existing || grant.client) };
    if (
      existing &&
      body.instanceId &&
      existing.instanceId &&
      body.instanceId !== existing.instanceId
    ) {
      // A forced native Cancel may destroy the iframe without beforeunload.
      // Reopening must not inherit that instance's claimed or queued jobs.
      execution.endInstance(
        existing.id,
        'the original plugin instance ended; inspect any uncertain write',
      );
    }
    client.runtimeVersion = BRIDGE_RUNTIME_VERSION;
    metadata(client, body);
    storeGrant(client.id, {
      ...grant,
      client: { ...client },
      expiresAt: now() + GRANT_TTL_MS,
    });
    return send(res, 200, authorize(client));
  }

  async function createPairingRoute({ res, requireAdmin }) {
    requireAdmin();
    return send(res, 201, createPairing());
  }

  async function suspendClientRoute({ res, requireClient }) {
    const client = requireClient();
    client.suspended = true;
    client.lastSeenAt = now() - CLIENT_LEASE_MS - 1;
    execution.endInstance(
      client.id,
      'plugin closed before its receipt was delivered; inspect the original operation',
    );
    notifyChange();
    return send(res, 200, { suspended: true });
  }

  async function heartbeatRoute({ req, res, requireClient }) {
    const body = await readJson(req);
    const client = requireClient();
    if (!client) throw problem(401, 'client must pair again');
    client.lastSeenAt = now();
    metadata(client, body);
    notifyChange();
    // State comes from the canonical ledger, scoped to this paired client.
    // A poll is a claim: losing its reply may leave an unknown native action.
    return send(res, 200, {
      client: clientStatus(client),
      recovery: execution.recovery(client.id),
    });
  }

  async function revokeClientRoute({
    res,
    admin,
    requireClient,
    match: revoke,
  }) {
    if (!admin) requireClient(revoke[1]);
    storeGrant(revoke[1]);
    clients.delete(revoke[1]);
    for (const [secret, value] of sessions)
      if (value.clientId === revoke[1]) sessions.delete(secret);
    execution.endInstance(
      revoke[1],
      'authorization revoked before result delivery',
    );
    cleanup();
    notifyChange();
    return send(res, 200, { revoked: revoke[1] });
  }

  async function maintenanceRoute({ res, requireAdmin }) {
    requireAdmin();
    // Admission and the ledger check share the server's synchronous turn.
    // Never let an edit enter between the updater's idle check and stop.
    if (
      externalJobs?.pendingCount ||
      admittedRequests ||
      catalogWorker ||
      execution.active().length
    )
      throw problem(409, 'Finish pending operations before updating');
    maintenance = true;
    return send(res, 200, { idle: true });
  }

  async function statusRoute({ res, url, requireAdmin }) {
    requireAdmin();
    const state = {
      version: PACKAGE_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      runtimeVersion: BRIDGE_RUNTIME_VERSION,
      clients: catalog.decorate(
        activeClients().map((client) => clientStatus(client)),
      ),
    };
    if (url.searchParams.get('clientsOnly') === '1')
      return send(res, 200, state);
    if (url.searchParams.get('summary') !== '1')
      return send(res, 200, {
        ...state,
        jobs: execution.list(),
      });
    try {
      return send(
        res,
        200,
        summarizeStatus(
          {
            ...state,
            jobs: execution.unresolved(),
            jobCounts: execution.counts(),
          },
          Object.fromEntries(
            ['scope', 'clientId', 'fileKey']
              .filter((key) => url.searchParams.has(key))
              .map((key) => [key, url.searchParams.get(key)]),
          ),
        ),
      );
    } catch (error) {
      throw problem(400, formatBridgeError(error));
    }
  }

  function listFiles(fileKey) {
    return fileList(
      {
        version: PACKAGE_VERSION,
        clients: catalog.decorate(
          activeClients().map((client) => clientStatus(client)),
        ),
        jobs: execution.active(),
      },
      catalog.view(fileKey),
    );
  }
  async function filesRoute({ res, url, requireAdmin }) {
    requireAdmin();
    return send(res, 200, listFiles(url.searchParams.get('fileKey')));
  }
  async function openRoute({ req, res }) {
    const input = await readJson(req);
    const result = await desktop.connect(input, true);
    // Keep the original Widget receipt independent of optional catalog reads.
    return send(
      res,
      200,
      result.job ? result : { ...result, ...listFiles(input.fileKey) },
    );
  }

  async function desktopFilesRoute({ res, url, requireAdmin }) {
    requireAdmin();
    return send(
      res,
      200,
      await require('./desktop.cjs').readDesktopFiles({
        fileKey: url.searchParams.get('fileKey') || undefined,
      }),
    );
  }

  async function restRoute({ req, res, url, requireAdmin }) {
    requireAdmin();
    const input = await readJson(req),
      rest = require('./rest.cjs');
    if (input.action !== 'request')
      throw problem(400, 'REST transport requires action=request');
    const request = rest.prepare(input),
      auth = await rest.verifiedCredentials({
        profile: request.credentialProfile,
        request,
        ...(options.restFetch ? { fetch: options.restFetch } : {}),
      });
    if (!auth.token && auth.type !== 'public')
      throw Object.assign(
        problem(
          401,
          'Configure Figma REST credentials before making this request',
        ),
        { code: 'REST_AUTH_REQUIRED' },
      );
    if (!auth.accountId)
      throw problem(400, 'REST credential identity is missing');
    return send(
      res,
      200,
      await externalJobs.run({
        id: request.operationId,
        kind: 'rest',
        accountId: auth.accountId,
        fileKey: request.fileKey,
        fileKeys: request.fileKeys,
        source: 'Figma REST ' + request.method + ' ' + request.url,
        args: request.body,
        readOnly: request.readOnly,
        perform: () =>
          rest.execute(request, {
            auth,
            ...(options.restFetch ? { fetch: options.restFetch } : {}),
          }),
      }),
    );
  }

  async function communityRoute({ req, res, requireAdmin }) {
    requireAdmin();
    const research =
      options.communityResearch || require('./community.cjs').researchCommunity;
    return send(res, 200, await research(await readJson(req)));
  }

  async function catalogRoute({ req, res, requireAdmin }) {
    requireAdmin();
    if (req.method === 'GET') return send(res, 200, catalog.view());
    if (req.method === 'POST') {
      try {
        const value = catalog.update(await readJson(req));
        notifyChange();
        return send(res, 200, value);
      } catch (error) {
        throw problem(400, formatBridgeError(error));
      }
    }
  }

  async function bindCatalogRoute({ req, res, requireAdmin }) {
    requireAdmin();
    try {
      const value = catalog.bind(
        await readJson(req),
        activeClients().map((client) => clientStatus(client)),
      );
      notifyChange();
      return send(res, 200, value);
    } catch (error) {
      throw problem(400, formatBridgeError(error));
    }
  }

  async function syncCatalogRoute({ req, res, requireAdmin }) {
    requireAdmin();
    const { force } = await readJson(req),
      state = catalog.view();
    if (
      catalogWorker ||
      (!force &&
        Date.now() - Date.parse(state.lastAttemptAt || state.syncedAt) <
          (state.status === 'ready' ? 5 * 60 * 1000 : 30000))
    )
      return send(res, 200, state);
    catalog.update({ status: 'syncing' });
    notifyChange();
    const environment = {
      ...process.env,
      ...(options.catalogPath
        ? { FIGMA_PLUGIN_STATE_DIR: path.dirname(options.catalogPath) }
        : {}),
    };
    const worker = require('node:child_process').spawn(
      '/bin/sh',
      [
        path.join(__dirname, '../../scripts/run-node.sh'),
        path.join(__dirname, 'catalog-sync.cjs'),
      ],
      {
        cwd: path.join(__dirname, '../..'),
        env: environment,
        stdio: 'ignore',
      },
    );
    catalogWorker = worker;
    const ended = () => {
      if (catalogWorker === worker) {
        catalogWorker = null;
        if (catalog.view().status === 'syncing')
          catalog.update({
            status: 'incomplete',
            error: 'account_sync_interrupted',
          });
        notifyChange();
      }
    };
    worker.once('error', ended);
    worker.once('exit', ended);
    worker.unref();
    return send(res, 200, catalog.view());
  }

  async function uploadAssetRoute({
    req,
    res,
    requireAdmin,
    match: assetUpload,
  }) {
    requireAdmin();
    const result = {
      assetId: assetUpload[1],
      ...(await artifacts.save('assets', assetUpload[1], req)),
    };
    nextAssetCleanup = 0;
    notifyChange();
    return send(res, 201, result);
  }

  async function binaryRoute({
    req,
    res,
    requireAdmin,
    requireClient,
    match: binary,
  }) {
    const job = execution.get(binary[1], { payload: true, result: false }),
      name = decodeURIComponent(binary[3]);
    if (!job || job.archived || !validName(name))
      throw problem(404, 'job or artifact was not found');
    if (req.method === 'POST' && binary[2] === 'exports') {
      const client = requireClient();
      if (job.clientId !== client.id)
        throw problem(403, 'artifact belongs to another client');
      return send(res, 200, await artifacts.save(job.id, name, req));
    }
    if (req.method === 'GET' && binary[2] === 'assets') {
      const client = requireClient();
      if (job.clientId !== client.id)
        throw problem(403, 'asset belongs to another client');
      const asset = job.assets && job.assets[name];
      if (!asset || typeof asset !== 'object')
        throw problem(404, 'asset was not found');
      return artifacts.send('assets', asset.assetId, res);
    }
    if (req.method === 'GET' && binary[2] === 'exports') {
      requireAdmin();
      return artifacts.send(job.id, name, res);
    }
  }

  async function claimJobRoute({ res, url, session, supplied, requireClient }) {
    const client = requireClient(url.searchParams.get('clientId'));
    client.lastSeenAt = now();
    const waitMs = Math.max(
      0,
      Math.min(25000, Number(url.searchParams.get('wait') || 0) || 0),
    );
    const claim = () => {
      if (sessions.get(supplied) !== session)
        throw problem(401, 'session was rotated');
      return claimNextJob(client);
    };
    let job = claim();
    if (job === NO_VALUE && waitMs)
      job = await waitForChange('change', claim, waitMs, res);
    client.lastSeenAt = now();
    return job === NO_VALUE ? send(res, 204) : send(res, 200, { job });
  }

  function nativePayload(body) {
    const { source, args = {}, assets = {} } = body;
    try {
      if (body.kind === 'edit') {
        const { validate, editArguments } = require('./mcp-contract.cjs');
        validate(args, editArguments);
        if (
          !body.target?.fileKey ||
          !body.options?.rootId ||
          source ||
          Object.keys(assets).length
        )
          throw new Error(
            'A layer edit requires an exact file and node without a script or assets',
          );
        return {
          source: null,
          args,
          assets: {},
          options: {
            rootId: body.options.rootId,
            readOnly: false,
            commitUndo: true,
          },
        };
      }
      if (
        typeof source !== 'string' ||
        !source.trim() ||
        Buffer.byteLength(source) > 1024 * 1024
      )
        throw new Error('script source must be nonempty and at most 1 MiB');
      if (!assets || typeof assets !== 'object' || Array.isArray(assets))
        throw new Error(
          'assets must map simple names to uploaded byte receipts',
        );
      let inputBytes = 0;
      for (const [name, asset] of Object.entries(assets)) {
        if (
          !validName(name) ||
          !/^[A-Za-z0-9_-]{8,100}$/.test(asset?.assetId || '')
        )
          throw new Error(
            'assets must map simple names to uploaded byte receipts',
          );
        const stored = artifacts.describe('assets', asset.assetId);
        if (stored.sha256 !== asset.sha256)
          throw new Error('invalid uploaded asset receipt');
        inputBytes += stored.size;
        if (inputBytes > 32 * 1024 * 1024)
          throw new Error('assets exceed 32 MiB total');
      }
      return { source, args, assets, options: body.options };
    } catch (error) {
      throw problem(400, formatBridgeError(error));
    }
  }

  async function submitJobRoute({ req, res, requireAdmin }) {
    requireAdmin();
    const body = await readJson(req);
    const kind = body.kind || 'exec';
    if (kind !== 'exec' && kind !== 'edit')
      throw problem(400, 'unknown native operation');
    const payload = nativePayload(body);
    const id = body.operationId;
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(id))
      throw problem(400, 'invalid operationId');
    if (
      !body.target ||
      !/^[A-Za-z0-9_-]{8,100}$/.test(body.target.clientId || '') ||
      !['fileKey', 'documentId', 'instanceId', 'editorType'].every((key) =>
        Object.hasOwn(body.target, key),
      )
    )
      throw problem(400, 'resolve an exact target before submission');
    const expected = targetIdentity({
      ...body.target,
      id: body.target.clientId,
    });
    const { job, created } = execution.submit(
      {
        id,
        kind,
        ...payload,
        target: expected,
        expiresInMs: body.expiresInMs,
      },
      catalog.decorate(activeClients().map((client) => clientStatus(client))),
    );
    return send(res, created ? 202 : 200, { job });
  }

  async function completeJobRoute({
    req,
    res,
    requireClient,
    match: resultMatch,
  }) {
    const body = await readJson(req);
    const client = requireClient(body.clientId);
    const job = execution.complete(resultMatch[1], client.id, body);
    if (body.context) metadata(client, body.context);
    // Context and durable receipt are visible in the same host snapshot.
    notifyChange();
    return send(res, 200, { job });
  }

  async function reconcileJobRoute({
    req,
    res,
    requireAdmin,
    match: resolveMatch,
  }) {
    requireAdmin();
    const job = execution.reconcile(resolveMatch[1], await readJson(req));
    return send(res, 200, { job });
  }

  async function getJobRoute({ res, url, requireAdmin, match: jobMatch }) {
    requireAdmin();
    const job = execution.get(jobMatch[1]);
    if (!job) throw problem(404, 'job was not found');
    const waitMs = Math.max(
      0,
      Math.min(30000, Number(url.searchParams.get('wait') || 0) || 0),
    );
    if (!waitMs || TERMINAL_STATES.has(job.status))
      return send(res, 200, { job });
    await waitForChange('terminal:' + job.id, () => true, waitMs, res);
    return send(res, 200, { job: execution.get(job.id) });
  }

  const desktopAction =
    (action) =>
    async ({ req, res }) =>
      send(res, 200, await desktop[action](await readJson(req)));

  const routes = [
    { method: 'POST', path: '/v1/pair', public: true, handle: pairClientRoute },
    {
      method: 'POST',
      path: '/v1/resume',
      public: true,
      handle: resumeClientRoute,
    },
    { method: 'POST', path: '/v1/pairings', handle: createPairingRoute },
    { method: 'POST', path: '/v1/clients/suspend', handle: suspendClientRoute },
    { method: 'POST', path: '/v1/clients/heartbeat', handle: heartbeatRoute },
    {
      method: 'DELETE',
      path: /^\/v1\/clients\/([^/]+)$/,
      handle: revokeClientRoute,
    },
    { method: 'POST', path: '/v1/maintenance', handle: maintenanceRoute },
    { method: 'GET', path: '/v1/status', handle: statusRoute },
    { method: 'GET', path: '/v1/files', handle: filesRoute },
    { method: 'GET', path: '/v1/desktop/files', handle: desktopFilesRoute },
    { method: 'POST', path: '/v1/rest', admit: true, handle: restRoute },
    {
      method: 'POST',
      path: '/v1/desktop',
      admit: true,
      handle: desktopAction('launch'),
    },
    {
      method: 'POST',
      path: '/v1/desktop/open',
      admit: true,
      handle: openRoute,
    },
    {
      method: 'POST',
      path: '/v1/desktop/connect',
      admit: true,
      handle: desktopAction('connect'),
    },
    {
      method: 'POST',
      path: '/v1/native-profile',
      admit: true,
      handle: desktopAction('prepare'),
    },
    { method: 'POST', path: '/v1/community', handle: communityRoute },
    { method: null, path: '/v1/catalog', handle: catalogRoute },
    { method: 'POST', path: '/v1/catalog/bind', handle: bindCatalogRoute },
    {
      method: 'POST',
      path: '/v1/catalog/sync',
      admit: true,
      handle: syncCatalogRoute,
    },
    {
      method: 'POST',
      path: /^\/v1\/assets\/([A-Za-z0-9_-]{8,100})$/,
      admit: true,
      handle: uploadAssetRoute,
    },
    {
      method: null,
      path: /^\/v1\/jobs\/([A-Za-z0-9_-]{8,100})\/(exports|assets)\/([^/]+)$/,
      handle: binaryRoute,
    },
    { method: 'GET', path: '/v1/jobs/next', handle: claimJobRoute },
    { method: 'POST', path: '/v1/jobs', admit: true, handle: submitJobRoute },
    {
      method: 'POST',
      path: /^\/v1\/jobs\/([^/]+)\/result$/,
      handle: completeJobRoute,
    },
    {
      method: 'POST',
      path: /^\/v1\/jobs\/([^/]+)\/reconcile$/,
      handle: reconcileJobRoute,
    },
    { method: 'GET', path: /^\/v1\/jobs\/([^/]+)$/, handle: getJobRoute },
  ];
  function findRoute(method, pathname) {
    for (const route of routes) {
      if (route.method && route.method !== method) continue;
      const match =
        typeof route.path === 'string'
          ? route.path === pathname
            ? []
            : null
          : pathname.match(route.path);
      if (match) return { ...route, match };
    }
    return null;
  }
  async function handle(req, res) {
    if (!ready) throw problem(503, 'relay initialization has not completed');
    const boundPort = server.address().port;
    if (
      ![`${host}:${boundPort}`, `localhost:${boundPort}`].includes(
        req.headers.host,
      )
    )
      throw problem(403, 'host is not allowed');
    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGINS.has(origin))
      throw problem(403, 'origin is not allowed');
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, DELETE, OPTIONS',
      );
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type',
      );
      if (req.headers['access-control-request-private-network'] === 'true')
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    if (req.method === 'OPTIONS') return send(res, 204);
    if (now() >= nextCleanup) cleanup();
    if (!req.url.startsWith('/') || req.url.startsWith('//'))
      throw problem(400, 'invalid request target');
    const url = new URL(req.url, `http://${host}:${boundPort}`);

    const route = findRoute(req.method, url.pathname);
    const authorization = route?.public ? {} : authorizeRequest(req);
    if (!route) throw problem(404, 'route was not found');
    const context = { req, res, url, ...authorization, match: route.match };
    if (route.admit) {
      authorization.requireAdmin();
      if (maintenance)
        throw Object.assign(
          problem(
            503,
            'The companion is activating an update; no operation was submitted',
          ),
          { phase: 'preflight' },
        );
      admittedRequests++;
      try {
        await route.handle(context);
      } finally {
        admittedRequests--;
      }
    } else await route.handle(context);
    if (!res.headersSent && !res.destroyed)
      throw problem(404, 'route was not found');
  }

  const server = http.createServer((req, res) =>
    handle(req, res).catch((error) => {
      if (res.headersSent) res.destroy();
      else
        send(res, error.statusCode || 500, {
          ...(error.code && typeof error.code === 'string'
            ? { code: error.code }
            : {}),
          error: formatBridgeError(error),
          ...Object.fromEntries(
            [
              'clients',
              'targets',
              'expected',
              'actual',
              'blockingOperationIds',
              'phase',
              'operationId',
            ]
              .filter((key) => error[key] !== undefined)
              .map((key) => [key, error[key]]),
          ),
        });
    }),
  );
  server.requestTimeout = 30000;
  return {
    token,
    clients,
    createPairing,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      // Bind first: a second process failing EADDRINUSE must never rewrite a
      // running owner's receipt journal or perform cleanup.
      try {
        execution = createExecution({
          databasePath: options.databasePath,
          now,
          admit(target) {
            if (desktop.recovering(target))
              throw Object.assign(
                problem(
                  503,
                  'Native connection recovery is in progress; no operation was submitted',
                ),
                { phase: 'preflight' },
              );
          },
          onChange(updated) {
            // Receipt waiters only need their own durable terminal transition.
            // Native claimers still observe file-wide barriers and lifecycle changes.
            for (const job of updated)
              if (!job.archived && TERMINAL_STATES.has(job.status))
                changes.emit('terminal:' + job.id);
            notifyChange();
          },
          onError: options.onError,
          artifacts,
        });
        externalJobs = require('./external-jobs.cjs').createExternalJobs({
          execution,
          artifacts,
        });
        desktop = require('./desktop-coordinator.cjs').createDesktopCoordinator(
          {
            execution,
            externalJobs,
            clients,
            catalog,
            activeClients: () => activeClients().map(clientStatus),
            clientStatus,
            notifyChange,
            createPairing,
            releasePairing: (code) => pairings.delete(code),
            expectedNativeBuild,
            launchDesktop: options.desktopLaunch,
            connectNative: options.nativeConnect,
          },
        );
        restoreGrants();
        ready = true;
        maintain();
      } catch (error) {
        execution?.close();
        execution = null;
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        throw error;
      }
      return {
        host,
        port: server.address().port,
        url: `http://${host}:${server.address().port}`,
      };
    },
    async stop() {
      ready = false;
      clearTimeout(cleanupTimer);
      await externalJobs?.close();
      if (catalogWorker) {
        const worker = catalogWorker;
        worker.kill('SIGTERM');
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            worker.kill('SIGKILL');
            resolve();
          }, 1500);
          worker.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (!options.databasePath && !options.artifactDirectory)
        fs.rmSync(artifactDirectory, { recursive: true, force: true });
      execution?.close();
      execution = null;
      changes.removeAllListeners();
      server.closeAllConnections();
      if (server.listening)
        await new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
    },
  };
}
function standaloneBridge(options) {
  return createBridgeServer({
    databasePath: path.join(bridgeStateDirectory(), 'operations.sqlite'),
    catalogPath: path.join(bridgeStateDirectory(), 'catalog.json'),
    onError: (error) =>
      process.stderr.write(`Ledger error: ${formatBridgeError(error)}\n`),
    ...options,
  });
}
async function probeInstalledRuntime() {
  // Exercise the real ledger and HTTP API without publishing a connection
  // receipt or letting the candidate take the native editor's port.
  const bridge = standaloneBridge({ port: 0 });
  try {
    const address = await bridge.start();
    const { bridgeRequest } = require('./bridge-client.cjs');
    const status = await bridgeRequest(
      { ...address, token: bridge.token, protocolVersion: PROTOCOL_VERSION },
      '/v1/status?summary=1',
    );
    console.log(status.version);
  } finally {
    await bridge.stop();
  }
}
async function runStandalone() {
  const bridge = standaloneBridge();
  const address = await bridge.start();
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (
      fs.existsSync(connectionPath()) &&
      JSON.parse(fs.readFileSync(connectionPath(), 'utf8')).pid === process.pid
    )
      fs.unlinkSync(connectionPath());
    await bridge.stop();
  };
  try {
    writePrivateJson(connectionPath(), {
      protocolVersion: PROTOCOL_VERSION,
      url: address.url,
      token: bridge.token,
      pid: process.pid,
      startedAt: Date.now(),
    });
  } catch (error) {
    await stop();
    throw error;
  }
  process.once('SIGINT', () => stop().then(() => process.exit(0)));
  process.once('SIGTERM', () => stop().then(() => process.exit(0)));
}
if (require.main === module)
  (process.argv[2] === '--probe'
    ? probeInstalledRuntime()
    : runStandalone()
  ).catch((error) => {
    process.stderr.write(formatBridgeError(error) + '\n');
    process.exitCode = 1;
  });
module.exports = {
  CLIENT_LEASE_MS,
  SESSION_TTL_MS,
  PAIRING_TTL_MS,
  GRANT_TTL_MS,
  MAX_RUN_MS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  PROTOCOL_VERSION,
  connectionPath,
  createBridgeServer,
  summarizeStatus,
  runStandalone,
};
