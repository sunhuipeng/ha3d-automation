# ha3d-automation 运行模型与宿主架构报告

> 日期：2026-11-30
> 范围：框架层三种执行模式（fork / inprocess / worker）下，常驻自动化、正式版本、影子版本、仿真模式，以及动作（script）与场景（scene）的工作层面。
> 代码依据：`server/config.js`、`server/scripts/executor.js`（`start()` 宿主选择）、`server/scripts/store.js`（`kindOf` / `channelOf` / `EXECUTION_HOST_MODES`）、`server/scripts/{runner,inline-runner,worker-child,worker-runner,hot-pool,hot-worker,sim-control}.js`。

---

## 0. 先澄清四组正交概念

这三个问题经常被混在一起。它们其实是**四个相互独立的维度**，宿主选择只是其中一个维度的结果：

| 维度 | 取值 | 来源字段 | 决定什么 |
|------|------|---------|---------|
| **执行模式（宿主层）** | `fork` / `inprocess` / `worker` | 全局 `config.executionMode`（默认 `fork`）；脚本级 `meta.hostMode` 覆盖 | 脚本代码在哪种执行容器里跑 |
| **运行身份（通道）** | `production`（dryRun=false）/ `shadow`（dryRun=true） | `meta.channel`，经 `channelOf()` 派生 `dryRun` | 设备写是否真实下发、上下文写哪个桶、能否发布/自动恢复 |
| **业务种类** | `automation` / `script` / `scene` | `meta.kind`，经 `kindOf()` 派生（缺省 `automation`） | 常驻 vs 一次性（有无看门狗）、能否按次触发/`ctx.call` |
| **验证方式** | `follow` / `simulate` | 运行时 `opts.verifyMode`，**仅影子实例有效** | 跟随真实数据 vs  worker 内虚拟世界仿真 |

**关键结论先行**：三种执行模式并不是对所有形态"一视同仁"地生效——**影子强制 worker、动作/场景正式版默认走热池（hot）**，只有"正式 + 常驻自动化"或"显式指定 `meta.hostMode`"才真正落到 fork/inprocess/worker 三选一。

---

## 1. 三种执行模式（宿主层）

定义见 `server/config.js` 的 `EXECUTION_MODES = ['fork','inprocess','worker']`（与 `store.EXECUTION_HOST_MODES` 同源），默认值 `fork`。

| 模式 | 执行层面 | 隔离强度 | 内存开销 | 卡死边界 | 生命周期 | 入口文件 |
|------|---------|---------|---------|---------|---------|---------|
| **fork** | 主进程 `fork()` 出的**独立子进程**（默认） | 最硬（进程级） | 最高 | 进程隔离兜底，主进程看门狗 + IPC | 每脚本一进程，跑完/停止即退出 | `runner.js` |
| **inprocess** | **主进程内** VM（`vm` + `guardedCall`） | 最弱（同进程） | 最低 | V8 timeout（`cbTimeoutMs`，主进程最多卡 ~2s） | 脚本即主进程内一个 EventEmitter 句柄 | `inline-runner.js` |
| **worker** | `worker_threads` **线程** | 中（OS 抢占式） | 居中（堆上限 256MB） | `terminate()` 可强杀 vm timeout 拦不住的异步续体 | 每脚本一线程，跑完 `terminate()` | `worker-child.js` + `worker-runner.js` |

> 三种模式的 child 句柄**同形状**（`send` / `on('message')` / `kill` / `stdout` / `stderr` / `exit`），executor 上层生命周期逻辑完全复用，切换宿主无需改业务代码。
>
> `hot`（热池）不是第四种配置模式：它是 **worker 之上的会话复用优化**，底层仍是 `worker_threads`。配置层只有 fork/inprocess/worker 三值。

---

## 2. 宿主选择的三条优先级规则

`executor.js` 的 `start()`（第 441-471 行）按顺序判定，先命中先生效：

