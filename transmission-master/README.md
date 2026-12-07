# 单声道 PCM16 静噪发送母带求解器

独立、零第三方依赖的 Node.js 22 ESM 工具，用于把单声道 PCM16 源节目加工成符合静噪接收机契约的发送母带，并帧级仿真接收机、生成实收 WAV、裁决报告和同帧切听页面。

> 当前 `/workspace` 初始只有另一个“对白刻度”前端工程，没有附带本任务的真实源 WAV 或工单 JSON。因此本目录包含完整求解器、12 项自动化测试（含 CLI 端到端测试与 snake_case 工单兼容测试）和一个**明确标注为合成示例**的工单/源/产物。拿到真实文件后，用下面的命令直接生成正式母带；不要把 `examples/out/` 当作真实工单结果。

## 1. 命令行使用

```sh
cd /workspace/transmission-master

# 真实任务：显式传入源 WAV、工单 JSON、输出目录
node src/cli.js \
  --source /path/to/source-mono-pcm16.wav \
  --order  /path/to/work-order.json \
  --outdir /workspace/master-output

# 也支持位置参数
node src/cli.js /path/to/source.wav /path/to/work-order.json /workspace/master-output

# 或在 /workspace 根目录使用已加入的脚本
npm run transmission:make -- --source /path/to/source.wav --order /path/to/order.json --outdir /workspace/master-output
```

省略路径时，CLI 只在当前目录、`/workspace`、`/workspace/input`、`/workspace/data` 中查找：

- 源：`source.wav`、`input.wav`、`program.wav`、`mono-pcm16.wav`、`mono.wav`、`节目.wav`、`源.wav`
- 工单：`work-order.json`、`work_order.json`、`order.json`、`ticket.json`、`工单.json`、`工单档.json`

成功后输出：

| 文件 | 含义 |
| --- | --- |
| `master.wav` | 实发单声道 PCM16 母带；时长/采样率/帧数与源相同，含被许可的唯一 `+P,-P` 引导对 |
| `received.wav` | 按工单门限、确认帧数、迟滞、补回规则仿真出的实收流；识别出的引导码在听音路径静音 |
| `report.json` | 选中方案、目标误差、门事件、补回区间、窗口校验和全部候选排序 |
| `monitor.html` | 与两个 WAV 同目录的同帧 A/B 切听页，支持 A/B 键和帧尺 |

无解时不会覆盖上一次成功的 `master.wav`、`received.wav`、`report.json`；诊断写入输出目录的 `last-no-solution.json`。浏览器工作台 `app.html` 也保留上一次成功结果并显示本次拒收原因。

## 2. 浏览器工作台

```sh
cd /workspace/transmission-master
npm run serve
# 打开 http://127.0.0.1:8123/app.html
```

在页面中选择真实单声道 PCM16 WAV 和工单 JSON，点击“求解并生成母带”。可在线下载三个产物，并在同一帧位置切换试听实发/实收。页面内联模块直接复用 `src/engine.js`、`src/wav.js`，不是另一套规则。

## 3. 工单格式

所有窗口默认使用**整数帧**（半开区间 `[startFrame,endFrame)`）；对象中也可设置 `"unit":"seconds"`。阈值默认使用 PCM 整数码，也可给 `{ "dbfs": -12 }`。

```json
{
  "schema": "squelch-transmission-work-order/1",
  "gainUnit": "linear",
  "gainTiers": [0.75, 1, 1.25, 1.5],
  "reservedP": 24000,
  "peakLimitCode": 28000,
  "targetRmsCode": 3497,

  "gate": {
    "openThresholdCode": 2000,
    "closeThresholdCode": 1000,
    "openConfirmFrames": 2,
    "closeConfirmFrames": 4,
    "backfillFrames": 240
  },

  "headWindow": { "startFrame": 12000, "endFrame": 18000 },
  "quietWindows": [
    { "startFrame": 0, "endFrame": 8000 },
    { "startFrame": 40000, "endFrame": 48000 }
  ],
  "reviewWindow": { "startFrame": 8500, "endFrame": 40000 },

  "silenceRegions": [
    { "startFrame": 8000, "endFrame": 12000 }
  ],

  "leader": {
    "enabled": true,
    "maxPairs": 1,
    "allowedStarts": [9000]
  }
}
```

字段说明：

