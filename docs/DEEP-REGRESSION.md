# Termux 深度回归与 P2 暂缓说明

## 1. 隔离 `DSH_HOME` 深度回归（P1）

以当前插件线（JSONL 默认会话存储）为基线，在不改动生产 `~/.dsh` 的前提下，通过临时隔离 `DSH_HOME` 执行以下 6 项核心回归（SQLite 仅作 `--with-sqlite` 可选检查，不迁移生产）：

```bash
node scripts/deep-regression.mjs
node scripts/deep-regression.mjs --with-sqlite
```

### 覆盖项清单
1. **JSONL 旧会话打开/续写与崩溃尾修复**
2. **跨进程并发写锁互斥**
3. **附件与文件独占发布（`COPYFILE_EXCL`）**
4. **`ripgrep` 探测与搜索**
5. **交互子进程 / PTY 回环与回收**（Android 真机额外复核 `node-pty` `pty.node`）
6. **持久投影一致性**

## 2. P2 实验项暂缓记录

- `origin/feat/termux-bridge`（`dsh-go` 原生界面 WIP）与 App 内置 Termux 暂缓；恢复前先验证 Android probe、PTY、共用工作区与后台保活。
