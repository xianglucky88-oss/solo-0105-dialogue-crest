# 工单换档校准（gear-workorder/1）

双路老录音换机后没有统一电平的恢复工具。工单按**源采样帧**（整数帧，区间一律
**左闭右开 `[start, end)`**）登记每一声道的换档区间与同一路内互不重叠的参考窗；
工具对原录样本实测每个参考窗的 RMS，从工单给出的**有限正倍率表**中为每档恢复倍率，
经证据核对、唯一性裁决后，在浮点域完成逐档电平恢复与共同节目增益，最终按原帧序、
原声道顺序写出 PCM16；证据合不起来或出件范围仍有未证样本时**停交并指出源帧**，
原录与档位恢复试听仍可播放。

实现：`gear/`（纯 ESM，Node 与浏览器同构）、命令行 `gear/cli.js`、
自检 `tools/gear-check.js`（`npm run check:gear`，20 组检查含 9 个合成场景与 CLI 子进程）、
网页面板“工单换档校准”（`ui/gear-panel.js` + `ui/gear-reading.js`）。

## 运行

```sh
# 命令行（标志形式）
node gear/cli.js --order 工单.json --wav 原录.wav \
  --out 交付.wav --report 报告.json [--audition 试听.wav]

# 位置参数形式
node gear/cli.js 工单.json 原录.wav [--report 报告.json]

# 工单内写 "wav": "source.wav"（相对工单目录）后可只给 --order
node gear/cli.js --order 工单.json

# 内置 9 个覆盖全部规则的样例落盘
node tools/gear-demo.js happy tmp-scratch/gear-happy
node gear/cli.js tmp-scratch/gear-happy/order.json tmp-scratch/gear-happy/source.wav

# 全量自检（原有 10 个主流程 + 20 个换档检查）
npm run check:all
```

退出码：`0` 已交付；`2` 已完成裁决但停交（报告仍写出，含未证源帧；CLI 还会写出
`gear-audition.wav`）；`1` 用法、工单或音频数据错误。

库 API：

```js
import {processWorkOrder} from './gear/index.js'; // 或 from '../domain/project.js' 的 calibrateGears
const result = processWorkOrder(orderObject, decodedAudio);
// result.deliverable / result.stopReason / result.report / result.wav(ArrayBuffer)
// result.output(decode 后的交付音频) / result.auditionWav / result.restored / result.dialogue / result.gain
```

音频对象沿用 `domain/decode.js` 的形态：
`{ samples: Float32Array(交错), frames, count(=2), rate }`，样本为 PCM16 归一化值
（int16 ÷ 32768）。

## 工单格式

```json
{
  "schema": "gear-workorder/1",
  "wav": "source.wav",
  "rmsPrecision": 4,
  "multipliers": [0.5, 1, 2],
  "tolerances": { "nominalDb": 0.5, "groupDb": 0.5 },
  "gateDb": -34,
  "targetDb": -18,
  "ceilingDb": -1,
  "delivery": { "start": 0, "end": 48000 },
  "channels": [
    {
      "id": 0,
      "shifts": [
        { "id": "L-shift-1", "start": 0, "end": 16000, "gear": "G1" },
        { "start": 16000, "end": 32000, "gear": "G2" }
      ],
      "windows": [
        { "id": "L-N1", "start": 2000, "end": 4000, "nominalRms": 0.1 },
        { "id": "L-X", "start": 12000, "end": 14000, "group": "cross" },
        { "id": "L-PAIR", "start": 6000, "end": 8000 }
      ],
      "dialogue": [ { "id": "D-L", "start": 40000, "end": 44000 } ]
    },
    {
      "id": 1,
      "shifts": [ { "start": 0, "end": 48000, "gear": "G3" } ],
      "windows": [
        { "id": "R-X", "start": 8000, "end": 10000, "group": "cross" },
        { "id": "R-PAIR", "start": 42000, "end": 44000 }
      ],
      "dialogue": []
    }
  ],
  "dialogue": [ { "id": "D-SHARED", "start": 24000, "end": 28000 } ],
  "ledgerPairs": [ { "id": "pair-1", "a": "L-PAIR", "b": "R-PAIR" } ]
}
```

字段约定：

- **帧/秒**：所有 `start/end` 为源采样帧整数；也可用 `startSec/endSec`（按 WAV 采样率
  四舍五入到帧）。区间必须 `start < end` 且不越过 `audio.frames`。边界相接不算重叠。
