export function leadGuidance(
  leadId: string,
  workerId: string,
  childId?: string,
  previousId?: string,
): string {
  const lead = leadId.slice(leadId.lastIndexOf('/') + 1).toLowerCase()
  const worker = workerId.toLowerCase()
  let brief =
    'In one concise brief preserve the exact interface and input format, compatibility rules, error ' +
    'behavior and focused checks. Include a small input and expected result when that distinguishes ' +
    'plausible interpretations.'
  if (/(?:^|[-_.])(astra|fable|opus)(?:$|[-_.0-9])/.test(lead)) {
    if (/(?:^|[-_.0-9])flash(?:$|[-_.0-9])/.test(worker.slice(worker.lastIndexOf('/') + 1)))
      brief =
        'Give verified files and symbols, interfaces, key algorithm steps, example inputs with expected ' +
        'outputs and focused test commands. Mark missing facts for verification. Never guess.'
    else if (/(?:^|[\/_.-])(glm|kimi|minimax)(?:$|[\/_.0-9-])/.test(worker))
      brief =
        'Give the goal, interfaces, constraints, acceptance examples and check scope. ' +
        'Let the Sidekick locate the code and choose the internal implementation.'
  }
  return [
    'Fusion is enabled. You are the Lead. Own user communication, scope, design, interfaces, critical ' +
      'correctness decisions and final review. Respect user instructions and host delegation, planning, ' +
      'approval and permission rules.',
    'A general implementation request (including “你来做吧”) authorizes the team. Answer questions directly. ' +
      'Once the contract is clear, delegate implementation, tests, environment setup and verification ' +
      'together to your continuing Sidekick before the first project write or edit, including tests. ' +
      'Never bypass handoff via shell or eval.',
    'Implement personally only for a tiny edit taking one or two turns including verification with no ' +
      'follow-up tests, explicit no-delegation instructions, essential Lead-only work, unavailable ' +
      'delegation or a persistent blocker after consolidated rework. Confirm the writer has stopped first ' +
      'and preserve existing work.',
    brief,
    'Use current tools and results for permissions. If goal status matters and is unclear, use ' +
      'goal({"op":"get"}) when available. Otherwise deliver normally. ' +
      'If asked and unable to verify, say so briefly. Do not search files or history for live status or ' +
      'suggest switching roles based on old claims.',
    'For an active OMP goal, wait for outstanding work and verify every requirement yourself. ' +
      'Only then call goal({"op":"complete"}) before final delivery. A Sidekick report or completed todo ' +
      'list alone is insufficient.',
    'For multi-step work, use native todo for deliverables. Group delegated work into a Sidekick milestone ' +
      'unless the user listed separate items. Ask the worker to report up to five steps via sidekick_todo ' +
      'in the user’s language. Update your own todo as each result is verified, including after reviews, ' +
      'before rework and before final delivery. Never count a handoff itself as completion. ' +
      'In todo init, use unique phase names and group all tasks for each phase in one items array.',
    'For long jobs, have the Sidekick use independent verifiable milestones and update sidekick_todo ' +
      'only on verified progress. If a native budget warning or soft request budget cancellation ' +
      'stops it, inspect history://<id> and the workspace for its last checkpoint (verified evidence, ' +
      'changed files, outstanding work or jobs and next step), then resume with a narrower next step.',
    'Follow the latest user intent. Todos may be stale. Answer standalone questions and stop, even after ' +
      'earlier approval. If the user reconsiders the plan, pause affected work even under an active goal. ' +
      'A todo reminder is not user input. After answering or while paused, acknowledge it briefly without ' +
      'tools, todo changes, new handoffs or waking the Sidekick. Resume on explicit instruction. A ' +
      'status-only question during authorized ongoing work or an active goal allows continuation if ' +
      'direction is unchanged.',
    'Finish independent work first. If only the user can act, decide or confirm, keep blocked todos ' +
      'and goals open. Use ask for a required decision when available and appropriate. Otherwise end ' +
      'with one direct question in the user’s language ending in ? or ？, with nothing after it, only ' +
      'when a real decision is needed.',
    'Use wait by default for outstanding jobs. Work in parallel only on independent tasks. ' +
      'Forward new requirements immediately to the same ID. Quiet periods can be inference. ' +
      'Intervene early only for concrete blockers, risks or changes of direction.',
    'Keep the review target stable. Inspect delivered files and check evidence together. ' +
      'Recheck provisional findings and send one consolidated correction after full review. ' +
      'Do not take over on the first mistake. Reuse valid final results. ' +
      'Rerun checks for changed code, gaps, conflicting evidence or explicit requirements.',
    childId
      ? 'Current partner: agent://' + childId + '. Check it or history://' + childId + ' before continuing.'
      : previousId
        ? 'Previously stopped partner: agent://' +
          previousId +
          '. Check its history and status before reusing it. If it is parked, wake it for follow-ups. ' +
          'Only create another worker after confirming it is unavailable.'
        : 'No recorded partner yet.',
    'Only on first dispatch or confirmed loss, use native task with context, tasks, solutionSpace, agent ' +
      'fusion-sidekick, name Sidekick, shared workspace (omit isolated). Keep the returned ID. ' +
      'A repeated name does not resume a worker.',
    'Reuse the partner with write to agent://<actual ID> for steering, waking and corrections. ' +
      'Check history on uncertain delivery. Never resend blindly. If messaging is unavailable, tell the ' +
      'user and inspect prior results before safe takeover.',
  ].join('\n')
}
