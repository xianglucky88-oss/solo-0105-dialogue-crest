# 旧记录器 WAV → 送审 PCM 恢复台

本目录在「对白刻度」工程内新增了一条**恢复流水线**，对应工单任务：

> 从旧记录器的 WAV 恢复送审 PCM。工单给原样整数档、各连续段的备选码表、初始峰档和旁路准确原样；
> 每帧以前一帧双路最大绝对原码决定共享高低档（等于阈值算高）；段内码表固定、峰状态跨段、
> 同一码可对应多个原样；后续实录码与旁路证据共同约束前帧；无相容解释报最早不能延续的帧；
> 坏段允许静音但仍参与状态推断；坏段外分歧则报最早帧与可能值并停交；坏段外样流一致即可交，
> 坏段原位写零；沿用对白时轴、目标与共同增益，保持样率、帧数、声道序；窗达到非坏帧覆盖比例、
> 门限能量只计非坏段双路样点；整片按实际 PCM 限峰；试听、下载、交件计量取实际成品。

所有核心逻辑为纯 ESM、零第三方依赖，可在 Node 22 与现代浏览器中运行。

## 模块与入口

| 文件 | 职责 |
| --- | --- |
| `domain/recover.js` | 工单归一化（含别名兼容）、记录器 WAV 整数码读取、全局约束 DP 求解、裁决与恢复流 |
| `domain/recover-calibrate.js` | 非坏帧覆盖窗、掩码门限能量、共享增益与实际 PCM 限峰、PCM16 WAV 写入、交件报告 |
| `tools/recover.js` | 命令行交件入口（路径/标志/自动发现、退出码、产物落盘） |
| `tools/make-example.js` | 确定性生成三套示例数据并自检（主例 deliver、分歧、不相容） |
| `tools/recover-check.js` | 12 组手工逐帧核算的规则校验（`npm run check:recover`） |
| `ui/recovery.js` + `index.html` 恢复面板 | 浏览器内选择工单 JSON 与 WAV，恢复、裁决展示、试听与下载 |
| `examples/recovery/` | 生成的示例工单与记录器 WAV（主例 + 两个负例） |
| `deliver/example/` 等 | 对示例运行 CLI 得到的实际交件产物与裁决报告 |

## 工单格式（`recorder-recovery/1`）

```jsonc
{
  "schema": "recorder-recovery/1",
  "name": "可选任务名",
  "rate": 16000,            // 可选；给了就必须与 WAV 样率一致
  "channels": 2,            // 可选；恢复要求双声道
  "frames": 96000,          // 可选；给了就必须与 WAV 帧数一致
  "threshold": 2048,        // θ：前帧 max(|L原|,|R原|) >= θ → 高档（等于算高）
  "initialPeak": 0,         // 初始峰档 m[-1]（非负整数）；也可 {"value": 0} 或 "high"/"low"
  "levels": [ /* 原样整数档：全部合法原样整数，有限字母表 */ ],
  "segments": [             // 连续段：按 start 排序后必须从 0 起、首尾相接、末段止于 frames
    {
      "id": "rec-a",
      "start": 0, "end": 12000,          // 帧范围 [start,end)；也可用 startSeconds/endSeconds
      "bad": false,                      // 坏段标记（亦兼容 damaged/corrupt/broken/kind:"bad"）
      "silenceAllowed": false,           // 坏段默认 true
      "tables": [                        // 该段的备选码表；段内只固定选用其中一张
        {
          "id": "table-a",
          "tiers": {                     // 分档码表：帧的共享档选择分支
            "low":  { "1440": [0], "1640": [12800, 0] },  // 实录码(PCM16 整数) -> 可能原样[]
            "high": { "2321": [0], "2521": [12800] }
          }
        },
        { "id": "table-decoy", "map": { "1440": [256] } } // 平码表：两档通用
      ]
    },
    { "id": "drop-bad", "start": 44640, "end": 47840, "bad": true, "tables": [] }
  ],
  "bypass": [               // 旁路准确原样锚点（硬约束，可跨段/跨帧反向约束）
    { "frame": 9000, "channel": 0, "value": 4416 },      // channel 0/1 或 "L"/"R"/"左"/"右"
    { "frame": 9000, "channel": 1, "value": 3520 }
  ],
  "dialogue": {             // 沿用对白时轴、目标与共同增益（同“对白刻度”规则）
    "regionsText": "0.50, 2.25\n2.50, 4.15", // 或 "regions": [{"startSeconds":0.5,"endSeconds":2.25}]
    "floorDb": -34, "targetDb": -18, "ceilingDb": -1,
    "windowSeconds": 0.1,
    "minCoverage": 0.8      // 测量窗非坏帧覆盖比例下限
  }
}
```

