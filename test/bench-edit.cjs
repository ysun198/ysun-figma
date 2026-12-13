// Opt-in comparison of three ways to express the same conditional resize.
// The MCP processes, bridge and packaged runtime are real. The canvas is a fixture.
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const test = require('node:test');
const { connected } = require('./helpers/connected.cjs');
const { sessions } = require('./helpers/sessions.cjs');

const source = `const n=bridge.root;
if(n.width!==args.before)throw Error('Width changed');
n.resize(args.after,n.height);
return {nodeId:n.id,parentId:n.parent.id,before:{width:args.before},after:{width:n.width},verified:n.width===args.after};`;

async function resize(mode, call, { url, node }, before) {
  const after = before + 1;
  if (mode === 'edit')
    return call('figma_edit', {
      figmaUrl: url,
      expect: { width: before },
      set: { width: after },
    });
  const script = { source, operationId: randomUUID(), args: { before, after } };
  if (mode === 'inline') return call('figma_run', { figmaUrl: url, ...script });
  const { target } = await call('figma_file', {
    action: 'open',
    figmaUrl: url,
  });
  const snapshot = await call('figma_snapshot', {
    target,
    resources: [{ kind: 'node', id: node.id, fields: ['width'] }],
  });
  return call('figma_run', {
    target,
    ...script,
    ifUnchanged: [snapshot.job.id],
  });
}

test('cost per verified linked edit across four independent sessions', async (t) => {
  const a = await connected(t),
    b = await a.addFile('BenchOther34');
  const calls = await sessions(t, a.directory, 4);
  const layers = [a, b, a, b].map((file) => {
    const node = file.figma.createFrame();
    return {
      file,
      node,
      url:
        'https://www.figma.com/design/' +
        file.fileKey +
        '/Copy?node-id=' +
        node.id.replace(':', '-'),
    };
  });
  const modes = ['split', 'inline', 'edit'];
  const results = Object.fromEntries(modes.map((mode) => [mode, []]));
  const run = async (mode, count) => {
    await Promise.all(
      calls.map(async (call, i) => {
        for (let j = 0; j < count; j++) {
          const layer = layers[i],
            before = layer.node.width;
          let requests = 0,
            inputBytes = 0,
            outputBytes = 0;
          const start = performance.now();
          const result = await resize(
            mode,
            async (name, input) => {
              requests++;
              inputBytes += Buffer.byteLength(JSON.stringify(input));
              const output = await call(name, input);
              outputBytes += Buffer.byteLength(JSON.stringify(output));
              return output;
            },
            layer,
            before,
          );
          const ms = performance.now() - start;
          const { value } = result.job.result;
          assert.equal(result.job.target.fileKey, layer.file.fileKey);
          assert.equal(value.nodeId, layer.node.id);
          assert.equal(value.verified, true);
          assert.equal(value.after.width, before + 1);
          assert.equal(layer.node.width, before + 1);
          if (count > 1)
            results[mode].push({ ms, requests, inputBytes, outputBytes });
        }
      }),
    );
  };
  for (const mode of modes) await run(mode, 1);
  for (const mode of [
    ...modes,
    ...modes.slice().reverse(),
    ...modes,
    ...modes.slice().reverse(),
  ])
    await run(mode, 12);
  for (const [mode, rows] of Object.entries(results)) {
    rows.sort((a, b) => a.ms - b.ms);
    const mean = (field) =>
      Math.round(rows.reduce((n, v) => n + v[field], 0) / rows.length);
    t.diagnostic(
      JSON.stringify({
        mode,
        edits: rows.length,
        calls: mean('requests'),
        meanInputBytes: mean('inputBytes'),
        meanOutputBytes: mean('outputBytes'),
        p50: +rows[95].ms.toFixed(2),
        p95: +rows[182].ms.toFixed(2),
      }),
    );
  }
});
