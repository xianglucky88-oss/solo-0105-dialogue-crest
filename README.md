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

运行 `npm run check` 可执行内置样例的 10 个主流程检查。

## 旧记录器 WAV 恢复送审 PCM

另含一条独立的恢复流水线：按工单的原样整数档、各连续段备选码表、初始峰档与旁路准确原样，
用前后向全局 DP 求解“共享高低档 + 段内固定码表 + 同码多原样”的约束，处理坏段与分歧裁决，
再接对白时轴校准、非坏帧覆盖窗、掩码门限能量与实际 PCM 限峰，产出恢复 WAV、交件成品 WAV 与报告。

- 说明与工单 schema：[`RECOVERY.md`](./RECOVERY.md)
- 规则校验：`npm run check:recover`（12 组逐帧核算）；也可 `npm run check -- recover`
- 生成示例并跑通：`npm run recover:example`（输入在 `examples/recovery/`，产物在 `deliver/example/`）
- 任意工单：`node tools/recover.js <工单.json> <记录器.wav> --out <目录>`
- 浏览器面板：`npm run build && npm start` 后页面底部「旧记录器恢复」。
