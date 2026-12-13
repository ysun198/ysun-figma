const test = require('node:test');
const assert = require('node:assert/strict');
const { connected } = require('./helpers/connected.cjs');
const { sessions } = require('./helpers/sessions.cjs');
const api = require('../build/plugin/src/host/mcp.cjs');

const link = (f, node) =>
  'https://www.figma.com/design/Parent123/branch/' +
  f.fileKey +
  '/Same?node-id=' +
  node.id.replace(':', '-');
const edit = (f, n, set, expect) =>
  api.callTool('figma_edit', {
    figmaUrl: link(f, n),
    set,
    ...(expect ? { expect } : {}),
  });
const problem = async (promise) =>
  promise.then(
    () => assert.fail('expected rejection'),
    (err) => api.toolError(err),
  );
function makeText(f) {
  const node = f.figma.createText();
  Object.assign(node, {
    characters: 'Register',
    getStyledTextSegments() {
      return [{ characters: this.characters }];
    },
    fontName: { family: 'Inter', style: 'Regular' },
    getRangeAllFontNames() {
      return [this.fontName, this.fontName];
    },
  });
  return node;
}

test('link + desired values yield one job with exact evidence, no script, snapshot, page or selection change', async (t) => {
  const f = await connected(t),
    n = f.figma.createRectangle(),
    other = f.figma.createRectangle();
  Object.assign(n, {
    x: 10,
    y: 12,
    fills: [{ type: 'SOLID', opacity: 0.5, color: { r: 1, g: 0, b: 0 } }],
  });
  f.initial.selection = [other];
  const set = {
    name: 'Shape',
    x: 0,
    y: -4,
    width: 240,
    height: 80,
    opacity: 0.8,
    visible: false,
    fill: '#abcdef',
    cornerRadius: 12,
  };
  const r = await edit(f, n, set, {
    parentId: n.parent.id,
    type: 'RECTANGLE',
    fill: '#ff0000',
  });
  assert.match(r.job.id, /^[a-z0-9-]{36}$/);
  assert.equal(r.job.target.fileKey, f.fileKey);
  assert.equal(r.job.target.nodeId, n.id);
  assert.equal(r.targeting, undefined);
  const v = r.job.result.value;
  assert.equal(v.verified, true);
  assert.equal(v.nodeId, n.id);
  assert.equal(v.before.x, 10);
  assert.deepEqual(v.after, {
    ...set,
    parentId: f.initial.id,
    type: n.type,
    fill: '#ABCDEF',
  });
  assert.deepEqual(v.changed.sort(), Object.keys(set).sort());
  assert.equal(n.fills[0].opacity, 0.5);
  assert.equal(other.width, 100);
  assert.equal(f.initial.selection[0], other);
  assert.equal(f.calls.switches, 0);
  const jobs = f.delivered.filter((m) => m.type === 'RUN_JOB');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'edit');
  assert.equal(jobs[0].source, null);
  assert.equal(jobs[0].options.rootId, n.id);
  const noop = await api.callTool('figma_edit', { target: r.job.target, set });
  assert.notEqual(noop.job.id, r.job.id);
  assert.deepEqual(noop.job.result.value.changed, []);
  assert.equal(f.calls.commits, 1);
});

test('value expectations are scoped to the decision and reject concurrent changes without blocking subsequent work', async (t) => {
  const f = await connected(t),
    g = await f.addFile('SameNames42');
  const left = f.figma.createFrame(),
    right = g.figma.createFrame();
  assert.equal(left.id, right.id);
  const calls = await sessions(t, f.directory, 4);
  const race = await Promise.allSettled(
    calls.map((call, i) =>
      call('figma_edit', {
        figmaUrl: link(f, left),
        expect: { width: 100 },
        set: { width: 110 + i },
      }),
    ),
  );
  assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
  for (const result of race.filter((x) => x.status === 'rejected')) {
    assert.equal(result.reason.code, 'FIGMA_WRITE_CONFLICT');
    assert.equal(result.reason.precondition.conflicts[0].actual, left.width);
    assert.equal(result.reason.precondition.conflicts[0].expected, 100);
    assert.equal(result.reason.receipt.job.status, 'failed');
  }
  assert.equal(right.width, 100);
  await Promise.all(
    calls.map((call, i) =>
      call('figma_edit', {
        figmaUrl: link(i % 2 ? f : g, i % 2 ? left : right),
        set: i < 2 ? { opacity: 0.4 + i / 10 } : { height: 30 + i },
      }),
    ),
  );
  assert.deepEqual(
    [left.opacity, left.height, right.opacity, right.height],
    [0.5, 33, 0.4, 32],
  );
  assert.equal(
    (await api.callTool('figma_status', {})).globalUnresolvedJobCount,
    0,
  );
});

