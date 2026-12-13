# omp-model-fusion

[English](README.md)

Fusion 给 [omp](https://github.com/oh-my-pi) 增加了 `fusion/auto` 模型入口。你可以分别指定两个模型。Lead 负责拆解需求和审查，Sidekick 负责改文件、执行命令和提交报告。

## 安装

示例环境为 Linux 和 omp 19.6.0。先在 omp 中完成两个模型的认证。模型调用和缓存保活请求都按各自供应商的规则计费。Linux 上建议安装 `bubblewrap`（`bwrap`）来限制 shell 写入范围。下面的示例还需要 Python 3 和 `diff`。

```sh
omp plugin install 'github:flyfox141/omp-model-fusion#v0.1.0'
omp plugin list --json
omp plugin doctor
omp --model fusion/auto
```

确认 `omp-model-fusion` 已启用。进入 omp 后运行 `/fusion setup`，选择可用的 Lead 和 Sidekick。如果尚未设置 Lead，可以先在普通 omp 会话中运行 `/fusion setup`，再用 `/model` 选择 `fusion/auto`。运行 `/fusion mode`，选 **strict**。

## 第一份工单

在空项目目录里启动会话，把下面的内容作为一条消息发送。

```text
在 ws/ 编写 Python wordstats.py，从 stdin 按 [A-Za-z0-9']+ 取词，转小写后计数。
每行输出 word count，按计数降序、同频按单词升序。
在 ws/test_wordstats.py 编写五个 unittest，覆盖大小写、撇号、标点、空输入和同频排序。
只允许修改 ws/。冻结下面两项验收检查，第一项用 unittest 解析器，第二项只检查退出码。

cd ws && python3 -B -m unittest -v test_wordstats

cd ws && printf 'b a b\n' | python3 -B wordstats.py | diff -u /dev/fd/3 - 3<<'EXPECTED'
b 2
a 1
EXPECTED
```

用 `/fusion log` 查看 Sidekick 的调用和验收记录。预期有五个测试通过，`diff` 退出码为 0，Sidekick 提交 `completed` 报告，最后由 Lead 单独确认接受。测试套件要用匹配的计数解析器。只看退出码的脚本提供命令即可。

## 工作模式

| 模式 | 派单方式 | 验收方式 |
| --- | --- | --- |
| **direct**（默认） | Lead 可以用 `task` 直接下发说明 | 直接派单没有冻结检查，由 Lead 自行核验 |
| **strict** | `fusion_delegate` 先固定范围、需求原文和检查，再用 `task` 启动 Sidekick | 本轮结束后自动执行冻结检查，Lead 逐条审查需求 |

`/fusion mode` 可以切换模式，已冻结的工单保留原有约定。strict 要求引用用户原话。计划步骤和系统自动生成的批准消息可以写进施工说明，不能代替需求原文。建议明确指定允许修改的文件或目录。实现工单省略 `allowedPaths` 时，范围是整个工作区，插件会跳过全目录的前后快照。

只读调查可用 `fusion_explore`，纯文本任务可用 `fusion_delegate_text`。返工时优先把反馈发给同一个 Sidekick。

## 查看进度和排障

`/fusion` 查看当前状态，`/fusion log 40` 查看最近的工具调用、结果和耗时。`fusion_wait` 等待本轮结束和验收结果。新消息可以打断等待，Sidekick 仍可能在后台执行。取消等待或达到 30 分钟上限也会返回。

| 结果 | 如何处理 |
| --- | --- |
| `review-ready` | 已有报告。还要核对报告状态、未解决事项和检查结果，`blocked` 的报告不能直接接受。 |
| `candidate-review-ready` | Sidekick 结束时缺少可用报告。只有明确指定修改范围且冻结检查通过的实现工单，才允许 Lead 核对实际文件、引用证据后决定是否接受。 |
| `needs-decision` | 查看具体原因。命令有误时修正后返工，遇到额度限制或会话中断时可用 `/fusion recover`。 |

给 bash 传普通项目命令即可。omp 的执行记录里可能出现 Fusion 自动加上的 `bwrap`。把整段复制到下一条命令会造成沙箱嵌套，插件会拒绝这种调用。反复执行同一条失败命令也可能使本轮停止。先用 `/fusion log` 找到第一次报错，再修正命令或文件。

Linux 上有可用的 `bwrap` 时，Lead 的 shell 只读，Sidekick 和验收命令可以写入允许的项目路径、临时空间和部分依赖缓存。没有 `bwrap` 时，Lead 的 shell 不可用，Sidekick 的文件工具仍检查路径，但 shell 缺少写入隔离。此时指定了修改范围的工单依靠工作区快照事后检查。请在可信项目里执行可信命令。

## 设置和证据

`/fusion setup` 把模型选择保存到 `~/.omp/agent/fusion.json`。未设置时，插件读取 `~/.omp/agent/config.yml` 中的 `modelRoles.lead` 和 `modelRoles.sidekick`，再分别回退到 `task` 和 `smol`。在 `fusion.json` 中设置 `"language": "zh"` 即可使用中文界面。

- `/fusion ui` 设置状态栏、用量和实时面板。开启 omp 的 `extensionRenderers.transcriptPresenters` 后，工具进度会出现在 `fusion_wait` 下方。`Alt+A` 打开 Agent Hub。
- `/fusion history` 查看会话历史。任务事件保存在会话中，报告、文件快照和验收输出保存在 `~/.omp/agent/fusion/<session>/`，其中可能有项目内容。
- `/fusion cache` 查看缓存用量，`/fusion keepalive` 设置各模型的保活模式和间隔。保活可能把 Lead 的上下文重新发给供应商。`auto` 在观察到缓存读取后才启用，`off` 关闭该模型的保活。要全局关闭 Lead 保活，在 `fusion.json` 设置 `"cacheKeepalive": {"lead": false}`。

## 卸载

```sh
omp plugin uninstall omp-model-fusion
```

## 本地开发

使用 Node.js 22+ 和 pnpm。开发依赖锁定的 omp 库版本为 19.4.11，示例使用独立安装的 omp CLI。

```sh
git clone https://github.com/flyfox141/omp-model-fusion.git
cd omp-model-fusion
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
omp plugin link .
omp plugin doctor
```

## 许可证

Apache-2.0。部分代码源自 [dsh-model-fusion](https://github.com/aa2246740/dsh-model-fusion)，详见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。
