import { expect, test } from 'vitest';
import { CORE_PACKAGE_NAME } from './index.js';

test('testing package resolves @fyllo-agent/core from the workspace', () => {
  expect(CORE_PACKAGE_NAME).toBe('@fyllo-agent/core');
});
