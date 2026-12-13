const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createExecution } = require('../src/host/execution.cjs');
const { createArtifacts } = require('../src/host/artifacts.cjs');
const { targetIdentity } = require('../src/host/targets.cjs');
const { readLedger } = require('./helpers/ledger.cjs');

const client = {
  id: 'kernel-client-1',
  fileKey: 'KernelFile12',
  documentId: 'a'.repeat(32),
  instanceId: 'kernel-instance-1',
  editorType: 'figma',
};
const input = (id, target = client) => ({
  id,
  source: 'return args;',
  args: { name: 'private script input' },
  assets: {},
  target: targetIdentity(target),
});
function fixture(t) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'figma-execution-store-'),
  );
  const databasePath = path.join(directory, 'operations.sqlite'),
    artifactDirectory = path.join(directory, 'artifacts'),
    artifacts = createArtifacts(artifactDirectory);
  let execution;
  const close = () => {
    execution?.close();
    execution = null;
  };
  t.after(() => {
    close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    databasePath,
    artifactDirectory,
    artifacts,
    close,
    get execution() {
      return execution;
    },
    open(extra = {}) {
      execution = createExecution({
        databasePath,
        artifacts,
        ...extra,
      });
      return execution;
    },
  };
}
function rejectWrites(file, sql) {
  const lock = new DatabaseSync(file);
  lock.exec(sql);
  return () => {
    lock.exec('DROP TRIGGER reject_change');
    lock.close();
  };
}
test('a long-lived ledger serializes shared files, deduplicates bursts and survives repeated reopen', (t) => {
  const f = fixture(t),
    other = {
      ...client,
      id: 'kernel-client-2',
      instanceId: 'kernel-instance-2',
    };
  let e = f.open();
  const first = input('stress-0-a');
  for (let batch = 0; batch < 600; batch++) {
    const requests = [
      input('stress-' + batch + '-a'),
      input('stress-' + batch + '-b', other),
    ];
    for (const request of requests) {
      assert.equal(e.submit(request, [client, other]).created, true);
      for (let duplicate = 0; duplicate < 2; duplicate++)
        assert.equal(e.submit(request, [client, other]).created, false);
    }
    const a = e.claim(targetIdentity(client));
    assert.equal(a.id, requests[0].id);
    assert.equal(
      e.claim(targetIdentity(other)),
      null,
      'only one native execution per cloud file',
    );
    const receipt = { ok: true, result: { value: batch } };
    e.complete(a.id, client.id, receipt);
    assert.equal(e.complete(a.id, client.id, receipt).result.value, batch);
    const b = e.claim(targetIdentity(other));
    assert.equal(b.id, requests[1].id);
    e.complete(b.id, other.id, receipt);
    if (batch % 50 === 49) {
      f.close();
      e = f.open();
    }
  }
  assert.equal(e.list().length, 200);
  assert.equal(
    e.submit(first, [client, other]).created,
    false,
    'retired operations remain deduplicated',
  );
  assert.equal(e.get(first.id).archived, true);
  assert.equal(e.claim(targetIdentity(client)), null);
});
test('receipt, terminal state and publication commit together; an aborted receipt retains its original claim', (t) => {
  const f = fixture(t),
    published = [];
  const e = f.open({
    onChange: () => published.push(readLedger(f.databasePath)),
  });
  e.submit(input('receipt-atomic-operation'), [client]);
  e.claim(targetIdentity(client));
  const original = e.get('receipt-atomic-operation');
  const unlock = rejectWrites(
    f.databasePath,
    `CREATE TRIGGER reject_change BEFORE UPDATE OF receipt ON operations
    BEGIN SELECT RAISE(ABORT, 'receipt commit aborted'); END;`,
  );
  try {
    assert.throws(
      () =>
        e.complete(original.id, client.id, {
          ok: true,
          result: { changed: true },
        }),
      /aborted/,
    );
    assert.deepEqual(e.get(original.id), original);
    assert.equal(
      e.get(original.id, { payload: true }).source,
      input(original.id).source,
    );
    assert.equal(
      published.length,
      2,
      'no uncommitted terminal event is published',
    );
  } finally {
    unlock();
  }
  const completed = e.complete(original.id, client.id, {
    ok: true,
    result: { changed: true },
  });
  assert.deepEqual(published.at(-1).jobs[0], completed);
  assert.deepEqual(
    e.complete(original.id, client.id, { ok: true, result: { changed: true } }),
    completed,
  );
  assert.equal(
    published.length,
    3,
    'a duplicate receipt does not create another event',
  );
  assert.equal(e.get(original.id, { payload: true }).source, undefined);
});
test('a write queued before an uncertain outcome stays blocked while inspection can proceed', (t) => {
  const f = fixture(t),
    e = f.open();
  e.submit(input('earlier-write'), [client]);
  e.submit(input('already-queued-write'), [client]);
  e.submit({ ...input('queued-inspection'), options: { readOnly: true } }, [
    client,
  ]);
  e.claim(targetIdentity(client));
  e.complete('earlier-write', client.id, {
    ok: false,
    outcomeUnknown: true,
    error: 'failed after mutation',
  });
  assert.throws(
    () => e.submit(input('later-write'), [client]),
    /unresolved outcome/,
  );
  assert.equal(e.claim(targetIdentity(client)).id, 'queued-inspection');
  e.complete('queued-inspection', client.id, {
    ok: true,
    result: { inspected: true },
  });
  assert.equal(e.claim(targetIdentity(client)), null);
  e.reconcile('earlier-write', {
    outcome: 'partially_applied',
    note: 'Inspected the affected node',
  });
  assert.equal(e.claim(targetIdentity(client)).id, 'already-queued-write');
});
function pendingComposition(t) {
  const e = fixture(t).open();
  const target = targetIdentity(client);
  e.submit(input('initial-tree'), [client]);
  e.submit(input('waiting-write'), [client]);
  e.claim(target);
  e.complete('initial-tree', client.id, {
    outcomeUnknown: true,
    error: 'interrupted',
    result: {
      composition: {
        snapshot: { format: 'figma.snapshot.v1', rootId: '0:1', resources: [] },
      },
    },
  });
  e.submit(
    { ...input('continue-tree'), options: { resumeFrom: 'initial-tree' } },
    [client],
  );
  return { e, target };
}
test('only the matching continuation passes the file barrier and settles it with its native receipt', (t) => {
  const { e, target } = pendingComposition(t);
  assert.equal(e.claim(target).id, 'continue-tree');
  assert.equal(e.get('initial-tree').reconciliation, undefined);
  assert.equal(e.claim(target), null);
  assert.throws(
    () => e.submit(input('unrelated-write'), [client]),
    /unresolved outcome/,
  );
  e.complete('continue-tree', client.id, {
    ok: true,
    result: { resumedFrom: 'initial-tree' },
  });
  assert.equal(
    e.get('initial-tree').reconciliation.outcome,
    'partially_applied',
  );
  assert.equal(e.claim(target).id, 'waiting-write');
});
test('at capacity the blocked file can still resume once, without admitting a backlog of continuations', (t) => {
  const e = fixture(t).open(),
    target = targetIdentity(client);
  for (let i = 0; i < 200; i++) e.submit(input('queued-' + i), [client]);
  assert.equal(e.claim(target).id, 'queued-0');
  const other = { ...client, id: 'other-client', fileKey: 'OtherFile' };
  e.submit(input('other-file', other), [other]);
  e.complete('queued-0', client.id, {
    outcomeUnknown: true,
    result: {
      composition: {
        snapshot: { format: 'figma.snapshot.v1', rootId: '0:1', resources: [] },
      },
    },
  });
  assert.equal(e.active().length, 200);
  assert.equal(e.claim(target), null);
  const resume = (id) =>
    e.submit({ ...input(id), options: { resumeFrom: 'queued-0' } }, [client]);
  resume('recover-first');
  assert.throws(() => resume('recover-second'), { code: 'FIGMA_QUEUE_FULL' });
  assert.equal(e.claim(target).id, 'recover-first');
  e.complete('recover-first', client.id, {
    ok: true,
    result: { resumedFrom: 'queued-0' },
  });
  assert.equal(e.claim(target).id, 'queued-1');
});
test('a queued continuation respects a later manual resolution', (t) => {
  const { e, target } = pendingComposition(t);
  e.reconcile('initial-tree', {
    outcome: 'applied',
    note: 'Completed manually.',
  });
  assert.equal(e.claim(target, 'continue-tree'), null);
  assert.equal(e.get('continue-tree').status, 'failed');
  assert.equal(e.claim(target).id, 'waiting-write');
});
test('claim failure rolls back all rejected targets and preserves queued payloads for exact delivery', (t) => {
  const f = fixture(t),
    e = f.open();
  const changed = { ...client, instanceId: 'kernel-instance-2' };
  e.submit(input('old-instance-queued'), [client]);
  e.submit(input('new-instance-queued', changed), [changed]);
  const unlock = rejectWrites(
    f.databasePath,
    `CREATE TRIGGER reject_change BEFORE UPDATE ON operations
    WHEN json_extract(NEW.record,'$.status')='running'
    BEGIN SELECT RAISE(ABORT, 'claim commit aborted'); END;`,
  );
  try {
    assert.throws(() => e.claim(targetIdentity(changed)), /aborted/);
    assert.equal(e.get('old-instance-queued').status, 'queued');
    assert.equal(e.get('new-instance-queued').status, 'queued');
    assert.equal(
      e.get('old-instance-queued', { payload: true }).source,
      input('').source,
    );
  } finally {
    unlock();
  }
  assert.equal(e.claim(targetIdentity(changed)).id, 'new-instance-queued');
  assert.equal(e.get('old-instance-queued').status, 'failed');
});
test('only committing a replacement receipt can retire an existing receipt or export', (t) => {
  const f = fixture(t),
    e = f.open();
  for (let i = 0; i < 200; i++) {
    const id = 'retention-original-' + i;
    e.submit(input(id), [client]);
    e.claim(targetIdentity(client));
    e.complete(id, client.id, { ok: true, result: { i } });
  }
  const original = e.get('retention-original-0');
  const exportDirectory = path.join(f.artifactDirectory, original.id);
  fs.mkdirSync(exportDirectory, { recursive: true });
  fs.writeFileSync(path.join(exportDirectory, 'proof.bin'), 'original bytes');
  const unlock = rejectWrites(
    f.databasePath,
    `CREATE TRIGGER reject_change BEFORE INSERT ON operations
    WHEN NEW.id='admission-after-retention'
    BEGIN SELECT RAISE(ABORT, 'admission commit aborted'); END;`,
  );
  try {
    assert.throws(
      () => e.submit(input('admission-after-retention'), [client]),
      /aborted/,
    );
    assert.deepEqual(e.get(original.id), original);
    assert.equal(e.get('admission-after-retention'), null);
    assert.equal(
      fs.readFileSync(path.join(exportDirectory, 'proof.bin'), 'utf8'),
      'original bytes',
    );
  } finally {
    unlock();
  }
  const replacement = 'admission-after-retention';
  e.submit(input(replacement), [client]);
  e.claim(targetIdentity(client));
  assert.deepEqual(e.get(original.id), original);
  const resume = rejectWrites(
    f.databasePath,
    `CREATE TRIGGER reject_change BEFORE UPDATE OF garbage ON operations
    WHEN NEW.garbage=1
    BEGIN SELECT RAISE(ABORT, 'retirement aborted'); END;`,
  );
  try {
    assert.throws(
      () => e.complete(replacement, client.id, { ok: true }),
      /aborted/,
    );
    assert.equal(e.get(replacement).status, 'running');
    assert.deepEqual(e.get(original.id), original);
    assert.equal(
      fs.readFileSync(path.join(exportDirectory, 'proof.bin'), 'utf8'),
      'original bytes',
    );
  } finally {
    resume();
  }
  e.complete(replacement, client.id, { ok: true });
  assert.equal(e.get(original.id).archived, true);
  e.cleanup(new Map());
  assert.equal(fs.existsSync(exportDirectory), false);
});
test('an abrupt process death recovers committed receipts and marks running writes unknown without replay', (t) => {
  const f = fixture(t);
  const program = `const {createExecution}=require(${JSON.stringify(require.resolve('../src/host/execution.cjs'))});
    const {createArtifacts}=require(${JSON.stringify(require.resolve('../src/host/artifacts.cjs'))});
    const directory=${JSON.stringify(f.artifactDirectory)}, client=${JSON.stringify(client)};
    const e=createExecution({databasePath:${JSON.stringify(f.databasePath)},artifacts:createArtifacts(directory)});
    e.submit(${JSON.stringify(input('crash-completed-operation'))},[client]); e.claim(${JSON.stringify(targetIdentity(client))});
    e.complete('crash-completed-operation',client.id,{ok:true,result:{proof:'committed before crash'}});
    e.submit(${JSON.stringify(input('crash-running-operation'))},[client]); e.claim(${JSON.stringify(targetIdentity(client))});
    process.kill(process.pid,'SIGKILL');`;
  const result = spawnSync(process.execPath, ['-e', program], {
    timeout: 5000,
  });
  assert.equal(result.signal, 'SIGKILL');
  const e = f.open();
  assert.equal(
    e.get('crash-completed-operation').result.proof,
    'committed before crash',
  );
  assert.equal(e.get('crash-running-operation').status, 'outcome_unknown');
  assert.equal(e.claim(targetIdentity(client)), null);
  assert.equal(
    e.get('crash-running-operation', { payload: true }).source,
    undefined,
  );
  assert.throws(
    () => e.submit(input('write-after-crash'), [client]),
    /unresolved outcome/,
  );
  e.submit({ ...input('read-after-crash'), options: { readOnly: true } }, [
    client,
  ]);
  assert.equal(e.claim(targetIdentity(client)).id, 'read-after-crash');
  for (const suffix of ['', '-wal', '-shm'])
    if (fs.existsSync(f.databasePath + suffix))
      assert.equal(fs.statSync(f.databasePath + suffix).mode & 0o777, 0o600);
});
test('same-file writes are reflected on each connected file session', () => {
  const { fileList } = require('../src/host/file-list.cjs');
  const another = {
    ...client,
    id: 'kernel-client-2',
    documentId: 'b'.repeat(32),
  };
  const unrelated = {
    ...client,
    id: 'unrelated-client',
    fileKey: 'OtherFile12',
  };
  const data = fileList(
    {
      clients: [client, another, unrelated].map((c) => ({
        ...c,
        connected: true,
      })),
      jobs: [
        {
          id: 'same-file-write',
          status: 'queued',
          target: targetIdentity(client),
          options: { readOnly: false },
        },
      ],
    },
    {
      status: 'ready',
      files: [client.fileKey, unrelated.fileKey].map((fileKey) => ({
        fileKey,
        name: fileKey,
      })),
    },
  );
  assert.deepEqual(
    data.files
      .find((f) => f.fileKey === client.fileKey)
      .sessions.map((s) => s.writing),
    [true, true],
  );
  assert.equal(
    data.files.find((f) => f.fileKey === unrelated.fileKey).sessions[0].writing,
    false,
  );
});

