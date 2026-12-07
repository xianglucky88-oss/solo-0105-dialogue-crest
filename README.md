# 对白刻度

短节目对白区间的电平校准台。导入双声道 PCM 与对白取样区间；排除低能量窗口，按共享增益校准整段，并同时报告目标偏差和峰值限制。

## 启动

需要 Node.js 22 和带 ES Modules、Canvas 的现代浏览器。Linux 可直接执行以下命令。

```sh
npm run build
npm start
```

在浏览器打开 `http://127.0.0.1:8080`。用 `PORT` 修改端口。

先用内置节目或打开 PCM16 WAV，按行输入每段对白的起止秒数。计算后可试听原节目与校准结果，查看有效窗口和峰值约束，下载 WAV 与 JSON。

运行 `npm run check` 可执行内置样例的 10 个主流程检查（追加 `migration` 键后也会连带运行迁移检查；`npm run check -- decode` 等仍只跑指定旧流程）。

## 对白迁移工单流程

把旧片里有独立身份、按帧排序且不重叠的旧句，迁到**同采样率、同声道的剪辑版 PCM16 WAV**。
迁移台在同一页面下半部分（“对白迁移”面板），也提供命令行与纯领域 API。

### 规则口径

- 新段半开长度 `L = 四舍五入(旧句原帧数 N × 时长倍率 m)`（半值向上），且 `[首帧, 首帧+L)` 必须完整落在新片内。
- 首帧对齐：输出第 `j` 帧按旧句内坐标 `p = j / m` 在线性相邻旧样间插值读取；坐标越过末样（下标 `N-1`）后沿用末样。
- 每句使用工单给出的**正增益**，左右声道同一标量；候选声差为满幅归一化样点（PCM16 ÷ 32768）的全部声道样点均方差（MSE）。
- 每句至多搬一次；所有已搬新段按旧句次序排列且半开区间互不重叠（首尾相接允许）。
- 优化先最大化搬成句数 `K`，再最小化总声差 `Σ 句 MSE`（`D*`）。在句数为 `K`、总声差不超过 `D* + 分辨差 ε` 的全部安排中，若某句在所有这些安排里都落在**同一个区间**（既不会被跳过、也没有第二个候选），才自动迁移该句；否则留给人工。
- 可对每个候选试听“新片原位”与“迁移预览”，按原句身份**确认**某个候选或**跳过**；固定决定后重算，引擎在锁定约束下重新优化并再次给出一致句的自动裁决。
- 校准/测量只使用**已确定句子对应的新片原声**，并从各句首帧独立按 0.1 秒划窗、过新片门限；试听、测量与导出 WAV 的参照基底始终是同一份新片。
- 没有任何已确定取样（无自动一致句且无人工确认）时**停交**：不写迁移 WAV，报告标记 `delivered:false`，CLI 以退出码 2 结束。
- 成品 WAV 以新片为基底，仅覆写已确定句的区间，经 PCM16 量化导出；迁移后的对白仍按新片门限过窗，结果写入报告 `gate`。

### 工单格式（JSON）

```json
{
  "schema": "dialogue-migration-order/1",
  "old": "old-program.wav",
  "film": "edited-cut.wav",
  "resolution": 1e-9,
  "gateFloor": -34,
  "sentences": [
    {
      "id": "S1",
      "oldStart": 2000,
      "frames": 2000,
      "candidates": [1000, 4000, 30000],
      "multiplier": 1.25,
      "gain": 0.9,
      "tolerance": 0.001
    }
  ]
}
```

- `old`/`film` 为 WAV 路径，CLI 下相对工单文件目录解析；也可用 `--old`/`--film` 覆盖。
- `candidates` 为新片候选首帧（整数帧）；也支持 `{frame, multiplier?, gain?}` 对象。
- `multiplier` 可为单个有限正数或有限数组（与候选做枚举）；`gain` 为每句正增益（候选可覆盖）；`tolerance` 为逐句 MSE 容限，省略表示不限（超容限候选不进入自动优化，但人工可强制确认）。
- `resolution`（分辨差 ε）与 `gateFloor`（新片门限 dB）为可选全局字段，默认 `1e-9` 与 `-34`。
- 人工决定文件：`{"decisions":[{"id":"S1","action":"confirm","frame":4000,"multiplier":1},{"id":"S2","action":"skip"}]}`，也接受 id→决定的映射或 `[{id,action}]` 数组；`action` 支持 `confirm/skip`（中文“确认/跳过”亦可）。

### 命令行

```sh
npm run demo:migrate
node tools/migrate.js --order examples/migration/work-order.json \
  [--decisions decisions.json] [--out migration-out]
```

输出目录含 `migrated.wav`、`migration-report.json`、`resolved-decisions.json`。
内置合成示例见 `examples/migration/`（含可直接复跑的工单、WAV 与决定样例）。

### 领域 API

```js
import {runMigration} from './domain/migration.js'; // 或 './domain/migrate.js'
const result = runMigration({oldAudio, filmAudio, order, decisions});
// result.delivered、result.wav（PCM16 WAV ArrayBuffer）、result.report
```

音频对象沿用项目形状 `{rate, count, frames, samples: Float32Array}`（归一化）；
`readPcm16(buffer)` / `writePcm16(audio)` 负责读写。核心模块：

- `domain/migrate-synth.js`：长度取整、线性重读+末样保持、同增益合成、MSE、切片。
- `domain/migrate-order.js`：工单/旧句/决定解析与身份、排序、不重叠、同格式校验。
- `domain/migrate-plan.js`：最大句数→最小总声差 DP、分辨差带投影与一致区间自动裁决、锁定决定重算。
- `domain/migrate-windows.js`：独立划窗与门限汇总。
- `domain/migration.js`：编排、成品覆写、回读过门、新片原声校准与报告 schema `dialogue-migration/1`。
- `ui/migration.js`：浏览器试听/确认/跳过工作台。

### 检查

```sh
npm run check:migrate   # 9 组迁移规则检查（含手算合成、DP 分辨差裁决、歧义停交、CLI 端到端）
npm run check            # 原有 10 个刻度台主流程检查
npm run build            # 语法检查并拷贝全部可达模块到 dist
```
