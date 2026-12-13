---
name: ysun-figma-create-design
description: Build an editable Design screen or a complex group, continue a partial creation, or translate an app view into native Figma layers.
---

# Build an editable screen

Open the exact link with `figma_file(action="open",figmaUrl=...)`. Keep its target. Check the intended parent, free space, nearby design and the component/variable IDs. For an existing instance, follow its master to the library page. Batch local searches there with `figma_design_system(pageId,queries)`. Read `job.result.value.results[i].items` in query order for components, variables and styles. Use `figma_snapshot` and pass its job ID in `ifUnchanged` for earlier observations that determine the edit.

For **one new screen**, call `figma_run` with a file target, the destination page or frame as `rootId`, a fresh `operationId`, and a script like this one. Keep the script locally for corrections. To save both previews in the same call, pass a fresh `outputDirectory` to `figma_run`. For an existing design, work on the actual nodes with [native edits](../ysun-figma/references/native-execution.md).

## One tree, one native frame

Supply verified local IDs, a free position, and the actual copy in `args`. The code before `compose` only reads. The return value is a live Figma frame. Position, text, visual hierarchy and illustration belong to the project.

```js
const [title, paper, ink, button] = await bridge.resolve([
  {kind:'style', id:args.titleStyle}, {kind:'variable', id:args.paper},
  {kind:'variable', id:args.ink}, {kind:'node', id:args.button}
]);
if (title?.type !== 'TEXT' || paper?.resolvedType !== 'COLOR' ||
    ink?.resolvedType !== 'COLOR' || button?.type !== 'COMPONENT') throw Error('Check resource IDs');

const fill = {layoutSizingHorizontal:'FILL'};
const card = await bridge.compose({
  name:args.name, x:args.x, y:args.y, width:360, layoutMode:'VERTICAL',
  paddingLeft:16, paddingRight:16, paddingTop:16, paddingBottom:16,
  itemSpacing:16, fills:[paper], children:[
    {name:'Header', ...fill, layoutMode:'VERTICAL', fills:[], children:[
      {type:'VECTOR', name:'Route', fills:[], strokes:[ink], strokeWeight:2,
       strokeCap:'ROUND', strokeJoin:'ROUND',
       vectorPaths:[{windingRule:'NONZERO', data:'M 0 6 L 24 6 M 18 0 L 24 6 L 18 12'}]},
      {name:'Title', characters:args.title, style:title, fills:[ink],
       textAutoResize:'HEIGHT', ...fill}
    ]},
    {type:'RECTANGLE', name:'Divider', height:1, ...fill, fills:[ink], opacity:0.24},
    {name:'Action', instanceOf:button, ...fill}
  ]
});
const action = bridge.child(card,'INSTANCE','Action');
const view = async frame => ({
  width:frame.width, action:bridge.child(frame,'INSTANCE','Action').width,
  preview:await bridge.screenshot(frame)
});
const normal = await view(card);
const sample = card.clone();
let narrow;
try {
  const canvas = card.parent;
  if (canvas.type === 'PAGE' || canvas.layoutMode === 'NONE') canvas.appendChild(sample);
  sample.resize(300,sample.height);
  narrow = await view(sample);
} finally {
  sample.remove();
}
return {card, action, normal, narrow};
```

- Frames default to FRAME. Auto layout uses fixed axes for supplied dimensions and hugs other axes unless explicitly overridden. Children attach before FILL. Use nonnegative padding. For an overhanging notch use `layoutPositioning:'ABSOLUTE'`, a negative x and left/right constraints.
- Preview alternate widths on a temporary copy. Resizing the original and restoring its width can leave size overrides on nested instances. Figma places clones on the current page. Use the same free-standing canvas and variable modes, outside any live auto layout. Verify prototype links on the original.
- `characters` creates TEXT. Supply a live `style` or `fontName`. Fonts load once per composition. Colors in `fills` or `strokes` accept COLOR variables and ordinary paints. A component in `instanceOf` creates an instance. An instance clones its overrides. Change plain instance text with `bridge.setText` on the live result.
- A bound color supplies its own alpha. Set extra opacity on a separate leaf like Divider above. Fading a whole container also fades its children. For existing artwork see [native paint binding](../ysun-figma/references/components-variables.md#color-and-opacity).
- For an illustration, place named shapes in a fixed-size frame with `layoutMode:'NONE'`, then give each child local `x` and `y`. Set `strokes:[]` for filled paths or `fills:[]` for open strokes. Use VECTOR, LINE, RECTANGLE, ELLIPSE, STAR or POLYGON. Only frames take `children`.
- Inspect both previews, visible copy, IDs, instance links and bindings. Preserve the active page, selection and viewport. Upload actual images/SVG with `figma_upload_assets`. Preserve editable structure when translating source and describe unsupported effects.

## Continue an interrupted tree

1. Read `receipt.job.result.composition.failed` and the error. If you lost the reply, fetch `figma_job(operationId=original)` once. The first resource in `composition.snapshot` identifies the frame. Confirm the failed item against the original script.
2. Keep the original tree and fix the unfinished item. Send the corrected `figma_run` with the same target, a fresh `operationId` and `resumeFrom:original`. This one call checks the live parent chain and child order, records the partial write and continues in place. Skip a separate inspection, snapshot and `figma_reconcile` for this structure. Refresh other inputs your decision depends on.
3. Check `job.result.resumedFrom`, the returned frame ID and actual render. On structural conflict, inspect the changed branch before deciding what remains.

Only the tree resumes. Use one `compose` per job. Code outside it runs again, so keep earlier work read-only. If another child fails, use the latest failure receipt. Without a composition receipt, inspect the original write, reconcile if needed, and edit only the actual missing nodes. Never replay an uncertain script.

For specialized work see [layout](../ysun-figma/references/layout.md), [vector paths](../ysun-figma/references/vectors.md), [source translation](../ysun-figma/references/handoff.md) or [library creation](../ysun-figma-design-system/SKILL.md). Use the dedicated workflows for [FigJam](../ysun-figma-figjam/SKILL.md) and [Slides](../ysun-figma-slides/SKILL.md).
