// scripts/build-dist.js
// Prepares clean frontend distribution folder (dist-tauri) for Tauri packaging.
// Uses strict whitelist, validates resources, cleans stale artifacts safely,
// and generates build-info with resource checksum and commit hash.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const hashResources = process.env.LINDEN_SKIP_RESOURCE_HASH !== '1';

const rootDir = path.resolve(__dirname, '..');
const distDir = path.resolve(rootDir, 'dist-tauri');

console.log('[build-dist] Preparing frontend dist for Tauri at:', distDir);

// Safety validation: distDir must be strictly inside rootDir
const relative = path.relative(rootDir, distDir);
if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    console.error('[build-dist] FATAL: Invalid distDir path outside project root:', distDir);
    process.exit(1);
}

const requiredWhitelist = [
    'index.html',
    'manifest.webmanifest',
    'sw.js',
    'offline-shell.js',
    'js',
    'css',
    'assets',
    'foliate-js-main',
    'vendor',
    'services',
    'resources'
];

// 1. Validate all required whitelist items exist BEFORE cleaning distDir
for (const item of requiredWhitelist) {
    const src = path.join(rootDir, item);
    if (!fs.existsSync(src)) {
        console.error(`[build-dist] FATAL: Required whitelist resource missing: ${item} at ${src}`);
        process.exit(1);
    }
    try {
        const realSrc = fs.realpathSync(src);
        const rel = path.relative(rootDir, realSrc);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            console.error(`[build-dist] FATAL: Whitelist resource points outside project root: ${item} -> ${realSrc}`);
            process.exit(1);
        }
    } catch (err) {
        console.error(`[build-dist] FATAL: Cannot resolve realpath for ${item}:`, err);
        process.exit(1);
    }
}

function validatePwa(root) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8'));
    if (!manifest.name || manifest.start_url !== './' || manifest.scope !== './' || manifest.display !== 'standalone') {
        throw new Error('Invalid offline app manifest');
    }
    const sizes = new Set();
    for (const icon of manifest.icons) {
        if (!/^\.\/assets\/[a-z0-9_-]+\.png$/i.test(icon.src) || icon.type !== 'image/png') throw new Error('Invalid app icon path');
        const png = fs.readFileSync(path.join(root, icon.src));
        if (png.toString('hex', 0, 8) !== '89504e470d0a1a0a' || png.length < 24) throw new Error('Invalid app icon');
        const width = png.readUInt32BE(16);
        const height = png.readUInt32BE(20);
        if (icon.sizes !== `${width}x${height}` || width !== height) throw new Error('Incorrect app icon dimensions');
        sizes.add(width);
    }
    if (![...sizes].some(size => size >= 192 && size < 512) || !sizes.has(512)) throw new Error('App manifest needs small and 512px icons');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    if (!html.includes('rel="manifest" href="./manifest.webmanifest"') || !html.includes('./js/pwa-register.js')) {
        throw new Error('Offline app shell is not registered by index.html');
    }
}

validatePwa(rootDir);
let esbuild;
if (process.argv.includes('--esbuild')) {
    try { esbuild = require('esbuild'); } catch (error) {
        throw new Error('The optional --esbuild mode needs a local esbuild installation', { cause: error });
    }
}

// PDF.js 5 decodes JPX/JBIG2 through external resources. Missing codecs can
// silently leave OCR text visible while omitting the original page images.
// Check them before touching an existing distribution.
const requiredPdfCodecs = ['openjpeg.wasm', 'openjpeg_nowasm_fallback.js', 'jbig2.wasm', 'qcms_bg.wasm'];
for (const filename of requiredPdfCodecs) {
    const codecPath = path.join(rootDir, 'foliate-js-main', 'vendor', 'pdfjs', 'wasm', filename);
    if (!fs.existsSync(codecPath) || fs.statSync(codecPath).size === 0) {
        console.error(`[build-dist] FATAL: Missing PDF.js decoder: ${filename}. Restore the matching PDF.js wasm bundle before building.`);
        process.exit(1);
    }
}

