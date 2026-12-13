// Some Desktop builds consult the network for virtual instance descendants.
// Treat the outer instance prefix only as a lookup hint. Accept an exact ID
// from its live subtree, otherwise ask Figma for the original ID.
async function nodeIndex(figma, ids, nativeRead) {
  const get = (id) =>
    nativeRead
      ? nativeRead('getNodeByIdAsync', id, () => figma.getNodeByIdAsync(id))
      : figma.getNodeByIdAsync(id);
  const targets = new Map();
  for (const id of ids) {
    const owner = /^I(\d+:\d+);/.exec(id)?.[1] || id;
    if (!targets.has(owner)) targets.set(owner, new Set());
    if (owner !== id) targets.get(owner).add(id);
  }
  const nodes = new Map();
  await Promise.all(
    Array.from(targets, async ([id, children]) => {
      const node = await get(id);
      nodes.set(id, node);
      if (!children.size) return;
      if (node?.type === 'INSTANCE')
        for (const match of node.findAll((n) => children.has(n.id))) {
          nodes.set(match.id, match);
          children.delete(match.id);
        }
      await Promise.all(
        Array.from(children, async (child) =>
          nodes.set(child, await get(child)),
        ),
      );
    }),
  );
  return nodes;
}

// Build only the requested kinds for this call. Individual ID lookups may
// wait for the network even when the resource belongs to this document.
async function localIndex(figma, kind, { nativeRead, issues } = {}) {
  const owner = kind === 'style' ? figma : figma.variables;
  const methods = {
    style: [
      'getLocalPaintStylesAsync',
      'getLocalTextStylesAsync',
      'getLocalEffectStylesAsync',
      'getLocalGridStylesAsync',
    ],
    variable: ['getLocalVariablesAsync'],
    collection: ['getLocalVariableCollectionsAsync'],
  };
  const values = new Map();
  for (const method of methods[kind]) {
    if (typeof owner[method] !== 'function') continue;
    try {
      const list = () => owner[method]();
      const items = await (nativeRead
        ? nativeRead(method, figma.root.id, list)
        : list());
      for (const item of items) values.set(item.id, item);
    } catch (error) {
      if (!issues) throw error;
      issues.push({
        field: kind === 'style' ? 'localStyleIndex' : 'localReferences',
        method,
        error: String(error.message || error).slice(0, 200),
      });
    }
  }
  return values;
}