test('operation states across interruption, expiration and a real ledger reopen', (t) => {
  let cases = 0;
  const phases = [
    'queued',
    'claimed',
    'success',
    'failure',
    'uncertain',
    'reconciled',
  ];
  for (const readOnly of [false, true])
    for (const phase of phases)
      for (const interruption of ['session ended', 'deadline', 'restart']) {
        const f = fixture(t);
        let clock = 1000;
        let e = f.open({ now: () => clock });
        const id = 'matrix-operation';
        const request = { ...input(id), options: { readOnly } };
        e.submit(request, [client]);
        if (phase !== 'queued') e.claim(targetIdentity(client));
        if (phase === 'success')
          e.complete(id, client.id, { ok: true, result: { value: 42 } });
        if (phase === 'failure')
          e.complete(id, client.id, { ok: false, error: 'known failure' });
        if (phase === 'uncertain' || phase === 'reconciled')
          e.complete(id, client.id, {
            ok: false,
            outcomeUnknown: true,
            error: 'uncertain',
          });
        const reconciliation = { outcome: 'applied', note: 'verified fixture' };
        if (phase === 'reconciled') {
          const original = e.reconcile(id, reconciliation);
          clock++;
          assert.deepEqual(e.reconcile(id, reconciliation), original);
          assert.throws(
            () =>
              e.reconcile(id, { ...reconciliation, outcome: 'not_applied' }),
            /different reconciliation/,
          );
        }
        if (interruption === 'session ended')
          e.endInstance(client.id, 'closed');
        if (interruption === 'deadline') {
          clock += 700000;
          e.cleanup(new Map());
        }
        if (interruption === 'restart') {
          f.close();
          e = f.open({ now: () => clock });
        }
        const expected = {
          queued: 'failed',
          claimed: readOnly ? 'failed' : 'outcome_unknown',
          success: 'succeeded',
          failure: 'failed',
          uncertain: 'outcome_unknown',
          reconciled: 'outcome_unknown',
        }[phase];
        assert.equal(
          e.get(id).status,
          expected,
          [readOnly, phase, interruption].join('/'),
        );
        assert.equal(e.submit(request, [client]).created, false);
        assert.equal(e.claim(targetIdentity(client)), null);
        if (expected === 'outcome_unknown' && phase !== 'reconciled')
          assert.throws(
            () => e.submit(input('next-write'), [client]),
            /unresolved/,
          );
        else
          assert.equal(e.submit(input('next-write'), [client]).created, true);
        f.close();
        cases++;
      }
  assert.equal(cases, 36);
});
test('a connection transition gates every executor while preserving accepted duplicates', (t) => {
  const f = fixture(t);
  let blocked = false;
  const ledger = f.open({
    admit(expected) {
      if (blocked && expected.fileKey === client.fileKey)
        throw new Error('recovering');
    },
  });
  for (const kind of ['exec', 'rest', 'widget-connect']) {
    const request = { ...input('before-recovery-' + kind), kind };
    blocked = false;
    assert.equal(ledger.submit(request, [client]).created, true);
    blocked = true;
    assert.equal(ledger.submit(request, [client]).created, false);
    assert.throws(
      () =>
        ledger.submit({ ...request, id: 'during-recovery-' + kind }, [client]),
      /recovering/,
    );
  }
  assert.equal(ledger.active().length, 3);
});

