# OMP Fusion

[简体中文](README.zh-CN.md)

The **Lead** talks to you, defines the task and reviews the result. It can delegate implementation to a **Sidekick** running in a separate OMP session in the same workspace. The Lead can keep investigating while the Sidekick works and reuse that worker for follow-ups.

This is the successor to `omp-model-fusion` v0.1.0. The old strict work-order mode and frozen acceptance commands are retired. The Lead now coordinates work through OMP's native `task` tool. Start a fresh session after upgrading.

## Get started

Use OMP 19.6.1 and authenticate both models in OMP. Each provider may bill requests and receive project content.

Disable or uninstall an older plugin that registers `fusion/auto` before installing, including `omp-model-fusion` or `omp-fusion-lite`.

```sh
omp plugin install github:flyfox141/omp-fusion
omp plugin list
omp
```

Run these commands one at a time in OMP. Choose two regular models in the setup menu.

```text
/fusion setup
/model fusion/auto
/fusion status
```

Try this in an empty working directory.

> Delegate a Python word counter and its tests to the Sidekick. While it works, decide how to check punctuation and mixed case. Review the implementation and run those checks before replying.

## How it works

Delegation is a Lead decision. The Lead can handle small changes directly or use OMP's other agents. The bundled `fusion-sidekick` can edit files and run commands with OMP permissions. Avoid editing the same files concurrently. Use `/fusion history` and `/fusion log` to inspect its work, or `/fusion restart` to request a fresh worker on the next dispatch.

Unset roles fall back from `lead` to `task` and from `sidekick` to `smol`. Use `/fusion sidekick` to change just the worker before dispatch. Optional cache keepalive is off by default and limited to supported Magpie models. It can incur additional charges.

Use `/fusion ui` for display options, `/fusion usage` for session costs and `/fusion language zh` for Chinese. Run `/fusion off` to return to the Lead model.

Works independently or alongside [omp-orchestrator](https://github.com/flyfox141/omp-orchestrator).

## Development

Node.js 24 · pnpm 11

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

[Apache-2.0](LICENSE) · [Attribution](NOTICE)
