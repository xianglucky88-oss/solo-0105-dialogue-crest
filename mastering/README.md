# 末代母带多代增益链 —— 工单求解与复核包

本目录是对任务工单《把左右轮流承担对白的节目拷到末代母带》的完整实现：
在仓库既有「对白刻度」规则（`domain/regions.js` 重叠合并、`domain/windows.js`
0.1s 划窗、`domain/gate.js` 门限口径）之上，新增**逐区声道标记、双路独立窗裁决、
多代有限档整数码增益链、逐代硬约束、字典序优化与独立复核**。

- 工单（具体参数实例）：[`data/workorder.json`](data/workorder.json)
- 原料节目（确定性合成的 PCM16，L/R 轮流对白）：[`data/program.wav`](data/program.wav)
- **末代母带成品**：[`out/master.wav`](out/master.wav)（PCM16 立体声 16 kHz / 192000 帧 / 12 s）
- 求解报告（全量窗裁决、逐代轨迹、回读、搜索前沿）：[`out/report.json`](out/report.json)
- 独立复核结论：[`out/verification.json`](out/verification.json)
- 交付读数（人读）：[`out/readback.txt`](out/readback.txt)

## 一句话结论

穷尽 5525 个档序列（其中 396 个满足全部逐代硬约束、36 个满足末代 RMS 区间）后，
字典序最优解为 **G1 `+6 dB`（档#12）→ G2 `-1.5 dB`（档#5）→ G3 `+1 dB`（档#14）**：

| 指标 | 结果 |
|---|---|
| 各代截平帧（双路同帧只计一次） | G1=6，G2=0，G3=0；**总截平帧数 = 6**（第一目标最小） |
| L 路有效窗末代码 RMS（33 窗） | **9349.95 码 = -10.893 dBFS**（区间 [7600,9800]，目标 8800，偏差 549.95） |
| R 路有效窗末代码 RMS（33 窗） | **8786.48 码 = -11.433 dBFS**（区间 [7000,9400]，目标 8300，偏差 486.48） |
| 偏差和（第二目标） | **1036.433521 码**（4 个最小截平候选中最小，并列按档索引字典序） |
| 全片绝对峰（实际 WAV 回读） | **30935 码 = -0.500 dBFS** @ 11.1499 s 帧 178399，R 声道 |
| 6 个截平帧位置 | `[167999,168000,168001]`（10.50 s 处 L 脉冲）与 `[178399,178400,178401]`（11.15 s 处 R 脉冲），全部在对白区之外 |
| 保护窗 | P1/L/r1 实码峰 18558 ≥ 13000；P2/R/r2 14804 ≥ 14000；P3/L/r5 18110 ≥ 18000（均在对应代输出上核查） |

独立复核器用**另写的直接公式实现**重放该序列，与 `master.wav` 回读码**逐码相同**，
并无剪枝穷举确认该序列就是字典序首选最优（27 项检查全部 PASS）。

## 复现命令

```sh
# 一键：重新确定性生成原料 -> 求解 -> 独立复核 -> 自测
npm run task:all

# 或分步
npm run task:material   # node mastering/bin/make-material.js  -> data/program.wav（字节确定性）
npm run task:solve      # node mastering/bin/solve.js           -> out/master.wav + out/report.json + out/readback.txt
npm run task:verify     # node mastering/bin/verify.js          -> out/verification.json（退出码 0/1）
npm run task:selftest   # node mastering/bin/selftest.js          # 10 组边界/端到端/拒收自测
```

对任意工单与原料（路径参数，不依赖本实例）：

```sh
node mastering/bin/solve.js  --order /path/workorder.json --source /path/program.wav --out /path/out
node mastering/bin/verify.js --order /path/workorder.json --out /path/out
```

无解时 `solve.js` 不写 `master.wav`，改写 `out/rejection.json` 并以退出码 **3** 拒收
（见 `data/workorder.draft1.json` 与 `out/rejection-draft1.json` 保留的一次真实无解草稿；
`selftest.js` 内含 CLI 退出码 3 的自动断言）。