test('indexed barriers agree with file identity across legacy, native and batch targets after recovery', (t) => {
  const f = fixture(t);
  const { sameFile } = require('../src/host/targets.cjs');
  const peers = [
    client,
    { ...client, id: 'copy-client', fileKey: 'CopyOtherFile123' },
    { ...client, id: 'dev-client', documentId: 'b'.repeat(32) },
    { ...client, id: 'legacy-client', fileKey: null },
    { ...client, fileKey: null, documentId: null },
    {
      ...client,
      id: 'batch-client',
      documentId: null,
      fileKey: null,
      fileKeys: ['CloudKey99', client.fileKey],
    },
    {
      ...client,
      id: 'other-batch',
      documentId: null,
      fileKey: 'OtherKey12',
      fileKeys: ['OtherKey12', 'OtherKey34'],
    },
  ];
  let ledger = f.open();
  for (const [i, owner] of peers.entries()) {
    const id = 'historical-write-' + i;
    ledger.submit(input(id, owner), [owner]);
    assert.equal(ledger.claim(targetIdentity(owner)).id, id);
    ledger.complete(id, owner.id, {
      ok: false,
      outcomeUnknown: true,
      error: 'missing response',
    });
    f.close();
    ledger = f.open();
    for (const [n, peer] of peers.entries()) {
      const next = input('later-write-' + i + '-' + n, peer);
      const submit = () => ledger.submit(next, [peer]);
      if (sameFile(targetIdentity(owner), targetIdentity(peer)))
        assert.throws(submit, (e) => e.blockingOperationIds?.includes(id));
      else {
        assert.equal(submit().created, true);
        ledger.cancelQueued(next.id, 'test finished');
      }
    }
    ledger.reconcile(id, { outcome: 'not_applied', note: 'fixture inspected' });
  }
});