// 2. Safely clean and prepare distDir
if (fs.existsSync(distDir)) {
    try {
        const stat = fs.lstatSync(distDir);
        if (stat.isSymbolicLink()) {
            console.error('[build-dist] Refusing to clean symlinked dist directory. Removing symlink only.');
            fs.unlinkSync(distDir);
        } else {
            fs.rmSync(distDir, { recursive: true, force: true, maxRetries: 3 });
        }
    } catch (err) {
        console.error('[build-dist] Failed to clean existing dist-tauri folder:', err);
        process.exit(1);
    }
}
fs.mkdirSync(distDir, { recursive: true });

// 3. Copy validated whitelist resources
for (const item of requiredWhitelist) {
    const src = path.join(rootDir, item);
    const dest = path.join(distDir, item);
    fs.cpSync(src, dest, {
        recursive: true,
        force: true,
        filter: (s) => {
            const b = path.basename(s);
            if (b.endsWith('.map')) return false;
            if (b.toLowerCase() === 'ecdict.db') return false;
            // PDF.js: pdf.mjs and pdf.worker.mjs are standard; omit redundant legacy copies
            const rel = path.relative(rootDir, s).replace(/\\/g, '/');
            if (rel.includes('foliate-js-main/vendor/pdfjs/') && (b === 'pdf.js' || b === 'pdf.worker.js')) return false;
            // Omit upstream reference files and dev-only metadata from production bundle
            if (rel === 'foliate-js-main/upstream_paginator_reference.js') return false;
            if (rel === 'foliate-js-main/package.json' || rel === 'foliate-js-main/package-lock.json') return false;
            if (rel === 'js/package.json') return false;
            if (rel === 'foliate-js-main/.github' || rel.startsWith('foliate-js-main/.github/')) return false;
            if (rel === 'foliate-js-main/tests' || rel.startsWith('foliate-js-main/tests/')) return false;
            // Tesseract: .wasm.js factories inline WASM via Base64; omit duplicate standalone .wasm binaries
            if (rel === 'vendor/tesseract/tesseract-core-lstm.wasm' ||
                rel === 'vendor/tesseract/tesseract-core-simd-lstm.wasm') return false;
            // Tesseract: standard SIMD and base LSTM cover modern web and fallback; omit experimental relaxedsimd
            if (b.startsWith('tesseract-core-relaxedsimd-lstm.')) return false;
            return true;
        }
    });
    console.log(`[build-dist] Copied ${item} -> dist-tauri/${item}`);
}

function listFiles(dir, accept, prefix = dir) {
    return fs.readdirSync(path.join(distDir, dir), { withFileTypes: true }).flatMap(entry => {
        const file = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) return listFiles(`${dir}/${entry.name}`, accept, file);
        return entry.isFile() && accept(file) ? [file] : [];
    });
}

const jsFiles = listFiles('js', file => file.endsWith('.js'));
const cssFiles = listFiles('css', file => file.endsWith('.css'));
if (esbuild) {
    // Keep all public module and worker paths stable for dynamic import and import.meta.url users.
    for (const file of [...jsFiles, ...cssFiles]) {
        const fullPath = path.join(distDir, file);
        const loader = file.endsWith('.css') ? 'css' : 'js';
        const result = esbuild.transformSync(fs.readFileSync(fullPath, 'utf8'), { loader, sourcefile: file, minify: true });
        fs.writeFileSync(fullPath, result.code, 'utf8');
    }
    console.log('[build-dist] Compressed first-party JS and CSS with local esbuild');
}

