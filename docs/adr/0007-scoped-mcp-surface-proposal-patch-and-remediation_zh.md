# ADR-0007: 按角色裁剪的 MCP 工具面、活跃指针冲突预警、零改盘提案模式与结构化自愈信封

- **状态**: Accepted（扩展 [ADR-0004](0004-review-mutation-separation-and-toctou-buffer_zh.md) 与 [ADR-0006](0006-dual-track-mutation-fulfillment_zh.md)）
- **日期**: 2026-11-26
- **作者**: Guo Qiang (GuoBug), Antigravity Engine
- **上下文**: 补齐 [ADR-0006 §3](0006-dual-track-mutation-fulfillment_zh.md#3-代价与边界说明) 共享工作区并发写边界、降低桌面宿主审批摩擦，并消除异常恢复阶段的自由文本猜测

---

## 1. 背景与工程痛点

在 [ADR-0006](0006-dual-track-mutation-fulfillment_zh.md) 落地读写双轨 TOCTOU 校验后，跨 IDE 协同在真实研发场景中仍存在四处摩擦与边界缺口：

1. **MCP 工具面未分级且缺失 `ToolAnnotations`**：所有宿主均挂载全量工具且未声明 `readOnlyHint` / `destructiveHint` / `openWorldHint`，导致桌面宿主对纯只读查询（`inspect_mesh_state`、`verify_contract`）频繁弹窗确认；纯发单侧宿主还要额外承担 Worker 侧工具的 Context Token 开销，并存在误调 `poll_next_task` 抢走工单的风险。
2. **发单期并发文件踩踏静默放行**：当同一 `workspace_root` 下存在两张指针交叠的活跃工单时，`dispatch_contract` 缺乏前置预警，冲突往往延迟到第二位 Agent 领单或交单触发 `POINTER_STALE` 时才暴露。
3. **共享工作区并发写死锁（ADR-0006 §3 遗留边界）**：默认 `write_mode: 'direct'` 允许 Worker 原地修改磁盘文件。若两个 IDE Agent 需要同时对重叠文件起草实现或补充单测，不借助独立 Git Worktree 就必然互相破坏基线。
4. **错误自愈依赖自然语言解析**：异常分支仅通过英文 `message` 提示恢复步骤，自动化脚本与模型难以无歧义地分支判断“原地修复重试”与“终止重派”。

---

## 2. 核心架构决策

```mermaid
flowchart TD
    subgraph Surface ["1. 受治理的 MCP 工具面"]
        R1["FERRYCAT_ROLE = full | requester | worker"]
        R2["原生 ToolAnnotations<br>(readOnlyHint / destructiveHint / openWorldHint=false)"]
    end

    subgraph Dispatch ["2. 发单期活跃指针冲突检测"]
        O1["检索同 workspace_root 下未过期的<br>SUBMITTED / CLAIMED 契约"]
        O2["返回 overlapping_contracts 并合入 warning<br>(提示串行化或改用 write_mode='proposal')"]
        O1 --> O2
    end

    subgraph Proposal ["3. 轨道 B2：受控零改盘提案闭环"]
        P1["Worker 侧：verifyAllPointers 强制零改盘<br>+ assertSafeProposalPatch 校验 <=512KB Unified Diff"]
        P2["SQLite 落库：proposed_patch + proposed_patch_sha256<br>(状态 COMPLETED，proposal_applied_at = NULL)"]
        P3["Requester 侧：apply_contract_patch<br>门禁 1：COMPLETED 且未重复应用<br>门禁 2：基线全文件 SHA-256 防漂移锁<br>门禁 3：git apply --check 预检后原子落盘"]
        P1 --> P2 --> P3
    end

    subgraph Remediation ["4. 机器可分支自愈信封"]
        M1["remediation: { action, retryable, hint }"]
    end
```

### 2.1 原生 `ToolAnnotations` 与 `FERRYCAT_ROLE` 角色裁剪
- **精准工具注解**：全量工具统一显式声明 `openWorldHint: false`（纯本机 SQLite WAL 与本地工作区操作，零外部网络请求）：
  - 纯只读工具（`inspect_mesh_state`、`verify_contract`）：`{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`；
  - 可逆/常规状态跃迁工具（`dispatch_contract`、`poll_next_task`、`fulfill_contract`、`release_contract`、`extend_ttl`）：`{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }`；
  - 不可逆终态与落盘写工具（`fail_contract`、`apply_contract_patch`）：`{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }`。
- **按角色裁剪工具面（`FERRYCAT_ROLE` 环境变量与 `--role` 参数）**：
  - `full`（默认，9 个工具）：100% 向后兼容全量暴露；
  - `requester`（4 个工具）：仅暴露 `dispatch_contract`、`inspect_mesh_state`、`verify_contract`、`apply_contract_patch`；
  - `worker`（6 个工具）：仅暴露 `poll_next_task`、`verify_contract`、`fulfill_contract`、`extend_ttl`、`release_contract`、`fail_contract`；
  - **Fail-Closed 启动守卫**：非法角色配置直接向 `stderr` 输出诊断错误并以状态码 `1` 退出，绝不污染 `stdout` JSON-RPC 帧。

### 2.2 发单期跨契约活跃指针重叠预警（Active Pointer Overlap Detection）
- `dispatchContract` 在入库前扫描同一规范化 `workspace_root` 下未逻辑过期的 `SUBMITTED` 与 `CLAIMED` 契约，对规范化相对路径求交集。
- 若存在交集，在 `DispatchContractResult` 中返回结构化 `overlapping_contracts`（含对方 `contract_id`、`status`、`target_agent`、`task_type`、`write_mode`、`overlapping_paths`），并将 `ACTIVE_POINTER_OVERLAP` 告警合入 `warning`，引导调用方串行化调度或改用 `write_mode: 'proposal'`。

### 2.3 受控零改盘提案模式（`write_mode: 'proposal'` + `apply_contract_patch`）
针对变更类任务（`implementation` | `test_generation`），`write_mode` 缺省保持 `'direct'`（零破坏兼容 ADR-0006），新增可选 `'proposal'`（只读任务传入 `write_mode` 直接阻断报错）：
1. **SQLite 幂等迁移**：通过 `PRAGMA table_info(contracts)` 幂等补充 `write_mode`、`proposed_patch`、`proposed_patch_sha256`、`proposal_applied_at` 四列；旧库 `NULL` 行自动等价解析为 `'direct'`。
2. **Worker 零改盘交付（`fulfill_contract`）**：
   - 复用轨道 A 的 `verifyAllPointers` 强制磁盘指针 100% 未改动（误改磁盘触发 1 次可恢复 `RETRY_NEEDED` 软缓冲）；
   - 通过 `assertSafeProposalPatch` 校验 `proposed_patch`：非空合法 unified diff（$\le 512\text{KB}$）、含有效 `@@` hunk 与增删行、禁止符号链接模式（`120000`）、所有触及路径通过 `assertSafePointerPath`（含新建文件的祖先目录软链越界检查），且所有被修改/删除的既有文件必须已在 `pointers` 中锁定基线。缺失或格式非法的补丁计入可恢复 `RETRY_NEEDED`（`FIX_PATCH_AND_RESUBMIT`）。
3. **Requester 基线锁校验与原子应用（`apply_contract_patch` / `ferrycat-cli apply`）**：
   - 支持 `dry_run: true` 纯预检模式；
   - **门禁 1（归属授权、状态与防重放）**：核验调用方身份（若指定身份则必须匹配 `requester_agent`），要求契约处于 `COMPLETED`、`write_mode === 'proposal'`、含非空 `proposed_patch` 且 `proposal_applied_at === null`（配合 `daemon_locks` 短租约互斥锁阻断并发重放，已应用工单返回 `ALREADY_APPLIED`）；
   - **门禁 2（加密基线防漂移锁）**：逐一核验补丁触及的所有既有 `pointers` 文件当前磁盘 SHA-256 必须严格等于派单基线 `pointers_json` 的 SHA-256，且补丁新建文件（`--- /dev/null`）在磁盘上尚未存在。一旦发单后本地文件发生任何字节变动（即便变动行与补丁 hunk 不重叠），立即以 `PROPOSAL_CONFLICT` 拒绝并返回基线/当前哈希对照，**严禁自动模糊合并或强行覆盖**；
   - **门禁 3（`git apply --numstat -z` 交叉核验与落盘审计链）**：剥离宿主的 `GIT_DIR` / `GIT_WORK_TREE` 环境变量，结合 `fs.realpathSync.native` 写入大小写完备的 `GIT_CEILING_DIRECTORIES`，先通过 `git -c core.symlinks=false apply --numstat -z -` 交叉比对 Git 原生解析出的目标文件集与 Node 校验集合 100% 一致，再执行 `git -c core.symlinks=false apply --check --whitespace=nowarn -` 预检，非 `dry_run` 下原子落盘，重算变更后文件及新增文件的 SHA-256 写入 `verified_sha256_json` 并记录 `proposal_applied_at`。

### 2.4 机器可分支的结构化自愈信封（`remediation` Envelope）
所有非正常完结分支与顶层错误统一附带可选 `remediation: { action, retryable, hint }`：
- 可原地恢复重试（`retryable: true`）：`RESTORE_POINTERS_AND_VERIFY`、`FIX_SCHEMA_AND_RESUBMIT`、`FIX_PATCH_AND_RESUBMIT`；
- 不可原地重试（`retryable: false`）：`REDISPATCH_WITH_FRESH_BASELINE`、`INSPECT_SALVAGED_RESULT`、`RESOLVE_PROPOSAL_CONFLICT`、`RENEW_OR_RELEASE`、`DO_NOT_RETRY`。

---

## 3. 工程代价与适用边界

1. **落盘阶段依赖本机 `git` 可执行文件**：契约派单、轮询、预检与提案提交均仅依赖 Node.js 内置模块，但 `apply_contract_patch` 需调用本机 `PATH` 中的 `git apply --check` 与 `git apply`。未安装 `git` 的极简容器环境将在 `apply` 阶段返回 `PRECONDITION_FAILED`。
2. **512KB 纯文本补丁上限**：`proposed_patch` 沿用 `512KB` 载荷上限，不支持二进制补丁（`GIT binary patch`）、无 hunk 的纯文件权限变更以及符号链接文件模式（`120000`）。涉及大体积生成物或二进制产物的任务仍应配合独立 Worktree 使用 `write_mode: 'direct'`。
3. **全文件 SHA-256 严格锁而非三方合并**：门禁 2 采用全文件 SHA-256 严格相等判据，只要目标文件在派单后被修改过哪怕一个字符，即便与补丁修改位置相隔百行也会返回 `PROPOSAL_CONFLICT`。这是用“放弃自动三方合并的便利性”换取“杜绝双 Agent 修改同一文件不同函数引发静默语义破坏”的确定性权衡。
