# deepseek-harness-gui

[English](README.md) | 中文

这是一个 dsh bundle 插件，用于在原生 [Glimpse](https://github.com/hazat/glimpse) 窗口中打开现有的 dsh Web GUI。插件刻意保持轻量：不会重复实现聊天功能，也不会引入第二套 RPC 桥接——窗口只是直接打开已绑定的本地 Web 服务。

## 界面截图

在原生 Glimpse 窗口中运行的 dsh Web GUI：

![deepseek-harness-gui 在原生 Glimpse 窗口中运行的效果](screenshots/Screenshot_20260819_024647.png)

## 安装

将插件安装到 Web profile：

```sh
dsh plugin --profile web add --allow-build=glimpseui deepseek-harness-gui
```

`glimpseui` 内含一个平台原生宿主，需要在安装期间完成构建。较新版本的 pnpm 要求通过显式的 `--allow-build` 参数批准该构建脚本，否则会触发 `IGNORED_BUILDS` 错误。请仅在信任该依赖的前提下批准其构建脚本。

然后，带上 GUI 参数启动 dsh：

```sh
dsh web --gui
# 或：dsh --profile web --gui
```

该插件会替换默认的 Web 命令行参数提供者，使 `--gui` 参数能够被识别，同时保留 `--host`、`--port` 和 `--trusted-host` 参数。

## 环境要求

支持平台：Windows、macOS 和 Linux。

- 已完成前端构建的 dsh Web profile；
- dsh 所支持的 Node.js 版本；
- 当前平台所需的 Glimpse 原生宿主环境。

## Agent 工具

除原生窗口外，本 bundle 还为 Web GUI 内的聊天 agent 注册了五个工具：

- `patchcage_profiles` — 列出 PatchCage 内置 prompt profile（JSON 数组）。
- `patchcage_run` — 以 OpenAI 兼容模型端点对 repo/manifest/finding 运行 `patchcage-engine run`；返回最终 `result` 事件（status、`run_dir`、`diff_ref`、checks）。运行在等待人工审批处停止，绝不自行导出。
- `patchcage_export` — 导出已审批的运行（`final.patch` + `evidence.json`），可选地以用户已审阅 patch 的 sha256 做校验。
- `artex_findings` — 通过 PatchCage 仓库的 `scripts/artex_bridge.py` 列出 ARTEX findings；栈未运行时返回结构化的启动提示错误。
- `artex_status` — 报告 ARTEX docker-compose 栈的状态。

每个工具都以当前环境派生子进程，stdout/stderr 截断至 1 MB，取消时终止子进程，非零退出码转换为结构化的 `ok: false` 值而不是抛出异常。`patchcage_run` 的预算为 45 分钟。

工具位于独立模块（`src/tools.ts`，`inject = ['tools']`），因此 GUI 行在启动时照常加载，而工具注册按 harness 自带 preset 工具行的方式等待工具注册表就绪。

## 许可证

本项目以 MIT License 开源，完整的许可证文本请参阅 [LICENSE](LICENSE)。
