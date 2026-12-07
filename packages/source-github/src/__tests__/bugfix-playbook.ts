// playbooks/bugfix.ts
import { definePlaybook } from '@fyllo-agent/core';

/** The label that marks an issue as a bug report. */
const BUG_LABEL = 'bug';

export default definePlaybook({
  id: 'bugfix',
  version: 1,
  description: 'Reproduce a reported bug and open a pull request that fixes it',

  // The `bug` label starts work. GitHub records an `issue.labeled` event also for labels chosen
  // when the issue is created, so this one rule covers new and relabelled issues, each once.
  // A person mentioning the agent on an issue is a candidate.
  match(trigger, admission) {
    if (trigger.kind === 'issue.labeled' && trigger.data?.label === BUG_LABEL) return 'start';
    if (
      trigger.kind === 'issue.comment' &&
      trigger.addressed === 'mention' &&
      admission.strength === 'explicit'
    ) {
      return 'candidate';
    }
    return 'no';
  },
  mode: 'observe', // record would_accept decisions; switch to 'auto' once you agree with them
  priority: 'normal',

  instructions: [
    'Read the issue and its comments. Restate the expected and the actual behaviour.',
    'Look for duplicates with github_search_issues. If one exists, report `duplicate` with `duplicate_of`.',
    'Reproduce the bug with the smallest failing test, or a script if a test is impractical.',
    'If the expected behaviour is unclear, report `blocked` at `needs_decision` with one question.',
    'Fix the root cause, keep the change focused, and run the failing test and the related suite.',
    'Commit, push with github_push_branch, and open a pull request with github_open_pr that says',
    '"Fixes #<issue>" and states the cause, the fix and the evidence. Report `ready` at `pr_open`.',
    'Never merge, and never touch unrelated code.',
  ].join('\n'),

  workspace: 'git', // brings the workspace_* tools
  tools: ['github_push_branch', 'github_open_pr', 'github_update_pr', 'github_search_issues'],

  initialStage: 'triage',
  stages: {
    triage: {
      description: 'Understand the report; check for duplicates',
      next: ['reproduced', 'not_reproducible', 'duplicate', 'needs_decision'],
    },
    reproduced: {
      description: 'Bug reproduced with a failing test or script',
      next: ['fixed', 'needs_decision'],
      evidence: ['repro_steps', 'repro_output'],
    },
    fixed: {
      description: 'Fix implemented; the reproduction passes; the suite is green',
      next: ['pr_open'],
      evidence: ['test_output'],
    },
    pr_open: { description: 'Pull request open for review', next: ['done'] },
    done: { description: 'Pull request merged', next: [], terminal: 'done' },
    needs_decision: {
      description: 'The behaviour is ambiguous or the fix needs a product decision',
      next: ['reproduced', 'fixed', 'not_reproducible'],
    },
    not_reproducible: {
      description: 'Could not reproduce after a reasonable attempt',
      next: [],
      terminal: 'dropped',
      evidence: ['attempts'],
    },
    duplicate: {
      description: 'Same as an existing issue',
      next: [],
      terminal: 'dropped',
      evidence: ['duplicate_of'],
    },
  },

  communication: { ack: 'none', progress: 'none', maxWords: 100 },
});
