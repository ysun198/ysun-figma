# Native execution

For a new nested frame or a partial creation receipt, use [compose and resumeFrom](../../ysun-figma-create-design/SKILL.md).

For known final values on a single linked Design layer, start with [figma_edit](concurrency.md). It accepts the original node URL and desired fields directly. Use the script workflow below for custom computations, more complex dependencies or multiple nodes.

Use the `target` returned by `figma_file(action="open", figmaUrl=...)`. A link node becomes the query node, search/snapshot root or `bridge.root` according to the operation. To inspect a different reviewed child, retain the file identity with `const {nodeId, ...fileTarget} = target` in the caller, then pass `target: fileTarget` and the explicit child `nodeId`. Use the file-only target for `figma_variables` and file-wide searches. Legacy callers can use flat `clientId`, `fileKey` or `figmaUrl` instead of `target`. Scripts including `readOnly` scripts, imports and navigation require an explicit file. Use `figma_status` or `figma_inspect` for discovery.

`bridge.root` is the resolved native node. Check its type, parent and expected context. `bridge.autoLayout()` uses it as the default parent. For raw creation explicitly call `bridge.root.appendChild(node)` when that root is the intended container. Do not use the current page or selection to recover a lost target.

For related plain text fields, select the intended parent first. Check the instance, component and other dependencies that matter to this edit. The helper resolves exactly one direct TEXT child per name, loads the shared fonts, rechecks every field and its ancestry before writing, then reads back actual values.

```js
const info = bridge.child(bridge.root, 'FRAME', 'Details');
const result = await bridge.setText([
  { parent: info, name: 'City', from: 'Oslo', to: 'Rome' },
  { parent: info, name: 'Country', from: 'Norway', to: 'Italy' },
]);
if (!result.applied) return result.conflict;
return result.values;
```

A missing or ambiguous role throws. A stale field returns `applied:false` without editing the group. A setter failure can leave partial changes. Use instance properties for exposed labels, range edits for mixed text and explicit bindings for variables.

When the brief gives a page name, search the document’s page list before reading any layers. For example, locate a title on the Programme page with these two calls. Add the same file-only `target` to each. Choose a unique matching page and use its returned ID in the second call. Follow cursors if necessary. Check the parent when multiple titles match.

```json
[
  { "scope": "file", "types": ["PAGE"], "query": "Programme" },
  { "pageId": "PAGE_ID", "types": ["TEXT"], "query": "Title" }
]
```

For a page overview, `figma_inspect` returns up to 100 pages, selected nodes and root layers per list. Use the returned `page.id` and `nextOffset` as `pageId` and `offset` to continue. `counts` gives the actual size of each list. Read a specific `nodeId` for its full lightweight identity when a summary name is marked `nameTruncated`. Search traverses wide layer trees with a compact revision-bound cursor; pass it with the original query.

The single API reference is the pinned MIT-licensed [Figma Plugin API types](plugin-api.d.ts); [API-SOURCE.json](API-SOURCE.json) identifies its upstream commit and hash. Search for the relevant interface/method instead of reading the entire type file. A declaration describes the API, not an entitlement: `figma_capabilities` and the actual call determine this account/editor's availability.

`figma_api()` lists task workflows and topics offline; a selected workflow returns its guide text, `figma_api(topic="layout")` reads a focused recipe, and symbol/task queries return bounded, line-numbered declarations with provenance. Indexed task terms resolve to actual symbols; an unmatched phrase returns topics for another native approach. This works without opening Figma. [API map](api-map.md) routes common work to native primitives and identifies remote-only helpers.

`figma_run` accepts an async JavaScript **body**, not an IIFE or TypeScript. `figma`, `args`, `bridge` and a captured `console` are in scope. `return` selected properties/IDs; whole native objects are reduced to identities. Logs and completed exports are returned even after execution fails. Do not call `figma.closePlugin`, replace `figma.ui.onmessage`, or stop the connection runtime. This is trusted full Plugin API access; `readOnly=true` is a declaration, not a sandbox.