test('a saturated file leaves bounded capacity for independent work and an inspection of a blocked write', (t) => {
  const e = fixture(t).open();
  const submit = (id, target, readOnly = false) =>
    e.submit({ ...input(id, target), options: { readOnly } }, [target]);
  const refuse = (...args) => {
    assert.throws(() => submit(...args), { code: 'FIGMA_QUEUE_FULL' });
    assert.equal(e.get(args[0]), null);
  };
  const copy = {
    ...client,
    id: 'other-connection',
    instanceId: 'another-instance',
  };
  const isolated = (i) => ({
    ...client,
    id: 'independent-' + i,
    fileKey: 'IsolatedFile' + i,
  });
  for (let i = 0; i < 200; i++) submit('hot-' + i, client);
  assert.equal(e.claim(targetIdentity(client)).id, 'hot-0');
  assert.equal(submit('hot-0', client).created, false);
  refuse('saturated-again', copy, true);
  refuse('saturated-batch', {
    ...isolated(0),
    fileKeys: [client.fileKey, 'IsolatedFile0'],
  });
  const independent = isolated(1);
  submit('independent-first', independent);
  assert.equal(e.claim(targetIdentity(independent)).id, 'independent-first');
  e.complete('independent-first', independent.id, {
    ok: true,
    result: { answer: 7 },
  });
  assert.equal(e.get('independent-first').result.answer, 7);
  e.complete('hot-0', client.id, {
    ok: false,
    outcomeUnknown: true,
    error: 'interrupted',
  });
  submit('independent-another', independent);
  submit('verify-interrupted', copy, true);
  refuse('extra-inspection', client, true);
  assert.equal(e.claim(targetIdentity(copy)).id, 'verify-interrupted');
  e.complete('verify-interrupted', copy.id, { ok: true });
  assert.equal(e.claim(targetIdentity(client)), null);
  for (let i = 2; i <= 9; i++) submit('independent-' + i, isolated(i));
  refuse('hard-limit', isolated(10));
  assert.equal(e.active().length, 208);
  assert.equal(e.get('hot-1').status, 'queued');
  assert.equal(e.get('hot-0').status, 'outcome_unknown');
});

