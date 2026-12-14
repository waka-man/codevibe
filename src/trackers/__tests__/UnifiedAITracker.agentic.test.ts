/**
 * Regression tests for agentic (external file change) detection.
 *
 * These drive the REAL processFileChange path against a REAL git repository.
 *
 * History: git diff was invoked as
 *   git diff HEAD --numstat -- "<path>" 2>/dev/null
 * On Windows execSync runs through cmd.exe, where `2>/dev/null` resolves to a
 * literal C:\dev\nul and fails the entire command. The failure was swallowed
 * by a catch that reported "not a git repo", so every agent-created file fell
 * through to baseline-only handling and emitted no event at all - agentic use
 * detection was silently dead on Windows while pastes still worked.
 *
 * @jest-environment node
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

jest.mock('vscode', () => ({
  workspace: {
    onDidChangeTextDocument: jest.fn(() => ({ dispose: jest.fn() })),
    createFileSystemWatcher: jest.fn(() => ({
      onDidChange: jest.fn(() => ({ dispose: jest.fn() })),
      onDidCreate: jest.fn(() => ({ dispose: jest.fn() })),
      dispose: jest.fn(),
    })),
    openTextDocument: jest.fn(async (uri: any) => {
      const p = typeof uri === 'string' ? uri : uri.fsPath;
      const text = fs.readFileSync(p, 'utf8');
      return {
        uri: { fsPath: p, scheme: 'file' },
        languageId: 'typescript',
        getText: () => text,
        lineCount: text.split('\n').length - (text.endsWith('\n') ? 1 : 0),
      };
    }),
    // Issue #47: capture the save listener so tests can simulate the
    // student pressing Ctrl+S on a hand-written file.
    onDidSaveTextDocument: jest.fn((cb: any) => {
      mockSaveHandlers.push(cb);
      return { dispose: jest.fn() };
    }),
    textDocuments: [],
    getWorkspaceFolder: jest.fn(() => undefined),
    workspaceFolders: undefined as any,
  },
  window: {
    onDidChangeActiveTextEditor: jest.fn(() => ({ dispose: jest.fn() })),
    onDidChangeVisibleTextEditors: jest.fn(() => ({ dispose: jest.fn() })),
    activeTextEditor: undefined,
    visibleTextEditors: [],
  },
  commands: { registerCommand: jest.fn(() => ({ dispose: jest.fn() })) },
  Uri: {
    parse: jest.fn((p: string) => ({ fsPath: p, scheme: 'file' })),
    file: jest.fn((p: string) => ({ fsPath: p, scheme: 'file' })),
  },
}), { virtual: true });

import { UnifiedAITracker } from '../UnifiedAITracker';

// Save listeners registered by trackers (newest last). See the vscode mock.
const mockSaveHandlers: Array<(doc: unknown) => void> = [];

function makeTracker(onEvent: (e: unknown) => void): UnifiedAITracker {
  // requireActual so AIDetector is the real implementation, not the
  // module-level jest mock used by the other suites.
  const { UnifiedAITracker: Real } = jest.requireActual<any>('../UnifiedAITracker');
  const { AIDetector: RealDetector } = jest.requireActual<any>('../../detection/AIDetector');
  const t = new Real(onEvent);
  (t as any).aiDetector = new RealDetector();
  return t as UnifiedAITracker;
}

function code(lines: number, salt = 'a'): string {
  return (
    Array.from({ length: lines }, (_, n) => `export const ${salt}${n} = ${n};`).join('\n') +
    '\n'
  );
}

describe('agentic file change detection (real git repo)', () => {
  let repo: string;
  let tracker: UnifiedAITracker;
  let events: any[];

  beforeEach(async () => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cv-agentic-')));
    execSync('git init -q', { cwd: repo });
    execSync('git config user.email t@t.com', { cwd: repo });
    execSync('git config user.name t', { cwd: repo });
    execSync('git config commit.gpgsign false', { cwd: repo });

    fs.writeFileSync(path.join(repo, 'seed.ts'), code(5, 'seed'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm seed', { cwd: repo });

    events = [];
    tracker = makeTracker((e: unknown) => events.push(e));
    await tracker.initialize();

    const vscode = require('vscode');
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: repo }, name: 'repo' }];
    vscode.workspace.getWorkspaceFolder = () => ({ uri: { fsPath: repo }, name: 'repo' });
  });

  afterEach(() => {
    tracker?.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  async function fire(fileName: string, newlyCreated = false): Promise<void> {
    await (tracker as any).processFileChange(
      { fsPath: path.join(repo, fileName), scheme: 'file' },
      path.join(repo, fileName),
      newlyCreated,
    );
  }

  it('flags brand new files created on disk by an agent', async () => {
    fs.writeFileSync(path.join(repo, 'a.ts'), code(30, 'a'));
    fs.writeFileSync(path.join(repo, 'b.ts'), code(30, 'b'));
    fs.writeFileSync(path.join(repo, 'c.ts'), code(30, 'c'));

    await fire('a.ts');
    await fire('b.ts');
    await fire('c.ts');

    expect(events).toHaveLength(3);
    for (const e of events) {
      expect(e.detectionMethod).toBe('external-file-change');
      expect(e.isAgentMode).toBe(true);
      expect(e.source).toBe('ai');
      expect(e.metadata.isAgentGenerated).toBe(true);
      // tool attribution rides along in metadata; with process scanning off
      // and no local evidence it must stay 'unknown' rather than guessing.
      expect(e.metadata.aiTool).toBe('unknown');
      expect(e.metadata.aiToolEstimated).toBe(true);
    }
    expect(events.map((e) => e.filePath.split(path.sep).pop())).toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
    ]);
  });

  it('does not flag a committed file moved into a new folder (#40)', async () => {
    const original = path.join(repo, 'tracked.ts');
    fs.writeFileSync(original, code(30, 'moved'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm moved-file', { cwd: repo });

    const destinationDir = path.join(repo, 'public');
    fs.mkdirSync(destinationDir);
    fs.renameSync(original, path.join(destinationDir, 'tracked.ts'));

    await fire(path.join('public', 'tracked.ts'), true);

    expect(events).toHaveLength(0);
  });

  it('does not flag a staged Git move alongside ordinary staged changes', async () => {
    const original = path.join(repo, 'tracked.ts');
    fs.writeFileSync(original, code(30, 'moved'));
    fs.writeFileSync(path.join(repo, 'README.md'), 'before\n');
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm moved-file', { cwd: repo });

    fs.writeFileSync(path.join(repo, 'README.md'), 'after\n');
    execSync('git add README.md', { cwd: repo });
    const destinationDir = path.join(repo, 'public');
    fs.mkdirSync(destinationDir);
    execSync(`git mv tracked.ts ${path.join('public', 'tracked.ts')}`, { cwd: repo });

    await fire(path.join('public', 'tracked.ts'), true);

    expect(events).toHaveLength(0);
  });

  it('does not flag a staged basename-changing Git move', async () => {
    const original = path.join(repo, 'old.ts');
    fs.writeFileSync(original, code(30, 'moved'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm moved-file', { cwd: repo });

    execSync('git mv old.ts renamed.ts', { cwd: repo });

    await fire('renamed.ts', true);

    expect(events).toHaveLength(0);
  });

  it('handles bulk staged moves with unique content', async () => {
    const sources: string[] = [];
    for (let i = 0; i < 250; i++) {
      const source = path.join(repo, `file-${i}.ts`);
      fs.writeFileSync(source, code(3, `file${i}`));
      sources.push(source);
    }
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm bulk-staged-moves', { cwd: repo });

    const destinationDir = path.join(repo, 'moved');
    fs.mkdirSync(destinationDir);
    for (const source of sources) {
      fs.renameSync(source, path.join(destinationDir, path.basename(source)));
    }
    execSync('git add -A', { cwd: repo });

    await fire(path.join('moved', 'file-249.ts'), true);

    expect(events).toHaveLength(0);
  });

  it('does not treat git rm --cached plus an identical staged file as a move', async () => {
    const sourceDir = path.join(repo, 'lib');
    fs.mkdirSync(sourceDir);
    fs.writeFileSync(path.join(sourceDir, 'same.ts'), code(30, 'same'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm same-name-source', { cwd: repo });

    execSync('git rm --cached lib/same.ts', { cwd: repo });
    fs.writeFileSync(path.join(repo, 'same.ts'), code(30, 'same'));
    execSync('git add same.ts', { cwd: repo });

    await fire('same.ts', true);

    expect(events).toHaveLength(1);
    expect(events[0].detectionMethod).toBe('external-file-change');
  });

  it('detects a pure move when the workspace is a repository subdirectory', async () => {
    const workspace = path.join(repo, 'sub');
    fs.mkdirSync(workspace);
    const original = path.join(workspace, 'tracked.ts');
    fs.writeFileSync(original, code(30, 'moved'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm moved-file', { cwd: repo });

    const destinationDir = path.join(workspace, 'public');
    fs.mkdirSync(destinationDir);
    const destination = path.join(destinationDir, 'tracked.ts');
    fs.renameSync(original, destination);
    (tracker as any).fileBaselines.set(original, 30);
    (tracker as any).cumulativeAILines.set(original, 5);

    const vscode = require('vscode');
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: workspace }, name: 'sub' }];
    vscode.workspace.getWorkspaceFolder = () => ({ uri: { fsPath: workspace }, name: 'sub' });
    await (tracker as any).processFileChange(
      { fsPath: destination, scheme: 'file' },
      destination,
      true,
    );

    expect(events).toHaveLength(0);
    expect((tracker as any).fileBaselines.has(original)).toBe(false);
    expect((tracker as any).cumulativeAILines.has(original)).toBe(false);
    expect((tracker as any).fileBaselines.get(destination)).toBe(30);
  });

  it('handles pure moves with spaces in the file path', async () => {
    const original = path.join(repo, 'my file.ts');
    fs.writeFileSync(original, code(30, 'moved'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm moved-file', { cwd: repo });

    const destinationDir = path.join(repo, 'public assets');
    fs.mkdirSync(destinationDir);
    fs.renameSync(original, path.join(destinationDir, 'my file.ts'));

    await fire(path.join('public assets', 'my file.ts'), true);

    expect(events).toHaveLength(0);
  });

  it('does not treat identical content as a move when the tracked source still exists', async () => {
    const sourceDir = path.join(repo, 'lib');
    fs.mkdirSync(sourceDir);
    fs.writeFileSync(path.join(sourceDir, 'same.ts'), code(30, 'same'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm same-name-source', { cwd: repo });

    fs.writeFileSync(path.join(repo, 'same.ts'), code(30, 'same'));

    await fire('same.ts', true);

    expect(events).toHaveLength(1);
    expect(events[0].detectionMethod).toBe('external-file-change');
  });

  it('handles large same-basename deletion sets without exceeding argv limits', async () => {
    const sources: string[] = [];
    for (let i = 0; i < 250; i++) {
      const dir = path.join(repo, `dir-${i}`);
      fs.mkdirSync(dir);
      const source = path.join(dir, 'same.ts');
      fs.writeFileSync(source, code(5, 'same'));
      sources.push(source);
    }
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm bulk-sources', { cwd: repo });

    for (const source of sources) {
      fs.rmSync(source);
    }
    fs.writeFileSync(path.join(repo, 'same.ts'), code(5, 'same'));

    await fire('same.ts', true);

    expect(events).toHaveLength(0);
  });

  it('does not treat identical content with a different basename as a move', async () => {
    const original = path.join(repo, 'seed.txt');
    fs.writeFileSync(original, code(30, 'seed'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm seed', { cwd: repo });

    fs.rmSync(original);
    fs.writeFileSync(path.join(repo, 'src.ts'), code(30, 'seed'));

    await fire('src.ts', true);

    expect(events).toHaveLength(1);
    expect(events[0].detectionMethod).toBe('external-file-change');
  });

  it('still flags a moved file when its content changed after the move', async () => {
    const original = path.join(repo, 'tracked.ts');
    fs.writeFileSync(original, code(10, 'moved'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm moved-file', { cwd: repo });

    const destinationDir = path.join(repo, 'public');
    fs.mkdirSync(destinationDir);
    const destination = path.join(destinationDir, 'tracked.ts');
    fs.renameSync(original, destination);
    fs.appendFileSync(destination, code(5, 'agent'));

    await fire(path.join('public', 'tracked.ts'), true);

    expect(events).toHaveLength(1);
    expect(events[0].detectionMethod).toBe('external-file-change');
  });

  it('flags an existing tracked file that an agent appended to', async () => {
    const target = path.join(repo, 'tracked.ts');
    fs.writeFileSync(target, code(10, 'orig'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm tracked', { cwd: repo });

    fs.appendFileSync(target, code(25, 'agent'));

    await fire('tracked.ts');

    expect(events).toHaveLength(1);
    expect(events[0].detectionMethod).toBe('external-file-change');
    // numstat for an append is the number of added lines only
    expect(events[0].linesOfCode).toBe(25);
  });

  it('does not flag a pull/merge that moved HEAD under the file', async () => {
    const target = path.join(repo, 'tracked.ts');
    fs.writeFileSync(target, code(10, 'base'));
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm base', { cwd: repo });

    // Simulate "git operation" by rewriting the file to exactly match HEAD.
    fs.writeFileSync(target, code(10, 'base'));

    await fire('tracked.ts');

    expect(events).toHaveLength(0);
  });

  it('does not flag package-manager manifest rewrites', async () => {
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'x', version: '1.0.0' }, null, 2) + '\n',
    );
    execSync('git add -A', { cwd: repo });
    execSync('git commit -qm pkg', { cwd: repo });

    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { left: '*' } }, null, 2) +
        '\n',
    );

    await fire('package.json');

    expect(events).toHaveLength(0);
  });

  it('still flags files when the workspace is not a git repo', async () => {
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cv-bare-')));
    try {
      const vscode = require('vscode');
      vscode.workspace.workspaceFolders = [{ uri: { fsPath: bare }, name: 'bare' }];
      vscode.workspace.getWorkspaceFolder = () => ({ uri: { fsPath: bare }, name: 'bare' });

      const local: any[] = [];
      const t2 = makeTracker((e: unknown) => local.push(e));
      await t2.initialize();

      const first = path.join(bare, 'gen.ts');
      fs.writeFileSync(first, code(20, 'gen'));

      // First sight of a file in a non-git workspace only establishes a baseline.
      await (t2 as any).processFileChange({ fsPath: first, scheme: 'file' }, first);
      expect(local).toHaveLength(0);

      // A later growth of the same file is real agent output.
      fs.appendFileSync(first, code(15, 'more'));
      await (t2 as any).processFileChange({ fsPath: first, scheme: 'file' }, first);
      expect(local).toHaveLength(1);
      expect(local[0].detectionMethod).toBe('external-file-change');

      t2.dispose();
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------
  // Issue #47: files written by hand, never committed, then moved with `mv`.
  // Git has no record of them, so only CodeVibe's own fingerprint memory
  // can tell that the "new" file is really an old one in a new place.
  // ---------------------------------------------------------------------
  describe('moves of files Git never tracked (#47)', () => {
    /** Simulate the student saving a file they typed in the editor. */
    function saveInEditor(relativePath: string): void {
      const filePath = path.join(repo, relativePath);
      const text = fs.readFileSync(filePath, 'utf8');
      const save = mockSaveHandlers[mockSaveHandlers.length - 1];
      save({ uri: { fsPath: filePath, scheme: 'file' }, getText: () => text });
    }

    function moveFile(from: string, to: string): void {
      fs.mkdirSync(path.dirname(path.join(repo, to)), { recursive: true });
      fs.renameSync(path.join(repo, from), path.join(repo, to));
    }

    it('does not flag hand-written files moved with mv before any commit (exact #47 steps)', async () => {
      fs.mkdirSync(path.join(repo, 'templates'));
      fs.mkdirSync(path.join(repo, 'static'));
      fs.writeFileSync(path.join(repo, 'templates', 'script.js'), code(30, 'script'));
      fs.writeFileSync(path.join(repo, 'templates', 'style.css'), code(30, 'style'));
      saveInEditor(path.join('templates', 'script.js'));
      saveInEditor(path.join('templates', 'style.css'));

      // mv templates/style.css templates/script.js static/
      moveFile(path.join('templates', 'style.css'), path.join('static', 'style.css'));
      moveFile(path.join('templates', 'script.js'), path.join('static', 'script.js'));
      await fire(path.join('static', 'style.css'), true);
      await fire(path.join('static', 'script.js'), true);

      expect(events).toHaveLength(0);
    });

    it('control: the same move IS flagged if CodeVibe never saw the file (the old #47 behaviour)', async () => {
      fs.mkdirSync(path.join(repo, 'templates'));
      fs.writeFileSync(path.join(repo, 'templates', 'script.js'), code(30, 'script'));
      // No save event: CodeVibe has no memory of this file.

      moveFile(path.join('templates', 'script.js'), path.join('static', 'script.js'));
      await fire(path.join('static', 'script.js'), true);

      expect(events).toHaveLength(1);
    });

    it('still flags a moved file whose content changed after the move', async () => {
      fs.writeFileSync(path.join(repo, 'script.js'), code(10, 'script'));
      saveInEditor('script.js');

      moveFile('script.js', path.join('static', 'script.js'));
      fs.appendFileSync(path.join(repo, 'static', 'script.js'), code(20, 'extra'));
      await fire(path.join('static', 'script.js'), true);

      expect(events).toHaveLength(1);
    });

    it('still flags a copy, because the original file still exists', async () => {
      fs.writeFileSync(path.join(repo, 'script.js'), code(30, 'script'));
      saveInEditor('script.js');

      fs.mkdirSync(path.join(repo, 'static'));
      fs.copyFileSync(path.join(repo, 'script.js'), path.join(repo, 'static', 'script.js'));
      await fire(path.join('static', 'script.js'), true);

      expect(events).toHaveLength(1);
    });

    it('counts an agent-written file once, and not again when it is moved', async () => {
      fs.writeFileSync(path.join(repo, 'agent.js'), code(30, 'agent'));
      await fire('agent.js', true); // agent creates the file: counted as AI

      moveFile('agent.js', path.join('lib', 'agent.js'));
      await fire(path.join('lib', 'agent.js'), true); // only a move

      expect(events).toHaveLength(1);
    });

    it('recognises the move after a VS Code restart (memory rebuilt from tracked files)', async () => {
      const original = path.join(repo, 'templates', 'script.js');
      fs.mkdirSync(path.dirname(original));
      fs.writeFileSync(original, code(30, 'script'));

      // Fresh tracker = restarted editor with no in-memory fingerprints.
      // It only knows the file from the persisted baselines.
      tracker.dispose();
      tracker = makeTracker((e: unknown) => events.push(e));
      await tracker.initialize();
      (tracker as any).fileBaselines.set(original, 30);
      await (tracker as any).seedFingerprintsFromBaselines();

      moveFile(path.join('templates', 'script.js'), path.join('static', 'script.js'));
      await fire(path.join('static', 'script.js'), true);

      expect(events).toHaveLength(0);
    });
  });
});
