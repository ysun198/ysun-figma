const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture } = require('./helpers/figma.cjs');
const { summarizeStatus } = require('../src/host/bridge-server.cjs');
test('success and failure receipts disclose dropped logs and truncated messages', async () => {
  const f = fixture(),
    source =
      'console.log("x".repeat(2100)); for(let i=0;i<104;i++) console.log(i);';
  const value = await f.api.executeScript(
    source,
    {},
    {},
    { readOnly: true, commitUndo: false },
  );
  assert.equal(value.logs.length, 100);
  assert.equal(value.logLimits.droppedEntries, 5);
  assert.equal(value.logLimits.truncatedMessages, 1);
  assert.equal(value.logs[0].truncated, true);
  await assert.rejects(
    f.api.executeScript(
      source + 'throw new Error("failed");',
      {},
      {},
      { readOnly: true, commitUndo: false },
    ),
    (error) => error.receipt.logLimits.droppedEntries === 5,
  );
});

test('native scripts await API methods and patch the same node between jobs', async () => {
  const f = fixture();
  f.figma.getNodeByIdAsync = async (id) =>
    f.nodes.find((n) => n.id === id && !n.removed);
  const first = await f.api.executeScript(
    'const n = figma.createFrame(); n.name = args.name; console.log(n); return n;',
    { name: 'First' },
    {},
    { operationId: 'script-create-01' },
  );
  const second = await f.api.executeScript(
    'const n = await figma.getNodeByIdAsync(args.nodeId); n.name = args.name; return n;',
    { nodeId: first.value.id, name: 'Updated' },
  );
  assert.equal(first.value.id, second.value.id);
  assert.equal(second.value.name, 'Updated');
  assert.equal(f.calls.commits, 2);
  assert.equal(first.logs.length, 1);
  assert.equal(first.operationId, 'script-create-01');
});
test('assets and exports preserve exact bytes using the native encoder', async () => {
  const f = fixture(),
    bytes = new Uint8Array([0, 255, 128, 34, 0, 9, 10]);
  const result = await f.api.executeScript(
    'bridge.exportFile("image.png", bridge.assets.image, "image/png"); return bridge.assets.image;',
    {},
    { image: bytes },
    { commitUndo: false },
  );
  assert.deepEqual(Buffer.from(result.exports[0].bytes), Buffer.from(bytes));
  assert.equal(result.value.base64, Buffer.from(bytes).toString('base64'));
  assert.equal(f.calls.commits, 0);
});
test('one job can preview the same frame at two widths and keep both images', async () => {
  const f = fixture();
  const frame = f.figma.createFrame();
  frame.exportAsync = async () => new Uint8Array([frame.width / 10]);
  const first = 'preview-' + frame.id.replace(':', '-') + '.png';
  const capture = await f.api.executeScript(
    `const previews = [];
     for (const width of [350, 390]) {
       bridge.root.resize(width, 520);
       previews.push((await bridge.screenshot(bridge.root)).exportName);
     }
     return previews;`,
    {},
    {},
    { rootId: frame.id },
  );
  assert.deepEqual(Array.from(capture.value), [
    first,
    first.replace('.png', '-2.png'),
  ]);
  assert.deepEqual(
    Array.from(capture.exports, (x) => x.name),
    Array.from(capture.value),
  );
  assert.deepEqual(
    Array.from(capture.exports, (x) => x.bytes[0]),
    [35, 39],
  );
  assert.equal(frame.width, 390);
  assert.equal(f.calls.commits, 1);
  const next = await f.api.executeScript(
    'return (await bridge.screenshot(bridge.root)).exportName;',
    {},
    {},
    { rootId: frame.id, readOnly: true },
  );
  assert.equal(next.value, first);
});
test('generated exports use available filenames and explicit names stay exact', async () => {
  const f = fixture();
  const frame = f.figma.createFrame();
  frame.exportAsync = async () => new Uint8Array([23]);
  const stem = 'render-' + frame.id.replace(':', '-') + '-0';
  const result = await f.api.executeScript(
    `bridge.exportFile(args.name,new Uint8Array([11]));
     const settings={nodeIds:[bridge.root.id],format:'PNG',includeRaw:false,includeVectors:false};
     const a=await bridge.query('downloadAssets',settings);
     const b=await bridge.query('downloadAssets',settings);
     return [a.rendered[0].name,b.rendered[0].name];`,
    { name: stem + '.png' },
    {},
    { rootId: frame.id, readOnly: true },
  );
  assert.deepEqual(Array.from(result.value), [
    stem + '-2.png',
    stem + '-3.png',
  ]);
  assert.deepEqual(
    Array.from(result.exports, (x) => x.name),
    [stem + '.png', ...result.value],
  );
  assert.equal(result.exports[0].bytes[0], 11);
  await assert.rejects(
    f.api.executeScript(
      'for (let i=0;i<2;i++) bridge.exportFile("exact.png",new Uint8Array([i]));',
      {},
      {},
      { readOnly: true },
    ),
    /unique filename/,
  );
});
test('syntax errors cause no writes; a failure after execution reports an uncertain mutation', async () => {
  const f = fixture(),
    creates = f.calls.creates;
  await assert.rejects(
    f.api.executeScript('const n = ; figma.createFrame();'),
    (e) => !e.outcomeUnknown,
  );
  assert.equal(f.calls.creates, creates);
  await assert.rejects(
    f.api.executeScript('figma.createFrame(); throw new Error("after write");'),
    (e) => e.outcomeUnknown && /after write/.test(e.message),
  );
  assert.equal(f.calls.creates, creates + 1);
  assert.equal(f.calls.commits, 0);
});
test('compact status retains unresolved work without loading binary receipts', () => {
  const state = {
    clients: [],
    jobs: [
      {
        id: 'old-unknown',
        status: 'outcome_unknown',
        error: 'receipt missing',
      },
      { id: 'old-running', status: 'running' },
      { id: 'reconciled-unknown', status: 'outcome_unknown', reconciledAt: 1 },
      ...Array.from({ length: 20 }, (_, i) => ({
        id: 'done-' + i,
        status: 'succeeded',
        result: { value: 'large native result' },
      })),
    ],
  };
  const compact = summarizeStatus(state, { scope: 'all' });
  assert.equal(compact.jobCount, 23);
  assert.equal(compact.jobsTruncated, false);
  assert.equal(compact.jobs.length, 2);
  assert.equal(compact.jobs[0].id, 'old-unknown');
  assert.equal(compact.jobs.at(-1).id, 'old-running');
  assert.doesNotMatch(JSON.stringify(compact), /large native result/);
  assert.equal(compact.globalUnresolvedJobCount, 2);
  assert.equal(compact.scopedUnresolvedJobCount, 2);
  const connected = summarizeStatus(state);
  assert.deepEqual(connected.jobs, []);
  assert.equal(connected.scopedUnresolvedJobCount, 0);
  assert.equal(connected.globalUnresolvedJobCount, 2);
});
test('status scopes identities without erasing global counts or guessing same-name files', () => {
  const clients = ['client-first', 'client-other'].map((id, i) => ({
    id,
    connected: true,
    fileKey: i ? 'OtherFile12' : 'FirstFile12',
    fileName: 'Same title',
  }));
  const state = {
    clients,
    jobs: [
      {
        id: 'old-write',
        status: 'outcome_unknown',
        target: { clientId: 'disconnected' },
        error: 'original error',
      },
      {
        id: 'first-write',
        status: 'outcome_unknown',
        target: { clientId: clients[0].id },
      },
      {
        id: 'other-read',
        status: 'running',
        target: { clientId: clients[1].id },
      },
      {
        id: 'reviewed',
        status: 'outcome_unknown',
        target: { clientId: clients[0].id },
        reconciledAt: 1,
      },
    ],
  };
  assert.deepEqual(
    summarizeStatus(state).jobs.map((job) => job.id),
    ['first-write', 'other-read'],
  );
  const value = summarizeStatus(state, { fileKey: 'OtherFile12' });
  assert.deepEqual(
    value.jobs.map((job) => job.id),
    ['other-read'],
  );
  assert.equal(value.clients[0].id, clients[1].id);
  assert.equal(value.jobCounts.outcome_unknown, 3);
  assert.equal(value.globalUnresolvedJobCount, 3);
  assert.equal(value.scopedUnresolvedJobCount, 1);
  assert.deepEqual(value.jobsScope, {
    scope: 'connected',
    clientId: clients[1].id,
  });
  assert.equal(state.jobs[0].error, 'original error');
  assert.equal(state.jobs.length, 4);
  assert.throws(
    () =>
      summarizeStatus(state, {
        clientId: clients[0].id,
        fileKey: 'OtherFile12',
      }),
    /No matching/,
  );
  assert.throws(
    () => summarizeStatus(state, { scope: 'all', clientId: clients[0].id }),
    /choose/,
  );
  assert.throws(() => summarizeStatus(state, { scope: 'invalid' }), /scope/);
});
test('invalid result graphs, filenames and oversize exports fail without hiding execution', async () => {
  const f = fixture();
  for (const source of [
    'const result = {}; result.self = result; return result;',
    'bridge.exportFile("../outside.png", new Uint8Array(1));',
    'bridge.exportFile("huge.png", new Uint8Array(32 * 1024 * 1024 + 1));',
  ])
    await assert.rejects(
      f.api.executeScript(source),
      (e) => e.outcomeUnknown === true,
    );
});

