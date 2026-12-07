// Public API of @fyllo-agent/source-github. See docs/usage/reference/source-github.md.

export { API_VERSION, type GitHubAuth, GitHubError } from './client.js';
export {
  type GitHubSource,
  type GitHubSourceOptions,
  githubSource,
  verifySignature,
  type WebhookRequest,
  type WebhookResponse,
} from './github-source.js';
export {
  type GitHubToolsOptions,
  type GitHubToolsWorkspace,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
} from './tools.js';
export type { GhComment, GhIssue, GhIssueEvent, GhPull, GhSearchItem, GhUser } from './types.js';
