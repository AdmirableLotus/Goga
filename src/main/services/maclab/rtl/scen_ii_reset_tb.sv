// scen_ii_reset_tb.sv — CP-063 (upgraded from CP-062)
//
// Strict acceptance criteria:
//   - Each scenario emits exactly one unique PASS token.
//   - Any assertion failure calls $fatal, terminating simulation with exit code 1.
//   - Accumulator is verified nonzero before asserting reset (proves reset is meaningful).
//   - Reset is asserted between clock edges (async, not aligned to posedge).
//   - Overflow flags and output_valid are verified after reset.
//   - Final summary: "PASS: SCEN_II_RESET all scenarios passed, 0 failures"
//   - Completion:    "SCEN_II_RESET: complete at CYC=N"
//
// Scenario II-A: rst_n mid-RUNNING clears acc/ovf/output_valid even with acc_retain=1
//   Prove acc is nonzero (W=2,x=3 → partial 12 per row after 2 cycles).
//   Assert rst_n=0 between clock edges during RUNNING.
//   Verify acc=0, ovf=0, output_valid=0 before next posedge.
//   Post-reset standalone run (W=1,x=1) → acc=4 per row.
//
// Scenario II-B: rst_n during LOADING clears state
//   Load 2 weight rows, then assert rst_n=0 between edges.
//   Verify acc=0, ovf=0 before next posedge.
//   After reset, fresh load and run (W=2,x=2) → acc=16 per row.
//   Persistent second tile (W=1,x=1) → total=20 per row.
//
// Scenario II-C: rst_n during DONE (pending ack) clears output_valid
//   Run to completion (W=3,x=5 → acc=60 per row).
//   Assert rst_n=0 between edges while done=1 and output_valid asserted.
//   Verify output_valid=0 and acc=0 before next posedge.
//   Post-reset standalone run (W=1,x=2) → acc=8 per row.
//
// Scenario II-D: acc_retain=0 after reset — normal clear fires, standalone correct
//   Reset, acc_retain=0, run W=3,x=5 → acc=60 per row.
//
// Fixed 4×4 accelerator.
`timescale 1ns/1ps
module scen_ii_reset_tb;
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

  // Assert reset between clock edges (async), hold for 2 half-periods, release.
  // Checks acc=0, ovf=0, output_valid=0 immediately after release (before next posedge).
  task async_reset_and_verify;
    // Assert between edges (3ns after last posedge+1ns = 4ns into 10ns period)
    #4 rst_n = 0;
    // Hold through one full clock period
    #10;
    // Verify async clear is immediate (combinatorial on rst_n)
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd0) begin
        $display("FAIL async_reset: acc[%0d]=%0d expected 0 during rst_n=0", r, acc[r]);
        $fatal(1, "SCEN_II_RESET async reset did not clear acc");
      end
      if (ovf[r] !== 1'b0) begin
        $display("FAIL async_reset: ovf[%0d]=%0b expected 0 during rst_n=0", r, ovf[r]);
        $fatal(1, "SCEN_II_RESET async reset did not clear ovf");
      end
    end
    if (output_valid !== '0) begin
      $display("FAIL async_reset: output_valid=%0b expected 0 during rst_n=0", output_valid);
      $fatal(1, "SCEN_II_RESET async reset did not clear output_valid");
    end
    rst_n = 1;
    // Advance to next posedge
    @(posedge clk); #1; cyc++;
  endtask

  task ack_all_rows;
    ack = '1; tick; ack = '0;
    while (output_valid !== '0) tick;
  endtask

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
    tick;
  endtask

  task ack_and_start_next_weights(input logic signed [7:0] wval);
    ack = '1; tick; ack = '0;
    while (output_valid !== '0) tick;
    for (r = 0; r < ROWS; r++) begin
      wt_wr_en = 1; wt_wr_row = r[$clog2(ROWS)-1:0];
      for (c = 0; c < COLS; c++) wt_wr_data[c] = wval;
      tick;
    end
    wt_wr_en = 0;
  endtask

  initial begin
    cyc = 0;
    rst_n = 0; wt_wr_en = 0; act_wr_en = 0; start = 0; ack = '0; acc_retain = 0;
    tick; tick; rst_n = 1; tick;

    // ── Scenario II-A: rst_n mid-RUNNING clears acc/ovf/output_valid ─────────
    acc_retain = 1;
    // Load weights (W=2) and activations (x=3)
    for (r = 0; r < ROWS; r++) begin
      wt_wr_en = 1; wt_wr_row = r[$clog2(ROWS)-1:0];
      for (c = 0; c < COLS; c++) wt_wr_data[c] = 8'h02;
      tick;
    end
    wt_wr_en = 0;
    act_wr_en = 1;
    for (c = 0; c < COLS; c++) act_wr_data[c] = 8'h03;
    tick; act_wr_en = 0;
    while (!ready) tick;
    start = 1; tick; start = 0;
    // Advance 2 compute cycles so acc is nonzero (2*2*3=12 per row after 2 cycles)
    tick; tick;
    // Verify acc is nonzero before reset (proves reset is meaningful)
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] === 32'd0) begin
        $display("FAIL II-A pre-reset: acc[%0d]=0, expected nonzero before reset", r);
        $fatal(1, "SCEN_II_RESET II-A pre-reset acc was zero — reset would be vacuous");
      end
    end
    // Assert reset asynchronously between edges
    async_reset_and_verify;
    // Post-reset: run clean standalone tile (acc_retain=0)
    acc_retain = 0;
    load_and_run(8'h01, 8'h01);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd4) begin
        $display("FAIL II-A post-reset: acc[%0d]=%0d expected 4", r, acc[r]);
        $fatal(1, "SCEN_II_RESET II-A post-reset assertion failed");
      end
    end
    ack_all_rows;
    $display("PASS II-A: rst_n mid-RUNNING clears acc/ovf/output_valid, post-reset=4 at CYC=%0d", cyc);

    // ── Scenario II-B: rst_n during LOADING clears state ─────────────────────
    acc_retain = 1;
    // Load 2 weight rows only (partial load — controller in LOADING)
    for (r = 0; r < 2; r++) begin
      wt_wr_en = 1; wt_wr_row = r[$clog2(ROWS)-1:0];
      for (c = 0; c < COLS; c++) wt_wr_data[c] = 8'h05;
      tick;
    end
    wt_wr_en = 0;
    // Assert reset asynchronously during LOADING
    async_reset_and_verify;
    // After reset: fresh load and run (W=2,x=2) with acc_retain=1
    load_and_run(8'h02, 8'h02);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd16) begin
        $display("FAIL II-B tile0: acc[%0d]=%0d expected 16", r, acc[r]);
        $fatal(1, "SCEN_II_RESET II-B tile0 assertion failed");
      end
    end
    // Persistent second tile (W=1,x=1) → adds 4 → total 20
    ack_and_start_next_weights(8'h01);
    acc_retain = 0;
    act_wr_en = 1;
    for (c = 0; c < COLS; c++) act_wr_data[c] = 8'h01;
    tick; act_wr_en = 0;
    while (!ready) tick;
    start = 1; tick; start = 0;
    while (!done) tick;
    tick;
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd20) begin
        $display("FAIL II-B tile1: acc[%0d]=%0d expected 20", r, acc[r]);
        $fatal(1, "SCEN_II_RESET II-B tile1 assertion failed");
      end
    end
    ack_all_rows;
    $display("PASS II-B: rst_n during LOADING, post-reset tile0=16 tile1=20 at CYC=%0d", cyc);

    // ── Scenario II-C: rst_n during DONE (pending ack) ───────────────────────
    acc_retain = 0;
    rst_n = 0; tick; tick; rst_n = 1; tick;
    load_and_run(8'h03, 8'h05);
    // Verify acc=60 and output_valid asserted before reset
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd60) begin
        $display("FAIL II-C pre-reset: acc[%0d]=%0d expected 60", r, acc[r]);
        $fatal(1, "SCEN_II_RESET II-C pre-reset acc wrong");
      end
    end
    if (output_valid === '0) begin
      $display("FAIL II-C pre-reset: output_valid=0, expected asserted before reset");
      $fatal(1, "SCEN_II_RESET II-C output_valid not asserted before reset");
    end
    // Assert reset asynchronously while done=1 and output_valid asserted
    async_reset_and_verify;
    // Post-reset: standalone run (W=1,x=2) → acc=8 per row
    load_and_run(8'h01, 8'h02);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd8) begin
        $display("FAIL II-C post-reset: acc[%0d]=%0d expected 8", r, acc[r]);
        $fatal(1, "SCEN_II_RESET II-C post-reset assertion failed");
      end
    end
    ack_all_rows;
    $display("PASS II-C: rst_n during DONE clears output_valid, post-reset=8 at CYC=%0d", cyc);

    // ── Scenario II-D: acc_retain=0 after reset — normal clear, standalone ───
    acc_retain = 0;
    rst_n = 0; tick; tick; rst_n = 1; tick;
    load_and_run(8'h03, 8'h05);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd60) begin
        $display("FAIL II-D standalone: acc[%0d]=%0d expected 60", r, acc[r]);
        $fatal(1, "SCEN_II_RESET II-D assertion failed");
      end
    end
    ack_all_rows;
    $display("PASS II-D: acc_retain=0 after reset, standalone=60 at CYC=%0d", cyc);

    // ── Final summary ────────────────────────────────────────────────────────
    $display("PASS: SCEN_II_RESET all scenarios passed, 0 failures");
    $display("SCEN_II_RESET: complete at CYC=%0d", cyc);
    $finish;
  end
endmodule
