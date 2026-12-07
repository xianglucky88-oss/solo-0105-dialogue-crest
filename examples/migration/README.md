# 对白迁移示例

由 `npm run demo:migrate`（`tools/migrate-demo.js`）生成的合成夹具，可直接复跑：

```sh
# 自动裁决：4 句的真实落点都在分辨差带内唯一，全部自动迁移
node tools/migrate.js --order examples/migration/work-order.json \
  --out examples/migration/run-auto

# 带人工决定重算：S1 确认 @4000，S2 跳过；S3/S4 由重算自动迁移
node tools/migrate.js --order examples/migration/work-order.json \
  --decisions examples/migration/decisions.example.json \
  --out examples/migration/run-review
```

文件说明：

- `old-program.wav`：旧片，16 kHz 立体声 PCM16，含 S1–S4 四个连续、独立、不重叠的旧句。
- `edited-cut.wav`：剪辑版新片，同采样率同声道；四个真实落点处按工单倍率/增益含有迁移后的对白，另有多个诱饵候选。
- `work-order.json`：工单。每句给出 `oldStart`/`frames`（旧句身份区间）、`candidates`（新片候选首帧）、`multiplier`（时长倍率）、`gain`（各声道共同正增益）、`tolerance`（满幅归一化 MSE 容限）；全局 `resolution` 为分辨差 ε，`gateFloor` 为新片门限（dB）。
- `migrated.wav` / `migration-report.json` / `resolved-decisions.json`：默认自动裁决的交付成品与报告。
- `decisions.example.json`：人工确认/跳过决定的格式示例（按原句 `id` 作用）。

报告中每个候选都给出 `distance`（合成段与新片原位的归一化 MSE）、`fits`（是否完整落片）、
`withinTolerance`；`optimization` 给出最大搬成句数、最优总声差、分辨差带、最优安排与自动句；
`gate` 是成品按新片门限独立划窗的过窗记录；`calibration` 仅用已确定的新片原声测量。
