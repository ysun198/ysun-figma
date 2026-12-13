// Compose one new frame from native properties. Only frames with unfinished
// children need a continuation. Completed subtrees stay entirely in Figma.
/* exported composeFrame */
function compositionType(item) {
  if (item.instanceOf) return 'INSTANCE';
  return item.type || (item.characters !== undefined ? 'TEXT' : 'FRAME');
}

function compositionPaint(node, paint) {
  if (paint.resolvedType !== 'COLOR') return paint;
  const { r, g, b, a = 1 } = paint.resolveForConsumer(node).value;
  return figma.variables.setBoundVariableForPaint(
    { type: 'SOLID', color: { r, g, b }, opacity: a },
    'color',
    paint,
  );
}

function newLayer(item, type) {
  if (type === 'INSTANCE') {
    const source = item.instanceOf;
    if (source?.type === 'COMPONENT') return source.createInstance();
    if (source?.type === 'INSTANCE') return source.clone();
    throw Error('instanceOf needs a component or an instance');
  }
  const method = {
    FRAME: 'createFrame',
    RECTANGLE: 'createRectangle',
    ELLIPSE: 'createEllipse',
    LINE: 'createLine',
    VECTOR: 'createVector',
    TEXT: 'createText',
    POLYGON: 'createPolygon',
    STAR: 'createStar',
  }[type];
  if (!method) throw Error('Unsupported composition type: ' + type);
  return figma[method]();
}

function frameSizing({ layoutMode, width, height }) {
  if (!['VERTICAL', 'HORIZONTAL'].includes(layoutMode)) return {};
  const horizontal = layoutMode === 'HORIZONTAL';
  return {
    primaryAxisSizingMode:
      (horizontal ? width : height) === undefined ? 'AUTO' : 'FIXED',
    counterAxisSizingMode:
      (horizontal ? height : width) === undefined ? 'AUTO' : 'FIXED',
  };
}

async function composeFrame(bridge, spec, previous, onResume) {
  const parent = bridge.root;
  if (!parent?.appendChild || compositionType(spec) !== 'FRAME' || !spec.name)
    throw Error('Compose a named frame under an explicit rootId');
  const path = [],
    fonts = new Set();
  if (parent.type === 'PAGE' && parent.id !== figma.currentPage.id)
    await parent.loadAsync();
  async function append(owner, item) {
    const type = compositionType(item);
    const {
      name,
      style,
      instanceOf,
      children,
      type: explicit,
      fills,
      strokes,
      layoutPositioning,
      fontName,
      ...props
    } = item;
    let node;
    try {
      if (children && type !== 'FRAME')
        throw Error('Only frames take children');
      if (type === 'TEXT') {
        const font = style?.fontName || fontName;
        if (!font) throw Error('Supply a text style or fontName for ' + name);
        const key = JSON.stringify(font);
        if (!fonts.has(key)) {
          await bridge.loadFonts(font);
          fonts.add(key);
        }
      }
      node = newLayer(item, type);
      owner.appendChild(node);
      if (layoutPositioning !== undefined)
        node.layoutPositioning = layoutPositioning;
      if (style) await node.setTextStyleIdAsync(style.id);
      else if (fontName) node.fontName = fontName;
      bridge.set(node, { ...frameSizing(props), ...props });
      if (name !== undefined) node.name = name;
      if (fills) node.fills = fills.map((p) => compositionPaint(node, p));
      if (strokes) node.strokes = strokes.map((p) => compositionPaint(node, p));
      return node;
    } catch (error) {
      // The just-allocated layer has not received any composed children yet.
      // Never remove the parent or a previously completed sibling.
      if (node && !node.removed) node.remove();
      if (!path.length) throw error;
      const snapshot = await bridge.observe({
        rootId: parent.id,
        resources: path.map((n) => ({
          kind: 'node',
          id: n.id,
          fields: ['name', 'children'],
        })),
      });
      const failure = new Error(String(error.message || error));
      failure.composition = {
        failed: { parentId: owner.id, name, type },
        snapshot,
      };
      throw failure;
    }
  }
  async function populate(frame, item, depth) {
    const children = item.children || [],
      saved = previous?.[depth];
    path.push(frame);
    if (saved) {
      const live = frame.children;
      if (
        frame.id !== saved.id ||
        (item.name !== undefined && item.name !== saved.values.name) ||
        live.length !== saved.values.children.length ||
        live.some(
          (n, i) =>
            n.id !== saved.values.children[i].id ||
            !children[i] ||
            n.type !== compositionType(children[i]) ||
            (children[i].name !== undefined && children[i].name !== n.name),
        )
      )
        throw Error('Completed composition prefix changed at ' + frame.id);
      if (previous[depth + 1]) {
        await populate(
          live[live.length - 1],
          children[live.length - 1],
          depth + 1,
        );
      } else {
        if (children.length === live.length)
          throw Error('Missing unfinished layers at ' + frame.id);
        // Every unfinished parent now matches both the live tree and the
        // corrected spec. This remains true even if the next append fails.
        onResume();
      }
    }
    for (let i = saved?.values.children.length || 0; i < children.length; i++) {
      const child = await append(frame, children[i]);
      if (children[i].children) await populate(child, children[i]);
    }
    path.pop();
  }
  const root = previous
    ? await figma.getNodeByIdAsync(previous[0].id)
    : await append(parent, spec);
  if (root?.parent?.id !== parent.id) throw Error('Composition parent changed');
  await populate(root, spec, 0);
  return root;
}