test('a failed cross-page script reports the target page even when the active page stays put', async () => {
  const { api, figma, initial } = fixture();
  const other = figma.createPage(),
    frame = figma.createFrame();
  other.appendChild(frame);
  await assert.rejects(
    api.executeScript(
      "bridge.root.parent.appendChild(figma.createFrame());throw Error('interrupted');",
      {},
      {},
      { rootId: frame.id },
    ),
    (error) => {
      const { before, after } = error.receipt.scene;
      assert.equal(before.pageId, other.id);
      assert.equal(after.pageId, other.id);
      assert.equal(after.activePageId, initial.id);
      assert.equal(after.rootCount, 2);
      assert.equal(before.rootCount, 1);
      assert.equal(after.rootIds[1], other.children[1].id);
      return true;
    },
  );
  assert.equal(figma.currentPage, initial);
});

test('local resource resolution batches each kind once per call and never consults the network for a local hit', async () => {
  const { api, figma } = fixture();
  const collection = figma.variables.createVariableCollection('Core');
  const variable = figma.variables.createVariable(
    'Accent',
    collection,
    'COLOR',
  );
  const style = { id: 'S:body', name: 'Body' };
  const styles = [style];
  let lists = 0;
  figma.getLocalTextStylesAsync = async () => {
    lists++;
    return styles;
  };
  const offline = async () => {
    throw Error('unavailable lookup');
  };
  figma.getStyleByIdAsync = offline;
  figma.variables.getVariableByIdAsync = offline;
  figma.variables.getVariableCollectionByIdAsync = offline;
  const resources = [
    { kind: 'style', id: style.id },
    { kind: 'variable', id: variable.id },
    { kind: 'collection', id: collection.id },
    { kind: 'style', id: style.id },
  ].map((r) => ({ ...r, fields: ['name'] }));
  const run = (source) =>
    api.executeScript(
      source,
      { resources },
      {},
      { readOnly: true, commitUndo: false },
    );
  const answer = await run(
    'return (await bridge.resolve(args.resources)).map(x=>x.name)',
  );
  assert.equal(answer.value.join(','), 'Body,Accent,Core,Body');
  assert.equal(lists, 1);
  const snapshot = await run('return await bridge.observe(args);');
  assert.equal(lists, 2);
  assert.equal(snapshot.value.resources[0].values.name, 'Body');
  styles[0] = { ...style, name: 'Changed' };
  await assert.rejects(
    api.executeScript(
      'throw Error("not reached");',
      {},
      {},
      { observations: [snapshot.value] },
    ),
    (e) =>
      e.outcomeUnknown === false &&
      e.receipt.precondition.conflicts[0].field === 'name',
  );
  assert.equal(lists, 3);
});

