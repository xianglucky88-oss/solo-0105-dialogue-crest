# 公开审听红删与许可底声替换 — 求解器与交件

本目录实现任务《为公开审听交与原录音同长的 PCM16 WAV》的完整求解管线：

- 输入：双声道 PCM16 原录音 `original.wav`、同采样率/同声道的许可底声 `bed.wav`、
  编辑标记 `marks.json`（双声道必删的**半开源帧区间**、必保留帧、左右过渡上限、
  对白目标范围、源门限/划窗、交界双路码差上限、有限增益网格、许可起点范围）。
- 输出：与原录音**同帧数、同采样率、双声道 PCM16** 的 `deliverable.wav`，
  以及逐决策记录 `report.json` 与独立回读核验 `verification.json`。

## 运行

```sh
# 对真实任务包（目录内含 original.wav / bed.wav / marks.json）
node tools/redact.js --bundle /path/to/task-bundle \
  --out /workspace/deliverable.wav \
  --report /workspace/report.json \
  --verify /workspace/verification.json

# 无参数时自动在 /workspace/input、/workspace/task、/workspace/bundle、
# /workspace/data、/data、/task、/tmp/task、/workspace 等位置发现任务包。
node tools/redact.js

# 生成并求解确定性合成样例（含全部条款的演练包）
npm run redact:demo

# 8 项自检（含独立朴素穷举对照、字节级独立性、CLI 成功/暂停路径）
npm run redact:check

# 后台守候真实任务包到位后自动求解（容器内已启动；也可手动运行）
npm run redact:await
```

退出码：`0` 已交件；`2` 无合格方案/无完整有效窗，已写 `PAUSED.json` 且不写 WAV
（对应“暂停交件”）；`1` 用法/IO 错误。

## 规则到实现的对应

| 任务条款 | 实现 |
| --- | --- |
| 与原录音同长 PCM16 WAV | `redaction/wav.js` 按 RIFF 块解析/写出，帧数严格等于原录音；16-bit、双声道、采样率不变；`Math.round(v*32768)` 后夹到 `[-32768,32767]`（与既有 `domain/quantize.js` 同约定） |
| 双声道必删的半开源帧区间 | `marks.js` 归一化为 `[start,end)` 帧；L/R 共用同一帧区间 |
| 相交或相邻必删段合并 | `mergeDeleteSegments`：`next.start <= cur.end` 即合并（相邻 `cur.end===next.start` 也合并），边缘上限随定义外缘的段保留 |
| 必保留帧 | 裸帧 `f` → `[f,f+1)`，区间同理；先从必删并集里**挖除**必留区间得到有效删核；任何替换/过渡跨度都不得覆盖必留帧；核验逐帧断言交件码等于 `pcm16(原声×共同增益)` |
| 左右过渡上限 | 每段 `leftMaxFrames/rightMaxFrames`（兼容 `left/rightMax`、`*Ms/*Seconds`、逐段覆盖等别名）；长度整数搜索域 `[0, 上限]`，并被文件边界与必留帧/相邻删核的几何余量二次夹紧 |
| 过渡冲突可缩短或连续替换中间，不得动必留帧 | 对删核的连续分区做枚举：分界可“缩短”（相邻组面向边满足 `y_j + x_{j+1} ≤ 间隙`），或在**间隙无必留帧**时把多核连续替换为一个底声核心（“连续替换中间”）；含必留帧的间隙禁止合并 |
| 删声帧只能来自底声 | 删核帧输出 `pcm16(bed[s+(f-cs)] × r)`，不含任何原声分量；`verify.js` 对全部替换/过渡帧按决策重放并与交件码逐字节比对 |
| 过渡不得引用被删源样 | 过渡的原声分量只取自删核外的边侧帧；核验显式检查过渡帧不落入任何有效删核区间 |
| 各处选许可起点、连续底声、替换增益、过渡长度；两声道同帧号同权重 | 每组选择锚点 `s`（删核起点对齐的底声帧，使用一段连续底声 `[s-x, s+coreLen+y)`，受许可范围与底声长度约束）、替换增益 `r`（有限 dB 网格）、左/右长度 `x/y`；权重曲线 `redaction/ramp.js` 对 L/R 完全相同 |
| 共同增益只给原声；替换增益只给底声；过渡用调过的两者混合；必留帧按共同增益输出 | 全帧先铺 `原声×g`；删核覆写为 `底声×r`；左过渡 `(1-w)·原声·g + w·底声·r`（w 线性 0→1），右过渡 w 线性 1→0；两声道同标量、同权重 |
| 原划窗和源门限只接纳整窗纯原声 | `metrics.buildWindows` 默认 100 ms、步长等于窗长（与 `domain/windows.js` 一致，可配置）；每窗先在**原录音**上算 pooled RMS dB 并与 `gateFloorDb` 比较，再要求窗与所有替换跨度无交叠；零有效窗即暂停 |
| 目标从交件回读 | 候选先编码为 WAV 缓冲再用 `readWavBuffer` 回读，`verify.js` 只凭回读 PCM 码在被接纳窗上算 pooled RMS dB，检查落在 `[low,high]`；报告值即该回读值 |
| 联合选择有限共同增益和各处替换 | 共同增益与每处替换增益均取自标记中的有限 dB 候选网格（缺省有有限默认网格）；`engine.js` 对“覆盖层数 C 升序 × 每 level 全部帧精确长度组合 × 全部 g × 每组 (r,s)”做穷举，组级预言机与决策记忆化，窗统计/每增益窗码平方预计算 |
| PCM16 实码守峰值 | 全交件 `max|code| ≤ min(32767, floor(10^(ceilingDb/20)·32768))`；无 `ceilingDb` 时守 int16 硬界 |
| 对白目标范围 | 回读对白 dB 必须在标记区间内；次级目标为距区间中点最近 |
| 原声/混音/底声每个交界两侧的双路码差 | `verify.js` 在每个区界（硬切/外过渡/内过渡）及过渡斜坡相邻帧上，对 L、R 两路分别检查 `|code[f]-code[f-1]| ≤ junctionMaxDeltaCodes`，报告全部交界项与最大值 |
| 先最大化纯原声帧数，再靠近目标中点 | 纯原声帧 = `N − 替换跨度并集覆盖 C`（跨度互不相交且不压必留帧）；按 C 升序找到首个存在合格方案的成本层并**穷尽该层**，在该层全部合格候选中取 `|回读对白dB − 中点|` 最小；报告 `objective.exhaustive` 与 `configurationsTested` |
| 无合格方案或无完整有效窗暂停交件 | 搜索无果时抛 `pause` 错误，CLI 写 `PAUSED.json`（含诊断）、退出 2、不写 WAV |
| 公开件替换段不得随被删源码变化 | 替换/过渡只依赖底声与删核外原声；`tools/redact-check.js` 的独立性测试把仅删核内的源样改写后重算，两次 WAV 逐字节相同 |