function createResourceQueries({
  describe,
  figma,
  identity,
  issues,
  nativeRead,
  read,
}) {
  async function componentInfo(node, instanceChildCount) {
    let main = node;
    if (node.type === 'INSTANCE')
      main = await nativeRead(
        'getMainComponentAsync',
        node.id,
        () => node.getMainComponentAsync(),
        5000,
      );
    if (!main || !['COMPONENT', 'COMPONENT_SET'].includes(main.type))
      return null;
    // Context already resolved the main. Compare direct counts only. Contents
    // of nested slots and overrides belong to the instance, never synthesize them.
    if (node.type === 'INSTANCE' && instanceChildCount !== undefined) {
      try {
        const mainChildCount = main.children.length;
        if (instanceChildCount !== mainChildCount)
          issues.push({
            nodeId: node.id,
            field: 'children',
            reason:
              'Instance and main component have different direct child counts. Verify the instance before editing its children.',
            instanceChildCount,
            mainChildCount,
          });
      } catch (error) {
        issues.push({
          nodeId: main.id,
          field: 'children',
          error: String(error.message || error).slice(0, 200),
        });
      }
    }
    const owner = main.parent?.type === 'COMPONENT_SET' ? main.parent : main;
    return {
      ...describe(main),
      ...read(main, ['key', 'remote', 'description', 'variantProperties']),
      propertyOwner: {
        ...describe(owner),
        ...read(owner, ['key', 'componentPropertyDefinitions']),
      },
    };
  }

  function aliases(value, ids) {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'VARIABLE_ALIAS' && typeof value.id === 'string')
      ids.add(value.id);
    else for (const child of Object.values(value)) aliases(child, ids);
  }

  async function references(variableIds, styleIds) {
    const variables = [],
      collections = [],
      styles = [],
      seen = new Set();
    if (styleIds.size > 200)
      issues.push({ field: 'styles', reason: 'reference limit reached' });
    const localStyles =
      styleIds.size &&
      (await localIndex(figma, 'style', { nativeRead, issues }));
    for (const id of [...styleIds].slice(0, 200)) {
      try {
        const style =
          localStyles.get(id) ||
          (await nativeRead(
            'getStyleByIdAsync',
            id,
            () => figma.getStyleByIdAsync(id),
            5000,
          ));
        if (!style) throw new Error('Style not available');
        const value = read(style, [
          'id',
          'name',
          'key',
          'type',
          'remote',
          'description',
          'paints',
          'effects',
          'fontName',
          'fontSize',
          'lineHeight',
          'letterSpacing',
          'paragraphSpacing',
          'textWrapStyle',
          'layoutGrids',
          'textCase',
          'textDecoration',
          'boundVariables',
        ]);
        styles.push(value);
        aliases(value, variableIds);
      } catch (error) {
        issues.push({
          field: 'style',
          id,
          error: String(error.message || error).slice(0, 200),
        });
      }
    }
    if (!variableIds.size) return { variables, collections, styles };
    const localVariables = await localIndex(figma, 'variable', {
      nativeRead,
      issues,
    });
    const localCollections = await localIndex(figma, 'collection', {
      nativeRead,
      issues,
    });
    let attempted = 0;
    for (const id of variableIds) {
      if (attempted++ >= 200) {
        issues.push({ field: 'variables', reason: 'reference limit reached' });
        break;
      }
      try {
        const variable =
          localVariables.get(id) ||
          (await nativeRead(
            'getVariableByIdAsync',
            id,
            () => figma.variables.getVariableByIdAsync(id),
            5000,
          ));
        if (!variable) throw new Error('Variable not available');
        variables.push(
          read(variable, [
            'id',
            'name',
            'key',
            'remote',
            'description',
            'resolvedType',
            'variableCollectionId',
            'valuesByMode',
            'scopes',
            'codeSyntax',
          ]),
        );
        aliases(variable.valuesByMode, variableIds);
        if (!seen.has(variable.variableCollectionId)) {
          seen.add(variable.variableCollectionId);
          const collection =
            localCollections.get(variable.variableCollectionId) ||
            (await nativeRead(
              'getVariableCollectionByIdAsync',
              variable.variableCollectionId,
              () =>
                figma.variables.getVariableCollectionByIdAsync(
                  variable.variableCollectionId,
                ),
              5000,
            ));
          if (collection)
            collections.push(
              read(collection, [
                'id',
                'name',
                'key',
                'remote',
                'defaultModeId',
                'modes',
              ]),
            );
        }
      } catch (error) {
        issues.push({
          field: 'variable',
          id,
          error: String(error.message || error).slice(0, 200),
        });
      }
    }
    return { variables, collections, styles };
  }

  async function variables(args = {}) {
    const limit = args.limit ?? 200,
      offset = args.offset ?? 0;
    const collections =
      await figma.variables.getLocalVariableCollectionsAsync();
    const all = await figma.variables.getLocalVariablesAsync(args.type);
    const filtered = all.filter(
      (variable) =>
        !args.collectionId ||
        variable.variableCollectionId === args.collectionId,
    );
    const selectedCollections = args.collectionId
      ? collections.filter((collection) => collection.id === args.collectionId)
      : collections;
    return {
      file: identity(),
      collections: selectedCollections
        .slice(0, 100)
        .map((collection) =>
          read(collection, [
            'id',
            'name',
            'key',
            'remote',
            'defaultModeId',
            'modes',
          ]),
        ),
      variables: filtered
        .slice(offset, offset + limit)
        .map((variable) =>
          read(variable, [
            'id',
            'name',
            'key',
            'remote',
            'description',
            'resolvedType',
            'variableCollectionId',
            'valuesByMode',
            'scopes',
            'hiddenFromPublishing',
            'codeSyntax',
          ]),
        ),
      total: filtered.length,
      nextOffset: offset + limit < filtered.length ? offset + limit : null,
      collectionCount: selectedCollections.length,
      truncated: selectedCollections.length > 100 || issues.length > 0,
      issues: issues.slice(0, 100),
      scope:
        'Local variables and collections only. Cloud libraries require an authorized library API.',
    };
  }
  return { componentInfo, aliases, references, variables };
}
module.exports = { createResourceQueries, localIndex, nodeIndex };
