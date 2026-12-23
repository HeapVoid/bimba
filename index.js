#!/usr/bin/env bun

import { parseArgs } from "util";
import { imbaPlugin, createImbaPlugin, stats, cache, setTarget } from './plugin.js'
import { IMBA_RUNTIME_DEFINES, theme } from './utils.js';
import fs from 'fs'
import path from 'path';
import { pathToFileURL } from 'node:url';
import { rmSync } from "node:fs";
import { serve } from './serve.js';
import { resolveStaticDir, syncStaticDir } from './static-assets.js';
import { checkImbaTypes, collectImbaFiles, startDevTypecheckServer, typecheckSession } from './typecheck.js';
import { FrontendProject } from './frontend-project.js';
import { startFrontendDevelopment } from './frontend-development.js';


let flags = {}
let entrypoint = ''
let entrypoints = []

try {
    const { values, positionals } = parseArgs({
        args: Bun.argv.slice(2),
        options: {
            watch: { type: 'boolean' },
            outdir: { type: 'string' },
            help: { type: 'boolean' },
            clearcache: { type: 'boolean' },
            minify: { type: 'boolean' },
            splitting: { type: 'boolean' },
            'auto-tags': { type: 'boolean' },
            target: { type: 'string' },
            external: { type: 'string', multiple: true },
            sourcemap: { type: 'string' },
            serve: { type: 'boolean' },
            port: { type: 'string' },
            html: { type: 'string' },
            static: { type: 'string' },
            'static-out': { type: 'string' },
            'static-ignore': { type: 'string', multiple: true },
            'spa-fallback': { type: 'string' },
            typecheck: { type: 'boolean' },
            tscheck: { type: 'boolean' },
            'typecheck-session': { type: 'string' },
            session: { type: 'string' },
            'session-owner': { type: 'string' },
            'session-idle': { type: 'string' },
            wait: { type: 'boolean' },
            check: { type: 'boolean' },
            'frontend-check': { type: 'boolean' },
            frontend: { type: 'boolean' },
            force: { type: 'boolean' },
        },
        allowNegative: true,
        strict: true,
        allowPositionals: true,
    });
    flags = values;
    entrypoints = positionals;
    entrypoint = positionals[0] || '';
}
catch (error) {
    if (error instanceof Error)
        console.log(error.message);
    else
        console.log("Could not resolve CLI arguments. Read help to know them: " + theme.flags('--entry file.imba'));
    process.exit(1);
}

function ensureBunfigPreload() {
    const bunfigPath = path.join(process.cwd(), 'bunfig.toml');
    const preloadLine = 'preload = ["bimba-cli/plugin.js"]';

    if (!fs.existsSync(bunfigPath)) {
        fs.writeFileSync(bunfigPath, preloadLine + '\n');
        console.log(theme.action("note: ") + theme.filename("bunfig.toml was not found, so bimba created it."));
        console.log(theme.action("      ") + `Added ${theme.flags(preloadLine)} to preload the Imba plugin.`);
        return;
    }

    const content = fs.readFileSync(bunfigPath, 'utf8');
    if (content.includes(preloadLine)) return;

    console.log(theme.action("note: ") + theme.filename("bunfig.toml already exists, so bimba did not edit it automatically."));
    console.log(theme.action("      ") + `Add ${theme.flags(preloadLine)} manually if you want Bun to preload the plugin.`);
}