test('fallback permits remote resources and ignores retained proxies of deleted variables', async () => {
  const { api, figma } = fixture();
  figma.variables.getVariableByIdAsync = async (id) => ({
    id,
    remote: id === 'remote',
  });
  figma.variables.getVariableCollectionByIdAsync = async (id) => ({
    id,
    remote: false,
  });
  const resources = [
    { kind: 'variable', id: 'remote' },
    { kind: 'variable', id: 'deleted' },
    { kind: 'collection', id: 'removed' },
  ];
  const { value } = await api.executeScript(
    'return (await bridge.resolve(args.resources)).map(x=>x?.id??null);',
    { resources },
    {},
    { readOnly: true, commitUndo: false },
  );
  assert.equal(JSON.stringify(value), '["remote",null,null]');
});

function ticket() {
  const f = fixture();
  const parent = f.figma.createFrame();
  const field = (name, characters) => {
    const node = f.figma.createText();
    parent.appendChild(node);
    return Object.assign(node, {
      name,
      characters,
      getRangeAllFontNames() {
        return [{ family: 'Inter', style: 'Regular' }];
      },
      getStyledTextSegments() {
        return [{ characters: this.characters }];
      },
    });
  };
  const time = field('Time', '16:30'),
    destination = field('Destination', 'Harbour East'),
    gate = field('Platform', 'Pier 3');
  const edit = () =>
    f.api.executeScript(
      `
 return await bridge.setText([
  {parent:bridge.root,name:'Time',from:'16:30',to:'16:45'},
  {parent:bridge.root,name:'Platform',from:'Pier 3',to:'Pier 7'}
 ])
 `,
      {},
      {},
      { rootId: parent.id },
    );
  return { f, parent, time, destination, gate, edit, field };
}
test('scoped fields resolve by role, return native IDs, and load a shared font once', async () => {
  const { f, time, destination, gate, edit } = ticket();
  const { value } = await edit();
  assert.equal(value.applied, true);
  assert.equal(value.values[0].nodeId, time.id);
  assert.equal(value.values[1].nodeId, gate.id);
  assert.deepEqual(
    [time.characters, destination.characters, gate.characters],
    ['16:45', 'Harbour East', 'Pier 7'],
  );
  assert.equal(f.calls.fonts.length, 1);
});
test('a change during font loading prevents the entire group, including a moved old string', async () => {
  const { f, time, destination, gate, edit } = ticket();
  f.figma.loadFontAsync = async () => {
    destination.characters = 'Pier 3';
    gate.characters = 'Pier 4';
  };
  const { value } = await edit();
  assert.equal(value.applied, false);
  assert.equal(value.conflict.actual, 'Pier 4');
  assert.equal(time.characters, '16:30');
  assert.equal(destination.characters, 'Pier 3');
});
test('role collisions, replaced fields and mixed text do not partially change the group', async () => {
  const a = ticket();
  a.field('Platform', 'Pier 3');
  await assert.rejects(a.edit(), /found 2/);
  assert.equal(a.time.characters, '16:30');
  const b = ticket();
  b.f.figma.loadFontAsync = async () => {
    b.gate.remove();
    b.field('Platform', 'Pier 3');
  };
  const { value } = await b.edit();
  assert.equal(value.applied, false);
  assert.equal(b.time.characters, '16:30');
  const c = ticket();
  c.gate.getStyledTextSegments = () => [{}, {}];
  await assert.rejects(c.edit(), /mixed formatting/);
  assert.equal(c.time.characters, '16:30');
});
test('nested layout keeps its local parent while the job root stays fixed', async () => {
  const f = fixture(),
    root = f.figma.createFrame();
  const { value } = await f.api.executeScript(
    `
  const box=bridge.autoLayout("VERTICAL",{name:"Info"})
  const row=bridge.autoLayout("HORIZONTAL",{name:"Status",width:200},box)
  const same=bridge.child(box,"FRAME","Status")
  return [bridge.root.id,same.id===row.id,same.width,row.parent.id===box.id,box.parent.id]`,
    {},
    {},
    { rootId: root.id },
  );
  assert.deepEqual([...value], [root.id, true, 200, true, root.id]);
});
test('reaction transform keeps other triggers and action order, reads back and skips equal writes', async () => {
  const f = fixture(),
    n = f.figma.createFrame();
  const other = { trigger: { type: 'ON_CLICK' }, actions: [{ type: 'BACK' }] };
  const selected = {
    trigger: { type: 'AFTER_TIMEOUT', timeout: 2 },
    actions: [{ type: 'CLOSE' }, { type: 'BACK' }],
  };
  n.reactions = [other, selected];
  let writes = 0;
  n.setReactionsAsync = async (next) => {
    writes++;
    n.reactions = next;
  };
  const update = () =>
    f.api.executeScript(
      `
 return await bridge.updateReaction(bridge.root,{timeout:2,type:'AFTER_TIMEOUT'},
   actions=>actions.map((a,i)=>i===1?{type:'CLOSE'}:a))`,
      {},
      {},
      { rootId: n.id },
    );
  const { value } = await update();
  assert.equal(value.actions.length, 2);
  assert.equal(value.actions[1].type, 'CLOSE');
  assert.equal(n.reactions[0], other);
  await update();
  assert.equal(writes, 1);
  n.reactions.push(selected);
  await assert.rejects(update(), /Ambiguous trigger/);
  assert.equal(writes, 1);
});
test('reaction creation and action changes use native values, with no separately owned IDs', async () => {
  const f = fixture(),
    n = f.figma.createFrame();
  n.reactions = [];
  const run = (edit) =>
    f.api.executeScript(
      "return await bridge.updateReaction(bridge.root,{type:'ON_CLICK'}," +
        edit +
        ')',
      {},
      {},
      { rootId: n.id },
    );
  const { value } = await run(
    "a=>[...a,{type:'NODE',destinationId:'1:100',navigation:'NAVIGATE',transition:null}]",
  );
  assert.equal(value.trigger.type, 'ON_CLICK');
  assert.equal(value.actions[0].destinationId, '1:100');
  const changed = await run("a=>{a[0].destinationId='1:101';return a}");
  assert.equal(changed.value.actions[0].destinationId, '1:101');
  await assert.rejects(run('async a=>a'), /synchronously/);
  assert.equal(n.reactions.length, 1);
});

