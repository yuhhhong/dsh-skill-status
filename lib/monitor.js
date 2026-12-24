import { randomUUID } from 'node:crypto';
import { analyze } from './analyze.js';
import { hostRequire } from './host-runtime.js';

const readIssues = {
  history: { code: 'history_read_failed', scope: 'history', message: '会话记录暂时无法读取，可能遗漏正式加载记录；稍后自动重试。' },
  context: { code: 'context_unavailable', scope: 'context', message: '会话记录暂时无法读取，无法取得当前上下文。' },
  changing: { code: 'context_changing', scope: 'context', message: '会话正在变化，暂时无法取得一致的当前上下文；稍后自动重新核实。' },
  projection: { code: 'context_projection_failed', scope: 'context', message: '当前上下文消息投影失败，无法核实完整正文是否保留。' },
  restore: { code: 'context_restore_failed', scope: 'context', message: '会话恢复失败，暂时无法取得当前上下文。' },
};

function restoreSession(ctx, sessionId, log) {
  const service = ctx.get?.('sessionData');
  if (!service) {
    return ctx.sessions.prepare(sessionId, { seed: log.events, meta: log.session, inheritedEventCount: log.inheritedEventCount, eventState: 'detached' });
  }
  // restore 可能追加会话边界标记，只允许它改动独立的内存日志。
  const load = hostRequire();
  const { checkSessionLog } = load('@deepseek-ai/dsh-session');
  const { ArraySessionData } = load('@deepseek-ai/dsh-session-data');
  const checked = checkSessionLog(sessionId, log.session, log.events, log.inheritedEventCount, 'snapshot');
  return ctx.sessions.prepare(new ArraySessionData(checked, service), { mode: 'restore' });
}

function skillLocation(ctx, session, header) {
  const directory = ctx.get?.('workingDirectory');
  if (!directory) {
    return { cwd: header.cwd };
  }
  if (!session) {
    throw new Error('无法核实会话工作目录。');
  }
  const host = directory.host?.(session);
  if (host) {
    const hostIsOnlyMachine = ctx.get?.('execHostPolicy')?.canSwitchHosts?.(session) === false;
    return { cwd: host.cwd, host: host.id, hostIsOnlyMachine };
  }
  return { cwd: directory.get(session) };
}

// 与宿主技能工具一致：目录提供方可能仍返回其他机器上的资源。
function isVisible(location, { resourceBase: base }) {
  if (!location.hostIsOnlyMachine) {
    return true;
  }
  return base === undefined || base.kind === 'url' || (base.kind === 'directory' && base.host === location.host);
}

const remoteAdapters = new WeakMap();

function sourceFiles(ctx, host) {
  if (host === undefined) {
    return ctx.fs;
  }
  const registry = ctx.get?.('execHosts');
  if (!registry) {
    throw new Error('远程文件服务不可用。');
  }
  let adapter = remoteAdapters.get(registry);
  if (!adapter) {
    const { ExecHostFiles } = hostRequire()('@deepseek-ai/dsh-fs-exec-host');
    adapter = new ExecHostFiles(registry);
    remoteAdapters.set(registry, adapter);
  }
  return adapter.files(registry.handle(host));
}

