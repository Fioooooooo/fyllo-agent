// `gitCredentials` for `gitWorkspace({ credentials })` (design 06, "The GitHub Source", v0.26):
// the Source's token for its watched repositories only.
import { describe, expect, test } from 'vitest';
import { githubSource } from '../src/github-source.js';
import { fakeGitHub } from '../src/testing/index.js';

describe('gitCredentials', () => {
  test('the token for a watched repository on github.com, in any spelling of its clone URL', async () => {
    const gh = fakeGitHub();
    const source = githubSource({
      repos: ['acme/app'],
      token: 'test-token',
      fetch: gh.fetch,
    });
    const expected = { username: 'x-access-token', password: 'test-token' };
    for (const url of [
      'https://github.com/acme/app.git',
      'https://github.com/acme/app',
      'https://GitHub.com/Acme/App.git/',
    ]) {
      expect(await source.gitCredentials(url)).toEqual(expected);
    }
  });

  test('nothing for another repository, host, protocol, or a URL that carries its own credentials', async () => {
    const gh = fakeGitHub();
    const source = githubSource({
      repos: ['acme/app'],
      token: 'test-token',
      fetch: gh.fetch,
    });
    for (const url of [
      'https://github.com/acme/other.git',
      'https://github.com/acme/app/extra.git',
      'https://gitlab.com/acme/app.git',
      'https://github.com.evil.test/acme/app.git',
      'http://github.com/acme/app.git',
      'ssh://git@github.com/acme/app.git',
      'git@github.com:acme/app.git',
      'https://someone@github.com/acme/app.git',
      'https://github.com/acme/app.git?x=1',
      '/srv/repos/acme/app.git',
      'not a url',
    ]) {
      expect(await source.gitCredentials(url), url).toBeUndefined();
    }
  });
});