原有 Web 应用与 10 个主流程检查不受影响：`npm run check` 全部通过，`npm run build` 正常。

## 工单语义的精确定义（复核契约）

工单 JSON 的 `schema` 为 `dialogue-mastering-workorder/1`。本实例把任务文字中
未给死的数值（门限、倍数、步长、上下限、目标、保护窗）全部写在工单里；引擎只认工单。

1. **分区与声道身份**：每个 region 有 `speaker: "L"|"R"`。先按声道分组，
   再按 `domain/regions.js` 现有规则排序并合并**相交或相接**区间（`row.start <= tail.end`），
   然后按 `domain/windows.js` 同构方式以 `window.stepSeconds=0.1`（=1600 帧@16k）
   从每个合并段起点连续切块，末块截到段尾。两路各自独立，声道编号 0=L、1=R
   贯穿分析、链路、报告与 WAV，**不做任何声道互换**。
2. **源窗有效**（逐窗、在原料整型码上）：
   - 过门：指定讲话声道窗的均方幅度 dB `10·log10(mean(code²)/32768²) ≥ gate.floorDb`（本单 -34，沿用现有默认口径）；
   - 倍数：`mean(code_speaker²) ≥ ratio.multiple · mean(code_other²)`（本单 4）；
   - 两者同时成立才有效。本单 r1/r3/r5 给 L 各 11 窗、r2/r4/r6 给 R 各 11 窗，
     共 **L 33 / R 33** 个有效窗；r7（工单标 L 但强声在 R 且 L 近床位）9 窗、
     r8（低能耳语）7 窗全部落选，落选原因逐窗记录在报告 `windowAnalysis`。
3. **峰与截平全覆盖**：每代对**整条节目**（含非对白区与落选窗所在帧）扫描
   绝对峰与截平；截平定义为单样本经舍入后越过 `quantization.codeBounds=[-32768,32767]`
   被截回；同一帧左右任一声道截平，该帧只计 1 次。本单 6 个截平帧恰好是
   对白区外的两个瞬时脉冲（各 3 帧）。
4. **多代整数码链**：第 g 代从 `generations[g].ladder`（公开 dB 步长网格
   `minDb + k·stepDb`）的有限档中选**一个**档，对**上代实码数组**的每个样本：
   `q = roundTiesAwayFromZero(code · 10^(dB/20))`（恰在半码中点时远离零），
   再 `clamp(q, -32768, 32767)`，得到本代 Int16 实码；实码原样传入下一代，
   并直接写入末代 WAV（写盘不做二次量化）。增益对同帧左右声道是同一标量。
   `src/pcm.js` 另提供 `quantizeGainDb`，实现“任意请求增益按公开步长取最近码、
   半步远离零、再按档上下界截平”。
5. **逐代硬约束**：每代输出必须满足 `peakLimitCode`（全片 |码| 上限；
   PCM16 负端点 -32768 的绝对值 32768 即 0 dBFS 满幅）、`clipFrameLimit`
   （截平帧上限），以及 `protection[]` 中每个 `{channel,startSeconds,endSeconds,minAbsCode}`
   ——该代该声道保护窗内至少有一个实码 `|code| ≥ minAbsCode`。
6. **末代分路要求**：对 `requirements[]` 中每个声道，在其**源有效窗固定帧区间**上
   用末代实码计算 `RMS = sqrt(Σ code² / 样本数)`（码值单位）；必须落在
   `[rmsMinCode, rmsMaxCode]` 且有效窗数 ≥ `minValidWindows`。
7. **字典序目标**：`(Σ_g clipFrames_g, Σ_所需声道 weight·|RMS_c − rmsTargetCode_c|)`
   取最小；档序列按各代档索引升序遍历，同键取字典序首选（工单
   `objective.tieBreak`）。无任何可行序列即拒收。

## 求解与复核的代码结构

