import { describe, expect, test } from 'vitest';
import { shortNameFor } from '../../src/domain/short-name.js';

const RULE = /^[a-z0-9][a-z0-9-]*$/;

describe('shortNameFor', () => {
  test.each([
    [
      'bugfix',
      'Null pointer on login page',
      '01JEXAMPLE0000000007K2QPX',
      'bugfix-null-pointer-on-login-7k2qpx',
    ],
    [
      'bugfix',
      'Crash: NPE in UserService.load() (#123)',
      'id-1',
      'bugfix-crash-npe-in-userservice-id1',
    ],
    ['echo', '!echo hi', 'id-1', 'echo-echo-hi-id1'],
    ['incident', 'Café déjà vu', 'abc', 'incident-cafe-deja-vu-abc'],
    ['bugfix', '登录页面空指针异常', '01JEXAMPLE0000000007K2QPX', 'bugfix-7k2qpx'],
    ['Ops_Runbook.v2', 'restart', 'x9', 'ops-runbook-v2-restart-x9'],
    ['___', 'title', 'id', 'ticket-title-id'],
  ])('%s / %s → %s', (playbook, title, id, expected) => {
    expect(shortNameFor(playbook, title, id)).toBe(expected);
  });

  test('a long first word is cut; later words stop at 24 characters', () => {
    expect(shortNameFor('p', 'supercalifragilisticexpialidocious word', 'id')).toBe(
      'p-supercalifragilisticexpi-id',
    );
    expect(shortNameFor('p', 'alpha bravo charlie delta echo', 'id')).toBe(
      'p-alpha-bravo-charlie-id',
    );
    expect(shortNameFor('p', 'internationalization localization', 'id')).toBe(
      'p-internationalization-id',
    );
  });

  test('always within the rule and 48 characters', () => {
    const name = shortNameFor(
      'a-very-long-playbook-identifier-indeed',
      'Some extremely verbose issue titles go on and on',
      '01JEXAMPLE0000000007K2QPX',
    );
    expect(name).toMatch(RULE);
    expect(name.length).toBeLessThanOrEqual(48);
    expect(name).toBe('a-very-long-play-some-extremely-verbose-7k2qpx');
  });
});