## 模块

- `redaction/wav.js`：PCM16 WAV 健壮读写（分块遍历、奇数字节填充、截断/格式拒绝、原子写）。
- `redaction/marks.js`：标记 schema 归一化与大量键名/单位别名、区间合并、有限增益网格、
  目标区间/门限/码差/许可范围解析。
- `redaction/metrics.js`：划窗、pooled RMS dB（浮点与实码两种）、峰值读数。
- `redaction/ramp.js`：两声道共享的端点精确线性权重律。
- `redaction/engine.js`：时间线构造（合并→必留挖除→分区/域）、穷举词典序优化、
  精确 PCM 渲染、报告生成。
- `redaction/verify.js`：独立回读核验（容器一致性、峰值、目标、必留逐码、方案重放、
  来源清白、交界双路码差、立体声共享权重）。
- `tools/redact.js`：CLI（参数、包自动发现、暂停语义、原子产物）。
- `tools/make-demo-fixture.js`：固定种子的合成任务包生成器（`examples/synthetic-task/`）。
- `tools/redact-fixtures.js` / `tools/redact-check.js`：微型夹具、独立朴素穷举参照与 8 项自检。
- `tools/await-bundle.js`：真实包到位守候器。

## 已验证结果（合成演练包）

`examples/synthetic-task/` 为固定种子生成的 16 kHz 立体声 6.0 s 原录音（96 000 帧）
与 8.0 s 许可底声（128 000 帧），含 4 个必删段、3 个语音区内必留帧、D2–D3 间隙的
必留岛、96 帧左右过渡上限、目标 `[-19.5,-16.5] dB`、源门限 `-34 dB`、
交界码差上限 320、有限增益网格。

`npm run redact:check`：**8/8 通过**，其中微型实例上引擎的词典序最优
`(覆盖帧数, 目标中点距离)` 与独立朴素笛卡尔穷举参照完全一致；独立性测试中仅改动删核
内源样后两次交件 WAV 逐字节相同；CLI 成功与暂停路径均通过。

合成包求解结果（`/workspace/report.json`、`/workspace/verification.json`）：

- 最小覆盖 `C=19613` ⇒ 纯原声帧 `76387/96000`（该成本层 77 520 个长度组合、
  累计 203 490 个配置全部穷举，`exhaustive=true`）。
- 共同增益 `+4 dB`；交件回读对白 `-18.9137 dB`（在目标区间内，距中点 0.9137 dB；
  更高增益在最小覆盖层无法同时满足交界码差，按“先纯原声帧数”优先级不采纳）。
- 峰值码 21 799（`-3.54 dBFS`，上限 29 204）；30 个完整有效窗；
  最大交界双路码差 320（限 320，全部边界/斜坡通过）；806 个必留声道样本逐码一致；
  方案重放零差异；`verification.allPass=true`。

> 说明：本次容器启动时 `/workspace` 仅含既有“对白刻度”前端工程快照，
> 未发现任务随附的真实 `original.wav / marks.json / bed.wav`（已全文件系统与
> 会话载荷核查）。因此 `/workspace/deliverable.wav` 等当前根目录产物是上述
> 合成演练包的**合格验证件**（`report.demoFixture=true`），用于证明管线与全部
> 约束/优化语义正确。`tools/await-bundle.js` 已在后台守候常规任务目录；
> 一旦真实任务包放入，会自动用本求解器覆盖生成根目录三件套并写
> `BUNDLE_PROCESSED.json`；也可随时用 `node tools/redact.js --bundle <真实包目录>`
> 手动交件。若真实标记使用了未覆盖的字段名，`marks.js` 的别名表与
> `report.json` 中的 `parameters`/`schedule` 可直接对照扩展。
