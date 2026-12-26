// Quick diagnostic for CP-085 fingerprint mismatch
import { createRequire } from 'module'
import { pathToFileURL } from 'url'

// Use vitest's transform via tsx
import { execSync } from 'child_process'

const result = execSync(
  'npx tsx -e "' +
  "import { runRtlCsDbGlSynth, computeCsDbGlSynthFingerprint, reproduceCsDbGlSynthEvidence } from './src/main/services/maclab/hardware.ts';" +
  "const r = runRtlCsDbGlSynth([{rows:4,cols:4,mode:'wrap'}]);" +
  "const repro = reproduceCsDbGlSynthEvidence(r);" +
  "console.log(JSON.stringify({stored:repro.storedFingerprint,fresh:repro.freshFingerprint,reproducible:repro.reproducible,reasons:repro.reasons},null,2));" +
  '"',
  { encoding: 'utf8', cwd: process.cwd() }
)
console.log(result)
