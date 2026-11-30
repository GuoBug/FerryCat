# FerryCat: 契约驱动的跨宿主 AI Agent 交接与评审总线

<p align="center">
  <a href="README.md">English</a> •
  <b>中文</b>
</p>

[![npm version](https://img.shields.io/npm/v/ferrycat.svg?style=flat&color=cb3837&logo=npm)](https://www.npmjs.com/package/ferrycat)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-Active-10b981?style=flat)](https://registry.modelcontextprotocol.io/v0/servers?search=ferrycat)
[![Node.js Version](https://img.shields.io/badge/Node.js-22.5%2B-339933?style=flat&logo=nodedotjs)](https://nodejs.org/)
[![Native Addons](https://img.shields.io/badge/Native_Addons-0_(node%3Asqlite)-success?style=flat)]()
[![Protocol](https://img.shields.io/badge/Protocol-MCP_Stdio-orange?style=flat)](https://modelcontextprotocol.io/)
[![Glama](https://img.shields.io/badge/Glama-MCP_Server-18181b?style=flat)](https://glama.ai/mcp/servers/GuoBug/FerryCat)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **FerryCat** (`ferrycat`) 是一个基于 Model Context Protocol (MCP) 与 Node.js 内置 `node:sqlite`（WAL 并发模式）构建的轻量级、确定性跨宿主 AI Agent 工单交接、交叉评审与评测验证底座（Verification Harness）。  
> 专为解决单机桌面环境下不同 IDE 宿主（如 Google Antigravity、WorkBuddy、Claude Code、Cursor）因进程物理隔离导致的上下文割裂、未落盘代码静默盲审与非结构化交付痛点而设计，支持构建 Actor-Critic 双智能体评测、静态分析守卫（Static Analysis Gate）与 SWE-bench 风格的补丁验证流水线。

<p align="center">
  <img src="https://guobug.github.io/assets/images/flowchart-ferrycat-cross-host-demand-and-workflow.svg" alt="FerryCat 跨宿主契约摆渡全景" width="960" />
</p>

> 📖 **深度长文**：[为什么我开始做 FerryCat：当你的电脑上同时开着两个 AI 编程软件](https://guobug.github.io/posts/2026/10/22/why-we-built-ferrycat-cross-host-agent-review-bus/)

---

## 60 秒看懂它 (Quick Glance)

无需安装配置任何 IDE，无需修改配置文件，一条命令在系统临时目录跑通完整沙箱闭环：

```bash
npx ferrycat demo
```

```text
⚡ FerryCat Zero-Config Sandbox Demo ⚡
  ✔ [1/4] Contract Dispatched   Locked: src/calc.ts (sha256: ce3ba9a5...bc5d)
  ✔ [2/4] Contract Claimed      Lease:  7424261d-9a3f-4a86-a7ff-de278c273e96
  ✔ [3/4] Execution & Check     Heartbeat 1 renewal | CHANGES_REQUESTED (loose equality caught)
  ✔ [4/4] Contract Completed    TOCTOU: 0 dirty files | Status: COMPLETED (elapsed: 2.1s)
  🎉 End-to-end multi-agent handoff verified successfully!
```
> 💡 实测数据：2 秒真实拉起独立子进程沙箱、真实心跳续约 1 次、通过静态分析与验证守卫真实检出 `src/calc.ts:6` 的松散相等缺陷。详细参数（`--keep` / `--json` / `--no-color`）与底层机制见 [快速上手 §0](#0-先用一条命令看它到底是什么ferrycat-demo)。

---

## 核心痛点与工程解法

MCP 官方的 `Tasks` 规范（2025-11 / 2026-07）解决的是**单条 `Client ↔ Server` 连接内部**的长耗时任务状态跟踪，但无法解决桌面端跨宿主协同的四个物理难题：
1. **`stdio` 子进程内存隔离**：各 IDE 宿主分别拉起独立的 MCP 子进程，内存空间与注入的 Node.js 运行时完全隔离；
2. **陈旧代码静默盲审（Stale Context）**：宿主 A 修改代码尚未保存或切换了分支，宿主 B 在旧文件上输出看似专业实则失真的审查结论；
3. **跨窗口全文粘贴导致 Token 膨胀**：将数百行源码塞入两侧对话上下文，造成重复的 Token 消耗与截断失真；
4. **自由文本交付缺乏结构化约束**：缺乏强 Schema 校验与重试上限控制，容易引发模型无限重试。

**FerryCat 采用“人类担任调度器，协议保障不丢、不重、不盲审、结构化交付”的 SQLite WAL 总线架构化解上述问题：**

```
[开发者]                [宿主 A: Antigravity]            [~/.ferrycat/mesh.db]            [宿主 B: WorkBuddy]
   |                              |                                |                               |
   |-- 1. "派发代码审查工单" ----->|                                |                               |
   |                              |-- dispatch_contract() -------->| 写入 status = SUBMITTED       |
   |                              |   (全文件 SHA-256 + 首末行快照)  | 记录文件 size / sha256        |
   |                              |                                |                               |
   |-- 2. 切窗口："拉取待办工单" ---|--------------------------------|------------------------------>|
   |                              |                                |<-- poll_next_task() ----------|
   |                              |                                |    (原子抢占 changes===1       |
   |                              |                                |     + 校验磁盘文件 SHA-256)    |
   |                              |                                |                               |-- 就地读取本地文件
   |                              |                                |<-- fulfill_contract() --------|-- 二次校验 SHA-256
   |                              |                                |    (校验 Ajv JSON Schema      |   并提交结构化结果
   |                              |                                |     -> status = COMPLETED)    |
   |                              |                                |                               |
   |-- 3. 切回："查看审查结论" ---->|                                |                               |
   |                              |-- inspect_mesh_state() ------->| 纯只读查询 COMPLETED 结论      |
   |<-- 汇总展示并决定是否合入 ----|                                |                               |
```

---

## 五大核心架构支柱

### 1. 确定性 7 态状态机 (Deterministic 7-State Machine)
每个状态跃迁均绑定独立的 SQL 事务与乐观锁校验（`changes === 1`），杜绝悬空状态与并发重复领单：

```
                  dispatch_contract()
                          │
                          ▼
                    ┌───────────┐
                    │ SUBMITTED │ (排队期 TTL: 默认 1800s)
                    └─────┬─────┘
                          │
                 poll_next_task()
         ┌────────────────┼────────────────┐
         │ (排队超时)      │ (指纹匹配)      │ (文件缺失 / 大小变动 / 全文 SHA-256 不一致)
         ▼                ▼                ▼
   ┌───────────┐    ┌───────────┐   ┌───────────────┐
   │ TIMED_OUT │    │  CLAIMED  │   │ POINTER_STALE │ (终态：拒绝在陈旧代码上盲审)
   └───────────┘    └─────┬─────┘   └───────────────┘
      ▲                   │ (执行期 TTL: 默认 300s)
      │          fulfill_contract()
      │  ┌────────────────┼────────────────┬────────────────┐
      └──┤ (执行超时)      │ (Schema 通过)   │ (重试 > 2 次)   │ (审查期间文件被篡改)
         │                ▼                ▼                ▼
         │          ┌───────────┐   ┌───────────────────┐ ┌───────────────┐
         └──────────│ COMPLETED │   │ VALIDATION_FAILED │ │ POINTER_STALE │
                    └───────────┘   └───────────────────┘ └───────────────┘
```

> *关于 `POINTER_STALE` 与 `SELF_CONTAINED` 补丁模式的边界说明 (FC-202)*：当磁盘文件与派单基线 SHA-256 不一致时，工单默认流转至终态 `POINTER_STALE`；**唯一例外**是只读审查类任务（`code_review` / `architecture_audit`）附带了同时通过三重闸门的统一差异补丁（`git_patch` / `--patch-file`）：每个声明文件块必须含至少一个带真实 `+`/`-` 内容的 `@@` hunk（否则 `EMPTY_PATCH_HUNKS` / `EMPTY_PATCH_CONTENT`），且补丁触及路径必须覆盖全部指针文件（否则 `PATCH_DOES_NOT_COVER_POINTERS`）。在此 `SELF_CONTAINED` 模式下，`poll_next_task` 返回 `patch_mode: "SELF_CONTAINED"` 及显式告警 `workspace_warning`，指示审查方以 `git_patch` 为准，且交单后 `verified_sha256` 显式标记 `__verified_on_disk__: "NO"` 与 `__unverified_pointers__`。

持单方对 `CLAIMED` 工单的生命周期控制（均要求 `agent_id === target_agent`）：

| 调用 | 状态流转 | 护栏 |
| :--- | :--- | :--- |
| `release_contract` | `CLAIMED → SUBMITTED`（回到队尾，排队窗口重新计时） | 清零 `extend_count`（续期额度属于当前持有者），但**保留** `retry_count`：Schema 失败熔断是工单级配额，退单不能洗掉已消耗的重试预算。超出绝对生命期上限时拒绝。单张工单最多退回 3 次。 |
| `extend_ttl` | `CLAIMED → CLAIMED`（`claimed_at = now`） | 必须在当前执行窗口内调用；每位持单者最多续期 5 次；`now ≥ created_at + 4 × queue_ttl_sec` 后拒绝续期。 |
| `fail_contract` | `CLAIMED → FAILED`（终态） | 必须提供 `reason`，落库为 `WORKER_FAILED: <reason>`；若窗口已过期才上报，则置为 `TIMED_OUT` 并保留失败原因。 |

### 2. 全文件 SHA-256 指纹校验、预检与 TOCTOU 软失败缓冲 (ADR-0004)
- **派单快照**：`dispatch_contract` 读取磁盘文件，记录字节数 `size`、全文件 `sha256`（64 位 hex）以及非空首末行 `first_line` / `last_line`。若文件在最近 3 秒内刚被修改，返回 `warning` 提醒确认 IDE 缓冲区已落盘。
- **领单核验**：`poll_next_task` 严格按 `存在性 -> 字节数 size -> 全文件 sha256` 顺序核验（绝不以 `mtime` 单独判死刑，避免 IDE 无变更保存导致误杀）。若不一致，异步等待 `150ms` 重试一次（非阻塞，FC-203）排除瞬态写入；若仍不一致，除附带完整覆盖指针的 `git_patch` 只读任务降级为 `SELF_CONTAINED` 模式（附带 `workspace_warning`）外，其余直接置为终态 `POINTER_STALE`。
- **只读预检 (`verify_contract`)**：纯只读命令，允许 Worker 或外部脚本在交单前核验指针健康度（返回 `valid: true/false` 与脏文件清单），不消耗工单状态。
- **TOCTOU 软失败缓冲**：`fulfill_contract` 在交单时二次核验全文件指纹。若检测到脏指针：
  - **第 1 次超标（Strike 1）**：返回 `RETRY_NEEDED`，工单保持 `CLAIMED` 并自动续期执行窗口，返回脏文件清单与抢救指引（`git stash` / `git checkout -- <file>`）。
  - **第 2 次超标（Strike 2）**：流转至终态 `POINTER_STALE`，但将已提交的审查结果完整保存在 `salvaged_result_json`，确保长文本 Token 产出绝不因指针陈旧而白费。
- **TOCTOU 竞态收窄**：任何基于文件系统的协作协议都无法从物理上完全消除磁盘读取与数据库行提交之间的微秒级理论时间差；FerryCat 通过领单（`poll`）与交单（`fulfill`）两阶段双重 SHA-256 复核，将传统长达数分钟的盲审窗口极限收窄至 SQL 原子事务提交前的微秒/纳秒级间隙。

### 3. 单方向交付与有界 Schema 重试 (`RETRY_NEEDED` $\le 2$)
- 使用带缓存的 Ajv 校验器验证 `structured_output`，并将校验错误压平为单行路径列表（如 `["/passed: must be boolean"]`）。
- 前 2 次校验失败返回 `RETRY_NEEDED` 供模型当轮修正（每次驳回同时重置执行窗口，修正过程不会被 TTL 饿死）；第 3 次失败直接流转至终态 `VALIDATION_FAILED`，防止模型陷入无限重试消耗 Token。

### 4. 两阶段独立 TTL 与先读后写惰性清理
- 排队期 `queue_ttl_sec`（默认 1800s）与执行期 `exec_ttl_sec`（从 `claimed_at` 起算）分离，防止排队 29 分钟的任务刚被认领 1 分钟就被误判超时。
- `exec_ttl_sec` 按 `task_type` 分级默认：`code_review` / `architecture_audit` → 1800s（深度思考或人在回路），`implementation` / `test_generation` → 300s；派单时显式传入的 `exec_ttl_sec` 优先。
- `poll_next_task` 先执行无写锁的 `SELECT COUNT(*)` 探测过期项，仅当存在过期工单时才执行 `UPDATE`；`inspect_mesh_state` 保持纯只读，零写锁竞争。

### 5. 双端纵深路径安全防线
- 在派单（`dispatch`）与领单/交单（`worker`）两侧同时强制执行工作区目录包含校验（阻断 `..` 路径逃逸）与敏感文件黑名单拦截（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`*credentials*`、`*secret*`、`.npmrc`、`.git/config`）。
- **工作区路径解析**：建议显式传入 `workspace_root` 绝对路径。若传入相对路径，系统将自动基于当前工作目录（`process.cwd()`）通过 `path.resolve` 规范化为确定性绝对路径。

### 6. 威胁模型与安全边界声明 (同机同用户受信 IPC)
- **环境信任假设**：FerryCat 定位为**面向同机同操作系统用户的跨宿主 AI 开发者协作总线**。所有 IDE 宿主与 Worker 均运行在同一本地用户权限下，共享本地工作区（`workspace_root`）与本地 SQLite 文件（`~/.ferrycat/mesh.db`）。
- **防护范畴**：双端路径防逃逸（`assertSafePointerPath`）与敏感文件模式黑名单旨在防范跨宿主误触敏感配置（如 `.env`、SSH 密钥）、软链接越界与无意识的目录逃逸。
- **守护进程执行面**：在守护进程模式（`ferrycat-cli daemon`）下，处理脚本通过 `execFile` 直接执行。`ferrycat.config.json` 或处理脚本所在目录的写权限等价于宿主代码执行权限（详见 ADR-0005 §2.2），请确保配置文件置于本地受信任路径。
- **非防护目标**：FerryCat **不作为**面向不受信外部网络、多租户强隔离或恶意本地进程伪造 `AGENT_NAME` 的零信任安全网关。

---

## 适用边界（什么情况下不该用 FerryCat）

1. **两端不共享同一本地文件系统**：FerryCat 依赖按引用传递文件指针（Context Offloading by Reference），要求双方能访问同一份 `workspace_root`。
2. **单轮简单问答即可解决的任务**：每次跨宿主交接需要 3 次人工窗口切换（约 15~25 秒操作开销），简单问题直接在单个 IDE 内完成即可。
3. **跨步骤复杂有向图编排**：FerryCat 的守护进程（`ferrycat-cli daemon`）负责同机多 Agent 之间的单步契约分发与进程生命周期托管；若需跨多步骤的复杂动态 DAG 有向无环图分支编排，请使用专门的工作流引擎（如 [PatchCat](https://github.com/GuoBug/ai-prompt-orchestrator)）。

---

## 守护进程与声明式处理 (Controlled Daemon, ADR-0005)

FerryCat 支持受控后台守护进程，通过 SQLite 微事务 CAS 租约锁实现多进程安全抢占与故障转移，并强制通过 `ferrycat.config.json` 静态绑定脚本处理器（非常适合挂载 `tsc` / `eslint` / AST 静态分析守卫，或接入 `Jest` / `Vitest` / `Pytest` 自动化测试套件作为确定性验证 Worker）：

```bash
# 单次轮询分发并执行已声明的处理脚本
ferrycat-cli daemon --config ./ferrycat.config.json --once

# 启动后台守护主循环
ferrycat-cli daemon --config ./ferrycat.config.json
# 只读查询租约归属与预写日志健康度
ferrycat-cli daemon --status
```

配置文件形态示例（`ferrycat.config.json`）：
```json
{
  "version": 1,
  "daemon": {
    "poll_interval_ms": 1000,
    "lease_ttl_sec": 30,
    "heartbeat_interval_ms": 10000,
    "notify": true
  },
  "agents": {
    "workbuddy": {
      "handlers": {
        "code_review": {
          "exec_file": "./scripts/review-handler.js",
          "pass_env": ["CUSTOM_ANALYZER_PATH"]
        }
      }
    }
  }
}
```

---

## 快速上手 (Quickstart)

### 0. 先用一条命令看它到底是什么（`ferrycat demo`）

在配置任何 MCP 之前，先花 3 秒看一遍完整闭环：

```bash
npx ferrycat demo
```
*(亦可使用完整形式 `npx -p ferrycat ferrycat-cli demo`)*

它会在系统临时目录里建一个完全隔离的沙箱（独立 SQLite + 示例源码 + 示例 handler），
跑完 `派单 → 认领 → 受控执行 → TOCTOU 复核 → COMPLETED` 全流程，然后自动删除沙箱。
**不会读写你的真实工作区，也不会碰 `~/.ferrycat/mesh.db`。**

```text
⚡ FerryCat Zero-Config Sandbox Demo ⚡
Sandbox: C:\Users\...\Temp\ferrycat-demo-c5iK6V

  ✔ [1/4] Contract Dispatched
    Locked    src/calc.ts (sha256: ce3ba9a5...bc5d)
  ✔ [2/4] Contract Claimed
    Lease     7424261d-9a3f-4a86-a7ff-de278c273e96
  ✔ [3/4] Execution & Schema Check
    Heartbeat 1 lease renewal(s)
  ✔ [4/4] Contract Completed
    TOCTOU    fingerprints matched (0 dirty files)

  🎉 End-to-end multi-agent handoff verified successfully!
```

| 选项 | 作用 |
| :--- | :--- |
| `--proposal` | 运行 5 步零改盘补丁提案 + 基线防漂移锁原子 `git apply` 演练（ADR-0007） |
| `--json` | 输出结构化结果，便于 CI 或上游脚本断言 |
| `--keep` | 保留沙箱目录并打印路径，方便用 `sqlite3` 手动 inspect 生成的表 |
| `--no-color` | 关闭 ANSI 颜色（非 TTY 或设置 `NO_COLOR` 时自动关闭） |

### 1. 推荐：零配置免安装挂载 (npx)

无需手动克隆仓库或本地编译。推荐直接运行 `npx ferrycat init --yes`（或按角色裁剪注入：`--client antigravity --role requester` / `--client workbuddy --role worker`，ADR-0007）自动探测本机已安装的 IDE 宿主（Antigravity、WorkBuddy、Cursor、VS Code、Windsurf、Claude Desktop、Claude Code）并安全合并注入配置（自带原文件备份与 JSONC 注释保护），或在各 IDE 宿主的 MCP 配置文件中手动声明（基于全局或 `npx -y ferrycat`）：

#### Antigravity 宿主配置
编辑 `%USERPROFILE%\.gemini\antigravity\mcp_config.json`（macOS/Linux 为 `~/.gemini/antigravity/mcp_config.json`）：
```json
{
  "mcpServers": {
    "ferrycat": {
      "command": "npx",
      "args": ["-y", "ferrycat"],
      "env": {
        "AGENT_NAME": "antigravity"
      }
    }
  }
}
```

#### WorkBuddy / Claude Code / Cursor / Codex 宿主配置
在目标宿主的 MCP 配置文件中指定对应 `AGENT_NAME` 即可：
```json
{
  "mcpServers": {
    "ferrycat": {
      "command": "npx",
      "args": ["-y", "ferrycat"],
      "env": {
        "AGENT_NAME": "workbuddy"
      }
    }
  }
}
```

### 2. 全局安装或本地源码模式

- **全局 CLI 安装**：
  ```bash
  npm install -g ferrycat
  ```
  在 MCP 配置文件中直接指定 `"command": "ferrycat"` 即可。
- **本地源码编译（适合贡献者二次开发）**：
  ```bash
  git clone https://github.com/GuoBug/FerryCat.git
  cd FerryCat
  npm install
  npm run build
  npm test
  ```
  本地调试时可将配置中的 `command` 与 `args` 设为：
  `"command": "node"`, `"args": ["--experimental-sqlite", "/path/to/FerryCat/dist/index.js"]`。

---

## 一级入口：CLI 极速总线与自动化调度 (`ferrycat-cli`)

除了作为 MCP Server 嵌入在 IDE 内部供大模型自主调用外，FerryCat 原生提供一级命令行工具 **`ferrycat-cli`**。同一个 `ferrycat` 可执行文件会根据首个参数自动分流：无参数时启动 MCP Server，带子命令时走 CLI。因此免安装即可直接运行 `npx ferrycat <command>`（全局安装后也可用 `ferrycat-cli <command>`）。它与 MCP 共享同一份 `~/.ferrycat/mesh.db` 数据库与 Zod 校验契约，无需切换 IDE 窗口即可在终端直观排查链路、接入 Git Hook 或自动化 CI：

### 1. 终端可视化监控（ASCII 状态总线）
实时打印工单流转状态、执行租约与报错信息，无需打开数据库查看：
```bash
# 查看全局工单 ASCII 终端表格
npx ferrycat inspect

# 按接收方过滤（例如仅查看 target 为 antigravity 的工单）
npx ferrycat inspect --target antigravity
```

### 2. 交付前只读预检（Pre-Flight Verify）
在正式交付前，无需变更契约状态即可安全核验磁盘文件指针一致性，杜绝因未落盘修改导致的假阳性交付：
```bash
npx ferrycat verify --id <CONTRACT_ID>
```

### 3. 本地 CI 与自动化 Worker 执行
监听契约队列并直接拉起本地脚本执行（支持安全脚本执行与非零退出自动熔断为 `FAILED`）：
```bash
# 启动常驻 Worker 监听并自动执行指定脚本（无 Shell 注入风险）
npx ferrycat worker --agent codex --mode=exec --exec-file ./scripts/review.sh --delivery envelope
# 标准载荷与 Handler 范例模板见 docs/examples/（dispatch.example.json / fulfill.example.json / handler.example.cjs）
```

### 4. 零配置一键沙箱演练 (demo)
在系统临时目录中构建沙箱，验证两端 Agent 派单、认领、心跳保活与交单的完整流转：
```bash
npx ferrycat demo
```
完整参数（`--keep` 保留 SQLite 供手动 inspect、`--json` 供 CI 断言等）见 [快速上手 §0](#0-先用一条命令看它到底是什么ferrycat-demo)。

### 5. 受控常驻守护进程（daemon，ADR-0005）
脱离前台控制台，基于 SQLite WAL 短事务原子 CAS 租约与声明式配置自动拉起白名单脚本，无人值守但严格受控：
```bash
# 依据当前目录 ferrycat.config.json 启动常驻守护中枢
npx ferrycat daemon --config ./ferrycat.config.json

# 指定监听单一 Agent 且仅处理一次工单后退出（适合轻量调度）
npx ferrycat daemon --agent workbuddy --once
```

### 6. 存储空间回收、冲突补丁导出与 Git Worktree 隔离执行（ADR-0008）
```bash
# 清理超过 14 天的终态工单大文本补丁并收缩磁盘页（绝不触碰活跃 SUBMITTED/CLAIMED 工单）
npx ferrycat prune --older-than 14d --strip-blobs --vacuum

# 遇到 PROPOSAL_CONFLICT 时一键将库内补丁安全导出为本地文件供审阅合入
npx ferrycat apply --id <CONTRACT_ID> --export-patch ./pending.patch

# 在临时分离 Git Worktree 中隔离运行子进程（支持编译自检、>512KB 重构与二进制产物）
npx ferrycat worker --agent workbuddy --mode=exec --once --isolation worktree --exec-file ./handler.cjs
```

---

## 暴露的 MCP 工具契约与角色治理面 (ADR-0007)

全部 MCP 工具均声明原生 `ToolAnnotations`（全量显式标注 `openWorldHint: false`；纯只读工具标注 `readOnlyHint: true, idempotentHint: true`；不可逆失败与写盘应用标注 `destructiveHint: true`），减免桌面宿主审批弹窗摩擦。同时支持通过环境变量 `FERRYCAT_ROLE=full|requester|worker`（或启动参数 `--role`）按角色裁剪暴露的工具集合，节省宿主 Context Token 并防止发单宿主误调 `poll_next_task`：

| 工具名 | 暴露角色 | 职责与事务行为 |
| :--- | :--- | :--- |
| **`dispatch_contract`** | `full`, `requester` | 校验路径黑名单 $\to$ 计算全文件 SHA-256 与首末行快照、检测同工作区活跃指针交集（`overlapping_contracts`）、支持 `write_mode: 'direct' \| 'proposal'` $\to$ 写入 `SUBMITTED`。 |
| **`poll_next_task`** | `full`, `worker` | 先读后写清理超时工单 $\to$ `changes === 1` 原子抢占为 `CLAIMED`（透传 `write_mode`）$\to$ 校验文件指纹（含 150ms 异步重试 FC-203 或 `SELF_CONTAINED` 降级，否则置为 `POINTER_STALE`）。 |
| **`fulfill_contract`** | `full`, `worker` | 双轨 TOCTOU 复核：轨道 A（只读审计）与轨道 B2（`write_mode: 'proposal'`）强制零改盘；轨道 B1（`write_mode: 'direct'`）记录改后 SHA-256 $\to$ 校验 Ajv JSON Schema 与 `proposed_patch` $\to$ 置为 `COMPLETED`。 |
| **`apply_contract_patch`** | `full`, `requester` | 核验发单基线 SHA-256 防漂移锁（任何中途修改即以 `PROPOSAL_CONFLICT` 拒绝，严禁模糊合并）$\to$ `git apply --check` 预检（支持 `dry_run`）$\to$ `git apply` 原子应用补丁并写入改后 `verified_sha256` 与 `proposal_applied_at`。 |
| **`release_contract`** | `full`, `worker` | 将 `CLAIMED` 工单退回队尾重新置为 `SUBMITTED`。保留 `retry_count`（工单级熔断配额），清零 `extend_count` 与 `toctou_strike`。最多退回 3 次；超出绝对生命期上限时拒绝。 |
| **`extend_ttl`** | `full`, `worker` | 心跳续期：重置执行窗口（`claimed_at = now`），最多 5 次，总生命周期有上限。 |
| **`fail_contract`** | `full`, `worker` | 携带必填 `reason` 将 `CLAIMED` 工单置为终态 `FAILED`（`destructiveHint: true`）。 |
| **`verify_contract`** | `full`, `requester`, `worker` | 只读预检与完结复核（`readOnlyHint: true`）：按轨道核验磁盘文件指纹与初始基线或已提交的 `verified_sha256`，不变更任何状态。 |
| **`inspect_mesh_state`** | `full`, `requester` | 纯只读查询（`readOnlyHint: true`）工单状态、结构化产出、`patch_sha256` / `proposed_patch_sha256`（传入 `include_patch: true` 可展开补丁正文）与动态 `is_logically_expired`。 |

> **关于 `write_mode: 'proposal'` 适用边界与结构化 `remediation` 的说明 (ADR-0007)**：
> - **何时选用 `proposal` vs `direct`**：`write_mode` 默认保持 `'direct'`（兼容 ADR-0006 原地改盘）；当多个 IDE Agent 共享同一 `workspace_root` 并发协作时，可通过 `write_mode: 'proposal'`（CLI 对应 `dispatch --write-mode proposal` $\to$ `fulfill --proposed-patch-file` $\to$ `apply --id <ID> [--dry-run]`）实现 Worker 零改盘交付与 Requester 受控落盘。
> - **工程代价与限制**：`apply_contract_patch` 依赖本机 `PATH` 中具备 `git` 命令以执行 `git apply`；`proposed_patch` 上限为 `512KB` UTF-8 统一文本补丁（不支持二进制补丁或 `120000` 符号链接模式），且采用全文件 SHA-256 严格基线锁而非自动三方合并。
> - **结构化自愈信封**：所有非 `COMPLETED` 响应分支均携带 `remediation: { action, retryable, hint }`，支持脚本与智能体无歧义地判定自愈动作。

> 💡 **架构决策记录 (ADR) 与工程验证沉淀**：
> - [ADR-0001: 采用跨宿主 SQLite WAL 总线与人工调度即时轮询模型](docs/adr/0001-cross-host-sqlite-wal-and-poll-model_zh.md)（为什么采用 `node:sqlite` WAL + `poll_next_task`，而非 60s 长轮询挂起或单连接 MCP Tasks）
> - [ADR-0002: 全文件 SHA-256 指纹防盲审、TOCTOU 闭合与跨宿主多模型实测记录](docs/adr/0002-fingerprint-toctou-and-cross-model-audit_zh.md)（指针陈旧防护设计与 3 模型真实互审复盘记录）
> - [ADR-0003: GUI 沙箱与 CLI 进程混合分层架构、唤醒边界与双通道 Worker 选型](docs/adr/0003-gui-cli-hybrid-architecture_zh.md)（桌面人在回路审批闸 vs 自研 CLI 双通道自治）
> - [ADR-0004: 审议分离协议、TOCTOU 软失败缓冲与审查期不可变基线规范](docs/adr/0004-review-mutation-separation-and-toctou-buffer_zh.md)（如何彻底规避审查者“边审边修”或并发写入引发的工单报废；真实案例见 2026-10-27 真实总线工单 `fc_1793098036393_aea8bb9b` 漂移拦截）
> - [ADR-0005: 受控守护进程、短事务 CAS 租约与安全执行边界](docs/adr/0005-controlled-daemon-and-process-supervision_zh.md)（微秒级原子 CAS 租约如何防死锁、声明式 handler 如何将任意 Shell 注入面彻底收敛）
> - [ADR-0006: 读写双轨 TOCTOU 语义与变更型任务双哈希交单存证协议](docs/adr/0006-dual-track-mutation-fulfillment_zh.md)（为什么 `implementation` / `test_generation` 任务在 `pointers` 保留修改前基线并在 `verified_sha256` 落库修改后产物哈希；实战案例：`fc_1793100801409_4eedf544`）
> - [ADR-0007: 按角色裁剪的 MCP 工具面、活跃指针冲突预警、零改盘提案模式与结构化自愈信封](docs/adr/0007-scoped-mcp-surface-proposal-patch-and-remediation_zh.md)（`ToolAnnotations`、`FERRYCAT_ROLE` 角色裁剪、并发重叠预警、`write_mode: 'proposal'` + `apply_contract_patch` 闭环及机器可分支 `remediation`）
> - [ADR-0008: 终态存储清理、冲突补丁安全导出与受控临时 Git Worktree 隔离执行器](docs/adr/0008-prune-patch-export-and-worktree-isolation_zh.md)（`ferrycat prune`、`apply --export-patch` 以及支持超 512KB / 二进制产物与崩溃孤儿回收的 `isolation: 'worktree'`）
> - [FerryCat 演进路线图 (Roadmap)](docs/roadmap_zh.md)

---

> **关于作者**  
> **郭强 (GuoBug)**，Product Engineer，做平台工程也做业务增长。目前主要在折腾 AI 工作流编排、DAG 状态机与确定性系统架构。  
> 开源项目与主页：[https://github.com/GuoBug](https://github.com/GuoBug) · [https://guobug.github.io](https://guobug.github.io)  
> 欢迎就工作流引擎架构、拓扑调度和低门槛开发体验交流指教。
