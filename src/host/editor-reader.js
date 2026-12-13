// Runs only in the exact authenticated Desktop renderer selected by file URL.
// Resolve the current app's own launcher and permission guard, never bypass them.
function createEditorReader(options = {}) {
  const expectedUrl = location.href;
  const keyOf = (url) => {
    const p = new URL(url).pathname.split('/');
    return p[3] === 'branch' ? p[4] : p[2];
  };
  const fileKey = keyOf(expectedUrl);
  const { pluginId } = options;
  const chunks = window.rspackChunk_figma_web_bundler;
  if (!Array.isArray(chunks)) throw new Error('desktop_editor_not_ready');
  // Lazy chunks arrive after the editor store. Do not freeze the module table
  // when creating a reader: the same reader must see a newly loaded launcher.
  const factories = () =>
    Object.assign({}, ...chunks.map((chunk) => chunk[1] || {}));
  let require;
  const item = [
    ['ysun-bridge-' + Date.now()],
    {},
    (r) => {
      require = r;
    },
  ];
  chunks.push(item);
  chunks.splice(chunks.indexOf(item), 1);
  if (!require) throw new Error('desktop_editor_not_ready');
  function uniqueFactory(matches, domain) {
    const entries = Object.entries(factories()).filter(([, fn]) =>
      matches(String(fn)),
    );
    if (!entries.length) throw new Error(`desktop_${domain}_not_ready`);
    if (entries.length !== 1) throw new Error(`desktop_${domain}_ambiguous`);
    return entries[0];
  }
  function dependency(source, alias, domain) {
    const name = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = [
      ...source.matchAll(
        new RegExp('(?:[,;]|var )' + name + '=[\\w$]+\\((\\d+)\\)', 'g'),
      ),
    ];
    if (matches.length !== 1)
      throw new Error(`desktop_${domain}_schema_changed`);
    return matches[0][1];
  }
  // The store export may be minified. Resolve how independent editor modules
  // read openFile. Only inspect a unique, corroborated dependency. Never call
  // the delayed debug API or evaluate arbitrary candidate modules.
  function editorStore() {
    const entries = Object.entries(factories());
    const named = entries.filter(([, fn]) =>
      /globalReduxStore\s*:\s*\(\)\s*=>/.test(String(fn)),
    );
    if (named.length > 1) throw new Error('desktop_state_ambiguous');
    if (named.length) return require(named[0][0])?.globalReduxStore;
    const candidates = new Map();
    for (const [reader, fn] of entries) {
      const source = String(fn);
      if (!source.includes('.getState().openFile')) continue;
      for (const [, alias, key] of source.matchAll(
        /(?:^|[^\w$.])([\w$]+)\.([\w$]+)\.getState\(\)\.openFile\b/g,
      )) {
        if (alias === 'window') continue;
        let id;
        try {
          id = dependency(source, alias, 'state');
        } catch {
          continue;
        }
        const ref = id + '.' + key;
        if (!candidates.has(ref))
          candidates.set(ref, { id, key, readers: new Set() });
        candidates.get(ref).readers.add(reader);
      }
    }
    if (candidates.size > 1) throw new Error('desktop_state_ambiguous');
    const [candidate] = candidates.values();
    if (!candidate || candidate.readers.size < 2)
      throw new Error('desktop_state_not_ready');
    return require(candidate.id)?.[candidate.key];
  }
  const store = editorStore();
  if (typeof store?.getState !== 'function' || store === window.store)
    throw new Error('desktop_state_schema_changed');
  function check(requireOpenFile = true) {
    const openKey = store.getState().openFile?.key;
    if (
      location.origin !== new URL(expectedUrl).origin ||
      keyOf(location.href) !== fileKey ||
      (openKey && openKey !== fileKey) ||
      (requireOpenFile && !openKey)
    )
      throw new Error('desktop_file_identity_changed');
  }
  function editorLoaded(state) {
    if (typeof state.isFullscreenDocumentLoaded === 'boolean')
      return state.isFullscreenDocumentLoaded;
    if (typeof state.isOpenFileLoadedFromLiveGraph !== 'boolean') return null;
    // The live graph can supply file metadata before the editor has a canvas.
    return (
      state.isOpenFileLoadedFromLiveGraph &&
      state.openFile?.key === fileKey &&
      document.readyState === 'complete' &&
      [...document.querySelectorAll('canvas')].some(
        (canvas) =>
          canvas.width > 0 &&
          canvas.height > 0 &&
          canvas.clientWidth > 0 &&
          canvas.clientHeight > 0,
      )
    );
  }
  function localExtensions(state) {
    if (state.localPlugins) return state.localPlugins;
    // New editors get local extensions from the registry used by the app menu.
    const lookup =
      /\blocalExtensions\s*:\s*([\w$]+)\.([\w$]+)\.get\(([\w$]+)\.([\w$]+)\)/;
    const [, factory] = uniqueFactory(
      (source) =>
        source.includes('allSavedPlugins:') &&
        source.includes('recentlyUsedPlugins:') &&
        lookup.test(source),
      'registry',
    );
    const source = String(factory);
    const [, storeAlias, storeExport, keyAlias, keyExport] =
      source.match(lookup);
    const registry = require(dependency(source, storeAlias, 'registry'))?.[
      storeExport
    ];
    const key = require(dependency(source, keyAlias, 'registry'))?.[keyExport];
    if (typeof registry?.get !== 'function' || !key)
      throw new Error('desktop_registry_schema_changed');
    return registry.get(key) || {};
  }
  function launcher() {
    const [, entry] = uniqueFactory(
      (source) =>
        source.includes('case"run-local-plugin"') &&
        source.includes('runExtensionMenuAction: Cannot run plugin'),
      'launcher',
    );
    const source = String(entry);
    const branch = source.slice(
      source.indexOf('case"run-local-plugin"'),
      source.indexOf('case"run-installed-plugin"'),
    );
    const match = branch.match(
      /\(0,([\w$]+)\.([\w$]+)\)\(\{plugin:[\w$]+\}\);[\w$]+\.canRun\?([\w$]+)\.([\w$]+)\.instance\.enqueue/,
    );
    if (!match) throw new Error('desktop_launcher_schema_changed');
    const guard = require(dependency(source, match[1], 'launcher'))?.[match[2]];
    const runner = require(dependency(source, match[3], 'launcher'))?.[match[4]]
      ?.instance;
    if (typeof guard !== 'function' || typeof runner?.enqueue !== 'function')
      throw new Error('desktop_launcher_schema_changed');
    return { guard, runner };
  }
  function widgetLauncher() {
    const [, entry] = uniqueFactory(
      (source) =>
        source.includes('case"insert-local-widget"') &&
        source.includes('runExtensionMenuAction: Widget not found'),
      'widget',
    );
    const menuSource = String(entry);
    const branch = menuSource.slice(
      menuSource.indexOf('case"insert-local-widget"'),
      menuSource.indexOf('case"insert-installed-widget"'),
    );
    const insertion = branch.match(/\(0,([\w$]+)\.([\w$]+)\)\(\{pluginID:/);
    if (!insertion) throw new Error('desktop_widget_schema_changed');
    const moduleId = dependency(menuSource, insertion[1], 'widget');
    const insert = require(moduleId)?.[insertion[2]];
    if (typeof insert !== 'function')
      throw new Error('desktop_widget_schema_changed');
    const insertSource = String(insert),
      moduleSource = String(factories()[moduleId]);
    const guardMatches = [
      ...insertSource.matchAll(/if\(!\(0,([\w$]+)\.([\w$]+)\)\(\)\)/g),
    ];
    if (guardMatches.length !== 2)
      throw new Error('desktop_widget_schema_changed');
    const guards = guardMatches.map(
      (guard) =>
        require(dependency(moduleSource, guard[1], 'widget'))?.[guard[2]],
    );
    if (guards.some((guard) => typeof guard !== 'function'))
      throw new Error('desktop_widget_schema_changed');
    const lookup = insertSource.match(/\(0,([\w$]+)\.([\w$]+)\)\(\)\.get\(/);
    const mount = insertSource.match(/([\w$]+)\.([\w$]+)\.mountWidget\(/);
    if (!lookup || !mount) throw new Error('desktop_widget_schema_changed');
    const nodeMap = require(dependency(moduleSource, lookup[1], 'widget'))?.[
      lookup[2]
    ];
    const manager = require(dependency(moduleSource, mount[1], 'widget'))?.[
      mount[2]
    ];
    if (
      typeof nodeMap !== 'function' ||
      typeof manager?.mountWidget !== 'function'
    )
      throw new Error('desktop_widget_schema_changed');
    return { insert, guards, nodeMap, manager };
  }
  function startWidget(nodeId) {
    check();
    const plugins = Object.values(localExtensions(store.getState())).filter(
      (p) => p.plugin_id === pluginId && p.manifest?.containsWidget === true,
    );
    if (plugins.length !== 1)
      throw new Error(
        plugins.length
          ? 'desktop_widget_ambiguous'
          : 'desktop_widget_not_imported',
      );
    const plugin = plugins[0];
    const { insert, guards, nodeMap, manager } = widgetLauncher();
    for (const guard of guards)
      if (!guard()) throw new Error('desktop_widget_not_permitted');
    if (nodeId) {
      const node = nodeMap().get(nodeId);
      if (node?.type !== 'WIDGET' || node.widgetId !== pluginId)
        throw new Error('desktop_widget_identity_changed');
      manager
        .mountWidget(
          pluginId,
          node.guid,
          'insert',
          undefined,
          undefined,
          'ysun-figma-mcp',
        )
        ?.catch(() => {});
      return { state: 'starting', widgetNodeId: node.guid };
    }
    const result = insert({
      pluginID: pluginId,
      widgetName: plugin.name,
      pluginVersionID: '',
      shouldFocusFirstInput: false,
      triggeredFrom: 'ysun-figma-mcp',
    });
    if (!result?.widgetNodeID)
      throw new Error('desktop_widget_insertion_rejected');
    result.widgetRunPromise?.catch(() => {});
    return { state: 'starting', widgetNodeId: result.widgetNodeID };
  }
  function probe(resolve) {
    try {
      resolve();
      return { available: true };
    } catch (error) {
      return {
        available: false,
        issue: /^desktop_\w+$/.test(error.message)
          ? error.message
          : 'desktop_adapter_schema_changed',
      };
    }
  }
  return {
    startWidget,
    status() {
      check(false);
      const state = store.getState(),
        s = state.saveStatus;
      const loaded = editorLoaded(state);
      // No launcher discovery until the requested document has a canvas.
      if (options.requireLoaded && !loaded)
        throw new Error('desktop_editor_not_ready');
      let matches = null;
      const registry = probe(() => {
        matches = Object.values(localExtensions(state)).filter(
          (p) => p.plugin_id === pluginId,
        ).length;
      });
      return {
        url: location.href,
        documentReady: document.readyState,
        documentVisible:
          typeof document.visibilityState === 'string'
            ? document.visibilityState === 'visible'
            : null,
        editorLoaded: loaded,
        openFileKey: state.openFile?.key || null,
        nativePlugin: { matches },
        desktopAdapter: {
          revision: 2,
          registry,
          pluginLauncher: probe(launcher),
          widgetLauncher: probe(widgetLauncher),
        },
        saveStatus: s
          ? {
              hasUnsavedChanges: s.hasUnsavedChanges,
              hasAutosaveChanges: s.hasAutosaveChanges,
              hasMultiplayerChanges: s.hasMultiplayerChanges,
              hasStagedChanges: s.hasStagedChanges,
              hasChangesBlockingNavigation: s.hasChangesBlockingNavigation,
              error: s.error,
            }
          : null,
      };
    },
    start() {
      check();
      const state = store.getState();
      if (!editorLoaded(state)) throw new Error('desktop_editor_not_ready');
      const plugins = Object.values(localExtensions(state)).filter(
        (p) => p.plugin_id === pluginId,
      );
      if (plugins.length !== 1)
        throw new Error(
          plugins.length
            ? 'desktop_plugin_ambiguous'
            : 'desktop_plugin_not_imported',
        );
      const plugin = plugins[0];
      const { guard, runner } = launcher();
      const permission = guard({ plugin });
      if (!permission?.canRun)
        throw new Error(
          'desktop_plugin_not_permitted: ' + (permission?.message || 'unknown'),
        );
      const active = runner.currentRunState;
      if (active) {
        if (active.runPluginArgs?.plugin?.plugin_id !== pluginId)
          throw new Error('desktop_other_plugin_running');
        return { state: 'already_running', fileKey, pluginId };
      }
      if (runner.getRunQueueLength?.())
        throw new Error('desktop_plugin_queue_busy');
      const promise = runner.enqueue({
        mode: 'run-forever',
        runPluginArgs: {
          plugin,
          command: 'connect',
          queryMode: false,
          runMode: 'default',
          triggeredFrom: 'ysun-figma-mcp',
          openFileKey: fileKey,
          isWidget: false,
        },
      });
      promise?.catch((error) =>
        console.error(
          'ysun figma native launch:',
          String(error?.message || error),
        ),
      );
      return { state: 'starting', fileKey, pluginId };
    },
    close() {},
  };
}
// Passive discovery may still report a verified renderer URL when the
// editor adapter is unavailable. Never use this fallback to attach or launch.
function observeEditor(createReader, pluginId) {
  try {
    return createReader({ pluginId }).status();
  } catch (error) {
    const issue = String(error?.message || error);
    if (
      !/^desktop_(?:editor_not_ready|state_(?:not_ready|ambiguous|schema_changed))$/.test(
        issue,
      )
    )
      throw error;
    return {
      url: location.href,
      documentReady: document.readyState,
      editorLoaded: null,
      saveStatus: null,
      issue,
    };
  }
}
if (typeof module !== 'undefined')
  module.exports = { createEditorReader, observeEditor };
