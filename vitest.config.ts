import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    resolve: {
      alias: { '@shared': path.resolve(__dirname, 'src/shared') },
    },
    // Limit parallelism so toolchain processes (iverilog, vvp, yosys, sby) do not
    // starve each other when the full suite runs. Each worker runs one test file at
    // a time; two workers is enough to keep the CPU busy without causing ETIMEDOUT.
    pool: 'forks',
    poolOptions: { forks: { maxForks: 2, minForks: 1 } },
  },
})