- **`channels`**：数量与 WAV 声道数一致（双路为 2），`id` 必须等于声道序号；
  输出始终按 WAV 原帧序、原声道交错顺序。
- **`shifts[].gear`**：档位标识，全局同名即同一档（可在两路不同区间出现）。
  同一路换档区间不得重叠；未被任何换档区间覆盖的帧视为“无登记档”的未证帧。
- **`multipliers`**：有限正倍率表，元素为 JSON 数字或十进制字符串
  （如 `"0.7071067812"`）。表内重复的同一有理数自动去重。每个档的恢复倍率必须是
  表中某个元素。倍率语义：**恢复电平 = 原录实测 RMS × 该档倍率**，样本恢复同理
  `x_restored = x_recorded × m_gear`。
- **`rmsPrecision`**：台账精确等式使用的“工单统一精度”（小数点后位数，0–12，默认 4）。
  实测 RMS 按四舍五入登记为该精度的十进制值后再入等式。
- **容差（dB，默认各 0.5）**：
  - `tolerances.nominalDb`：绝对标称核对，`|20log10(r·m) − 标称dB| ≤ 容差`；
  - `tolerances.groupDb`：同一录入电平组内任意两窗恢复值的 dB 极差 `≤ 容差`。
  - 每个参考窗可用 `toleranceDb` 覆盖标称容差。
- **标称**：窗口给 `nominalDb`（dBFS RMS）或 `nominalRms`（线性归一化 RMS）二选一。
- **同组**：窗口给相同 `group` 字符串即声明“几个窗来自同一录入电平”；组内每个有效窗
  都参与两两容差核对。
- **`ledgerPairs`**：台账登记为**精确同电平**的参考对，端点为参考窗 id。
  等式 `登记RMS(a) × m(gear_a) = 登记RMS(b) × m(gear_b)` 用 BigInt 十进制分数
  **精确相等**判定（不使用二进制浮点）。窗口也可带 `registeredRms` 显式给出工单登记值
  （同样按 `rmsPrecision` 书写）；否则使用本工具从原录样本测得并按精度登记的 RMS。
- **`gateDb / targetDb / ceilingDb`**：交付时沿用的原对白门限（默认 −34 dBFS）、
  对白电平目标（默认 −18 dBFS）、成品样本峰上限（默认 −1 dBFS）。
- **`delivery`**：出件核对范围（帧），默认整段 `[0, audio.frames)`。交付 WAV 始终写
  完整源帧序列。
- 顶层 `dialogue` 是跨双路的共享对白窗（两路样本合池测量）；`channels[c].dialogue`
  是单路对白窗。

## 物证资格与证据裁决

1. **逐窗测量**：在该窗所属声道的原录（PCM16 解码后）样本上计算
   `RMS = sqrt(Σx²/N)`、样本峰、是否触满幅（出现 int16 ±32767/±32768 量级样本）。
2. **排除项（不作定标物证，报告逐窗给出原因）**：
   - `full-scale-sample`：窗内含触满幅样本；
   - `spans-multiple-gears`：帧区间与同一路两个及以上换档区间相交（跨档）；
   - `zero-rms`：实测 RMS 为零（全零窗）；
   - `no-registered-shift`：窗不落在任何登记换档区间内。
   被排除窗不产生约束、不连接证据图；引用它的台账对标记为不可用。
3. **证据图与分量**：档为节点；同组关系与有效台账精确对为边；绝对标称是档上的
   一元候选过滤。连通分量即“一组证据”，各分量独立校准、各自需要有效绝对锚。
4. **约束求解**：在有限倍率表上回溯枚举（带标称定义域剪枝与增量约束检查），
   求每个档在**所有与有效证据相容的校准**中可取的倍率集合：
   - 分量无解 → `conflict`：一组证据合不起来，**挂起经有效参考相连的全部档**
     （`suspended:true`），报告原因（如 `nominal-no-candidate` / `evidence-conflict`）；
   - 有解但分量没有任何有效绝对标称 → `unanchored`：只有相对关系不能定绝对电平，
     分量内各档按未证处理（`missing-absolute-anchor`）；
   - 有锚有解 → 某档可取倍率恰有一个才 `proven:true` 并给出该倍率；
     多于一个 → `multiplier-not-unique`，该档不可用。
   - 只在换档区间出现、没有任何有效参考窗的档 → `no-valid-reference` 未证。
