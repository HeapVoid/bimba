import fs from 'node:fs';
import path from 'node:path';

export function resolveStaticDir(value, cwd = process.cwd()) {
    if (!value) return null;
    const directory = path.resolve(cwd, value);
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
        throw new Error(`--static directory does not exist: ${value}`);
    }
    return directory;
}

function globToRegExp(pattern) {
    const normalized = String(pattern || '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    let source = '^';
    for (let i = 0; i < normalized.length; i++) {
        const char = normalized[i];
        if (char === '*') {
            if (normalized[i + 1] === '*') {
                source += '.*';
                i++;
            } else {
                source += '[^/]*';
            }
        } else if (char === '?') {
            source += '[^/]';
        } else if ('.+^${}()|[]\\'.includes(char)) {
            source += '\\' + char;
        } else {
            source += char;
        }
    }
    source += '$';
    return new RegExp(source);
}

export function createStaticMatcher(patterns = []) {
    const compiled = patterns
        .map(pattern => String(pattern || '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
        .map(pattern => ({ hasSlash: pattern.includes('/'), regex: globToRegExp(pattern) }));

    if (!compiled.length) return () => false;

    return (relPath) => {
        const normalized = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
        if (!normalized) return false;
        const segments = normalized.split('/');
        const base = segments[segments.length - 1];
        return compiled.some(({ hasSlash, regex }) =>
            hasSlash
                ? regex.test(normalized)
                : regex.test(base) || segments.some(segment => regex.test(segment))
        );
    };
}

export function listStaticFiles(directory, root = directory, result = [], isIgnored = () => false) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (isIgnored(rel)) continue;
        if (entry.isDirectory()) listStaticFiles(full, root, result, isIgnored);
        else if (entry.isFile()) result.push(rel);
    }
    return result;
}

function removeEmptyDirs(directory, stopAt) {
    if (directory === stopAt) return;
    if (fs.existsSync(directory) && fs.readdirSync(directory).length === 0) {
        fs.rmdirSync(directory);
        removeEmptyDirs(path.dirname(directory), stopAt);
    }
}

/**
 * Copy non-ignored files from staticDir into targetDir, removing stale files
 * inside targetDir that are neither declared in staticDir nor in preserveFiles.
 */
export function syncStaticDir(staticDir, targetDir, preserveFiles = new Set(), ignorePatterns = []) {
    const source = path.resolve(staticDir);
    const target = path.resolve(targetDir);
    if (source === target) {
        throw new Error('--static and --static-out cannot point to the same directory');
    }
    if (target.startsWith(source + path.sep)) {
        throw new Error('--static-out cannot be inside --static');
    }
    if (source.startsWith(target + path.sep)) {
        throw new Error('--static cannot be inside --static-out');
    }

    const isIgnored = createStaticMatcher(ignorePatterns);
    const files = listStaticFiles(source, source, [], isIgnored);
    const declared = new Set(files.map(rel => path.resolve(target, rel)));
    const preserved = new Set([...preserveFiles].map(file => path.resolve(file)));

    fs.mkdirSync(target, { recursive: true });
    for (const existing of listStaticFiles(target)) {
        const full = path.resolve(target, existing);
        if (declared.has(full) || preserved.has(full)) continue;
        fs.unlinkSync(full);
        removeEmptyDirs(path.dirname(full), target);
    }
    for (const rel of files) {
        const src = path.join(source, rel);
        const dest = path.join(target, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
    }
    return files;
}
