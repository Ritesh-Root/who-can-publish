import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidName, isValidVersion, encodeName } from '../src/core/validate.ts';

test('isValidName accepts plain, scoped and dotted names', () => {
  for (const name of ['react', '@babel/core', 'lodash.merge', 'a-b_c~d', 'a'.repeat(214), 'JSONStream', '@Scope/Pkg']) {
    assert.equal(isValidName(name), true, name);
  }
});

test('isValidName rejects traversal, extra slashes, empties and overlong names', () => {
  const bad = ['../x', 'a/b', '@a/b/c', '/Upper', '../X', '', 'has space', '.hidden', '_private', '@/x', '@a/', 'a%2fb', 'a\n', 'a'.repeat(215)];
  for (const name of bad) {
    assert.equal(isValidName(name), false, JSON.stringify(name));
  }
});

test('isValidVersion accepts strict semver', () => {
  for (const v of ['1.2.3', '1.0.0-beta.1', '1.0.0+build.5', '0.0.0', '1.0.0-rc.1+sha.5114f85']) {
    assert.equal(isValidVersion(v), true, v);
  }
});

test('isValidVersion rejects ranges, partials, tags and path tricks', () => {
  for (const v of ['^1.0.0', '1.2', 'latest', '1.2.3/../x', '01.2.3', '1.2.3\n', 'v1.2.3', '']) {
    assert.equal(isValidVersion(v), false, JSON.stringify(v));
  }
});

test('encodeName escapes the scope separator', () => {
  assert.equal(encodeName('@babel/core'), '@babel%2fcore');
  assert.equal(encodeName('react'), 'react');
});
