// Run explicitly with node --test test/bench-concurrency.cjs after a build.
// The native API is a fixture. No live Desktop editor or user ledger is used.
const assert = require('node:assert/strict');
const test = require('node:test');
const { connected } = require('./helpers/connected.cjs');
const { sessions } = require('./helpers/sessions.cjs');
const { randomUUID } = require('node:crypto');
const { createExecution } = require('../build/plugin/src/host/execution.cjs');
const { targetIdentity } = require('../build/plugin/src/host/targets.cjs');
// Optional unrelated retained writes. Seed a private ledger via the same
// submission, claim and completion path before starting the companion.
const history = Number(process.env.BENCH_UNRESOLVED || 0);
function seed(databasePath) {
  assert.ok(Number.isSafeInteger(history) && history >= 0 && history <= 200);
  if (!history) return;
  const ledger = createExecution({ databasePath });
  try {
    for (let i = 0; i < history; i++) {
      const client = {
        id: randomUUID(),
        instanceId: randomUUID(),
        // Older records can carry only a client ID or local document ID.
        fileKey: null,
        documentId: i === 0 ? randomUUID() : null,
        editorType: 'figma',
      };
      const target = targetIdentity(client),
        id = randomUUID();
      ledger.submit({ id, target, source: 'return 0;', args: {}, assets: {} }, [
        client,
      ]);
      assert.equal(ledger.claim(target).id, id);
      ledger.complete(id, client.id, {
        ok: false,
        outcomeUnknown: true,
        error: 'unrelated synthetic write',
      });
    }
  } finally {
    ledger.close();
  }
}
const percentile = (sorted, p) =>
  Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(1));
test('isolated multi-process throughput and latency', async (t) => {
  const first = await connected(t, { seed });
  const files = [first, await first.addFile('FixtureFile34')];
  const calls = await sessions(t, first.directory, 4);
  const targets = files.map((f) => ({
    clientId: f.clientId,
    fileKey: f.fileKey,
    rootId: f.figma.createFrame().id,
  }));
  const rounds = 5,
    total = 96;
  async function batch(fileCount, depth, count) {
    const latencies = [];
    const start = performance.now();
    await Promise.all(
      calls.map(async (call, i) => {
        const target = targets[i % fileCount];
        for (let n = 0; n < count / calls.length; n += depth) {
          await Promise.all(
            Array.from({ length: depth }, async () => {
              const before = performance.now();
              const result = await call('figma_run', {
                ...target,
                operationId: randomUUID(),
                source:
                  'const n=bridge.root; n.resize(n.width+1,n.height); return n.id;',
              });
              assert.equal(result.job.status, 'succeeded');
              assert.equal(result.job.result.value, target.rootId);
              assert.equal(result.job.target.fileKey, target.fileKey);
              latencies.push(performance.now() - before);
            }),
          );
        }
      }),
    );
    return { duration: performance.now() - start, latencies };
  }
  for (const count of [1, 2]) {
    await batch(count, 1, 8);
    for (const depth of [1, 24]) {
      const before = files.map((f) => f.initial.children[0].width);
      const elapsed = [],
        latencies = [];
      for (let trial = 0; trial < rounds; trial++) {
        const result = await batch(count, depth, total);
        elapsed.push(result.duration);
        latencies.push(...result.latencies);
      }
      files.forEach((f, i) =>
        assert.equal(
          f.initial.children[0].width - before[i],
          i < count ? (rounds * total) / count : 0,
        ),
      );
      elapsed.sort((a, b) => a - b);
      latencies.sort((a, b) => a - b);
      t.diagnostic(
        JSON.stringify({
          files: count,
          history,
          parallel: depth * calls.length,
          rounds,
          total,
          medianBatchMs: percentile(elapsed, 0.5),
          p50Ms: percentile(latencies, 0.5),
          p95Ms: percentile(latencies, 0.95),
        }),
      );
    }
  }
  assert.equal(
    (await calls[0]('figma_status', { scope: 'all' })).globalUnresolvedJobCount,
    history,
  );
});
