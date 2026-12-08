/**
 * W-05: the safe engineering laboratory — defensive cybersecurity research over synthetic fixtures.
 *
 * Public surface. Everything here is pure, offline and synthetic-fixture only: no network, no
 * filesystem, no shell, and no analysis acts on a real external system. Reports are reproducible and
 * tamper-evident. The circuit / FPGA simulation planned later plugs in as further `LabModule`s.
 */
export * from './evidence'
export * from './lab'
export * from './logAnalysis'
export * from './codeReview'
export * from './incidentReport'

import { logAnalysisModule } from './logAnalysis'
import { codeReviewModule } from './codeReview'
import { sealLabRegistry, type LabModule } from './lab'

/** The analysis modules available in the lab today. */
export const LAB_MODULES: LabModule[] = [logAnalysisModule, codeReviewModule]

// CP-025 P4: close the trusted-registration boundary once the built-in modules are registered.
sealLabRegistry()
