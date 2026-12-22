# OMP Fusion

[简体中文](README.zh-CN.md)

The **Lead** talks to you, defines the task and reviews the result. It can delegate implementation to a **Sidekick** running in a separate OMP session in the same workspace. The Lead can keep investigating while the Sidekick works and reuse that worker for follow-ups.

This is the successor to `omp-model-fusion` v0.1.0. The old strict work-order mode and frozen acceptance commands are retired. The Lead now coordinates work through OMP's native `task` tool. Start a fresh session after upgrading.

## Get started

OMP 19.7.0 is the tested baseline. Authenticate both models in OMP. Each provider may bill requests and receive project content.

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

The Lead normally hands implementation and tests to the same Sidekick, then reviews the result. With Astra, Fable or Opus as Lead, Flash workers get more detailed examples and algorithm steps. GLM, Kimi and MiniMax workers choose their own implementation within the agreed interface and checks. Flash takes priority when both names match.

Fusion can pause the Lead's first project `write` or `edit` once per request to suggest delegation. For small edits or explicit Lead-only work, the Lead can proceed on the next turn once the worker stops. While the Sidekick is working, Fusion blocks native project edits by the Lead, duplicate Sidekick dispatches and `/fusion restart`. An exact `write proc://<job-id>/kill` still reaches host validation, even while the Sidekick is busy, without using the delegation reminder. Shell and eval writes rely on the Lead following the same rule. Planning documents and agent messages remain available.

The bundled `fusion-sidekick` can edit files and run commands with OMP permissions. Use `/fusion history` and `/fusion log` to inspect its work, or `/fusion restart` when idle to request a fresh worker on the next dispatch.

For multi-step work, the Sidekick reports its own steps through `sidekick_todo`, updating only verified progress. The `wait` panel shows reported progress and the two latest tool calls. Interrupting a wait hides the panel until the next wait. The status bar can still show whether the worker is running. The Lead updates the main checklist after review.

The long still-running note from `wait` is shown once per uninterrupted active Sidekick job; delivery, reset or a new job re-enables it. For long jobs the Sidekick uses independent verifiable milestones and, when a native budget notice arrives, returns a checkpoint with verified evidence, changed files, outstanding work and the next step before cancellation. If the run is cancelled by its soft request budget, the Lead resumes from `history://<id>` and the workspace evidence instead of assuming completion.

In Goal mode, the Lead waits for outstanding work and verifies the full objective before calling `goal` with `op: "complete"`. Finishing the checklist alone does not close the goal.

After resuming, the Lead uses current tools and results to assess permissions. It can query `goal` with `op: "get"` when status is unclear. With no active goal, it delivers normally without asking you to switch roles.

While the checklist is open, Fusion reminds the worker to check progress on the first command after edits or after ten successful operations without an update. Reminders never check items off, wake the Lead or block delivery.

For an open main checklist, Fusion prompts the Lead to review verified progress when a worker or reviewer delivers results and after ten successful operations without a checklist update. Waiting and sending instructions do not count toward that interval, and a new user message restarts the count.

Unset roles fall back from `lead` to `task` and from `sidekick` to `smol`. Use `/fusion sidekick` to change just the worker before dispatch. Changing the Lead or its effort applies to the next Lead request even while the Sidekick is busy; a changed Sidekick role is adopted once the running job stops. Optional cache keepalive is off by default and limited to supported Magpie models. It can incur additional charges. A ping that reads less than 95% of the largest cached prefix seen in the round stops further pings for that round.

Use `/fusion ui` for display options, `/fusion usage` for session costs and `/fusion language zh` for Chinese. Run `/fusion off` to return to the Lead model.

`/fusion status` shows the selected Lead's last cache usage on the current branch. `/fusion cache` and `/fusion usage` also read Sidekick journals. Time remaining is an estimate based on the request timestamp and reported tier. These reports send no model requests.

`/keepalive on` defaults to 285 seconds, or 3540 seconds for a reported one-hour tier. An explicit interval is respected. Fusion skips an expired window, yields when OMP announces warming or compaction, and stops when projected spending reaches the estimated savings from one cache hit, if prices are available.

When you switch to a regular model in the same session, the first request reminds it to continue directly without waking the former Sidekick. Prior reports stay in the conversation.

Works independently or alongside [omp-orchestrator](https://github.com/flyfox141/omp-orchestrator).

## Development

[OMP compatibility](https://github.com/flyfox141/omp-fusion/actions/workflows/omp-compatibility.yml) runs on pushes to `main`, pull requests, daily and on demand. Before upgrading, check that both `pinned` and `latest` pass and confirm the SDK versions in the run summary. These jobs run type checks and tests with a simulated host. They use no model credentials and never upgrade your OMP installation. Verify live handoffs after an upgrade.

Node.js 24 · pnpm 11

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

[Apache-2.0](LICENSE) · [Attribution](NOTICE)