// 异步观察与同步正文比对分开；序号变化时重试，绝不拼接不同时间点的证据。
export async function readStatus(ctx, sessionId, signal) {
  let lastEvents = [];
  let lastCatalog = [];
  let catalogComplete = false;
  let historyComplete = false;
  let historyIssue;
  let contextIssue;
  let header;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    let log;
    try {
      log = await ctx.sessionQuery.readSession(sessionId);
      lastEvents = log.events;
      header = log.session;
      historyComplete = true;
      historyIssue = undefined;
      contextIssue = readIssues.changing;
    } catch {
      historyComplete = false;
      historyIssue = readIssues.history;
      contextIssue = readIssues.context;
      break;
    }
    if (header.origin === 'subagent') return { ...analyze({}), sessionId, excluded: true, note: '此面板仅查看主助手会话。' };
    const live = ctx.sessions.get(sessionId);
    const agent = ctx.agents.get(sessionId);
    let session;
    try {
      session = live ?? restoreSession(ctx, sessionId, log);
    } catch {
      contextIssue = readIssues.restore;
    }
    let location;
    let lease;
    lastCatalog = [];
    catalogComplete = false;
    try {
      location = skillLocation(ctx, session, header);
      const presets = ctx.get?.('agentPresets');
      const presetId = log.events.findLast(event => event.type === 'agent-preset/selected')?.data.agentPreset ?? header.agentPreset;
      if (!agent && presets) lease = await presets.acquireScope(presetId);
      if (!agent && presetId && !lease) throw new Error('无法核实会话预设。');
      const registry = (agent && presets?.serviceFor(agent, 'skills')) || ctx.skills;
      const catalog = await registry.snapshot({ ...location, scope: agent ?? lease?.key, signal });
      lastCatalog = catalog.skills.filter(skill => isVisible(location, skill));
      catalogComplete = catalog.complete;
    } catch {
      catalogComplete = false;
    } finally {
      if (lease) await lease[Symbol.asyncDispose]();
    }
    if (!session) {
      continue;
    }
    if ((live ? live.seq : session.firstLiveSeq) !== log.events.length || ctx.sessions.get(sessionId) !== live || ctx.agents.get(sessionId) !== agent) continue;
    let messages;
    try { messages = session.deriveMessages(); } catch { contextIssue = readIssues.projection; }
    const result = analyze({ events: log.events, messages, catalog: lastCatalog, catalogComplete, historyComplete, contextIssue });
    const sources = new Map(lastCatalog.map(skill => [skill.name, skill.resourceBase?.host]));
    await Promise.all(result.skills.map(async row => {
      if (!row.catalogPath) {
        return;
      }
      try {
        const host = sources.get(row.name);
        const files = sourceFiles(ctx, host);
        const cwd = host === location.host ? location.cwd : undefined;
        const target = await files.resolve(row.catalogPath, { cwd, signal });
        row.catalogSourceState = await files.stat(target, signal) ? 'present' : 'missing';
      } catch {
        row.catalogSourceState = 'unknown';
      }
    }));
    signal?.throwIfAborted();
    contextIssue = readIssues.changing;
    if (!live) {
      try {
        const latest = await ctx.sessionQuery.readSession(sessionId);
        if (latest.events.length !== log.events.length || JSON.stringify(latest.events.at(-1)) !== JSON.stringify(log.events.at(-1)) || JSON.stringify(latest.session) !== JSON.stringify(header)) continue;
      } catch {
        historyComplete = false;
        historyIssue = readIssues.history;
        contextIssue = readIssues.context;
        continue;
      }
    }
    if ((live && live.seq !== log.events.length) || ctx.sessions.get(sessionId) !== live || ctx.agents.get(sessionId) !== agent) continue;
    return { ...result, sessionId, asOfSeq: log.events.length - 1,
      note: messages && !agent ? '已按保存记录核对正文；技能目录按此会话预设查询。' : null };
  }
  return { ...analyze({ events: lastEvents, catalog: lastCatalog, catalogComplete, historyComplete, historyIssue, contextIssue }), sessionId, note: null };
}

export class StatusMonitor {
  constructor(ctx, refreshMs = 5000) {
    this.ctx = ctx;
    this.refreshMs = refreshMs;
    this.epoch = randomUUID();
    this.revision = 0;
    this.sessionRevisions = new Map();
    this.listeners = new Set();
    this.controller = new AbortController();
  }

  invalidate(sessionId) {
    if (sessionId) this.sessionRevisions.set(sessionId, (this.sessionRevisions.get(sessionId) ?? 0) + 1);
    else this.revision++;
    for (const listener of [...this.listeners]) listener(sessionId);
  }

  async read(sessionId, after, signal) {
    const linkedSignal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    linkedSignal.throwIfAborted();
    const token = () => `${this.epoch}:${this.revision}:${this.sessionRevisions.get(sessionId) ?? 0}`;
    if (after === token()) {
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          clearTimeout(timer);
          this.listeners.delete(changed);
          linkedSignal.removeEventListener('abort', aborted);
          error ? reject(error) : resolve();
        };
        const changed = (changedId) => { if (!changedId || changedId === sessionId) finish(); };
        const aborted = () => finish(linkedSignal.reason);
        const timer = setTimeout(() => finish(), this.refreshMs);
        this.listeners.add(changed);
        linkedSignal.addEventListener('abort', aborted, { once: true });
        if (linkedSignal.aborted) aborted();
      });
    }
    // 先记录令牌。计算期间发生的新事件会让下次请求立即重新核实。
    const revision = token();
    const snapshot = await readStatus(this.ctx, sessionId, linkedSignal);
    linkedSignal.throwIfAborted();
    return { ...snapshot, revision };
  }

  dispose() {
    this.controller.abort(new Error('技能状态插件已卸载。'));
    this.listeners.clear();
  }
}
