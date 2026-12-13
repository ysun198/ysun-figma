const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { privateDirectory } = require('./state.cjs');
const { sameFile, targetIdentity } = require('./targets.cjs');

const MAX_RUN_MS = 10 * 60 * 1000;
const SHARED_CAPACITY = 200;
const RESERVED_CAPACITY = 8;
const STATUS_HISTORY = 200;
const RECEIPTS_PER_FILE = 200;
const TERMINAL_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// The index includes only work that can still block another file operation.
// The final overlap decision stays in sameFile, including mixed legacy IDs.
const fileBarrier =
  "archived=0 AND retention_at IS NULL AND status IN ('running','outcome_unknown')";
const cloudKey = "json_extract(record, '$.target.fileKey')";
const localDocument = "json_extract(record, '$.target.documentId')";
const batchKeys = "json_extract(record, '$.target.fileKeys')";
// Scheduling tests intersection. Retention needs one stable owner, even for a
// cross-file REST batch. Reconnecting a cloud file never changes its bucket.
const pendingWork = "archived=0 AND status IN ('queued','running')";
const retained = 'archived=0 AND retention_at IS NOT NULL';
const retentionScope = `CASE WHEN ${batchKeys} IS NOT NULL THEN 'batch'
  ELSE coalesce('file:' || ${cloudKey}, 'document:' || ${localDocument},
                'client:' || target_client, 'legacy') END`;
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'outcome_unknown']);
const resolved = (job) =>
  ['succeeded', 'failed'].includes(job.status) ||
  (job.status === 'outcome_unknown' && job.reconciledAt != null);
const canContinue = (job) =>
  job?.status === 'outcome_unknown' &&
  (!job.reconciliation || job.reconciliation.outcome === 'partially_applied');
const digest = (value) =>
  'sha256:' +
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const problem = (statusCode, message, details = {}) =>
  Object.assign(new Error(message), { statusCode, ...details });