| 优先级 | 条件 | `hostMode` | 实际容器 | 说明 |
|:---:|------|-----------|---------|------|
| **1（最高）** | `dryRun === true`（影子版本，含仿真） | `worker` | 每次新建专属 worker，用完即毁 | 未验证代码独享线程；失控只影响自己，看门狗可杀可重启；写隔离另由主进程硬拦截兜底。**任何全局模式下都强制 worker** |
| **2** | `dryRun === false` && `kind !== 'automation'` && 未显式指定 `meta.hostMode` | `hot` | 热池会话（常驻 worker 多路复用） | 触发成本≈一次 `postMessage`；池满降级为新建 worker（不排队、不阻塞） |
| **3** | 其余：`explicitHost \|\| executionMode` | `fork` / `inprocess` / `worker` | 按全局默认或脚本覆盖 | 常驻自动化走这条；不受热池影响 |

脚本级覆盖：`meta.hostMode ∈ {fork, inprocess, worker}` 时优先级高于全局 `executionMode`；影子即使显式指定也被规则 1 覆盖。

---

## 3. 四种运行形态 × 宿主映射（核心表）

| 运行形态 | 通道/身份 | `kind` | `verifyMode` | 默认宿主 | 是否受全局 `EXECUTION_MODE` 影响 | 看门狗 | HA 写 | 真实订阅表 | 运行意图持久化 |
|---------|----------|--------|-------------|---------|:---:|:---:|------|:---:|:---:|
| **常驻自动化** | `production` | `automation` | `follow` | 三选一（默认 `fork`） | ✅ 是（`meta.hostMode` 可覆盖） | ❌ 无 | 真实下发（devMode 时拦写） | ✅ 进 | ✅ `desired-running.json` 自动恢复 |
| **正式版动作/场景** | `production` | `script` / `scene` | `follow` | `hot`（池满→`worker`） | ⚠️ 仅显式 `meta.hostMode` 时 | ✅ 有（`meta.runnerTimeoutMs` > 全局） | 真实下发 | ✅ 进 | ✅ 一次性，`done` 后清除 |
| **影子版本（follow）** | `shadow` | 任意 | `follow` | **专属 `worker`**（强制） | ❌ 否 | ✅ 有 | 全部拦截，只记「影子·拦截写操作」 | ✅ 进（供影子验证） | ❌ 否 |
| **仿真模式（simulate）** | `shadow` | 任意 | `simulate` | **专属 `worker`**（强制） | ❌ 否 | ✅ 有 | 拦截，记**写意图**（service+write 两条） | ❌ 不进（core 内部自管） | ❌ 不持久；崩溃留只读快照 |

补充说明：

- **同一脚本最多 1 正式 + 1 影子实例并行**（槽位互斥），两个正式会争抢设备被拒绝。
- 仿真只在影子槽位发生（正式版不可仿真），是临时状态；跑完必须切回 `follow` 让同一影子版本真跑，才允许 `publish`。
- `devMode` 不改通道身份：正式实例仍是 `dryRun=false`（写正式上下文桶、可自动恢复、可发布），只对设备写下发加一道闸。

---

## 4. 动作（script）与场景（scene）的工作层面

`automation` / `script` / `scene` 三种 `kind` 中，后两者统称**一次性脚本**，运行模型对照：

| 维度 | 常驻自动化 `automation` | 动作 `script` | 场景 `scene` |
|------|------------------------|--------------|-------------|
| 运行模型 | 常驻挂起（靠 `onStateChange` + 自身永久不结束） | 一次性，执行完 `done` | 一次性，执行完 `done` |
| 看门狗 | ❌ 无（避免长驻被误杀） | ✅ 有（超时 `stop`） | ✅ 有（超时 `stop`） |
| 默认宿主（正式通道） | `executionMode`（默认 `fork`） | `hot`（池满→`worker`） | `hot`（池满→`worker`） |
| 影子宿主 | 强制专属 `worker` | 强制专属 `worker` | 强制专属 `worker` |
| 按次触发 / `ctx.call` | ❌ 不可按次触发，但可被 `ctx.call` | ✅ 可 trigger / call | ✅ 可 trigger / call |
| 重启恢复 | ✅ 由 `desired-running.json` 自动恢复 | ❌ 一次性不恢复 | ❌ 一次性不恢复 |
| 热池参与 | ❌ 不进热池 | ✅ 进热池（会话多路复用） | ✅ 进热池（会话多路复用） |

