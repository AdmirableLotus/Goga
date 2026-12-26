// goga_accelerator.sv — W-07 CP-059 / CP-090
// Top-level integrated Goga-MAC accelerator.
//
// CP-045 P2 fixes:
//   - Buffer writes gated when busy (prevents writes during active computation).
//   - MAC array clr driven from IDLE state to clear accumulators before each new run.
//   - $clog2 address widths correct for dimensions of 1.
// CP-050: hold-until-ack — ack_all wired to controller so DONE→IDLE waits for consumer.
// CP-051: buffer-write gate extended to DONE state — writes are blocked while any
//   output_valid row is still pending, preventing corruption of the next run's buffers
//   before the current results are consumed.
// CP-059: acc_retain input — when asserted, suppresses array_clr in IDLE so accumulators
//   persist across back-to-back column tiles.  The host asserts acc_retain before the
//   first tile and deasserts it on the final tile so the array_clr fires on the next IDLE
//   entry (beginning of the next row-group or standalone MVM).
// CP-090 P2: fresh-buffer contract — an accepted start (start && ready) consumes the loaded
//   flags of both buffers, so the next start requires a complete fresh reload (every weight
//   row and the activation vector). Readiness is consumed ONLY by an accepted start; a start
//   outside READY changes nothing. A buffer write in the accept cycle itself is not accepted
//   (the stored data the computation reads cannot change as it launches). acc_retain is
//   independent of freshness: it only controls whether IDLE clears the accumulators.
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
//     Buffer writes are blocked (ignored) while busy=1 OR any output is pending.
//   Phase 2 — Execution (COLS cycles):
//     Host drives start=1 for one cycle when ready=1.
//     Controller drives en=1 and increments col_idx each cycle.
//     MAC array accumulates one column per cycle.
//   Phase 3 — Output (1 cycle after done):
//     done asserts and is held until ack_all=1.
//     output_valid[i] asserts the cycle after done first asserts.
//     Host reads acc[i] and drives ack[i]=1 to clear output_valid[i].
//     Controller returns to IDLE only after all rows acknowledged (ack_all=1).
//   Total latency: ROWS+COLS SW model cycles; ROWS+COLS+3 RTL clock cycles.
//   (SW: loadingCycles=ROWS + computeCycles=COLS; RTL adds 1 activation-load cycle,
//    1 DONE-state cycle, and 1 output_valid assertion cycle.)
//   No hardware latency, throughput, power or silicon area is claimed.
//
// Reset: active-low async rst_n clears all state.
// Multi-tile execution is not implemented.

