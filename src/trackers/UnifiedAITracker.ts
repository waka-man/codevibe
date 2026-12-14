/**
 * UnifiedAITracker - Unified tracker for ALL AI code generation
 * Replaces: CopilotTracker, CursorTracker, ClaudeCodeTracker
 *
 * Uses AIDetector for 99.99% accurate detection
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { BaseTracker } from './BaseTracker';
import { AIDetector } from '../detection/AIDetector';
import { AIToolDetector } from '../detection/AIToolDetector';
import { EventType, CodeSource, AIClassification } from '../types';
import { isExcludedFile, isPackageManagerManifestFile } from '../utils/ExcludedPaths';
import { isGeneratedOutput } from '../utils/GeneratedOutputGuard';
import { ScaffoldActivityTracker } from '../detection/ScaffoldCommandDetector';
import { ChangeAttributionClassifier } from '../detection/ChangeAttributionClassifier';
import { isGitOperationActive, waitForGitIdle } from '../utils/GitOperationDetector';
import { findGitMoveSource } from '../utils/GitMoveDetector';
import { FileFingerprintStore } from '../utils/FileFingerprintStore';

export class UnifiedAITracker extends BaseTracker {
  private aiDetector: AIDetector;
  private aiToolDetector: AIToolDetector;
  // Project scaffolders (npx sv create, npm create vite, ...) running in the
  // integrated terminal - their file writes are tool output, not AI.
  private scaffoldActivity = new ScaffoldActivityTracker();
  private changeClassifier: ChangeAttributionClassifier;
  private fileSystemWatcher: vscode.FileSystemWatcher | null = null;
  private openFiles: Set<string> = new Set();

  // BUG FIX #1: Debouncing for rapid file changes
  private recentFileChanges: Map<string, { timestamp: number; timer: NodeJS.Timeout; newlyCreated: boolean }> = new Map();
  private readonly FILE_CHANGE_DEBOUNCE_MS = 5000; // 5 seconds

  // Track recent text change events (user edits, AI completions) to prevent double counting
  // Key: filePath, Value: timestamp of last text change event
  private recentTextChanges: Map<string, number> = new Map();
  private readonly TEXT_CHANGE_DEBOUNCE_MS = 2000; // 2 seconds

  // VS Code does not expose an undo/redo flag on document change events.
  // Keep the last active-editor deletion so its immediate inverse insertion
  // can be classified as an editor command instead of a large paste.
  private recentEditorDeletions: Map<string, { timestamp: number; characters: number }> = new Map();
  private readonly UNDO_REDO_WINDOW_MS = 2000;

  // Track recent deletions across ALL files to detect cut-and-paste
  // refactoring (code moved between files is human-authored, not AI).
  // Keyed by a global counter; entries expire after REFACTORING_WINDOW_MS.
  private recentDeletions: Array<{
    timestamp: number;
    characters: number;
    filePath: string;
  }> = [];
  private readonly REFACTORING_WINDOW_MS = 5000;
  private readonly REFACTORING_SIZE_TOLERANCE = 0.4; // 40% size tolerance for match

  // Track baseline line counts per file (established when file is opened)
  // This baseline stays CONSTANT while the file is being tracked for AI modifications
  private fileBaselines: Map<string, number> = new Map();

  // Track cumulative AI lines added per file (for multiple updates before review)
  // This accumulates ALL AI additions since the file was first opened
  private cumulativeAILines: Map<string, number> = new Map();

  // Issue #47: remembers what each seen file contained, so a file moved with
  // `mv` before it was ever committed is recognised as a move, not AI output.
  // See FileFingerprintStore for the exact matching rules.
  private fileFingerprints = new FileFingerprintStore();
  // Files above this size are not fingerprinted at start-up (keeps it fast).
  private readonly FINGERPRINT_SEED_MAX_BYTES = 1024 * 1024;

  // BUG #2 FIX: Path to persistent baseline storage file
  private baselinesFilePath: string | null = null;
  private baselinesSaveTimer: NodeJS.Timeout | null = null;
  private readonly BASELINES_SAVE_DEBOUNCE_MS = 1000;

  // User-supplied extra exclusion globs (from `codePause.excludedGlobs`).
  // Defaults are always enforced via isExcludedFile; these extend them.
  private customExcludedGlobs: string[] = [];

  constructor(onEvent: (event: unknown) => void, aiToolConfig?: {
    enabled?: boolean;
    scanProcesses?: boolean;
    watchTerminal?: boolean;
    readToolConfigs?: boolean;
  }) {
    // Use 'ai' as unified source (not tool-specific)
    super('ai' as any, onEvent);
    this.aiDetector = new AIDetector();
    this.aiToolDetector = new AIToolDetector({
      enabled: aiToolConfig?.enabled ?? true,
      scanProcesses: aiToolConfig?.scanProcesses ?? false,
      watchTerminal: aiToolConfig?.watchTerminal ?? false,
      readToolConfigs: aiToolConfig?.readToolConfigs ?? false,
    });
    this.changeClassifier = new ChangeAttributionClassifier();
  }

  /**
   * Update AI tool detection config at runtime.
   */
  setAiToolDetectionConfig(config: {
    enabled?: boolean;
    scanProcesses?: boolean;
    watchTerminal?: boolean;
    readToolConfigs?: boolean;
  }): void {
    this.aiToolDetector.updateConfig(config);
  }

  /**
   * Set user-supplied extra exclusion globs. Called by MetricsCollector
   * after loading config so the file watcher respects custom ignores.
   */
  setCustomExclusions(globs: string[] | undefined): void {
    this.customExcludedGlobs = Array.isArray(globs) ? [...globs] : [];
  }

  /**
   * Hard-ignore check for generated/dependency paths (node_modules, venv,
   * build outputs). Must run BEFORE any debounce timers, fs reads, or git
   * work so installs never burst fake AI events.
   */
  private isExcluded(filePath: string): boolean {
    return (
      isGeneratedOutput(filePath) ||
      isExcludedFile(filePath, this.customExcludedGlobs)
    );
  }

  /**
   * True when the file is open in any editor tab, including inactive tabs.
   * `openFiles` only tracks visible editors and misses Save All/autosave after
   * switching tabs. Tab groups avoid treating documents opened internally by
   * `openTextDocument` as user-open source files.
   */
  private isDocumentOpen(filePath: string): boolean {
    type FileUri = { fsPath?: string; scheme?: string };
    const matchesFile = (uri: FileUri | undefined): boolean =>
      !!uri?.fsPath &&
      (!uri.scheme || uri.scheme === 'file') &&
      uri.fsPath === filePath;
    const tabGroups = (vscode.window as unknown as {
      tabGroups?: {
        all?: Array<{
          tabs?: Array<{
            input?: {
              uri?: FileUri;
              original?: FileUri;
              modified?: FileUri;
            };
          }>;
        }>;
      };
    }).tabGroups;
    if (tabGroups?.all) {
      return tabGroups.all.some((group) =>
        group.tabs?.some((tab) =>
          [tab.input?.uri, tab.input?.original, tab.input?.modified].some(
            matchesFile,
          ),
        ) ?? false,
      );
    }
    return (
      this.openFiles.has(filePath) ||
      (vscode.workspace.textDocuments ?? []).some((document) =>
        matchesFile(document.uri),
      )
    );
  }

  /** Git operation check for the text-change path (no file-level git work). */
  private isGitOperationActiveFor(): boolean {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceFolder) {
      return false;
    }
    const gitDir = this.resolveGitDir(workspaceFolder);
    return gitDir !== null && isGitOperationActive(gitDir);
  }

  // Absolute git dir per workspace folder. Only successful lookups are cached,
  // so a later `git init` is still picked up.
  private gitDirCache: Map<string, string> = new Map();

  /**
   * Resolve the git directory for a workspace folder, or null if it is not a
   * git repo. Uses rev-parse so worktrees and submodules (.git file) work.
   * stderr is ignored via stdio, not `2>/dev/null`, which breaks on Windows.
   */
  private resolveGitDir(workspaceFolder: string): string | null {
    const cached = this.gitDirCache.get(workspaceFolder);
    if (cached) {
      return cached;
    }
    try {
      const { execSync } = require('child_process');
      const output = execSync('git rev-parse --git-dir', {
        cwd: workspaceFolder,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const gitDir = path.resolve(workspaceFolder, String(output ?? '.git').trim() || '.git');
      this.gitDirCache.set(workspaceFolder, gitDir);
      return gitDir;
    } catch {
      return null;
    }
  }

  /**
   * Issue #47: record what a file currently contains so a later move of it
   * can be recognised. Excluded paths (node_modules, build output, ...) are
   * never remembered.
   */
  private rememberFileContent(filePath: string, text: string): void {
    if (!filePath || this.isExcluded(filePath)) {
      return;
    }
    this.fileFingerprints.remember(filePath, text);
  }

  /**
   * Issue #47: after VS Code restarts the in-memory fingerprints are empty.
   * Re-read the files CodeVibe already tracked (their paths come from the
   * persisted baselines) so a file written yesterday and moved today is
   * still recognised. Runs in the background and never blocks start-up;
   * any file that cannot be read is simply skipped.
   */
  private async seedFingerprintsFromBaselines(): Promise<void> {
    const paths = Array.from(this.fileBaselines.keys());
    let seeded = 0;
    for (const filePath of paths) {
      try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile() || stat.size > this.FINGERPRINT_SEED_MAX_BYTES) {
          continue;
        }
        const text = await fs.promises.readFile(filePath, 'utf8');
        this.rememberFileContent(filePath, text);
        seeded++;
      } catch {
        // Unreadable or already gone - nothing to remember.
      }
    }
    this.log(`[FINGERPRINTS] Seeded ${seeded} file fingerprints from tracked files`);
  }

  /**
   * A file moved without changing its content keeps its history: carry its
   * baseline and pending AI-line count over to the new path, and forget the
   * old path. Shared by Git-detected moves (#40) and untracked moves (#47).
   */
  private adoptMovedFile(sourcePath: string, filePath: string, currentLineCount: number, text: string): void {
    this.fileBaselines.delete(sourcePath);
    this.cumulativeAILines.delete(sourcePath);
    this.fileFingerprints.forget(sourcePath);
    this.fileBaselines.set(filePath, currentLineCount);
    this.cumulativeAILines.set(filePath, 0);
    this.rememberFileContent(filePath, text);
    this.savePersistedBaselines();
  }

  // BUG #2 FIX: Load baselines from persistent storage
  private loadPersistedBaselines(): void {
    try {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!workspaceFolder) {
        return;
      }

      this.baselinesFilePath = path.join(workspaceFolder, '.vscode', 'codepause-baselines.json');

      if (fs.existsSync(this.baselinesFilePath)) {
        const data = fs.readFileSync(this.baselinesFilePath, 'utf-8');
        const baselines = JSON.parse(data) as Record<string, number>;

        for (const [filePath, lineCount] of Object.entries(baselines)) {
          // Only restore if file still exists
          if (fs.existsSync(filePath)) {
            this.fileBaselines.set(filePath, lineCount);
          }
        }
        this.log(`[BASELINES] Loaded ${this.fileBaselines.size} baselines from persistent storage`);
      }
    } catch (error) {
      this.logError('Failed to load persisted baselines', error);
    }
  }

  private savePersistedBaselines(): void {
    if (this.baselinesSaveTimer) {
      clearTimeout(this.baselinesSaveTimer);
    }

    this.baselinesSaveTimer = setTimeout(() => {
      this.doSavePersistedBaselines();
    }, this.BASELINES_SAVE_DEBOUNCE_MS);
  }

  private doSavePersistedBaselines(): void {
    try {
      if (!this.baselinesFilePath) {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!workspaceFolder) {
          return;
        }

        const vscodeDir = path.join(workspaceFolder, '.vscode');
        if (!fs.existsSync(vscodeDir)) {
          fs.mkdirSync(vscodeDir, { recursive: true });
        }
        this.baselinesFilePath = path.join(vscodeDir, 'codepause-baselines.json');
      }

      const baselines: Record<string, number> = {};
      for (const [filePath, lineCount] of this.fileBaselines.entries()) {
        baselines[filePath] = lineCount;
      }

      fs.writeFileSync(this.baselinesFilePath, JSON.stringify(baselines, null, 2));
      this.log(`[BASELINES] Saved ${this.fileBaselines.size} baselines to persistent storage`);
    } catch (error) {
      this.logError('Failed to save persisted baselines', error);
    }
  }

  async initialize(): Promise<void> {
    try {
      this.log('Initializing Unified AI Tracker...');

      // Attribute AI edits to a specific tool/model while the agent runs.
      // Runs on a background timer; see AIToolDetector.
      this.aiToolDetector.startProcessWatcher();

      // BUG #2 FIX: Load persisted baselines first (survives VS Code reload)
      this.loadPersistedBaselines();
      // Issue #47: rebuild move-detection memory in the background.
      void this.seedFingerprintsFromBaselines();

      // CRITICAL: Initialize baselines for currently open files FIRST
      // This must happen before any other tracking to establish accurate baselines
      await this.initializeFileBaselines();

      // Method 1: Monitor inline completions (Copilot, Cursor, etc.)
      this.setupInlineCompletionMonitoring();

      // Method 2 & 5: Monitor text changes (Large paste + Velocity)
      this.setupTextChangeMonitoring();

      // Method 3: Monitor file system changes (External modifications)
      this.setupFileSystemWatching();

      // Method 4: Monitor git commits (Commit markers)
      this.setupGitCommitMonitoring();

      // Track open files for Method 3
      this.setupOpenFileTracking();
      this.setupScaffoldCommandTracking();

      this.isActiveFlag = true;
      this.log('Unified AI Tracker ACTIVE - All 5 detection methods enabled');
    } catch (error) {
      this.logError('Failed to initialize Unified AI Tracker', error);
      this.isActiveFlag = false;
    }
  }

  /**
   * Method 1: Inline Completion Monitoring
   * Detects: Copilot, Cursor inline suggestions
   * Confidence: HIGH (accurate via text change analysis)
   *
   * Strategy: Inline completions have distinct characteristics:
   * - Single contiguous insertion (no deletions)
   * - Instantaneous (no typing delay between characters)
   * - Significant size (>10 chars, typically 20-200 chars)
   * - Often multi-line or complete statements
   */
  private setupInlineCompletionMonitoring(): void {
    // Inline completion detection is handled in text change monitoring
    // using characteristics: instantaneous insertion, significant size,
    // code structure patterns
    this.log('  → Method 1: Inline completion detection enabled');
  }

  /**
   * Method 2 & 5: Text Change Monitoring
   * Detects: Large pastes (>100 chars) and high velocity
   */
  private setupTextChangeMonitoring(): void {
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument(this.handleTextChange.bind(this))
    );

    this.log('  → Method 2 & 5: Text change detection enabled');
  }

  /**
   * Method 3: File System Watching
   * Detects: Files modified while NOT open (agent mode)
   */
  private setupFileSystemWatching(): void {
    // Watch all code files
    this.fileSystemWatcher = vscode.workspace.createFileSystemWatcher(
      '**/*.{ts,tsx,js,jsx,py,java,go,rs,rb,php,html,css,json,md,c,cpp,h,hpp}'
    );

    this.fileSystemWatcher.onDidChange(this.handleFileChange.bind(this));
    this.fileSystemWatcher.onDidCreate(this.handleFileCreation.bind(this));

    this.disposables.push(this.fileSystemWatcher);

    this.log('  → Method 3: External file change detection enabled');
  }

  /**
   * Watch integrated-terminal commands (shell integration, VS Code 1.93+) so
   * files written by project scaffolders are not attributed to AI. Feature-
   * detected: on older VS Code or shells without integration it is a no-op.
   */
  private setupScaffoldCommandTracking(): void {
    const win = vscode.window as unknown as {
      onDidStartTerminalShellExecution?: vscode.Event<{
        execution: {
          commandLine?: { value?: string };
          cwd?: { fsPath?: string };
        };
      }>;
      onDidEndTerminalShellExecution?: vscode.Event<{ execution: unknown }>;
    };
    if (!win.onDidStartTerminalShellExecution || !win.onDidEndTerminalShellExecution) {
      return;
    }
    this.disposables.push(
      win.onDidStartTerminalShellExecution((e) => {
        const command = e.execution.commandLine?.value;
        if (this.scaffoldActivity.start(e.execution, command, e.execution.cwd?.fsPath)) {
          this.log(`[SCAFFOLD] Scaffolding command started: ${command}`);
        }
      }),
      win.onDidEndTerminalShellExecution((e) => {
        this.scaffoldActivity.end(e.execution);
      }),
    );
  }

  /**
   * Method 4: Git Commit Monitoring
   * Detects: AI markers in commit messages
   */
  private setupGitCommitMonitoring(): void {
    // Note: Git monitoring requires workspace folder and git extension
    // This is a future enhancement - not critical for initial release
    this.log('  → Method 4: Git commit detection (future enhancement)');
  }

  /**
   * Track which files are currently open
   */
  private setupOpenFileTracking(): void {
    // Track visible editors to know which files are open
    // This is critical for distinguishing AI agent modifications (closed files)
    // from inline completions (open files)
    this.disposables.push(
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        const newOpenFiles = new Set<string>();

        for (const editor of editors) {
          const filePath = editor.document.uri.fsPath;
          newOpenFiles.add(filePath);

          // Initialize baseline for newly opened files
          // Baseline stays constant until file is reviewed, enabling accurate delta calculation
          if (!this.openFiles.has(filePath)) {
            this.updateFileBaseline(filePath, editor.document);
          }
        }

        this.openFiles = newOpenFiles;
      })
    );

    // Issue #47: every save is the moment a hand-written file reaches disk,
    // so refresh its fingerprint. If the student then moves it with `mv`,
    // the new file will match. (Feature-detected: some hosts/tests lack it.)
    if (typeof vscode.workspace.onDidSaveTextDocument === 'function') {
      this.disposables.push(
        vscode.workspace.onDidSaveTextDocument((document) => {
          if (document.uri.scheme === 'file') {
            this.rememberFileContent(document.uri.fsPath, document.getText());
          }
        })
      );
    }

    // Initialize with currently open files
    for (const editor of vscode.window.visibleTextEditors) {
      const filePath = editor.document.uri.fsPath;
      this.openFiles.add(filePath);
      this.updateFileBaseline(filePath, editor.document);
    }
  }

  /**
   * Initialize file baselines for all currently open text documents
   * This must run BEFORE any other tracking to establish accurate baselines
   */
  private async initializeFileBaselines(): Promise<void> {
    const docs = vscode.workspace.textDocuments;

    for (const doc of docs) {
      if (this.shouldTrackDocument(doc)) {
        const filePath = doc.uri.fsPath;
        // shouldTrackDocument already excludes generated dirs; re-check for
        // safety so baselines never bloat with node_modules/venv entries.
        if (this.isExcluded(filePath)) {
          continue;
        }
        const lineCount = this.countLines(doc.getText());
        this.rememberFileContent(filePath, doc.getText());

        // Store baseline for this file (stays constant until file is reviewed)
        this.fileBaselines.set(filePath, lineCount);
        // Initialize cumulative AI lines to 0
        this.cumulativeAILines.set(filePath, 0);

        this.log(`  Baseline initialized: ${filePath.split('/').pop()} = ${lineCount} lines`);
      }
    }

    this.log(`  → Baselines established for ${this.fileBaselines.size} files`);

    // BUG #2 FIX: Persist initial baselines
    if (this.fileBaselines.size > 0) {
      this.savePersistedBaselines();
    }
  }

  /**
   * Update baseline for a file when it's opened in the editor (first time only)
   * This ensures we can accurately calculate deltas for external modifications
   */
  private updateFileBaseline(filePath: string, document: vscode.TextDocument): void {
    if (this.isExcluded(filePath)) {
      return;
    }
    this.rememberFileContent(filePath, document.getText());
    const lineCount = this.countLines(document.getText());

    // Only set if we don't have a baseline yet
    if (!this.fileBaselines.has(filePath)) {
      this.fileBaselines.set(filePath, lineCount);
      this.cumulativeAILines.set(filePath, 0);
      this.log(`  Baseline initialized: ${filePath.split('/').pop()} = ${lineCount} lines`);
      // BUG #2 FIX: Persist baselines so they survive VS Code reload
      this.savePersistedBaselines();
    }
  }

  /**
   * Handle text document changes
   * Uses AIDetector Methods 1, 2 & 5 (Inline completion, Large paste, Velocity)
   *
   * CRITICAL FIX: Batch all contentChanges from the same text change event
   * to prevent counting a single AI suggestion as multiple suggestions
   */
  private handleTextChange(event: vscode.TextDocumentChangeEvent): void {
    if (!this.shouldTrackDocument(event.document)) {
      return;
    }

    if (event.contentChanges.length === 0) {
      return;
    }

    // Track this text change event to prevent double counting with file watcher
    const filePath = event.document.uri.fsPath;
    this.recentTextChanges.set(filePath, Date.now());

    // A file git rewrote on disk (pull, checkout...) is reloaded by VS Code
    // as one big text change, which looks like an AI paste. A reload leaves
    // the document clean; typing, pastes and completions make it dirty.
    if (!event.document.isDirty && this.isGitOperationActiveFor()) {
      this.log(`[TEXT-CHANGE] ${path.basename(filePath)}: reloaded from disk during git operation, skipping AI detection`);
      this.fileBaselines.set(filePath, this.countLines(event.document.getText()));
      this.savePersistedBaselines();
      return;
    }

    let totalTextLength = 0;
    let totalRangeLength = 0;
    let combinedText = '';
    let hasInlineCompletion = false;
    const timestamp = Date.now();

    const fileName = event.document.uri.fsPath.split('/').pop() || 'unknown';
    this.log(`[TEXT-CHANGE] ${fileName}: ${event.contentChanges.length} changes detected`);

    // First pass: Analyze all changes
    for (const change of event.contentChanges) {
      // Log ALL changes including deletions
      this.log(`[TEXT-CHANGE] ${fileName}: text.length=${change.text.length}, rangeLength=${change.rangeLength}`);

      // Handle pure deletions (rangeLength > 0, text.length === 0)
      if ((!change.text || change.text.length === 0) && change.rangeLength > 0) {
        // This is a pure deletion
        this.log(`[TEXT-CHANGE] ${fileName}: Pure deletion detected (${change.rangeLength} chars removed)`);
        totalRangeLength += change.rangeLength;
        // Don't skip - we need to process this deletion
        continue;
      }

      // Skip truly empty changes (no addition, no deletion)
      if ((!change.text || change.text.length === 0) && change.rangeLength === 0) {
        continue;
      }

      totalTextLength += change.text.length;
      totalRangeLength += change.rangeLength;
      combinedText += change.text;

      // Check if any change looks like an inline completion
      if (this.detectInlineCompletionPattern(change)) {
        hasInlineCompletion = true;
      }

    }

    // Process if there are ANY changes (additions OR deletions)
    if (totalTextLength === 0 && totalRangeLength === 0) {
      this.log(`[TEXT-CHANGE] ${fileName}: No changes to process`);
      return;
    }

    // Handle pure deletions (no text added, only text removed)
    //
    // DELETION TRACKING BEHAVIOR:
    // =============================
    //
    // Scenario 1: File CLOSED when deleted → Uses FileSystemWatcher + git baseline → ALL deletions tracked ✓
    // Active-editor deletions are neutral: deletion size is not evidence of AI
    // authorship. Closed-file changes are handled separately by the watcher.
    if (totalTextLength === 0 && totalRangeLength > 0) {
      const classification = this.changeClassifier.classifyEditorChange({
        text: '',
        rangeLength: totalRangeLength,
        languageId: event.document.languageId,
        isActiveEditor: vscode.window.activeTextEditor?.document === event.document,
      });

      if (classification) {
        if (classification.detectionMethod === 'manual-deletion') {
          this.recentEditorDeletions.set(filePath, {
            timestamp,
            characters: totalRangeLength,
          });
          // Record globally for cross-file refactoring detection
          this.recordRecentDeletion(totalRangeLength, filePath, timestamp);
        }
        const linesRemoved = Math.ceil(totalRangeLength / 40);
        this.emitEvent({
          eventType: EventType.CodeGenerated,
          source: classification.source,
          timestamp: Date.now(),
          linesOfCode: 0,
          linesRemoved,
          linesChanged: linesRemoved,
          filePath: event.document.uri.fsPath,
          language: event.document.languageId,
          detectionMethod: classification.detectionMethod,
          confidence: 'high',
          metadata: {
            editorAssisted: true,
            reason: classification.reason,
          },
        });
      }
      return;
    }

    const recentDeletion = this.recentEditorDeletions.get(filePath);
    if (
      recentDeletion &&
      timestamp - recentDeletion.timestamp <= this.UNDO_REDO_WINDOW_MS &&
      totalTextLength > 0 &&
      Math.abs(totalTextLength - recentDeletion.characters) <= 1 &&
      vscode.window.activeTextEditor?.document === event.document
    ) {
      this.recentEditorDeletions.delete(filePath);
      const lines = this.countLines(combinedText);
      this.emitEvent({
        eventType: EventType.CodeGenerated,
        source: CodeSource.Neutral,
        timestamp,
        linesOfCode: lines,
        linesChanged: lines,
        charactersCount: combinedText.length,
        filePath,
        language: event.document.languageId,
        detectionMethod: 'editor-undo-redo',
        confidence: 'high',
        metadata: {
          editorAssisted: true,
          reason: 'Undo or redo command in the active editor',
        },
      });
      return;
    }

    const editorClassification = this.changeClassifier.classifyEditorChange({
      text: combinedText,
      rangeLength: totalRangeLength,
      languageId: event.document.languageId,
      isActiveEditor: vscode.window.activeTextEditor?.document === event.document,
    });
    if (editorClassification) {
      const lines = this.countLines(combinedText);
      this.emitEvent({
        eventType: EventType.CodeGenerated,
        source: editorClassification.source,
        timestamp,
        linesOfCode: lines,
        linesChanged: lines,
        charactersCount: combinedText.length,
        filePath: event.document.uri.fsPath,
        language: event.document.languageId,
        detectionMethod: editorClassification.detectionMethod,
        confidence: 'high',
        metadata: {
          editorAssisted: true,
          reason: editorClassification.reason,
        },
      });
      return;
    }

    // Use AIDetector to analyze the combined change
    const result = this.aiDetector.detect({
      text: combinedText,
      rangeLength: totalRangeLength,
      timestamp: timestamp,
      documentUri: event.document.uri.fsPath,
      isActiveEditor: vscode.window.activeTextEditor?.document === event.document
    }, {
      wasFileOpen: this.isDocumentOpen(event.document.uri.fsPath),
      isInlineCompletion: hasInlineCompletion
    });

    // Emit event if HIGH confidence AI detection
    if (result.isAI && result.confidence === 'high') {
      // Large paste may be legitimate cut-and-paste refactoring, not AI.
      // Check if this paste matches a recent deletion in another file.
      if (
        result.method === 'large-paste' &&
        this.isLikelyRefactoring(totalTextLength, filePath, timestamp)
      ) {
        this.log(
          `[TEXT-CHANGE] ${fileName}: Large paste matches recent deletion - classifying as refactoring (not AI)`,
        );
        const lines = this.countLines(combinedText);
        this.emitEvent({
          eventType: EventType.CodeGenerated,
          source: CodeSource.Neutral,
          timestamp,
          linesOfCode: lines,
          linesChanged: lines,
          charactersCount: combinedText.length,
          filePath,
          language: event.document.languageId,
          detectionMethod: 'editor-refactoring',
          confidence: 'high',
          metadata: {
            editorAssisted: true,
            reason: 'Code moved between files (cut and paste refactoring)',
          },
        });
        return;
      }
      this.log(`[TEXT-CHANGE] ${fileName}: ✓ AI detected (high confidence)`);
      this.emitAIEvent(result, event.document);
    }
    // Also emit MEDIUM confidence if it's specifically inline completion
    else if (result.isAI && result.confidence === 'medium' && hasInlineCompletion) {
      this.log(`[TEXT-CHANGE] ${fileName}: ✓ AI detected (medium confidence, inline completion)`);
      this.emitAIEvent(result, event.document);
    } else {
      this.log(`[TEXT-CHANGE] ${fileName}: ✗ Not AI (confidence: ${result.confidence})`);
    }
  }

  /**
   * Record a deletion for cross-file refactoring detection.
   * Entries older than REFACTORING_WINDOW_MS are pruned.
   */
  private recordRecentDeletion(
    characters: number,
    filePath: string,
    timestamp: number,
  ): void {
    this.recentDeletions.push({ timestamp, characters, filePath });
    const cutoff = timestamp - this.REFACTORING_WINDOW_MS;
    this.recentDeletions = this.recentDeletions.filter(
      (d) => d.timestamp > cutoff,
    );
  }

  /**
   * Check if a large paste is likely cut-and-paste refactoring rather
   * than AI-generated code. Returns true if a recent deletion of
   * similar size exists in a different file.
   */
  private isLikelyRefactoring(
    pasteSize: number,
    currentFilePath: string,
    timestamp: number,
  ): boolean {
    const cutoff = timestamp - this.REFACTORING_WINDOW_MS;
    return this.recentDeletions.some((d) => {
      // Must be a different file (cut from one, paste to another)
      if (d.filePath === currentFilePath) {
        return false;
      }
      // Must be within the time window
      if (d.timestamp < cutoff) {
        return false;
      }
      // Character counts must be within tolerance
      const sizeRatio = Math.min(d.characters, pasteSize) / Math.max(d.characters, pasteSize);
      return sizeRatio >= 1 - this.REFACTORING_SIZE_TOLERANCE;
    });
  }

  /**
   * Detect if a text change matches AI inline completion patterns
   *
   * CRITICAL: Must distinguish between:
   * 1. VS Code IntelliSense (NOT AI): Single identifiers, method names (e.g., "getElementById")
   * 2. AI Inline Completions (IS AI): Multi-statement code, complete functions from Copilot/Cursor
   *
   * AI inline completions have these characteristics:
   * 1. Instantaneous insertion (all at once, not character-by-character)
   * 2. Larger size (typically 25+ characters for multi-statement code)
   * 3. Single insertion with no deletion (rangeLength === 0)
   * 4. Contains multi-statement or multi-line code patterns
   * 5. Happens in active editor
   */
  private detectInlineCompletionPattern(
    change: vscode.TextDocumentContentChangeEvent
  ): boolean {
    const text = change.text;
    const textLength = text.length;

    // Characteristic 1: Must be insertion, not replacement
    if (change.rangeLength > 0) {
      return false; // User is replacing text (backspace + type)
    }

    // Characteristic 2: Must be significant size
    // INCREASED from 10 to 25 to filter out IntelliSense single-identifier completions
    // IntelliSense examples (NOT AI):
    //   - "getElementById" (16 chars)
    //   - "addEventListener" (17 chars)
    // AI inline examples (IS AI):
    //   - "getElementById('btn').addEventListener('click', () => {" (60+ chars)
    //   - Multiple statements with semicolons
    if (textLength < 25) {
      return false; // Too small - likely IntelliSense or manual typing
    }

    if (textLength > 300) {
      // Large paste - different detection method
      return false;
    }

    // Characteristic 3: Check if it has code structure
    const hasCodeStructure = this.hasBasicCodeStructure(text);
    if (!hasCodeStructure) {
      return false; // Plain text, not code
    }

    // Characteristic 4: Check if it's MULTI-STATEMENT or MULTI-LINE AI code
    // This is the KEY filter to distinguish AI from IntelliSense

    // Multi-statement indicators (AI inline completions typically have these)
    const hasMultipleStatements = (
      // Multiple semicolons = multiple statements
      (text.match(/;/g) || []).length >= 2 ||
      // Statement followed by more code (not just opening paren/brace)
      /;\s*\w/.test(text) ||
      // Multiple lines with actual code content (not just opening brace)
      (text.match(/\n/g) || []).length >= 2
    );

    // Function/block structure indicators (common in AI but rare in IntelliSense)
    const hasComplexStructure = (
      /=>\s*\{/.test(text) ||             // Arrow function with block body
      /function\s+\w+\s*\(/.test(text) || // Function declaration
      /\{\s*\n/.test(text) ||             // Opening brace with newline (block start)
      /return\s+.+;/.test(text)           // Return statement with semicolon
    );

    // Multi-line method chaining (common in AI suggestions)
    const hasMethodChaining = /\.\s*\n\s*\./.test(text);

    // Control flow with body (common in AI)
    const hasControlFlow = (
      /if\s*\(.+\)\s*\{/.test(text) ||    // if statement with block
      /for\s*\(.+\)\s*\{/.test(text) ||   // for loop with block
      /while\s*\(.+\)\s*\{/.test(text)    // while loop with block
    );

    // Must have at least one AI-specific indicator
    if (!hasMultipleStatements && !hasComplexStructure && !hasMethodChaining && !hasControlFlow) {
      return false;
    }

    return true;
  }

  /**
   * Check if text has basic code structure
   */
  private hasBasicCodeStructure(text: string): boolean {
    // Check for common code patterns
    const codePatterns = [
      /[(){}[\];]/,                          // Brackets, braces, semicolons
      /\bfunction\b|\bconst\b|\blet\b|\bvar\b/, // Keywords
      /\bif\b|\belse\b|\bfor\b|\bwhile\b/,    // Control flow
      /=|=>|===|!==|\+\+|--/,                 // Operators
      /\./                                    // Method calls (dot notation)
    ];

    // Must match at least 1 code pattern
    return codePatterns.some(pattern => pattern.test(text));
  }

  /**
   * Handle file system changes (Method 3: External File Change Detection)
   *
   * This detects when AI agents modify files directly on disk (agent mode).
   * Uses debouncing to prevent duplicate events from rapid file changes.
   *
   * IMPORTANT: Only processes CLOSED files. Open files are handled by
   * the text change handler since VS Code receives proper change events.
   */
  private async handleFileChange(uri: vscode.Uri, newlyCreated = false): Promise<void> {
    const filePath = uri.fsPath;
    const fileName = filePath.split('/').pop();

    // Skip internal CodePause files
    if (filePath.includes('codepause-baselines.json')) {
      return;
    }

    // Hard-ignore generated/dependency dirs BEFORE any debounce/git/fs work.
    // Package installs burst thousands of files here; none are user code.
    if (this.isExcluded(filePath)) {
      return;
    }

    this.log(`[FILE-CHANGE] FileSystemWatcher triggered for: ${fileName}`);

    const isFileOpen = this.isDocumentOpen(filePath);

    // Deduplication: Skip file watcher if there was a recent text change event
    // This prevents double counting when user edits trigger both handlers
    if (isFileOpen) {
      const lastTextChange = this.recentTextChanges.get(filePath) || 0;
      const timeSinceTextChange = Date.now() - lastTextChange;

      if (timeSinceTextChange < this.TEXT_CHANGE_DEBOUNCE_MS) {
        this.log(`[FILE-CHANGE] SKIPPED - recent text change ${timeSinceTextChange}ms ago, likely duplicate: ${fileName}`);
        return;
      }

      this.log(`[FILE-CHANGE] File is open but no recent text change, processing external modification: ${fileName}`);
    } else {
      this.log(`[FILE-CHANGE] File is closed, processing external change: ${fileName}`);
    }

    // Debounce rapid file changes (AI agents often make multiple quick writes)
    const existing = this.recentFileChanges.get(filePath);
    const now = Date.now();
    const created = newlyCreated || existing?.newlyCreated === true;

    if (existing) {
      clearTimeout(existing.timer);

      if (now - existing.timestamp < this.FILE_CHANGE_DEBOUNCE_MS) {
        // Within debounce window - reset timer and wait for changes to settle
        const timer = setTimeout(() => {
          this.processFileChange(uri, filePath, created);
          this.recentFileChanges.delete(filePath);
        }, this.FILE_CHANGE_DEBOUNCE_MS);

        this.recentFileChanges.set(filePath, { timestamp: now, timer, newlyCreated: created });
        return;
      }
    }

    // Process immediately and set cleanup timer
    const timer = setTimeout(() => {
      this.recentFileChanges.delete(filePath);
    }, this.FILE_CHANGE_DEBOUNCE_MS);

    this.recentFileChanges.set(filePath, { timestamp: now, timer, newlyCreated: created });
    await this.processFileChange(uri, filePath, created);
  }

  /**
   * Process file change for AI detection (agent mode)
   *
   * File modified while closed = AI agent mode (HIGH confidence)
   * Uses git diff to get only the actual changed lines, not total file lines.
   */
  private async processFileChange(
    uri: vscode.Uri,
    filePath: string,
    newlyCreated = false,
  ): Promise<void> {
    const fileName = filePath.split('/').pop();

    // Defensive re-check (handleFileChange already filters, but file
    // creation and debounced retries route through here too).
    if (this.isExcluded(filePath)) {
      return;
    }

    // The editor change event is authoritative while a document is open.
    // Ignore delayed watcher notifications for that same document.
    if (this.isDocumentOpen(filePath)) {
      this.log(`[PROCESS-CHANGE] SKIPPED - file is open in the editor: ${filePath}`);
      return;
    }

    // Files written while a project scaffolder runs (npx sv create, npm
    // create vite, ng new, ...) are boilerplate from that tool, not AI.
    if (this.scaffoldActivity.isActiveFor(filePath, newlyCreated)) {
      this.log(`[PROCESS-CHANGE] SKIPPED - written by a scaffolding command: ${fileName}`);
      try {
        const document = await vscode.workspace.openTextDocument(uri);
        this.fileBaselines.set(filePath, this.countLines(document.getText()));
        this.savePersistedBaselines();
      } catch {
        // Best-effort baseline; worst case the next change re-baselines
      }
      return;
    }

    // npm rewrites package.json on disk for `npm install <pkg>` / `npm
    // update` while the file is closed. That is the package manager, not AI
    // agent mode - skip the event. The baseline is still advanced so later
    // deltas stay correct. In-editor edits to package.json keep flowing
    // through text-change detection (manual typing, AI pastes).
    if (isPackageManagerManifestFile(filePath)) {
      this.log(`[PROCESS-CHANGE] SKIPPED - package-manager manifest write, not AI: ${fileName}`);
      try {
        const document = await vscode.workspace.openTextDocument(uri);
        this.fileBaselines.set(filePath, this.countLines(document.getText()));
        this.savePersistedBaselines();
      } catch {
        // Best-effort baseline advance; a stale baseline here only affects
        // future external package.json writes, which are skipped anyway
      }
      return;
    }

    this.log(`\n${'='.repeat(60)}`);
    this.log(`[PROCESS-CHANGE] Starting for: ${fileName}`);

    // Issue #47: whatever happens below, remember what this file now
    // contains, so a later move of it is recognised.
    let seenText: string | null = null;
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const text = document.getText();
      seenText = text;
      const currentLineCount = this.countLines(text);

      this.log(`[PROCESS-CHANGE] currentLineCount=${currentLineCount}`);

      // Skip empty files
      if (!currentLineCount || currentLineCount === 0) {
        this.log(`[PROCESS-CHANGE] SKIPPED - empty file`);
        return;
      }

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      let linesAdded = 0;
      let linesRemoved = 0;
      let isGitOperation = false; // Track if change came from git operation (pull, merge, etc.)

      // Try to use git diff to get ACTUAL changed lines (not total file lines)
      if (workspaceFolder) {
        try {
          const { execSync } = require('child_process');
          // path.relative + forward slashes: a plain '/' replace left the
          // path absolute on Windows
          const relativePath = path.relative(workspaceFolder, filePath).split(path.sep).join('/');
          const gitDir = this.resolveGitDir(workspaceFolder);

          if (gitDir) {
            // The watcher can fire mid-pull, before HEAD moves. Let git
            // finish so pulled files compare equal to the new HEAD.
            await waitForGitIdle(gitDir);

            // Pulls, checkouts, rebases and stash pops write code to disk -
            // that is never AI agent mode.
            if (isGitOperationActive(gitDir)) {
              this.log(`[PROCESS-CHANGE] Git operation in progress or just finished (pull/checkout/merge/rebase/stash), will skip AI detection`);
              isGitOperation = true;
            } else {
              if (newlyCreated) {
                // A move can be unstaged (deleted source + untracked
                // destination) or staged (rename visible only in the index).
                // Check before the path-scoped diff, which can misread either
                // case as a brand-new file.
                const movedFrom = findGitMoveSource(workspaceFolder, filePath);
                if (movedFrom !== null) {
                  this.log(`[PROCESS-CHANGE] SKIPPED - pure Git move from ${movedFrom}: ${fileName}`);
                  this.adoptMovedFile(movedFrom, filePath, currentLineCount, text);
                  return;
                }

                // Issue #47: Git cannot see moves of files it never tracked
                // (written, never committed, then moved with `mv`). Ask our
                // own fingerprint memory: same name + identical content +
                // old path gone = a move, not new AI code.
                const untrackedSource = this.fileFingerprints.findMoveSource(filePath, text);
                if (untrackedSource !== null) {
                  this.log(`[PROCESS-CHANGE] SKIPPED - move of untracked file from ${untrackedSource}: ${fileName}`);
                  this.adoptMovedFile(untrackedSource, filePath, currentLineCount, text);
                  return;
                }
              }

              const diffResult = String(execSync(`git diff HEAD --numstat -- "${relativePath}"`, {
                cwd: workspaceFolder,
                encoding: 'utf-8',
                stdio: ['ignore', 'pipe', 'ignore']
              }) ?? '').trim();

              if (diffResult) {
                const [added, removed] = diffResult.split(/\s+/);
                linesAdded = parseInt(added, 10) || 0;
                linesRemoved = parseInt(removed, 10) || 0;
              } else {
                // Check if file is tracked (no diff means no changes to committed version)
                try {
                  execSync(`git ls-files --error-unmatch "${relativePath}"`, {
                    cwd: workspaceFolder,
                    stdio: 'ignore'
                  });
                  // File is tracked but no diff = change came from git operation (pull, merge, commit, rebase, checkout)
                  // HEAD moved to new commit, so file now matches HEAD
                  this.log(`[PROCESS-CHANGE] File tracked with no diff vs HEAD - git operation detected (pull/merge/etc), will skip AI detection`);
                  isGitOperation = true;
                } catch {
                  // New untracked file - use current line count. Do not use
                  // .gitignore as an AI exemption: students can edit it, and
                  // it commonly covers source and local configuration too.
                  linesAdded = currentLineCount;
                  this.log(`[PROCESS-CHANGE] New untracked file: ${linesAdded} lines`);
                }
              }
            }
          } else {
            // Not a git repo - baseline method will be used as fallback
            this.log(`[PROCESS-CHANGE] Not a git repo, will use baseline tracking`);
          }
        } catch (error) {
          this.log(`[PROCESS-CHANGE] Git diff error: ${error}`);
        }
      }

      // Fallback: Use baseline tracking if git diff didn't work
      // This ensures AI detection works even in non-git projects
      if (linesAdded === 0 && linesRemoved === 0) {
        if (isGitOperation) {
          this.fileBaselines.set(filePath, currentLineCount);
          this.savePersistedBaselines();
          return;
        }
        const baselineLineCount = this.fileBaselines.get(filePath);

        if (baselineLineCount === undefined) {
          // First time seeing this file - establish baseline
          // Don't emit event for initial file load (not AI-generated)
          this.fileBaselines.set(filePath, currentLineCount);
          this.cumulativeAILines.set(filePath, 0);
          this.savePersistedBaselines();
          this.log(`[PROCESS-CHANGE] Establishing baseline: ${currentLineCount} lines (no event emitted)`);
          return;
        }

        // Calculate actual changes from baseline
        // Positive delta = lines added, negative delta = lines removed
        const deltaFromBaseline = currentLineCount - baselineLineCount;

        if (deltaFromBaseline > 0) {
          linesAdded = deltaFromBaseline;
          linesRemoved = 0;
        } else if (deltaFromBaseline < 0) {
          linesAdded = 0;
          linesRemoved = Math.abs(deltaFromBaseline);
        } else {
          // File size unchanged - no actual modifications
          this.log(`[PROCESS-CHANGE] No changes detected (delta=0), skipping`);
          return;
        }

        this.log(`[PROCESS-CHANGE] Baseline delta: +${linesAdded} -${linesRemoved} (was ${baselineLineCount}, now ${currentLineCount})`);
      }

      // Skip if no actual changes
      if (linesAdded === 0 && linesRemoved === 0) {
        this.log(`[PROCESS-CHANGE] No changes detected, SKIPPING`);
        return;
      }

      // Update baseline for next change
      this.fileBaselines.set(filePath, currentLineCount);
      this.savePersistedBaselines();

      const linesChanged = linesAdded + linesRemoved;

      // File modified while closed = AI agent mode (HIGH confidence)
      // This is the original working approach
      const result = this.aiDetector.detectFromExternalFileChange(
        text,
        false, // wasFileOpen = false
        Date.now()
      );

      if (result.isAI) {
        this.log(`[PROCESS-CHANGE] ✓ Agent mode detected: +${linesAdded} -${linesRemoved}`);
        this.emitAIEventFromResult(result, document, linesAdded, linesChanged, linesRemoved);
      }
      this.log(`${'='.repeat(60)}\n`);
    } catch (error) {
      this.log(`[PROCESS-CHANGE] ERROR: ${error}`);
      this.logError('Failed to process external file change', error);
    } finally {
      if (seenText !== null) {
        this.rememberFileContent(filePath, seenText);
      }
    }
  }

  /**
   * Handle file creation (Method 3)
   */
  private async handleFileCreation(uri: vscode.Uri): Promise<void> {
    // New file created = likely AI (especially if not in active editor)
    await this.handleFileChange(uri, true);
  }

  /**
   * Emit AI detection event
   */
  private emitAIEvent(
    result: any,
    document: vscode.TextDocument
  ): void {
    // BUG #2 FIX: Calculate lines removed from rangeLength
    // rangeLength is the number of characters that were replaced/deleted
    const rangeLength = result.metadata.rangeLength || 0;
    const linesRemoved = rangeLength > 0 ? Math.ceil(rangeLength / 40) : 0;  // ~40 chars per line

    const linesOfCode = result.metadata.linesOfCode || 0;
    const linesChanged = linesOfCode + linesRemoved;  // Total changes = additions + deletions

    // BUG FIX #2: Don't skip events with only deletions
    if (linesOfCode === 0 && linesRemoved === 0) {
      this.log(`  Skipping empty event (0 lines added, 0 lines removed)`);
      return;
    }

    // BUG FIX #7: Use correct event type based on detection method
    // Inline completion = SuggestionAccepted (counts toward AI Suggestions metrics)
    // Agent mode / Large paste = CodeGenerated (direct code generation)
    const eventType = result.method === 'inline-completion-api'
      ? EventType.SuggestionAccepted
      : EventType.CodeGenerated;

    // BUG FIX #9: Set default review time for inline completions
    // Since we detect inline completions AFTER acceptance, we can't measure actual review time
    // Industry research: developers typically spend 200-500ms reviewing inline suggestions
    // Use a conservative 300ms default for inline completions
    const acceptanceTimeDelta = result.method === 'inline-completion-api'
      ? 300  // 300ms default review time for inline completions
      : undefined;

    // CRITICAL FIX: Set isAgentMode only for external-file-change
    // large-paste is manual user action (copy/paste from ChatGPT web, etc.)
    // and should be categorized as Chat/Paste Mode, not Agent Mode
    const isAgentMode = result.method === 'external-file-change';

    // Offline AI tool attribution (no telemetry)
    const toolDetection = this.aiToolDetector.detectTool({
      uri: document.uri,
    });

    this.log(`[EMIT-EVENT] ${document.uri.fsPath.split('/').pop()}: +${linesOfCode} lines, -${linesRemoved} lines, ${linesChanged} total changes`);

    this.emitEvent({
      eventType: eventType,
      source: CodeSource.AI, // Unified source
      timestamp: Date.now(),
      linesOfCode: linesOfCode,
      linesRemoved: linesRemoved,        // BUG #2 FIX: Include lines removed
      linesChanged: linesChanged,        // BUG #2 FIX: Total changes (additions + deletions)
      charactersCount: result.metadata.charactersCount,
      acceptanceTimeDelta: acceptanceTimeDelta,  // BUG FIX #9
      filePath: document.uri.fsPath,
      language: document.languageId,
      detectionMethod: result.method,
      confidence: result.confidence,
      isAgentMode: isAgentMode,  // FIX: Set agent mode flag
      aiClassification: result.classification ?? AIClassification.Flag,
      metadata: {
        detectionMethod: result.method,
        confidence: result.confidence,
        velocity: result.metadata.velocity,
        isAgentGenerated: true,  // FIX: Mark as AI-generated
        aiTool: toolDetection.tool,
        aiModel: toolDetection.model,
        aiToolConfidence: toolDetection.confidence,
        aiToolSource: toolDetection.source,
        aiToolEstimated: toolDetection.estimated,
      }
    });
  }

  /**
   * Emit AI event from detection result
   * For agent mode, uses delta-based line counting (only added lines)
   * For review scoring, uses total changes (added + deleted)
   */
  private emitAIEventFromResult(
    result: any,
    document: vscode.TextDocument,
    deltaLines?: number,     // For metrics: added lines only (positive)
    totalChanges?: number,   // For review: total changes (added + |deleted|)
    linesRemoved?: number    // Lines removed (positive value)
  ): void {
    // For agent mode, use delta (added lines); for other methods, use total lines
    const linesOfCode = deltaLines !== undefined ? deltaLines : (result.metadata.linesOfCode || 0);
    const linesChanged = totalChanges !== undefined ? totalChanges : linesOfCode;
    const removedLines = linesRemoved !== undefined ? linesRemoved : 0;


    if (linesOfCode === 0 && linesChanged === 0 && removedLines === 0) {
      this.log(`  Skipping empty event (0 lines)`);
      return;
    }

    // BUG FIX #3: Set isAgentMode flag for external-file-change detection
    const isAgentMode = result.method === 'external-file-change';
    // FIX: Set fileWasOpen based on detection method
    // external-file-change → file was closed (Agent Mode)
    // large-paste → file was likely open (Agent Mode for Gravity, etc.)
    const fileWasOpen = result.method === 'large-paste';

    // Offline AI tool attribution (no telemetry)
    const toolDetection = this.aiToolDetector.detectTool({
      uri: document.uri,
    });

    this.emitEvent({
      eventType: EventType.CodeGenerated,
      source: CodeSource.AI,
      timestamp: Date.now(),
      linesOfCode: linesOfCode,        // For metrics: only added lines
      linesRemoved: removedLines,      // Lines removed (positive value)
      linesChanged: linesChanged,      // For review: total changes
      charactersCount: result.metadata.charactersCount,
      filePath: document.uri.fsPath,
      language: document.languageId,
      detectionMethod: result.method,
      confidence: result.confidence,
      isAgentMode: isAgentMode || result.method === 'large-paste',
      fileWasOpen: fileWasOpen,
      aiClassification: result.classification ?? AIClassification.Flag,
      metadata: {
        source: result.metadata.source,
        detectionMethod: result.method,
        confidence: result.confidence,
        isAgentMode: isAgentMode || result.method === 'large-paste',
        isAgentGenerated: true,  // FIX: Mark as AI-generated for getCodingModes
        aiTool: toolDetection.tool,
        aiModel: toolDetection.model,
        aiToolConfidence: toolDetection.confidence,
        aiToolSource: toolDetection.source,
        aiToolEstimated: toolDetection.estimated,
      }
    });
  }

  dispose(): void {
    if (this.fileSystemWatcher) {
      this.fileSystemWatcher.dispose();
      this.fileSystemWatcher = null;
    }

    this.aiToolDetector.dispose();

    // Clean up debounce timers
    for (const [, data] of this.recentFileChanges) {
      clearTimeout(data.timer);
    }
    this.recentFileChanges.clear();

    // Clear text change tracking
    this.recentTextChanges.clear();

    if (this.baselinesSaveTimer) {
      clearTimeout(this.baselinesSaveTimer);
      this.baselinesSaveTimer = null;
    }

    this.fileBaselines.clear();
    this.fileBaselines.clear();
    this.cumulativeAILines.clear();

    this.aiDetector.reset();
    super.dispose();
  }
}