归一化层兼容常见别名：`tierThreshold`、`originalLevels`、`initialPeakLevel`、`codeTables`、
`startFrame/endFrame`、`anchors`、`regions` 等；码表也接受段上直接挂 `map/tiers` 或
`{表id: 表对象}` 的对象形态。

**码表与档位的关系**：记录器对每一帧使用一个双路共享档 `t[f]∈{low,high}`，
`t[0]` 由初始峰档按同一阈值规则决定，`t[f] = I(max(|x[f-1][L]|,|x[f-1][R]|) ≥ θ)`。
码表在段内固定；分档码表用 `tiers.low/high` 给出该档下“实录码 → 候选原样列表”，
因此同一码可对应多个原样，且档位链把相邻帧、相邻段耦合成一个全局约束问题。

## 求解算法（精确、全局、双向）

1. 读取 WAV 的 PCM16 整数样本作为**实录码** `c[f][ch]`（不做 /32768 归一化）。
2. 校验段表严格覆盖 `[0, frames)`；建立每帧所属段与坏帧掩码；锚点按 `(帧,声道)` 聚合
   （同点多条冲突证据直接使该帧无解）。
3. 对每帧、每入档、每张段内候选表求双声道候选原值（与整数档字母表、旁路锚点取交），
   并只计算输出档 `h[f]=I(本帧双路最大绝对原码 ≥ θ)` 的可达集合——不展开笛卡尔积。
4. **前向 DP** `F[f]`：边界状态 `(h[f], 段内选定表 token)`。段内继承表选择，
   段首枚举该段全部候选表；前向最先为空的帧即 **`earliestFrame`（最早不能延续的帧）**。
   若存在空前沿 → 裁决 `incompatible`。
5. **后向可行 DP** `G[f]`：从末尾反推哪些边界状态能走到全片结束。
6. 在“前向可达 ∩ 后向可行”的完整解集合上，反推每帧每声道的**可能原样值并集**
   （等价于枚举全部完整解释，但保持线性于帧数×小状态数）。
7. 裁决：
   - 任一**非坏帧**某声道的值域 >1 → `divergence`：取最早帧，报该帧两声道全部可能值，
     不写交件 WAV，CLI 退出码 2；
   - 非坏帧全部单值 → `deliver`：规范恢复流取这些唯一值，**坏帧全部写 0**；
   - 坏帧自身的自由取值与分歧一律不参与裁决（但坏段的 h 状态照常穿过档位链，
     段后帧的档位/值域因此仍受坏段可能性与后续证据约束）。

## 校准与交件（deliver 之后）

- 对白秒数区间按 WAV 样率取帧、排序合并、越界拒绝（复用 `domain/regions.js`）。
- 0.1 s 测量窗（可配）：`coverage = 窗内非坏帧数 / 窗帧数`，`coverage < minCoverage` 拒窗；
  门限能量只累加**非坏段双路样点**（显式跳过坏帧，计数=好帧数×2），按 dBFS 与 `floorDb` 比较。
- 有效窗聚合对白电平；增益沿用 `domain/gain.js`：目标增益 `target - 对白dB`，
  并用**恢复出的实际 PCM 全片峰**与 PCM16 量化上限压低可用增益（对白外瞬间峰也触发）。
- 同一 scale 作用于全部声道；`pcm16` 量化后写交件 WAV（保持样率/帧数/声道序），
  再**重新解码该 WAV 字节**回算成品峰与同一有效窗上的输出电平——报告、试听、下载同源。
- 产物：`<base>.recovered.wav`（恢复 PCM，坏段零）、`<base>.delivery.wav`（校准成品）、
  `<base>.report.json`（恢复裁决 + 校准报告）、`recovery-report.json`（仅恢复裁决）。

## 用法

```sh
npm run check:recover          # 12 组规则校验（也可 npm run check -- recover）
npm run example:make           # 重新生成 examples/recovery 三套数据并自检
npm run recover:example        # 生成 + 对主例跑 CLI，产物在 deliver/example/

# 任意工单与 WAV：
node tools/recover.js <工单.json> <记录器.wav> --out <目录> [--base 前缀]
node tools/recover.js --wo workorder.json --wav recorder.wav [--out DIR]
node tools/recover.js          # 无参数时自动发现 ./workorder.json + ./recorder.wav 等
```

退出码：`0` 一致已交件；`2` 裁决为 divergence/incompatible（报告仍落盘）；`1` 输入/运行错误。

浏览器：`npm run build && npm start` 后打开 `http://127.0.0.1:8080`，
页面底部「旧记录器恢复」面板选择工单 JSON 与记录器 WAV 即可；裁决、可能值、
码表选择、覆盖/门限统计、增益与实际峰均在页面展示，试听与下载按钮使用实际成品字节。

