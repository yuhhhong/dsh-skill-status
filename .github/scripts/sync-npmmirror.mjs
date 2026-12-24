import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'));
const packagePath = name.replace('/', '%2F');
const npm = 'https://registry.npmjs.org';
const mirror = 'https://registry.npmmirror.com';

async function request(url, deadline, options = {}) {
  const signal = AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - Date.now())));
  const response = await fetch(url, { ...options, signal, cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`${url} 返回 HTTP ${response.status}`);
  }
  return response.text();
}

async function waitForVersion(registry, interval) {
  const deadline = Date.now() + 300000;
  let nextSync = 0;
  while (Date.now() < deadline) {
    if (registry === mirror && Date.now() >= nextSync) {
      nextSync = Date.now() + 60000;
      try {
        const result = await request(`${mirror}/-/package/${packagePath}/syncs`, deadline, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        console.log(`镜像同步响应：${JSON.stringify(result.slice(0, 500))}`);
      } catch (error) {
        console.log(`同步请求失败：${error.message}`);
      }
    }
    if (Date.now() >= deadline) {
      break;
    }
    try {
      const latest = JSON.parse(await request(`${registry}/${packagePath}/latest`, deadline));
      console.log(`${registry} 最新版本：${latest.version}，目标：${name}@${version}`);
      if (latest.version === version) {
        return true;
      }
    } catch (error) {
      console.log(`查询版本失败：${error.message}`);
    }
    await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
  }
  console.log(`::warning::等待 ${registry} 更新到 ${name}@${version} 超时，请手动检查镜像同步。`);
  return false;
}

if (await waitForVersion(npm, 10000) && await waitForVersion(mirror, 15000)) {
  console.log(`npmmirror 已同步 ${name}@${version}`);
}
