// Trusted local scripts run in Figma's native plugin sandbox, with its full API.
// This is not a security sandbox inside the plugin or a transaction emulator.
/* exported executeScript, nativeFonts, loadNativeFonts */
const MAX_SCRIPT_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_EXPORT_BYTES = 32 * 1024 * 1024;
function encodeScriptValue(value) {
  const seen = new Set();
  function visit(item, depth) {
    if (depth > 32)
      throw new Error(
        'result is too deeply nested; return selected properties and node IDs',
      );
    if (item === undefined || item === null) return null;
    if (typeof item === 'number') {
      if (!Number.isFinite(item))
        throw new Error('result contains a non-finite number');
      return item;
    }
    if (typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item !== 'object')
      throw new Error(
        'result must contain JSON values, native node references or bytes',
      );
    if (item instanceof Uint8Array)
      return { type: 'bytes', base64: figma.base64Encode(item) };
    if (
      typeof item.id === 'string' &&
      typeof item.type === 'string' &&
      typeof item.remove === 'function'
    )
      return { id: item.id, type: item.type, name: item.name };
    if (seen.has(item))
      throw new Error('result contains a cycle; return node IDs instead');
    seen.add(item);
    const output = Array.isArray(item)
      ? item.map((child) => visit(child, depth + 1))
      : Object.fromEntries(
          Object.keys(item).map((key) => [key, visit(item[key], depth + 1)]),
        );
    seen.delete(item);
    return output;
  }
  return visit(value, 0);
}
async function checkedScriptRoot(observations, options) {
  const checked = await observations.check(
    options.observations || [],
    options.rootId,
  );
  if (checked.error || checked.conflictCount) {
    const error = new Error(checked.error || 'Observed Figma data changed');
    error.precondition = {
      code: checked.error ? 'PRECONDITION_UNAVAILABLE' : 'WRITE_CONFLICT',
      conflicts: checked.conflicts || [],
      conflictCount: checked.conflictCount || 0,
    };
    throw error;
  }
  return checked.root;
}
function nativeFonts(input) {
  const target = input?.text || input;
  let fonts;
  if (Array.isArray(target)) fonts = target;
  else if (typeof target?.family === 'string') fonts = [target];
  else if (target && typeof target.getRangeAllFontNames === 'function')
    fonts = target.characters.length
      ? target.getRangeAllFontNames(0, target.characters.length)
      : target.fontName === figma.mixed
        ? []
        : [target.fontName];
  else
    throw new Error(
      'Choose native text, a text sublayer, a FontNameInput or a font list',
    );
  if (
    fonts.some(
      (font) =>
        !font ||
        typeof font.family !== 'string' ||
        typeof font.style !== 'string',
    )
  )
    throw new Error('Each font requires its actual family and style');
  return [
    ...new Map(fonts.map((font) => [JSON.stringify(font), font])).values(),
  ];
}
async function loadNativeFonts(input) {
  for (const font of nativeFonts(input)) await figma.loadFontAsync(font);
}

// Desktop exposes whole reaction arrays, not persistent interaction IDs.
// Identify a single trigger by value and change only its ordered actions.
async function updateReaction(node, trigger, edit, equal) {
  if (!trigger?.type || typeof edit !== 'function')
    throw new Error(
      'Expected a native trigger and a synchronous action transform',
    );
  const current = node.reactions;
  const matches = current.filter((r) => equal(r.trigger, trigger));
  if (matches.length > 1) throw new Error('Ambiguous trigger on ' + node.id);
  const previous = matches[0];
  const before =
    previous?.actions ?? (previous?.action ? [previous.action] : []);
  const actions = edit(JSON.parse(JSON.stringify(before)));
  if (!Array.isArray(actions) || !actions.length)
    throw new Error('Return a nonempty array of actions synchronously');
  if (!equal(before, actions)) {
    const next = [...current],
      index = previous ? current.indexOf(previous) : next.length;
    next[index] = { trigger, actions };
    await node.setReactionsAsync(next);
  }
  const actual = node.reactions.filter((r) => equal(r.trigger, trigger));
  if (actual.length !== 1)
    throw new Error('Could not verify trigger on ' + node.id);
  return actual[0];
}

