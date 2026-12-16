/**
 * gen_vectors.ts — generate RTL test vector files for all three simulation targets.
 * Usage: npx tsx scripts/gen_vectors.ts <outDir>
 */
import fs from 'fs'
import path from 'path'
import {
  standardComparisonVectors, emitVectorFile,
  emitArrayVectorFile, emitAcceleratorVectorFile,
} from '../src/main/services/maclab/hardware'
import { standardArrayCases } from '../src/main/services/maclab/macarray'
import { standardAcceleratorCases } from '../src/main/services/maclab/macaccelerator'

const outDir = process.argv[2] ?? 'rtl_run_tmp'
fs.mkdirSync(outDir, { recursive: true })

// 1. Scalar MAC vectors
const macOps = standardComparisonVectors({ includeOverflow: true, randomCount: 1000, seed: 0x5A17C0DE })
fs.writeFileSync(path.join(outDir, 'goga_mac_vectors.txt'), emitVectorFile(macOps))
console.log(`goga_mac_vectors.txt: ${macOps.length} cycles`)

// 2. Array vectors — use all standard cases, one file per case, but testbench takes one file
// Use the first standard case (all +max·+max) plus a random case for coverage
const arrayCases = standardArrayCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
// Emit each case as a separate vector file; testbench takes one file — use case 0
const arrayVec = emitArrayVectorFile(arrayCases[0].W, arrayCases[0].x, 'wrap')
fs.writeFileSync(path.join(outDir, 'goga_mac_array_vectors.txt'), arrayVec)
console.log(`goga_mac_array_vectors.txt: ${arrayCases[0].x.length} cycles (case: ${arrayCases[0].name})`)

// 3. Accelerator vectors — all standard cases in one file
const accCases = standardAcceleratorCases({ rows: 4, cols: 4, randomCount: 4, seed: 0xDEADBEEF })
const accVec = emitAcceleratorVectorFile(accCases, 'wrap')
fs.writeFileSync(path.join(outDir, 'goga_accelerator_vectors.txt'), accVec)
console.log(`goga_accelerator_vectors.txt: ${accCases.length} tests`)