// SQLite owns operation facts. Only undelivered script bodies live in memory;
// they are never a second ledger and are never replayed after a restart.
function createExecution({
  databasePath,
  now = Date.now,
  onChange = () => {},
  admit = () => {},
  onError = () => {},
  artifacts,
} = {}) {
  const { DatabaseSync } = require('node:sqlite');
  if (databasePath) {
    privateDirectory(path.dirname(databasePath));
    if (
      fs.existsSync(databasePath) &&
      fs.lstatSync(databasePath).isSymbolicLink()
    )
      throw new Error('operation database cannot be a symlink');
    const descriptor = fs.openSync(databasePath, 'a', 0o600);
    fs.closeSync(descriptor);
    fs.chmodSync(databasePath, 0o600);
  }
  const db = new DatabaseSync(databasePath || ':memory:');
  const statements = new Map(),
    payloads = new Map(),
    listeners = new Set();
  function statement(sql) {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  }
  const records = (sql, ...parameters) =>
    statement(sql)
      .all(...parameters)
      .map((row) => JSON.parse(row.record));
  // Bound the legacy full-status response independently of the number of files.
  // Individual receipts remain accessible by ID after they leave this view.
  const list = () =>
    statement(`SELECT record,receipt FROM operations WHERE rowid IN (
      SELECT rowid FROM operations WHERE archived=0 AND retention_at IS NULL
      UNION ALL SELECT rowid FROM (
        SELECT rowid FROM operations WHERE ${retained}
        ORDER BY retention_at DESC,rowid DESC LIMIT ${STATUS_HISTORY}
      )
    ) ORDER BY rowid`)
      .all()
      .map(decode);
  const active = () =>
    records(
      `SELECT record FROM operations WHERE ${pendingWork} ORDER BY rowid`,
    );
  const unresolved = () =>
    records(
      'SELECT record FROM operations WHERE archived=0 AND retention_at IS NULL ORDER BY rowid',
    );
  function decode(row) {
    const job = JSON.parse(row.record);
    if (row.receipt != null) job.result = JSON.parse(row.receipt);
    return job;
  }
  function get(id, { payload = false, result = true } = {}) {
    const row = statement(
      `SELECT record${result ? ', receipt' : ''} FROM operations WHERE id=?`,
    ).get(id);
    if (!row) return null;
    const job = decode(row);
    return payload ? { ...job, ...payloads.get(id) } : job;
  }
  function change(work) {
    const effects = [];
    const changed = [];
    let value;
    db.exec('BEGIN IMMEDIATE');
    try {
      value = work(
        function save(job, receipt) {
          statement(`INSERT INTO operations(id, record) VALUES(?, ?)
          ON CONFLICT(id) DO UPDATE SET record=excluded.record`).run(
            job.id,
            JSON.stringify(job),
          );
          if (receipt !== undefined)
            statement('UPDATE operations SET receipt=? WHERE id=?').run(
              receipt === null ? null : JSON.stringify(receipt),
              job.id,
            );
          if (job.archived)
            statement(
              'UPDATE operations SET receipt=NULL, garbage=1 WHERE id=?',
            ).run(job.id);
          changed.push(job);
          if (!job.archived && resolved(job)) retireExcess(job.id, save);
        },
        (effect) => effects.push(effect),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    for (const effect of effects) effect();
    if (changed.length) {
      onChange(changed);
      for (const listener of listeners) listener();
    }
    return value;
  }
  function transition(job, status, fields) {
    const allowed =
      job.status === 'queued'
        ? ['running', 'failed']
        : job.status === 'running' ||
            (!job.receiptHash &&
              job.clientId &&
              TERMINAL_STATES.has(job.status))
          ? [...TERMINAL_STATES]
          : [];
    if (!allowed.includes(status))
      throw problem(
        409,
        `cannot move operation from ${job.status} to ${status}`,
      );
    return { ...job, ...fields, status };
  }
  function interrupt(job, error) {
    return transition(
      job,
      job.status === 'queued' || job.options?.readOnly
        ? 'failed'
        : 'outcome_unknown',
      { finishedAt: now(), error },
    );
  }
  // Only a settled operation consumes history. Archive in the same transaction
  // as the receipt, including cancellation, restart and reconciliation paths.
  function retireExcess(id, save) {
    for (const job of records(
      `SELECT record FROM operations WHERE ${retained}
         AND ${retentionScope}=(SELECT ${retentionScope} FROM operations WHERE id=?)
       ORDER BY retention_at DESC,rowid DESC LIMIT -1 OFFSET ?`,
      id,
      RECEIPTS_PER_FILE,
    ))
      archive(job, save);
  }
  function archive(job, save) {
    save({
      ...Object.fromEntries(
        [
          'id',
          'payloadHash',
          'receiptHash',
          'kind',
          'status',
          'target',
          'createdAt',
          'finishedAt',
          'error',
          'reconciledAt',
          'reconciliation',
        ].map((key) => [key, job[key]]),
      ),
      archived: true,
      result: null,
    });
  }

  function collectGarbage() {
    const removed = [];
    for (const { id } of statement(
      'SELECT id FROM operations WHERE garbage=1',
    ).all()) {
      try {
        artifacts.remove(id);
        removed.push(id);
      } catch (error) {
        onError(error);
      }
    }
    if (removed.length)
      change(() => {
        for (const id of removed)
          statement('UPDATE operations SET garbage=0 WHERE id=?').run(id);
      });
  }
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version !== 0 && version !== 1)
      throw new Error('unsupported operation database');
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS operations(
        id TEXT PRIMARY KEY, record TEXT NOT NULL CHECK(json_valid(record)),
        receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
        status TEXT GENERATED ALWAYS AS (json_extract(record, '$.status')) STORED
          CHECK(status IN ('queued','running','succeeded','failed','outcome_unknown')),
        target_client TEXT GENERATED ALWAYS AS (json_extract(record, '$.target.clientId')) STORED,
        owner TEXT GENERATED ALWAYS AS (json_extract(record, '$.clientId')) STORED,
        archived INTEGER GENERATED ALWAYS AS (coalesce(json_extract(record, '$.archived'), 0)) STORED,
        retention_at INTEGER GENERATED ALWAYS AS (CASE
          WHEN json_extract(record, '$.status') IN ('succeeded','failed')
            THEN json_extract(record, '$.finishedAt')
          WHEN json_extract(record, '$.status')='outcome_unknown'
            THEN json_extract(record, '$.reconciledAt') END) STORED,
        garbage INTEGER NOT NULL DEFAULT 0 CHECK(garbage IN (0,1))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS active_status ON operations(status) WHERE archived=0;
      CREATE INDEX IF NOT EXISTS client_queue ON operations(target_client) WHERE status='queued' AND archived=0;
      CREATE INDEX IF NOT EXISTS queue_expiry ON operations(json_extract(record, '$.expiresAt')) WHERE status='queued' AND archived=0;
      CREATE INDEX IF NOT EXISTS active_file_targets ON operations(
        status, target_client, ${cloudKey}, ${localDocument}, ${batchKeys}
      ) WHERE ${fileBarrier};
      CREATE INDEX IF NOT EXISTS retention ON operations(retention_at) WHERE ${retained};
      CREATE INDEX IF NOT EXISTS file_retention ON operations(${retentionScope}, retention_at) WHERE ${retained};
      CREATE INDEX IF NOT EXISTS unsettled ON operations(retention_at) WHERE archived=0 AND retention_at IS NULL;
      CREATE INDEX IF NOT EXISTS garbage_queue ON operations(garbage) WHERE garbage=1;
      PRAGMA user_version=1;`);
    change((save) => {
      for (const job of records(
        "SELECT record FROM operations WHERE status IN ('queued','running') AND archived=0",
      ))
        save(interrupt(job, 'relay restarted; this job will not be replayed'));
    });
    collectGarbage();
  } catch (error) {
    db.close();
    throw error;
  }
  function fileWork(target) {
    // A single-file request only needs possible identity overlaps and multi-file
    // operations. A batch may touch any live target. Keep both paths conservative.
    // The plain status index would decode unrelated historical JSON records.
    const activeSql =
      'SELECT record FROM operations INDEXED BY active_file_targets WHERE ' +
      fileBarrier;
    const candidates = target.fileKeys?.length
      ? records(activeSql)
      : records(
          activeSql +
            ` AND (target_client=? OR ${cloudKey}=? OR ${localDocument}=? OR ${batchKeys} IS NOT NULL)`,
          target.clientId ?? null,
          target.fileKey ?? null,
          target.documentId ?? null,
        );
    return candidates.filter((job) => sameFile(job.target, target));
  }
  const blocking = (target) =>
    fileWork(target).filter(
      (job) => job.status === 'outcome_unknown' && job.reconciledAt == null,
    );
  // Read the next candidate lazily. Failed targets and blocked writes may be
  // skipped, so a plain LIMIT 1 would prevent same-file recovery reads.
  function* queuedJobs(clientId, operationId) {
    const queued =
      "FROM operations WHERE target_client=? AND status='queued' AND archived=0";
    if (operationId) {
      yield* records(
        'SELECT record ' + queued + ' AND id=?',
        clientId,
        operationId,
      );
      return;
    }
    const next = statement(
      'SELECT rowid, record ' + queued + ' AND rowid>? ORDER BY rowid LIMIT 1',
    );
    let row = next.get(clientId, 0);
    while (row) {
      yield JSON.parse(row.record);
      row = next.get(clientId, row.rowid);
    }
  }
  // Use the same rule for admission and delivery. A matching continuation
  // can settle its own barrier, never a different unconfirmed write.
  function canPass(options, barriers) {
    return (
      options?.readOnly === true ||
      barriers.every((job) => job.id === options?.resumeFrom)
    );
  }
  // At saturation reserve one runnable request for an idle or blocked file.
  // Queued writes that cannot pass do not compete with their own recovery.
  function hasCapacity(target, barriers) {
    const { pending } = statement(
      `SELECT count(*) AS pending FROM operations WHERE ${pendingWork}`,
    ).get();
    if (pending < SHARED_CAPACITY) return true;
    if (pending >= SHARED_CAPACITY + RESERVED_CAPACITY) return false;
    for (const { record } of statement(
      `SELECT record FROM operations WHERE ${pendingWork}`,
    ).iterate()) {
      const job = JSON.parse(record);
      if (!sameFile(job.target, target)) continue;
      if (job.status === 'running' || canPass(job.options, barriers))
        return false;
    }
    return true;
  }
  // Confirm the old receipt in the same transaction as the native reply.
  // Submission or a failed precondition alone cannot settle the old write.
  function confirmContinuation(job, result, save) {
    const id = job.options?.resumeFrom;
    if (!id || result?.resumedFrom !== id) return;
    const original = get(id, { result: false });
    if (!original || original.reconciliation) return;
    save({
      ...original,
      reconciledAt: now(),
      reconciliation: {
        outcome: 'partially_applied',
        note: 'Native composition verified the original layers in ' + job.id,
      },
    });
  }
  function observedInputs(input, expected) {
    const references = input.options?.ifUnchanged || [];
    if (
      !Array.isArray(references) ||
      references.length > 20 ||
      references.some((id) => typeof id !== 'string')
    )
      throw problem(
        400,
        'ifUnchanged must contain up to 20 snapshot operation IDs',
      );
    const unavailable = (id) =>
      problem(
        409,
        'Snapshot is unavailable or expired; read it again with figma_snapshot: ' +
          id,
        { code: 'FIGMA_SNAPSHOT_UNAVAILABLE' },
      );
    function receiptSnapshot(id, resume = false) {
      const previous = get(id);
      if (!previous || previous.archived) throw unavailable(id);
      const snapshot = resume
        ? previous.result?.composition?.snapshot
        : previous.result?.value;
      if (
        resume &&
        (input.options.readOnly ||
          !canContinue(previous) ||
          !snapshot ||
          (input.options.rootId && input.options.rootId !== snapshot.rootId))
      )
        throw problem(
          409,
          'resumeFrom requires an interrupted composition at its original parent',
        );
      if (
        snapshot?.format !== 'figma.snapshot.v1' ||
        (!resume &&
          (previous.status !== 'succeeded' ||
            !previous.options?.readOnly ||
            !previous.options.snapshot))
      )
        throw unavailable(id);
      if (
        digest(
          targetIdentity({ ...previous.target, id: previous.target.clientId }),
        ) !== digest(expected)
      )
        throw problem(
          409,
          'Snapshot belongs to another file or native instance; take a fresh snapshot',
          { code: 'FIGMA_SNAPSHOT_UNAVAILABLE' },
        );
      return snapshot;
    }
    const snapshots = references.map((id) => receiptSnapshot(id));
    const resumeFrom = input.options?.resumeFrom;
    const continuation = resumeFrom ? receiptSnapshot(resumeFrom, true) : null;
    if (continuation) snapshots.push({ ...continuation, composition: true });
    if (Buffer.byteLength(JSON.stringify(snapshots)) > 4 * 1024 * 1024)
      throw problem(
        413,
        'Observed data exceeds 4 MiB; snapshot smaller properties',
      );
    const roots = [
      ...new Set(snapshots.map((item) => item.rootId).filter(Boolean)),
    ];
    const rootId =
      input.options?.rootId ||
      continuation?.rootId ||
      (roots.length === 1 ? roots[0] : null);
    if (input.options?.requireRoot && !rootId)
      throw problem(
        409,
        'Asset insertion requires parentId or one unambiguous snapshot root.',
      );
    return { references, snapshots, rootId };
  }
  return {
    get,
    list,
    active,
    unresolved,
    counts() {
      return Object.fromEntries(
        statement(
          'SELECT status, count(*) AS total FROM operations WHERE archived=0 GROUP BY status',
        )
          .all()
          .map(({ status, total }) => [status, total]),
      );
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    assetIds() {
      return new Set(
        [...payloads.values()].flatMap((payload) =>
          Object.values(payload.assets || {}).map((asset) => asset.assetId),
        ),
      );
    },
    recovery(clientId) {
      const work = records(
        "SELECT record FROM operations WHERE owner=? AND status IN ('running','outcome_unknown') AND archived=0",
        clientId,
      );
      return {
        active: work
          .filter((job) => job.status === 'running')
          .map((job) => job.id),
        unresolved: work
          .filter(
            (job) =>
              job.status === 'outcome_unknown' && job.reconciledAt == null,
          )
          .map((job) => job.id),
      };
    },
    submit(input, clients) {
      const expected = input.target;
      const payloadHash = digest({
        source: input.source,
        args: input.args,
        assets: input.assets,
        target: expected,
        options: input.options || {},
      });
      return change((save, after) => {
        const existing = get(input.id);
        if (existing) {
          if (existing.payloadHash !== payloadHash)
            throw problem(
              409,
              'operationId already refers to another request',
              { code: 'OPERATION_ID_CONFLICT' },
            );
          return { job: existing, created: false };
        }
        // All executors enter here after deduplication. A lifecycle change must
        // block new work, never a lookup of an already accepted operation.
        admit(expected);
        const client = clients.find(
          (client) => client.id === expected.clientId,
        );
        if (!client)
          throw problem(
            409,
            'no matching connected Figma session; open the plugin and pair it first',
            { clients },
          );
        if (client.needsPluginUpdate)
          throw problem(
            409,
            'The native plugin is outdated; reconnect it before submitting new operations',
          );
        const actual = targetIdentity(client);
        if (digest(actual) !== digest(expected))
          throw problem(
            409,
            'the resolved Figma target changed before submission; inspect the current file and resolve it again',
            { expected, actual },
          );
        // Only the operation being continued may pass its own barrier.
        // observedInputs binds that exception to a real composition receipt.
        const blocked = blocking(expected);
        if (!canPass(input.options, blocked))
          throw problem(
            409,
            'this client has an unresolved outcome; inspect the file and reconcile the original operation',
            { blockingOperationIds: blocked.map((job) => job.id) },
          );
        if (!hasCapacity(expected, blocked))
          throw problem(
            429,
            'native queue is full; wait for pending operations',
            { code: 'FIGMA_QUEUE_FULL' },
          );
        const { references, snapshots, rootId } = observedInputs(
          input,
          expected,
        );
        const job = {
          id: input.id,
          kind: input.kind || 'exec',
          payloadHash,
          sourceHash: digest(input.source),
          status: 'queued',
          target: {
            ...expected,
            fileName: client.fileName,
            runtimeVersion: client.runtimeVersion,
            nativeBuild: client.nativeBuild,
          },
          options: {
            readOnly: input.options?.readOnly === true,
            operationId: input.id,
            commitUndo: input.options?.commitUndo !== false,
            ...(input.options?.snapshot ? { snapshot: true } : {}),
            ...(references.length ? { ifUnchanged: references } : {}),
            ...(input.options?.resumeFrom
              ? { resumeFrom: input.options.resumeFrom }
              : {}),
            ...(rootId ? { rootId } : {}),
          },
          createdAt: now(),
          expiresAt:
            now() +
            Math.max(
              1000,
              Math.min(
                MAX_RUN_MS,
                Number.isFinite(input.expiresInMs) ? input.expiresInMs : 120000,
              ),
            ),
          startedAt: null,
          finishedAt: null,
          clientId: null,
          result: null,
          error: null,
        };
        save(job);
        after(() =>
          payloads.set(job.id, {
            source: input.source,
            args: input.args,
            assets: input.assets,
            ...(snapshots.length
              ? {
                  options: {
                    ...job.options,
                    observations: snapshots,
                  },
                }
              : {}),
          }),
        );
        return { job, created: true };
      });
    },
    claim(target, operationId) {
      return change((save, after) => {
        const work = fileWork(target);
        if (work.some((job) => job.status === 'running')) return null;
        for (const job of queuedJobs(target.clientId, operationId)) {
          if (now() >= job.expiresAt) {
            save(interrupt(job, 'job expired before delivery'));
            after(() => payloads.delete(job.id));
            continue;
          }
          const original = targetIdentity({
            ...job.target,
            id: job.target.clientId,
          });
          if (digest(original) !== digest(target)) {
            save(
              interrupt(
                job,
                'the original plugin target changed before this operation started',
              ),
            );
            after(() => payloads.delete(job.id));
            continue;
          }
          if (!canPass(job.options, work)) continue;
          // An operator may have settled the original differently while this
          // continuation waited behind a read. Respect that decision.
          if (
            job.options.resumeFrom &&
            !canContinue(get(job.options.resumeFrom, { result: false }))
          ) {
            save(
              interrupt(job, 'The original composition is no longer partial'),
            );
            after(() => payloads.delete(job.id));
            continue;
          }
          const claimed = transition(job, 'running', {
            clientId: target.clientId,
            startedAt: now(),
          });
          save(claimed);
          return { ...claimed, ...payloads.get(job.id) };
        }
        return null;
      });
    },
    cancelQueued(id, reason) {
      return change((save, after) => {
        const job = get(id);
        if (job.status !== 'queued') return job;
        const cancelled = interrupt(job, reason);
        save(cancelled);
        after(() => payloads.delete(id));
        return cancelled;
      });
    },
    complete(id, clientId, body) {
      return change((save, after) => {
        const job = get(id, { result: false });
        if (!job || job.archived) throw problem(404, 'job was not found');
        if (job.clientId !== clientId)
          throw problem(409, 'job is owned by another plugin client');
        for (const file of body.result?.exports || []) {
          const stored = artifacts.describe(job.id, file.name);
          if (stored.sha256 !== file.sha256 || stored.size !== file.size)
            throw problem(409, 'export receipt does not match saved bytes');
        }
        const status = body.outcomeUnknown
          ? 'outcome_unknown'
          : body.ok === true
            ? 'succeeded'
            : 'failed';
        const receiptHash = digest({
          status,
          result: body.result || null,
          error: body.error || null,
        });
        if (job.receiptHash) {
          if (job.receiptHash !== receiptHash)
            throw problem(409, 'conflicting receipt for a completed job');
          return get(id);
        }
        const stored = body.ok === true || !!body.result;
        const completed = transition(job, status, {
          finishedAt: now(),
          receiptHash,
          error:
            body.ok === true
              ? null
              : String(body.error || 'Figma operation failed'),
          ...(stored ? { resultStored: true } : {}),
        });
        confirmContinuation(job, body.result, save);
        save(completed, stored ? body.result || {} : null);
        after(() => payloads.delete(id));
        return { ...completed, result: stored ? body.result || {} : null };
      });
    },
    reconcile(id, { outcome, note }) {
      if (
        !['applied', 'partially_applied', 'not_applied'].includes(outcome) ||
        typeof note !== 'string' ||
        !note.trim() ||
        note.length > 2000
      )
        throw problem(
          400,
          'provide applied, partially_applied or not_applied and a note describing the canvas inspection',
        );
      return change((save) => {
        const job = get(id, { result: false });
        if (!job || job.archived || job.status !== 'outcome_unknown')
          throw problem(409, 'only an uncertain operation can be reconciled');
        if (job.reconciliation) {
          if (
            job.reconciliation.outcome !== outcome ||
            job.reconciliation.note !== note.trim()
          )
            throw problem(
              409,
              'the original operation already has a different reconciliation',
            );
          return get(id);
        }
        save({
          ...job,
          reconciledAt: now(),
          reconciliation: { outcome, note: note.trim() },
        });
        return get(id);
      });
    },
    endInstance(clientId, error) {
      change((save, after) => {
        for (const job of records(
          `SELECT record FROM operations WHERE archived=0 AND
          ((status='running' AND owner=?) OR (status='queued' AND target_client=?))`,
          clientId,
          clientId,
        )) {
          save(
            interrupt(
              job,
              job.status === 'queued'
                ? 'the original plugin window closed before this operation started'
                : error,
            ),
          );
          after(() => payloads.delete(job.id));
        }
      });
    },
    cleanup(clients, locallyRunning = () => false) {
      let next = Infinity;
      change((save, after) => {
        // Only materialize expired queued jobs. The expression index supplies
        // the next timer without decoding every queued script's metadata.
        const queued = "FROM operations WHERE status='queued' AND archived=0";
        for (const job of records(
          'SELECT record ' +
            queued +
            " AND json_extract(record, '$.expiresAt')<=?",
          now(),
        )) {
          save(interrupt(job, 'job expired before delivery'));
          after(() => payloads.delete(job.id));
        }
        next =
          statement(
            "SELECT min(json_extract(record, '$.expiresAt')) AS deadline " +
              queued,
          ).get().deadline ?? Infinity;
        for (const job of records(
          "SELECT record FROM operations WHERE status='running' AND archived=0",
        )) {
          // A local executor owns its promise until the bounded transport settles.
          // Native clients instead have a renewable remote session and deadline.
          if (locallyRunning(job.id)) continue;
          const client = clients.get(job.clientId);
          const deadline = Math.min(
            client?.expiresAt ?? now(),
            job.startedAt + MAX_RUN_MS,
          );
          if (now() >= deadline) {
            save(
              interrupt(
                job,
                job.options.readOnly
                  ? 'read interrupted by session end or execution deadline'
                  : 'session ended or execution deadline exceeded; inspect the file before another write',
              ),
            );
            after(() => payloads.delete(job.id));
          } else next = Math.min(next, deadline);
        }
        for (const job of records(
          `SELECT record FROM operations WHERE ${retained} AND retention_at<?`,
          now() - TERMINAL_JOB_TTL_MS,
        ))
          archive(job, save);
      });
      collectGarbage();
      const earliest = statement(
        `SELECT min(retention_at) AS earliest FROM operations WHERE ${retained}`,
      ).get().earliest;
      const garbage = statement(
        'SELECT id FROM operations WHERE garbage=1 LIMIT 1',
      ).get();
      return Math.min(
        next,
        earliest === null ? Infinity : earliest + TERMINAL_JOB_TTL_MS + 1,
        garbage ? now() + 60000 : Infinity,
      );
    },
    close() {
      listeners.clear();
      payloads.clear();
      db.close();
    },
  };
}
module.exports = {
  createExecution,
  MAX_RUN_MS,
  TERMINAL_STATES,
  resolved,
  digest,
};
