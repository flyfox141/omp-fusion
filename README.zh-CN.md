# OMP Fusion

[English](README.md)

**Lead** 负责沟通、拆解任务和检查结果，可以把实现交给 **Sidekick**。两者共享工作目录，各自保留会话上下文。Sidekick 工作时，Lead 可以继续调查，后续修改也可以交给同一个助手。

本插件接替 `omp-model-fusion` v0.1.0。旧版的严格工单模式和冻结验收命令已移除，Lead 现在通过 OMP 原生 `task` 工具调度。升级后请新开会话。

## 快速开始

已实测的基准版本为 OMP 19.7.0。请先在 OMP 中完成两个模型的认证。模型供应商可能收到项目内容，调用费用按各自的计费规则计算。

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

Lead 默认把实现和测试交给同一个 Sidekick，完成后审查结果。Astra、Fable 或 Opus 担任 Lead 时，会给 Flash 助手更具体的示例和算法步骤。GLM、Kimi 和 MiniMax 助手根据约定的接口和验收要求自行选择实现方式。名称同时匹配时优先采用 Flash 指导。

每条请求中，Fusion 最多提醒一次，将 Lead 首次对项目的 `write` 或 `edit` 暂停并建议委派。小改动或明确要求 Lead 亲自处理时，确认助手停止后即可在下一回合继续。助手工作期间，Fusion 会阻止 Lead 通过原生工具修改项目、重复派发 Sidekick 或执行 `/fusion restart`。精确的 `write proc://<job-id>/kill` 仍会交给宿主校验，即使助手忙碌也不会消耗委派提醒。通过 shell 或 eval 写入时依靠 Lead 遵守同样的规则。规划文档和代理通信仍可使用。

随插件安装的 `fusion-sidekick` 可以按 OMP 权限编辑文件和执行命令。用 `/fusion history` 和 `/fusion log` 查看助手的工作，或在空闲时用 `/fusion restart` 让下一次派发使用新助手。

多步任务中，Sidekick 用 `sidekick_todo` 汇报自己的步骤，仅在验证进度后更新。`wait` 面板显示助手报告的完成数、当前步骤和最近两次工具活动。插话打断等待时，面板收起，状态栏仍可显示助手是否在运行。再次等待时继续显示进度。Lead 验收后更新主清单。

`wait` 的“仍在运行”长提示在每个不中断的活动 Sidekick 任务中只显示一次；交付、重置或新任务后会重新启用。长任务中 Sidekick 使用可独立验证的里程碑；收到原生预算通知时，在取消前返回包含已验证证据、改动文件、未完成工作和下一步的检查点。若运行被软请求预算取消，Lead 依据 `history://<id>` 和工作区证据恢复，不假设任务已完成。

在 Goal 模式下，Lead 等待相关工作结束，逐项验收目标后调用 `goal({"op":"complete"})`。勾完清单不会自动关闭目标。

恢复会话后，Lead 以当前工具和回执为准。需要确认目标状态时可用 `goal({"op":"get"})` 查询。没有活动目标时正常交付，无需切换角色。

助手的清单未完成时，Fusion 会在编辑后首次执行命令或连续 10 次成功操作未更新进度时，提醒助手核对清单。提醒不会自动勾选任务、唤醒 Lead 或阻止交付。

主清单还有未完成项时，助手或审查者交付结果后，或 Lead 连续成功操作 10 次未更新清单时，Fusion 会提醒 Lead 核对已验收的进度。等待和发送指令不计入这 10 次操作，你发来新消息时重新计数。

未指定角色时，`lead` 回退到 `task`，`sidekick` 回退到 `smol`。派发前可用 `/fusion sidekick` 单独更换助手。助手工作期间更换 Lead 或其思考档位会在下一次 Lead 请求生效；更换 Sidekick 角色会等当前任务停止后采用。缓存保活默认关闭，仅支持适用的 Magpie 模型，开启后可能产生额外费用。若一次保活读取的缓存不足本轮已观测到的最大缓存前缀的 95%，本轮停止保活。

用 `/fusion ui` 调整显示， `/fusion usage` 查看费用， `/fusion language zh` 切换到中文。用 `/fusion off` 返回 Lead 模型。

`/fusion status` 显示当前分支所选 Lead 上次的缓存用量，`/fusion cache` 和 `/fusion usage` 还会读取 Sidekick 日志。剩余时间根据请求时间和返回的缓存档位估算。查看统计不会发送模型请求。

`/keepalive on` 默认间隔为 285 秒，明确返回一小时档位时为 3540 秒。手动指定的间隔优先。缓存预计过期、OMP 决定原生保活或压缩时，Fusion 停止本轮刷新。有价格记录时，预计累计费用达到下次命中可节省的费用也会停止。

在同一会话中切换到普通模型后，首个请求会提醒模型直接继续任务，不再唤醒原 Sidekick。历史交付记录依然保留。

可独立安装，也能和 [omp-orchestrator](https://github.com/flyfox141/omp-orchestrator) 同时安装。

## 开发

[OMP 兼容性检查](https://github.com/flyfox141/omp-fusion/actions/workflows/omp-compatibility.yml) 在推送到 `main`、提交拉取请求时以及每天运行，也支持手动触发。升级前请查看运行摘要中的 SDK 版本，确认 `pinned` 和 `latest` 均通过。检查包括类型检查和模拟宿主测试，无需模型凭据，不会自动升级本机 OMP。升级后仍需确认真实模型交接正常。

Node.js 24 · pnpm 11

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

[Apache-2.0](LICENSE) · [署名](NOTICE)
