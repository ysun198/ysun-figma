const assert = require('node:assert/strict');
const test = require('node:test');
const { createDesignQueries } = require('../src/figma/design-queries.js');
const { fixture } = require('./helpers/figma.cjs');

function graph() {
  const nodes = new Map(),
    files = [],
    renderSettings = [],
    loads = [];
  const add = (id, type, name, extra = {}) => {
    const node = { id, type, name, ...extra };
    nodes.set(id, node);
    return node;
  };
  const first = add('1:1', 'PAGE', 'First', {
    children: [],
    selection: [],
    loadAsync: async () => loads.push('1:1'),
  });
  const second = add('1:2', 'PAGE', 'Second', {
    children: [],
    selection: [],
    loadAsync: async () => loads.push('1:2'),
  });
  const frame = add('2:1', 'FRAME', 'Panel', {
    width: 8000,
    height: 2000,
    children: [],
    parent: first,
    exportAsync: async (settings) => {
      renderSettings.push(settings);
      return new Uint8Array([137, 80, 78, 71]);
    },
  });
  first.children.push(frame);
  const color = {
    id: 'color',
    name: 'color/accent',
    variableCollectionId: 'theme',
    resolvedType: 'COLOR',
    valuesByMode: { light: { r: 1, g: 0, b: 0 } },
  };
  const alias = {
    id: 'alias',
    name: 'color/action',
    variableCollectionId: 'theme',
    resolvedType: 'COLOR',
    valuesByMode: { light: { type: 'VARIABLE_ALIAS', id: 'color' } },
  };
  const style = {
    id: 'style',
    name: 'Body',
    type: 'TEXT',
    fontName: { family: 'Inter', style: 'Regular' },
    boundVariables: { fontSize: { type: 'VARIABLE_ALIAS', id: 'alias' } },
  };
  const figma = {
    root: { name: 'Fixture', children: [first, second] },
    currentPage: first,
    editorType: 'figma',
    getNodeByIdAsync: async (id) => nodes.get(id),
    getStyleByIdAsync: async () => style,
    variables: {
      getVariableByIdAsync: async (id) =>
        id === 'color' ? color : id === 'alias' ? alias : null,
      getVariableCollectionByIdAsync: async () => ({
        id: 'theme',
        name: 'Theme',
        modes: [{ modeId: 'light', name: 'Light' }],
      }),
      getLocalVariablesAsync: async () => [color, alias],
      getLocalVariableCollectionsAsync: async () => [
        {
          id: 'theme',
          name: 'Theme',
          modes: [{ modeId: 'light', name: 'Light' }],
        },
      ],
    },
    getLocalTextStylesAsync: async () => [style],
  };
  const bridge = {
    documentId: 'document-one',
    documentRevision: 4,
    exportFile: (name, bytes, mimeType) =>
      files.push({ name, bytes, mimeType }),
  };
  return {
    add,
    nodes,
    files,
    renderSettings,
    loads,
    first,
    second,
    frame,
    figma,
    bridge,
    queries: createDesignQueries(figma, bridge),
  };
}
test('page constraints check every node before inspection or export', async () => {
  const f = graph();
  const foreign = f.add('4:1', 'FRAME', 'Panel', { parent: f.second });
  const pageId = f.first.id;
  for (const query of [
    f.queries.inspect,
    f.queries.context,
    f.queries.downloadAssets,
  ]) {
    await assert.rejects(
      query({ pageId, nodeIds: [f.frame.id, foreign.id] }),
      /another page: 4:1/,
    );
    await assert.rejects(
      query({ pageId, nodeId: foreign.id }),
      /another page: 4:1/,
    );
  }
  assert.equal(f.renderSettings.length, 0);
  assert.equal(f.files.length, 0);
  const child = f.add('3:1', 'TEXT', 'Leaf', { parent: f.frame });
  const nodeIds = [child.id, f.frame.id];
  const { nodes } = await f.queries.inspect({ pageId, nodeIds });
  assert.deepEqual(
    nodes.map((n) => n.id),
    nodeIds,
  );
  await f.queries.downloadAssets({ pageId, nodeIds: [f.frame.id] });
  assert.equal(f.files.length, 1);
  assert.deepEqual(f.loads, []);
});

test('vector-only asset discovery does not read disabled text image fills', async () => {
  const f = graph();
  f.frame.children.push(
    f.add('3:1', 'TEXT', 'unrequested images', {
      parent: f.frame,
      getStyledTextSegments() {
        assert.fail('raw image fills were disabled');
      },
    }),
  );
  const result = await f.queries.downloadAssets({
    nodeId: f.frame.id,
    includeRender: false,
    includeRaw: false,
  });
  assert.equal(result.sources.length, 0);
  assert.equal(result.visited, 2);
});
test('component search reports field truncation separately from traversal and returns getter failures', async () => {
  const f = graph(),
    component = f.add('3:1', 'COMPONENT', 'Many properties', {
      componentPropertyDefinitions: Object.fromEntries(
        Array.from({ length: 105 }, (_, i) => [
          'Label' + i,
          { type: 'TEXT', defaultValue: 'text' },
        ]),
      ),
    });
  f.frame.children.push(component);
  const result = await f.queries.components({});
  assert.equal(result.traversalTruncated, false);
  assert.equal(result.truncated, true);
  assert.equal(result.sparse, true);
  assert(result.issues.some((issue) => issue.reason === 'object truncated'));
  Object.defineProperty(component, 'description', {
    get() {
      throw new Error('cloud unavailable');
    },
  });
  const failed = await f.queries.components({});
  assert(failed.issues.some((issue) => issue.field === 'description'));
});
test('design-system component scope follows the declared page default and explicit file traversal', async () => {
  const f = graph();
  for (const page of [f.first, f.second])
    page.children.push(
      f.add(page.id === '1:1' ? '3:1' : '3:2', 'COMPONENT', 'Button', {
        componentPropertyDefinitions: {},
      }),
    );
  const query = { queries: [{ entity: 'component', query: 'Button' }] };
  assert.equal(
    (await f.queries.designSystem(query)).results[0].items.length,
    1,
  );
  assert.equal(
    (await f.queries.designSystem({ ...query, scope: 'file' })).results[0].items
      .length,
    2,
  );
});

