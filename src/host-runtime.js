import { createRequire } from 'node:module';
import { join } from 'node:path';

// 宿主进程不一定设置命令工具的 DSH_INSTALL_DIR；避免误用开发依赖中的旧版包。
export function hostRequire(installDir = process.env.DSH_INSTALL_DIR) {
  const anchor = installDir ? join(installDir, 'package.json') : createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json');
  return createRequire(anchor);
}
