import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStaticMatcher, resolveStaticDir, syncStaticDir } from '../static-assets.js';
import { serve } from '../serve.js';

const bimbaBin = path.resolve(import.meta.dir, '../index.js');
const tempDirs = [];

function makeTempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimba-static-'));
	tempDirs.push(dir);
	return dir;
}

function writeFile(root, rel, content) {
	const full = path.join(root, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
	return full;
}

afterEach(() => {
	while (tempDirs.length) {
		fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

describe('static-assets helpers', () => {
	test('resolveStaticDir is optional and validates directory existence', () => {
		const root = makeTempDir();
		const staticDir = path.join(root, 'static');
		fs.mkdirSync(staticDir);

		expect(resolveStaticDir(undefined, root)).toBeNull();
		expect(resolveStaticDir('', root)).toBeNull();
		expect(resolveStaticDir('static', root)).toBe(staticDir);
		expect(() => resolveStaticDir('missing', root)).toThrow('--static directory does not exist');
	});

	test('syncStaticDir copies nested files, removes stale files, and preserves bundle outputs', () => {
		const root = makeTempDir();
		writeFile(root, 'static/index.html', '<html></html>');
		writeFile(root, 'static/fonts/a.woff2', 'font-a');
		writeFile(root, 'public/stale.txt', 'old');
		writeFile(root, 'public/old-dir/file.txt', 'old-nested');
		const jsBundle = writeFile(root, 'public/js/index.js', 'console.log(1)');

		const copied = syncStaticDir(path.join(root, 'static'), path.join(root, 'public'), new Set([jsBundle]));
		expect(copied.sort()).toEqual(['fonts/a.woff2', 'index.html']);
		expect(fs.readFileSync(path.join(root, 'public/index.html'), 'utf8')).toBe('<html></html>');
		expect(fs.readFileSync(path.join(root, 'public/fonts/a.woff2'), 'utf8')).toBe('font-a');
		expect(fs.readFileSync(jsBundle, 'utf8')).toBe('console.log(1)');
		expect(fs.existsSync(path.join(root, 'public/stale.txt'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'public/old-dir'))).toBe(false);
	});

	test('syncStaticDir rejects identical or nested source/target directories', () => {
		const root = makeTempDir();
		const dir = path.join(root, 'static');
		const nested = path.join(dir, 'out');
		fs.mkdirSync(nested, { recursive: true });

		expect(() => syncStaticDir(dir, dir)).toThrow('same directory');
		expect(() => syncStaticDir(dir, nested)).toThrow('cannot be inside --static');
		expect(() => syncStaticDir(nested, dir)).toThrow('cannot be inside --static-out');
	});

	test('createStaticMatcher and --static-ignore skip matching files and folders', () => {
		const matcher = createStaticMatcher(['.manifest.md', '.DS_Store', 'drafts/*']);
		expect(matcher('.manifest.md')).toBe(true);
		expect(matcher('fonts/.manifest.md')).toBe(true);
		expect(matcher('fonts/.DS_Store')).toBe(true);
		expect(matcher('drafts/note.txt')).toBe(true);
		expect(matcher('fonts/Prosto.woff2')).toBe(false);

		const root = makeTempDir();
		writeFile(root, 'static/index.html', '<html></html>');
		writeFile(root, 'static/.manifest.md', 'ignore-me');
		writeFile(root, 'static/fonts/.manifest.md', 'ignore-me-too');
		writeFile(root, 'static/fonts/Prosto.woff2', 'font');
		writeFile(root, 'static/drafts/a.txt', 'draft');
		writeFile(root, 'public/.manifest.md', 'stale-ignored');

		const copied = syncStaticDir(
			path.join(root, 'static'),
			path.join(root, 'public'),
			new Set(),
			['.manifest.md', 'drafts/*']
		);
		expect(copied.sort()).toEqual(['fonts/Prosto.woff2', 'index.html']);
		expect(fs.existsSync(path.join(root, 'public/.manifest.md'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'public/fonts/.manifest.md'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'public/drafts'))).toBe(false);
	});
});

describe('CLI --static and --static-out', () => {
	test('bundle without --static remains unchanged', () => {
		const root = makeTempDir();
		writeFile(root, 'bunfig.toml', 'preload = ["bimba-cli/plugin.js"]\n');
		writeFile(root, 'source/index.imba', 'console.log("hello")\n');

		const run = Bun.spawnSync(['bun', bimbaBin, 'source/index.imba', '--outdir', 'dist'], { cwd: root });
		expect(run.exitCode).toBe(0);
		expect(fs.existsSync(path.join(root, 'dist/index.js'))).toBe(true);
	});

	test('bundle copies --static into --static-out while preserving --outdir bundle', () => {
		const root = makeTempDir();
		writeFile(root, 'bunfig.toml', 'preload = ["bimba-cli/plugin.js"]\n');
		writeFile(root, 'source/index.imba', 'console.log("game")\n');
		writeFile(root, 'static/index.html', '<html><head></head><body>ok</body></html>');
		writeFile(root, 'static/translations/index.json', '{"en":{"ok":"ok"}}');
		writeFile(root, 'public/obsolete.txt', 'remove-me');

		const run = Bun.spawnSync(
			['bun', bimbaBin, 'source/index.imba', '--outdir', 'public/js', '--static', 'static', '--static-out', 'public'],
			{ cwd: root }
		);
		expect(run.exitCode).toBe(0);
		expect(fs.existsSync(path.join(root, 'public/js/index.js'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'public/index.html'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'public/translations/index.json'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'public/obsolete.txt'))).toBe(false);
	});

	test('bundle defaults --static-out to --outdir', () => {
		const root = makeTempDir();
		writeFile(root, 'bunfig.toml', 'preload = ["bimba-cli/plugin.js"]\n');
		writeFile(root, 'source/index.imba', 'console.log("flat")\n');
		writeFile(root, 'static/favicon.ico', 'ico');

		const run = Bun.spawnSync(
			['bun', bimbaBin, 'source/index.imba', '--outdir', 'dist', '--static', 'static'],
			{ cwd: root }
		);
		expect(run.exitCode).toBe(0);
		expect(fs.existsSync(path.join(root, 'dist/index.js'))).toBe(true);
		expect(fs.readFileSync(path.join(root, 'dist/favicon.ico'), 'utf8')).toBe('ico');
	});

	test('rejects invalid flag combinations', () => {
		const root = makeTempDir();
		writeFile(root, 'source/index.imba', 'console.log(1)\n');

		const noStatic = Bun.spawnSync(
			['bun', bimbaBin, 'source/index.imba', '--outdir', 'dist', '--static-out', 'public'],
			{ cwd: root }
		);
		expect(noStatic.exitCode).toBe(1);

		const serveWithOut = Bun.spawnSync(
			['bun', bimbaBin, 'source/index.imba', '--serve', '--static-out', 'public'],
			{ cwd: root }
		);
		expect(serveWithOut.exitCode).toBe(1);

		const ignoreWithoutStatic = Bun.spawnSync(
			['bun', bimbaBin, 'source/index.imba', '--outdir', 'dist', '--static-ignore', '.manifest.md'],
			{ cwd: root }
		);
		expect(ignoreWithoutStatic.exitCode).toBe(1);
	});

	test('CLI supports repeatable --static-ignore during bundle', () => {
		const root = makeTempDir();
		writeFile(root, 'bunfig.toml', 'preload = ["bimba-cli/plugin.js"]\n');
		writeFile(root, 'source/index.imba', 'console.log("ok")\n');
		writeFile(root, 'static/index.html', '<html></html>');
		writeFile(root, 'static/.manifest.md', 'secret');
		writeFile(root, 'static/fonts/.DS_Store', 'junk');
		writeFile(root, 'static/fonts/a.woff2', 'font');

		const run = Bun.spawnSync(
			[
				'bun', bimbaBin, 'source/index.imba',
				'--outdir', 'public/js', '--static', 'static', '--static-out', 'public',
				'--static-ignore', '.manifest.md', '--static-ignore', '.DS_Store',
			],
			{ cwd: root }
		);
		expect(run.exitCode).toBe(0);
		expect(fs.existsSync(path.join(root, 'public/fonts/a.woff2'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'public/.manifest.md'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'public/fonts/.DS_Store'))).toBe(false);
	});

	test('serve serves --static directly without copying and auto-selects static/index.html', async () => {
		const root = makeTempDir();
		const previous = process.cwd();
		writeFile(root, 'source/index.imba', 'console.log("serve")\n');
		writeFile(root, 'static/index.html', '<!doctype html><html><head></head><body>hi</body></html>');
		writeFile(root, 'static/.manifest.md', 'hidden');
		writeFile(root, 'static/fonts/test.txt', 'font-bytes');

		process.chdir(root);
		const server = serve('source/index.imba', {
			port: 0,
			hostname: '127.0.0.1',
			static: path.join(root, 'static'),
			staticIgnore: ['.manifest.md'],
		});
		try {
			const base = `http://127.0.0.1:${server.port}`;
			const html = await fetch(base + '/');
			expect(html.status).toBe(200);
			expect(await html.text()).toContain('<body>hi</body>');

			const font = await fetch(base + '/fonts/test.txt');
			expect(font.status).toBe(200);
			expect(await font.text()).toBe('font-bytes');

			const ignored = await fetch(base + '/.manifest.md');
			expect(ignored.status).toBe(404);

			const missing = await fetch(base + '/missing.txt');
			expect(missing.status).toBe(404);
			expect(fs.existsSync(path.join(root, 'public'))).toBe(false);
		} finally {
			server.stop(true);
			process.chdir(previous);
		}
	});
});