test('context resolves run-level styles and variable aliases and obtains a bounded preview', async () => {
  const f = graph();
  const text = f.add('3:1', 'TEXT', 'Mixed', {
    characters: 'Hello',
    fills: Symbol('mixed'),
    getStyledTextSegments: () => [
      {
        characters: 'Hello',
        textStyleId: 'style',
        fills: [{ type: 'IMAGE', imageHash: 'original' }],
      },
    ],
  });
  f.frame.children.push(text);
  const value = await f.queries.context({ nodeId: f.frame.id });
  assert.equal(value.resources.styles[0].id, 'style');
  assert.deepEqual(
    value.resources.variables.map((v) => v.id),
    ['alias', 'color'],
  );
  assert.equal(value.resources.collections[0].id, 'theme');
  assert.deepEqual(value.assets, [{ imageHash: 'original', nodeIds: ['3:1'] }]);
  assert.equal(value.preview.settings.constraint.value, 0.2);
  assert.equal(value.sparse, false);
  assert.equal(f.figma.currentPage, f.first);
  assert.deepEqual(f.first.selection, []);
});
test('context retains native grid structure, text paths, wrapping and nested effect bindings for handoff', async () => {
  const f = graph();
  Object.assign(f.frame, {
    layoutMode: 'GRID',
    gridColumnCount: 2,
    gridRowCount: 1,
    gridColumnGap: 12,
    gridRowGap: 8,
    gridColumnSizes: [
      { type: 'FIXED', value: 160 },
      { type: 'FLEX', value: 1 },
    ],
    gridRowSizes: [{ type: 'HUG' }],
    gridAutoTracks: 'ROWS',
    gridStyleId: 'guides',
    effects: [
      {
        type: 'DROP_SHADOW',
        boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'alias' } },
      },
    ],
  });
  const text = f.add('3:1', 'TEXT_PATH', 'Curved', {
    parent: f.frame,
    characters: 'Curved text',
    textWrapStyle: 'BALANCE',
    textPathStartData: { segment: 0, position: 0.25 },
    gridColumnAnchorIndex: 0,
    gridRowAnchorIndex: 0,
    gridColumnSpan: 2,
    gridRowSpan: 1,
    gridChildHorizontalAlign: 'CENTER',
    getStyledTextSegments: () => [
      {
        start: 0,
        end: 11,
        characters: 'Curved text',
        fontName: {
          family: 'Variable',
          style: 'Regular',
          variationSettings: { wght: 550 },
        },
      },
    ],
  });
  f.frame.children = [text];
  const guides = [
    {
      pattern: 'GRID',
      sectionSize: 8,
      visible: true,
      color: { r: 0, g: 0, b: 1, a: 0.1 },
    },
  ];
  f.figma.getStyleByIdAsync = async (id) => ({
    id,
    type: 'GRID',
    layoutGrids: guides,
  });
  const value = await f.queries.context({
    nodeId: f.frame.id,
    includeScreenshot: false,
  });
  const root = value.nodes[0],
    child = root.children[0];
  assert.equal(root.gridColumnCount, 2);
  assert.equal(root.gridAutoTracks, 'ROWS');
  assert.deepEqual(root.gridColumnSizes, f.frame.gridColumnSizes);
  assert.equal(child.gridColumnSpan, 2);
  assert.equal(child.textWrapStyle, 'BALANCE');
  assert.deepEqual(child.textPathStartData, { segment: 0, position: 0.25 });
  assert.equal(child.textSegments[0].fontName.variationSettings.wght, 550);
  assert.deepEqual(value.resources.styles[0].layoutGrids, guides);
  assert.deepEqual(
    value.resources.variables.map((v) => v.id),
    ['alias', 'color'],
  );
  assert.equal(value.sparse, false);
});
test('design-system style results retain the already projected grid, wrapping and binding fields', async () => {
  const f = graph();
  const grids = [{ pattern: 'GRID', sectionSize: 8 }];
  const bindings = { fontSize: { type: 'VARIABLE_ALIAS', id: 'size' } };
  f.figma.getLocalGridStylesAsync = async () => [
    { id: 'guides', name: 'QA / Guides', layoutGrids: grids },
  ];
  f.figma.getLocalTextStylesAsync = async () => [
    {
      id: 'body',
      name: 'QA / Body',
      textWrapStyle: 'BALANCE',
      boundVariables: bindings,
    },
  ];
  const value = await f.queries.designSystem({
    queries: [{ entity: 'style', query: 'QA /', limit: 10 }],
  });
  assert.deepEqual(
    value.results[0].items.find((s) => s.kind === 'GRID').layoutGrids,
    grids,
  );
  const text = value.results[0].items.find((s) => s.kind === 'TEXT');
  assert.equal(text.textWrapStyle, 'BALANCE');
  assert.deepEqual(text.boundVariables, bindings);
  assert.equal(value.sparse, false);
});
test('FigJam context reads editable table cells and code within the shared node budget', async () => {
  const f = graph();
  const table = f.add('3:1', 'TABLE', 'Results', {
    parent: f.frame,
    numRows: 2,
    numColumns: 2,
    cellAt: (row, column) => ({
      width: 160,
      height: 60,
      text: {
        characters: 'R' + row + 'C' + column,
        fontName: { family: 'Inter', style: 'Regular' },
      },
    }),
  });
  const code = f.add('3:2', 'CODE_BLOCK', 'Editable code', {
    parent: f.frame,
    code: 'const route = "MCP";',
    codeLanguage: 'TYPESCRIPT',
  });
  f.frame.children = [table, code];
  const args = {
    nodeId: f.frame.id,
    includeCSS: false,
    includeScreenshot: false,
    resolveReferences: false,
  };
  const full = await f.queries.context({ ...args, maxNodes: 20 });
  assert.equal(full.nodes[0].children[0].table.rows, 2);
  assert.equal(
    full.nodes[0].children[0].table.cells[3].text.characters,
    'R1C1',
  );
  assert.equal(full.nodes[0].children[1].code, code.code);
  assert.equal(full.nodes[0].children[1].codeLanguage, 'TYPESCRIPT');
  assert.equal(full.sparse, false);
  const bounded = await f.queries.context({ ...args, maxNodes: 4 });
  assert.equal(bounded.nodes[0].children[0].table.cells.length, 2);
  assert.equal(bounded.nodes[0].children[0].table.truncated, true);
  assert.equal(bounded.truncated, true);
  const original = table.cellAt;
  table.cellAt = (row, column) => {
    if (row === 1 && column === 0) throw new Error('cell unavailable');
    return original(row, column);
  };
  const sparse = await f.queries.context({ ...args, maxNodes: 20 });
  assert.equal(sparse.nodes[0].children[0].table.cells[2].unavailable, true);
  assert(
    sparse.issues.some(
      (i) => i.nodeId === table.id && i.field === 'table.cells[1,0]',
    ),
  );
});
test('local style references resolve from native local lists without cloud-dependent ID lookups', async () => {
  const f = graph();
  f.frame.textStyleId = 'style';
  f.figma.getStyleByIdAsync = () =>
    assert.fail('local styles must not use a cloud-dependent ID lookup');
  const value = await f.queries.context({
    nodeId: f.frame.id,
    includeCSS: false,
    includeScreenshot: false,
  });
  assert.equal(value.resources.styles[0].id, 'style');
  assert.equal(value.nativeReads.getStyleByIdAsync, undefined);
  assert.equal(value.nativeReads.getLocalTextStylesAsync.calls, 1);
  assert.equal(value.sparse, false);
});
test(
  'a stalled optional CSS read returns native geometry and an explicit timeout instead of holding the file indefinitely',
  { timeout: 8000 },
  async () => {
    const f = graph();
    f.frame.getCSSAsync = () => new Promise(() => {});
    const value = await f.queries.context({
      nodeId: f.frame.id,
      includeCSS: true,
      includeScreenshot: false,
      resolveReferences: false,
    });
    assert.equal(value.nodes[0].width, 8000);
    assert.equal(value.nodes[0].css, undefined);
    assert.equal(value.sparse, true);
    assert(
      value.issues.some(
        (i) =>
          i.nodeId === f.frame.id &&
          i.field === 'css' &&
          /getCSSAsync timed out/.test(i.error),
      ),
    );
    assert(value.nativeReads.getCSSAsync.elapsedMs >= 1900);
  },
);
test('context captures the bounded native tree before optional component and CSS reads', async () => {
  const f = graph();
  const hidden = f.add('I5:92;1:139', 'TEXT', 'Open', {
    visible: false,
    characters: '↗',
  });
  const main = f.add('1:133', 'COMPONENT', 'Event', {
    children: [{ id: '1:139' }],
  });
  const event = f.add('5:92', 'INSTANCE', 'Event', {
    children: [hidden],
    overrides: [{ id: hidden.id, overriddenFields: ['characters'] }],
    getMainComponentAsync: async () => {
      event.children = [];
      return main;
    },
  });
  f.frame.children = [event];
  f.frame.getCSSAsync = async () => {
    hidden.characters = 'changed';
    return { display: 'flex' };
  };
  const value = await f.queries.context({
    nodeId: f.frame.id,
    includeScreenshot: false,
  });
  const instance = value.nodes[0].children[0];
  assert.equal(value.visited, 3);
  assert.equal(instance.children[0].characters, '↗');
  assert.equal(instance.children[0].visible, false);
  assert.deepEqual(instance.overrides, event.overrides);
  assert.equal(instance.component.id, main.id);
  assert.equal(value.nodes[0].css.display, 'flex');
  assert.equal(value.sparse, false);
});
test('each CSS read restores native instance traversal even when the reported flag never changes', async () => {
  const f = graph();
  let reported = false,
    filtered = false;
  Object.defineProperty(f.figma, 'skipInvisibleInstanceChildren', {
    get: () => reported,
    set(value) {
      filtered = reported = value;
    },
  });
  const hidden = f.add('I5:92;1:139', 'TEXT', 'Open', {
    visible: false,
    getCSSAsync: async () => {
      if (filtered) throw new Error('sublayer does not exist');
      return { color: 'black' };
    },
  });
  f.frame.children = [hidden];
  f.frame.getCSSAsync = async () => {
    filtered = true;
    return {};
  };
  const options = { nodeId: f.frame.id, includeScreenshot: false };
  const context = await f.queries.context(options);
  assert.deepEqual(context.nodes[0].children[0].css, { color: 'black' });
  assert.equal(context.sparse, false);
  assert.equal(context.nativeReads.getCSSAsync.calls, 2);
  assert.equal(filtered, false);
  f.figma.skipInvisibleInstanceChildren = true;
  f.frame.getCSSAsync = async () => {
    filtered = false;
    throw new Error('CSS unavailable');
  };
  const sparse = await f.queries.context({ ...options, depth: 0 });
  assert.equal(sparse.issues[0].field, 'css');
  assert.equal(filtered, true);
  assert.equal(reported, true);
});
test('an incomplete instance reports its own direct count and the main count without inventing children', async () => {
  const f = graph();
  const main = f.add('1:133', 'COMPONENT', 'Event', {
    children: ['Time', 'Accent', 'Description', 'Open'].map((name, i) => ({
      name,
      id: '1:' + (134 + i),
      visible: i !== 3,
    })),
  });
  const event = f.add('5:92', 'INSTANCE', 'Event', {
    children: main.children
      .slice(0, 3)
      .map((child) => ({ ...child, id: 'I5:92;' + child.id, type: 'TEXT' })),
    getMainComponentAsync: async () => main,
  });
  const options = {
    nodeId: event.id,
    includeScreenshot: false,
    includeCSS: false,
  };
  const value = await f.queries.context(options);
  assert.equal(value.truncated, false);
  assert.equal(value.sparse, true);
  assert.equal(value.nodes[0].childCount, 3);
  assert.equal(value.nodes[0].children.length, 3);
  assert.equal(value.nodes[0].component.id, main.id);
  assert.equal(value.issues[0].field, 'children');
  assert.equal(value.issues[0].nodeId, event.id);
  assert.equal(value.issues[0].instanceChildCount, 3);
  assert.equal(value.issues[0].mainChildCount, 4);
  assert.equal(value.nativeReads.getMainComponentAsync.calls, 1);
  event.children.push({
    id: 'I5:92;1:139',
    type: 'TEXT',
    name: 'Open',
    visible: false,
  });
  assert.equal((await f.queries.context(options)).sparse, false);
  const limited = await f.queries.context({ ...options, maxNodes: 2 });
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.issues, []);
  assert.deepEqual(f.loads, []);
});
test('component discovery reads variant properties on their owner, avoiding an invalid variant getter', async () => {
  const f = graph(),
    set = f.add('3:1', 'COMPONENT_SET', 'Button', {
      key: 'set-key',
      componentPropertyDefinitions: {
        State: { type: 'VARIANT', defaultValue: 'Default' },
      },
    });
  const variant = f.add('3:2', 'COMPONENT', 'State=Default', {
    parent: set,
    key: 'variant-key',
  });
  Object.defineProperty(variant, 'componentPropertyDefinitions', {
    get() {
      throw new Error('not on variants');
    },
  });
  const instance = f.add('3:3', 'INSTANCE', 'Button instance', {
    getMainComponentAsync: async () => variant,
  });
  f.frame.children.push(variant, instance);
  const value = await f.queries.context({
    nodeId: f.frame.id,
    includeScreenshot: false,
  });
  assert.equal(value.issues.length, 0);
  for (const child of value.nodes[0].children)
    assert.equal(child.component.propertyOwner.id, set.id);
  assert.equal(
    value.nodes[0].children[1].component.propertyOwner
      .componentPropertyDefinitions.State.type,
    'VARIANT',
  );
});
test('editor context preserves diagram relationships and slide transitions without implicit non-Design CSS calls', async () => {
  const f = graph();
  f.figma.editorType = 'figjam';
  const shape = f.add('3:1', 'SHAPE_WITH_TEXT', 'Step', {
    shapeType: 'ROUNDED_RECTANGLE',
    text: {
      characters: 'Read',
      fontName: { family: 'Inter', style: 'Medium' },
      getStyledTextSegments: () => [
        { characters: 'Read', textStyleId: 'style' },
      ],
    },
    getCSSAsync: async () => {
      throw new Error('unable to generate code');
    },
  });
  const connector = f.add('3:2', 'CONNECTOR', 'Link', {
    connectorLineType: 'ELBOWED',
    connectorStart: { endpointNodeId: '3:1', magnet: 'RIGHT' },
    connectorEnd: { endpointNodeId: '3:4', magnet: 'LEFT' },
  });
  const slide = f.add('3:4', 'SLIDE', 'Slide', {
    isSkippedSlide: false,
    getSlideTransition: () => ({ style: 'DISSOLVE', duration: 0.4 }),
  });
  f.frame.children.push(shape, connector, slide);
  const result = await f.queries.context({
    nodeId: f.frame.id,
    includeScreenshot: false,
  });
  assert.equal(result.sparse, false);
  assert.equal(result.nodes[0].children[0].shapeType, 'ROUNDED_RECTANGLE');
  assert.equal(result.resources.styles[0].id, 'style');
  assert.equal(result.nodes[0].children[1].connectorEnd.endpointNodeId, '3:4');
  assert.equal(result.nodes[0].children[2].slideTransition.duration, 0.4);
  const explicit = await f.queries.context({
    nodeId: shape.id,
    includeCSS: true,
    includeScreenshot: false,
  });
  assert(explicit.issues.some((issue) => issue.field === 'css'));
});
test('file-wide cursor covers both pages exactly once and expires on a document or query change', async () => {
  const f = graph();
  f.second.children.push(
    f.add('3:1', 'TEXT', 'Other title', { parent: f.second }),
  );
  let cursor,
    ids = [];
  do {
    const result = await f.queries.findNodes({
      scope: 'file',
      limit: 1,
      cursor,
    });
    ids.push(...result.nodes.map((n) => n.id));
    cursor = result.cursor;
  } while (cursor);
  assert.deepEqual(ids, ['1:1', '2:1', '1:2', '3:1']);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(f.figma.currentPage, f.first);
  assert.deepEqual(f.first.selection, []);
  const start = await f.queries.findNodes({ scope: 'file', limit: 1 });
  await assert.rejects(
    f.queries.findNodes({
      scope: 'file',
      query: 'different',
      cursor: start.cursor,
    }),
    /expired/,
  );
  f.bridge.documentRevision++;
  await assert.rejects(
    f.queries.findNodes({ scope: 'file', cursor: start.cursor }),
    /expired/,
  );
});
test('stale slot children retain sparse evidence without breaking context siblings or cursor continuation', async () => {
  const f = graph();
  const first = f.add('9:1', 'TEXT', 'QA First', { parent: f.frame });
  const ghost = f.add('9:2', 'FRAME', 'Ghost', { parent: f.frame });
  const last = f.add('9:3', 'TEXT', 'QA Last', { parent: f.frame });
  Object.defineProperty(ghost, 'name', {
    get() {
      throw new Error('native slot child does not exist');
    },
  });
  Object.defineProperty(ghost, 'children', {
    get() {
      throw new Error('native slot children unavailable');
    },
  });
  f.frame.children = [first, ghost, last];
  const args = { rootId: f.frame.id, query: 'QA', limit: 1 };
  const page = await f.queries.findNodes(args);
  assert.deepEqual(
    page.nodes.map((n) => n.id),
    [first.id],
  );
  const next = await f.queries.findNodes({ ...args, cursor: page.cursor });
  assert.deepEqual(
    next.nodes.map((n) => n.id),
    [last.id],
  );
  assert.equal(next.cursor, null);
  assert.equal(next.sparse, true);
  assert(next.issues.some((i) => i.nodeId === ghost.id && i.field === 'name'));
  assert(
    next.issues.some((i) => i.nodeId === ghost.id && i.field === 'traversal'),
  );
  const context = await f.queries.context({
    nodeId: f.frame.id,
    depth: 2,
    includeCSS: false,
    includeScreenshot: false,
    resolveReferences: false,
  });
  assert.deepEqual(
    context.nodes[0].children.map((n) => n.id),
    [first.id, ghost.id, last.id],
  );
  assert.equal(context.nodes[0].children[1].unavailable, true);
  assert.equal(context.sparse, true);
  assert(
    context.issues.some(
      (i) => i.nodeId === ghost.id && /does not exist/.test(i.error),
    ),
  );
});
test('immutable native errors retain their message and query diagnostics', async () => {
  const f = graph();
  const nativeError = Object.freeze(
    new Error('native cloud connection failed'),
  );
  f.figma.getNodeByIdAsync = async () => {
    throw nativeError;
  };
  await assert.rejects(f.queries.findNodes({ rootId: f.frame.id }), (error) => {
    assert.notEqual(error, nativeError);
    assert.equal(error.message, nativeError.message);
    assert.equal(error.queryDiagnostics.nativeReads.getNodeByIdAsync.calls, 1);
    assert.equal(Object.hasOwn(nativeError, 'queryDiagnostics'), false);
    return true;
  });
});
test('wide tree continuation resolves its parent once and keeps a constant-size cursor', async () => {
  const f = graph();
  const children = Array.from({ length: 10000 }, (_, i) =>
    f.add('3:' + i, 'RECTANGLE', 'Stress ' + i, { parent: f.frame }),
  );
  let childReads = 0;
  const lookups = [];
  Object.defineProperty(f.frame, 'children', {
    get() {
      childReads++;
      return children.slice();
    },
  });
  f.figma.getNodeByIdAsync = async (id) => {
    lookups.push(id);
    return f.nodes.get(id);
  };
  const args = { rootId: f.frame.id, types: ['RECTANGLE'], limit: 500 };
  const first = await f.queries.findNodes(args);
  assert.equal(first.nodes.length, 500);
  assert.equal(childReads, 1);
  assert(first.cursor);
  lookups.length = 0;
  const next = await f.queries.findNodes({ ...args, cursor: first.cursor });
  assert.equal(next.nodes.length, 500);
  assert(lookups.length <= 2, 'root resolution and a single parent lookup');
  assert(first.cursor.length < 500);
  assert.equal(next.nodes[0].id, children[500].id);
  assert.equal(next.nodes.at(-1).id, children[999].id);
  assert.equal(childReads, 2, 'one native child array per page of results');
  await assert.rejects(
    f.queries.findNodes({
      ...args,
      cursor: JSON.stringify({ ...JSON.parse(first.cursor), pending: [null] }),
    }),
    /expired/,
  );
  childReads = 0;
  const context = await f.queries.context({
    nodeId: f.frame.id,
    depth: 1,
    maxNodes: 6,
    includeScreenshot: false,
    includeCSS: false,
    resolveReferences: false,
  });
  assert.equal(childReads, 1);
  assert.equal(context.nodes[0].childCount, children.length);
  assert.equal(context.nodes[0].children.length, 5);
  assert(context.sparse);
});
test('truncated context, unavailable reference and failed preview remain visibly incomplete', async () => {
  const f = graph();
  f.frame.fills = [
    {
      type: 'SOLID',
      boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'missing' } },
    },
  ];
  f.frame.exportAsync = async () => {
    throw new Error('export unavailable');
  };
  const value = await f.queries.context({ nodeId: f.frame.id });
  assert.equal(value.sparse, true);
  assert.equal(value.preview, null);
  assert(value.issues.some((issue) => issue.field === 'variable'));
  assert(value.issues.some((issue) => issue.field === 'preview'));
  f.frame.name = 'x'.repeat(9000);
  // Native names remain identities; actual projected text/arrays carry truncation information.
  f.frame.characters = 'x'.repeat(9000);
  const text = await f.queries.context({
    nodeId: f.frame.id,
    includeScreenshot: false,
  });
  assert.equal(text.nodes[0].characters.length, 8192);
  assert(text.issues.some((issue) => issue.field === 'serialization'));
});
test('local reference resolution uses native file values without cloud-dependent ID lookups', async () => {
  const f = graph();
  f.frame.boundVariables = { color: { type: 'VARIABLE_ALIAS', id: 'alias' } };
  f.figma.variables.getVariableByIdAsync = async () =>
    assert.fail('local variables must not use cloud lookup');
  f.figma.variables.getVariableCollectionByIdAsync = async () =>
    assert.fail('local collections must not use cloud lookup');
  const result = await f.queries.context({
    nodeId: f.frame.id,
    includeScreenshot: false,
  });
  assert.equal(result.sparse, false);
  assert.deepEqual(result.resources.variables.map((v) => v.id).sort(), [
    'alias',
    'color',
  ]);
  assert.equal(result.resources.collections[0].name, 'Theme');
  assert.equal(result.nativeReads.getLocalVariablesAsync.calls, 1);
  assert.equal(result.nativeReads.getVariableByIdAsync, undefined);
});
test('references outside the local index still use exact native lookups', async () => {
  const f = graph(),
    lookups = [];
  f.frame.boundVariables = {
    color: { type: 'VARIABLE_ALIAS', id: 'remote-variable' },
  };
  f.figma.variables.getVariableByIdAsync = async (id) => {
    lookups.push(id);
    return {
      id,
      remote: true,
      variableCollectionId: 'remote-collection',
      valuesByMode: { light: { type: 'VARIABLE_ALIAS', id: 'color' } },
    };
  };
  const result = await f.queries.context({
    nodeId: f.frame.id,
    includeScreenshot: false,
  });
  assert.equal(result.sparse, false);
  assert.deepEqual(lookups, ['remote-variable']);
  assert.equal(
    result.resources.variables.find((v) => v.id === 'remote-variable').remote,
    true,
  );
  assert(result.resources.variables.some((v) => v.id === 'color'));
  assert.equal(result.nativeReads.getVariableByIdAsync.calls, 1);
});
test('asset downloads preserve explicit native settings and deduplicate original bytes across nodes', async () => {
  const f = graph(),
    source = new Uint8Array([137, 80, 78, 71, 0, 255]),
    other = f.add('3:1', 'RECTANGLE', 'Image', {
      fills: [{ type: 'IMAGE', imageHash: 'same' }],
    });
  f.frame.fills = [{ type: 'IMAGE', imageHash: 'same' }];
  f.frame.children.push(other);
  f.frame.exportSettings = [
    { format: 'SVG', svgOutlineText: false, suffix: '-editable' },
  ];
  f.figma.getImageByHash = () => ({ getBytesAsync: async () => source });
  const value = await f.queries.downloadAssets({ nodeId: f.frame.id });
  assert.equal(value.sources.length, 1);
  assert.equal(value.rawImagesTruncated, false);
  assert.deepEqual(f.renderSettings[0], f.frame.exportSettings[0]);
  assert.deepEqual(f.files[1].bytes, source);
  assert.equal(value.nativeReads.exportAsync.calls, 1);
  assert.equal(value.nativeReads.getBytesAsync.calls, 1);
  assert.equal(value.nativeReads.getBytesAsync.slowestTarget, 'same');
  f.figma.getImageByHash = () => ({
    getBytesAsync: async () => {
      throw new Error('native source unavailable');
    },
  });
  await assert.rejects(
    f.queries.downloadAssets({ nodeId: f.frame.id, includeRender: false }),
    (error) =>
      error.message === 'native source unavailable' &&
      error.queryDiagnostics.nativeReads.getBytesAsync.calls === 1 &&
      error.queryDiagnostics.nativeReads.getBytesAsync.slowestTarget === 'same',
  );
  delete f.frame.exportSettings;
  await f.queries.downloadAssets({ nodeId: f.frame.id, includeRaw: false });
  assert.equal(f.renderSettings[1].constraint.value, 4096 / 8000);
});
test('single and batch raster exports use the requested scale unless explicitly bounded', async () => {
  const f = graph(),
    nodeId = f.frame.id;
  f.frame.exportSettings = [{ format: 'SVG' }];
  for (const method of ['exportNode', 'downloadAssets']) {
    for (const format of ['PNG', 'JPG']) {
      for (const scale of [1, 2]) {
        const args = { nodeId, format, scale };
        await f.queries[method](args);
        assert.deepEqual(f.renderSettings.at(-1), {
          format,
          constraint: { type: 'SCALE', value: scale },
        });
        await f.queries[method]({ ...args, maxDimension: 4096 });
        assert.equal(f.renderSettings.at(-1).constraint.value, 4096 / 8000);
      }
    }
  }
  await f.queries.exportNode({ nodeId });
  assert.equal(f.renderSettings.at(-1).constraint.value, 1600 / 8000);
  await f.queries.screenshot({ nodeId, scale: 2 });
  assert.equal(f.renderSettings.at(-1).constraint.value, 1600 / 8000);
});
test('explicit render overrides native settings and vector subtrees export without boolean-child duplication', async () => {
  const f = graph(),
    boolean = f.add('4:1', 'BOOLEAN_OPERATION', 'Union', {
      parent: f.frame,
      children: [],
      exportAsync: async () => new Uint8Array([60, 115, 118, 103]),
    });
  const path = f.add('4:2', 'VECTOR', 'Path', {
    parent: boolean,
    exportAsync: async () => {
      throw new Error('should not export separately');
    },
  });
  boolean.children.push(path);
  f.frame.children.push(boolean);
  f.frame.exportSettings = [{ format: 'SVG' }];
  const result = await f.queries.downloadAssets({
    nodeId: f.frame.id,
    format: 'PNG',
    scale: 0.1,
    includeRaw: false,
  });
  assert.equal(f.renderSettings[0].format, 'PNG');
  assert.equal(f.renderSettings[0].constraint.value, 0.1);
  assert.equal(result.vectorAssets.length, 1);
  assert.equal(result.vectorAssets[0].nodeId, boolean.id);
  assert.equal(result.vectorsTruncated, false);
  assert.equal(result.nativeReads.exportAsync.calls, 2);
});
test('design-system search discloses unavailable enabled libraries and constrains cursor continuation', async () => {
  const f = graph();
  f.figma.teamLibrary = {
    getAvailableLibraryVariableCollectionsAsync: async () => {
      throw new Error('not enabled');
    },
  };
  const value = await f.queries.designSystem({
    rootId: f.frame.id,
    includeLibraries: true,
    queries: [
      { entity: 'variable', query: 'action' },
      { entity: 'style', query: 'Body' },
    ],
  });
  assert.equal(value.results[0].items[0].id, 'alias');
  assert.equal(value.results[1].items[0].id, 'style');
  assert.match(value.scope, /enabled variable libraries/);
  assert.match(value.issues[0].error, /not enabled/);
  assert.equal(value.nativeReads.getLocalVariablesAsync.calls, 1);
  assert.equal(value.nativeReads.getLocalTextStylesAsync.calls, 1);
  assert.equal(
    value.nativeReads.getAvailableLibraryVariableCollectionsAsync.calls,
    1,
  );
  await assert.rejects(
    f.queries.designSystem({
      cursor: '{}',
      queries: [{ entity: 'style', query: '' }],
    }),
    /original component query/,
  );
});
test('motion projects loaded handles without resolving instance sublayers or component metadata', async () => {
  const f = graph();
  const child = f.add('I3:1;4:1', 'TEXT', 'Instance text', {
    manualKeyframeTracks: { OPACITY: { keyframes: [{ timelinePosition: 0 }] } },
  });
  const instance = f.add('3:1', 'INSTANCE', 'Button', {
    children: [child],
    getMainComponentAsync: async () =>
      assert.fail('unrequested component metadata'),
  });
  f.frame.children.push(instance);
  const resolved = [];
  f.figma.getNodeByIdAsync = async (id) => {
    resolved.push(id);
    assert.equal(id, f.frame.id, 'only the root requires ID resolution');
    return f.frame;
  };
  f.figma.motion = { figmaAnimationStyles: () => [] };
  const result = await f.queries.motion({ nodeId: f.frame.id });
  assert.deepEqual(resolved, [f.frame.id]);
  assert.deepEqual(
    result.nodes.map((node) => node.id),
    [child.id],
  );
  assert.deepEqual(
    result.nodes[0].manualKeyframeTracks,
    child.manualKeyframeTracks,
  );
  assert.equal(result.sparse, false);
});
test('motion reads actual typed tracks and checks video frame/fps requirements before export', async () => {
  const f = graph();
  f.frame.manualKeyframeTracks = [
    {
      property: 'opacity',
      keyframes: [
        { time: 0, value: 0 },
        { time: 1, value: 1 },
      ],
    },
  ];
  f.figma.motion = {
    figmaAnimationStyles: () => [{ id: 'native', name: 'Fade' }],
  };
  const value = await f.queries.motion({ nodeId: f.frame.id });
  assert.deepEqual(
    value.nodes[0].manualKeyframeTracks,
    f.frame.manualKeyframeTracks,
  );
  await assert.rejects(
    f.queries.exportNode({ nodeId: f.frame.id, format: 'MP4', fps: 8 }),
    /fps/,
  );
  await f.queries.exportNode({
    nodeId: f.frame.id,
    format: 'MP4',
    fps: 24,
    maxDimension: 640,
  });
  assert.deepEqual(f.renderSettings[0], {
    format: 'MP4',
    fps: 24,
    constraint: { type: 'WIDTH', value: 640 },
    quality: 'MEDIUM',
  });
  f.frame.parent = { type: 'FRAME' };
  await assert.rejects(
    f.queries.exportNode({ nodeId: f.frame.id, format: 'MP4' }),
    /top-level/,
  );
});
test('asset imports preflight editor capability and never create nodes for unsupported FigJam image APIs', async () => {
  const f = graph();
  f.figma.editorType = 'figjam';
  f.bridge.assets = { 'image.png': new Uint8Array([1]) };
  await assert.rejects(
    f.queries.importAssets({ assetNames: ['image.png'] }),
    /not available in this editor/,
  );
  assert.equal(f.first.children.length, 1);
  f.figma.editorType = 'slides';
  await assert.rejects(
    f.queries.importAssets({ assetNames: ['image.png'] }),
    /destination slide/,
  );
});
test('lightweight node inspection returns native bounds and parents without reading vector paths, CSS or renders', async () => {
  const f = graph();
  for (const key of ['vectorPaths', 'fills', 'getCSSAsync', 'exportAsync'])
    Object.defineProperty(f.frame, key, {
      get() {
        throw new Error('heavy read ' + key);
      },
    });
  const value = await f.queries.inspect({ nodeIds: [f.frame.id, f.second.id] });
  assert.deepEqual(value.nodes, [
    {
      id: f.frame.id,
      type: 'FRAME',
      name: 'Panel',
      width: 8000,
      height: 2000,
      parent: { id: f.first.id, type: 'PAGE', name: 'First' },
    },
    { id: f.second.id, type: 'PAGE', name: 'Second', parent: null },
  ]);
  assert.equal(f.loads.length, 0);
  assert.equal(f.files.length, 0);
  assert.equal(f.figma.currentPage, f.first);
  assert.deepEqual(f.first.selection, []);
});
test('FigJam raster imports use an actual frame when rectangles are unavailable', async () => {
  const f = fixture();
  f.figma.editorType = 'figjam';
  f.figma.createRectangle = undefined;
  f.figma.createImage = () => ({
    hash: 'frame-image',
    getSizeAsync: async () => ({ width: 80, height: 40 }),
  });
  const receipt = await f.api.executeScript(
    "return await bridge.query('importAssets',args);",
    { assetNames: ['image.png'], width: 40 },
    { 'image.png': new Uint8Array([1]) },
    {},
  );
  assert.equal(receipt.value.assets[0].type, 'FRAME');
  assert.equal(receipt.value.assets[0].width, 40);
  assert.equal(receipt.value.assets[0].height, 20);
  const created = f.nodes.find((n) => n.id === receipt.value.assets[0].nodeId);
  assert.equal(created.parent, f.figma.currentPage);
  assert.equal(created.fills[0].imageHash, 'frame-image');
});
test('asset receipts map each SVG and raster to actual bounds with explicit and intrinsic aspect-ratio sizing', async () => {
  const f = fixture(),
    createSvg = f.figma.createNodeFromSvg;
  f.figma.createNodeFromSvg = () => {
    const node = createSvg();
    node.resize(20, 21);
    return node;
  };
  f.figma.createImage = () => ({
    hash: 'native-image-hash',
    getSizeAsync: async () => ({ width: 80, height: 40 }),
  });
  const assets = {
    'arrow.svg': new Uint8Array(Buffer.from('<svg/>')),
    'image.png': new Uint8Array([1]),
  };
  for (const [args, svgSize, imageSize] of [
    [{}, [20, 21], [80, 40]],
    [{ width: 16, height: 16 }, [16, 16], [16, 16]],
    [{ width: 40 }, [40, 42], [40, 20]],
    [{ height: 42 }, [40, 42], [84, 42]],
  ]) {
    const receipt = await f.api.executeScript(
      "return await bridge.query('importAssets',args);",
      { ...args, assetNames: Object.keys(assets) },
      assets,
      { commitUndo: false },
    );
    const value = JSON.parse(JSON.stringify(receipt.value));
    assert.deepEqual(
      value.assets.map((asset) => [asset.width, asset.height]),
      [svgSize, imageSize],
    );
    assert.deepEqual(
      value.assets.map((asset) => asset.assetName),
      Object.keys(assets),
    );
    for (const asset of value.assets) {
      const node = await f.figma.getNodeByIdAsync(asset.nodeId);
      assert.equal(node.name, asset.assetName);
      assert.equal(node.parent, f.initial);
      assert.equal(asset.type, node.type);
      assert.equal(asset.action, 'created');
    }
    assert.equal(value.assets[1].imageHash, 'native-image-hash');
    assert.equal(receipt.logs.length, 2);
  }
  const node = f.figma.createRectangle();
  node.resize(123, 45);
  node.x = 17;
  node.y = 19;
  const replaced = await f.api.executeScript(
    "return await bridge.query('importAssets',args);",
    { assetNames: ['image.png'], nodeId: node.id },
    assets,
    { commitUndo: false },
  );
  assert.deepEqual(
    [
      replaced.value.assets[0].width,
      replaced.value.assets[0].height,
      node.x,
      node.y,
    ],
    [123, 45, 17, 19],
  );
  assert.equal(replaced.value.assets[0].action, 'image_fill_replaced');
  const before = f.calls.creates;
  await assert.rejects(
    f.api.executeScript(
      "return await bridge.query('importAssets',args);",
      { assetNames: ['image.png'], nodeId: node.id, width: 16 },
      assets,
    ),
    /preserves node/,
  );
  assert.equal(f.calls.creates, before);
  assert.equal(f.calls.commits, 0);
  assert.deepEqual(f.initial.selection, []);
  assert.equal(f.calls.switches, 0);
});
test('asset import failure preserves the created ID before a later native resize rejects', async () => {
  const f = fixture(),
    create = f.figma.createNodeFromSvg;
  f.figma.createNodeFromSvg = () => {
    const node = create();
    node.resize = () => {
      throw new Error('native resize rejected');
    };
    return node;
  };
  await assert.rejects(
    f.api.executeScript(
      "return await bridge.query('importAssets',args);",
      { assetNames: ['arrow.svg'], width: 16, height: 16 },
      { 'arrow.svg': new Uint8Array(Buffer.from('<svg/>')) },
    ),
    (error) => {
      assert.equal(error.outcomeUnknown, true);
      const log = JSON.parse(error.receipt.logs[0].message);
      assert.equal(log.assetName, 'arrow.svg');
      assert.equal(log.action, 'created');
      assert(f.nodes.some((node) => node.id === log.nodeId && !node.removed));
      return /native resize rejected/.test(error.message);
    },
  );
  assert.equal(f.calls.commits, 0);
});
test('runtime helper loads every mixed font, decodes UTF-8 and resizes before sizing-mode assignment', async () => {
  const f = fixture(),
    order = [];
  f.figma.mixed = Symbol('mixed');
  f.figma.currentPage.selection = [
    {
      type: 'TEXT',
      characters: 'Text',
      fontName: f.figma.mixed,
      getStyledTextSegments: () => [{ fontName: f.figma.mixed }],
      getRangeAllFontNames: () => [
        { family: 'Inter', style: 'Regular' },
        { family: 'Inter', style: 'Bold', variationSettings: { wght: 700 } },
        { family: 'Inter', style: 'Regular' },
      ],
    },
  ];
  f.figma.createFrame = () => ({
    type: 'FRAME',
    width: 100,
    height: 100,
    resize(w, h) {
      order.push('resize');
      this.width = w;
      this.height = h;
    },
    set layoutMode(v) {
      order.push('layout:' + v);
    },
    set layoutSizingHorizontal(v) {
      order.push('sizing:' + v);
    },
  });
  const result = await f.api.executeScript(
    'await bridge.loadFonts(figma.currentPage.selection[0]); const n=bridge.autoLayout("VERTICAL",{width:240,height:80,layoutSizingHorizontal:"HUG"}); return {text:bridge.assetText("vector.svg"),width:n.width,revision:bridge.documentRevision};',
    {},
    { 'vector.svg': new Uint8Array(Buffer.from('<svg>中文</svg>')) },
    { documentRevision: 17 },
  );
  assert.equal(f.calls.fonts.length, 2);
  assert.equal(result.value.text, '<svg>中文</svg>');
  assert.equal(result.value.revision, 17);
  assert.deepEqual(order, ['layout:VERTICAL', 'resize', 'sizing:HUG']);
});
test('capability report reflects the live editor, rather than treating cloud tools as native entitlements', async () => {
  const f = graph();
  f.figma.listAvailableShaders = async () => [];
  f.figma.motion = { figmaAnimationStyles: () => [{ id: 'fade' }] };
  const value = await f.queries.capabilities({ includeResources: true });
  assert.equal(value.api.createSticky, false);
  assert.deepEqual(value.shaderLibrary, []);
  assert.equal(value.localMonthlyQuota, null);
  assert.match(value.note, /not proof of plan entitlement/);
});
test('capability checks use the exact node or remain unknown, and can query additional native methods', async () => {
  const f = graph();
  f.frame.applyManualKeyframeTrack = () => {};
  const methods = [
    'node.applyManualKeyframeTrack',
    'figma.variables.getLocalVariablesAsync',
  ];
  const unknown = await f.queries.capabilities({ methods });
  assert.equal(unknown.api['node.applyManualKeyframeTrack'], null);
  assert.equal(unknown.targetNode, null);
  const explicit = await f.queries.capabilities({
    nodeId: f.frame.id,
    methods,
  });
  assert.equal(explicit.targetNode.id, f.frame.id);
  assert.equal(explicit.api['node.applyManualKeyframeTrack'], true);
  assert.equal(explicit.api['variables.getLocalVariablesAsync'], true);
  f.first.selection = [f.frame];
  assert.equal(
    (await f.queries.capabilities({ methods })).targetNode.id,
    f.frame.id,
  );
});
test('targeted capability checks do not enumerate unrelated motion or shader libraries', async () => {
  const f = graph();
  f.figma.motion = {
    figmaAnimationStyles: () => assert.fail('unrequested motion enumeration'),
  };
  f.figma.listAvailableShaders = () =>
    assert.fail('unrequested shader enumeration');
  const result = await f.queries.capabilities({
    methods: ['figma.getNodeByIdAsync'],
  });
  assert.deepEqual(result.api, { getNodeByIdAsync: true });
  assert.equal(result.motionStyles, null);
  assert.equal(result.shaderLibrary, null);
});
test('ordinary capability probes never call resource APIs or load an unneeded node', async () => {
  const f = graph();
  f.figma.getCanvasGrid = () =>
    assert.fail('capability probes must not read the canvas grid');
  f.figma.setCanvasGrid = () =>
    assert.fail('capability probes must not change the canvas grid');
  let resourceReads = 0;
  f.figma.listAvailableShaders = () => {
    resourceReads++;
    return [];
  };
  f.figma.motion = {
    figmaAnimationStyles: () => {
      resourceReads++;
      return [];
    },
  };
  const defaults = await f.queries.capabilities();
  assert.equal(defaults.api.listAvailableShaders, true);
  assert.equal(defaults.api.getCanvasGrid, true);
  assert.equal(defaults.api.setCanvasGrid, true);
  assert.equal(defaults.api.getSlideGrid, undefined);
  assert.equal(defaults.shaderLibrary, null);
  assert.equal(defaults.motionStyles, null);
  f.figma.getNodeByIdAsync = () =>
    assert.fail('global-only checks must not fetch nodes');
  const globals = await f.queries.capabilities({
    nodeId: f.frame.id,
    methods: [
      'figma.listAvailableShaders',
      'figma.variables.getLocalVariablesAsync',
    ],
  });
  assert.equal(globals.api.listAvailableShaders, true);
  assert.equal(globals.api['variables.getLocalVariablesAsync'], true);
  assert.equal(globals.targetNode, null);
  assert.equal(resourceReads, 0);
});
test('SVG exports respect explicit text/ID options and otherwise leave native settings intact', async () => {
  const f = graph();
  await f.queries.exportNode({ nodeId: f.frame.id, format: 'SVG' });
  assert.deepEqual(f.renderSettings[0], { format: 'SVG' });
  await f.queries.exportNode({
    nodeId: f.frame.id,
    format: 'SVG',
    svgOutlineText: false,
    svgIdAttribute: true,
  });
  assert.deepEqual(f.renderSettings[1], {
    format: 'SVG',
    svgOutlineText: false,
    svgIdAttribute: true,
  });
  f.frame.exportSettings = [{ format: 'SVG', svgOutlineText: true }];
  await f.queries.downloadAssets({
    nodeId: f.frame.id,
    includeRaw: false,
    includeVectors: false,
    svgOutlineText: false,
  });
  assert.equal(f.renderSettings[2].svgOutlineText, false);
  assert.equal(f.frame.exportSettings[0].svgOutlineText, true);
});
test('raster replacement preserves other paints and crop, and rejects ambiguity before native changes', async () => {
  const f = fixture();
  f.figma.createImage = () => ({ hash: 'new-image' });
  const node = f.figma.createRectangle(),
    solid = { type: 'SOLID', color: { r: 1, g: 0, b: 0 } },
    image = {
      type: 'IMAGE',
      imageHash: 'old',
      scaleMode: 'CROP',
      imageTransform: [
        [1, 0, 0.2],
        [0, 1, 0.3],
      ],
      opacity: 0.7,
    };
  node.fills = [solid, image];
  const args = { nodeId: node.id, assetNames: ['新图.png'] },
    assets = { '新图.png': new Uint8Array([1]) };
  await f.api.executeScript(
    "return await bridge.query('importAssets',args);",
    args,
    assets,
    { commitUndo: false },
  );
  assert.equal(node.fills[0], solid);
  assert.deepEqual(JSON.parse(JSON.stringify(node.fills[1])), {
    ...image,
    imageHash: 'new-image',
  });
  node.fills = [image, { ...image, imageHash: 'second' }];
  await assert.rejects(
    f.api.executeScript(
      "return await bridge.query('importAssets',args);",
      args,
      assets,
      { readOnly: true, commitUndo: false },
    ),
    /Choose fillIndex/,
  );
  assert.deepEqual(node.fills, [image, { ...image, imageHash: 'second' }]);
  await f.api.executeScript(
    "return await bridge.query('importAssets',args);",
    { ...args, fillIndex: 1 },
    assets,
    { commitUndo: false },
  );
  assert.equal(node.fills[0].imageHash, 'old');
  assert.equal(node.fills[1].imageHash, 'new-image');
  await f.api.executeScript(
    "return await bridge.query('importAssets',args);",
    { ...args, replaceAllFills: true, scaleMode: 'FIT' },
    assets,
    { commitUndo: false },
  );
  assert.equal(node.fills.length, 1);
  assert.equal(node.fills[0].scaleMode, 'FIT');
});
test('native read failures preserve method, exact target and timing in the execution receipt', async () => {
  const f = fixture();
  f.figma.getNodeByIdAsync = async () => {
    throw new Error('Unable to establish connection to Figma');
  };
  await assert.rejects(
    f.api.executeScript(
      "return await bridge.query('inspect',args);",
      { nodeId: '1:999' },
      {},
      { readOnly: true, commitUndo: false },
    ),
    (error) => {
      const timing =
        error.receipt.queryDiagnostics.nativeReads.getNodeByIdAsync;
      assert.equal(timing.calls, 1);
      assert.equal(timing.slowestTarget, '1:999');
      assert.match(error.receipt.logs[0].message, /getNodeByIdAsync/);
      return /Unable to establish/.test(error.message);
    },
  );
});

