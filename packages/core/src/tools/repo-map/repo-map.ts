import { Project, SyntaxKind } from 'ts-morph';
import type { ParameterDeclaration, SourceFile } from 'ts-morph';
import { execFile } from 'node:child_process';
import { setImmediate as nextTick } from 'node:timers/promises';
import * as path from 'node:path';
import * as fs from 'node:fs';

const SKIP_DIRS = new Set([
    'node_modules', 'dist', '.turbo', '.git', 'coverage', '.pantheon',
]);

/** Default size of the map. Sent on every agent turn, so it is kept small. */
export const DEFAULT_REPO_MAP_MAX_TOKENS = 2000;

export interface RepoMapOptions {
    /**
     * Approximate token budget for the whole map (4 characters ≈ 1 token).
     * Default {@link DEFAULT_REPO_MAP_MAX_TOKENS}.
     */
    maxTokens?: number;
    /**
     * The user's request. Files whose path or exported symbols mention its words
     * are the first to get full symbol detail.
     */
    query?: string;
}

/**
 * Build a compact, AST-derived codebase map for a TypeScript/JavaScript project:
 * exported symbols (functions, classes, interfaces, type aliases, constants) per
 * file, for injection into an LLM system prompt.
 *
 * The map is held to a token budget. Files are ranked — words of the request,
 * uncommitted changes, recent commits, entry points; tests last — and the
 * highest-ranked get full symbol detail. The rest are listed by path, grouped by
 * directory, so the agent still knows they exist and can grep or read them.
 *
 * Parsed symbols are cached per file (by modification time and size), so a
 * rebuild re-parses only what changed. Parsing makes way for other work every few
 * milliseconds: the first map of a large project takes seconds, and the server has
 * other chats to serve meanwhile.
 *
 * Structural/navigational only - NOT semantic RAG.
 */
export async function buildRepoMap(projectRoot: string, options: RepoMapOptions = {}): Promise<string> {
    const maxTokens = Math.max(200, options.maxTokens ?? DEFAULT_REPO_MAP_MAX_TOKENS);
    const root = path.resolve(projectRoot);

    const sourceFiles = await findSourceFiles(root);

    if (sourceFiles.length === 0) {
        return '(No TypeScript/JavaScript source files found)';
    }

    const entries = await symbolsFor(root, sourceFiles);
    const ranked = await rank(root, entries, options.query ?? '');

    const header = (detailed: number) =>
        detailed === sourceFiles.length || detailed === ranked.filter((f) => f.symbols.length > 0).length
            ? `Codebase map (${sourceFiles.length} files):`
            : `Codebase map (${sourceFiles.length} files; exported symbols for the ${detailed} most relevant, ` +
              `paths only for the rest — use grep or read_file for details):`;

    // Everything fits: the complete map, as before.
    const allSections = ranked.filter((f) => f.symbols.length > 0).map(section);
    const complete = header(allSections.length) + '\n\n' + allSections.join('\n\n');
    if (tokens(complete) <= maxTokens) return complete;

    // Otherwise: reserve room for the path listing, then fill the rest with the
    // highest-ranked files' symbols.
    const fullListing = pathListing(ranked.map((f) => f.relPath));
    const reserve = Math.min(tokens(fullListing), Math.floor(maxTokens * 0.4));
    let remaining = maxTokens - tokens(header(0)) - reserve;

    const detailed: RankedFile[] = [];
    for (const file of ranked) {
        if (file.symbols.length === 0) continue;
        const cost = tokens(section(file)) + 1;
        if (cost > remaining) continue; // a smaller, lower-ranked file may still fit
        detailed.push(file);
        remaining -= cost;
    }

    const detailedPaths = new Set(detailed.map((f) => f.relPath));
    const rest = ranked.filter((f) => !detailedPaths.has(f.relPath)).map((f) => f.relPath);
    const listing = pathListing(rest, (remaining + reserve) * 4);

    const parts = [header(detailed.length), detailed.map(section).join('\n\n')];
    if (listing) parts.push('Other files:\n' + listing);
    return parts.filter(Boolean).join('\n\n');
}

// ─── Symbol extraction (cached) ───────────────────────────────────────────────