5. **独立保留**：冲突/未证分量之外、裁决已证的档照常保留倍率定标；
   试听渲染只对已证区间乘唯一倍率，未证段保持原录。

## 节目增益与交付

1. 浮点域按帧逐档恢复（`Float32` 链，不在校准阶段削波），得到 `restored`。
2. 对白窗先按帧状态过滤：与任何未证原子段（未证档或无登记空隙）相交的窗标记
   `crosses-unproven-gear`，**不用于节目增益**；其余在恢复信号上按 `gateDb` 过门限，
   采纳窗合池求 RMS。
3. 共同节目增益（所有帧、左右声道同一标量）：
   `g_target = 10^((targetDb − dialogueDb)/20)`；
   再取**恢复后整段双路实样本峰** `P`（全部帧、两个声道的最大 |样本|），按 PCM16
   可表示的上限 `qCeil = floor(10^(ceilingDb/20)·32768)/32768` 限制
   `g_peak = qCeil / P`；实际 `g = min(g_target, g_peak)`，`limited` 记录是否被峰压低。
4. **停交闸门**：出件核对范围内只要存在未证帧（合并为最大连续区间，按声道列出
   `[start,end)` 源帧、秒、帧数、涉及档与原因），或没有任何过门限的有效对白窗，
   则 `deliverable:false`、**不写交付 WAV**，报告 `delivery.blockedRanges` 精确指出
   源帧；CLI 退出码 2。原录文件不动，面板/CLI 另给档位恢复试听 WAV。
5. **交付**：`y = restored · g`（浮点），逐样本 `pcm16` 量化（四舍五入、限幅到
   −32768…32767），按 RIFF/WAVE、原采样率、原声道数与**原帧序交错**写 PCM16；
   随后回读交付 WAV，报告成品峰与成品对白 RMS，保证报告与成品一致。

## 报告（`gear-workorder-report/1`）要点

- `parameters`：规范化后的精度、倍率表、容差、门限/目标/上限、出件范围；
- `evidence.windows`：每窗实测 RMS/dB、登记 RMS、峰、满幅/零值标志、所属档、
  资格与排除原因；
- `evidence.ledgerPairs`：精确对是否可用、登记值、表内精确组合；
- `evidence.components`：每证据组状态、是否含标称、相容校准赋值、各档裁决；
- `gears`：每档 `proven / multiplier / possibleMultipliers / reason / suspended`
  及全部换档区间（声道与帧）；
- `delivery.blockedRanges`：停交源帧；`delivery.dialogue`：对白窗裁决与合池电平、
  增益裁决；`delivery.gearRestoredPeak`、`delivery.output`：恢复峰与成品回读；
- `notes`：面向工单处理人的中文结论。

## 内置场景（`gear/fixture.js`，自检全部断言）

| 场景 | 覆盖规则 | 期望 |
| --- | --- | --- |
| `happy` | 三档跨两路交错、标称+同组+精确对、目标可达 | 三档唯一 `1/0.5/2`，交付，输出对白 −18.00 dB |
| `ceiling` | 恢复后整段瞬态峰限制共同增益 | `limited`，成品峰 ≤ PCM 量化上限，峰位帧/声道正确 |
| `conflict` | 标称与表不相容、组内连边；独立 B 组有锚一致 | A1/A2 挂起，B1/B2 保留，停交并报 `[0,20000)` 两路 |
| `ambiguous` | 宽容差使三倍率都相容 | `multiplier-not-unique`，整段阻断 |
| `pin` | 宽松标称 + 紧标称 + 精确对消歧 | P=1、Q=2 唯一并交付 |
| `exclusions` | 满幅/跨档/零 RMS 窗排除，同档合格窗仍定标 | GOOD/TAIL/OK2 恢复，BAD 阻断 `[8000,16000)` |
| `no-anchor` | 仅同组相对关系 | 分量 `unanchored`，全部未证停交 |
| `dialogue-exclusion` | 对白跨未证档排除，干净窗仍测算 | 采纳 2 / 排除 2，合池 −24 dB |
| `pair-conflict` | 精确对在表内无相等组合 | 分量 `conflict`，两档挂起 |
