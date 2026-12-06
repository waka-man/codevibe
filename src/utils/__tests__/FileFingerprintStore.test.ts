/**
 * Unit tests for FileFingerprintStore (issue #47).
 * Disk access is replaced by a fake `pathExists` so each rule can be tested
 * on its own.
 */

import { describe, it, expect } from '@jest/globals';
import * as path from 'path';
import { FileFingerprintStore, fingerprintText } from '../FileFingerprintStore';

const p = (...parts: string[]) => path.join('/project', ...parts);
const gone = () => false;
const stillThere = () => true;

describe('FileFingerprintStore', () => {
  it('matches a file moved to another folder with identical content', () => {
    const store = new FileFingerprintStore();
    store.remember(p('templates', 'script.js'), 'console.log(1);\n');

    expect(store.findMoveSource(p('static', 'script.js'), 'console.log(1);\n', gone))
      .toBe(p('templates', 'script.js'));
  });

  it('does not match when the content changed (moved then edited)', () => {
    const store = new FileFingerprintStore();
    store.remember(p('templates', 'script.js'), 'console.log(1);\n');

    expect(store.findMoveSource(p('static', 'script.js'), 'console.log(2);\n', gone)).toBeNull();
  });

  it('does not match when the original still exists (a copy, not a move)', () => {
    const store = new FileFingerprintStore();
    store.remember(p('templates', 'script.js'), 'console.log(1);\n');

    expect(store.findMoveSource(p('static', 'script.js'), 'console.log(1);\n', stillThere)).toBeNull();
  });

  it('does not match a file with a different name, even with identical content', () => {
    const store = new FileFingerprintStore();
    store.remember(p('templates', 'script.js'), 'console.log(1);\n');

    expect(store.findMoveSource(p('static', 'other.js'), 'console.log(1);\n', gone)).toBeNull();
  });

  it('does not treat a file as a move of itself', () => {
    const store = new FileFingerprintStore();
    store.remember(p('script.js'), 'x\n');

    expect(store.findMoveSource(p('script.js'), 'x\n', gone)).toBeNull();
  });

  it('uses the latest content after a file is remembered again', () => {
    const store = new FileFingerprintStore();
    store.remember(p('a', 'app.js'), 'old\n');
    store.remember(p('a', 'app.js'), 'new\n');

    expect(store.findMoveSource(p('b', 'app.js'), 'old\n', gone)).toBeNull();
    expect(store.findMoveSource(p('b', 'app.js'), 'new\n', gone)).toBe(p('a', 'app.js'));
  });

  it('forgets files on request', () => {
    const store = new FileFingerprintStore();
    store.remember(p('a', 'app.js'), 'x\n');
    store.forget(p('a', 'app.js'));

    expect(store.size).toBe(0);
    expect(store.findMoveSource(p('b', 'app.js'), 'x\n', gone)).toBeNull();
  });

  it('drops the least recently seen file when full', () => {
    const store = new FileFingerprintStore(2);
    store.remember(p('1', 'f.js'), 'one\n');
    store.remember(p('2', 'f.js'), 'two\n');
    store.remember(p('3', 'f.js'), 'three\n');

    expect(store.size).toBe(2);
    expect(store.findMoveSource(p('x', 'f.js'), 'one\n', gone)).toBeNull();
    expect(store.findMoveSource(p('x', 'f.js'), 'three\n', gone)).toBe(p('3', 'f.js'));
  });

  it('treats text with and without a byte-order mark as the same content', () => {
    expect(fingerprintText('﻿body\n')).toBe(fingerprintText('body\n'));
  });

  it('assumes a path exists if the disk check is unsure (fails safe)', () => {
    // The real check returns true for errors other than "not found"; here
    // we only confirm a truthy check blocks the match.
    const store = new FileFingerprintStore();
    store.remember(p('a', 'app.js'), 'x\n');
    expect(store.findMoveSource(p('b', 'app.js'), 'x\n', () => true)).toBeNull();
  });
});