test('receipt history follows file identity and settlement time independently of the status view and live queue', (t) => {
  const f = fixture(t);
  let time = 1_000;
  let e = f.open({ now: () => time });
  const local = { ...client, fileKey: null, id: 'local-unkeyed' };
  const cloudCopy = { ...client, fileKey: 'CloudCopy22', id: 'copied' };
  const batch = {
    ...client,
    fileKey: null,
    fileKeys: [client.fileKey, cloudCopy.fileKey],
    id: 'batch',
  };
  const edited = {
    ...client,
    id: 'new-connection',
    instanceId: 'second-instance',
  };
  const finish = (id, peer) => {
    e.submit(input(id, peer), [peer]);
    assert.equal(e.claim(targetIdentity(peer)).id, id);
    e.complete(id, peer.id, { ok: true, result: { value: id } });
  };
  for (const peer of [client, local, cloudCopy, batch]) finish(peer.id, peer);
  const directory = path.join(f.artifactDirectory, cloudCopy.id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'receipt.txt'), 'export');
  for (let i = 0; i < 200; i++) finish('edited-' + i, edited);
  e.cleanup(new Map());
  assert.equal(e.counts().succeeded, 203);
  assert.equal(e.list().length, 200);
  assert.equal(e.list().at(-1).result.value, 'edited-199');
  assert.equal(e.get(client.id).archived, true);
  f.close();
  e = f.open({ now: () => time });
  for (const peer of [local, cloudCopy, batch])
    assert.equal(e.get(peer.id).result.value, peer.id);
  const pending = input('queue-survives', edited);
  e.submit(pending, [edited]);
  assert.equal(e.list().length, 201);
  assert.equal(e.list().at(-1).id, pending.id);
  assert.equal(
    fs.readFileSync(path.join(directory, 'receipt.txt'), 'utf8'),
    'export',
  );
  time += 7 * 24 * 60 * 60 * 1000 + 1;
  e.cleanup(new Map());
  for (const peer of [local, cloudCopy, batch])
    assert.equal(e.get(peer.id).archived, true);
  assert.equal(e.get(pending.id).status, 'failed');
  assert.equal(fs.existsSync(directory), false);
});
