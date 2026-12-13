// One description per native operation. The anchor is the role played by a
// node in a pasted URL or a target returned by figma_file. It never comes
// from a conversation-global current file or selection.
const { randomUUID } = require('node:crypto');
const { resolveTarget, targetLink } = require('./targets.cjs');
const nativeTools = {
  figma_edit: { access: 'edit', anchor: 'rootId' },
  figma_run: { access: 'script', anchor: 'rootId' },
  figma_snapshot: { query: 'snapshot', anchor: 'rootId' },
  figma_find_nodes: { query: 'findNodes', anchor: 'rootId' },
  figma_components: { query: 'components', anchor: 'rootId' },
  figma_design_system: { query: 'designSystem', anchor: 'rootId' },
  figma_motion: { query: 'motion', anchor: 'rootId' },
  figma_navigate: { query: 'navigate', access: 'navigate', anchor: 'nodeId' },
  figma_inspect: { query: 'inspect', anchor: 'nodeId' },
  figma_design_context: { query: 'context', anchor: 'nodeId' },
  figma_screenshot: { query: 'screenshot', anchor: 'nodeId' },
  figma_export_node: { query: 'exportNode', anchor: 'nodeId' },
  figma_capabilities: { query: 'capabilities', anchor: 'nodeId' },
  figma_download_assets: { query: 'downloadAssets', anchor: 'nodeId' },
  figma_upload_assets: {
    query: 'importAssets',
    access: 'import',
    anchor: 'asset',
  },
  figma_variables: { query: 'variables', anchor: 'file' },
};

