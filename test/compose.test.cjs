const assert = require('node:assert/strict');
const test = require('node:test');
const { connected } = require('./helpers/connected.cjs');
const mcp = require('../build/plugin/src/host/mcp.cjs');

const source = `
const ticket=await bridge.compose({
 name:'Ticket',layoutMode:'VERTICAL',width:390,height:520,children:[
  {name:'Top',children:[{name:'Logo',type:'RECTANGLE'}]},
  {name:'Body',layoutMode:'VERTICAL',children:[
   {name:'Illustration',type:'ELLIPSE'},
   {name:'Divider',layoutMode:'HORIZONTAL',paddingLeft:args.padding},
   {name:'Details',type:'RECTANGLE'}
  ]},
  {name:'Return',type:'RECTANGLE'}
 ]})
return ticket`;
async function interrupted(t) {
  const f = await connected(t);
  const make = f.figma.createFrame;
  f.figma.createFrame = () => {
    const frame = make();
    Object.defineProperty(frame, 'paddingLeft', {
      set(value) {
        if (value < 0) throw Error('negative padding');
      },
    });
    return frame;
  };
  const operationId = 'compose-original';
  let partial;
  await assert.rejects(
    f.call('figma_run', {
      operationId,
      source,
      rootId: f.initial.id,
      args: { padding: -10 },
    }),
    (e) => {
      partial = e.receipt?.job.result.composition;
      assert.match(e.message, /negative padding/);
      assert.match(mcp.toolError(e).next, /resumeFrom/);
      return true;
    },
  );
  const [root] = f.initial.children;
  const [head, body] = root.children;
  assert.deepEqual(
    body.children.map((n) => n.name),
    ['Illustration'],
  );
  assert.equal(partial.failed.name, 'Divider');
  assert.equal(partial.snapshot.resources[0].id, root.id);
  assert.equal(partial.snapshot.resources[1].id, body.id);
  assert.equal(
    partial.snapshot.resources[1].values.children[0].id,
    body.children[0].id,
  );
  const next = {
    source,
    resumeFrom: operationId,
    operationId: 'compose-continue',
    args: { padding: 16 },
  };
  const original = await mcp.callTool('figma_job', { operationId });
  assert.match(original.next, /resumeFrom/);
  assert.equal(original.job.reconciliation, undefined);
  return { f, root, head, body, next };
}
test('native composition resumes inside a nested frame, preserving live artwork and original IDs', async (t) => {
  const { f, root, head, body, next } = await interrupted(t);
  assert.equal(root.primaryAxisSizingMode, 'FIXED');
  assert.equal(root.counterAxisSizingMode, 'FIXED');
  const illustration = body.children[0],
    before = f.calls.creates;
  illustration.opacity = 0.65;
  const result = await f.call('figma_run', next);
  assert.equal(result.job.result.resumedFrom, next.resumeFrom);
  const original = await mcp.callTool('figma_job', {
    operationId: next.resumeFrom,
  });
  assert.equal(original.next, undefined);
  assert.equal(original.job.reconciliation.outcome, 'partially_applied');
  assert.match(original.job.reconciliation.note, /compose-continue/);
  assert.equal(result.job.result.value.id, root.id);
  assert.equal(f.initial.children.length, 1);
  assert.equal(root.children[0], head);
  assert.equal(root.children[1], body);
  assert.equal(root.children[2].name, 'Return');
  assert.deepEqual(
    body.children.map((n) => n.name),
    ['Illustration', 'Divider', 'Details'],
  );
  assert.equal(body.children[0], illustration);
  assert.equal(illustration.opacity, 0.65);
  assert.equal(f.calls.creates - before, 3);
  assert.equal((await f.call('figma_run', next)).job.id, next.operationId);
  assert.equal(f.calls.creates - before, 3);
  await assert.rejects(
    f.call('figma_run', { ...next, operationId: 'compose-stale' }),
    /Observed Figma data changed/,
  );
  assert.equal(f.calls.creates - before, 3);
});
test('composition receipts bind to one file, parent and observed child order', async (t) => {
  const { f, head, body, next } = await interrupted(t);
  const other = await f.addFile('OtherFile987');
  await assert.rejects(other.call('figma_run', next), /another file/);
  await assert.rejects(
    f.call('figma_run', { ...next, rootId: head.id }),
    /parent/,
  );
  await assert.rejects(
    f.call('figma_run', { ...next, readOnly: true }),
    /write/,
  );
  body.appendChild(f.figma.createFrame());
  const total = f.calls.creates;
  await assert.rejects(
    f.call('figma_run', next),
    (e) => mcp.toolError(e).code === 'FIGMA_WRITE_CONFLICT',
  );
  assert.equal(total, f.calls.creates);
  const original = await mcp.callTool('figma_job', {
    operationId: next.resumeFrom,
  });
  assert.equal(original.job.reconciliation, undefined);
  await assert.rejects(
    f.call('figma_run', {
      source: "return 'unrelated'",
      operationId: 'ordinary',
    }),
    /unresolved outcome/,
  );
});
test('a second interruption records the new last parent and keeps prior work', async (t) => {
  const { f, root, body, next } = await interrupted(t);
  const updated = source.replace(
    "{name:'Return',type:'RECTANGLE'}",
    "{name:'Return',children:[{name:'Icon',type:'ELLIPSE'},{name:'Label',characters:'Go',fontName:args.font}]}",
  );
  await assert.rejects(
    f.call('figma_run', { ...next, source: updated }),
    (e) => {
      const { failed, snapshot } = e.receipt.job.result.composition;
      assert.equal(failed.name, 'Label');
      assert.deepEqual(
        snapshot.resources.map((r) => r.values.name),
        ['Ticket', 'Return'],
      );
      return true;
    },
  );
  const [, , button] = root.children;
  const [icon] = button.children;
  assert.equal(body.children.length, 3);
  assert.equal(icon.name, 'Icon');
  const first = await mcp.callTool('figma_job', {
    operationId: next.resumeFrom,
  });
  assert.equal(first.job.reconciliation.outcome, 'partially_applied');
  const second = await mcp.callTool('figma_job', {
    operationId: next.operationId,
  });
  assert.equal(second.job.reconciliation, undefined);
  assert.equal(second.job.result.resumedFrom, next.resumeFrom);
  const before = f.calls.creates;
  await f.call('figma_run', {
    operationId: 'compose-label',
    resumeFrom: next.operationId,
    source: updated,
    args: { padding: 16, font: { family: 'Inter', style: 'Regular' } },
  });
  assert.equal(f.calls.creates - before, 1);
  assert.equal(button.children[0], icon);
  assert.equal(button.children[1].characters, 'Go');
});
test('a request alone cannot acknowledge a composition that it did not resume', async (t) => {
  const { f, next } = await interrupted(t);
  await assert.rejects(
    f.call('figma_run', { ...next, source: 'return 1' }),
    /requires the corrected/,
  );
  const original = await mcp.callTool('figma_job', {
    operationId: next.resumeFrom,
  });
  assert.equal(original.job.reconciliation, undefined);
  await assert.rejects(
    f.call('figma_run', { ...next, operationId: 'another-resume' }),
    /unresolved outcome/,
  );
});
test('explicit inspection remains authoritative when a partial tree was removed', async (t) => {
  const { f, next, root } = await interrupted(t);
  root.remove();
  await mcp.callTool('figma_reconcile', {
    operationId: next.resumeFrom,
    outcome: 'not_applied',
    note: 'The partial frame was removed.',
  });
  await assert.rejects(f.call('figma_run', next), /interrupted composition/);
});
test('an error outside a completed composition has no resumable tree', async (t) => {
  const f = await connected(t);
  await assert.rejects(
    f.call('figma_run', {
      rootId: f.initial.id,
      operationId: 'compose-follow-up',
      source:
        "await bridge.compose({name:'Page'}); throw Error('post-processing failed')",
    }),
    (e) => {
      assert.equal(e.receipt.job.status, 'outcome_unknown');
      assert.equal(e.receipt.job.result.composition, undefined);
      assert.doesNotMatch(mcp.toolError(e).next, /resumeFrom/);
      return true;
    },
  );
  assert.equal(f.initial.children.length, 1);
  await assert.rejects(
    f.call('figma_run', {
      operationId: 'no-tree-receipt',
      resumeFrom: 'compose-follow-up',
      source,
    }),
    /interrupted composition/,
  );
});