Successful native calls return a compact `job` with ID, status, target and result: the returned value, nonempty logs/exports and any log truncation. `figma_job` retains the full original receipt, including hashes, options and timings; failures also retain their full receipt. Use it when diagnosing execution rather than printing full receipts for routine work.

For a read-only script, pass `readOnly: true` and use the returned `job.id`. For each write script, asset import or navigation, supply a new UUID as the stable `operationId`. The operation ledger is shared across conversations. A repeated ID with the same resolved file/instance, script, parameters and assets reads its original receipt; a changed payload with that ID is rejected. For a queued/running job, use `figma_job` with that ID. For an interrupted composition, use `resumeFrom` on the corrected tree to verify and acknowledge the original in one call. For other uncertain writes inspect actual nodes before `figma_reconcile`. Choose applied, partially_applied or not_applied based on the observed state. Do not use a new ID to guess-retry. Execution is sequential per file across native connections; choose operation/Undo boundaries appropriate to the dependencies and recovery cost. A thrown script may have partially changed the file and is never advertised as rolled back.

For existing-content edits and parallel tasks, read [write boundaries](concurrency.md). Prefer one coherent native read/compute/write; use `figma_snapshot` → `figma_run(ifUnchanged=[job.id])` for a decision spanning tool calls. Pin the workspace root in either path.

## Helpers