interface FileSymbols {
    relPath: string;
    symbols: string[];
}

interface CacheEntry {
    mtimeMs: number;
    size: number;
    symbols: string[];
}

/** Per project root: absolute file path → symbols parsed at a given mtime/size. */
const symbolCache = new Map<string, Map<string, CacheEntry>>();

/** Builds under way, by project root. A second one waits, and then finds the work done. */
const building = new Map<string, Promise<unknown>>();

async function symbolsFor(root: string, files: string[]): Promise<FileSymbols[]> {
    const previous = building.get(root) ?? Promise.resolve();
    const build = previous.catch(() => {}).then(() => parseSymbols(root, files));
    building.set(root, build);
    try {
        return await build;
    } finally {
        if (building.get(root) === build) building.delete(root);
    }
}

/** How long to parse before letting other work run. */
const SLICE_MS = 15;

/** Returns a function to await between pieces of work; it pauses whenever a slice is used up. */
function yielding(): () => Promise<void> {
    let sliceStart = performance.now();
    return async () => {
        if (performance.now() - sliceStart < SLICE_MS) return;
        await nextTick();
        sliceStart = performance.now();
    };
}

async function parseSymbols(root: string, files: string[]): Promise<FileSymbols[]> {
    const breathe = yielding();
    let cache = symbolCache.get(root);
    if (!cache) {
        cache = new Map();
        symbolCache.set(root, cache);
    }

    const stats = new Map<string, fs.Stats>();
    const stale: string[] = [];
    for (const file of files) {
        await breathe();
        let st: fs.Stats;
        try {
            // Not following symlinks: they may lead out of the project
            st = fs.lstatSync(file);
        } catch {
            continue;
        }
        if (!st.isFile()) continue;
        stats.set(file, st);
        const hit = cache.get(file);
        if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) stale.push(file);
    }

    if (stale.length > 0) {
        const project = new Project({
            useInMemoryFileSystem: false,
            skipAddingFilesFromTsConfig: true,
            skipFileDependencyResolution: true,
            compilerOptions: { allowJs: true, noEmit: true },
        });
        // Add every file before reading any: adding a file to a project whose
        // nodes have been read makes ts-morph redo work for the whole project,
        // which made interleaving add-then-read about ten times slower.
        const parsed = new Map<string, SourceFile>();
        for (const file of stale) {
            await breathe();
            try {
                parsed.set(file, project.addSourceFileAtPath(file));
            } catch {
                // Unreadable file: listed by path, without symbols
            }
        }
        for (const file of stale) {
            await breathe();
            let symbols: string[] = [];
            const sf = parsed.get(file);
            try {
                if (sf) symbols = extractSymbols(sf);
            } catch {
                // Unparseable file: listed by path, without symbols
            }
            const st = stats.get(file)!;
            cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, symbols });
        }
    }

    // Forget files that no longer exist
    for (const file of cache.keys()) {
        if (!stats.has(file)) cache.delete(file);
    }

    return files
        .filter((file) => stats.has(file))
        .map((file) => ({
            relPath: path.relative(root, file),
            symbols: cache!.get(file)?.symbols ?? [],
        }));
}

/**
 * A parameter on one line. Destructured parameters are written `{…}: Type`;
 * their full pattern spans lines and says little the type does not.
 */
function paramText(p: ParameterDeclaration): string {
    const typeText = p.getTypeNode()?.getText().replace(/\s+/g, ' ');
    const name = p.getNameNode().getKind() === SyntaxKind.ObjectBindingPattern
        ? '{…}'
        : p.getNameNode().getKind() === SyntaxKind.ArrayBindingPattern
            ? '[…]'
            : p.getName();
    return (p.isRestParameter() ? '...' : '') + name + (p.hasQuestionToken() ? '?' : '') + (typeText ? ': ' + typeText : '');
}