test('instance fields share one owner lookup per batch, independent of global child reads', async () => {
  const { api, figma } = fixture();
  const page = figma.currentPage,
    instance = figma.createFrame();
  instance.type = 'INSTANCE';
  const first = figma.createText(),
    hidden = figma.createText();
  first.id = 'I' + instance.id + ';4:1';
  hidden.id = 'I' + instance.id + ';4:2;4:3';
  first.characters = 'Depart';
  hidden.characters = 'Secret';
  hidden.visible = false;
  instance.appendChild(first);
  instance.appendChild(hidden);
  let walks = 0;
  instance.findAll = (predicate) => {
    walks++;
    return instance.children.filter(predicate);
  };
  const calls = [],
    real = figma.getNodeByIdAsync.bind(figma);
  figma.getNodeByIdAsync = async (id) => {
    calls.push(id);
    if (id.startsWith('I')) throw Error('global child offline');
    return real(id);
  };
  const args = {
    rootId: instance.id,
    resources: [hidden, instance, first, first].map((n) => ({
      kind: 'node',
      id: n.id,
      fields: [n === instance ? 'children' : 'characters'],
    })),
  };
  const shot = (
    await api.executeScript('return await bridge.observe(args)', args)
  ).value;
  assert.deepEqual(calls, [instance.id]);
  assert.equal(walks, 1);
  assert.equal(shot.resources[0].values.characters, 'Secret');
  assert.deepEqual(
    Array.from(shot.resources, (r) => r.id),
    args.resources.map((r) => r.id),
  );
  hidden.characters = 'Changed';
  await assert.rejects(
    api.executeScript(
      'throw Error("body ran")',
      {},
      {},
      { observations: [shot], rootId: instance.id },
    ),
    (e) => e.receipt.precondition?.conflicts[0]?.id === hidden.id,
  );
  assert.equal(walks, 2);
  assert.deepEqual(calls, [instance.id, instance.id]);
  const edit = await api.executeEdit(first.id, {
    set: { name: 'Updated' },
    expect: { name: first.name },
  });
  assert.equal(edit.value.nodeId, first.id);
  assert.equal(first.name, 'Updated');
  const info = (
    await api.executeScript(
      'return await bridge.query("inspect",{nodeId:args.id})',
      { id: hidden.id },
    )
  ).value;
  assert.equal(info.nodes[0].id, hidden.id);
  assert.equal(info.nativeReads.getNodeByIdAsync.calls, 1);
  assert.equal(figma.currentPage, page);
});

test('an instance prefix is a hint only and misses still use the exact original ID', async () => {
  const { api, figma } = fixture();
  const owner = figma.createFrame(),
    other = figma.createFrame();
  owner.type = 'INSTANCE';
  const alias = 'I' + owner.id + ';5:9';
  other.id = alias;
  const sibling = figma.createFrame();
  sibling.id = 'I' + owner.id + ';5:90';
  owner.findAll = (test) => [sibling].filter(test);
  const args = [alias, 'I' + owner.id + ';5:91', 'opaque'].map((id) => ({
    kind: 'node',
    id,
  }));
  const got = await api.executeScript(
    'return (await bridge.resolve(args)).map(n=>n?.id??null)',
    args,
  );
  assert.deepEqual(Array.from(got.value), [alias, null, null]);
});