`timescale 1ns/1ps
module goga_accelerator #(
  parameter int ROWS     = 4,
  parameter int COLS     = 4,
  parameter int ACC_W    = 32,
  parameter bit SATURATE = 0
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

  // CP-059: accumulator-retain — when asserted, suppresses array_clr in IDLE
  // so accumulators persist across back-to-back column tiles.
  input  logic                                  acc_retain,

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

  // CP-051: any_pending — true while at least one output_valid row is still asserted.
  // Buffer writes are blocked when busy OR when outputs are pending, preventing
  // corruption of the next run's buffers before the current results are consumed.
  logic any_pending;
  assign any_pending = |output_valid;

  // Gate buffer writes when busy OR outputs pending
  // (CP-045 P2: prevent writes during active computation;
  //  CP-051: prevent writes while results are still being consumed)
  // CP-090: start_accept — the controller is READY and start is asserted (READY→RUNNING).
  logic ready_int;
  logic start_accept;
  assign start_accept = start & ready_int;

  logic wt_wr_en_gated, act_wr_en_gated;
  assign wt_wr_en_gated  = wt_wr_en  & ~busy_int & ~any_pending & ~start_accept;
  assign act_wr_en_gated = act_wr_en & ~busy_int & ~any_pending & ~start_accept;

  // Weight buffer
  goga_weight_buffer #(.ROWS(ROWS), .COLS(COLS)) wbuf (
    .clk       (clk),
    .rst_n     (rst_n),
    .wr_en     (wt_wr_en_gated),
    .wr_row    (wt_wr_row),
    .wr_data   (wt_wr_data),
    .consume   (start_accept),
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
    .consume (start_accept),
    .col_idx (col_idx),
    .x_out   (x_out),
    .loaded  (act_loaded)
  );

  // MAC array — clr asserted during IDLE to clear accumulators before each new run
  goga_mac_array #(.ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W), .SATURATE(SATURATE)) array (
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
  //
  // CP-051 fix: gate ack_all on done_d1 (done registered by one cycle).
  // Without this gate, when done first asserts output_valid is still 0 (it is
  // registered and asserts one cycle later). With output_valid=0 and ack=0,
  // &(~output_valid | ack) = &(1) = 1, so ack_all would be true immediately
  // and the controller would pass through DONE in a single cycle — clearing
  // the accumulators before the consumer can read them.
  // done_d1 ensures the controller holds in DONE for at least one cycle after
  // output_valid has been registered before ack_all can assert.
  logic done_d1;
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) done_d1 <= 1'b0;
    else        done_d1 <= done_pulse;
  end
  assign ack_all = done_d1 & &(~output_valid | ack);

  // Controller
  goga_mac_controller #(.ROWS(ROWS), .COLS(COLS)) ctrl (
    .clk       (clk),
    .rst_n     (rst_n),
    .start     (start),
    .ack_all   (ack_all),
    .wt_loaded (wt_loaded),
    .act_loaded(act_loaded),
    .ready     (ready_int),
    .busy      (busy_int),
    .done      (done_pulse),
    .idle      (idle_out),
    .col_idx   (col_idx),
    .en        (en)
  );

  assign ready = ready_int;
  assign busy = busy_int;
  assign done = done_pulse;
  // CP-059: assert clr only when controller is in IDLE AND acc_retain is not asserted.
  // When acc_retain=1, the accumulators persist into the next column tile.
  // CP-090 P2: the clear decision is taken in ONE cycle — the first IDLE cycle after the bank
  // leaves DONE — so retention is independent of buffer freshness: a bank now stays IDLE until
  // it is completely reloaded, and how long that reload takes must not decide whether the
  // accumulators survive. (Before CP-090 stale load flags made that IDLE cycle the only one.)
  // Reset clears the accumulators directly; idle_d resets to 1 so reset release is no IDLE entry.
  logic idle_d;
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) idle_d <= 1'b1;
    else        idle_d <= idle_out;
  end
  assign array_clr = idle_out & rst_n & ~acc_retain & ~idle_d;

  // Output-valid
  goga_mac_output #(.ROWS(ROWS)) out_reg (
    .clk         (clk),
    .rst_n       (rst_n),
    .done        (done_pulse),
    .ack         (ack),
    .output_valid(output_valid)
  );


`ifdef FORMAL
  // CP-091 P4: structural properties, proved with SymbiYosys through csdb_formal.sv. Never
  // compiled for simulation or synthesis (FORMAL is defined only by `read -formal`).
  logic f_pv = 1'b0;
  logic p_rst_n, p_en, p_clr;
  logic signed [ROWS-1:0][ACC_W-1:0] p_acc;
  logic [ROWS-1:0] p_ovf;
  logic f_zero = 1'b0;   // accumulators were reset or cleared and have not computed since
  always @(posedge clk) begin
    f_pv <= 1'b1; p_rst_n <= rst_n; p_en <= en; p_clr <= array_clr; p_acc <= acc; p_ovf <= ovf;
    if (!rst_n || array_clr) f_zero <= 1'b1; else if (en) f_zero <= 1'b0;
  end
  always @(*) if (rst_n) begin
    S_start_needs_fresh_buffers:   assert(!start_accept || (wt_loaded && act_loaded));
    S_no_unauthorized_buffer_write: assert(!(wt_wr_en_gated || act_wr_en_gated) || !(busy_int || any_pending || start_accept));
    S_compute_only_when_running:   assert(!en || busy_int);
    S_clear_only_at_idle_entry:    assert(!array_clr || (idle_out && !idle_d && !acc_retain));
    S_valid_only_in_done:          assert(output_valid == '0 || done_pulse);
  end
  always @(*) if (f_pv && rst_n && p_rst_n) begin
    S_acc_changes_only_computing_or_cleared: assert(p_en || p_clr || (acc == p_acc && ovf == p_ovf));
    S_cleared_acc_is_zero:         assert(!f_zero || (acc == '0 && ovf == '0));
  end
`endif
endmodule