test('font helper accepts explicit variable fonts and deduplicates lists before any text creation', async () => {
  const f = fixture();
  await f.api.executeScript(
    'await bridge.loadFonts(args.fonts);',
    {
      fonts: [
        { family: 'Inter', style: 'Regular', variationSettings: { wght: 550 } },
        { family: 'Inter', style: 'Regular', variationSettings: { wght: 550 } },
      ],
    },
    {},
    { readOnly: true, commitUndo: false },
  );
  assert.equal(f.calls.fonts.length, 1);
  assert.equal(f.calls.fonts[0].variationSettings.wght, 550);
});

test('failed native writes retain bounded before/after root IDs without claiming unchanged nested content', async () => {
  const f = fixture();
  await assert.rejects(
    f.api.executeScript(
      "figma.createFrame(); throw Error('partial fixture');",
      {},
      {},
      { commitUndo: false },
    ),
    (error) => {
      assert.equal(error.outcomeUnknown, true);
      assert.equal(
        error.receipt.scene.after.rootCount,
        error.receipt.scene.before.rootCount + 1,
      );
      assert.equal(
        error.receipt.scene.after.rootIds.length,
        error.receipt.scene.before.rootIds.length + 1,
      );
      assert.match(error.receipt.scene.note, /inspect affected nodes/);
      return true;
    },
  );
});

