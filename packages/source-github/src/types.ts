// The parts of GitHub's REST objects the Source reads (API version 2026-03-10).

export interface GhUser {
  id: number;
  login: string;
  /** `User`, `Bot` or `Organization`. */
  type: string;
}

export interface GhIssue {
  id: number;
  number: number;
  title: string;
  body?: string | null;
  user: GhUser | null;
  labels: (string | { name?: string })[];
  state: 'open' | 'closed';
  state_reason?: string | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  /** How many comments the issue has. */
  comments?: number;
  assignees?: GhUser[] | null;
  /** Present on pull requests, which the issues API lists too. */
  pull_request?: unknown;
}

export interface GhComment {
  id: number;
  body?: string;
  user: GhUser | null;
  html_url: string;
  /** `…/repos/<owner>/<repo>/issues/<number>` */
  issue_url: string;
  created_at: string;
  updated_at: string;
}

/** A pull request, as `GET /repos/<repo>/pulls/<n>` gives it (the parts the tools read). */
export interface GhPull {
  number: number;
  title: string;
  body?: string | null;
  state: 'open' | 'closed';
  draft?: boolean;
  merged?: boolean;
  html_url: string;
  user: GhUser | null;
  head: { ref: string; label?: string; repo: { full_name: string } | null };
  base: { ref: string; repo?: { full_name: string } | null };
  created_at: string;
  updated_at: string;
}

/** An item of `GET /search/issues`. */
export interface GhSearchItem extends GhIssue {
  /** `…/repos/<owner>/<repo>` */
  repository_url: string;
  body?: string | null;
}

export interface GhIssueEvent {
  id: number;
  /** `labeled`, `closed`, `renamed`, … */
  event: string;
  actor: GhUser | null;
  created_at: string;
  label?: { name: string } | null;
  state_reason?: string | null;
}
