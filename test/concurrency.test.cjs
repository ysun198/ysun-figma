const assert = require('node:assert/strict');
const test = require('node:test');
const { connected } = require('./helpers/connected.cjs');
const { sessions } = require('./helpers/sessions.cjs');
const mcp = require('../build/plugin/src/host/mcp.cjs');
async function guideExample(topic) {
  const guide = await mcp.callTool('figma_api', { topic });
  return guide.text.match(/```js\n([\s\S]+?)\n```/)[1];
}
const urlFor = (f, node) =>
  'https://www.figma.com/design/ParentKey12/branch/' +
  f.fileKey +
  '/Copy?node-id=' +
  node.id.replace(':', '-');

test('independent stdio sessions address identical IDs in same-name files and overlap only across files', async (t) => {
  const a = await connected(t),
    b = await a.addFile('CopyFile34');
  const [one, two, three] = await sessions(t, a.directory, 3);
  const left = a.figma.createFrame(),
    right = b.figma.createFrame();
  assert.equal(left.id, right.id);
  const opened = await Promise.all([
    one('figma_file', { action: 'open', figmaUrl: urlFor(a, left) }),
    two('figma_file', { action: 'open', figmaUrl: urlFor(b, right) }),
  ]);
  for (const [i, f] of [a, b].entries()) {
    const target = opened[i].target;
    assert.equal(target.nodeId, left.id);
    assert.deepEqual(target, {
      nodeId: left.id,
      clientId: f.clientId,
      fileKey: f.fileKey,
      instanceId: f.bridge.clients.get(f.clientId).instanceId,
    });
  }
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  a.figma.hold = () => {
    entered.resolve();
    return resume.promise;
  };
  const edit = {
    source:
      'bridge.root.resize(bridge.root.width+1,bridge.root.height); return bridge.root.width;',
  };
  const hold = one('figma_run', {
    target: opened[0].target,
    ...edit,
    operationId: 'hold-file-a',
    source: 'await figma.hold();' + edit.source,
  });
  await Promise.race([
    entered.promise,
    hold.then(() => assert.fail('hold did not start')),
  ]);
  try {
    const queued = await three('figma_run', {
      target: opened[0].target,
      ...edit,
      operationId: 'next-file-a',
      waitMs: 0,
    });
    assert.equal(queued.job.status, 'queued');
    assert.match(queued.next, /figma_job.*next-file-a/);
    const status = await three('figma_status', { clientId: a.clientId });
    assert.deepEqual(
      status.jobs.map((j) => [j.status, j.rootId, j.readOnly]),
      [
        ['running', left.id, false],
        ['queued', left.id, false],
      ],
    );
    const second = await two('figma_run', {
      target: opened[1].target,
      ...edit,
      operationId: 'next-file-b',
    });
    assert.equal(second.job.result.value, 101);
    assert.equal(left.width, 100);
    assert.equal(right.width, 101);
  } finally {
    resume.resolve();
    await hold;
  }
  const done = await three('figma_job', {
    operationId: 'next-file-a',
    waitMs: 5000,
  });
  assert.equal(done.job.status, 'succeeded');
  assert.equal(left.width, 102);
  assert.equal(right.width, 101);
  await assert.rejects(
    one('figma_run', {
      target: { ...opened[0].target, instanceId: opened[1].target.instanceId },
      ...edit,
      operationId: 'stale-instance',
    }),
    (e) => e.phase === 'preflight' && e.code === 'FIGMA_TARGET_CHANGED',
  );
  await assert.rejects(
    one('figma_run', {
      target: { ...opened[0].target, fileKey: b.fileKey },
      ...edit,
      operationId: 'wrong-file',
    }),
    (e) => e.phase === 'preflight',
  );
  assert.equal(a.calls.commits, 2);
  assert.equal(b.calls.commits, 1);
});

