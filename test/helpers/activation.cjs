const fs = require('node:fs');
const path = require('node:path');

function interruptedPublication(state, version, content = 'tentative') {
  const directory = path.join(state, 'companion');
  const staging = fs.mkdtempSync(path.join(directory, '.install-'));
  const entry = 'plugin/ui.html';
  const snapshot = path.join(staging, 'native');
  fs.mkdirSync(path.join(snapshot, 'plugin'), { recursive: true });
  fs.copyFileSync(path.join(state, entry), path.join(snapshot, entry));
  fs.writeFileSync(
    path.join(snapshot, 'entries.json'),
    JSON.stringify([entry]),
  );
  fs.writeFileSync(
    path.join(directory, '.activation.json'),
    JSON.stringify({ staging, version }),
  );
  fs.writeFileSync(path.join(state, entry), content);
  return staging;
}

module.exports = { interruptedPublication };
