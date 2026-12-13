const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ensureDesktop,
  connectDesktop,
  launchDesktop,
  readDesktopFiles,
  observeDesktop,
} = require('../src/host/desktop.cjs');
test(
  'redirected HOME cannot take over the logged-in Desktop',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-isolated-'));
    const previous = process.env.HOME;
    t.after(() => {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
    });
    process.env.HOME = home;
    await assert.rejects(ensureDesktop(), /desktop_registration_home_mismatch/);
    assert.deepEqual(fs.readdirSync(home), []);
  },
);
test('passive Desktop observation does not create a session or launch an application', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-passive-status-'));
  const previous = process.env.FIGMA_PLUGIN_STATE_DIR;
  process.env.FIGMA_PLUGIN_STATE_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.FIGMA_PLUGIN_STATE_DIR;
    else process.env.FIGMA_PLUGIN_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(
    observeDesktop(),
    /desktop_(?:not_running|restart_required)/,
  );
  assert.deepEqual(fs.readdirSync(root), []);
});
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-pipe-test-'));
  const before = process.env.FIGMA_PLUGIN_STATE_DIR;
  process.env.FIGMA_PLUGIN_STATE_DIR = root;
  const directory = path.join(root, 'desktop/.session-fixture');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const pipes = ['input', 'output'].map((name) => path.join(directory, name));
  execFileSync('/usr/bin/mkfifo', ['-m', '600', ...pipes]);
  const fds = pipes.map((p) => fs.openSync(p, 'r+'));
  const source = `const fs=require('node:fs');const input=fs.openSync(${JSON.stringify(pipes[0])},fs.constants.O_RDWR|fs.constants.O_NONBLOCK);let buffer='';setInterval(()=>{const chunk=Buffer.alloc(65536);try {let n;while((n=fs.readSync(input,chunk,0,chunk.length,null))){buffer+=chunk.subarray(0,n).toString();let end;while((end=buffer.indexOf('\\0'))!==-1){const m=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);fs.writeSync(4,JSON.stringify({id:m.id,result:{method:m.method,echo:m.params.value}})+'\\0');}}}catch(e){if(e.code!=='EAGAIN')throw e;}},5);`;
  const peer = spawn(process.execPath, ['-e', source], {
    stdio: ['ignore', 'ignore', 'inherit', ...fds],
  });
  fds.forEach((fd) => fs.closeSync(fd));
  await new Promise((resolve, reject) => {
    peer.once('spawn', resolve);
    peer.once('error', reject);
  });
  t.after(async () => {
    peer.kill('SIGTERM');
    await new Promise((resolve) =>
      peer.exitCode !== null || peer.signalCode !== null
        ? resolve()
        : peer.once('exit', resolve),
    );
    if (before === undefined) delete process.env.FIGMA_PLUGIN_STATE_DIR;
    else process.env.FIGMA_PLUGIN_STATE_DIR = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    peer,
    start: async () => ({ pid: peer.pid, directory }),
    lock: path.join(root, 'desktop/.reader-lock'),
  };
}
test('real FIFO transport releases its dangling owner symlink and reconnects without quitting the peer', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) {
    const pipe = await connectDesktop({ start: f.start });
    assert.equal(
      (await pipe.call('Target.getTargets')).method,
      'Target.getTargets',
    );
    await assert.rejects(connectDesktop({ start: f.start }), /reader_busy/);
    pipe.close();
    assert.throws(() => fs.lstatSync(f.lock), { code: 'ENOENT' });
    process.kill(f.peer.pid, 0);
  }
});
test('Desktop file status reads exact URLs without navigation and preserves duplicate instances', async () => {
  const calls = [];
  let closed = false;
  const result = await readDesktopFiles({
    fileKey: 'CloudFile12',
    connect: async () => ({
      async call(method, params = {}, sessionId) {
        calls.push({ method, params, sessionId });
        if (method === 'Target.getTargets')
          return {
            targetInfos: [
              {
                type: 'page',
                targetId: 'home',
                url: 'https://www.figma.com/files',
              },
              {
                type: 'page',
                targetId: 'wrong-origin',
                url: 'https://example.com/design/CloudFile12',
              },
              {
                type: 'page',
                targetId: 'other',
                url: 'https://www.figma.com/design/OtherFile12',
              },
              ...['first', 'second'].map((targetId) => ({
                type: 'page',
                targetId,
                url: 'https://www.figma.com/design/CloudFile12/Test?t=tracking',
              })),
            ],
          };
        if (method === 'Target.attachToTarget')
          return { sessionId: params.targetId };
        if (method === 'Runtime.enable') return {};
        if (method === 'Runtime.evaluate')
          return {
            result: {
              value: {
                url: 'https://www.figma.com/design/CloudFile12/Test?t=tracking',
                openFileKey: 'CloudFile12',
                documentReady: 'complete',
                editorLoaded: sessionId === 'first',
                documentVisible: sessionId === 'second',
              },
            },
          };
        if (method === 'Target.detachFromTarget') return {};
        assert.fail('Unexpected Desktop mutation: ' + method);
      },
      close() {
        closed = true;
      },
    }),
  });
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.files.map((f) => [
      f.targetId,
      f.fileKey,
      f.editorLoaded,
      f.documentVisible,
    ]),
    [
      ['first', 'CloudFile12', true, false],
      ['second', 'CloudFile12', false, true],
    ],
  );
  assert(
    result.files.every(
      (f) => f.url === 'https://www.figma.com/design/CloudFile12/Test',
    ),
  );
  assert.equal(
    calls.filter((c) => c.method === 'Target.attachToTarget').length,
    2,
  );
  assert.equal(
    calls.filter((c) => c.method === 'Target.detachFromTarget').length,
    2,
  );
  assert.equal(closed, true);
});
test('Desktop file status discloses changed identities and unreadable renderers, releases sessions and bounds the scan', async () => {
  const detached = [];
  let closed = false;
  const result = await readDesktopFiles({
    connect: async () => ({
      async call(method, params = {}, sessionId) {
        if (method === 'Target.getTargets')
          return {
            targetInfos: Array.from({ length: 25 }, (_, i) => ({
              type: 'page',
              targetId: String(i),
              url: 'https://www.figma.com/design/CloudFile12/Test',
            })),
          };
        if (method === 'Target.attachToTarget')
          return { sessionId: params.targetId };
        if (method === 'Runtime.enable') return {};
        if (method === 'Runtime.evaluate') {
          if (sessionId === '0')
            return {
              result: {
                value: {
                  url: 'https://www.figma.com/design/ChangedFile12/Test',
                },
              },
            };
          if (sessionId === '1')
            return {
              exceptionDetails: {
                exception: { description: 'Error: renderer unavailable' },
              },
            };
          return {
            result: {
              value: {
                url: 'https://www.figma.com/design/CloudFile12/Test',
                documentReady: 'complete',
                editorLoaded: null,
              },
            },
          };
        }
        if (method === 'Target.detachFromTarget') {
          detached.push(params.sessionId);
          return {};
        }
        assert.fail(method);
      },
      close() {
        closed = true;
      },
    }),
  });
  assert.equal(result.complete, false);
  assert.equal(result.files.length, 18);
  assert.deepEqual(
    result.issues.map((i) => i.error),
    [
      'desktop_file_identity_changed',
      'renderer unavailable',
      'desktop_file_status_limit; filter by exact fileKey',
    ],
  );
  assert(result.files.every((f) => f.editorLoaded === null));
  assert.equal(detached.length, 20);
  assert.equal(closed, true);
});
test('pipe framing matches concurrent responses and recovers a dead owner without sharing another live reader', async (t) => {
  const f = await fixture(t);
  const dead = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => dead.once('exit', resolve));
  fs.symlinkSync(dead.pid + '-00000000-0000-0000-0000-000000000000', f.lock);
  const pipe = await connectDesktop({ start: f.start });
  try {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        pipe.call('Runtime.evaluate', { value: 'x'.repeat(2000) + i }),
      ),
    );
    assert.equal(new Set(results.map((r) => r.echo)).size, 30);
  } finally {
    pipe.close();
  }
});
test('Desktop launch never reports success or opens a name-matched app when preparation fails', async () => {
  const calls = [];
  await assert.rejects(
    launchDesktop('CloudFile12', {
      platform: 'darwin',
      connect: async () => {
        throw new Error('desktop_restart_required');
      },
      execute: async (...args) => calls.push(args),
    }),
    /desktop_restart_required/,
  );
  assert.equal(calls.length, 0);
});
test(
  'a clean macOS runner without Figma reports the missing prerequisite before launch',
  {
    skip:
      process.platform !== 'darwin' ||
      [
        '/Applications/Figma.app',
        path.join(os.homedir(), 'Applications/Figma.app'),
      ].some((p) => fs.existsSync(p)),
  },
  async (t) => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'figma-missing-desktop-'),
    );
    const before = process.env.FIGMA_PLUGIN_STATE_DIR;
    process.env.FIGMA_PLUGIN_STATE_DIR = root;
    t.after(() => {
      if (before === undefined) delete process.env.FIGMA_PLUGIN_STATE_DIR;
      else process.env.FIGMA_PLUGIN_STATE_DIR = before;
      fs.rmSync(root, { recursive: true, force: true });
    });
    await assert.rejects(ensureDesktop(), /desktop_required/);
    assert.equal(fs.existsSync(path.join(root, 'desktop/session.json')), false);
  },
);

