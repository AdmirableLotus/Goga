// goga_double_buffer_accelerator.sv — W-07 CP-070 / CP-090
//
// Double-buffered accelerator: two independent goga_accelerator banks (A and B).
// While bank A computes, bank B can be loaded with the next tile's weights and
// activations. Banks switch only after verified completion and consumer acknowledgement.
//
// Architecture:
//   - Bank A and Bank B are independent goga_accelerator instances.
//   - active_bank: which bank is currently computing (0=A, 1=B).
//   - load_bank:   which bank is currently being loaded (1-active_bank).
//   - Loading writes are routed to load_bank only.
//   - start is routed to load_bank when it is READY (triggers bank switch).
//   - Results (acc, ovf, output_valid, ack) are always from active_bank.
//   - Bank switch: when load_bank is READY and start asserted, load_bank becomes
//     active_bank. The old active_bank must have completed (done=0, not busy).
//   - Backpressure: if active_bank is still busy when load_bank is READY and start
//     is asserted, start is held off (load_bank stays READY, no switch).
//   - acc_retain is passed through to the active bank for column-tile accumulation.
//   - Reset: both banks reset; active_bank=0, load_bank=1.
//
// Parallel loading guarantee:
//   - Load writes (wt_wr_en, act_wr_en) are always routed to load_bank.
//   - Load writes are blocked only when load_bank is busy (should never happen
//     since load_bank is always the idle bank).
//   - The active_bank's buffer-write gate (inside goga_accelerator) blocks writes
//     to the active bank automatically.
//
// Backpressure / overwrite prevention:
//   - load_bank_ready: load_bank has a complete FRESH load (CP-090) and is waiting for start.
//   - switch_ok: the active bank's previous transaction is fully complete — not busy, not
//     DONE, and no output_valid row pending (every row acknowledged).
//   - start_to_load: start is forwarded to load_bank only when switch_ok.
//   - If !switch_ok, start is suppressed; load_bank stays READY; host must retry.
//
// CP-090 P1 fix: switch_ok previously omitted the DONE state. In the cycle the active bank
//   enters DONE its output_valid has not registered yet (it is registered from done), so
//   switch_ok was 1 for exactly that cycle: a held start switched banks, the finished
//   results were never presented, and the orphaned bank could never be acknowledged.
//   switch_ok now also requires !active_done, so a switch waits for the complete
//   acknowledgement (DONE exits only on ack_all).
//
// Reset isolation:
//   - rst_n resets both banks independently.
//   - active_bank register resets to 0.
//
// Accumulator retention (CP-090):
//   - acc_retain is applied to BOTH banks: while it is 1, neither bank clears its
//     accumulators in IDLE; while it is 0, an IDLE bank clears. Retention is therefore
//     independent of buffer freshness and of which bank is active. (Previously only the
//     active bank saw acc_retain; retention across alternating banks survived only because
//     stale loaded flags moved the idle bank out of IDLE after one cycle.)
//   - Retention never permits a start without a complete fresh reload.
//
// No hardware latency, throughput, power or silicon area is claimed.
// Functional equivalence verified by double_buffer_tb.sv against BigInt reference.