test('Buzz media updates use the native setter when present and preserve unrelated fills when the current editor omits it', async () => {
  const f = fixture();
  f.figma.editorType = 'buzz';
  const node = {
    id: '4:2',
    fills: [
      { type: 'SOLID', color: { r: 1, g: 1, b: 1 } },
      { type: 'IMAGE', imageHash: 'old', scaleMode: 'FIT' },
    ],
  };
  const field = { node, type: 'IMAGE', hash: 'old' };
  const paint = { type: 'IMAGE', imageHash: 'new', scaleMode: 'FILL' };
  const result = await f.api.executeScript(
    'return await bridge.setBuzzMedia(args.field,args.paint);',
    { field, paint },
  );
  assert.equal(result.value.route, 'node.fills');
  assert.equal(node.fills[0].type, 'SOLID');
  assert.equal(node.fills[1].imageHash, 'new');
  let called = 0;
  field.setMediaAsync = async (value) => {
    called++;
    assert.equal(value.imageHash, 'new');
  };
  const setter = await f.api.executeScript(
    'return await bridge.setBuzzMedia(args.field,args.paint);',
    { field, paint },
  );
  assert.equal(called, 1);
  assert.equal(setter.value.route, 'setMediaAsync');
  delete field.setMediaAsync;
  field.hash = 'missing';
  await assert.rejects(
    f.api.executeScript(
      'return await bridge.setBuzzMedia(args.field,args.paint);',
      { field, paint },
      {},
      { readOnly: true },
    ),
    /missing or ambiguous/,
  );
});

