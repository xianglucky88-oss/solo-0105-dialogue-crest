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

## 工单换档校准（双路老录音换机电平恢复）

面向带工单的批量场景：工单按**源帧**（左闭右开）登记每路换档区间与同路互不重叠的
参考窗，工具测原录 RMS，从有限正倍率表恢复每档录入电平，按标称容差、同组容差与
台账精确对（统一精度登记 RMS × 各自倍率，BigInt 精确相等）核对证据；要求有效绝对锚
且倍率在所有相容校准中唯一。证据冲突挂起相连档、独立有证档保留；跨未证档对白窗不
参与增益；出件范围仍有未证样本则停交并列出源帧，原录与试听仍可用。可交付时在浮点域
逐档恢复波峰，沿用原对白门限与目标，共同增益再受恢复后整段双路实样本峰限制，最后按
原帧序与声道写 PCM16。

```sh
npm run check:gear          # 20 组换档规则/端到端/CLI 自检（9 个合成场景）
node tools/gear-demo.js happy tmp-scratch/gear-happy
node gear/cli.js --order tmp-scratch/gear-happy/order.json \
  --wav tmp-scratch/gear-happy/source.wav \
  --out tmp-scratch/gear-happy/delivered.wav \
  --report tmp-scratch/gear-happy/report.json
```

工单 schema、全部裁决规则与报告字段见 [`GEAR_WORKORDER.md`](./GEAR_WORKORDER.md)。
浏览器页面底部的“工单换档校准”面板可载入 9 个内置样例、打开工单 JSON 与原录 WAV，
查看逐窗证据、档位裁决、未证源帧，试听原录/恢复结果并下载交付 WAV 与 JSON 报告。
`npm run check:all` 依次运行原有 10 个主流程检查与换档自检。