test('text preparation deduplicates fonts, rechecks touched values and ancestors, and leaves unrelated changes intact', async (t) => {
  const f = await connected(t),
    n = makeText(f);
  const { workflow } = await api.callTool('figma_api', { workflow: 'edit' });
  const example = JSON.parse(
    workflow.text.split('```json\n')[1].split('\n```')[0],
  );
  const first = await api.callTool(workflow.tools[0], {
    ...example,
    figmaUrl: link(f, n),
  });
  assert.equal(first.job.result.value.after.characters, 'Join');
  assert.equal(f.calls.fonts.length, 1);
  f.figma.loadFontAsync = async () => {
    n.characters = 'Collaborator';
  };
  const changed = await problem(edit(f, n, { characters: 'Mine' }));
  assert.equal(changed.code, 'FIGMA_WRITE_CONFLICT');
  assert.equal(changed.precondition.conflicts[0].actual, 'Collaborator');
  assert.match(changed.next, /precondition\.conflicts\[\]\.actual/);
  assert.equal(changed.receipt.job.id, changed.operationId);
  assert.equal(changed.receipt.job.target.nodeId, n.id);
  assert.equal(changed.receipt.job.result, undefined);
  const original = await api.callTool('figma_job', {
    operationId: changed.operationId,
  });
  assert.deepEqual(original.job.result.precondition, changed.precondition);
  assert.equal(n.characters, 'Collaborator');
  const parent = f.figma.createFrame();
  f.figma.loadFontAsync = async () => {
    parent.appendChild(n);
  };
  const moved = await problem(edit(f, n, { characters: 'Mine' }));
  assert.equal(moved.precondition.conflicts[0].field, 'ancestry');
  f.figma.loadFontAsync = async () => {
    n.opacity = 0.42;
  };
  await edit(f, n, { characters: '' }, { parentId: parent.id });
  assert.equal(n.characters, '');
  assert.equal(n.opacity, 0.42);
  assert.equal(f.calls.commits, 2);
});

test('failed preparation, stale pins and bindings make no edits and need no reconciliation', async (t) => {
  const f = await connected(t),
    n = makeText(f);
  f.faults.font = true;
  const error = await problem(edit(f, n, { characters: 'Join' }));
  assert.equal(error.receipt.job.status, 'failed');
  assert.match(error.error, /missing font/);
  f.faults.font = false;
  const { target } = await api.callTool('figma_file', {
    action: 'open',
    figmaUrl: link(f, n),
  });
  const stale = await problem(
    api.callTool('figma_edit', {
      target: { ...target, instanceId: 'old-instance' },
      set: { characters: 'No' },
    }),
  );
  assert.equal(stale.code, 'FIGMA_TARGET_CHANGED');
  const success = await api.callTool('figma_edit', {
    target,
    set: { characters: 'Go' },
  });
  assert.equal(success.job.result.value.after.characters, 'Go');
  const frame = f.figma.createFrame(),
    child = f.figma.createRectangle();
  frame.layoutMode = 'VERTICAL';
  frame.appendChild(child);
  Object.assign(child, {
    x: 0,
    y: 0,
    layoutSizingHorizontal: 'FILL',
    fillStyleId: 'Style:2',
    boundVariables: { opacity: { type: 'VARIABLE_ALIAS', id: 'Var:3' } },
  });
  for (const set of [
    { x: 23 },
    { width: 56 },
    { fill: '#FF0000' },
    { opacity: 0.4 },
  ]) {
    const r = await problem(edit(f, child, { name: 'changed', ...set }));
    assert.equal(r.nativeStatus, 'failed');
    assert.equal(child.name, 'RECTANGLE');
  }
  assert.equal(f.calls.commits, 1);
  assert.equal(
    (await api.callTool('figma_status', {})).globalUnresolvedJobCount,
    0,
  );
});

