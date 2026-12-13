#!/usr/bin/env node
// Small stdio MCP server: newline JSON-RPC, no external runtime dependencies.
const path = require('node:path');
const { prepareNative, bindNative } = require('./native-request.cjs');
const { matchingClients } = require('./targets.cjs');
const { ensureCompanion } = require('./companion.cjs');
const { bridgeStateDirectory } = require('./state.cjs');
const { DESKTOP_SETUP_TIMEOUT_MS } = require('./desktop-app.cjs');
const { bridgeRequest, submitOperation } = require('./bridge-client.cjs');
const { readAPIReference } = require('./api-reference.cjs');
const {
  uploadAssets,
  saveExports,
  readExport,
} = require('./artifact-client.cjs');
const terminal = new Set(['succeeded', 'failed', 'outcome_unknown']);
const version = require('../../package.json').version;
const {
  tools,
  validate,
  toolError,
  receiptAdvice,
  editReceipt,
} = require('./mcp-contract.cjs');
const images = Symbol('inline MCP image content');
async function withPreviews(connection, record, signal, explicit = false) {
  if (record.job.status !== 'succeeded') return record;
  explicit ||=
    !!record.job.result?.value?.preview ||
    record.job.result?.value?.format === 'PNG';
  const previews = (record.job.result?.exports || []).filter(
    (file) =>
      ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
        file.mimeType,
      ) &&
      (explicit || file.name.startsWith('preview-')),
  );
  record[images] = [];
  for (const preview of previews.slice(0, 2)) {
    if (preview.size > 2 * 1024 * 1024) {
      record.previewHint =
        'Save the original export with figma_export, or request a smaller preview.';
      continue;
    }
    record[images].push({
      type: 'image',
      data: (
        await readExport(connection, record.job.id, preview, signal)
      ).toString('base64'),
      mimeType: preview.mimeType,
    });
  }
  return record;
}
async function deliverResult(
  connection,
  record,
  { signal, outputDirectory, includePreviews = true, explicit = false } = {},
) {
  if (record.job.archived) {
    record.next =
      'Original outcome retained. The result and exports have expired. Inspect the exact nodes before any further changes. Do not replay the write.';
    if (outputDirectory)
      throw Object.assign(
        new Error('Archived exports are no longer available.'),
        { code: 'FIGMA_RECEIPT_ARCHIVED', phase: 'receipt', receipt: record },
      );
    return record;
  }
  if (!terminal.has(record.job.status)) {
    record.next =
      'Already accepted. Wait with figma_job(operationId="' +
      record.job.id +
      '", waitMs=20000) before using the result. Do not resubmit.';
    return record;
  }
  try {
    if (outputDirectory)
      record.exportedFiles = await saveExports(
        connection,
        record.job,
        outputDirectory,
        signal,
      );
    return includePreviews
      ? await withPreviews(connection, record, signal, explicit)
      : record;
  } catch (error) {
    if (error.exportedFiles) record.exportedFiles = error.exportedFiles;
    error.phase = 'delivery';
    error.receipt = record;
    throw error;
  }
}
function compactSuccess(record) {
  if (record.job.archived || record.job.status !== 'succeeded') return record;
  const { id, status, target, result } = record.job;
  if (record.job.kind === 'edit') {
    const { targeting, ...summary } = record;
    return {
      ...summary,
      job: { ...editReceipt(record.job), result },
    };
  }
  const details = { ...result };
  for (const key of ['operationId', 'editorType', 'apiVersion', 'elapsedMs'])
    delete details[key];
  if (!details.logs?.length) delete details.logs;
  if (
    !details.logLimits?.droppedEntries &&
    !details.logLimits?.truncatedMessages
  )
    delete details.logLimits;
  if (!details.exports?.length) delete details.exports;
  return {
    ...record,
    job: { id, status, target, result: details },
  };
}
async function callRest(name, input, { connection, request, signal }) {
  const rest = require('./rest.cjs');
  const { operationId } = rest.prepare(input);
  const result = await submitOperation(
    request,
    '/v1/rest',
    { ...input, operationId },
    125000,
  );
  if (['failed', 'outcome_unknown'].includes(result.job?.status))
    throw Object.assign(
      new Error(result.job.error || 'Figma REST request failed'),
      {
        code:
          result.job.status === 'outcome_unknown'
            ? 'REST_OUTCOME_UNKNOWN'
            : 'REST_REQUEST_FAILED',
        phase: 'execution',
        receipt: result,
      },
    );
  return compactSuccess(
    await deliverResult(connection, result, {
      signal,
      outputDirectory: input.outputDirectory,
    }),
  );
}