const assets = listFiles('assets', file => /\.(?:css|png|svg|woff2)$/i.test(file));
const readers = listFiles('foliate-js-main', file => {
    if (/^foliate-js-main\/[^/]+\.js$/.test(file)) return !/\/(?:eslint|rollup)\.config\.js$/.test(file);
    return /^foliate-js-main\/(?:ui|vendor)\/.+\.(?:js|mjs|css|wasm|bcmap|ttf|pfb|woff2|svg)$/.test(file);
});
const vendorOcrJs = [
    ...listFiles('vendor/onnxruntime', file => file.endsWith('.mjs')),
    ...listFiles('vendor/tesseract', file => file === 'vendor/tesseract/tesseract.min.js' || file === 'vendor/tesseract/worker.min.js')
];
const shellFiles = ['index.html', 'manifest.webmanifest', 'services/webdav.js', 'vendor/mammoth/mammoth.browser.min.js',
    ...vendorOcrJs, ...jsFiles, ...cssFiles, ...assets, ...readers].sort();
const shellHash = crypto.createHash('sha256');
let shellBytes = 0;
for (const file of [...shellFiles, 'sw.js']) {
    const data = fs.readFileSync(path.join(distDir, file));
    shellBytes += data.byteLength;
    shellHash.update(file + '\0').update(crypto.createHash('sha256').update(data).digest());
}
if (shellFiles.length > 768 || shellBytes > 40 * 1024 * 1024) throw new Error('Offline shell exceeds its asset budget');
const shell = { revision: shellHash.digest('hex').slice(0, 24), files: shellFiles };
fs.writeFileSync(path.join(distDir, 'offline-shell.js'), `self.LINDEN_OFFLINE_SHELL = ${JSON.stringify(shell)};\n`, 'utf8');
validatePwa(distDir);
console.log(`[build-dist] Offline shell ${shell.revision} includes ${shellFiles.length} files (${shellBytes} bytes)`);

// Compute resource digest across all files copied to dist-tauri (excluding build-info itself)
function hashDirectory(dir, baseDir = dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const hashes = [];

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
        if (entry.isDirectory()) {
            hashes.push(...hashDirectory(fullPath, baseDir));
        } else if (entry.isFile()) {
            if (entry.name === 'build-info.json') continue;
            const content = fs.readFileSync(fullPath);
            const fileHash = crypto.createHash('sha256').update(content).digest('hex');
            hashes.push(`${relPath}:${fileHash}`);
        }
    }
    return hashes;
}

const allFileHashes = hashResources ? hashDirectory(distDir) : [];
const combinedDigest = hashResources ? crypto.createHash('sha256').update(allFileHashes.join('\n')).digest('hex') : null;

// Helper to run git commands
function runGit(args) {
    const candidateGitPaths = [
        ...(process.env.GIT_BIN ? [process.env.GIT_BIN] : []),
        'git'
    ];
    for (const gitBin of candidateGitPaths) {
        try {
            return execFileSync(gitBin, args, { cwd: rootDir, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        } catch (error) {
            if (!['ENOENT', 'EPERM', 'EACCES'].includes(error.code) && error.status == null) throw error;
        }
    }
    return null;
}

// Get git commit and dirty status
const commitHash = runGit(['rev-parse', '--short', 'HEAD']) || null;
const status = runGit(['status', '--porcelain']);
const isDirty = status === null ? null : status.length > 0;

const pkgVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;

const buildTimestamp = new Date().toISOString();
const revision = `${commitHash || 'unknown'}${isDirty === true ? '-dirty' : ''}`;
const buildId = `ll-${pkgVersion}-${revision}-${Date.now().toString(36)}`;

const buildInfo = {
    buildId,
    version: pkgVersion,
    commit: commitHash,
    isDirty,
    resourceHash: combinedDigest,
    // The frontend selects MuPDF per trusted snapshot only when the native
    // bridge is compiled into the host; this asset build cannot prove that.
    backend: 'adaptive',
    timestamp: buildTimestamp,
    resourceCount: allFileHashes.length
};

fs.writeFileSync(path.join(distDir, 'build-info.json'), JSON.stringify(buildInfo, null, 2), 'utf8');
console.log(`[build-dist] Generated build-info.json: buildId=${buildId} resources=${allFileHashes.length} hash=${combinedDigest ? combinedDigest.slice(0, 12) : 'skipped'}`);
console.log('[build-dist] Frontend dist preparation complete at dist-tauri!');
