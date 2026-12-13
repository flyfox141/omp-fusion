# omp-model-fusion

[简体中文](README.zh-CN.md)

Fusion adds `fusion/auto` to [omp](https://github.com/oh-my-pi). Choose a **Lead** model to plan and review work and a **Sidekick** model to edit files and run commands. For example, you can ask the Lead to check a Python program against a fixed set of tests before accepting it.

## Install

The interactive examples use Linux and omp 19.6.0. Authenticate both models in omp first. Your providers bill model calls, including any cache keepalive requests. On Linux, install `bubblewrap` (`bwrap`) for shell confinement. The example also needs Python 3 and `diff`.

```sh
omp plugin install 'github:flyfox141/omp-model-fusion#v0.1.0'
omp plugin list --json
omp plugin doctor
omp --model fusion/auto
```

Check that `omp-model-fusion` is enabled. Run `/fusion setup` in omp and select both models. If the Lead is unset, run setup from a regular omp session before selecting `fusion/auto` with `/model`. Run `/fusion mode` and choose **strict** for the example below.

## Try a first work order

Start in an empty project directory and send this as one message.

```text
Create ws/wordstats.py in Python. Read stdin, extract words with [A-Za-z0-9']+,
lowercase them and print word count, one pair per line. Sort by descending
count and then ascending word. Write five unittest tests in ws/test_wordstats.py
for case folding, apostrophes, punctuation, empty input and ties.
Limit writes to ws/. Freeze both acceptance commands. Use the unittest parser
for the first and the exit code for the second.

cd ws && python3 -B -m unittest -v test_wordstats

cd ws && printf 'b a b\n' | python3 -B wordstats.py | diff -u /dev/fd/3 - 3<<'EXPECTED'
b 2
a 1
EXPECTED
```

Use `/fusion log` to see the Sidekick's calls and the two checks. Look for five passing tests, a zero exit code from `diff`, a `completed` report and a separate Lead approval. The test command counts cases. A command checked only by exit code needs no test parser.

## Choose a workflow

| Mode | How work starts | What gets checked |
| --- | --- | --- |
| **direct** (default) | The Lead can send a brief straight to `task`. | A direct call has no frozen checks. The Lead verifies the result. |
| **strict** | `fusion_delegate` freezes the scope, requirements and checks before `task` starts the Sidekick. | Fusion runs the checks after the worker stops. The Lead records a verdict for each quoted requirement. |

Use `/fusion mode` to switch. An existing order keeps its frozen terms. Strict requirements must come from your original words. Plan steps and synthetic approval messages belong in the brief. For a narrow audit, name the files or directory to change. Omitting `allowedPaths` gives the Sidekick the workspace and skips a full before/after file inventory for implementation orders.

The Lead can also request a read-only investigation with `fusion_explore` or delegate writing without workspace changes using `fusion_delegate_text`. A rework goes back to the same Sidekick when available. The runtime limits when the Lead can take over an implementation.

## Follow a round

`fusion_wait` waits for the worker and checks. A new user message can interrupt the wait while work continues. An abort or the 30-minute safety cap also ends a wait. Use `/fusion` for status and `/fusion log 40` for recent calls, results and durations.

| Result | What it means |
| --- | --- |
| `review-ready` | A worker report is available. Inspect its status, unresolved items and check results. A blocked report still needs attention. |
| `candidate-review-ready` | The worker ended without a usable report. This path requires an explicit file scope and passing frozen checks. The Lead must inspect the candidate and reference that evidence to approve it. |
| `needs-decision` | Read the reason before retrying. Correct the command or brief, or use `/fusion recover` for a quota or interrupted session. |

Pass ordinary project commands to bash. Fusion applies the sandbox. A `bwrap` prefix can appear in omp's execution log. Copying it into the next command can nest the sandbox, so Fusion refuses a repeated wrapper. Repeated identical failures can also stop a round. Check the first error in `/fusion log` and correct its cause before reworking.

On Linux with working `bwrap`, the Lead's shell is read-only. The Sidekick and its acceptance checks can write to the permitted project paths, temporary storage and selected dependency caches. Without `bwrap`, the Lead's shell is unavailable. Sidekick file tools still enforce the declared scope, but shell writes lack that isolation. A declared scope then uses a workspace audit to detect changes after the fact. Use trusted projects and commands.

## Settings and evidence

`/fusion setup` saves model overrides to `~/.omp/agent/fusion.json`. Without overrides, Fusion reads `modelRoles.lead` and `modelRoles.sidekick` in `~/.omp/agent/config.yml`, falling back to `task` and `smol` respectively. Use provider/model identifiers from your omp installation. Set `"language": "zh"` in `fusion.json` for Chinese dialogs.

- `/fusion ui` controls the status line, token display and live panel. Enable `extensionRenderers.transcriptPresenters` in omp to show live calls under `fusion_wait`. `Alt+A` opens Agent Hub.
- `/fusion history` shows session history. The session stores task events. Reports, snapshots, check output and other evidence live under `~/.omp/agent/fusion/<session>/`. Treat them as project data.
- `/fusion cache` shows cache usage. `/fusion keepalive` controls the mode and interval per model. While work is active, a keepalive can resend the Lead context to the provider with a short reply request. `auto` waits for a reported cache read. Choose `off` to disable pings for a model. To disable Lead keepalive globally, set `"cacheKeepalive": {"lead": false}` in `fusion.json`.

## Uninstall

```sh
omp plugin uninstall omp-model-fusion
```

## Development

Use Node.js 22+ and pnpm. The development dependencies pin the omp libraries to 19.4.11. The CLI used for the interactive example is a separate installation.

```sh
git clone https://github.com/flyfox141/omp-model-fusion.git
cd omp-model-fusion
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
omp plugin link .
omp plugin doctor
```

`src/core/` contains task state, evidence, review and usage logic. `src/host/` contains workspace, check and session helpers. `src/index.ts` connects omp events and tools to `src/coordinator.ts`.

## License

Apache-2.0. Fusion includes work derived from [dsh-model-fusion](https://github.com/aa2246740/dsh-model-fusion). See [LICENSE](LICENSE) and [NOTICE](NOTICE).