test('a partially effective edit exposes actual values, blocks further edits, and never guesses a reconciliation', async (t) => {
  const f = await connected(t),
    layer = f.figma.createFrame();
  layer.resize = (w, h) => {
    layer.width = w;
    layer.height = h;
    throw Error('native setter stopped');
  };
  const fault = await problem(edit(f, layer, { width: 273, opacity: 0.75 }));
  assert.equal(fault.code, 'OUTCOME_NEEDS_REVIEW');
  const info = fault.receipt.job.result.value;
  assert.equal(info.verified, false);
  assert.deepEqual(info.changed, ['width']);
  assert.deepEqual(info.after, { width: 273, opacity: 1 });
  const blocked = await problem(edit(f, layer, { opacity: 0.5 }));
  assert.deepEqual(blocked.blockingOperationIds, [fault.operationId]);
  assert.equal(layer.opacity, 1);
  await api.callTool('figma_reconcile', {
    operationId: fault.operationId,
    outcome: 'partially_applied',
    note: 'Width 273, opacity remains 1 in readback.',
  });
  await edit(f, layer, { opacity: 0.75 });
  assert.equal(layer.opacity, 0.75);
  layer.resize = (w, h) => {
    layer.width = w - 1;
    layer.height = h;
  };
  const mismatch = await problem(edit(f, layer, { width: 300 }));
  assert.equal(mismatch.code, 'OUTCOME_NEEDS_REVIEW');
  assert.equal(mismatch.receipt.job.result.value.after.width, 299);
});

test('invalid edits never open a document or send a native script', async (t) => {
  const f = await connected(t);
  const figmaUrl = link(f, f.figma.createFrame());
  for (const input of [
    { set: { opacity: 0 } },
    { figmaUrl: figmaUrl.split('?')[0], set: { width: 34 } },
    { figmaUrl, set: {} },
    { figmaUrl, set: { width: 50 }, operationId: 'manual-id' },
    { figmaUrl, set: { x: Infinity } },
    { figmaUrl, set: { opacity: 2 } },
    { figmaUrl, set: { fill: 'red' } },
    { figmaUrl, set: { width: 100 }, expect: { anything: 1 } },
    { figmaUrl, set: { delete: true } },
    { figmaUrl, set: { characters: 123 } },
  ])
    await assert.rejects(
      api.callTool('figma_edit', input),
      (e) => e.phase === 'preflight',
    );
  assert.equal(f.delivered.filter((m) => m.type === 'RUN_JOB').length, 0);
});

test('a response lost while the editor loads a font returns the original verified result with one native job', async (t) => {
  const f = await connected(t),
    n = makeText(f);
  f.figma.loadFontAsync = () =>
    new Promise((resolve) => setTimeout(resolve, 40));
  const original = global.fetch;
  let writes = 0,
    reads = 0;
  t.after(() => {
    global.fetch = original;
  });
  global.fetch = async (url, options) => {
    const response = await original(url, options);
    if (url === f.connection.url + '/v1/jobs' && options.method === 'POST') {
      writes++;
      await response.text();
      throw Error('simulated loss of the admission reply');
    }
    if (
      typeof url === 'string' &&
      url.startsWith(f.connection.url + '/v1/jobs/') &&
      !url.includes('/next')
    )
      reads++;
    return response;
  };
  const r = await edit(f, n, { characters: 'Joined' });
  if (r.job.status !== 'succeeded')
    await api.callTool('figma_job', { operationId: r.job.id, waitMs: 2000 });
  assert.equal(r.recovered, true);
  assert.equal(r.job.status, 'succeeded');
  assert.equal(r.job.result.value.after.characters, 'Joined');
  assert.equal(n.characters, 'Joined');
  assert.equal(f.calls.commits, 1);
  assert.equal(writes, 1);
  assert.equal(reads, 1);
});

test('only relevant text work loads fonts, range styling survives a refusal and auto-rename honors explicit intent', async (t) => {
  const f = await connected(t),
    n = makeText(f);
  f.faults.font = true;
  await edit(f, n, { visible: false });
  assert.equal(f.calls.fonts.length, 0);
  f.faults.font = false;
  n.getStyledTextSegments = () => [
    { characters: 'Reg' },
    { characters: 'ister' },
  ];
  const refused = await problem(edit(f, n, { characters: 'Next' }));
  assert.equal(refused.nativeStatus, 'failed');
  assert.match(refused.error, /mixed formatting/);
  assert.equal(n.characters, 'Register');
  n.getStyledTextSegments = () => [{ characters: n.characters }];
  let copy = n.characters;
  n.name = 'Title';
  Object.defineProperty(n, 'characters', {
    get() {
      return copy;
    },
    set(str) {
      copy = str;
      n.name = str;
    },
  });
  const r = await edit(f, n, { name: 'Title', characters: 'Next' });
  assert.equal(n.name, 'Title');
  assert.equal(r.job.result.value.after.characters, 'Next');
});
