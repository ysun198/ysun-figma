const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { fixture } = require('./figma.cjs');
const {
  createBridgeServer,
} = require('../../build/plugin/src/host/bridge-server.cjs');
const {
  connectionPath,
  writePrivateJson,
} = require('../../build/plugin/src/host/state.cjs');
const mcp = require('../../build/plugin/src/host/mcp.cjs');

// Execute the shipped MCP, HTTP relay, browser UI and compiled native runtime.
// Only the Figma API/DOM boundaries are doubles; this is not a rendering test.
async function connected(t, { seed } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-execution-'));
  const before = process.env.FIGMA_PLUGIN_STATE_DIR;
  process.env.FIGMA_PLUGIN_STATE_DIR = directory;
  const databasePath = path.join(directory, 'operations.sqlite');
  if (seed) seed(databasePath);
  const bridge = createBridgeServer({
    port: 0,
    databasePath,
    catalogPath: path.join(directory, 'catalog.json'),
  });
  const { url } = await bridge.start();
  const connection = {
    url,
    token: bridge.token,
    protocolVersion: 3,
    pid: process.pid,
  };
  writePrivateJson(connectionPath(), connection);
  const editors = [];
  t.after(async () => {
    for (const editor of editors) editor.closePlugin();
    await bridge.stop();
    if (before === undefined) delete process.env.FIGMA_PLUGIN_STATE_DIR;
    else process.env.FIGMA_PLUGIN_STATE_DIR = before;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const addFile = (fileKey) =>
    attach({ fileKey, editors, bridge, connection, directory });
  return { ...(await addFile('FixtureFile12')), addFile };
}
async function attach({ fileKey, editors, bridge, connection, directory }) {
  const f = fixture(),
    storage = new Map(),
    elements = new Map();
  let hidden = 0,
    ui;
  const delivered = [];
  const parent = {
    postMessage: (packet) => {
      delivered.push(packet.pluginMessage);
      void f.figma.ui.onmessage(packet.pluginMessage);
    },
  };
  Object.assign(f.figma, {
    showUI() {},
    on() {},
    notify() {},
    closePlugin() {},
    fileKey,
    pluginId: require('../../manifest.json').id,
    clientStorage: {
      async getAsync(key) {
        return storage.get(key);
      },
      async setAsync(key, value) {
        storage.set(key, value);
      },
      async deleteAsync(key) {
        storage.delete(key);
      },
    },
    ui: {
      hide() {
        hidden++;
      },
      show() {},
      postMessage(message) {
        ui.onmessage({ source: parent, data: { pluginMessage: message } });
      },
    },
  });
  const native = vm.createContext({
    setTimeout,
    clearTimeout,
    figma: f.figma,
    __html__: '',
    Uint8Array,
    console,
  });
  vm.runInContext(
    fs.readFileSync(
      path.join(__dirname, '../../build/plugin/plugin-runtime.js'),
      'utf8',
    ),
    native,
  );
  ui = vm.createContext({
    parent,
    crypto: crypto.webcrypto,
    Uint8Array,
    fetch,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener() {},
    document: {
      getElementById(id) {
        if (!elements.has(id))
          elements.set(id, { value: '', dataset: {}, addEventListener() {} });
        return elements.get(id);
      },
    },
  });
  vm.runInContext(
    require('./ui.cjs').script.replace(
      "'" +
        require('../../manifest.json').networkAccess.allowedDomains[0] +
        "'",
      JSON.stringify(connection.url),
    ),
    ui,
  );
  await new Promise((resolve) => setImmediate(resolve));
  elements.get('pair-code').value = bridge.createPairing().code;
  await ui.pair();
  const clientId = vm.runInContext('direct.clientId', ui);
  assert.equal(hidden, 1);
  assert.equal(storage.size, 1);
  editors.push(ui);
  return {
    ...f,
    fileKey,
    bridge,
    directory,
    delivered,
    connection,
    clientId,
    call: (name, args = {}) => mcp.callTool(name, { clientId, ...args }),
  };
}

module.exports = { connected };