function extractSymbols(sf: SourceFile): string[] {
    const symbols: string[] = [];

    // Exported functions
    for (const fn of sf.getFunctions()) {
        if (!fn.isExported()) continue;
        const name = fn.getName() ?? '(anonymous)';
        const params = fn.getParameters().map(paramText).join(', ');
        const retType = fn.getReturnTypeNode()?.getText() ?? '';
        symbols.push(retType ? 'fn ' + name + '(' + params + '): ' + retType : 'fn ' + name + '(' + params + ')');
    }

    // Exported classes
    for (const cls of sf.getClasses()) {
        if (!cls.isExported()) continue;
        const name = cls.getName() ?? '(anonymous)';
        const methods = cls.getMethods()
            .filter((m) => m.getScope() !== 'private' && m.getScope() !== 'protected')
            .map((m) => m.getName() + '(' + m.getParameters().map((p) => p.getName()).join(', ') + ')');
        const methodStr = methods.length > 0 ? ' { ' + methods.slice(0, 6).join(', ') + ' }' : '';
        symbols.push('class ' + name + methodStr);
    }

    // Exported interfaces
    for (const iface of sf.getInterfaces()) {
        if (!iface.isExported()) continue;
        const props = iface.getProperties().slice(0, 8)
            .map((p) => p.getName() + (p.hasQuestionToken() ? '?' : '') + ': ' + (p.getTypeNode()?.getText() ?? 'unknown'))
            .join('; ');
        symbols.push('interface ' + iface.getName() + ' { ' + props + ' }');
    }

    // Exported type aliases
    for (const ta of sf.getTypeAliases()) {
        if (!ta.isExported()) continue;
        symbols.push('type ' + ta.getName());
    }

    // Exported variable declarations
    for (const vs of sf.getVariableStatements()) {
        if (!vs.isExported()) continue;
        for (const decl of vs.getDeclarations()) {
            const init = decl.getInitializer();
            if (init && init.getKind() === SyntaxKind.ArrowFunction) {
                symbols.push('const ' + decl.getName() + ' (arrow fn)');
            } else {
                symbols.push('const ' + decl.getName());
            }
        }
    }

    return symbols;
}

// ─── Ranking ──────────────────────────────────────────────────────────────────

interface RankedFile extends FileSymbols {
    score: number;
}

const STOPWORDS = new Set([
    'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'what', 'how', 'why', 'when',
    'where', 'which', 'who', 'are', 'was', 'were', 'can', 'could', 'should', 'would', 'will',
    'you', 'your', 'our', 'have', 'has', 'not', 'but', 'all', 'any', 'some', 'out', 'use',
    'using', 'make', 'add', 'fix', 'please', 'code', 'file', 'files', 'function', 'does',
    'there', 'here', 'them', 'they', 'then', 'than', 'also', 'just', 'like', 'want', 'need',
]);

const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const ENTRY_POINT = /(^|\/)(index|main|app|server|cli)\.[cm]?[jt]sx?$/;

function queryTerms(query: string): string[] {
    const words = query.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? [];
    return [...new Set(words.filter((w) => !STOPWORDS.has(w)))].slice(0, 20);
}

async function rank(root: string, files: FileSymbols[], query: string): Promise<RankedFile[]> {
    const terms = queryTerms(query);
    const { uncommitted, recent } = await gitActivity(root);

    const ranked = files.map((file) => {
        const p = file.relPath.toLowerCase();
        const symbolText = file.symbols.join(' ').toLowerCase();
        let score = 0;

        for (const term of terms) {
            if (p.includes(term)) score += 4;
            else if (symbolText.includes(term)) score += 2;
        }
        // Recency breaks ties between files the request does not mention; it must
        // not outweigh a file the request is about.
        if (uncommitted.has(file.relPath)) score += 2;
        const commitIndex = recent.get(file.relPath);
        if (commitIndex !== undefined) score += commitIndex < 5 ? 1.5 : 1;
        if (ENTRY_POINT.test(file.relPath)) score += 1;
        if (TEST_FILE.test(file.relPath)) score -= 3;

        return { ...file, score };
    });

    // Highest score first; ties keep directory order for a stable prompt
    return ranked.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
}

/** Output of a git command, or undefined when it fails: no repository, no git, too slow. */
function git(root: string, args: string[]): Promise<string | undefined> {
    return new Promise((resolve) => {
        execFile(
            'git', ['-c', 'core.quotePath=false', ...args],
            { cwd: root, encoding: 'utf-8', timeout: 5000, maxBuffer: 64 * 1024 * 1024 },
            (error, stdout) => resolve(error ? undefined : stdout),
        );
    });
}

