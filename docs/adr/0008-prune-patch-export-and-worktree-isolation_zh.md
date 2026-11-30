# ADR-0008: 终态存储清理、冲突补丁安全导出与受控临时 Git Worktree 隔离执行器

- **状态**: 已采纳 (Accepted)
- **日期**: 2026-11-30
- **关联决策**: [ADR-0005](0005-controlled-daemon-and-process-supervision_zh.md)、[ADR-0006](0006-dual-track-mutation-fulfillment_zh.md)、[ADR-0007](0007-scoped-mcp-surface-proposal-patch-and-remediation_zh.md)

---

## 1. 背景与核心痛点

在 `ADR-0007`（`v0.6.0`）落地零改盘提案模式后，高频跨宿主协同逐步暴露出三个工程与运维边界：

1. **SQLite 历史大字段无限增长（`REQ-OPS-01`）**：携带 `git_patch`（≤512KB）、`proposed_patch`（≤512KB）与 `salvaged_result_json`（≤512KB）的终态工单长期累积在 `~/.ferrycat/mesh.db` 中，缺少状态感知的安全归档与物理空间回收手段。
2. **`PROPOSAL_CONFLICT` 人工恢复摩擦（`REQ-CLI-08`）**：`ADR-0007` 采用全文件 SHA-256 基线硬锁拒绝静默模糊合并。但触发 `PROPOSAL_CONFLICT` 后，开发者需从 `inspect --include-patch --json` 中手动剥离补丁文本才能执行审阅或三方合并。
3. **纯内存提案在编译验证、超 512KB 重构与二进制产物上的物理上限（`REQ-ENG-05`）**：
   - 在无文件系统隔离的 `write_mode: "proposal"` 下，Worker 不可改动磁盘文件，导致子进程无法对候选修改直接运行编译器（如 `tsc`）或单测套件做交付前自检；
   - 在 `write_mode: "direct"` 下，跨十余个文件的大型重构（>512KB）或二进制产物生成若直接作用于共享 `workspace_root`，极易与人类开发者的实时编辑发生写冲突。

---

## 2. 架构决策

### 2.1 仅限终态的受控存储清理（`ferrycat prune`）
在 `FerryCatEngine.pruneContracts()` 与 CLI 子命令 `ferrycat prune` 中实现分层空间回收：
- **安全红线**：应用层白名单与 SQL `WHERE` 谓词双重锁定仅处理超过 `--older-than <duration>`（默认 `14d`，按 `COALESCE(completed_at, created_at)` 计算）的终态工单（`COMPLETED`、`POINTER_STALE`、`VALIDATION_FAILED`、`TIMED_OUT`、`FAILED`），绝不触碰活跃契约（`SUBMITTED` / `CLAIMED`）及 `daemon_locks` 活跃租约。
- **双模回收**：
  - 默认模式（`DELETE_ROWS`）：删除过期终态行；
  - `--strip-blobs`（`STRIP_BLOBS`）：仅将 `git_patch`、`proposed_patch`、`salvaged_result_json` 置为 `NULL`，完整保留工单审计骨架与密码学哈希列（`patch_sha256`、`proposed_patch_sha256`、`verified_sha256_json`、`proposal_applied_at`）。
- **物理页回收**：支持 `--vacuum` 执行 `PRAGMA wal_checkpoint(TRUNCATE)` 与 `VACUUM` 收缩磁盘文件体积。

### 2.2 提案补丁安全导出辅助（`--export-patch`）
新增 `FerryCatEngine.exportContractPatch()` 及 CLI 参数 `ferrycat apply --id <id> --export-patch <file> [--force]`：
- 导出前核验发单方身份（`requester_agent`）并重算校验 `proposed_patch_sha256` 完整性。
- 复用并强化 `assertSafeExportPath()`（`src/fingerprint.ts`）：拦截控制字符、Win32 尾随点/空格规范化陷阱、NTFS ADS 数据流、符号链接、`.git/**` 与 `.env*` / 密钥凭据黑名单（含祖先目录 `realpath` 解析），且默认拒绝覆盖已存在文件（除非显式传入 `--force`）。
- 导出过程保持纯只读（不改动工作区指针文件、不更新 `proposal_applied_at`），无论契约处于未应用、`ALREADY_APPLIED` 还是 `PROPOSAL_CONFLICT` 均可一键导出。若通过 MCP `apply_contract_patch` 调用，导出路径额外强制约束在 `workspace_root` 内部。

