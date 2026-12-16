// goga_accelerator.sv — W-07 CP-050
// Top-level integrated Goga-MAC accelerator.
//
// CP-045 P2 fixes:
//   - Buffer writes gated when busy (prevents writes during active computation).
//   - MAC array clr driven from IDLE state to clear accumulators before each new run.
//   - $clog2 address widths correct for dimensions of 1.
// CP-050: hold-until-ack — ack_all wired to controller so DONE→IDLE waits for consumer.
//
// Connects:
//   goga_weight_buffer    — ROWS × COLS INT8 weight storage
//   goga_activation_buffer — COLS INT8 activation storage
//   goga_mac_array        — ROWS parallel MAC units (INT8×INT8 → INT32)
//   goga_mac_controller   — FSM: IDLE→LOADING→READY→RUNNING→DONE
//   goga_mac_output       — per-row output_valid register with ack
//
// Clock-cycle contract (single-MVM, no multi-tile):
//   Phase 1 — Loading (ROWS + 1 cycles minimum):
//     Host drives wt_wr_en=1 for ROWS cycles (one row per cycle) and
//     act_wr_en=1 for 1 cycle. Order is flexible; controller waits for both.
//     Buffer writes are blocked (ignored) while busy=1.
//   Phase 2 — Execution (COLS cycles):
//     Host drives start=1 for one cycle when ready=1.
//     Controller drives en=1 and increments col_idx each cycle.
//     MAC array accumulates one column per cycle.
//   Phase 3 — Output (1 cycle after done):
//     done pulses for one cycle. output_valid[i] asserts the next cycle.
//     Host reads acc[i] and drives ack[i]=1 to clear output_valid[i].
//   Total latency: ROWS+COLS SW model cycles; ROWS+COLS+2 RTL clock cycles.
//   (SW: loadingCycles=ROWS + computeCycles=COLS; RTL adds 1 activation-load cycle
//    and 1 DONE-state cycle that the SW model does not count separately.)
//   No hardware latency, throughput, power or silicon area is claimed.
//
// Reset: active-low async rst_n clears all state.
// Multi-tile execution is not implemented.
//
// Not simulated on this host (no RTL toolchain).
// Toolchain blocker: iverilog/verilator/yosys not installed.
// Arithmetic verified via macaccelerator.ts against independent BigInt reference.

`timescale 1ns/1ps
module goga_accelerator #(
  parameter int ROWS  = 4,
  parameter int COLS  = 4,
  parameter int ACC_W = 32
) (
  input  logic                                  clk,
  input  logic                                  rst_n,

  // Weight buffer write port
  input  logic                                  wt_wr_en,
  input  logic [$clog2(ROWS)-1:0]               wt_wr_row,
  input  logic signed [COLS-1:0][7:0]           wt_wr_data,

  // Activation buffer write port
  input  logic                                  act_wr_en,
  input  logic signed [COLS-1:0][7:0]           act_wr_data,

  // Execution control
  input  logic                                  start,
  output logic                                  ready,
  output logic                                  busy,
  output logic                                  done,

  // Results
  output logic signed [ROWS-1:0][ACC_W-1:0]     acc,
  output logic        [ROWS-1:0]                ovf,

  // Output-valid interface
  output logic [ROWS-1:0]                       output_valid,
  input  logic [ROWS-1:0]                       ack
);

  // Internal wires
  logic signed [ROWS-1:0][7:0]  w_col;
  logic signed [7:0]             x_out;
  logic [$clog2(COLS)-1:0]       col_idx;
  logic                          en;
  logic                          wt_loaded, act_loaded;
  logic                          done_pulse;
  logic                          busy_int;
  logic                          idle_out;
  logic                          ack_all;
  // clr: assert only in IDLE state to clear accumulators before each new run
  logic                          array_clr;

  // Gate buffer writes when busy (CP-045 P2: prevent writes during active computation)
  logic wt_wr_en_gated, act_wr_en_gated;
  assign wt_wr_en_gated  = wt_wr_en  & ~busy_int;
  assign act_wr_en_gated = act_wr_en & ~busy_int;

  // Weight buffer
  goga_weight_buffer #(.ROWS(ROWS), .COLS(COLS)) wbuf (
    .clk       (clk),
    .rst_n     (rst_n),
    .wr_en     (wt_wr_en_gated),
    .wr_row    (wt_wr_row),
    .wr_data   (wt_wr_data),
    .col_idx   (col_idx),
    .w_col     (w_col),
    .all_loaded(wt_loaded)
  );

  // Activation buffer
  goga_activation_buffer #(.COLS(COLS)) abuf (
    .clk     (clk),
    .rst_n   (rst_n),
    .wr_en   (act_wr_en_gated),
    .wr_data (act_wr_data),
    .col_idx (col_idx),
    .x_out   (x_out),
    .loaded  (act_loaded)
  );

  // MAC array — clr asserted during IDLE to clear accumulators before each new run
  goga_mac_array #(.ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W)) array (
    .clk   (clk),
    .rst_n (rst_n),
    .clr   (array_clr),
    .en    (en),
    .w_col (w_col),
    .x_in  (x_out),
    .acc   (acc),
    .ovf   (ovf)
  );

  // CP-050: ack_all = all rows are either not-valid or have been acknowledged.
  // Drives controller DONE→IDLE gate so results cannot be cleared before consumption.
  assign ack_all = &(~output_valid | ack);

  // Controller
  goga_mac_controller #(.ROWS(ROWS), .COLS(COLS)) ctrl (
    .clk       (clk),
    .rst_n     (rst_n),
    .start     (start),
    .ack_all   (ack_all),
    .wt_loaded (wt_loaded),
    .act_loaded(act_loaded),
    .ready     (ready),
    .busy      (busy_int),
    .done      (done_pulse),
    .idle      (idle_out),
    .col_idx   (col_idx),
    .en        (en)
  );

  assign busy = busy_int;
  assign done = done_pulse;
  // Assert clr only when controller is in IDLE — not during LOADING, READY, RUNNING or DONE.
  // This prevents clearing accumulators while weights are being loaded.
  assign array_clr = idle_out & rst_n;

  // Output-valid
  goga_mac_output #(.ROWS(ROWS)) out_reg (
    .clk         (clk),
    .rst_n       (rst_n),
    .done        (done_pulse),
    .ack         (ack),
    .output_valid(output_valid)
  );

endmodule
