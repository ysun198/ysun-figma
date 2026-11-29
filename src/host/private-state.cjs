const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function bridgeStateDirectory() {
  const override = process.env.FIGMA_PLUGIN_STATE_DIR;
  if (override && !path.isAbsolute(override))
    throw new Error('FIGMA_PLUGIN_STATE_DIR must be an absolute path');
  return override || path.join(os.homedir(), '.canvas-bridge');
}

function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink())
    throw new Error('Private state directory cannot be a symlink');
  fs.chmodSync(directory, 0o700);
}

function writePrivateFile(file, bytes) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function writePrivateJson(file, value) {
  privateDirectory(path.dirname(file));
  writePrivateFile(file, JSON.stringify(value) + '\n');
}

module.exports = {
  bridgeStateDirectory,
  privateDirectory,
  writePrivateFile,
  writePrivateJson,
};