### 2.3 受控临时 `git worktree` 隔离执行器（`isolation: "worktree"`）
新增 `src/worktree.ts` 并集成至 `executeTaskAndFulfill`（CLI `ferrycat worker --isolation worktree` 及 `ferrycat.config.json` Handler 配置 `"isolation": "worktree"`），遵循 **零新增契约状态（`CK-09`）** 与 **零新增第三方依赖** 原则：
1. **分离头指针工作树创建与基线核验**：
   - 自动定位所属 Git 仓库根目录（兼容仓库根目录与 Monorepo 子目录工作区），在 `os.tmpdir()/ferrycat-wt-<contract_id>-<rand>` 下通过 `git -c core.symlinks=false -c core.autocrlf=false worktree add --detach <dir> HEAD` 创建临时工作树。
   - 启动子进程前核验临时工作树内的 `pointers` 文件是否与派单基线 SHA-256 完全一致（若宿主存在未提交的本地改动导致与 `HEAD` 不一致，立即以 `WORKTREE_HEAD_MISMATCH` 快速失败，绝不在陈旧 `HEAD` 上盲跑）。
2. **隔离执行与环境变量注入**：
   - 子进程 `cwd` 与 `FERRYCAT_WORKSPACE_ROOT` 指向临时工作树（同时通过 `FERRYCAT_HOST_WORKSPACE_ROOT` 传递原宿主路径，`FERRYCAT_ISOLATION=worktree`）。Worker 可在隔离目录内自由改盘、生成二进制产物并运行编译与单测，全程对宿主 IDE 文件监听器零干扰。
3. **按轨道确定性回收产物**：
   - **安全门禁**：基于 `git status --porcelain -z -uall` 扫描全部变更路径，逐一执行 `assertSafePointerPath` 校验并拦截任何符号链接产物。
   - **`write_mode: "proposal"`**：若子进程未在 stdout 手动输出 `proposed_patch`，Supervisor 自动执行 `git add -N -- .` 与 `git diff --no-ext-diff --unified=3 --relative HEAD` 提取标准 unified diff 填入 `proposed_patch`，宿主工作区保持 100% 零改盘。
   - **`write_mode: "direct"`**：突破 512KB 文本限制并原生支持二进制文件。在向宿主 `workspace_root` 同步任何字节之前，强制校验：(a) 仅声明在 `pointers` 内的既有文件被修改；(b) 宿主 `workspace_root` 基线 SHA-256 未在执行期间发生漂移（否则以 `WORKTREE_HOST_BASELINE_DRIFTED` 拒绝覆盖宿主改动）；(c) 新建文件未在宿主侧发生同名冲突（`WORKTREE_HOST_TARGET_COLLISION`）。校验通过后以原子临时文件重命名方式同步二进制 Buffer，并将新建文件自动合入 `artifacts_pointers`。
4. **结合 `daemon-journal.jsonl` 的崩溃孤儿回收**：
   - 正常与超时路径由 Supervisor 的 `finally` 块幂等执行 `git worktree remove --force`、`fs.rmSync`（严格限定于 `os.tmpdir()/ferrycat-wt-*` 前缀）与 `git worktree prune`。
   - 守护进程在拉起子进程前向 `daemon-journal.jsonl` 写入 `WORKTREE_CREATED` 事件。若发生断电或进程崩溃，重启后 `recoverFromJournal()` 在确认前任守护进程与孤儿子进程均已退出后自动清理残留临时工作树；且由于宿主 `workspace_root` 未被污染，中断的 `isolation: "worktree"` 变更工单可安全重回队列（`RELEASED_TO_QUEUE`）而非直接报废为 `MARKED_FAILED_MUTATION_UNSAFE`。

---

## 3. 代价与适用边界

1. **强依赖已提交的 `HEAD` 基线**：由于 `git worktree add --detach` 基于 `HEAD` 检出，若派单指针文件包含尚未 `git commit` 的本地改动，将触发 `WORKTREE_HEAD_MISMATCH` 拦截。针对未提交缓冲区的快速协作，应继续使用默认 `isolation: "none"` 配合 `write_mode: "proposal"` 或 `--patch-file`。
2. **磁盘检出 I/O 开销**：创建临时 worktree 需向系统临时目录检出工作树文件。中小型仓库耗时通常在数十毫秒级，但超大型单体仓库会产生相应的磁盘 I/O，因此 `isolation` 默认保持 `"none"`，由算力密集或编译测试型 Handler 按需开启。
3. **运维边界隔离**：`prune` 仅作为本地 CLI 与引擎维护接口暴露，不注入 MCP 工具列表，防止大模型误删历史审计账本。