test('a hundred thousand siblings and selected layers support bounded inspection and exhaustive search', async () => {
  const f = graph(),
    count = 100000;
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: '10:' + i,
    type: 'RECTANGLE',
    name: 'Design system / sample ' + i,
    parent: f.first,
  }));
  nodes[0].name = '界'.repeat(10000);
  f.first.children = nodes;
  f.first.selection = nodes;
  const first = await f.queries.inspect({});
  assert.equal(first.children.length, 100);
  assert(first.children[0].nameTruncated);
  assert.equal(first.counts.children, count);
  assert.equal(first.counts.selection, count);
  assert.equal(first.nextOffset, 100);
  assert(Buffer.byteLength(JSON.stringify(first)) < 25000);
  const end = await f.queries.inspect({
    pageId: f.first.id,
    offset: count - 5,
    limit: 100,
  });
  assert.equal(end.nextOffset, null);
  assert.deepEqual(
    end.children.map((n) => n.id),
    nodes.slice(-5).map((n) => n.id),
  );
  let cursor,
    seen = 0,
    pages = 0;
  do {
    const result = await f.queries.findNodes({
      pageId: f.first.id,
      types: ['RECTANGLE'],
      limit: 500,
      cursor,
    });
    assert.equal(result.file.selection.length, 100);
    assert.equal(result.file.selectionCount, count);
    for (const match of result.nodes) assert.equal(match.id, nodes[seen++].id);
    cursor = result.cursor;
    if (cursor) assert(cursor.length < 512);
    pages++;
  } while (cursor);
  assert.equal(seen, count);
  assert.equal(pages, 200);
});

