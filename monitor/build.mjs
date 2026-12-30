#!/usr/bin/env node
/**
 * build.mjs — Bundles monitor/src/app.ts + styles.css + index.html into a single
 * self-contained HTML artifact at monitor/dist/monitor.html.
 */
import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const srcDir = path.join(__dirname, 'src');
const distDir = path.join(__dirname, 'dist');
const outFile = path.join(distDir, 'monitor.html');

const result = await esbuild.build({
  entryPoints: [path.join(srcDir, 'app.ts')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});

const js = result.outputFiles[0].text;
const css = fs.readFileSync(path.join(srcDir, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8');

// Use function replacers so `$&` / `$$` in minified JS never corrupt the output.
const safeCss = css.replace(/<\/style/gi, '<\\/style');
const safeJs = js.replace(/<\/script/gi, '<\\/script');
const html = template
  .replace('/*__CSS__*/', () => safeCss)
  .replace('/*__JS__*/', () => safeJs);

if (/<script[^>]+src\s*=\s*["']https?:/i.test(html) || /<link[^>]+href\s*=\s*["']https?:/i.test(html)) {
  throw new Error('Build output contains disallowed external http(s) script/link tag.');
}

const byteSize = Buffer.byteLength(html, 'utf8');
if (byteSize > 500 * 1024) {
  throw new Error(`Build output exceeds 500 KB budget (${byteSize} bytes).`);
}

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(outFile, html, 'utf8');
process.stdout.write(`Built ${outFile} (${(byteSize / 1024).toFixed(1)} KB)\n`);
