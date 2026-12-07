// `gitCredentials` for `gitWorkspace({ credentials })` (design 06, "The GitHub Source", v0.26):
// the Source's token for its watched repositories only.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { gitHostOf, githubSource } from './github-source.js';
import { fakeGitHub } from './testing/index.js';

describe('gitCredentials', () => {
  test('the token for a watched repository on github.com, in any spelling of its clone URL', async () => {
    const gh = fakeGitHub();
    const source = githubSource({
      repos: ['acme/app'],
      auth: { token: 'test-token' },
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
      auth: { token: 'test-token' },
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

  test('GitHub Enterprise Server: the API host is the clone host', async () => {
    expect(gitHostOf('https://api.github.com')).toBe('github.com');
    expect(gitHostOf('https://ghe.example.com/api/v3')).toBe('ghe.example.com');
    const gh = fakeGitHub();
    const source = githubSource({
      repos: ['acme/app'],
      auth: { token: 'test-token' },
      fetch: gh.fetch,
      baseUrl: 'https://ghe.example.com/api/v3',
    });
    expect(await source.gitCredentials('https://ghe.example.com/acme/app.git')).toMatchObject({
      password: 'test-token',
    });
    expect(await source.gitCredentials('https://github.com/acme/app.git')).toBeUndefined();
  });

  test('a GitHub App: an installation token, fetched once and reused while fresh', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const gh = fakeGitHub({
      app: { slug: 'fyllo', iss: 'Iv23client', publicKey, installationId: 42 },
    });
    const source = githubSource({
      repos: ['acme/app'],
      auth: {
        app: {
          clientId: 'Iv23client',
          privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
          installationId: 42,
        },
      },
      fetch: gh.fetch,
      baseUrl: gh.baseUrl,
    });
    // The fake's API host is api.github.test, so its clone host is the same.
    const url = 'https://api.github.test/acme/app.git';
    const first = await source.gitCredentials(url);
    expect(first).toEqual({ username: 'x-access-token', password: 'ghs_fake_1' });
    expect(await source.gitCredentials(url)).toEqual(first);
    expect(
      gh.requests.filter((r) => r.path === '/app/installations/42/access_tokens'),
    ).toHaveLength(1);
  });
});