/**
 * Files with uncommitted changes, and files touched by the last 20 commits (with
 * the index of the most recent commit that touched each). Paths relative to
 * `root`. Empty when `root` is not in a git repository.
 */
async function gitActivity(root: string): Promise<{ uncommitted: Set<string>; recent: Map<string, number> }> {
    const lines = (s = '') => s.split('\n').map((l) => l.trim()).filter(Boolean);
    const [changed, untracked, log = ''] = await Promise.all([
        git(root, ['diff', '--name-only', '--relative', 'HEAD']),
        git(root, ['ls-files', '--others', '--exclude-standard']),
        git(root, ['log', '-n', '20', '--name-only', '--relative', '--pretty=format:@@commit']),
    ]);
    const uncommitted = new Set([...lines(changed), ...lines(untracked)]);

    const recent = new Map<string, number>();
    let commit = -1;
    for (const line of log.split('\n')) {
        const l = line.trim();
        if (l === '@@commit') commit++;
        else if (l && !recent.has(l)) recent.set(l, commit);
    }

    return { uncommitted, recent };
}

// ─── Formatting ───────────────────────────────────────────────────────────────

function section(file: FileSymbols): string {
    return file.relPath + '\n  ' + file.symbols.join('\n  ');
}

/**
 * Paths grouped by directory, one line per directory, in the order the paths
 * are given (most relevant first). Stops at `maxChars`, noting what was left out.
 */
function pathListing(paths: string[], maxChars = Infinity): string {
    const groups = new Map<string, string[]>();
    for (const p of paths) {
        const dir = path.dirname(p);
        const list = groups.get(dir) ?? [];
        list.push(path.basename(p));
        groups.set(dir, list);
    }

    const out: string[] = [];
    let used = 0;
    let omittedFiles = 0;
    let omittedDirs = 0;
    // Room kept for the closing "… N more files" note
    const budget = maxChars - 80;
    for (const [dir, names] of groups) {
        const prefix = (dir === '.' ? './' : dir + '/') + ': ';
        // As many of the directory's files as fit, so one large directory is
        // shortened rather than dropped whole.
        let line = prefix;
        let shown = 0;
        for (const name of names) {
            const next = line + (shown > 0 ? ', ' : '') + name;
            const suffix = shown + 1 < names.length ? `, +${names.length - shown - 1} more` : '';
            if (used + next.length + suffix.length + 1 > budget) break;
            line = next;
            shown++;
        }
        if (shown === 0) {
            omittedFiles += names.length;
            omittedDirs++;
            continue;
        }
        if (shown < names.length) line += `, +${names.length - shown} more`;
        out.push(line);
        used += line.length + 1;
    }
    if (omittedFiles > 0) {
        out.push(`… ${omittedFiles} more files in ${omittedDirs} directories (list_directory to see them)`);
    }
    return out.join('\n');
}

function tokens(text: string): number {
    return Math.ceil(text.length / 4);
}

const SOURCE_FILE = /\.([cm]?[jt]s|[jt]sx)$/;
const DECLARATIONS = /\.d\.[cm]?ts$/;
const isSource = (name: string) => SOURCE_FILE.test(name) && !DECLARATIONS.test(name);

/**
 * Source files of the project. In a git repository those that git knows or would add, so
 * that build output and other ignored files do not crowd out the code.
 */
async function findSourceFiles(root: string): Promise<string[]> {
    const listed = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (listed === undefined) {
        const found: string[] = [];
        collectFiles(root, found);
        return found;
    }
    const files = [...new Set(listed.split('\0'))] // a file in a merge conflict is listed several times
        .filter((file) => isSource(file) && !file.split('/').some((part) => SKIP_DIRS.has(part)));
    return files.map((file) => path.join(root, file)).filter((file) => fs.existsSync(file));
}

function collectFiles(dir: string, out: string[]): void {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            collectFiles(fullPath, out);
        } else if (entry.isFile() && isSource(entry.name)) {
            out.push(fullPath);
        }
    }
}