> `kindOf()` 缺省按 `automation` 处理（兼容历史脚本）。缺省派生必须经 `kindOf()`，直接读 `rec.meta.kind` 会把缺 kind 的常驻自动化误判成一次性脚本、加看门狗后被杀（审计 P0-2 已修）。

---

## 5. 热池（hot）与仿真（simulate）的内部层面

### 5.1 热池：worker 上的会话复用

| 项目 | 说明 |
|------|------|
| 线程形态 | 常驻 worker（`hot-worker.js`），默认 1 个，可 `HA3D_HOT_POOL_SIZE` 扩到 N |
| 会话隔离 | 每个会话 = 全新 `createCore()`：realm / ctx 闭包 / 定时器 / 锁 / 统计全会话私有，**结构性零残留** |
| 并发上限 | 默认 `HA3D_HOT_MAX_SESSIONS=4`，满则 `acquireSession` 返回 null → 降级新建 worker |
| 空闲回收 | `HA3D_HOT_IDLE_MS` 默认 5 分钟无会话则 `terminate()`，下次触发懒重建（0=禁用回收） |
| 崩溃边界 | worker `exit` → 所有存活会话按 `exit(1)` 上抛，executor 按崩溃语义处理 |

### 5.2 仿真：worker 内的虚拟世界

| 项目 | 说明 |
|------|------|
| 时钟 | `VirtualClock`，与 `runner-core` 共用同一实例，`simAdvance` 才能推动脚本定时器 |
| 世界 | `SimSession`（实体/上下文/task 虚拟状态），由 `dispatch` 把 reply 回灌 core |
| request 应答 | `emit` 拦截 `request`，在 worker 内**微任务闭环**应答，**不跨 IPC**，避免快进误触发 10s 超时 |
| 控制面 | `simInject / simAdvance / simRunSteps / simSnapshot / simAssert / simMark / simRewind / simExport` 经主进程 `sim-control.js` 下发，worker 内 `simReply` 回执 |
| 日志 | 独立 `data/runtime/<id>/v<n>.sim.log`，虚拟时刻 `+Xs`；不落版本日志 |
| 崩溃 | `done:false` 前同步写 `v<n>.sim.crash.json` 只读快照；`simSnapshot` 可回退读取 |

---

## 6. 记忆要点

1. **影子强制 worker** 是硬规则——任何全局执行模式下，未验证代码独享全新线程，隔离优先于性能。
2. **动作/场景正式版默认 hot**——常驻 worker + 会话多路复用；hot 是 worker 的复用形态，不是第四种执行模式。
3. **常驻自动化不受热池影响**——按全局执行模式（默认 fork）选宿主，靠 `onStateChange` 永久挂起，无看门狗，可自动恢复。
4. **仿真只在影子槽位**——worker 内虚拟时钟 + SimSession 闭环应答，正式版不可仿真。
5. **四个维度正交**：执行模式（宿主）、通道（身份）、kind（运行模型）、verifyMode（验证方式）各自独立，宿主选择是它们共同作用的结果。

---

## 7. 代码索引

| 文件 | 职责 |
|------|------|
| `server/config.js` | `EXECUTION_MODES`、`executionMode` 配置与环境变量覆盖；`DEV_MODE` 闸 |
| `server/scripts/executor.js` | `start()` 宿主选择三规则、实例槽位互斥、看门狗、`publish` 宿主迁移 |
| `server/scripts/store.js` | `EXECUTION_HOST_MODES`、`SCRIPT_KINDS`、`kindOf` / `channelOf` 派生 |
| `server/scripts/runner.js` | fork 宿主：runner-core + IPC 桥 |
| `server/scripts/inline-runner.js` | inprocess 宿主：把 core 伪装成 child 句柄 |
| `server/scripts/worker-child.js` / `worker-runner.js` | worker 宿主：线程适配器 + 仿真宿主（VirtualClock/SimSession） |
| `server/scripts/hot-pool.js` / `hot-worker.js` | 热池：常驻 worker + 会话多路复用 + 空闲回收 |
| `server/scripts/sim-control.js` | 仿真控制面：注入/推进/快照/断言/fixture/模式切换 |
| `skill/references/simulation.md` | 仿真验证手册（simulate → follow → publish 门禁） |