// help: more on bun building params here: https://bun.sh/docs/bundler
if(flags.help) {
    console.log("");
    console.log("Bimba requeres an .imba file and a folder where to put compiled .js files.");
    console.log("For example like this: "+theme.filedir('bimba file.imba --outdir public'));
    console.log("");
    console.log("   "+theme.flags('--outdir <folder>')+"                     Compile imba files to the specified folder");
    console.log("   "+theme.flags('--no-minify')+"                           Disable minification for compiled .js files");
    console.log("   --splitting                              Split dynamic imports into lazy chunks");
    console.log("   --auto-tags                              Link lazy tag dependencies (package.json bimba.tags)");
    console.log("   "+theme.flags('--sourcemap <inline|external|none>')+"    How should sourcemap files be included in the .js");
    console.log("   "+theme.flags('--target <browser|node>')+"               Target platform for both Imba compiler and Bun bundler");
    console.log("   "+theme.flags('--external <package>')+"                Exclude package from bundle (repeatable, e.g. --external ws --external node-pty)");
    console.log("   "+theme.flags('--watch')+"                               Watch for changes in the entrypoint folder");
    console.log("   "+theme.flags('--clearcache')+"                          Clear cache on exit, works only when in watch mode");
    console.log("   "+theme.flags('--typecheck')+"                           Check TypeScript diagnostics in .imba files");
    console.log("   "+theme.flags('--tscheck')+"                             Alias for --typecheck");
    console.log("   --typecheck-session <start|warm|status|stop> Manage an opt-in named worker session");
    console.log("   --session <name>                         Select a started session (or BIMBA_TYPECHECK_SESSION)");
    console.log("   --session-owner <pid>                    End the session when its host process exits");
    console.log("   --session-idle <ms>                      Idle limit at session start (default: 600000)");
    console.log("   --wait                                   Wait for requested session warmup diagnostics");
    console.log("   "+theme.flags('--check')+"                               Use Bun's native type checker during bundling (Bun 1.4.3+)");
    console.log("");
    console.log("Frontend verification:");
    console.log("   --frontend-check                         Reuse the exact frontend snapshot or check missing types");
    console.log("   --force                                  Ignore cached compilation and diagnostic coverage");
    console.log("   --frontend                               Check types in the background after saves in serve mode");
    console.log("Dev server (HMR):");
    console.log("   "+theme.flags('--serve')+"                               Start dev server with Hot Module Replacement");
    console.log("   "+theme.flags('--port <number>')+"                       Port for the dev server (default: 5200)");
    console.log("   "+theme.flags('--html <path>')+"                         Custom HTML file path (auto-detected if omitted)");
    console.log("   "+theme.flags('--static <folder>')+"                     Optional static assets dir (served directly in --serve, copied on bundle)");
    console.log("   "+theme.flags('--static-out <folder>')+"                 Target dir for copied static files in bundle mode (default: --outdir)");
    console.log("   "+theme.flags('--static-ignore <pattern>')+"             Exclude matching static files or folders (repeatable, e.g. .manifest.md)");
    console.log("   "+theme.flags('--spa-fallback <module>')+"               Module exporting a synchronous SPA path predicate");
    console.log("");
    process.exit(0);
}


let frontendProject = flags.frontend;
let projectOptions = {};
try { projectOptions = JSON.parse(fs.readFileSync('package.json', 'utf8')).bimba || {}; } catch (error) {
    if (flags['auto-tags'] && error.code !== 'ENOENT') { console.error('Cannot read package.json: ' + error.message); process.exit(1); }
}
frontendProject ||= projectOptions.frontend === true;
let tagOptions = null;
if (flags['auto-tags']) {
    if (flags.serve || flags.watch || flags.typecheck || flags.tscheck || flags.check || flags['frontend-check'] || flags.target && flags.target !== 'browser' || flags.sourcemap && flags.sourcemap !== 'none') {
        console.error('--auto-tags supports browser bundle mode without --watch, --serve, type checking modes or source maps.');
        process.exit(1);
    }
    tagOptions = projectOptions.tags ?? {roots:[fs.existsSync('src') ? 'src' : path.dirname(entrypoint)]};
    if (!tagOptions || typeof tagOptions !== 'object' || Array.isArray(tagOptions)) {
        console.error('package.json bimba.tags must be an object with source roots.');
        process.exit(1);
    }
}
if (flags.force) process.env.BIMBA_FORCE = '1';
if (flags.session !== undefined) process.env.BIMBA_TYPECHECK_SESSION = flags.session;

