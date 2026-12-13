import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { hostRequire } from '../src/host-runtime.js';
import { readStatus } from '../src/monitor.js';
import { fixture, catalogSkill } from './fixtures.mjs';

// 桌面版需要通过 ELECTRON_RUN_AS_NODE=1 的宿主可执行文件读取 asar。
const install = process.env.DSH_INSTALL_DIR;
const available = install && existsSync(join(install, 'package.json'));
test('新版宿主用内存日志恢复冷会话，保留正文且不改动历史', { skip: !available }, async () => {
  const load = hostRequire();
  const { buildSessionHeader } = load('@deepseek-ai/dsh-session');
  const { SessionStore } = load('@deepseek-ai/dsh-session-store');
  const { ArraySessionData } = load('@deepseek-ai/dsh-session-data');
  const f = fixture();
  f.tool();
  const id = f.session.id;
  const header = buildSessionHeader(id, { cwd: process.cwd() });
  const original = structuredClone(f.events);
  const service = {};
  let prepared;
  const store = { store: new Map(), projections: [] };
  f.ctx.sessions = {
    get: () => undefined,
    prepare(data, options) {
      assert.ok(data instanceof ArraySessionData);
      assert.deepEqual(options, { mode: 'restore' });
      prepared = SessionStore.prototype.prepare.call(store, data, options);
      return prepared;
    },
  };
  f.ctx.agents.get = () => undefined;
  f.ctx.sessionQuery.readSession = async () => ({ session: header, events: f.events, inheritedEventCount: 0 });
  const directory = { get: session => session === prepared ? '/restored' : undefined };
  f.ctx.get = name => ({ sessionData: service, workingDirectory: directory })[name];
  let lookup;
  f.ctx.skills.snapshot = async options => {
    lookup = options;
    return { complete: true, skills: [catalogSkill()] };
  };
  const result = await readStatus(f.ctx, id);
  assert.equal(result.loadedCount, 1, JSON.stringify(result.issues));
  assert.equal(lookup.cwd, '/restored');
  assert.equal(prepared.firstLiveSeq, original.length);
  assert.equal(prepared.seq, original.length + 1);
  assert.deepEqual(f.events, original);
  assert.equal(store.store.size, 0);
});
