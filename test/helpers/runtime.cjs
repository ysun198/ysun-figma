const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Script } = require('node:vm');
const { compilePlugin, output } = require('../../scripts/build.cjs');
const { relayPort } = require('../../src/host/native-profiles.cjs');

// Only compile repository entry points. The files on disk are comparison
// targets, never executable inputs to the test harness.
const built = compilePlugin();
for (const name of ['plugin-runtime.js', 'ui.html']) {
  assert.equal(
    fs.readFileSync(path.join(output, name), 'utf8'),
    built.files[name],
    name + ' is stale. Run npm run build.',
  );
}
const ui = new Script(built.uiScript, { filename: 'ui.js' });
const nativePlugin = new Script(built.files['plugin-runtime.js'], {
  filename: 'plugin-runtime.js',
});
const nativeEntry = new Script(built.nativeEntry, {
  filename: 'native-runtime.js',
});

function runUI(context, origin = 'http://localhost:' + relayPort()) {
  context.relayOrigin = origin;
  ui.runInContext(context);
}
module.exports = { runUI, nativePlugin, nativeEntry };