async function callCommunity(name, input, { connection, request, signal }) {
  const result = await request('/v1/community', {
    method: 'POST',
    body: JSON.stringify(input),
    timeoutMs: 45000,
  });
  if (result.image) {
    result[images] = [
      {
        type: 'image',
        data: result.image.data,
        mimeType: result.image.mimeType,
      },
    ];
    delete result.image;
  }
  return result;
}

async function callStatus(name, input, { connection, request, signal }) {
  return {
    updates: require('./updates.cjs').updateStatus(version),
    ...(Object.keys(input).length === 0 && connection.status?.jobs
      ? connection.status
      : await request(
          '/v1/status?' + new URLSearchParams({ summary: '1', ...input }),
        )),
    skillRootPath: path.join(
      bridgeStateDirectory(),
      'companion/current/skills',
    ),
    apiReferencePath: path.join(
      bridgeStateDirectory(),
      'companion/current/skills/ysun-figma/references/plugin-api.d.ts',
    ),
  };
}

async function callConnect(name, input, { connection, request, signal }) {
  const state = connection.status || (await request('/v1/status?summary=1'));
  const files = state.clients;
  const manifestPath = path.join(
    bridgeStateDirectory(),
    'plugin/manifest.json',
  );
  if (input.manualPairing)
    return {
      state: 'pairing_required',
      manifestPath,
      ...(await request('/v1/pairings', { method: 'POST', body: '{}' })),
      next: 'Run Connect in Figma and enter this one-time code.',
    };
  if (files.length && !input.newFile)
    return {
      state: files.some((file) => !file.needsPluginUpdate)
        ? 'connected'
        : 'connection_required',
      manifestPath,
      files,
      next: 'Use the matching clientId. If needsPluginUpdate is true, connect the same file again after its pending work settles.',
    };
  return {
    state: 'connection_required',
    manifestPath,
    files,
    next: 'Open the intended file with figma_file(action="open", figmaUrl=...). Use figma_file(action="status") to identify an already open editor.',
  };
}

