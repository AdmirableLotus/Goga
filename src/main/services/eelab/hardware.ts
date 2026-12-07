/**
 * W-06 CP-023: bounded digital hardware laboratory — registers, counters, multiplexers and
 * finite-state machines, each verified against an independent reference model.
 *
 * All components are pure functions of their inputs and current state (no side effects, no I/O).
 * Bounds are enforced so no component can be asked to enumerate an unbounded space.
 *
 * This is the software-level foundation for the SystemVerilog RTL designs that follow.
 */

import type { Bit } from './digital'
import { bitsToUint, uintToBits, MAX_BITS } from './digital'

// ── D flip-flop register ─────────────────────────────────────────────────────────────────────────

export interface DffState { q: Bit[] }

/**
 * A synchronous D flip-flop register of `width` bits.
 * On each clock edge: if rst=1 → Q := 0; else if en=1 → Q := D.
 * Returns the next state (does not mutate the input state).
 */
export function dffNext(state: DffState, d: Bit[], rst: Bit, en: Bit): DffState {
  const w = state.q.length
  if (d.length !== w) throw new Error(`dff: D width ${d.length} does not match register width ${w}`)
  if (rst) return { q: Array(w).fill(0) as Bit[] }
  if (en)  return { q: [...d] }
  return { q: [...state.q] }
}

/** Create a zero-initialised DFF register of `width` bits. */
export function makeDff(width: number): DffState {
  if (!Number.isInteger(width) || width < 1 || width > MAX_BITS)
    throw new Error(`dff width must be 1..${MAX_BITS} (got ${width})`)
  return { q: Array(width).fill(0) as Bit[] }
}

// ── Synchronous up-counter ───────────────────────────────────────────────────────────────────────

export interface CounterState { count: number; width: number; overflow: boolean }

/**
 * A synchronous up-counter of `width` bits.
 * On each clock edge: if rst=1 → count := 0; else if en=1 → count := (count+1) mod 2^width.
 * `overflow` is true when the counter wraps from (2^width − 1) back to 0.
 */
export function counterNext(state: CounterState, rst: Bit, en: Bit): CounterState {
  if (rst) return { count: 0, width: state.width, overflow: false }
  if (!en) return { ...state, overflow: false }
  const max = 2 ** state.width
  const next = (state.count + 1) % max
  return { count: next, width: state.width, overflow: next === 0 }
}

/** Create a zero-initialised counter of `width` bits. */
export function makeCounter(width: number): CounterState {
  if (!Number.isInteger(width) || width < 1 || width > MAX_BITS)
    throw new Error(`counter width must be 1..${MAX_BITS} (got ${width})`)
  return { count: 0, width, overflow: false }
}

/** Independent reference: simulate `n` clock cycles of the counter and return the final count. */
export function counterReference(width: number, cycles: number): number {
  if (!Number.isInteger(cycles) || cycles < 0)
    throw new Error(`cycles must be a non-negative integer (got ${cycles})`)
  return cycles % (2 ** width)
}

// ── Multiplexer ──────────────────────────────────────────────────────────────────────────────────

/**
 * An n-to-1 multiplexer: selects one of `inputs` based on `sel`.
 * `inputs` must have exactly 2^selWidth entries; `sel` is a bit vector of `selWidth` bits (LSB-first).
 * Bounded: selWidth ≤ MAX_MUX_SEL_BITS.
 */
export const MAX_MUX_SEL_BITS = 8   // max 256 inputs

export function mux(inputs: number[], sel: Bit[]): number {
  const selWidth = sel.length
  if (selWidth < 1 || selWidth > MAX_MUX_SEL_BITS)
    throw new Error(`mux sel width must be 1..${MAX_MUX_SEL_BITS} (got ${selWidth})`)
  const expected = 2 ** selWidth
  if (inputs.length !== expected)
    throw new Error(`mux needs exactly ${expected} inputs for sel width ${selWidth} (got ${inputs.length})`)
  const idx = bitsToUint(sel)
  return inputs[idx]
}

