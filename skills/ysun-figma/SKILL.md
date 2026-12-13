---
name: ysun-figma
description: Read, edit and export through ysun figma in Figma Desktop. Use for Figma links, native layout, text, components, motion, multi-session edits and recovery. 按链接改图层、改文案、多会话并发编辑、处理写入冲突、导出素材。
---

# ysun figma

Use local MCP tools for native canvas work in the current conversation. No REST token or GUI interaction is needed on the ordinary path.

## Choose the shortest complete edit

**One linked Design layer with known final values**. Call `figma_edit` directly with `figmaUrl` and `set`. It opens the file if needed, assigns an ID and verifies the change. For “change Register to Join” include `expect: {characters:"Register"}` and `set: {characters:"Join"}`. Include any observed values your decision depends on. Omit `expect` only for an unconditional change. Check `job.result.value` for the exact node, parent, changed fields and readback. Reuse `job.target` for that layer. For another layer in the same confirmed file, remove `nodeId` from a copy of the target and use the new explicit ID or a scoped search.

**New screen or complex group**. Start with [the complete creation and recovery example](../ysun-figma-create-design/SKILL.md). Use `await bridge.compose(tree)` for native frames, styled text, vectors and instances. For a composition receipt, fix the failed item and pass the original ID in `resumeFrom` on a fresh write. The native check verifies and acknowledges the existing layers in the same call.

**Native edits**. For an unpinned file call `figma_file(action="open", figmaUrl=...)`. Keep its target with the link. Resolve a requested selection once with `figma_inspect`. Set `rootId` and use `bridge.root` in one `figma_run` with a new UUID as `operationId`. Preserve the active page, viewport and selection. For decisions based on earlier reads take a `figma_snapshot` before deciding and use `ifUnchanged`. Return actual values, parents and IDs.

- Resolve a unique immediate child with `bridge.child(parent,type,name)`. For plain labels use `await bridge.setText([{parent,name,from,to}, ...])`. Check `applied`. Old copy is a condition, never a selector.
- Start a row or column with `bridge.autoLayout(direction,props,parent)`. Set several fields on one native node with `bridge.set(node,props)`. Prefer the existing instance or its main component over searching every page.
- For one trigger use `await bridge.updateReaction(node,trigger,actions=>nextActions)`. For a preview in the current job use `await bridge.screenshot(node)`.

See [native execution](references/native-execution.md) for details and [concurrent edits](references/concurrency.md) for cross-call decisions.

**Visual acceptance**. Use `figma_screenshot` for a bounded preview of typography, clipping and placement. For a single 2× PNG use `figma_export_node(target, nodeId, format="PNG", scale=2)`. For several renders together use `figma_download_assets(target, nodeIds, format="PNG", scale=2, includeRaw=false, includeVectors=false, outputDirectory=...)`. In `figma_inspect`, `figma_design_context` and `figma_download_assets`, add `pageId` to exact nodes to require every node to belong to that page. Check each delivered image’s pixel dimensions. Check actual interaction when requested. Report the exact file and affected nodes. A structural readback cannot establish appearance or cloud sync.

## Parallel work and recovery

Different files can overlap. Native calls in one file take turns. Never use navigation to partition tasks. A root guides creation and a snapshot protects observed fields and ancestry at entry. Scripts retain full access and have no rollback. Use `figma_navigate` only for an intended page/selection change.

On conflict, read `precondition.conflicts[].field` and `precondition.conflicts[].actual` directly from the error. Keep collaborators’ changes. For a lost reply, queued or running job, inspect `figma_job` with its original ID. For uncertain writes outside composition recovery, inspect the actual nodes and reconcile that operation before proceeding. Never duplicate an uncertain write. Use separate output directories per file and revision. Node IDs can repeat across files. If delivery fails after success, use `figma_export` with the original operation ID and a fresh directory.

## Find the smallest useful read

In a large file, first find the page with `figma_find_nodes(target, scope="file", types=["PAGE"], query="Programme")`. Pass the chosen node’s `id` as `pageId` for a bounded layer search. Use `figma_design_context` for structure, bindings and a preview, `figma_design_system` with multiple queries in one scoped call for reusable assets, `figma_download_assets` for originals, and `figma_motion` for real tracks. For each design system query, read `job.result.value.results[i].items` in request order. Follow child IDs and pagination when data is sparse. Keep the same target and options for a cursor. Edits can invalidate it.

`figma_api(query="改文案")` routes to native symbols and guides offline. `figma_api(workflow="edit")` returns the editing guide. Query an exact tool name for its installed schema. On a miss, use the [index](references/api-map.md) to identify the native concept. Check `figma_capabilities` when methods or editor support are uncertain. Hosted-only helpers and automatic page resets are unavailable locally.

| Task                                                         | Workflow                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| Editable screens, including source code → Figma              | [create-design](../ysun-figma-create-design/SKILL.md)                 |
| Variables, styles, components and variants                   | [design-system](../ysun-figma-design-system/SKILL.md)                 |
| Navigation, overlays and state interactions                  | [prototype](../ysun-figma-prototype/SKILL.md)                         |
| Boards and editable diagrams                                 | [FigJam](../ysun-figma-figjam/SKILL.md)                               |
| Decks, rows and slide grids                                  | [Slides](../ysun-figma-slides/SKILL.md)                               |
| Native keyframes, animation styles and motion implementation | [motion](../ysun-figma-motion/SKILL.md)                               |
| Figma → repository code, including SwiftUI                   | [design-to-code](../ysun-figma-design-to-code/SKILL.md)               |
| Local component-to-code mappings                             | [Code Connect](../ysun-figma-code-connect/SKILL.md)                   |
| Native shader application                                    | [shaders](references/shaders.md)                                      |
| Public template/reference research                           | `figma_community`; read [Community research](references/community.md) |
| Specs, Make and other hosted workflows                       | [capability boundaries](references/capabilities.md)                   |

## File and service boundaries

Use [files](../ysun-figma-files/SKILL.md) for directory sync, file creation, connection, native version checkpoints and recovery. Use [setup](../ysun-figma-setup/SKILL.md) for installation or missing prerequisites. For a loading file use `figma_file(action="status", fileKey=...)`. Reopen the original link after an instance change and take fresh snapshots. Use `figma_status.skillRootPath` to locate the active skills after an update.

For Widget, Dev Mode or Buzz see [native profiles](references/native-profiles.md). For supported cloud authoring reuse the host's official Figma connection. Consult [cloud APIs](references/cloud.md) before separate REST, SCIM or Discovery authorization. Permissions, plan gates and service limits still apply.