async function executeScript(source, args = {}, assets = {}, options = {}) {
  if (typeof source !== 'string' || !source.trim())
    throw new Error('script source is required');
  // Compile before entering user code: syntax errors cannot have mutated the file.
  const run = new Function(
    'figma',
    'bridge',
    'args',
    'console',
    '"use strict"; return (async () => {\n' + source + '\n})();',
  );
  const exports = [],
    logs = [];
  const logLimits = {
    maxEntries: 100,
    maxMessageCharacters: 2000,
    droppedEntries: 0,
    truncatedMessages: 0,
  };
  let exportBytes = 0;
  const observations = nativeObservation(figma);
  let resumedFrom;
  const bridge = {
    root: null,
    observe: (input) => observations.snapshot(input),
    resolve: observations.resolve,
    child: uniqueChild,
    compose(spec) {
      if (options.readOnly) throw Error('Composition requires a write');
      return composeFrame(
        bridge,
        spec,
        options.observations?.find((s) => s.composition)?.resources,
        () => {
          resumedFrom = options.resumeFrom;
        },
      );
    },
    setText: setTextFields,
    updateReaction: (node, trigger, edit) =>
      updateReaction(node, trigger, edit, observations.equal),
    assets,
    operationId: options.operationId || null,
    documentId: options.documentId || null,
    documentRevision: options.documentRevision ?? null,
    query(name, input) {
      if (
        name === 'importAssets' &&
        bridge.root &&
        !input.nodeId &&
        !input.parentId
      )
        input = { ...input, parentId: bridge.root.id };
      const queries = createDesignQueries(
        figma,
        bridge,
        scriptConsole.log,
        exports,
      );
      if (!Object.hasOwn(queries, name))
        throw new Error('Unknown native query: ' + name);
      return queries[name](input);
    },
    assetText(name) {
      const bytes = assets[name];
      if (!bytes || bytes.length > 1024 * 1024)
        throw new Error('Text assets must be present and at most 1 MiB');
      let text = '';
      for (let offset = 0; offset < bytes.length; offset += 8192)
        text += String.fromCharCode(...bytes.slice(offset, offset + 8192));
      return decodeURIComponent(escape(text));
    },
    set(node, properties) {
      if (!node || !properties || typeof properties !== 'object')
        throw new Error('bridge.set requires a node and properties');
      const { width, height, layoutMode, ...rest } = properties;
      if (layoutMode !== undefined) node.layoutMode = layoutMode;
      if (width !== undefined || height !== undefined)
        node.resize(width ?? node.width, height ?? node.height);
      for (const [key, value] of Object.entries(rest)) node[key] = value;
      return node;
    },
    async setBuzzMedia(field, paint) {
      if (figma.editorType !== 'buzz')
        throw new Error('bridge.setBuzzMedia requires Buzz');
      if (
        !field ||
        !['IMAGE', 'VIDEO'].includes(paint?.type) ||
        typeof (paint.type === 'IMAGE' ? paint.imageHash : paint.videoHash) !==
          'string'
      )
        throw new Error(
          'Expected a Buzz media field and native image/video paint',
        );
      if (typeof field.setMediaAsync === 'function') {
        await field.setMediaAsync(paint);
        return { route: 'setMediaAsync', nodeId: field.node?.id || null };
      }
      const node = field.node;
      if (!node || !Array.isArray(node.fills) || !field.hash)
        throw new Error('This Buzz media field has no editable native fills');
      const matches = node.fills
        .map((fill, index) => ({ fill, index }))
        .filter(
          ({ fill }) =>
            fill.type === field.type &&
            (fill.type === 'IMAGE' ? fill.imageHash : fill.videoHash) ===
              field.hash,
        );
      if (matches.length !== 1)
        throw new Error(
          'Buzz media fill is missing or ambiguous; re-read the exact field',
        );
      node.fills = node.fills.map((fill, index) =>
        index === matches[0].index ? { ...paint } : fill,
      );
      return { route: 'node.fills', nodeId: node.id };
    },
    autoLayout(direction = 'VERTICAL', properties = {}, parent = bridge.root) {
      if (!['VERTICAL', 'HORIZONTAL'].includes(direction))
        throw new Error('Choose VERTICAL or HORIZONTAL');
      if (parent && typeof parent.appendChild !== 'function')
        throw new Error('Workspace root cannot contain children');
      const node = figma.createFrame();
      if (parent) parent.appendChild(node);
      return bridge.set(node, {
        layoutMode: direction,
        primaryAxisSizingMode: 'AUTO',
        counterAxisSizingMode: 'AUTO',
        ...properties,
      });
    },
    loadFonts: loadNativeFonts,
    async screenshot(node, { maxDimension = 1600 } = {}) {
      return bridge.query('screenshot', { nodeId: node.id, maxDimension });
    },
    exportFile(name, bytes, mimeType = 'application/octet-stream') {
      if (
        !validArtifactName(name) ||
        exports.some((file) => file.name === name)
      )
        throw new Error(
          'export requires a unique filename of 1–120 letters, numbers, spaces, dots, underscores or hyphens: ' +
            name,
        );
      if (!(bytes instanceof Uint8Array) || typeof mimeType !== 'string')
        throw new Error('exportFile expects Uint8Array bytes and a MIME type');
      exportBytes += bytes.length;
      if (exportBytes > MAX_EXPORT_BYTES)
        throw new Error(
          'exports exceed 32 MiB; export smaller nodes or use a lower scale',
        );
      exports.push({ name, mimeType, size: bytes.length, bytes });
    },
  };
  const scriptConsole = Object.fromEntries(
    ['log', 'info', 'warn', 'error', 'debug'].map((level) => [
      level,
      (...items) => {
        if (logs.length >= logLimits.maxEntries) {
          logLimits.droppedEntries++;
          return;
        }
        const message = items
          .map((item) => {
            try {
              return typeof item === 'string'
                ? item
                : JSON.stringify(encodeScriptValue(item));
            } catch (_) {
              return String(item);
            }
          })
          .join(' ');
        const truncated = message.length > logLimits.maxMessageCharacters;
        if (truncated) logLimits.truncatedMessages++;
        logs.push({
          level,
          message: message.slice(0, logLimits.maxMessageCharacters),
          ...(truncated ? { truncated: true } : {}),
        });
      },
    ]),
  );
  const startedAt = Date.now();
  let executionStarted = false;
  // Bounded context helps identify a partial creation without implying rollback
  // or treating unchanged root IDs as proof that nested content did not change.
  const scene = () => {
    try {
      let page = bridge.root;
      while (page && page.type !== 'PAGE') page = page.parent;
      page ||= figma.currentPage;
      const roots = page.children;
      return {
        pageId: page.id,
        ...(page.id !== figma.currentPage.id
          ? { activePageId: figma.currentPage.id }
          : {}),
        rootCount: roots.length,
        rootIds: roots.slice(0, 100).map((node) => node.id),
        truncated: roots.length > 100,
      };
    } catch (_) {
      return null;
    }
  };
  const scriptReceipt = () => ({
    operationId: bridge.operationId,
    ...(resumedFrom ? { resumedFrom } : {}),
    editorType: figma.editorType,
    apiVersion: figma.apiVersion,
    elapsedMs: Date.now() - startedAt,
    logs,
    logLimits,
    exports,
  });
  let beforeScene;
  try {
    if (options.observations?.length || options.rootId) {
      bridge.root = await checkedScriptRoot(observations, options);
    }
    if (options.readOnly !== true) beforeScene = scene();
    executionStarted = true;
    const value = await run(figma, bridge, args, scriptConsole);
    if (options.resumeFrom && !resumedFrom)
      throw Error('resumeFrom requires the corrected bridge.compose tree');
    const receipt = { ...scriptReceipt(), value: encodeScriptValue(value) };
    // Count actual UTF-8 bytes without relying on TextEncoder in the native VM.
    if (
      unescape(
        encodeURIComponent(
          JSON.stringify({
            ...receipt,
            exports: exports.map(({ bytes, ...file }) => file),
          }),
        ),
      ).length > MAX_SCRIPT_RESULT_BYTES
    )
      throw new Error(
        'script result exceeds 4 MiB; return a smaller projection',
      );
    if (options.commitUndo !== false) figma.commitUndo();
    return receipt;
  } catch (error) {
    // Native scripts can mutate arbitrary pre-existing nodes. Never claim rollback
    // or automatically undo edits that might include concurrent user work.
    const uncertain = executionStarted && options.readOnly !== true;
    const failure = new Error(
      'script: ' +
        formatBridgeError(error) +
        (uncertain ? '; execution started, check the original receipt' : ''),
    );
    failure.outcomeUnknown = uncertain;
    failure.receipt = {
      ...scriptReceipt(),
      ...(uncertain
        ? {
            scene: {
              before: beforeScene,
              after: scene(),
              note: 'Page roots only; inspect affected nodes to determine applied changes.',
            },
          }
        : {}),
      ...(!executionStarted && error.precondition
        ? { precondition: error.precondition }
        : {}),
      ...(error.composition ? { composition: error.composition } : {}),
      ...(error.queryDiagnostics
        ? { queryDiagnostics: error.queryDiagnostics }
        : {}),
    };
    throw failure;
  }
}