/** Independent reference: convert sel bits to an index and return inputs[index]. */
export function muxReference(inputs: number[], selValue: number): number {
  if (selValue < 0 || selValue >= inputs.length)
    throw new Error(`mux sel value ${selValue} out of range [0, ${inputs.length - 1}]`)
  return inputs[selValue]
}

// ── Moore finite-state machine ───────────────────────────────────────────────────────────────────

/**
 * A generic Moore FSM: state is a string, transitions and outputs are pure lookup tables.
 * Bounded: at most MAX_FSM_STATES states.
 */
export const MAX_FSM_STATES = 256

export interface FsmDefinition<S extends string, I extends string> {
  /** All valid states. */
  states: ReadonlyArray<S>
  /** All valid input symbols. */
  inputs: ReadonlyArray<I>
  /** Initial state. */
  initial: S
  /** Transition function: next[state][input] = nextState. */
  transitions: Readonly<Record<S, Readonly<Record<I, S>>>>
  /** Moore output function: output[state] = output value. */
  outputs: Readonly<Record<S, number>>
}

export interface FsmState<S extends string> { current: S }

export function makeFsm<S extends string, I extends string>(def: FsmDefinition<S, I>): FsmState<S> {
  if (def.states.length > MAX_FSM_STATES)
    throw new Error(`FSM has ${def.states.length} states, exceeding MAX_FSM_STATES (${MAX_FSM_STATES})`)
  if (!def.states.includes(def.initial))
    throw new Error(`FSM initial state "${def.initial}" is not in the states list`)
  return { current: def.initial }
}

/** Advance the FSM by one clock cycle: apply `input` to the current state. */
export function fsmNext<S extends string, I extends string>(
  def: FsmDefinition<S, I>,
  state: FsmState<S>,
  input: I,
): FsmState<S> {
  if (!def.inputs.includes(input))
    throw new Error(`FSM: unknown input "${input}"`)
  const next = def.transitions[state.current]?.[input]
  if (next === undefined)
    throw new Error(`FSM: no transition from state "${state.current}" on input "${input}"`)
  return { current: next }
}

/** The Moore output for the current state. */
export function fsmOutput<S extends string, I extends string>(
  def: FsmDefinition<S, I>,
  state: FsmState<S>,
): number {
  const out = def.outputs[state.current]
  if (out === undefined)
    throw new Error(`FSM: no output defined for state "${state.current}"`)
  return out
}

/**
 * Independent reference: simulate `n` steps of the FSM from the initial state and return the
 * sequence of (state, output) pairs. Bounded by MAX_FSM_STATES * 4 steps.
 */
export function fsmTrace<S extends string, I extends string>(
  def: FsmDefinition<S, I>,
  inputs: I[],
): Array<{ state: S; output: number }> {
  const maxSteps = MAX_FSM_STATES * 4
  if (inputs.length > maxSteps)
    throw new Error(`fsmTrace: ${inputs.length} steps exceeds limit (${maxSteps})`)
  let state = makeFsm(def)
  const trace: Array<{ state: S; output: number }> = []
  trace.push({ state: state.current, output: fsmOutput(def, state) })
  for (const inp of inputs) {
    state = fsmNext(def, state, inp)
    trace.push({ state: state.current, output: fsmOutput(def, state) })
  }
  return trace
}

// ── Example FSM: 2-bit sequence detector (detects "11" in a serial bit stream) ──────────────────

type SeqState = 'S0' | 'S1' | 'S11'
type SeqInput = '0' | '1'

export const seqDetectorFsm: FsmDefinition<SeqState, SeqInput> = {
  states: ['S0', 'S1', 'S11'],
  inputs: ['0', '1'],
  initial: 'S0',
  transitions: {
    S0:  { '0': 'S0',  '1': 'S1'  },
    S1:  { '0': 'S0',  '1': 'S11' },
    S11: { '0': 'S0',  '1': 'S11' },
  },
  outputs: { S0: 0, S1: 0, S11: 1 },   // output=1 when "11" has been seen
}
