const { Script } = require('node:vm');
const programs = require('../../build/test-programs.json');
const { relayPort } = require('../../src/host/native-profiles.cjs');

const ui = new Script(programs.ui, { filename: 'ui.js' });
const nativePlugin = new Script(programs.native, {
  filename: 'plugin-runtime.js',
});
const nativeEntry = new Script(programs.nativeEntry, {
  filename: 'native-runtime.js',
});

function runUI(context, origin = 'http://localhost:' + relayPort()) {
  context.relayOrigin = origin;
  ui.runInContext(context);
}
module.exports = { runUI, nativePlugin, nativeEntry };