test('a URL pins the script root and snapshot independently of selection and resource order', async (t) => {
  const f = await connected(t);
  const root = f.figma.createFrame(),
    other = f.figma.createFrame();
  f.initial.selection = [other];
  const figmaUrl = urlFor(f, root);
  const snapshot = await f.call('figma_snapshot', {
    figmaUrl,
    resources: [{ kind: 'node', id: other.id, fields: ['width'] }],
  });
  assert.equal(snapshot.job.result.value.rootId, root.id);
  const input = {
    figmaUrl,
    operationId: 'exact-url-root',
    source:
      'const child=bridge.autoLayout(); return {parent:child.parent.id, root:bridge.root?.id};',
  };
  const edit = await f.call('figma_run', input);
  assert.deepEqual(edit.job.result.value, { parent: root.id, root: root.id });
  assert.equal(
    (await f.call('figma_run', { ...input, rootId: root.id })).job.id,
    edit.job.id,
  );
  assert.equal(root.children.length, 1);
  assert.deepEqual(f.initial.selection, [other]);
  assert.equal(f.calls.switches, 0);
  await assert.rejects(
    f.call('figma_run', { ...input, figmaUrl: urlFor(f, other) }),
    (e) => mcp.toolError(e).code === 'OPERATION_ID_CONFLICT',
  );
  await assert.rejects(
    f.call('figma_run', {
      ...input,
      rootId: other.id,
      operationId: 'mismatch-root',
    }),
    (e) => e.phase === 'preflight',
  );
  await assert.rejects(
    f.call('figma_upload_assets', {
      figmaUrl,
      parentId: other.id,
      assetPaths: { 'x.png': 'missing' },
      operationId: 'two-destinations',
    }),
    /parentId/,
  );
  assert.equal(f.calls.commits, 1);
});

test('a sole connected file or its title cannot authorize an implicit edit, import or navigation', async (t) => {
  const f = await connected(t);
  for (const selector of [{}, { fileName: f.figma.root.name }]) {
    for (const [name, args] of [
      ['figma_run', { source: 'return figma.createFrame();' }],
      ['figma_run', { readOnly: true, source: 'return figma.currentPage.id;' }],
      ['figma_upload_assets', { assetPaths: { 'test.svg': 'missing' } }],
      ['figma_navigate', { pageId: f.initial.id }],
    ]) {
      await assert.rejects(
        mcp.callTool(name, {
          ...selector,
          ...args,
          operationId: 'implicit-file-write',
        }),
        (e) =>
          e.phase === 'preflight' &&
          mcp.toolError(e).code === 'FIGMA_TARGET_REQUIRED',
      );
    }
  }
  assert.equal((await mcp.callTool('figma_status', {})).jobCount, 0);
  assert.equal(
    (await mcp.callTool('figma_inspect', {})).job.result.value.page.id,
    f.initial.id,
  );
  assert.equal(f.calls.commits, 0);
});

test('two processes sharing a snapshot apply one conditional change, detect stale ancestry and deduplicate retries', async (t) => {
  const f = await connected(t);
  const [a, b] = await sessions(t, f.directory, 2);
  const frame = f.figma.createFrame(),
    other = f.figma.createFrame();
  const target = { clientId: f.clientId, fileKey: f.fileKey };
  const snapshot = async (node) =>
    (
      await a('figma_snapshot', {
        ...target,
        rootId: node.id,
        resources: [{ kind: 'node', id: node.id, fields: ['width'] }],
      })
    ).job.id;
  const s = await snapshot(frame),
    independent = await snapshot(other);
  const change = (operationId, id) => ({
    ...target,
    operationId,
    ifUnchanged: [id],
    source: 'const n=bridge.root;n.resize(n.width+8,n.height);return n.width;',
  });
  const inputs = [change('shared-first', s), change('shared-second', s)];
  const results = await Promise.allSettled([
    a('figma_run', inputs[0]),
    b('figma_run', inputs[1]),
  ]);
  const winner = results.findIndex((r) => r.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].reason.code, 'FIGMA_WRITE_CONFLICT');
  assert.equal(
    results[1 - winner].reason.precondition.conflicts[0].field,
    'width',
  );
  assert.equal(frame.width, 108);
  assert.equal((await b('figma_run', inputs[winner])).job.result.value, 108);
  await b('figma_run', change('independent-root', independent));
  assert.equal(other.width, 108);
  const old = await snapshot(frame);
  other.appendChild(frame);
  await assert.rejects(
    b('figma_run', change('moved-root', old)),
    (e) =>
      e.code === 'FIGMA_WRITE_CONFLICT' &&
      e.precondition.conflicts.some((x) => x.field === 'ancestry'),
  );
  assert.equal(f.calls.commits, 2);
  assert.equal((await a('figma_status', {})).scopedUnresolvedJobCount, 0);
});

test('one transport can interleave two links in a file even when another session changes selection', async (t) => {
  const f = await connected(t);
  const [edit, navigate] = await sessions(t, f.directory, 2);
  const frames = [f.figma.createFrame(), f.figma.createFrame()];
  const [left, right] = await Promise.all(
    frames.map(
      async (node) =>
        (
          await edit('figma_file', {
            action: 'open',
            figmaUrl: urlFor(f, node),
          })
        ).target,
    ),
  );
  await navigate('figma_navigate', {
    target: right,
    pageId: f.initial.id,
    operationId: 'select-right',
  });
  const source = await guideExample('concurrency');
  const result = await edit('figma_run', {
    target: left,
    operationId: 'from-guide',
    source,
  });
  assert.equal(result.job.result.value.id, left.nodeId);
  assert.equal(result.job.result.value.width, 108);
  assert.deepEqual(
    frames.map((n) => n.width),
    [108, 100],
  );
  assert.deepEqual(
    Array.from(f.initial.selection, (node) => node.id),
    [right.nodeId],
  );
  assert.equal(result.targeting.fileKeyVerified, true);
});

