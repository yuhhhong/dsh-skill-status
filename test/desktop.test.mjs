import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

const desktop = process.versions.electron && process.env.DSH_INSTALL_DIR;

test('桌面宿主从离线会话恢复技能正文投影，卸载后移除查询接口', { skip: !desktop }, async t => {
  const load = createRequire(join(desktop, 'package.json'));
  const { version } = load('@deepseek-ai/dsh/package.json');
  if (/^0\.[0-3]\./.test(version)) {
    return t.skip('需要 DSH 0.4 或更新的桌面宿主');
  }
  const { Context } = load('@deepseek-ai/cordis');
  const { ConnectionAuthentication, HostConnectionService, serverResponseSchema } = load('@deepseek-ai/dsh-client-connection');
  const { buildSessionHeader, checkSessionLog } = load('@deepseek-ai/dsh-session');
  const { ArraySessionData, SessionDataService } = load('@deepseek-ai/dsh-session-data');
  const { SessionStore } = load('@deepseek-ai/dsh-session-store');
  const { SkillRegistry, renderSkillContent } = load('@deepseek-ai/dsh-skill');
  const plugin = await import('../src/index.js');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const service = new SessionDataService(ctx);
  const sessions = new SessionStore(ctx);
  const skills = new SkillRegistry(ctx);
  const skill = { name: 'demo', description: '演示技能', source: 'runtime', provider: 'test', content: '测试正文' };
  skills.register(skill);

  // 仅在内存中生成历史记录，查询前移出活动列表，确保插件走恢复分支。
  const sessionId = 'desktop-test';
  const header = buildSessionHeader(sessionId);
  const data = new ArraySessionData(checkSessionLog(sessionId, header, [], 0, 'snapshot'), service);
  const session = sessions.prepare(data, { mode: 'create' });
  const detach = sessions.enter(session);
  sessions.announce(session);
  const callId = 'call-1';
  session.append('tool/call', { turn: 1, step: 1, callId, name: 'skill', arguments: JSON.stringify({ name: skill.name }) });
  const message = { id: 'result-1', role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
    content: [{ type: 'text', text: renderSkillContent(skill) }] };
  session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' });
  detach();
  ctx.provide('sessionQuery', { readSession: async () => ({ session: header, events: await data.readEvents(), inheritedEventCount: 0 }) });
  ctx.provide('agents', { get: () => undefined });
  ctx.provide('fs', {});
  new ConnectionAuthentication(ctx);
  const connection = new HostConnectionService(ctx, []);
  const shared = connection.createSharedFetchHandler('/api');
  const query = () => shared.fetch(new Request('http://localhost/api/skill-status.read', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'desktop', method: 'skill-status.read', payload: { sessionId } }),
  }), connection.browserPeer);
  const fiber = ctx.plugin(plugin);
  await fiber.await();
  assert.equal(fiber.state, 2);
  const response = await query();
  const { result } = serverResponseSchema.parse(await response.json());
  assert.equal(result.ok, true);
  assert.equal(result.value.contextComplete, true);
  assert.equal(result.value.catalogComplete, true);
  assert.equal(result.value.loadedCount, 1);
  assert.equal(result.value.skills[0].directoryState, 'present');
  assert.equal(sessions.get(sessionId), undefined);
  await fiber.dispose();
  assert.equal((await query()).status, 404);
});
