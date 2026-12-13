const fs = require('node:fs');
const path = require('node:path');
const {
  bridgeStateDirectory,
  privateDirectory,
  writePrivateFile,
  writePrivateJson,
} = require('./private-state.cjs');
const { pluginInstalled, installPlugin } = require('./native-profiles.cjs');

function readNativeBuild(sourceRoot = path.resolve(__dirname, '../..')) {
  let source;
  try {
    source = fs.readFileSync(
      path.join(sourceRoot, 'plugin-runtime.js'),
      'utf8',
    );
  } catch (error) {
    // Source checkouts have no generated kernel; packaged hosts always do.
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const build = source.match(
    /^const FIGMA_PLUGIN_BUILD = "([a-f0-9]{64})";/m,
  )?.[1];
  if (!build)
    throw new Error('Native kernel build identity is missing or invalid');
  return build;
}

const connectionPath = () =>
  path.join(bridgeStateDirectory(), 'connection.json');

module.exports = {
  readNativeBuild,
  bridgeStateDirectory,
  connectionPath,
  privateDirectory,
  writePrivateJson,
  writePrivateFile,
  pluginInstalled,
  installPlugin,
};