async function callReconcile(name, input, { connection, request, signal }) {
  return request(`/v1/jobs/${input.operationId}/reconcile`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

async function callReceipt(name, input, { connection, request, signal }) {
  try {
    const record = await request(
      `/v1/jobs/${input.operationId}?wait=${input.waitMs || 0}`,
    );
    const next = receiptAdvice(record.job);
    if (next) record.next = next;
    return await deliverResult(connection, record, {
      signal,
      outputDirectory: input.outputDirectory,
      includePreviews: name === 'figma_job' && input.includePreviews !== false,
    });
  } catch (error) {
    error.phase ||= 'receipt';
    error.operationId ||= input.operationId;
    throw error;
  }
}

function validateToolInput(name, input) {
  if (
    name === 'figma_file' &&
    input.action === 'status' &&
    ['clientId', 'documentId', 'verifiedUrl'].some(
      (key) => input[key] !== undefined,
    )
  )
    throw new Error('Desktop file status accepts only an optional fileKey');
  if (
    name === 'figma_status' &&
    input.scope === 'all' &&
    (input.clientId || input.fileKey)
  )
    throw new Error('choose all history or one connected file');
  if (name === 'figma_community')
    require('./community.cjs').validateResearch(input);
}
async function resolveNative(prepared, input, clients, request) {
  // An explicit pin never follows a reconnect. A bare link can open its own
  // exact file, following the same coalesced Desktop path as figma_file.
  if (prepared.kind === 'edit' && input.figmaUrl) {
    const active = matchingClients(prepared.selector, clients);
    if (
      !active.length ||
      (active.length === 1 && active[0].needsPluginUpdate)
    ) {
      const { callFile, fileRequest } = require('./file-tools.cjs');
      const { target } = await callFile(
        fileRequest({ action: 'open', figmaUrl: input.figmaUrl }),
        { request },
      );
      if (
        !target ||
        target.fileKey !== prepared.selector.fileKey ||
        target.nodeId !== prepared.placement.rootId
      )
        throw Object.assign(new Error('Could not pin the linked layer.'), {
          code: 'FIGMA_TARGET_CHANGED',
        });
      const status = await request('/v1/status?summary=1&clientsOnly=1');
      return bindNative({ ...prepared, selector: target }, status.clients);
    }
  }
  return bindNative(prepared, clients);
}

async function submitAndWait(body, waitMs, request, signal) {
  let accepted;
  const deadline = Date.now() + waitMs;
  const wait = (id, ms) =>
    request(`/v1/jobs/${id}?wait=${ms}`, { timeoutMs: ms + 2000 });
  try {
    accepted = await submitOperation(request, '/v1/jobs', body);
    const { job } = accepted;
    if (!waitMs || terminal.has(job.status)) return accepted;
    return await wait(job.id, waitMs);
  } catch (error) {
    if (accepted) error.receipt = accepted;
    // A typed edit has a fresh, locally generated ID. A lost POST or polling
    // reply can be resolved by reading that ID. Never reissue the mutation.
    if (
      body.kind === 'edit' &&
      error.phase !== 'preflight' &&
      !signal?.aborted
    ) {
      const lookup = await wait(
        body.operationId,
        Math.max(0, deadline - Date.now()),
      ).catch(() => null);
      if (lookup?.job?.id === body.operationId)
        return { ...lookup, recovered: true };
    }
    throw error;
  }
}

async function callNative(
  name,
  input,
  { prepared, connection, request, signal },
) {
  let phase = 'preflight',
    receipt,
    submittedId;
  try {
    signal?.throwIfAborted();
    // The health check already read this status; submit rechecks exact identity.
    const { body, targeting } = await resolveNative(
      prepared,
      input,
      connection.status.clients,
      request,
    );
    body.assets = await uploadAssets(connection, input.assetPaths, signal);
    // Asset bytes are content-addressed; the same request keeps its digest
    // across upload retries. The operation id is recorded before submission.
    signal?.throwIfAborted();
    phase = 'submitted';
    submittedId = body.operationId;
    const result = await submitAndWait(
      body,
      input.waitMs ?? 20000,
      request,
      signal,
    );
    receipt = result;
    result.targeting = {
      ...targeting,
      ...result.job.target,
      ...(result.job.options?.rootId
        ? { rootId: result.job.options.rootId }
        : {}),
    };
    if (['failed', 'outcome_unknown'].includes(result.job.status)) {
      phase = result.job.result?.precondition ? 'precondition' : 'execution';
      const error = new Error(
        (result.job.status === 'outcome_unknown' ? 'outcome_unknown: ' : '') +
          (result.job.error || 'Figma operation failed'),
      );
      error.receipt = result;
      throw error;
    }
    result.safeToRetryWithoutCanvasRead =
      body.options.readOnly || result.job.status === 'failed';
    return compactSuccess(
      await deliverResult(connection, result, {
        signal,
        outputDirectory: input.outputDirectory,
        explicit: ['figma_screenshot', 'figma_design_context'].includes(name),
      }),
    );
  } catch (error) {
    error.phase ||= phase;
    error.toolName ||= name;
    error.operationId ||= submittedId;
    if (receipt) error.receipt ||= receipt;
    throw error;
  }
}

function restMetadata(input) {
  const rest = require('./rest.cjs');
  if (input.action === 'list')
    return rest.list({
      query: input.search,
      offset: input.offset,
      limit: input.limit,
    });
  if (input.action === 'describe') return rest.describe(input.endpoint);
  if (input.action === 'auth_status')
    return rest.authStatus(input.credentialProfile);
  if (input.action === 'configure') return rest.configure(input);
}

const connectedTools = {
  figma_rest: callRest,
  figma_community: callCommunity,
  figma_status: callStatus,
  figma_connect: callConnect,
  figma_reconcile: callReconcile,
  figma_job: callReceipt,
  figma_export: callReceipt,
  figma_file: (_name, input, context) =>
    require('./file-tools.cjs').callFile(input, context),
};
async function callTool(name, input, signal) {
  try {
    const definition = tools.find((tool) => tool.name === name);
    if (!definition)
      throw Object.assign(new Error('unknown tool'), { code: -32602 });
    validate(input, definition.inputSchema);
    if (name === 'figma_api') {
      const tool = tools.find((entry) => entry.name === input.query?.trim());
      return { version, ...readAPIReference(input, tool) };
    }
    if (name === 'figma_rest' && input.action !== 'request')
      return restMetadata(input);
    if (name === 'figma_file')
      input = require('./file-tools.cjs').fileRequest(input);
    validateToolInput(name, input);
    const prepared = connectedTools[name] ? null : prepareNative(name, input);
    const connection = await ensureCompanion();
    const request = (route, options) =>
      bridgeRequest(connection, route, { ...options, signal });
    const launchDesktop = (fileKey) =>
      request('/v1/desktop', {
        method: 'POST',
        body: JSON.stringify({ fileKey }),
        timeoutMs: DESKTOP_SETUP_TIMEOUT_MS,
      });
    return await (connectedTools[name] || callNative)(name, input, {
      prepared,
      connection,
      request,
      launchDesktop,
      signal,
    });
  } catch (error) {
    error.phase ||= 'preflight';
    error.toolName ||= name;
    throw error;
  }
}

const { serve } = require('./mcp-transport.cjs');

module.exports = {
  tools,
  callTool,
  serve,
  validate,
  toolError,
  version,
  images,
};
if (require.main === module) serve();
