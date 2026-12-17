// scen_i_retain_tb.sv — CP-063 (upgraded from CP-061)
//
// Strict acceptance criteria:
//   - Each scenario emits exactly one unique PASS token (PASS I-A / PASS I-B / PASS I-C).
//   - Any assertion failure calls $fatal, terminating simulation with exit code 1.
//   - Accumulator is verified nonzero after tile 0 before proceeding to tile 1.
//   - Final summary line: "PASS: SCEN_I_RETAIN all scenarios passed, 0 failures"
//   - Completion line:    "SCEN_I_RETAIN: complete at CYC=N"
//
// acc_retain timing contract (unchanged from CP-061):
//   array_clr = idle_out & rst_n & ~acc_retain  (combinatorial in goga_accelerator)
//   The MAC array samples clr on posedge clk.  To suppress the clear on the IDLE
//   cycle that follows a DONE→IDLE transition, acc_retain must be 1 at that posedge.
//
// Scenario I-A: two-tile persistent accumulation
//   Tile 0: W=1, x=2, acc_retain=1 → partial acc = 4*1*2 = 8 per row (verified nonzero)
//   Tile 1: W=3, x=5, acc_retain=0 → adds 4*3*5 = 60 per row
//   Expected final acc = 8 + 60 = 68 per row.
//
// Scenario I-B: standalone run (acc_retain=0) → acc = 60 only.
//
// Scenario I-C: three-tile persistent accumulation
//   Tile 0: W=1, x=1, acc_retain=1 → 4 per row (verified nonzero)
//   Tile 1: W=2, x=2, acc_retain=1 → +16 per row (verified nonzero)
//   Tile 2: W=3, x=3, acc_retain=0 → +36 per row
//   Expected: 4 + 16 + 36 = 56 per row.
//
// Fixed 4×4 accelerator.
`timescale 1ns/1ps
module scen_i_retain_tb;
  parameter int ROWS  = 4;
  parameter int COLS  = 4;
  parameter int ACC_W = 32;

  logic                              clk = 0;
  logic                              rst_n;
  logic                              wt_wr_en;
  logic [$clog2(ROWS)-1:0]           wt_wr_row;
  logic signed [COLS-1:0][7:0]       wt_wr_data;
  logic                              act_wr_en;
  logic signed [COLS-1:0][7:0]       act_wr_data;
  logic                              start;
  logic                              ready, busy, done;
  logic signed [ROWS-1:0][ACC_W-1:0] acc;
  logic        [ROWS-1:0]            ovf;
  logic [ROWS-1:0]                   output_valid;
  logic [ROWS-1:0]                   ack;
  logic                              acc_retain;

  goga_accelerator #(.ROWS(ROWS),.COLS(COLS),.ACC_W(ACC_W)) dut (
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(ready),.busy(busy),.done(done),
    .acc_retain(acc_retain),
    .acc(acc),.ovf(ovf),.output_valid(output_valid),.ack(ack)
  );

  always #5 clk = ~clk;
  integer cyc = 0;
  integer r, c;

  task tick; @(posedge clk); #1; cyc++; endtask

  task ack_all_rows;
    ack = '1; tick; ack = '0;
    while (output_valid !== '0) tick;
  endtask

  // Load weights (all rows = wval) and activations (all = xval), then run.
  // acc_retain must be set by the caller before this task.
  task load_and_run(input logic signed [7:0] wval, input logic signed [7:0] xval);
    for (r = 0; r < ROWS; r++) begin
      wt_wr_en = 1; wt_wr_row = r[$clog2(ROWS)-1:0];
      for (c = 0; c < COLS; c++) wt_wr_data[c] = wval;
      tick;
    end
    wt_wr_en = 0;
    act_wr_en = 1;
    for (c = 0; c < COLS; c++) act_wr_data[c] = xval;
    tick; act_wr_en = 0;
    while (!ready) tick;
    start = 1; tick; start = 0;
    while (!done) tick;
    tick; // one extra tick so output_valid registers
  endtask

  // Persistent tile: ack with acc_retain=1 (suppresses array_clr on IDLE entry),
  // then start writing weights immediately so the controller leaves IDLE before
  // acc_retain can be deasserted.
  task ack_and_start_next_weights(input logic signed [7:0] wval);
    ack = '1; tick; ack = '0;
    while (output_valid !== '0) tick;
    for (r = 0; r < ROWS; r++) begin
      wt_wr_en = 1; wt_wr_row = r[$clog2(ROWS)-1:0];
      for (c = 0; c < COLS; c++) wt_wr_data[c] = wval;
      tick;
    end
    wt_wr_en = 0;
    // Controller is now in LOADING — safe to deassert acc_retain.
  endtask

  initial begin
    cyc = 0;
    rst_n = 0; wt_wr_en = 0; act_wr_en = 0; start = 0; ack = '0; acc_retain = 0;
    tick; tick; rst_n = 1; tick;

    // ── Scenario I-A: two-tile persistent accumulation ──────────────────────
    acc_retain = 1;
    load_and_run(8'h01, 8'h02);
    // Verify tile 0 partial acc is nonzero (proves accumulation occurred)
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd8) begin
        $display("FAIL I-A tile0: acc[%0d]=%0d expected 8", r, acc[r]);
        $fatal(1, "SCEN_I_RETAIN I-A tile0 assertion failed");
      end
    end

    ack_and_start_next_weights(8'h03);
    acc_retain = 0;
    act_wr_en = 1;
    for (c = 0; c < COLS; c++) act_wr_data[c] = 8'h05;
    tick; act_wr_en = 0;
    while (!ready) tick;
    start = 1; tick; start = 0;
    while (!done) tick;
    tick;

    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd68) begin
        $display("FAIL I-A tile1: acc[%0d]=%0d expected 68", r, acc[r]);
        $fatal(1, "SCEN_I_RETAIN I-A tile1 assertion failed");
      end
    end
    ack_all_rows;
    $display("PASS I-A: two-tile persistent acc=68 per row at CYC=%0d", cyc);

    // ── Scenario I-B: standalone run (acc_retain=0) ─────────────────────────
    rst_n = 0; tick; tick; rst_n = 1; tick;
    acc_retain = 0;
    load_and_run(8'h03, 8'h05);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd60) begin
        $display("FAIL I-B standalone: acc[%0d]=%0d expected 60", r, acc[r]);
        $fatal(1, "SCEN_I_RETAIN I-B assertion failed");
      end
    end
    ack_all_rows;
    $display("PASS I-B: standalone acc=60 per row at CYC=%0d", cyc);

    // ── Scenario I-C: three-tile persistent accumulation ────────────────────
    rst_n = 0; tick; tick; rst_n = 1; tick;

    acc_retain = 1;
    load_and_run(8'h01, 8'h01);
    // Verify tile 0 partial acc is nonzero
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd4) begin
        $display("FAIL I-C tile0: acc[%0d]=%0d expected 4", r, acc[r]);
        $fatal(1, "SCEN_I_RETAIN I-C tile0 assertion failed");
      end
    end

    ack_and_start_next_weights(8'h02);
    acc_retain = 1;
    act_wr_en = 1;
    for (c = 0; c < COLS; c++) act_wr_data[c] = 8'h02;
    tick; act_wr_en = 0;
    while (!ready) tick;
    start = 1; tick; start = 0;
    while (!done) tick;
    tick;
    // Verify tile 1 partial acc is nonzero (4 + 16 = 20)
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd20) begin
        $display("FAIL I-C tile1: acc[%0d]=%0d expected 20", r, acc[r]);
        $fatal(1, "SCEN_I_RETAIN I-C tile1 assertion failed");
      end
    end

    ack_and_start_next_weights(8'h03);
    acc_retain = 0;
    act_wr_en = 1;
    for (c = 0; c < COLS; c++) act_wr_data[c] = 8'h03;
    tick; act_wr_en = 0;
    while (!ready) tick;
    start = 1; tick; start = 0;
    while (!done) tick;
    tick;

    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd56) begin
        $display("FAIL I-C tile2: acc[%0d]=%0d expected 56", r, acc[r]);
        $fatal(1, "SCEN_I_RETAIN I-C tile2 assertion failed");
      end
    end
    ack_all_rows;
    $display("PASS I-C: three-tile persistent acc=56 per row at CYC=%0d", cyc);

    // ── Final summary ────────────────────────────────────────────────────────
    $display("PASS: SCEN_I_RETAIN all scenarios passed, 0 failures");
    $display("SCEN_I_RETAIN: complete at CYC=%0d", cyc);
    $finish;
  end
endmodule
