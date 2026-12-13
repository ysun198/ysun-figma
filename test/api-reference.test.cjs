const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { readAPIReference } = require('../src/host/api-reference.cjs');
const { connected } = require('./helpers/connected.cjs');

test('packaged inspect and system examples find the right page and resolve its resources without a write', async (t) => {
  const { call, figma, calls, initial } = await connected(t);
  const { callTool } = require('../build/plugin/src/host/mcp.cjs');
  async function example(workflow, language) {
    const result = await callTool('figma_api', { workflow });
    return result.workflow.text
      .split('```' + language + '\n')[1]
      .split('\n```')[0];
  }
  const page = figma.createPage();
  page.name = '01 Programme';
  figma.createText().name = 'Title';
  const title = figma.createText();
  title.name = 'Title';
  page.appendChild(title);
  const [pages, layers] = JSON.parse(await example('inspect', 'json'));
  const first = (await call('figma_find_nodes', pages)).job.result.value;
  assert.equal(first.nodes.length, 1);
  assert.equal(first.nodes[0].id, page.id);
  assert.equal(first.nativeReads.loadAsync, undefined);
  const second = await call('figma_find_nodes', {
    ...layers,
    pageId: first.nodes[0].id,
  });
  assert.deepEqual(
    second.job.result.value.nodes.map((n) => n.id),
    [title.id],
  );

  const component = figma.createFrame();
  component.type = 'COMPONENT';
  page.appendChild(component);
  const style = { id: 'S:123,', type: 'PAINT' };
  figma.getLocalPaintStylesAsync = async () => [style];
  const palette = figma.variables.createVariableCollection('Palette');
  const color = figma.variables.createVariable('Accent', palette, 'COLOR');
  const args = {
    componentId: component.id,
    styleId: style.id,
    variableId: color.id,
  };
  const { job } = await call('figma_run', {
    source: await example('system', 'js'),
    args,
    readOnly: true,
  });
  assert.deepEqual(job.result.value, args);
  assert.ok(job.id);
  assert.equal(figma.currentPage, initial);
  assert.equal(calls.commits, 0);
});

test('offline API topics resolve to packaged, readable native guidance', () => {
  const index = readAPIReference();
  assert.match(index.reference.sha256, /^[a-f0-9]{64}$/);
  assert.ok(fs.existsSync(index.reference.path));
  for (const { id, path: file } of index.topics) {
    const topic = readAPIReference({ topic: id });
    assert.equal(topic.text, fs.readFileSync(file, 'utf8'));
    assert.ok(
      path
        .resolve(file)
        .startsWith(path.resolve(__dirname, '../skills') + path.sep),
    );
  }
  assert.throws(() => readAPIReference({ topic: '__proto__' }), /Unknown/);
  assert.throws(
    () => readAPIReference({ topic: 'layout', query: 'FrameNode' }),
    /Choose/,
  );
});

test('API lookup resolves dotted native paths and preserves the actual declaration', () => {
  for (const [query, symbol, owner] of [
    [
      'figma.viewport.scrollAndZoomIntoView',
      'scrollAndZoomIntoView',
      'ViewportAPI',
    ],
    ['setVectorNetworkAsync', 'setVectorNetworkAsync', 'VectorLikeMixin'],
    ['createVideoAsync', 'createVideoAsync', 'PluginAPI'],
  ]) {
    const found = readAPIReference({ query, limit: 1 });
    assert.equal(found.symbol, symbol);
    assert.equal(found.excerpts[0].owner, owner);
    assert.ok(found.excerpts[0].text.includes(symbol));
    assert.ok(found.excerpts[0].startLine <= found.excerpts[0].line);
    assert.ok(found.excerpts[0].line <= found.excerpts[0].endLine);
    assert.match(found.runtimeAvailability, /Not probed/);
  }
});

test('broad API searches are bounded and literal misses do not invent support', () => {
  const broad = readAPIReference({ query: 'layout', limit: 8 });
  assert.ok(broad.totalMatchingLines > broad.excerpts.length);
  assert.ok(broad.excerpts.length <= 8);
  assert.ok(
    broad.excerpts.reduce((n, entry) => n + entry.text.length, 0) <= 12000,
  );
  assert.equal(broad.truncated, true);
  const missing = readAPIReference({ query: '.*ThisSymbolDoesNotExist' });
  assert.equal(missing.totalMatchingLines, 0);
  assert.deepEqual(missing.excerpts, []);
});

test('Widget hook discovery uses its official Widget declarations without changing native lookups', () => {
  const widget = readAPIReference({
    query: 'figma.widget.useSyncedMap',
    limit: 1,
  });
  assert.equal(widget.excerpts[0].owner, 'WidgetAPI');
  assert.match(widget.reference.path, /widget-api\.d\.ts$/);
  const native = readAPIReference({ query: 'WidgetNode', limit: 1 });
  assert.match(native.reference.path, /plugin-api\.d\.ts$/);
  assert.equal(native.excerpts[0].owner, 'WidgetNode');
});

test('Chinese task discovery routes to an actionable guide even without a declaration match', () => {
  for (const [query, topic] of [
    ['多个会话并发编辑同一个文件', 'concurrency'],
    ['多会话同时使用 ysun figma 会怎样', 'concurrency'],
    ['parallel edits across multiple sessions', 'concurrency'],
    ['调整链接里选中的文字', 'text'],
    ['按链接定位目标文件', 'files'],
  ]) {
    const result = readAPIReference({ query });
    assert.equal(result.features[0].topic, topic);
    assert.ok(result.next.includes('figma_api(topic="' + topic + '")'));
    const guide = readAPIReference({ topic });
    assert.ok(
      guide.text.includes(topic === 'text' ? 'loadFonts' : 'figma_file'),
    );
  }
  const edit = readAPIReference({ workflow: 'edit' }).workflow;
  assert.equal(edit.tools[0], 'figma_edit');
  for (const query of ['改文案', '调整宽度', '改透明度', 'change width'])
    assert.equal(
      readAPIReference({ query }).features[0].symbols[0],
      'figma_edit',
    );
  assert.equal(new Set(edit.tools).size, edit.tools.length);
  assert.match(edit.text, /ifUnchanged/);
});
test('exact tool names return the installed contract without irrelevant task matches', async () => {
  const api = require('../src/host/mcp.cjs');
  for (const tool of api.tools) {
    const response = await api.callTool('figma_api', { query: tool.name });
    assert.deepEqual(response.tool, tool);
    assert.equal(response.version, api.version);
    assert.equal(response.next, undefined);
    assert.equal(response.excerpts, undefined);
  }
});
