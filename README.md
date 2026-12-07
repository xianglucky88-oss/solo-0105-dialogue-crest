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

## 公开审听红删替换管线

针对“必删帧区间 + 必留帧 + 过渡上限 + 许可底声”的公开交件任务，新增独立求解器
（不依赖浏览器）：

```sh
npm run redact:check     # 8 项自检（含独立穷举对照、字节级独立性、CLI 成功/暂停）
npm run redact:demo      # 生成合成任务包并求解 examples/synthetic-task/
npm run redact           # 自动发现任务包并交件到 /workspace/deliverable.wav
npm run redact:await     # 后台守候真实任务包到位后自动求解
```

规则契约、schema、优化顺序（先最大化纯原声帧数，再靠近对白目标中点）与核验项见
[`REDACTION.md`](./REDACTION.md)；核心代码在 `redaction/` 与 `tools/redact*.js`。

