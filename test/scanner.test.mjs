import test from 'node:test';
import assert from 'node:assert/strict';
import { issueIsSafe } from '../src/night-shift.mjs';

test('accepts a low-severity code smell in a source file', () => {
  assert.equal(issueIsSafe({
    type: 'CODE_SMELL', severity: 'MINOR', line: 12, filePath: 'src/example.js'
  }), true);
});

test('rejects security, high-severity, and generated-file issues', () => {
  assert.equal(issueIsSafe({
    type: 'VULNERABILITY', severity: 'MINOR', line: 1, filePath: 'src/example.js'
  }), false);
  assert.equal(issueIsSafe({
    type: 'CODE_SMELL', severity: 'MAJOR', line: 1, filePath: 'src/example.js'
  }), false);
  assert.equal(issueIsSafe({
    type: 'CODE_SMELL', severity: 'INFO', line: 1, filePath: 'dist/example.js'
  }), false);
});

test('rejects unsafe paths and non-source files', () => {
  assert.equal(issueIsSafe({ type: 'CODE_SMELL', severity: 'INFO', line: 1, filePath: '../outside.js' }), false);
  assert.equal(issueIsSafe({ type: 'CODE_SMELL', severity: 'MINOR', line: 1, filePath: 'README.md' }), false);
  assert.equal(issueIsSafe({ type: 'CODE_SMELL', severity: 'MINOR', filePath: 'src/example.js' }), false);
});

test('accepts only local fallback candidates from the static checker', () => {
  assert.equal(issueIsSafe({ source: 'local-static-check', filePath: 'src/example.ts' }), true);
});