`timescale 1ns/1ps
module goga_double_buffer_accelerator #(
  parameter int ROWS     = 4,
  parameter int COLS     = 4,
  parameter int ACC_W    = 32,
  parameter bit SATURATE = 0
) (
  input  logic                                  clk,
  input  logic                                  rst_n,

  // Weight buffer write port (routed to load bank)
  input  logic                                  wt_wr_en,
  input  logic [$clog2(ROWS)-1:0]               wt_wr_row,
  input  logic signed [COLS-1:0][7:0]           wt_wr_data,

  // Activation buffer write port (routed to load bank)
  input  logic                                  act_wr_en,
  input  logic signed [COLS-1:0][7:0]           act_wr_data,

  // Execution control
  // start: triggers bank switch and begins computation on load bank (when switch_ok)
  input  logic                                  start,
  // ready: load bank has both buffers loaded and is waiting for start
  output logic                                  load_ready,
  // active_busy: active bank is computing
  output logic                                  active_busy,
  // active_done: active bank computation complete (held until ack_all)
  output logic                                  active_done,

  // acc_retain forwarded to active bank
  input  logic                                  acc_retain,

  // Results from active bank
  output logic signed [ROWS-1:0][ACC_W-1:0]     acc,
  output logic        [ROWS-1:0]                ovf,
  output logic [ROWS-1:0]                       output_valid,
  input  logic [ROWS-1:0]                       ack,

  // Which bank is active (0=A, 1=B) — for testbench observation
  output logic                                  active_bank,

  // switch_ok: active bank is idle (not busy, no pending outputs) — safe to switch
  output logic                                  switch_ok,

  // Free-running cycle counter
  output logic [31:0]                           free_cyc
);

  // ── free-running cycle counter ──────────────────────────────────────────────
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) free_cyc <= 32'd0;
    else        free_cyc <= free_cyc + 32'd1;
  end

  // ── bank select register ────────────────────────────────────────────────────
  // active_bank_r: 0=bank A is active, 1=bank B is active
  logic active_bank_r;
  logic do_switch_r;  // registered copy for always_ff use
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) active_bank_r <= 1'b0;
    else if (do_switch_r) active_bank_r <= ~active_bank_r;
  end
  assign active_bank = active_bank_r;

  // load_bank is always the opposite of active_bank
  logic load_bank_sel;
  assign load_bank_sel = ~active_bank_r;

  // ── bank A signals ──────────────────────────────────────────────────────────
  logic a_wt_wr_en, a_act_wr_en, a_start;
  logic a_ready, a_busy, a_done;
  logic signed [ROWS-1:0][ACC_W-1:0] a_acc;
  logic [ROWS-1:0] a_ovf, a_output_valid;
  logic [ROWS-1:0] a_ack;

  // ── bank B signals ──────────────────────────────────────────────────────────
  logic b_wt_wr_en, b_act_wr_en, b_start;
  logic b_ready, b_busy, b_done;
  logic signed [ROWS-1:0][ACC_W-1:0] b_acc;
  logic [ROWS-1:0] b_ovf, b_output_valid;
  logic [ROWS-1:0] b_ack;

  // ── switch logic ────────────────────────────────────────────────────────────
  // switch_ok: active bank is not busy and has no pending outputs
  logic active_any_pending;
  assign active_any_pending = active_bank_r ? |b_output_valid : |a_output_valid;
  logic active_busy_int;
  assign active_busy_int = active_bank_r ? b_busy : a_busy;
  logic active_done_int;
  assign active_done_int = active_bank_r ? b_done : a_done;
  // CP-090 P1: the previous transaction must be complete — not busy, not DONE, nothing pending.
  assign switch_ok = !active_busy_int && !active_done_int && !active_any_pending;

  // load_bank_ready: load bank is READY (both buffers loaded, waiting for start)
  logic load_bank_ready_int;
  assign load_bank_ready_int = active_bank_r ? a_ready : b_ready;
  assign load_ready = load_bank_ready_int;

  // do_switch: start asserted, load bank is ready, active bank is idle
  logic do_switch;
  assign do_switch = start && load_bank_ready_int && switch_ok;
  assign do_switch_r = do_switch;  // alias for always_ff

  // start_to_load: forward start to load bank only when switch is safe
  logic start_to_load;
  assign start_to_load = do_switch;

  // ── write routing: always to load bank ─────────────────────────────────────
  // Bank A gets writes when it is the load bank (active_bank_r=1 → load=A)
  assign a_wt_wr_en  = wt_wr_en  & (active_bank_r == 1'b1);
  assign a_act_wr_en = act_wr_en & (active_bank_r == 1'b1);
  // Bank B gets writes when it is the load bank (active_bank_r=0 → load=B)
  assign b_wt_wr_en  = wt_wr_en  & (active_bank_r == 1'b0);
  assign b_act_wr_en = act_wr_en & (active_bank_r == 1'b0);

  // ── start routing: to load bank when switch_ok ──────────────────────────────
  assign a_start = start_to_load & (active_bank_r == 1'b1);
  assign b_start = start_to_load & (active_bank_r == 1'b0);

  // ── ack routing: always to active bank ─────────────────────────────────────
  assign a_ack = active_bank_r ? '0 : ack;
  assign b_ack = active_bank_r ? ack : '0;

  // ── acc_retain routing: to both banks (CP-090) ─────────────────────────────
  logic a_acc_retain, b_acc_retain;
  assign a_acc_retain = acc_retain;
  assign b_acc_retain = acc_retain;

  // ── bank A instance ─────────────────────────────────────────────────────────
  goga_accelerator #(
    .ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W), .SATURATE(SATURATE)
  ) bank_a (
    .clk         (clk),
    .rst_n       (rst_n),
    .wt_wr_en    (a_wt_wr_en),
    .wt_wr_row   (wt_wr_row),
    .wt_wr_data  (wt_wr_data),
    .act_wr_en   (a_act_wr_en),
    .act_wr_data (act_wr_data),
    .start       (a_start),
    .ready       (a_ready),
    .busy        (a_busy),
    .done        (a_done),
    .acc_retain  (a_acc_retain),
    .acc         (a_acc),
    .ovf         (a_ovf),
    .output_valid(a_output_valid),
    .ack         (a_ack)
  );

  // ── bank B instance ─────────────────────────────────────────────────────────
  goga_accelerator #(
    .ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W), .SATURATE(SATURATE)
  ) bank_b (
    .clk         (clk),
    .rst_n       (rst_n),
    .wt_wr_en    (b_wt_wr_en),
    .wt_wr_row   (wt_wr_row),
    .wt_wr_data  (wt_wr_data),
    .act_wr_en   (b_act_wr_en),
    .act_wr_data (act_wr_data),
    .start       (b_start),
    .ready       (b_ready),
    .busy        (b_busy),
    .done        (b_done),
    .acc_retain  (b_acc_retain),
    .acc         (b_acc),
    .ovf         (b_ovf),
    .output_valid(b_output_valid),
    .ack         (b_ack)
  );

  // ── output mux: always from active bank ────────────────────────────────────
  assign acc          = active_bank_r ? b_acc          : a_acc;
  assign ovf          = active_bank_r ? b_ovf          : a_ovf;
  assign output_valid = active_bank_r ? b_output_valid : a_output_valid;
  assign active_busy  = active_busy_int;
  assign active_done  = active_done_int;


`ifdef FORMAL
  // CP-091 P4: routing properties — writes and starts reach only the load bank, acknowledgements
  // only the active bank, and the load bank never holds an unfinished transaction.
  always @(*) if (rst_n) begin
    S_writes_only_to_load_bank_a: assert(!(a_wt_wr_en || a_act_wr_en) || active_bank_r);
    S_writes_only_to_load_bank_b: assert(!(b_wt_wr_en || b_act_wr_en) || !active_bank_r);
    S_start_only_to_load_bank_a:  assert(!a_start || active_bank_r);
    S_start_only_to_load_bank_b:  assert(!b_start || !active_bank_r);
    S_ack_only_to_active_bank:    assert(active_bank_r ? a_ack == '0 : b_ack == '0);
    S_load_bank_has_no_open_run:  assert(!(active_bank_r ? (a_busy || a_done || |a_output_valid) : (b_busy || b_done || |b_output_valid)));
  end
`endif
endmodule