test('serialization alone loses stale absolute updates, a live read and resize preserves both', async (t) => {
  const f = await connected(t);
  const editors = await sessions(t, f.directory, 2);
  const frame = f.figma.createFrame();
  const { target } = await editors[0]('figma_file', {
    action: 'open',
    figmaUrl: urlFor(f, frame),
  });
  const reads = await Promise.all(
    editors.map((call, i) =>
      call('figma_run', {
        target,
        readOnly: true,
        operationId: 'width-read-' + i,
        source: 'return bridge.root.width;',
      }),
    ),
  );
  await Promise.all(
    editors.map((call, i) =>
      call('figma_run', {
        target,
        operationId: 'width-absolute-' + i,
        args: { width: reads[i].job.result.value + 8 },
        source: 'bridge.root.resize(args.width,bridge.root.height);',
      }),
    ),
  );
  assert.equal(frame.width, 108);
  await Promise.all(
    editors.map((call, i) =>
      call('figma_run', {
        target,
        operationId: 'width-relative-' + i,
        source: 'const n=bridge.root;n.resize(n.width+8,n.height);',
      }),
    ),
  );
  assert.equal(frame.width, 124);
});

test('missing, foreign and ambiguous snapshot roots cannot silently fall back to the current page', async (t) => {
  const f = await connected(t);
  const g = await f.addFile('ForeignFile56');
  const snapshots = await Promise.all(
    [f.figma.createFrame(), f.figma.createFrame()].map((node) =>
      f.call('figma_snapshot', {
        resources: [{ kind: 'node', id: node.id, fields: ['name'] }],
      }),
    ),
  );
  const ids = snapshots.map((s) => s.job.id);
  for (const id of [ids[0], 'never-existed']) {
    await assert.rejects(
      g.call('figma_run', {
        operationId: 'foreign-snapshot',
        ifUnchanged: [id],
        source: 'return figma.createFrame();',
      }),
      (error) => {
        const detail = mcp.toolError(error);
        return (
          detail.code === 'FIGMA_SNAPSHOT_UNAVAILABLE' &&
          detail.safeToRetryWithoutCanvasRead === false &&
          detail.phase === 'preflight'
        );
      },
    );
  }
  await assert.rejects(
    f.call('figma_upload_assets', {
      operationId: 'unresolved-parent',
      ifUnchanged: ids,
      assetPaths: { 'sample.png': __filename },
    }),
    /unambiguous snapshot root/,
  );
  assert.equal(f.calls.commits + g.calls.commits, 0);
});

test('the packaged text recipe edits its link and detects a human change while fonts load', async (t) => {
  const f = await connected(t);
  const text = f.figma.createText(),
    other = f.figma.createText();
  text.characters = '原文';
  other.characters = '当前选区';
  f.initial.selection = [other];
  text.getRangeAllFontNames = () => [{ family: 'Inter', style: 'Regular' }];
  const { target } = await mcp.callTool('figma_file', {
    action: 'open',
    figmaUrl: urlFor(f, text),
  });
  const source = await guideExample('text');
  const update = {
    target,
    source,
    args: { characters: '已修改' },
    operationId: 'text-from-guide',
  };
  const result = await mcp.callTool('figma_run', update);
  assert.equal(result.job.result.value.nodeId, text.id);
  assert.equal(text.characters, '已修改');
  assert.equal(other.characters, '当前选区');
  f.figma.loadFontAsync = async () => {
    text.characters = '协作者刚刚改过';
  };
  await assert.rejects(
    mcp.callTool('figma_run', { ...update, operationId: 'text-interrupt' }),
    /Text or parent changed/,
  );
  assert.equal(text.characters, '协作者刚刚改过');
  assert.equal(other.characters, '当前选区');
});

test('one busy file cannot expire a different file’s fresh conditional write', async (t) => {
  const a = await connected(t);
  const b = await a.addFile('BusyFile34');
  const root = a.figma.createFrame();
  const snapshot = await a.call('figma_snapshot', {
    rootId: root.id,
    resources: [{ kind: 'node', id: root.id, fields: ['width'] }],
  });
  for (let i = 0; i < 201; i++) await b.call('figma_inspect', {});
  const edit = await a.call('figma_run', {
    operationId: 'conditional-after-burst',
    ifUnchanged: [snapshot.job.id],
    source: 'bridge.root.resize(121, 100); return bridge.root.id;',
  });
  assert.equal(edit.job.result.value, root.id);
  assert.equal(root.width, 121);
});

