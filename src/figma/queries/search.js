function createSearchQueries({
  bridge,
  complete,
  componentInfo,
  describe,
  figma,
  identity,
  issues,
  nativeRead,
  nodeById,
  read,
}) {
  async function foundNode(node, includeComponentMetadata) {
    const info = {
      ...describe(node),
      parentId: node.parent?.id,
      ...read(node, ['key', 'remote', 'description', 'variantProperties']),
    };
    if (
      includeComponentMetadata &&
      ['INSTANCE', 'COMPONENT', 'COMPONENT_SET'].includes(node.type)
    )
      info.component = await componentInfo(node);
    return info;
  }

  async function searchRoots(args) {
    const selected =
      args.scope === 'file'
        ? figma.root.children
        : args.rootId || args.pageId
          ? [await nodeById(args.rootId || args.pageId)]
          : [figma.currentPage];
    if (args.pageId && selected[0].type !== 'PAGE')
      throw new Error('pageId must identify a page');
    return selected;
  }
  function searchCriteria(args, selected, legacy = false) {
    return JSON.stringify({
      scope: args.scope || 'page',
      roots:
        args.scope === 'file' && !legacy
          ? 'file'
          : selected.map((node) => node.id),
      query: args.query || '',
      types: args.types || [],
      includeStaticTimelines: args.includeStaticTimelines === true,
      includeComponentMetadata: args.includeComponentMetadata === true,
    });
  }
  const expired = () =>
    new Error(
      'Search cursor expired or targets another query; restart the search.',
    );
  function validPosition(entry) {
    return (
      entry &&
      (entry.parentId === null || typeof entry.parentId === 'string') &&
      Number.isSafeInteger(entry.index) &&
      Number.isSafeInteger(entry.length) &&
      entry.index >= 0 &&
      entry.index < entry.length &&
      (entry.index === 0 || typeof entry.after === 'string')
    );
  }
  const range = (parentId, children) => ({
    parentId,
    index: 0,
    length: children.length,
    children,
  });
  function pendingNodes(args, criteria, selected) {
    if (!args.cursor) return selected.length ? [range(null, selected)] : [];
    const cursor = JSON.parse(args.cursor);
    if (
      !cursor ||
      cursor.documentId !== (bridge.documentId || null) ||
      cursor.revision !== (bridge.documentRevision ?? null) ||
      !Array.isArray(cursor.pending) ||
      cursor.pending.length > 20000
    )
      throw expired();
    if (cursor.version === undefined) {
      if (
        cursor.criteria !== searchCriteria(args, selected, true) ||
        cursor.pending.some((id) => typeof id !== 'string')
      )
        throw expired();
      return cursor.pending;
    }
    if (
      cursor.version !== 2 ||
      cursor.criteria !== criteria ||
      cursor.pending.some(
        (entry) =>
          typeof entry !== 'string' &&
          (!validPosition(entry) || Object.hasOwn(entry, 'children')),
      )
    )
      throw expired();
    return cursor.pending;
  }
  async function nextNode(pending, selected) {
    const entry = pending.pop();
    if (typeof entry === 'string') return nodeById(entry);
    if (!entry.children) {
      const children =
        entry.parentId === null
          ? selected
          : (await nodeById(entry.parentId)).children;
      if (
        !children ||
        children.length !== entry.length ||
        (entry.index > 0 && children[entry.index - 1]?.id !== entry.after)
      )
        throw expired();
      entry.children = children;
    }
    const node = entry.children[entry.index++];
    if (entry.index < entry.length) {
      entry.after = node.id;
      pending.push(entry);
    }
    return node;
  }
  function matching(groups, node, types) {
    if (types?.length && !types.includes(node.type)) return [];
    if (!groups.some((g) => g.text)) return groups;
    const name = read(node, ['name']).name?.toLocaleLowerCase();
    return groups.filter((g) => !g.text || name?.includes(g.text));
  }
  async function descend(node, pending, types) {
    // Page metadata lives on the document. A page cannot contain other pages.
    if (node.type === 'PAGE') {
      if (types?.length === 1 && types[0] === 'PAGE') return;
      await nativeRead('loadAsync', node.id, () => node.loadAsync());
    }
    if ('children' in node) {
      const children = node.children;
      if (children.length) pending.push(range(node.id, children));
    }
  }
  function continuation(pending, criteria) {
    const cursor =
      pending.length <= 20000 && pending.length
        ? JSON.stringify({
            version: 2,
            criteria,
            documentId: bridge.documentId || null,
            revision: bridge.documentRevision ?? null,
            pending: pending.map((entry) =>
              typeof entry === 'string'
                ? entry
                : {
                    parentId: entry.parentId,
                    index: entry.index,
                    length: entry.length,
                    after: entry.after,
                  },
            ),
          })
        : null;
    const resumable = !cursor || cursor.length <= 1048576;
    return {
      cursor: resumable ? cursor : null,
      next: pending.length
        ? cursor && resumable
          ? 'Continue with this cursor and the same query, or narrow the root.'
          : 'Pending nodes exceed the cursor budget; narrow the root before continuing.'
        : undefined,
    };
  }
  // Only the traversal is shared. Freeze each result (including its cursor)
  // at exactly the point where that query would stop on its own.
  async function scan(
    args,
    queries,
    project = (node) => foundNode(node, args.includeComponentMetadata === true),
  ) {
    const selected = await searchRoots(args);
    const groups = queries.map(({ query = '', limit = 100 }) => ({
      text: query.toLocaleLowerCase(),
      limit,
      nodes: [],
      issues: [],
      criteria: searchCriteria({ ...args, query }, selected),
    }));
    const pending = pendingNodes(args, groups[0].criteria, selected);
    const maxVisited = args.maxVisited ?? 5000;
    let visited = 0,
      active = groups;
    function finish(g) {
      g.result = complete(
        {
          file: identity(),
          nodes: g.nodes,
          visited,
          limits: { limit: g.limit, maxVisited },
          traversalTruncated: !!pending.length,
          truncated: !!pending.length,
          ...continuation(pending, g.criteria),
        },
        g.issues,
      );
    }
    function distribute(start, targets) {
      if (issues.length > start)
        for (const group of targets) group.issues.push(...issues.slice(start));
    }
    while (pending.length && visited < maxVisited && active.length) {
      const node = await nextNode(pending, selected);
      visited++;
      let start = issues.length,
        targets = active;
      try {
        targets = matching(active, node, args.types);
        await descend(node, pending, args.types).catch((error) => {
          issues.push({
            nodeId: node.id,
            field: 'traversal',
            error: String(error.message || error),
          });
        });
        distribute(start, active);
        if (!targets.length) continue;
        start = issues.length;
        const match = await project(node);
        if (match) for (const group of targets) group.nodes.push(match);
      } catch (error) {
        issues.push({
          nodeId: node.id,
          field: 'traversal',
          error: String(error.message || error).slice(0, 200),
        });
      }
      distribute(start, targets);
      if (targets.some((g) => g.nodes.length >= g.limit)) {
        for (const g of targets) if (g.nodes.length >= g.limit) finish(g);
        active = active.filter((g) => !g.result);
      }
    }
    for (const group of active) finish(group);
    return groups.map((g) => g.result);
  }
  async function findNodes(args = {}, project) {
    return (await scan(args, [args], project))[0];
  }

  async function styles() {
    const result = [];
    for (const [method, kind] of [
      ['getLocalPaintStylesAsync', 'PAINT'],
      ['getLocalTextStylesAsync', 'TEXT'],
      ['getLocalEffectStylesAsync', 'EFFECT'],
      ['getLocalGridStylesAsync', 'GRID'],
    ]) {
      if (typeof figma[method] === 'function')
        for (const style of await nativeRead(method, figma.root.id, () =>
          figma[method](),
        ))
          result.push({
            kind,
            ...read(style, [
              'id',
              'key',
              'name',
              'description',
              'remote',
              'paints',
              'effects',
              'fontName',
              'fontSize',
              'lineHeight',
              'letterSpacing',
              'layoutGrids',
              'textWrapStyle',
              'boundVariables',
            ]),
          });
    }
    return result;
  }

  async function designSystem(args = {}) {
    const queries = args.queries || [{ entity: 'component', query: '' }];
    if (
      args.cursor &&
      (queries.length !== 1 || queries[0].entity !== 'component')
    )
      throw new Error(
        'Continue a component cursor with exactly its original component query',
      );
    const localVariables = queries.some((item) => item.entity === 'variable')
      ? await nativeRead('getLocalVariablesAsync', figma.root.id, () =>
          figma.variables.getLocalVariablesAsync(),
        )
      : [];
    const localStyles = queries.some((item) => item.entity === 'style')
      ? await styles()
      : [];
    const libraries = [],
      libraryVariables = [];
    if (args.includeLibraries) {
      try {
        const available = await nativeRead(
          'getAvailableLibraryVariableCollectionsAsync',
          figma.root.id,
          () => figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync(),
        );
        libraries.push(
          ...available.map((item) =>
            read(item, ['name', 'key', 'libraryName']),
          ),
        );
        if (args.libraryCollectionKey) {
          if (!available.some((item) => item.key === args.libraryCollectionKey))
            throw new Error(
              'Library is not enabled or accessible in this file',
            );
          libraryVariables.push(
            ...(await nativeRead(
              'getVariablesInLibraryCollectionAsync',
              args.libraryCollectionKey,
              () =>
                figma.teamLibrary.getVariablesInLibraryCollectionAsync(
                  args.libraryCollectionKey,
                ),
            )),
          );
        }
      } catch (error) {
        issues.push({
          field: 'library',
          error: String(error.message || error).slice(0, 200),
        });
      }
    }
    const components = queries.filter((q) => q.entity === 'component');
    const found = components.length
      ? await scan(
          {
            ...args,
            types: ['COMPONENT', 'COMPONENT_SET', 'INSTANCE'],
            includeComponentMetadata: true,
          },
          components,
        )
      : [];
    const results = [];
    let index = 0;
    for (const item of queries) {
      const text = item.query.toLocaleLowerCase(),
        limit = item.limit ?? 100;
      if (item.entity === 'component') {
        // The scan's file identity and timings belong to the whole batch.
        const { nodes, file, nativeReads, ...page } = found[index++];
        results.push({ query: item, items: nodes, ...page });
      } else {
        const source =
          item.entity === 'variable'
            ? [...localVariables, ...libraryVariables]
            : localStyles;
        const matches = source.filter((value) =>
          value.name.toLocaleLowerCase().includes(text),
        );
        results.push({
          query: item,
          items: matches
            .slice(0, limit)
            .map((value) =>
              item.entity === 'style'
                ? value
                : read(value, [
                    'id',
                    'key',
                    'name',
                    'kind',
                    'type',
                    'remote',
                    'resolvedType',
                    'variableCollectionId',
                    'valuesByMode',
                    'scopes',
                    'codeSyntax',
                    'paints',
                    'effects',
                    'fontName',
                    'fontSize',
                    'lineHeight',
                    'letterSpacing',
                  ]),
            ),
          total: matches.length,
          truncated: matches.length > limit,
        });
      }
    }
    return {
      file: identity(),
      results,
      libraries,
      issues: issues.slice(0, 100),
      scope:
        'Current file assets, main components already used, and enabled variable libraries. Public Plugin API cannot enumerate every cloud component library or enable libraries.',
    };
  }
  return { foundNode, findNodes, styles, designSystem };
}
module.exports = { createSearchQueries };
