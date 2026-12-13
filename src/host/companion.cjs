const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readConnection, bridgeRequest } = require('./bridge-client.cjs');
const { bridgeStateDirectory, privateDirectory } = require('./state.cjs');
const {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_RUNTIME_VERSION,
} = require('../shared/core.js');
async function running() {
  let connection;
  try {
    connection = readConnection();
  } catch (error) {
    if (/not running/.test(error.message)) return null;
    throw error;
  }
  let state;
  try {
    state = await bridgeRequest(
      connection,
      '/v1/status?summary=1&clientsOnly=1',
      {
        timeoutMs: 1500,
      },
    );
  } catch (error) {
    if (error.statusCode) throw error;
    return null;
  }
  if (
    state.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
    state.runtimeVersion !== BRIDGE_RUNTIME_VERSION ||
    (process.env.FIGMA_PLUGIN_MANAGED_TRANSPORT === '1' &&
      state.version !== require('../../package.json').version)
  )
    throw new Error(
      'Another plugin version is running. Inspect its pending jobs, then stop it before upgrading.',
    );
  return { ...connection, status: state };
}
let starting;
async function startCompanion() {
  const existing = await running();
  if (existing) return existing;
  const {
    acquireInstallationLock,
    currentPath,
  } = require('./installation.cjs');
  const lock = await acquireInstallationLock(bridgeStateDirectory());
  try {
    if (
      process.env.FIGMA_PLUGIN_MANAGED_TRANSPORT === '1' &&
      fs.realpathSync(currentPath()) !== path.resolve(__dirname, '../..')
    )
      throw new Error('ysun figma was updated. Retry the operation.');
    return (await running()) || (await launchCompanion());
  } finally {
    lock.close();
  }
}
async function launchCompanion() {
  privateDirectory(bridgeStateDirectory());
  const log = fs.openSync(
    path.join(bridgeStateDirectory(), 'companion.log'),
    'a',
    0o600,
  );
  const child = spawn(
    '/bin/sh',
    [
      path.join(__dirname, '../../scripts/run-node.sh'),
      path.join(__dirname, 'bridge-server.cjs'),
    ],
    {
      detached: true,
      stdio: ['ignore', log, log],
    },
  );
  fs.closeSync(log);
  child.unref();
  let failure;
  child.once('error', (error) => {
    failure = error;
  });
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (failure) throw failure;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const connection = await running();
    if (connection) return connection;
    if (child.exitCode !== null) break;
  }
  if (child.exitCode === null) child.kill('SIGTERM');
  throw new Error(
    `The companion could not start. Port ${require('./native-profiles.cjs').relayPort()} may be occupied; inspect the private companion.log. Existing credentials were preserved.`,
  );
}
function ensureCompanion() {
  if (!starting)
    starting = startCompanion().finally(() => {
      starting = null;
    });
  return starting;
}
module.exports = { ensureCompanion };
