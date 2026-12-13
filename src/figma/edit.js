// One linked node, absolute values and optional facts from an earlier read.
// Only font loading can yield between observing the layer and applying changes.
/* exported executeEdit, uniqueChild, setTextFields */
function layerFill(node) {
  const fills = node.fills;
  if (
    !Array.isArray(fills) ||
    fills.length > 1 ||
    (fills.length && fills[0].type !== 'SOLID')
  )
    throw new Error(
      'Choose the specific paint with figma_run for mixed, multiple or non-solid fills.',
    );
  if (!fills.length) return null;
  const { r, g, b } = fills[0].color;
  return (
    '#' +
    [r, g, b]
      .map((value) =>
        Math.round(value * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
      .toUpperCase()
  );
}
function readLayer(node, fields) {
  function read(key) {
    if (key === 'parentId') return node.parent.id;
    if (key === 'fill') return layerFill(node);
    const value = node[key];
    if (!['string', 'number', 'boolean'].includes(typeof value))
      throw new Error(node.type + ' has no single ' + key + ' value.');
    return value;
  }
  return Object.fromEntries(fields.map((key) => [key, read(key)]));
}
function differentFields(requested, actual) {
  return Object.keys(requested).filter((key) => {
    const desired = requested[key],
      current = actual[key];
    if (desired === current) return false;
    if (key === 'fill' && typeof desired === 'string')
      return desired.toUpperCase() !== current;
    return (
      typeof desired !== 'number' ||
      typeof current !== 'number' ||
      Math.fround(desired) !== Math.fround(current)
    );
  });
}
function checkLayer(id, expected, actual) {
  const conflicts = differentFields(expected, actual).map((field) => ({
    kind: 'node',
    id,
    field,
    expected: expected[field],
    actual: actual[field],
  }));
  if (!conflicts.length) return;
  const error = new Error(
    'Layer changed: ' + conflicts.map((c) => c.field).join(', '),
  );
  error.receipt = {
    precondition: {
      code: 'WRITE_CONFLICT',
      conflicts,
      conflictCount: conflicts.length,
    },
  };
  throw error;
}
function checkChange(node, changed) {
  const has = (key) => changed.includes(key);
  // Replacing characters resets range styles. This tool has no way to infer
  // which words in the new copy should inherit separate formatting.
  if (
    has('characters') &&
    node.characters.length &&
    node.getStyledTextSegments([
      'fontName',
      'fontSize',
      'textStyleId',
      'fillStyleId',
      'fills',
      'lineHeight',
      'letterSpacing',
      'textCase',
      'textDecoration',
      'hyperlink',
      'listOptions',
    ]).length > 1
  )
    throw new Error(
      'Text has mixed formatting. Use figma_run with range edits to preserve it.',
    );
  if (
    (has('x') || has('y')) &&
    node.parent.layoutMode &&
    node.parent.layoutMode !== 'NONE' &&
    node.layoutPositioning !== 'ABSOLUTE'
  )
    throw new Error(
      'Parent auto layout controls this position. Edit its layout with figma_run.',
    );
  if (has('width') || has('height')) {
    const sizing = [node.layoutSizingHorizontal, node.layoutSizingVertical];
    if (
      typeof node.resize !== 'function' ||
      sizing.some((mode) => mode && mode !== 'FIXED')
    )
      throw new Error(
        'Resizing would change the sizing mode. Specify layout intent with figma_run.',
      );
  }
  checkBindings(node, changed);
}
function checkBindings(node, changed) {
  if (
    changed.includes('fill') &&
    (node.fillStyleId || node.fills[0]?.boundVariables?.color)
  )
    throw new Error(
      'This fill uses a style or variable. Edit the binding explicitly with figma_run.',
    );
  const vars = node.boundVariables;
  if (!vars) return;
  for (const key of changed) {
    if (
      vars[key] ||
      (key === 'fill' && vars.fills?.length) ||
      (key === 'cornerRadius' &&
        [
          'topLeftRadius',
          'topRightRadius',
          'bottomLeftRadius',
          'bottomRightRadius',
        ].some((c) => vars[c]))
    )
      throw new Error(
        'Edit the variable bound to ' + key + ' explicitly with figma_run.',
      );
  }
}
function writeLayer(node, set, changed) {
  if (changed.includes('characters')) node.characters = set.characters;
  if (changed.includes('width') || changed.includes('height'))
    node.resize(set.width ?? node.width, set.height ?? node.height);
  if (changed.includes('fill')) {
    const [r, g, b] = set.fill
      .slice(1)
      .match(/../g)
      .map((pair) => parseInt(pair, 16) / 255);
    node.fills = [{ ...node.fills[0], type: 'SOLID', color: { r, g, b } }];
  }
  for (const field of ['x', 'y', 'opacity', 'visible', 'cornerRadius'])
    if (changed.includes(field)) node[field] = set[field];
  // Editing characters can auto-rename a text layer.
  if (set.name !== undefined && node.name !== set.name) node.name = set.name;
}
async function executeEdit(nodeId, { set, expect = {} }) {
  if (figma.editorType !== 'figma')
    throw new Error('Layer edits require a Figma Design file.');
  const node = (await nodeIndex(figma, [nodeId])).get(nodeId);
  if (
    !node ||
    node.removed ||
    node.id !== nodeId ||
    node.type === 'DOCUMENT' ||
    node.type === 'PAGE'
  )
    throw new Error(
      'The linked layer is missing or is not a scene node: ' + nodeId,
    );
  const fields = Object.keys({ ...set, ...expect });
  const before = readLayer(node, fields);
  checkLayer(nodeId, expect, before);
  const changed = differentFields(set, before);
  const evidence = {
    nodeId,
    parentId: node.parent.id,
    type: node.type,
    before,
  };
  if (!changed.length)
    return { value: { ...evidence, after: before, changed, verified: true } };
  if (
    node.type === 'TEXT' &&
    changed.some((field) => ['characters', 'width', 'height'].includes(field))
  ) {
    const inputs = (values, fonts) => ({
      ancestry: ancestry(node).join('/'),
      fonts: JSON.stringify(fonts),
      ...values,
    });
    const fonts = nativeFonts(node);
    const initial = inputs(before, fonts);
    await loadNativeFonts(fonts);
    if (node.removed)
      throw new Error('Text layer was removed while loading fonts.');
    checkLayer(
      nodeId,
      initial,
      inputs(readLayer(node, fields), nativeFonts(node)),
    );
  }
  checkChange(node, changed);
  // No awaits from this point through readback. A setter can partially apply.
  // Preserve the evidence and let the same ledger block uncertain outcomes.
  try {
    writeLayer(node, set, changed);
    const after = readLayer(node, fields);
    const mismatch = differentFields(set, after);
    if (mismatch.length)
      throw new Error('Could not verify ' + mismatch.join(', '));
    figma.commitUndo();
    return { value: { ...evidence, after, changed, verified: true } };
  } catch (error) {
    const failure = new Error(String(error.message || error));
    failure.outcomeUnknown = true;
    let after = null;
    try {
      after = readLayer(node, fields);
    } catch {}
    failure.receipt = {
      value: {
        ...evidence,
        after,
        changed: after ? differentFields(before, after) : null,
        verified: false,
      },
    };
    throw failure;
  }
}

// These helpers operate on the caller's live objects. A role is meaningful
// only among siblings. In particular, copy is never part of the selector.
function uniqueChild(parent, type, name) {
  const matches = parent.children.filter(
    (n) => n.type === type && n.name === name,
  );
  if (matches.length !== 1)
    throw new Error(
      'Expected one ' +
        type +
        ' "' +
        name +
        '" under ' +
        parent.id +
        ', found ' +
        matches.length,
    );
  return matches[0];
}

async function setTextFields(fields) {
  if (!Array.isArray(fields) || !fields.length)
    throw new Error('Provide text fields with parent, name, from and to');
  const edits = fields.map(({ parent, name, from, to }) => {
    if (typeof from !== 'string' || typeof to !== 'string')
      throw new Error('Expected from and to text');
    const node = uniqueChild(parent, 'TEXT', name);
    return {
      node,
      parent,
      name,
      from,
      to,
      path: ancestry(node),
      fonts: nativeFonts(node),
    };
  });
  if (new Set(edits.map((e) => e.node.id)).size !== edits.length)
    throw new Error('Duplicate text field');
  const changes = edits.filter((e) => e.from !== e.to);
  await loadNativeFonts(changes.flatMap((e) => e.fonts));
  // Re-resolve all roles after the only yield. No writes until every field
  // passes, including unchanged fields the caller depends on.
  for (const { node, parent, name, path, fonts, from, to } of edits) {
    const live = uniqueChild(parent, 'TEXT', name);
    if (
      live.id !== node.id ||
      ancestry(live).join('/') !== path.join('/') ||
      JSON.stringify(nativeFonts(live)) !== JSON.stringify(fonts) ||
      live.characters !== from
    )
      return {
        applied: false,
        conflict: {
          parentId: parent.id,
          name,
          expectedId: node.id,
          nodeId: live.id,
          expected: from,
          actual: live.characters,
        },
      };
    if (from !== to) checkChange(live, ['characters']);
  }
  for (const { node, to } of changes) node.characters = to;
  const values = edits.map(({ node, parent, name, from, to }) => {
    const after = node.characters;
    if (after !== to) throw new Error('Could not verify text ' + node.id);
    return { nodeId: node.id, parentId: parent.id, name, before: from, after };
  });
  return { applied: true, values };
}
