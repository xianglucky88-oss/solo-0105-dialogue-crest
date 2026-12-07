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

## 静噪发送母带任务

本仓库另含独立的单声道 PCM16 静噪接收机发送母带求解器，位于 [`transmission-master/`](./transmission-master/README.md)：

```sh
npm run transmission:test
npm run transmission:demo
npm run transmission:make -- --source /path/to/source.wav --order /path/to/work-order.json --outdir /workspace/master-output
npm run transmission:serve
```

该子工程实现工单增益档搜索、半码远离零量化、`±P` 保留码与唯一 `+P,-P` 引导对、帧级迟滞门检/补回、窗口硬约束、RMS 字典序优化以及实发/实收同帧切听。