if (flags['typecheck-session']) {
    try {
        if (flags.serve || flags.typecheck || flags.tscheck || flags['frontend-check'] || flags.check || flags.outdir || flags.watch) {
            throw new Error('Use the typecheck session operation separately from serving, bundling or checking.');
        }
        const result = await typecheckSession(flags['typecheck-session'], entrypoints, {
            session: flags.session ?? process.env.BIMBA_TYPECHECK_SESSION,
            ...(flags['session-owner'] !== undefined ? { ownerPid: Number(flags['session-owner']) } : {}),
            ...(flags['session-idle'] !== undefined ? { idleMs: Number(flags['session-idle']) } : {}),
            wait: flags.wait,
        });
        console.log(JSON.stringify(result));
        process.exit(flags.wait && result.lastWarmup?.passed === false ? 1 : 0);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}

if (flags.check) {
    if (flags.serve || flags.typecheck || flags.tscheck || flags['frontend-check']) {
        console.error('--check applies to bundle mode. Use --typecheck for Imba source diagnostics.');
        process.exit(1);
    }
    if (!process.versions.typescript) {
        console.error('--check requires Bun 1.4.3 or newer. Upgrade Bun to use its native type checker.');
        process.exit(1);
    }
}

let bundling = false;
let rebuildQueued = false;
let watchTimer = null;

// typecheck mode
if (flags.typecheck || flags.tscheck || flags['frontend-check']) {
    try {
        let success;
        if (flags['frontend-check'] || frontendProject) {
            const files = collectImbaFiles(entrypoints, process.cwd()).files.map(file => path.relative(process.cwd(), file));
            const result = await new FrontendProject({ force: flags.force }).check({ files });
            console.log(JSON.stringify(result)); success = result.passed;
        } else success = await checkImbaTypes(entrypoints);
        process.exit(success ? 0 : 1);
    }
    catch (error) {
        console.log(theme.failure(' Failure ') + ` ${error.message}`);
        process.exit(1);
    }
}
// serve mode
else if (flags.serve) {
    if (!entrypoint) {
        console.log("");
        console.log("You should provide entrypoint: "+theme.flags('bimba file.imba --serve'));
        console.log("");
        process.exit(1);
    }
    if (flags['static-out']) {
        console.error('--static-out is only supported in bundle mode.');
        process.exit(1);
    }
    if (flags['static-ignore']?.length && !flags.static) {
        console.error('--static-ignore requires --static.');
        process.exit(1);
    }
    let staticDir = null;
    try {
        staticDir = resolveStaticDir(flags.static);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
    ensureBunfigPreload();
    const fallback = flags['spa-fallback'] ? (await import(pathToFileURL(path.resolve(flags['spa-fallback'])).href)).default : null;
    if (flags['spa-fallback'] && typeof fallback !== 'function') throw new Error('SPA fallback module must export a function');
    serve(entrypoint, { port: parseInt(flags.port) || 5200, html: flags.html, static: staticDir, staticIgnore: flags['static-ignore'], fallback });
    (frontendProject ? startFrontendDevelopment(entrypoint) : startDevTypecheckServer(entrypoint)).catch(error => {
        console.error(`TypeScript server unavailable: ${error.message}`);
    });
}
// no entrypoint or outdir
else if(!entrypoint || !flags.outdir) {
    console.log("");
    console.log("You should provide entrypoint and the output dir: "+theme.flags('bimba file.imba --outdir public'));
    console.log("For more information: "+theme.flags('--help'));
    console.log("");
    process.exit(1);
}
// build
else {
    if (flags['static-out'] && !flags.static) {
        console.error('--static-out requires --static.');
        process.exit(1);
    }
    if (flags['static-ignore']?.length && !flags.static) {
        console.error('--static-ignore requires --static.');
        process.exit(1);
    }
    try {
        resolveStaticDir(flags.static);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
    ensureBunfigPreload();
    const success = await bundle();
    if (!success && !flags.watch) process.exit(1);
    watch(bundle);
}

function watch(callback) {
    if (flags.watch) {
        const trigger = () => {
            if (watchTimer) clearTimeout(watchTimer);
            watchTimer = setTimeout(() => {
                watchTimer = null;
                callback();
            }, 150);
        };
        const watchers = [fs.watch(path.dirname(entrypoint), {recursive: true}, trigger)];
        if (flags.static) {
            const staticDir = resolveStaticDir(flags.static);
            if (staticDir) watchers.push(fs.watch(staticDir, {recursive: true}, trigger));
        }

        process.on("SIGINT", () => {
            if(flags.clearcache) rmSync(cache, { recursive: true, force: true });

            for (const watcher of watchers) watcher.close();
            process.exit(0);
        });
    }
}


async function bundle() {
    if (bundling) {
        rebuildQueued = true;
        return false;
    }
    bundling = true;

    if (!fs.existsSync(entrypoint)) {
        console.log(theme.failure('Error.') + ` The specified entrypoint does not exist: ${theme.filedir(entrypoint)}`);
        return false;
    }

    stats.failed = 0
    stats.compiled = 0
    stats.errors = 0
    stats.reported = 0
    stats.bundled = 0

    const start = Date.now();

    console.log(theme.folder("──────────────────────────────────────────────────────────────────────"));
    console.log(theme.start(`Start building the Imba entrypoint: ${theme.filedir(entrypoint)}`));

    // set Imba compiler platform based on target
    const buildTarget = flags.target || 'browser';
    setTarget(buildTarget);

    let result = undefined
    try {
        const buildPlugin = tagOptions ? createImbaPlugin({tags:tagOptions}) : imbaPlugin;
        const buildOpts = {
            entrypoints: [entrypoint],
            // Validate the complete tag inventory before exposing new artifacts.
            outdir: tagOptions ? undefined : flags.outdir,
            target: buildTarget,
            sourcemap: flags.sourcemap || 'none',
            minify: flags.minify ?? true,
            splitting: flags.splitting || false,
            define: IMBA_RUNTIME_DEFINES,
            throw: false,
            plugins: [buildPlugin]
        };
        if (flags.check) buildOpts.check = true;
        if (flags.external?.length) {
            buildOpts.external = flags.external;
        }
        result = await Bun.build(buildOpts);

        if (tagOptions && result.success && !stats.errors) {
            const directory = path.resolve(flags.outdir);
            for (const output of result.outputs) {
                const destination = path.resolve(directory, output.path);
                if (destination !== directory && !destination.startsWith(directory + path.sep)) throw Error('Bundle output is outside --outdir: ' + output.path);
                await Bun.write(destination, output);
            }
            console.log(JSON.stringify({auto_tags:buildPlugin.tags.dependencies}));
        }

        // For node target, add shebang to the output file
        if (result.success && (buildTarget === 'node' || buildTarget === 'bun')) {
            for (const output of result.outputs) {
                const outPath = output.path;
                const content = fs.readFileSync(outPath, 'utf8');
                if (!content.startsWith('#!')) {
                    const shebang = buildTarget === 'bun' ? '#!/usr/bin/env bun' : '#!/usr/bin/env node';
                    fs.writeFileSync(outPath, shebang + '\n' + content);
                    fs.chmodSync(outPath, 0o755);
                }
            }
        }

        if(stats.failed) {
            if (stats.reported)
                console.log(theme.start(theme.failure(" Failure ") + theme.filename(` Imba compiler failed to proceed ${stats.failed} file${stats.failed > 1 ? 's' : ''}`)));
        }
        else if (result.success && !stats.errors) {
            if (flags.static) {
                const outDirAbs = path.resolve(flags.outdir);
                const staticDir = resolveStaticDir(flags.static);
                const staticOut = flags['static-out'] || flags.outdir;
                const preserve = new Set(result.outputs.map(output => path.resolve(outDirAbs, output.path)));
                const copied = syncStaticDir(staticDir, staticOut, preserve, flags['static-ignore'] || []);
                console.log(theme.start(theme.success("Static ") + ` Copied ${theme.count(copied.length)} file${copied.length === 1 ? '' : 's'} to the folder: ${theme.filedir(staticOut)}`));
            }
            console.log(theme.start(theme.success("Success") +` It took ${theme.time(Date.now() - start)} ms to bundle ${theme.count(stats.bundled)} file${stats.bundled > 1 ? 's' : ''} to the folder: ${theme.filedir(flags.outdir)}`));
        }

        if (!result.success && !stats.errors) {
            console.log(theme.failure(' Failure ') + ' Bun could not build the bundle');
            for (const log of result.logs) {
                console.log(log);
            }
        }

        return result.success && !stats.failed && !stats.errors;
    }
    catch(error) {
        console.log(theme.folder("──────────────────────────────────────────────────────────────────────"));
        console.log('')
        console.log(error)
        console.log(theme.folder("──────────────────────────────────────────────────────────────────────"));
        console.log(theme.failure(" Failure ") + theme.filename(' Bun found an error in the compiled JS file'))
        return false;
    }
    finally {
        bundling = false;
        if (rebuildQueued) {
            rebuildQueued = false;
            queueMicrotask(bundle);
        }
    };
}
