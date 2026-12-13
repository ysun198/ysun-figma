const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  bridgeStateDirectory,
  privateDirectory,
  writePrivateFile,
} = require('./private-state.cjs');
const profiles = Object.freeze({
  default: {
    pluginId: require('../../manifest.json').id,
    directory: 'plugin',
    main: 'plugin-runtime.js',
  },
  dev: { pluginId: '1700203379527851322', directory: 'dev', main: 'code.js' },
  widget: {
    pluginId: '1700202761156255033',
    directory: 'widget',
    main: 'code.js',
  },
});
// Use the same single loopback endpoint for the iframe and the companion.
// A separate development manifest can run alongside the installed build.
function relayPort(manifest = require('../../manifest.json')) {
  const domains = manifest.networkAccess?.allowedDomains;
  const match =
    domains?.length === 1 &&
    /^http:\/\/localhost:([1-9]\d{0,4})$/.exec(domains[0]);
  if (!match || Number(match[1]) > 65535)
    throw new Error('Expected a single localhost relay port in manifest.json');
  return Number(match[1]);
}
function profileInfo(name = 'default') {
  if (!Object.hasOwn(profiles, name)) throw new Error('Unknown native profile');
  const profile = profiles[name];
  return {
    name,
    pluginId: profile.pluginId,
    directory: profile.directory,
    manifestPath: path.join(
      bridgeStateDirectory(),
      profile.directory,
      'manifest.json',
    ),
  };
}
function widgetCode(base, definition) {
  if (!definition) return base;
  if (Buffer.byteLength(definition) > 262144)
    throw new Error('Widget definition exceeds 256 KiB');
  new Function('widget', definition); // Syntax check only; execute inside Figma.
  const marker = 'const YSUN_WIDGET_RENDER = null; // YSUN_WIDGET_DEFINITION';
  if (base.split(marker).length !== 2)
    throw new Error('Widget runtime definition marker changed');
  return base.replace(
    marker,
    () =>
      'const YSUN_WIDGET_RENDER = (function(widget){\n' +
      definition +
      '\n})(figma.widget);\nif(typeof YSUN_WIDGET_RENDER!=="function")throw Error("Widget module must return its render function");',
  );
}
function savedDefinition() {
  const file = path.join(bridgeStateDirectory(), 'widget/definition.js');
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144)
    throw new Error(
      'Invalid local widget definition; preserved without execution',
    );
  return fs.readFileSync(file, 'utf8');
}
// The host defines the three Figma entrypoints. A manifest describes this
// layout, but is never used as a source of additional filesystem paths.
function profileFiles(name, state) {
  const { directory, main } = profiles[name];
  const folder = path.join(state, directory);
  const dir = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory())
    throw new Error('Expected a native plugin directory at ' + folder);
  return ['manifest.json', main, 'ui.html'].map((file) => {
    const entry = path.join(directory, file);
    const target = path.join(state, entry);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && !stat.isFile())
      throw new Error('Expected a regular native plugin file at ' + target);
    return { file, entry, target, stat };
  });
}

function installedProfiles() {
  const state = bridgeStateDirectory();
  return Object.keys(profiles).flatMap((name) => {
    const files = profileFiles(name, state);
    const [manifest] = files;
    if (!manifest.stat) return [];
    const data = JSON.parse(fs.readFileSync(manifest.target, 'utf8'));
    const profile = profiles[name];
    if (
      data.id !== profile.pluginId ||
      data.main !== profile.main ||
      data.ui !== 'ui.html' ||
      files.some((f) => !f.stat)
    )
      throw new Error('desktop_native_manifest_invalid');
    return [profileInfo(name)];
  });
}

function nativeEntries(sourceRoot, state, selected) {
  return (selected ?? Object.keys(profiles)).flatMap((name) => {
    const source =
      name === 'default' ? sourceRoot : path.join(sourceRoot, 'profiles', name);
    if (
      !selected &&
      name !== 'default' &&
      !fs.existsSync(path.join(source, 'manifest.json'))
    )
      return [];
    return profileFiles(name, state).map((entry) => ({
      ...entry,
      source: path.join(source, entry.file),
      widget: name === 'widget' && entry.file === profiles.widget.main,
    }));
  });
}

// The same comparison drives the fast path and repairs. A permission-only
// mismatch replaces the managed copy atomically, without chmod on its target.
function nativeChanges(sourceRoot, selected, definition) {
  const changes = [];
  for (const { source, target, stat, widget } of nativeEntries(
    sourceRoot,
    bridgeStateDirectory(),
    selected,
  )) {
    const raw = fs.readFileSync(source);
    const bytes = widget
      ? Buffer.from(widgetCode(raw.toString(), definition ?? savedDefinition()))
      : raw;
    if (
      !stat ||
      (stat.mode & 0o777) !== 0o600 ||
      !fs.readFileSync(target).equals(bytes)
    )
      changes.push({ target, bytes });
  }
  return changes;
}

function pluginInstalled(sourceRoot) {
  return nativeChanges(sourceRoot).length === 0;
}

function applyChanges(changes) {
  for (const { target, bytes } of changes) {
    privateDirectory(path.dirname(target));
    writePrivateFile(target, bytes);
  }
}

function installPlugin(sourceRoot) {
  applyChanges(nativeChanges(sourceRoot));
  return profileInfo().manifestPath;
}

function prepareWidget(sourcePath, sourceRoot) {
  if (!path.isAbsolute(sourcePath))
    throw new Error('Widget sourcePath must be absolute');
  const stat = fs.lstatSync(sourcePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144)
    throw new Error(
      'Widget source must be a regular JavaScript file of at most 256 KiB',
    );
  const definition = fs.readFileSync(sourcePath, 'utf8');
  const changes = nativeChanges(sourceRoot, ['widget'], definition);
  const destination = path.join(bridgeStateDirectory(), 'widget');
  privateDirectory(destination);
  writePrivateFile(path.join(destination, 'definition.js'), definition);
  applyChanges(changes);
  return {
    ...profileInfo('widget'),
    definitionSha256: crypto
      .createHash('sha256')
      .update(definition)
      .digest('hex'),
    next: 'Prepared trusted local widget code. Connect with profile=widget and a stable operationId, then verify actual widget state/render. No cloud source was executed by this preparation.',
  };
}
module.exports = {
  profiles,
  relayPort,
  profileInfo,
  widgetCode,
  installedProfiles,
  nativeEntries,
  installPlugin,
  pluginInstalled,
  prepareWidget,
};
