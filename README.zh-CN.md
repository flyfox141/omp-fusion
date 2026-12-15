# OMP Fusion

[English](README.md)

**Lead** 负责沟通、拆解任务和检查结果，可以把实现交给 **Sidekick**。两者共享工作目录，各自保留会话上下文。Sidekick 工作时，Lead 可以继续调查，后续修改也可以交给同一个助手。

本插件接替 `omp-model-fusion` v0.1.0。旧版的严格工单模式和冻结验收命令已移除，Lead 现在通过 OMP 原生 `task` 工具调度。升级后请新开会话。

## 快速开始

建议使用 OMP 19.6.1，先在 OMP 中完成两个模型的认证。模型供应商可能收到项目内容，调用费用按各自的计费规则计算。

请先禁用或卸载注册了 `fusion/auto` 的旧插件，包括 `omp-model-fusion` 或 `omp-fusion-lite`。

```sh
omp plugin install github:flyfox141/omp-fusion
omp plugin list
omp
```

进入 OMP 后依次运行以下命令。在设置菜单中选择两个普通模型。

```text
/fusion setup
/model fusion/auto
/fusion status
```

可在空目录中试试这个任务。

> 请让 Sidekick 实现 Python 词频统计工具并编写测试。它工作时，你来设计标点和大小写的验收用例。拿到结果后审查代码并实际验证。

## 协作方式

Lead 自行决定是否委派，可以直接处理小改动，也可以调用其他 OMP 助手。随插件安装的 `fusion-sidekick` 可以按 OMP 权限编辑文件和执行命令。请避免同时改同一个文件。用 `/fusion history` 和 `/fusion log` 查看助手的工作，或用 `/fusion restart` 让下一次派发使用新助手。

未指定角色时，`lead` 回退到 `task`，`sidekick` 回退到 `smol`。派发前可用 `/fusion sidekick` 单独更换助手。缓存保活默认关闭，仅支持适用的 Magpie 模型，开启后可能产生额外费用。

用 `/fusion ui` 调整显示， `/fusion usage` 查看费用， `/fusion language zh` 切换到中文。用 `/fusion off` 返回 Lead 模型。

可独立安装，也能和 [omp-orchestrator](https://github.com/flyfox141/omp-orchestrator) 同时安装。

## 开发

Node.js 24 · pnpm 11

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

[Apache-2.0](LICENSE) · [署名](NOTICE)
