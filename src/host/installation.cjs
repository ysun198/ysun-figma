const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const execFile = require('node:util').promisify(
  require('node:child_process').execFile,
);
const {
  bridgeStateDirectory,
  privateDirectory,
  writePrivateJson,
  pluginInstalled,
  installPlugin,
} = require('./state.cjs');
const { readConnection, bridgeRequest } = require('./bridge-client.cjs');
const { acquireProcessLock } = require('./process-lock.cjs');
const product = require('../../package.json').name;
const directory = () => path.join(bridgeStateDirectory(), 'companion');
const selectorPath = () => path.join(directory(), 'current');

// Self-contained so the launch agent can resolve the selector after recovery.
function resolveCurrent(state) {
  const fs = require('node:fs'),
    path = require('node:path');
  const directory = path.join(state, 'companion');
  const selector = path.join(directory, 'current');
  const stat = fs.lstatSync(selector, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return selector;
  if (!stat.isSymbolicLink())
    throw new Error('Invalid installed release selector');
  const reference = fs.readlinkSync(selector);
  if (!/^releases\/\d+\.\d+\.\d+$/.test(reference))
    throw new Error('Invalid installed release selector');
  const root = path.join(directory, reference);
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw new Error('The selected release is missing');
  return root;
}
const currentPath = () => resolveCurrent(bridgeStateDirectory());
const hash = (file) =>
  crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function acquireInstallationLock(state) {
  return acquireProcessLock(
    state,
    'companion/.install-lock',
    15000,
    'Another installation is still running',
  );
}

function restoreInstallation(state) {
  const fs = require('node:fs'),
    path = require('node:path');
  const directory = path.join(state, 'companion'),
    journal = path.join(directory, '.activation.json');
  let record;
  try {
    record = fs.readFileSync(journal, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const { staging, version } = JSON.parse(record);
  if (
    path.dirname(staging) !== directory ||
    !/^\.install-[\w]+$/.test(path.basename(staging)) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version)
  )
    throw new Error('Invalid installation recovery journal');
  const backup = path.join(staging, 'replaced'),
    current = path.join(directory, 'current');
  const committed =
    fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink() &&
    fs.readlinkSync(current) === 'releases/' + version;
  if (!committed) {
    if (fs.existsSync(backup)) fs.renameSync(backup, current);
    restoreEntrypoints(state, staging);
  }
  fs.unlinkSync(journal);
  fs.rmSync(staging, { recursive: true, force: true });
}

// launchd embeds this function with the transaction recovery entry point.
function restoreEntrypoints(state, staging) {
  const fs = require('node:fs'),
    path = require('node:path');
  const snapshot = path.join(staging, 'native');
  // Keep the snapshot intact so recovery itself can be interrupted and retried.
  const entries = JSON.parse(
    fs.readFileSync(path.join(snapshot, 'entries.json')),
  );
  for (const entry of entries) {
    if (
      !/^(?:plugin\/(?:manifest\.json|plugin-runtime\.js|ui\.html)|(?:dev|widget)\/(?:manifest\.json|code\.js|ui\.html))$/.test(
        entry,
      )
    )
      throw new Error('Invalid native recovery entry');
    const saved = path.join(snapshot, entry),
      file = path.join(state, entry);
    if (!fs.existsSync(saved)) fs.rmSync(file, { force: true });
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary =
        file + '.' + require('node:crypto').randomUUID() + '.tmp';
      try {
        fs.copyFileSync(saved, temporary, fs.constants.COPYFILE_EXCL);
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
  }
}

async function recoverInstallation(state) {
  const lock = await acquireInstallationLock(state);
  try {
    restoreInstallation(state);
  } finally {
    lock.close();
  }
}

function publicEntries(root, entries) {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
  );
  if (
    pkg.name !== product ||
    !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
    !Array.isArray(pkg.distributionFiles)
  )
    throw new Error('Invalid companion package');
  const files = [];
  function add(entry) {
    if (
      path.isAbsolute(entry) ||
      entry
        .split('/')
        .some(
          (part) => !part || part.startsWith('.') || part === 'node_modules',
        )
    )
      throw new Error('Invalid public package path');
    const file = path.join(root, entry),
      stat = fs.lstatSync(file);
    if (stat.isSymbolicLink())
      throw new Error('Public packages cannot contain symlinks');
    if (stat.isDirectory())
      for (const name of fs.readdirSync(file)) add(entry + '/' + name);
    else if (stat.isFile()) files.push(entry);
    else throw new Error('Unsupported package file');
  }
  for (const entry of new Set([
    'package.json',
    'README.md',
    ...(entries || pkg.distributionFiles),
  ]))
    add(entry.replace(/\/$/, ''));
  return files.sort();
}
function receiptFor(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
  return {
    product,
    version: pkg.version,
    files: Object.fromEntries(
      publicEntries(root).map((file) => [file, hash(path.join(root, file))]),
    ),
  };
}
function verify(root) {
  if (fs.lstatSync(root).isSymbolicLink())
    throw new Error('Installation directory cannot be a symlink');
  const receipt = JSON.parse(
    fs.readFileSync(path.join(root, '.installation.json'), 'utf8'),
  );
  const actual = publicEntries(
    root,
    fs.readdirSync(root).filter((name) => name !== '.installation.json'),
  );
  if (
    JSON.stringify(receipt) !== JSON.stringify(receiptFor(root)) ||
    JSON.stringify(actual) !== JSON.stringify(Object.keys(receipt.files).sort())
  )
    throw new Error('Installed code was modified; it was preserved');
  return receipt;
}
async function stopForMaintenance() {
  let connection;
  try {
    connection = readConnection();
  } catch (error) {
    if (/not running/.test(error.message)) return;
    throw error;
  }
  if (
    !Number.isSafeInteger(connection.pid) ||
    connection.pid <= 1 ||
    connection.pid === process.pid
  )
    throw new Error('No managed companion PID is available');
  try {
    await bridgeRequest(connection, '/v1/maintenance', {
      method: 'POST',
      timeoutMs: 1500,
    });
  } catch (error) {
    if (error.statusCode === 409) error.code = 'UPDATE_BUSY';
    if (error.statusCode) throw error;
    try {
      process.kill(connection.pid, 0);
    } catch (probe) {
      if (probe.code === 'ESRCH') return;
      throw probe;
    }
    throw Object.assign(
      new Error('Cannot confirm that the running companion is idle', {
        cause: error,
      }),
      { code: 'UPDATE_BUSY' },
    );
  }
  process.kill(connection.pid, 'SIGTERM');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      process.kill(connection.pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
  }
  throw new Error('The companion has not stopped yet. No code was activated');
}

function reusableReceipt(current, requested) {
  if (!fs.existsSync(current)) return null;
  const active = verify(current),
    a = active.version.split('.').map(Number),
    b = requested.version.split('.').map(Number),
    different = a.findIndex((n, i) => n !== b[i]);
  if (different >= 0) return a[different] > b[different] ? active : null;
  if (JSON.stringify(active) !== JSON.stringify(requested))
    throw new Error('This version has different contents. Use a new version');
  return active;
}
function reusableInstallation(requested) {
  const selector = selectorPath();
  const lock = path.join(directory(), '.install-lock'),
    journal = path.join(directory(), '.activation.json');
  function busy() {
    try {
      fs.lstatSync(lock);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return fs.existsSync(journal);
    }
  }
  function generation() {
    try {
      const stat = fs.lstatSync(selector);
      return stat.isSymbolicLink() ? stat.ino : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  if (busy()) return null;
  const before = generation();
  if (before === null) return null;
  let ready;
  try {
    const current = currentPath();
    const receipt = reusableReceipt(current, requested);
    if (receipt && pluginInstalled(current))
      ready = { version: receipt.version, changed: false };
  } catch (error) {
    if (busy() || generation() !== before) return null;
    throw error;
  }
  // Normal starts read without a lock; any concurrent activation invalidates
  // the observation and sends the caller through the shared critical section.
  return busy() || generation() !== before ? null : ready;
}
function snapshotEntrypoints(state, next, staging) {
  const entries = [
    'plugin/manifest.json',
    'plugin/plugin-runtime.js',
    'plugin/ui.html',
  ];
  for (const profile of ['dev', 'widget']) {
    if (fs.existsSync(path.join(next, 'profiles', profile, 'manifest.json')))
      entries.push(
        ...['manifest.json', 'code.js', 'ui.html'].map(
          (name) => profile + '/' + name,
        ),
      );
  }
  const snapshot = path.join(staging, 'native');
  for (const entry of entries) {
    const file = path.join(state, entry);
    if (!fs.existsSync(file)) continue;
    const saved = path.join(snapshot, entry);
    privateDirectory(path.dirname(saved));
    fs.copyFileSync(file, saved, fs.constants.COPYFILE_EXCL);
  }
  writePrivateJson(path.join(snapshot, 'entries.json'), entries);
}

async function activateRelease(source) {
  // Run the verified candidate's installer from the unpacked release. That
  // module tree stays in place while the child replaces companion/current.
  const { stdout } = await execFile(
    '/bin/sh',
    [
      path.join(source, 'scripts/run-node.sh'),
      path.join(source, 'src/host/installation.cjs'),
    ],
    { timeout: 60000, maxBuffer: 64 * 1024 },
  );
  const { result, error } = JSON.parse(stdout);
  if (error)
    throw Object.assign(new Error(error.message), { code: error.code });
  return result;
}

function stageRelease(source, receipt, staging) {
  const releases = path.join(directory(), 'releases');
  privateDirectory(releases);
  const release = path.join(releases, receipt.version);
  if (fs.lstatSync(release, { throwIfNoEntry: false })) {
    if (JSON.stringify(verify(release)) !== JSON.stringify(receipt))
      throw new Error('This version has different contents. Use a new version');
    return release;
  }
  const next = path.join(staging, 'next');
  for (const file of Object.keys(receipt.files)) {
    const destination = path.join(next, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(source, file), destination);
    fs.chmodSync(destination, 0o600);
  }
  writePrivateJson(path.join(next, '.installation.json'), receipt);
  verify(next);
  fs.renameSync(next, release);
  return release;
}

async function publishRelease(source, receipt, options) {
  const state = bridgeStateDirectory();
  const staging = fs.mkdtempSync(path.join(directory(), '.install-'));
  const journal = path.join(directory(), '.activation.json');
  try {
    const release = stageRelease(source, receipt, staging);
    await stopForMaintenance();
    if (options.healthCheck) await verifyActivation(release, receipt.version);
    snapshotEntrypoints(state, release, staging);
    const nextSelector = path.join(staging, 'current');
    fs.symlinkSync('releases/' + receipt.version, nextSelector);
    writePrivateJson(journal, { staging, version: receipt.version });
    try {
      installPlugin(release);
      const selector = selectorPath();
      if (fs.lstatSync(selector, { throwIfNoEntry: false })?.isDirectory())
        fs.renameSync(selector, path.join(staging, 'replaced'));
      // Publishing this selector is the commit point. The candidate already
      // completed its probe, and neither release's module tree moves.
      fs.renameSync(nextSelector, selector);
    } finally {
      restoreInstallation(state);
    }
  } finally {
    if (!fs.existsSync(journal))
      fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function prepareManagedCompanion(source, options = {}) {
  const requested = receiptFor(source);
  privateDirectory(directory());
  const ready = reusableInstallation(requested);
  if (ready) return ready;
  const lock = await acquireInstallationLock(bridgeStateDirectory());
  try {
    restoreInstallation(bridgeStateDirectory());
    const current = currentPath();
    const active = reusableReceipt(current, requested);
    if (active && current !== selectorPath()) {
      installPlugin(current);
      return {
        version: active.version,
        changed: false,
      };
    }
    const receipt = active || requested;
    await publishRelease(active ? current : source, receipt, options);
    return { version: receipt.version, changed: true };
  } finally {
    lock.close();
  }
}
async function verifyActivation(release, expectedVersion) {
  try {
    const { stdout } = await execFile(
      '/bin/sh',
      [
        path.join(release, 'scripts/run-node.sh'),
        path.join(release, 'src/host/bridge-server.cjs'),
        '--probe',
      ],
      { timeout: 15000, maxBuffer: 64 * 1024 },
    );
    if (stdout.trim() !== expectedVersion)
      throw new Error('The responding runtime has a different version');
  } catch (cause) {
    throw Object.assign(
      new Error(
        'Update health check failed: ' +
          (cause.stderr?.trim() || cause.message),
        { cause },
      ),
      { code: 'UPDATE_UNHEALTHY' },
    );
  }
}

if (require.main === module) {
  prepareManagedCompanion(path.resolve(__dirname, '../..'), {
    healthCheck: true,
  }).then(
    (result) => console.log(JSON.stringify({ result })),
    ({ code, message }) =>
      console.log(JSON.stringify({ error: { code, message } })),
  );
}

module.exports = {
  currentPath,
  selectorPath,
  resolveCurrent,
  publicEntries,
  verify,
  stopForMaintenance,
  activateRelease,
  prepareManagedCompanion,
  recoverInstallation,
  acquireInstallationLock,
  restoreInstallation,
  restoreEntrypoints,
};