```
mastering/
  data/
    workorder.json          # 本次工单（含原料 sha256 钉扎）
    workorder.draft1.json   # 调参过程中一份必然无解的草稿（保留拒收证据）
    program.wav             # 原料 PCM16（make-material.js 确定性生成，sha256 见报告）
  src/
    pcm.js                  # 严格 PCM16 WAV 读写、半步远离零舍入、dB 档网格/LUT 基元
    windows.js              # 逐区声道标记 -> 同路现有规则合并 -> 0.1s 划窗
    metrics.js              # 过门/倍数裁决、码值 RMS、全峰、保护窗峰、直接公式单样本
    chain.js                # 档 LUT、一代变换（融合峰/截平帧统计）、逐代约束核查
    solve.js                # 工单校验 + 全序列穷举 DFS + 字典序最优 + 最小截平前沿
  bin/
    make-material.js        # 确定性原料节目生成器（固定种子，字节可再生）
    inspect.js              # 工单窗裁决诊断打印
    solve.js                # 求解 CLI：写 master.wav、实际回读、report.json、readback.txt
    verify.js               # 独立复核：另写规则实现 + 直接公式重放 + 无剪枝穷举 oracle
    selftest.js             # 10 组自测（含无解 CLI 退出码 3）
  out/
    master.wav              # 末代母带（交付 PCM16）
    report.json             # 完整报告
    verification.json        # 27 项独立复核
    readback.txt            # 交付读数
    rejection-draft1.json   # 草稿工单的拒收记录
```

求解器用每档 65536 项变换 LUT 加速，但 LUT 只是同一舍入/截平规则的缓存；
`selftest.js` 对全部抽样码核对 LUT 与直接公式一致。`verify.js` **不 import**
`solve/chain/windows/metrics` 的规则代码，自行重写全部裁决与级联，并用直接公式
重放报告序列、逐码比对成品 WAV，再做一次无目标剪枝的全穷举，确认报告的最优键与
字典序首选序列。报告与复核中所有哈希（原料、工单、成品）互相钉扎。

## 本次实例为何是这个解（工程叙事）

原料中 6 个轮流对白区的讲话声道窗电平约 -16…-18 dB（码 RMS 约 4700–5300，
窗内峰 ≤ 9820），另一声道仅 8% 串音加 -40 dB 床位，均方比 77–117 ≫ 4，
故 66 个对白窗全部有效；r7/r8 共 16 个窗被规则落选。全片最响的是对白外两个
三角瞬态（L≈30146 码 @10.50 s、R=31395 码 @11.15 s）。

三个保护窗分别要求 G1/L-r1 ≥13000、G2/R-r2 ≥14000、G3/L-r5 ≥18000，
而 RMS 区间要求末代 L∈[7600,9800]、R∈[7000,9400]。穷举表明：任何总增益
足以把对白 RMS 送入区间的序列，都会在 G1 把两个脉冲的各 3 帧推出满幅；
把 G1 放到最大档 +6 dB 可在 G1 一次性产生全部 6 个不可避免的截平帧，
随后 G2/G3 以四种等价分配（合计 +5.5 dB）把累积电平维持在不再截平的位置，
并精确满足三个保护窗（P3 仅余 110 码裕量）。这 4 个序列同为最小截平 6 帧，
末代码 RMS 差异仅来自逐代整数舍入；第二目标与字典序平局规则选定
`[12,5,14]`，对应成品回读 L/R RMS 9349.95/8786.48、全峰 30935（-0.5 dBFS），
无任何代次超过峰/截平上限。

## 对评审/复核者的建议

1. `npm run task:verify` 应输出 `✓ 独立复核全部通过`；
2. 用任意十六进制/音频工具打开 `out/master.wav`：16 kHz、立体声、16-bit、12 s；
3. 想验证“改码可复核”：删除 `out/master.wav` 后运行 `npm run task:solve`
   会由 `data/program.wav` + `data/workorder.json` 重建**同 sha256** 的成品
   （`04d0d0b1509d56b812c6ec2fa2f180f33ac42dd4449c11d4956f8e85ee18b7d9`）；
4. 修改工单数值（如把某代 `clipFrameLimit` 调小到无解）后重跑，应得到退出码 3
   与 `rejection.json`，且不产出 master.wav。
