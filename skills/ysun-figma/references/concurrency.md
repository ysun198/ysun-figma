# Conditional edits and concurrent tasks

## Set a known value on one linked layer

Call `figma_edit` directly. Replace this example link with the user's exact node URL.

```json
{
  "figmaUrl": "https://www.figma.com/design/Example123/Screen?node-id=1-4",
  "expect": { "characters": "Register" },
  "set": { "characters": "Join" }
}
```

Use `name`, plain `characters`, `width`, `height`, parent-relative `x` and `y`, `visible`, `opacity` (0–1), `cornerRadius` or a single solid `fill` (#RRGGBB). Supply only desired fields. Include old values you relied on in `expect`, optionally with `parentId` and `type`. A change without an expectation uses the live state at execution. Two unconditional edits to one field apply in turn and the later value wins.

Read `job.result.value.before`, `after`, `changed` and `verified`. An empty changed list means the value already matched. Reuse `job.target` for another operation on that layer. On conflict, inspect `precondition.conflicts` for expected and actual values. Never drop the condition just to force the change through.

For a script or wider read, pass the original link to `figma_file(action="open", figmaUrl=...)` and reuse its `target`. A linked node becomes `bridge.root` even after another task changes selection. For a file-only target provide the reviewed `rootId`. Leave page, selection and viewport alone.

## Choose the write boundary

| Intent | Approach |
| --- | --- |
| Increase this frame's width by 8 | Read the live width and resize in one `figma_run`. Two such operations accumulate. |
| Decide the new width after reviewing several frames | Observe the fields used in the decision with `figma_snapshot`. Pass the returned job IDs in `ifUnchanged`. |
| Replace an image or insert an asset | Use `figma_upload_assets` with `nodeId` for replacement or `parentId` for insertion. Match the linked node. Snapshot any layout or paint dependencies. |
| Wait for another operation | Query `figma_job` with the original operationId. A wait timeout leaves the job active. |

## One live edit

For a linked frame, supply this body as `source` with `target` and a fresh UUID as `operationId`. Verify the resulting width and parent. If the layout controls size, inspect its sizing mode before changing it.

```js
const frame = bridge.root;
if (!frame || frame.type !== 'FRAME') throw new Error('Expected a frame');
const before = frame.width;
frame.resize(before + 8, frame.height);
return { id: frame.id, parent: frame.parent.id, before, width: frame.width };
```

On a script failure, `job.result.scene` shows bounded page-root IDs before and after execution. A linked root identifies its owning page. A different `activePageId` shows where raw creations may initially land. Inspect the affected descendants and any unfinished creations before reconciliation. An unchanged list of roots says nothing about changes inside a frame.

## When a decision spans calls

1. Read `figma_snapshot(target, resources=[{kind:"node", id:target.nodeId, fields:["width","layoutMode"]}])`. Use the actual ID. Examine `job.result.value` and retain the original `job.id`. A normal inspect or screenshot ID cannot serve as a snapshot.
2. Observe the resources that affect your decision. Use `children` for order, `characters` and formatting for text, `fills` for paint, and the relevant `variable`, `collection` or `style` resources for shared state. Dotted property paths are supported. Keep unrelated properties out of the condition.
3. Send `figma_run` with the same `target`, a new UUID, `ifUnchanged: [snapshotJobId]` and the edit. A unique snapshot root can supply `bridge.root` if no explicit root is present. Multiple roots need an explicit destination. Return actual node IDs, parent IDs and changed properties. Check the rendered result when appearance matters.

## Coordination and recovery

On this machine, native reads and edits on one file take turns. Separate files can progress in parallel. Keep one operation in flight per file when possible. Avoid long waits or an entire-file scan for one node. Preserve unrelated fields when assigning arrays. Prepare fonts and resources first, then repeat critical checks after awaits. `bridge.root` guides creation and `readOnly` is a trusted declaration. Arbitrary scripts retain full API access. Human edits, other plugins and remote sync can intervene. There is no script rollback.

- `FIGMA_WRITE_CONFLICT` or `FIGMA_PRECONDITION_FAILED` means the body did not run. Selected fields and node ancestry are checked before it starts. Read fresh data, merge newer work and use a new ID. No reconciliation is needed for this conflict.
- `FIGMA_TARGET_CHANGED` or `FIGMA_SNAPSHOT_UNAVAILABLE` requires verifying the original file and node, then taking fresh snapshots on that instance.
- `FIGMA_QUEUE_FULL` means the request was refused. Wait for existing jobs, then retry the same inputs. Keep the original ID if you supplied one.
- Inspect accepted, interrupted or uncertain operations with `figma_job(operationId=..., waitMs=20000)`. IDs are shared across sessions. An identical accepted request returns its receipt. Changing the payload under that ID is a conflict. For a partial `bridge.compose` tree, [continue with resumeFrom](../../ysun-figma-create-design/SKILL.md#continue-an-interrupted-tree) on the same instance. For other uncertain writes reopen the original file with the default profile if disconnected. Inspect the affected IDs, then use `figma_reconcile` with evidence. Never replay an uncertain write under another ID.
- Use a snapshot promptly. A file retains up to 200 settled results for up to seven days. Other files have separate histories. A burst on this same file can still expire old results.
- For a delivery error, recover available output with `figma_export`. An archived receipt retains the outcome after payloads and exports expire. Read the current nodes before a new export.