function location({ target, clientId, fileKey, fileName, figmaUrl, profile }) {
  if (target) {
    if (clientId || fileKey || fileName || figmaUrl || profile)
      throw new Error(
        'Use the target returned by figma_file on its own, or supply separate file selectors.',
      );
    return target;
  }
  const link = targetLink({ clientId, fileName, fileKey, figmaUrl });
  return {
    clientId,
    fileName,
    fileKey: fileKey || link?.fileKey,
    profile,
    nodeId: link?.nodeId,
  };
}
function place(anchor, linked, args) {
  if (!linked) return;
  if (anchor === 'file')
    throw new Error(
      'This operation reads file-wide data. Supply a file target without nodeId.',
    );
  if (anchor === 'asset') {
    // A link identifies an object, not permission to replace its paint.
    if (!args.nodeId && !args.parentId)
      throw new Error(
        'Use parentId to insert into the linked node or nodeId to replace its image fill.',
      );
    anchor = args.parentId ? 'parentId' : 'nodeId';
  }
  if (
    args.nodeIds ||
    (args[anchor] && args[anchor] !== linked) ||
    (args.nodeId && args.nodeId !== linked)
  )
    throw new Error(
      'choose the URL node or explicit node IDs, including parentId, consistently',
    );
  if (!args.nodeId) args[anchor] = linked;
}
function validatePlacement(spec, args) {
  // With exact nodes, pageId constrains their ancestry in the native reader.
  const exact = spec.anchor === 'nodeId' && (args.nodeId || args.nodeIds);
  if (
    [
      args.nodeId,
      args.nodeIds,
      !exact && args.pageId,
      args.rootId,
      args.parentId,
      args.scope === 'file',
    ].filter(Boolean).length > 1
  )
    throw new Error('choose one node/root targeting option');
}
function validateImport(args, assetPaths) {
  const count = Object.keys(assetPaths).length;
  if (!count || count > 20) throw new Error('Choose 1–20 assetPaths');
  if (args.fillIndex !== undefined && (!args.nodeId || args.replaceAllFills))
    throw new Error(
      'fillIndex requires a target and cannot be combined with replaceAllFills',
    );
  if (
    args.nodeId &&
    ['x', 'y', 'width', 'height'].some((key) => args[key] !== undefined)
  )
    throw new Error(
      'An image-fill replacement preserves node position and size; omit x, y, width and height',
    );
  if (!args.parentId && !args.nodeId && !args.ifUnchanged)
    throw new Error(
      'Specify parentId for insertion or nodeId for image-fill replacement.',
    );
}
function sourceFor(query, source) {
  if (!query) return source;
  if (query === 'snapshot') return 'return await bridge.observe(args);';
  return "return await bridge.query('" + query + "', args);";
}
function nativeOptions(spec, args, readOnly, operationId, assetPaths) {
  if (args.resumeFrom && readOnly)
    throw new Error('resumeFrom requires a write');
  if (spec.access === 'script' && !readOnly && !operationId)
    throw new Error(
      'Supply a stable operationId for a write or specify readOnly=true for an inspection.',
    );
  if (spec.access === 'import') validateImport(args, assetPaths);
  return {
    readOnly,
    commitUndo: !readOnly && args.commitUndo !== false,
    ...(spec.query === 'snapshot' ? { snapshot: true } : {}),
    ...(args.resumeFrom ? { resumeFrom: args.resumeFrom } : {}),
    ...(args.ifUnchanged ? { ifUnchanged: args.ifUnchanged } : {}),
    ...(spec.access === 'import' && !args.nodeId && !args.parentId
      ? { requireRoot: true }
      : {}),
    ...(spec.access === 'script' && args.rootId ? { rootId: args.rootId } : {}),
  };
}
function prepareNative(name, input) {
  const spec = nativeTools[name];
  const { nodeId: linked, ...selector } = location(input);
  const {
    target,
    clientId,
    fileKey,
    fileName,
    figmaUrl,
    profile,
    operationId,
    waitMs,
    assetPaths,
    outputDirectory,
    ...args
  } = input;
  if (spec.access === 'edit') {
    if (!linked || !selector.fileKey)
      throw Object.assign(
        new Error(
          'Provide a link to one layer with node-id, or its pinned target.',
        ),
        { code: 'FIGMA_TARGET_REQUIRED' },
      );
    return {
      kind: 'edit',
      selector: input.target
        ? selector
        : { fileKey: selector.fileKey, profile: 'default' },
      placement: { rootId: linked },
      operationId: randomUUID(),
      args,
      options: { rootId: linked, readOnly: false, commitUndo: true },
    };
  }
  const readOnly =
    spec.access === 'script'
      ? args.readOnly === true
      : spec.access !== 'import';
  // Even a declared read-only script retains full Plugin API access.
  // Only typed discovery queries may infer a unique file.
  if (spec.access && !selector.clientId && !selector.fileKey)
    throw Object.assign(
      new Error(
        'Specify target, clientId, fileKey or figmaUrl for a native script, navigation or import.',
      ),
      { code: 'FIGMA_TARGET_REQUIRED' },
    );
  place(spec.anchor, linked, args);
  validatePlacement(spec, args);
  const options = nativeOptions(spec, args, readOnly, operationId, assetPaths);
  return {
    selector,
    source: sourceFor(spec.query, args.source),
    args: spec.query
      ? {
          ...args,
          ...(profile ? { profile } : {}),
          assetNames: Object.keys(assetPaths || {}),
        }
      : args.args,
    operationId: operationId || randomUUID(),
    options,
    placement: Object.fromEntries(
      ['nodeId', 'rootId', 'parentId', 'pageId', 'nodeIds']
        .filter((key) => args[key] !== undefined)
        .map((key) => [key, args[key]]),
    ),
  };
}
function bindNative(prepared, clients) {
  const { selector, placement, ...job } = prepared;
  const selected = resolveTarget(selector, clients);
  if (
    clients.find((client) => client.id === selected.clientId).needsPluginUpdate
  )
    throw new Error(
      'The native plugin is outdated; reconnect it before submitting an operation',
    );
  return {
    body: { kind: 'exec', ...job, target: selected.target },
    targeting: { ...selected.targeting, ...placement },
  };
}
module.exports = { nativeTools, prepareNative, bindNative };