test('an exiting submitter, a retry and a partial native edit can be recovered by another session', async (t) => {
  const f = await connected(t);
  const [inspect, edit] = await sessions(t, f.directory, 2);
  const frame = f.figma.createFrame();
  const { target } = await inspect('figma_file', {
    action: 'open',
    figmaUrl: urlFor(f, frame),
  });
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.figma.hold = () => {
    entered.resolve();
    return gate.promise;
  };
  const resize = 'const n=bridge.root; n.resize(n.width+1,n.height);';
  const request = {
    target,
    operationId: 'outlive-submitter',
    source: 'await figma.hold();' + resize + 'return n.width;',
  };
  let disconnect;
  const [leaving] = await sessions(
    {
      after: (fn) => {
        disconnect = fn;
      },
    },
    f.directory,
    1,
  );
  try {
    await leaving('figma_run', { ...request, waitMs: 0 });
    await entered.promise;
    await disconnect();
  } finally {
    gate.resolve();
  }
  const done = await inspect('figma_job', {
    operationId: request.operationId,
    waitMs: 5000,
  });
  assert.equal(done.job.result.value, 101);
  assert.equal((await edit('figma_run', request)).job.result.value, 101);
  assert.equal(frame.width, 101);
  const fault = {
    target,
    operationId: 'stop-after-resize',
    source: resize + 'throw Error("intentional stop");',
  };
  await assert.rejects(edit('figma_run', fault), {
    code: 'OUTCOME_NEEDS_REVIEW',
    phase: 'execution',
  });
  const next = { target, operationId: 'after-inspection', source: resize };
  await assert.rejects(inspect('figma_run', next), {
    code: 'OUTCOME_NEEDS_REVIEW',
    phase: 'preflight',
  });
  const check = (await inspect('figma_inspect', { target })).job.result.value
    .nodes[0];
  assert.equal(check.id, frame.id);
  assert.equal(check.width, 102);
  await inspect('figma_reconcile', {
    operationId: fault.operationId,
    outcome: 'partially_applied',
    note: 'Verified frame ID and width 102 after the interruption.',
  });
  assert.equal((await edit('figma_run', next)).job.status, 'succeeded');
  assert.equal(frame.width, 103);
  assert.equal((await inspect('figma_status', {})).scopedUnresolvedJobCount, 0);
});

test('a stalled editor with 200 pending requests cannot prevent another file from finishing', async (t) => {
  const a = await connected(t),
    b = await a.addFile('SpareFile12');
  const [busy, another, independent] = await sessions(t, a.directory, 3);
  const left = a.figma.createFrame(),
    right = b.figma.createFrame();
  const pin = (f, n) => ({
    clientId: f.clientId,
    fileKey: f.fileKey,
    rootId: n.id,
  });
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers();
  a.figma.hold = () => {
    entered.resolve();
    return gate.promise;
  };
  const increment =
    'const n=bridge.root; n.resize(n.width+1,n.height);return n.width;';
  const queued = (i) => ({
    ...pin(a, left),
    waitMs: 0,
    source: increment,
    operationId: 'saturated-' + i,
  });
  const first = busy('figma_run', {
    ...queued(0),
    waitMs: 10000,
    source: 'await figma.hold();' + increment,
  });
  let last;
  try {
    await Promise.race([
      entered.promise,
      first.then(() => assert.fail('expected a paused editor')),
    ]);
    for (let i = 1; i < 200; i++) {
      last = (await another('figma_run', queued(i))).job;
      assert.equal(last.status, 'queued');
    }
    await assert.rejects(another('figma_run', queued(200)), {
      code: 'FIGMA_QUEUE_FULL',
      phase: 'preflight',
    });
    const result = await independent('figma_run', {
      ...pin(b, right),
      source: increment,
      operationId: 'other-at-capacity',
      waitMs: 3000,
    });
    assert.equal(result.job.result.value, 101);
    assert.equal(left.width, 100);
    assert.equal(right.width, 101);
    assert.equal(
      (await independent('figma_status', { clientId: a.clientId }))
        .scopedUnresolvedJobCount,
      200,
    );
  } finally {
    gate.resolve();
    await first;
  }
  const end = await another('figma_job', {
    operationId: last.id,
    waitMs: 10000,
  });
  assert.equal(end.job.result.value, 300);
  assert.equal(left.width, 300);
  assert.equal(a.calls.commits, 200);
  assert.equal(b.calls.commits, 1);
});