test('passive Desktop discovery keeps only verified URL and load evidence if the editor adapter changes', async () => {
  const vm = require('node:vm');
  const url = 'https://www.figma.com/design/CloudFile12/Test?node-id=1-2';
  const result = await readDesktopFiles({
    connect: async () => ({
      async call(method, params) {
        if (method === 'Target.getTargets')
          return { targetInfos: [{ type: 'page', targetId: 'first', url }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'first' };
        if (method === 'Runtime.enable' || method === 'Target.detachFromTarget')
          return {};
        if (method === 'Runtime.evaluate') {
          const value = vm.runInNewContext(params.expression, {
            window: {},
            document: { readyState: 'loading' },
            location: { href: url },
            URL,
          });
          return { result: { value } };
        }
        assert.fail(method);
      },
      close() {},
    }),
  });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].url, url.split('?')[0]);
  assert.equal(result.files[0].documentReady, 'loading');
  assert.equal(result.files[0].documentVisible, null);
  assert.equal(result.files[0].editorLoaded, null);
  assert.equal(result.files[0].saveStatus, null);
  assert.equal(result.complete, false);
  assert.equal(result.issues[0].error, 'desktop_editor_not_ready');
  const { observeEditor } = require('../src/host/editor-reader.js');
  assert.throws(
    () =>
      observeEditor(() => {
        throw new Error('desktop_file_identity_changed');
      }),
    /identity_changed/,
  );
});
