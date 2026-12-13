const assert = require('node:assert/strict');
const test = require('node:test');
const {
  nativeTools,
  prepareNative,
  bindNative,
} = require('../src/host/native-request.cjs');
const { tools, validate, toolError } = require('../src/host/mcp-contract.cjs');

const target = {
  clientId: 'native-client',
  instanceId: 'native-instance',
  fileKey: 'FileKey123',
  nodeId: '11:6',
};
const figmaUrl = 'https://www.figma.com/design/FileKey123/Design?node-id=11-6';
const clients = [
  {
    pluginId: require('../manifest.json').id,
    id: target.clientId,
    fileKey: target.fileKey,
    instanceId: target.instanceId,
    connected: true,
  },
];

test('exact reads can assert a page without changing or replacing their nodes', () => {
  const pageId = '0:1';
  const nodeIds = [target.nodeId, '11:7'];
  for (const name of [
    'figma_inspect',
    'figma_design_context',
    'figma_download_assets',
  ]) {
    assert.deepEqual(prepareNative(name, { target, pageId }).placement, {
      pageId,
      nodeId: target.nodeId,
    });
    assert.deepEqual(
      prepareNative(name, { fileKey: target.fileKey, pageId, nodeIds })
        .placement,
      { pageId, nodeIds },
    );
    assert.throws(
      () => prepareNative(name, { target, pageId, nodeIds }),
      /URL node/,
    );
    assert.throws(
      () => prepareNative(name, { pageId, nodeIds, nodeId: target.nodeId }),
      /choose one/,
    );
  }
  assert.throws(
    () => prepareNative('figma_find_nodes', { pageId, rootId: target.nodeId }),
    /choose one/,
  );
});

test('all native tool contracts preserve a linked node or reject it explicitly', () => {
  const definitions = tools.filter(
    (tool) => tool.inputSchema.properties.target,
  );
  assert.deepEqual(
    definitions.map((d) => d.name).sort(),
    Object.keys(nativeTools).sort(),
  );
  const cases = {
    figma_edit: { set: { width: 120 } },
    figma_run: { source: 'return bridge.root.id;', readOnly: true },
    figma_navigate: { pageId: '0:1' },
    figma_snapshot: {
      resources: [{ kind: 'node', id: '9:3', fields: ['name'] }],
    },
    figma_upload_assets: {
      parentId: target.nodeId,
      assetPaths: { 'photo.png': '/tmp/placeholder.png' },
    },
  };
  for (const { name, inputSchema } of definitions) {
    const prepare = (selector) => {
      const input = {
        ...selector,
        ...cases[name],
        ...(inputSchema.required.includes('operationId')
          ? { operationId: 'check-' + name }
          : {}),
      };
      validate(input, inputSchema);
      return prepareNative(name, input);
    };
    assert.throws(() => prepare({ target, figmaUrl }), /on its own/);
    if (name === 'figma_variables') {
      assert.throws(() => prepare({ target }), /file-wide/);
      assert.throws(() => prepare({ figmaUrl }), /file-wide/);
      assert.deepEqual(
        prepare({ figmaUrl: figmaUrl.split('?')[0] }).placement,
        {},
      );
      continue;
    }
    const pinned = bindNative(prepare({ target }), clients);
    const url = bindNative(prepare({ figmaUrl }), clients);
    const key = [
      'figma_edit',
      'figma_run',
      'figma_find_nodes',
      'figma_snapshot',
      'figma_components',
      'figma_design_system',
      'figma_motion',
    ].includes(name)
      ? 'rootId'
      : name === 'figma_upload_assets'
        ? 'parentId'
        : 'nodeId';
    assert.equal(pinned.targeting[key], target.nodeId, name);
    assert.equal(
      (['figma_edit', 'figma_run'].includes(name)
        ? pinned.body.options
        : pinned.body.args)[key],
      target.nodeId,
      name,
    );
    assert.deepEqual(
      { ...pinned.body, operationId: url.body.operationId },
      url.body,
      name,
    );
  }
});
test('ambiguous or incompatible destinations fail before any connection or upload', () => {
  for (const [name, extra] of [
    ['figma_inspect', { nodeIds: ['11:6'] }],
    ['figma_navigate', { pageId: '0:1', nodeIds: [] }],
    ['figma_run', { rootId: '5:8' }],
    ['figma_motion', { nodeId: '5:8' }],
    ['figma_design_system', { scope: 'file' }],
    ['figma_upload_assets', { nodeId: '6:2' }],
    ['figma_upload_assets', { parentId: '6:2' }],
    ['figma_upload_assets', {}],
  ])
    assert.throws(
      () => prepareNative(name, { target, ...extra }),
      /choose|parentId/,
    );
  assert.throws(
    () => prepareNative('figma_run', { figmaUrl: figmaUrl.split('11-6')[0] }),
    /invalid Figma node/,
  );
});
test('retry advice distinguishes capacity from missing or expired state', () => {
  for (const [code, retry, check] of [
    ['FIGMA_TARGET_CHANGED', false, /new target/],
    ['FIGMA_SNAPSHOT_UNAVAILABLE', false, /figma_snapshot/],
    ['FIGMA_QUEUE_FULL', true, /same operationId/],
    ['FIGMA_RECEIPT_ARCHIVED', false, /Do not replay/],
  ]) {
    const error = toolError({
      body: { code },
      phase: 'preflight',
      message: 'request failed',
      operationId: 'check-safety',
    });
    assert.equal(error.code, code);
    assert.equal(error.safeToRetryWithoutCanvasRead, retry);
    assert.match(error.next, check);
  }
});

test('read-only scripts share the query ID path and writes retain explicit replay identity', () => {
  const schema = tools.find((t) => t.name === 'figma_run').inputSchema;
  const input = { target, source: 'return bridge.root.id;', readOnly: true };
  validate(input, schema);
  const first = prepareNative('figma_run', input);
  const second = prepareNative('figma_run', input);
  assert.match(first.operationId, /^[a-f0-9-]{36}$/);
  assert.notEqual(first.operationId, second.operationId);
  assert.equal(first.options.commitUndo, false);
  const pinned = { ...input, operationId: 'user-pinned' };
  assert.equal(
    prepareNative('figma_run', pinned).operationId,
    pinned.operationId,
  );
  const { readOnly, ...write } = input;
  assert.ok(readOnly);
  for (const args of [write, { ...write, readOnly: false }])
    assert.throws(() => prepareNative('figma_run', args), /operationId/);
});

test('script delivery options stay local and do not change the native request or deduplication key', () => {
  const run = {
    fileKey: 'CloudFile12',
    source: 'return 1',
    operationId: 'local-export',
  };
  const plain = prepareNative('figma_run', run);
  assert.deepEqual(
    prepareNative('figma_run', { ...run, outputDirectory: '/tmp/other' }),
    plain,
  );
});
