// Public API of @fyllo-agent/source-github. See content/docs/usage/reference/source-github.md.

export { API_VERSION, GitHubError } from './client.js';
export { type GitHubSource, type GitHubSourceOptions, githubSource } from './github-source.js';
export type { GitHubToolsOptions, GitHubToolsWorkspace } from './tools.js';
export type { GhComment, GhIssue, GhIssueEvent, GhPull, GhUser } from './types.js';
