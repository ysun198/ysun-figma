const fs = require('node:fs');
const path = require('node:path');

// Execute the actual build, including its manifest-derived relay origin.
const script = fs
  .readFileSync(path.resolve(__dirname, '../../build/plugin/ui.html'), 'utf8')
  .match(/<script>([\s\S]*?)<\/script>/)[1];
module.exports = { script };
