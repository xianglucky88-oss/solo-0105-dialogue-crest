# 工单交付：左右轮流对白节目 → 末代母带

任务实现与全部产物在 [`mastering/`](mastering/README.md) 目录，完整说明见
[`mastering/README.md`](mastering/README.md)。

## 交付物

- **末代母带 PCM16**：[`mastering/out/master.wav`](mastering/out/master.wav)
  （16 kHz / 双声道 / 16-bit / 12.000 s，sha256 `04d0d0b1509d56b812c6ec2fa2f180f33ac42dd4449c11d4956f8e85ee18b7d9`）
- **实际 PCM16 回读读数**：[`mastering/out/readback.txt`](mastering/out/readback.txt)
  与 [`mastering/out/report.json`](mastering/out/report.json)（两路有效 RMS、全峰、逐代轨迹、搜索前沿）
- **独立复核**：[`mastering/out/verification.json`](mastering/out/verification.json)（27 项全部 PASS；
  直接公式重放逐码一致 + 无剪枝穷举确认字典序最优）
- **工单**：[`mastering/data/workorder.json`](mastering/data/workorder.json)（逐区 L/R 讲话标记、门限 -34 dB、
  倍数 4、三代有限 dB 档、逐代峰/截平上限与保护窗、分路 RMS 区间与目标）
- **原料**：[`mastering/data/program.wav`](mastering/data/program.wav)（确定性脚本
  [`mastering/bin/make-material.js`](mastering/bin/make-material.js) 生成，字节可再生）

## 最优解（字典序：先最小化各代截平总帧数，再最小化所要求声道 RMS 偏差和）

`G1 +6 dB(档#12) → G2 -1.5 dB(档#5) → G3 +1 dB(档#14)`

- 总截平帧 **6**（G1=6：对白区外 10.50 s L 脉冲 3 帧、11.15 s R 脉冲 3 帧；G2/G3=0；双路同帧只计一次）
- 回读有效窗 RMS：**L 9349.95 码（-10.893 dBFS，33 窗）**、**R 8786.48 码（-11.433 dBFS，33 窗）**
- 全片绝对峰：**30935 码（-0.500 dBFS）@11.1499 s R**
- 偏差和 **1036.433521 码**；三个保护窗全部达标（P3 实测 18110 ≥ 要求 18000）
- 穷举 5525 档序列：396 个满足逐代硬约束、36 个满足 RMS 区间、4 个同为最小截平 6 帧，
  第二目标+字典序平局规则选定上述序列

## 复核与复现

```sh
npm run task:all      # 再生原料 → 求解 → 独立复核 → 10 组自测
npm run task:verify   # 仅独立复核（退出码 0 通过 / 1 失败）
npm run task:selftest # 规则边界与无解拒收（CLI 退出码 3）自测
npm run check         # 原有 10 个主流程检查仍全部通过
```

求解器是通用的：`node mastering/bin/solve.js --order <工单.json> --source <原料.wav> --out <目录>`
可处理任意符合 `dialogue-mastering-workorder/1` 的工单；无解时退出码 3、写 `rejection.json`、不产 WAV。