test('an outstanding legacy search cursor can finish after upgrading the plugin', async () => {
  const f = graph();
  const result = await f.queries.findNodes({
    scope: 'file',
    cursor: JSON.stringify({
      criteria: JSON.stringify({
        scope: 'file',
        roots: [f.first.id, f.second.id],
        query: '',
        types: [],
        includeStaticTimelines: false,
        includeComponentMetadata: false,
      }),
      documentId: f.bridge.documentId,
      revision: f.bridge.documentRevision,
      pending: [f.second.id, f.frame.id],
    }),
  });
  assert.equal(result.nodes[0].id, f.frame.id);
  assert(result.nodes.some((n) => n.id === f.second.id));
  assert.equal(result.cursor, null);
});

test('one walk serves overlapping component queries with independent limits and continuations', async () => {
  const f = graph(),
    pages = f.figma.root.children;
  for (let i = 2; i < 24; i++) {
    const id = '1:' + (i + 1);
    pages.push(
      f.add(id, 'PAGE', 'P' + i, {
        children: [],
        loadAsync: async () => f.loads.push(id),
      }),
    );
  }
  let projections = 0;
  for (const [index, p] of pages.entries()) {
    const id = '5:' + (index + 1);
    p.children.push(
      f.add(id, 'INSTANCE', index % 2 ? 'Row / A' : 'Row / B', {
        parent: p,
        async getMainComponentAsync() {
          projections++;
          return null;
        },
      }),
    );
  }
  const queries = [
    { entity: 'component', query: 'row', limit: 1 },
    { entity: 'style', query: 'Body' },
    { entity: 'component', query: 'Row / A', limit: 3 },
    { entity: 'component', query: 'Row / B' },
  ];
  const q = { scope: 'file', queries };
  const all = await f.queries.designSystem(q);
  assert.deepEqual(
    f.loads,
    pages.map((p) => p.id),
  );
  assert.equal(all.nativeReads.loadAsync.calls, 24);
  assert.equal(projections, 15);
  assert.equal(all.results[1].items[0].id, 'style');
  assert.deepEqual(
    all.results.map((r) => r.query),
    queries,
  );
  for (const row of all.results) {
    assert(Array.isArray(row.items));
    for (const key of ['nodes', 'file', 'nativeReads'])
      assert(!Object.hasOwn(row, key));
  }
  for (const k of [0, 2, 3]) {
    const r = all.results[k],
      ask = { scope: 'file', queries: [queries[k]] };
    const one = (await f.queries.designSystem(ask)).results[0];
    for (const key of [
      'items',
      'visited',
      'limits',
      'cursor',
      'truncated',
      'next',
    ])
      assert.deepEqual(r[key], one[key], key);
    if (!r.cursor) continue;
    const rest = await f.queries.designSystem({ ...ask, cursor: r.cursor });
    assert.equal(rest.results[0].items[0].id, k === 0 ? '5:2' : '5:8');
  }
  f.loads.length = 0;
  const early = await f.queries.designSystem({
    scope: 'file',
    queries: [queries[0], queries[0]],
  });
  assert.deepEqual(f.loads, ['1:1']);
  assert.equal(early.results[0].cursor, early.results[1].cursor);
  const defaults = { scope: 'file', maxVisited: 2 };
  // Visiting the first page and frame consumes both visits before any match.
  let batch = (await f.queries.designSystem(defaults)).results[0];
  assert.deepEqual(batch.items, []);
  const ids = [];
  while (batch.cursor) {
    batch = (
      await f.queries.designSystem({ ...defaults, cursor: batch.cursor })
    ).results[0];
    ids.push(...batch.items.map((item) => item.id));
  }
  assert.deepEqual(
    ids,
    pages.map((_, i) => '5:' + (i + 1)),
  );
});
test('a failed projection does not hide descendants or leak unrelated match issues', async () => {
  const f = graph(),
    outer = f.add('9:1', 'INSTANCE', 'Outer', {
      parent: f.frame,
      children: [],
      async getMainComponentAsync() {
        throw Error('offline main');
      },
    });
  outer.children.push(f.add('9:2', 'COMPONENT', 'Inner', { parent: outer }));
  f.frame.children.push(outer);
  const result = await f.queries.designSystem({
    queries: ['Outer', 'Inner'].map((query) => ({
      entity: 'component',
      query,
    })),
  });
  assert.equal(result.results[0].issues[0].nodeId, outer.id);
  assert.deepEqual(
    result.results[1].items.map((n) => n.id),
    ['9:2'],
  );
  assert.equal(result.results[1].issueCount, 0);
  assert.equal(result.issueCount, 1);
});