- `gainUnit`：`linear` 时数字档是正线性倍率；`db` 时数字档是 dB 增益。也可使用 `gainDbTiers: [3, 6]`、`gainLinearTiers: [1.25, 1.5]`，或对象档 `{"db": 6}`、`{"linear": "5/4"}`。
- `reservedP`：保留码幅度 `P`，必须是 `1..32767` 整数；普通节目码不得等于 `+P` 或 `-P`。
- `peakLimitCode`：实发峰的对称整数码上限；也可用 `peakLimitDbfs`。结果还必须在 PCM16 范围内。
- 目标 RMS 三选一：
  - `targetRmsDbfs`: 例如 `-18`
  - `targetRmsCode`: 整数码 RMS，例如 `3497`
  - `targetRms`: `(-1,1)` 的归一化 RMS
- `gate.openThresholdCode` / `gate.closeThresholdCode`：满足 `open > close` 的迟滞阈值。开门条件为 `abs(x) >= open`；关门条件为 `abs(x) < close`。
- `openConfirmFrames` / `closeConfirmFrames`：连续满足条件的帧数；任一帧中断即重计。确认帧使用新状态。
- `backfillFrames`：开门确认时补回的前帧数；文件开头不足时夹紧到可用帧，并在报告中标记 `truncatedAtHead`。
- `headWindow`：字头窗。其中每个非零源帧都要求最终实发码非零，且同帧实收码等于该实发节目码。
- `quietWindows`：一个或多个安静窗。每个窗要求门状态全程关闭、补回区间不相交、实收全零。
- `reviewWindow`：送审窗。RMS 统计包含窗内全部静音帧和可能位于窗内的引导对；同时要求实收至少有一个非零节目帧。
- `silenceRegions`：允许放置引导对的静默区。若不给 `leader.allowedStarts`，求解器枚举区内所有“源两帧均为 0”的相邻起点；若给 `allowedStarts`，只评估这些指定起点。

解析器还接受常见别名和中文键，例如 `开门阈值`、`关门阈值`、`补回前帧数`、`字头窗`、`安静窗`、`送审窗`、`静默区`、`保留码`、`目标RmsDb`。

## 4. 已实现的裁决顺序

对每个正增益档和每个合法引导选择（无引导，或一个 `[+P,-P]` 对）生成候选：

1. 节目码按源整数码乘增益后做最近整数量化；精确半码向远离零方向取整。
2. 拒绝超出 PCM16、超过实发峰限，或普通节目码碰到 `±P` 的增益。
3. 仅在指定静默区中两个未占用且源码均为 0 的相邻帧写入固定顺序 `+P,-P`；不增删帧，时长不变。
4. 仅凭最终 WAV 样本检查保留码：必须是相邻 `[+P,-P]`；任何孤立 `+P/-P` 都使候选无效。
5. 用实发整数码逐帧仿真门检、连续确认、中断重计、确认帧新状态和前帧补回。
6. 校验字头对应、安静窗全关且无补回、送审窗有实收节目、最终峰限和保留码完整性。
7. 可行候选按以下字典序取最小：
   `|含静音送审 RMS − 目标|` → `引导对数` → `正增益线性值` → 最早引导起点 → 工单增益档序号。

该顺序严格对应工单要求；同误差/同对数/同增益但不同合法位置时，用最早起点做确定性兜底，并在报告中保留全部候选。

## 5. 测试与示例

```sh
npm test
# 或在 /workspace 根目录
npm run transmission:test

npm run demo
```

`npm run demo` 会重新生成确定性合成源 `examples/source.wav` 和 `examples/work-order.json`，再运行 CLI 输出到 `examples/out/`。该示例在 16 kHz、3 秒单声道文件上验证：

- 增益档 `×1` 中选；
- 帧 9000–9001 写入 `[+24000,-24000]`；
- 引导对在帧 9001 确认开门，在帧 9005 确认关门；
- 节目在帧 12001 确认开门，补回 240 前帧，覆盖字头窗首帧 12000；
- 两个安静窗均全关、无补回、实收为零；
- 送审 RMS 误差约 `0.28045` 码；
- 12 个自动化测试全部通过，原有 `npm run check` 的 10 个流程也全部通过。

## 6. 模块布局

- `src/wav.js`：严格单声道 PCM16 WAV 读取/写入与截断校验。
- `src/audio.js`：半码远离零量化、增益档归一化、RMS/dBFS。
- `src/order.js`：工单归一化、中英文别名、帧/秒和码/dBFS 边界转换。
- `src/receiver.js`：保留码对识别、逐帧迟滞门、确认状态、补回掩码、引导静音。
- `src/engine.js`：候选生成、硬约束校验、目标计算和字典序优化。
- `src/cli.js`：命令行入口、原子产物替换和无解诊断。
- `app.html` / `serve.js`：浏览器工作台与同帧切听。
- `test/transmission.test.js`：规则与端到端裁决测试。