库 API：

```js
import {solveRecovery, readRecorderWav, recoveryReport} from './domain/recover.js';
import {calibrateRecovered, buildDeliveryReport} from './domain/recover-calibrate.js';

const wav = readRecorderWav(arrayBuffer);      // {rate,count,frames,codes:Int32Array}
const result = solveRecovery(workOrderJson, wav);
if (result.verdict === 'deliver') {
  const cal = calibrateRecovered(result, workOrderJson);
  // cal.deliveryWav / cal.recoveredWav 为 ArrayBuffer；cal.report 为计量报告
} else {
  console.log(result.earliestFrame, result.divergence); // 停交
}
```

## 随仓示例的已核验事实

主例 `examples/recovery`（16 kHz、双声道、96000 帧/6 s、θ=2048）：

- 5 个连续段，其中 `drop-bad` 为帧 44640–47840 的坏段（0.2 s，随机损坏码，内含响亮突发真值）；
- 每个好段给「干扰表 + 真表」两张备选码表，全局求解后四段可行表均只有真表；
- 帧 1000 左声道埋有 `[12800,0]` 歧义：选 0 会使帧 1001 落入低档，
  而帧 1001 的实录码只存在于高档分支——**后续码反向锁定**为 12800；
- 帧 20000、49000 的歧义由旁路锚点钉死；帧 42000/50000 等锚点同时排除干扰表；
- 坏段边界使两个 0.1 s 窗覆盖分别为 0.9（通过、能量只计前 1440 帧）与 0.1（拒），
  另有一个全坏窗覆盖 0 被拒；35 窗中 32 有效、2 覆盖不足、1 能量不足；
- 帧 70400（4.4 s，对白区间外）左声道 28160 为全片峰，校准增益被压到 +0.316 dB，
  成品峰恰为 −1.0002 dBFS（帧 70400/左声道），报告峰与重新解码的交付 WAV 完全一致；
- 恢复 WAV 坏段 3200 帧全部为零，其余 92800 帧与生成真值逐样相等（生成器内置断言）。

负例：`case-divergence` 报告最早分歧帧 0、左声道可能值 `[0,100]` 并停交；
`case-incompatible`（初始峰 9<θ=10 但首帧只有高档码）报告最早不能延续帧 0。

## 工单条款 → 实现/校验对照

| 工单要求 | 实现位置 | 校验 |
| --- | --- | --- |
| 原样整数档 | `normalizeWorkOrder.levels`、候选与锚点字母表取交 | A/F/主例逐样比对 |
| 各连续段备选码表、段内固定 | 段表候选 + DP token 段内继承/段首选择 | E2、主例 viableTableIds |
| 初始峰档、等于阈值算高 | `initialTier` 与 `>= θ` 比较 | A（=10 走高档）、A2（9 走低档） |
| 前帧双路最大绝对原码决定共享档、跨段不断链 | `frameH` 状态 `h[f]` 与边界 token | A、D、D2 |
| 同一码对应多个原样 | 码表候选数组 + 值域并集 | C、B、主例陷阱 |
| 后续实录码/旁路约束前帧 | 前向+后向 DP 与完整解值域 | B、C2、D3、主例帧 1000 陷阱 |
| 无相容解释报最早不能延续帧 | 前向前沿最先空帧 `earliestFrame` | A2、E、E、负例 incompatible |
| 坏段允许静音仍参与状态推断 | 坏段自由 h 状态穿链 | D、D2、D3 |
| 坏段外分歧报最早帧+可能值并停交 | 完整解值域扫描 + `divergence` + CLI 退出码 2 | C、D2、负例 divergence |
| 坏段外一致即可交、坏段原位写零 | 单值规范流 + 坏掩码置 0 | D、主例 badNonZero=0 |
| 对白时轴/目标/共同增益、样率帧数声道序 | `parseRegions` + `gain` + `waveInt16` | F、G、主例 WAV 回读 |
| 窗达到非坏帧覆盖比例 | `coverageWindows`/`minCoverage` | F（0.5 拒）、主例（0.9 过/0.1 拒） |
| 门限能量只计非坏段双路样点 | `maskedGate` 显式掩码计数 | F 手工能量核对、主例 gate 统计 |
| 整片按实际 PCM 限峰 | 恢复流求峰 + 量化天花板 + 成品回读峰 | F 峰断言、主例 −1.000 dBFS@70400 |
| 试听/下载/交件计量取实际成品 | 同一 `deliveryWav` 字节驱动播放器/下载/报告 | F 报告峰=WAV 峰；UI 同源接线 |
