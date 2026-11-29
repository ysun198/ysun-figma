const fs = require('node:fs');
const path = require('node:path');
const {
  bridgeStateDirectory,
  privateDirectory,
  writePrivateFile,
  writePrivateJson,
} = require('./private-state.cjs');
const {
  extraProfilesInstalled,
  installExtraProfiles,
} = require('./native-profiles.cjs');
const nativeFiles = ['manifest.json', 'plugin-runtime.js', 'ui.html'];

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

// The stable installation survives host cache eviction. Only Figma entrypoints
// are copied; credentials and receipts never enter the plugin directory.
function pluginInstalled(sourceRoot) {
  const directory = path.join(bridgeStateDirectory(), 'plugin');
  return (
    nativeFiles.every((name) => {
      const target = path.join(directory, name);
      return (
        fs.existsSync(target) &&
        fs
          .readFileSync(target)
          .equals(fs.readFileSync(path.join(sourceRoot, name)))
      );
    }) && extraProfilesInstalled(sourceRoot)
  );
}
function installPlugin(sourceRoot) {
  const directory = path.join(bridgeStateDirectory(), 'plugin');
  privateDirectory(directory);
  for (const name of nativeFiles) {
    const source = fs.readFileSync(path.join(sourceRoot, name));
    const target = path.join(directory, name);
    if (!fs.existsSync(target) || !fs.readFileSync(target).equals(source))
      writePrivateFile(target, source);
  }
  installExtraProfiles(sourceRoot);
  return path.join(directory, 'manifest.json');
}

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