| Helper                                                      | Behavior                                                                                                                                                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bridge.set(node, properties)`                              | Set `layoutMode`, resize for width/height, then assign remaining properties. Native getters/setters still enforce their rules.                                                                                        |
| `bridge.child(parent, type, name)` | One direct native child matching the type and exact layer name. |
| `bridge.autoLayout(direction, props, parent)` | Vertical by default, both axes AUTO. The parent defaults to `bridge.root`. |
| `await bridge.updateReaction(node, trigger, edit)` | Transform one exact trigger's actions synchronously and return the stored reaction. See [prototype](../../ysun-figma-prototype/SKILL.md). |
| `await bridge.loadFonts(textNode)`                          | Load actual native `getRangeAllFontNames` values, including mixed glyph runs and font axes. Also accepts a native text sublayer or its owning sticky/shape/connector.                                                 |
| `await bridge.screenshot(node, {maxDimension:1600})`        | Returns `exportName`. Repeated previews get distinct names in the same job. `figma_run`/`figma_job` attach small preview images.                                                                                      |
| `bridge.assetText("icon.svg")`                              | Decode a transferred UTF-8 text asset, up to 1 MiB.                                                                                                                                                                   |
| `bridge.exportFile(name, Uint8Array, mimeType)`             | Export exact bytes; unique filename of 1–120 Unicode letters/numbers, spaces, dots, underscores or hyphens, starting with a letter/number, 32 MiB total per job. Save with `figma_export`, which refuses overwriting. |

`await bridge.setBuzzMedia(field, paint)` updates an actual Buzz media field with a native IMAGE/VIDEO paint. It uses the native setter where available; on editor versions that omit it, the exact matching node fill is updated without replacing other fills. A missing/ambiguous fill rejects before change.

`bridge.assets` holds transferred bytes. Pass returned node/variable/collection IDs from the actual receipt into the next operation's `args`. `bridge.documentId` and `documentRevision` support expiring query cursors. Structured results cap at 4 MiB; inspect narrower subtrees rather than returning the whole account file. `logLimits` discloses dropped entries and truncated messages; absence from a truncated log is not proof that an action never occurred.

Supply `parentId` for insertion or `nodeId` for image replacement, matching any linked node. `figma_upload_assets` returns one `assets` entry per asset with assetName, nodeId, type and actual width/height. SVG and raster imports use their intrinsic size unless requested otherwise: both width/height set exact native bounds, while only one preserves the intrinsic aspect ratio. Supplying both can stretch a non-square asset; use one dimension when uniform scaling is intended. Raster image-fill replacement preserves geometry, other paints and the existing image mode/crop, so omit x/y/width/height. Choose `fillIndex` when multiple paints are ambiguous, or `replaceAllFills` when replacing them all is intended; `scaleMode` and import `spacing` can be chosen explicitly. Import logs record each node ID before subsequent setters, including when a later native operation rejects. SVG exports follow native defaults/configured export settings unless `svgOutlineText` or `svgIdAttribute` is explicitly supplied.

## Query evidence

Local style references also use fresh native local style lists before cloud-dependent ID lookups. Optional CSS waits at most 2 seconds per node and 5 seconds per context; optional component/style/variable reference lookups wait at most 5 seconds each within a shared 10-second query budget. Available native data is returned with explicit issues when a supplementary read times out. The underlying native promise is not cancelled. These bounds apply to trusted metadata reads, not arbitrary scripts, writes or native image/video exports. Narrow the affected node/reference and read its actual result before relying on incomplete output.

Public queries report `sparse`, `truncated`, `issues`, `issueCount` and `issuesTruncated`, including field serialization budgets and caught native getter errors. File searches return continuation cursors; design-system component searches use page scope unless `scope="file"` is requested. A complete traversal with sparse fields is still incomplete evidence. Narrow the actual affected nodes/fields, or inspect the relevant native property with a read-only script.

`figma_status.scopedUnresolvedJobCount` counts the returned scope's unresolved jobs. `globalUnresolvedJobCount`, `jobCount` and `jobCounts` cover all retained history, including disconnected files; they do not establish a blocker in the selected file. Keep original records and inspect relevant operation IDs rather than clearing history.

PNG export metadata reports actual pixel dimensions and `fullyTransparent`; empty images warn without rejecting delivery. Alpha inspection handles non-interlaced 8-bit PNGs within a 64 MiB decoded budget; other encodings/inspection failures return `fullyTransparent: null` with a reason. Check ancestors' visibility, opacity, masks and clipping when the result is empty or unexpectedly small. These diagnostics do not assess design quality.

`nativeReads` summarizes measured native lookups, page loads, reference resolution, CSS and exports by call count, total/max elapsed time and slowest target ID. Reference resolution uses the native local variables/collections returned in this query before looking up references outside those results; no persistent reference cache is maintained. Failed queries retain measurements in `queryDiagnostics` and the raw method/target/error in logs. Use them to locate a slow or cloud-dependent step; do not blindly replay writes or infer cloud connectivity from the local bridge. `figma_capabilities(nodeId, methods)` probes whether exact dotted paths are callable, without resource enumeration. Global-only checks do not load nodes; node methods are unknown (`null`) when no explicit node or single native selection exists. Use `includeResources=true` only when actual motion-style/shader entries are needed: that opt-in can wait for cloud resources. Method presence does not establish an entitlement.

## API differences that matter

- Hosted conveniences (`node.query`, `node.set`, `node.screenshot`, `figma.createAutoLayout`, SF Symbol lookup) are separate from native methods. Public `figma.util.rgb`, `rgba` and `solidPaint` are available when the runtime exposes them; do not confuse the whole utility namespace with a hosted-only helper. There is no automatic remote page reset; preserve the user's active page, selection and viewport.
- Load existing text fonts before changing characters/style. For mixed fonts use the helper; do not overwrite the font just to make an edit work. For new text or a text style, load the chosen actual available font before assigning `fontName`, including `TextStyle.fontName`.
- Loading a font or `hasMissingFont=false` does not establish glyph coverage. When changing the text's language, verify the native rendering/export; successful `characters` assignment alone is insufficient. If the text disappears, inspect its render bounds and compare the actual desktop rendering before diagnosing the preview. Change the font only when the native rendering requires it, using an actual available face appropriate to the design.
- Append to the final parent before positioning. Set parent layout first. Resize fixed dimensions before setting HUG/FILL; FILL requires an auto-layout parent. `bridge.set` does not supply a missing parent.
- Paints and effects are immutable value arrays: clone, bind/change and reassign. Use actual variables/modes; never silently create a second token source.
- An instance's main component may be a variant. Read `componentPropertyDefinitions` on its parent `COMPONENT_SET`; local context returns `component.propertyOwner`. Property names include their native IDs; use returned names rather than guessing.
- Use `await bridge.resolve([{kind:"node",id}, ...])` with `node`, `style`, `variable` or `collection`. It returns live objects in input order. Pass related IDs together. Snapshots, checks and lookups can match several descendants inside one live instance. Use the complete IDs Figma returns. Check for missing values before writing. Each call reads the required local resource lists afresh. Individual lookups for unmatched IDs can require network access. Explicit page reads/searches load pages without activating them.
- Set `figma.skipInvisibleInstanceChildren` only inside the script that needs it. Each job starts with the native editor default. If a hidden instance child is missing, check the master and instance children before assuming deletion.
- Use a separate `outputDirectory` per file and revision. For a script calling `bridge.exportFile` or `bridge.screenshot`, pass `outputDirectory` to `figma_run` to save completed exports directly. If the job is pending, wait for completion with `figma_job`. Use `figma_export` with the original ID for later delivery or a new directory.
- For PNG/JPG delivery set `scale` explicitly, including `1` for full size. A supplied `maxDimension` can reduce it. Without a scale, single exports and previews default to a 1600 px limit. Batch downloads respect configured exports unless format or scale overrides them, with a 4096 px fallback. Check the delivered PNG dimensions and any transparency warning.
- Use `figma_navigate` for an actual page/selection/viewport change without GUI clicks. `figma_export_node(format="JSON_REST_V1")` exports REST-shaped native data through the usual verified-file delivery; it is not a .fig file or a guaranteed round-trip backup.
- These async methods can need Figma's cloud connection, even while the local bridge is online. A rejected lookup is not a null/not-found result. For a check restricted to the already loaded page, use its actual node collection; this cannot establish absence across unloaded pages. Log the node/page ID before a consequential async step so a later cloud failure can be located in the original receipt.
- Native fileKey may be absent. Connection/document IDs and titles are insufficient proof of a cloud file; verify its actual URL before `figma_file(action="bind")`.

Load the dedicated [FigJam](../../ysun-figma-figjam/SKILL.md), [Slides](../../ysun-figma-slides/SKILL.md), [prototype](../../ysun-figma-prototype/SKILL.md) or [motion](../../ysun-figma-motion/SKILL.md) workflow when relevant. Native shader application uses [shaders](shaders.md).

A `phase="preflight"` error means this request submitted no native job: correct its concrete input error. If `targetChange` is returned, read the current exact status and its expected/actual identities before resolving the intended target again. After reconnection, retrieve an already accepted operation by its original ID instead of reissuing it against the new instance. A failed reconciliation commit retains the original write barrier; retry that same confirmation after storage is available, without another native write. Interrupted waits retain the accepted job/operation ID. A `phase="receipt"` error means retrieval of the original operation failed, not that it never existed. A `phase="delivery"` error preserves the original native receipt, native status and any already saved exports; it does not mean the canvas operation failed. Use `figma_job(includePreviews=false)` to inspect that original receipt without downloading previews, or `figma_export` to an empty directory. Never rerun the native script to repair artifact delivery. After execution starts, inspect the original receipt and its logs before another write. Log created IDs before risky later setters. A partial result is evidence for recovery, not automatic rollback.

If a host cache path disappears after an upgrade, read figma_status.apiReferencePath and skillRootPath. These point to the single stable current installation, not a preserved old version.

## Closed or stale host transport

When the current installed tool exists but the host exposes an older catalog, or its transport is closed, locate `FIGMA_PLUGIN_STATE_DIR` or the default `~/.canvas-bridge`, then use `companion/current/scripts/run-node.sh` to call `companion/current/src/host/mcp.cjs`'s existing `callTool(name, arguments)` export. Read inputs from a JSON file instead of interpolating user content into shell source. Inspect the original operation ID through that same export before submitting again; keep its ID and payload. Inspect the same job/status/targeting fields and use `figma_export` or `figma_screenshot` for previews. Host rejection before submission is distinct from a native execution failure. This path uses the same grants and receipts, not another executor, and does not prove the host tool list has recovered. Verify ordinary tool discovery after refreshing the installed plugin; this package has no embedded Codex workbench.
