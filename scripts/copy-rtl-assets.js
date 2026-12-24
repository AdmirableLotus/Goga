#!/usr/bin/env node
/**
 * W-07 CP-089 — copy the RTL assets (SystemVerilog sources, testbenches, Yosys scripts,
 * gate-level Verilog) next to the compiled hardware harness so that a packaged build can
 * reproduce hardware evidence without access to the source tree.
 *
 *   node scripts/copy-rtl-assets.js              → dist/main/main/services/maclab/rtl
 *   node scripts/copy-rtl-assets.js --out <dir>  → <dir>
 *
 * Every copied file is re-read and compared byte-for-byte; any difference is a hard failure.
 */
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const root = path.join(__dirname, '..')
const src = path.join(root, 'src', 'main', 'services', 'maclab', 'rtl')
const outIdx = process.argv.indexOf('--out')
const dst = outIdx > 0 && process.argv[outIdx + 1]
  ? path.resolve(process.argv[outIdx + 1])
  : path.join(root, 'dist', 'main', 'main', 'services', 'maclab', 'rtl')

const sha = b => crypto.createHash('sha256').update(b).digest('hex')
const files = fs.readdirSync(src).filter(f => /\.(sv|v|ys)$/.test(f)).sort()
if (files.length === 0) { console.error(`copy-rtl-assets: no RTL assets found in ${src}`); process.exit(1) }
fs.mkdirSync(dst, { recursive: true })
for (const f of files) {
  const bytes = fs.readFileSync(path.join(src, f))
  fs.writeFileSync(path.join(dst, f), bytes)
  if (sha(fs.readFileSync(path.join(dst, f))) !== sha(bytes)) {
    console.error(`copy-rtl-assets: ${f} differs after copy`)
    process.exit(1)
  }
}
console.log(`copy-rtl-assets: ${files.length} RTL assets copied to ${path.relative(root, dst) || dst}`)
