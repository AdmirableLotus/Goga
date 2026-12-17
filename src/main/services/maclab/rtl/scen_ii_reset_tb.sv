// scen_ii_reset_tb.sv — CP-062 Scenario II: acc_retain reset-isolation
//
// Verifies that rst_n always overrides acc_retain:
//   array_clr = idle_out & rst_n & ~acc_retain
//   When rst_n=0, the MAC async reset fires regardless of acc_retain.
//   When rst_n=1 and acc_retain=1, array_clr is suppressed in IDLE.
//
// Scenario II-A: rst_n mid-run clears acc even with acc_retain=1
//   Run tile 0 (W=2, x=3, acc_retain=1) → partial acc = 4*2*3 = 24 per row.
//   Assert rst_n=0 during RUNNING (before done).
//   After reset, acc must be 0 (async reset wins over acc_retain).
//   Then run a clean standalone tile (W=1, x=1, acc_retain=0) → acc = 4 per row.
//
// Scenario II-B: acc_retain=1 held across rst_n pulse — reset clears, tile runs from 0
//   Assert rst_n=0 then rst_n=1 with acc_retain=1 still asserted.
//   Run a tile (W=2, x=2, acc_retain=1) — acc_retain suppresses array_clr in IDLE,
//   but async reset already cleared acc to 0, so result = 4*2*2 = 16 per row.
//   Then run a second tile (W=1, x=1, acc_retain=0) → adds 4 → total = 20 per row.
//
// Scenario II-C: acc_retain=0 after reset — normal clear fires, standalone result correct
//   Reset, acc_retain=0, run W=3, x=5 → acc = 4*3*5 = 60 per row.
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
  integer fail_count;
  task tick; @(posedge clk); #1; cyc++; endtask

  task do_reset;
    rst_n = 0; tick; tick; rst_n = 1; tick;
  endtask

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
    tick;
  endtask

  // Persistent tile: ack with acc_retain=1, immediately start next weights.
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
    cyc = 0; fail_count = 0;
    rst_n = 0; wt_wr_en = 0; act_wr_en = 0; start = 0; ack = '0; acc_retain = 0;
    tick; tick; rst_n = 1; tick;

    // ── Scenario II-A: rst_n mid-run clears acc even with acc_retain=1 ──────
    // Start tile 0 with acc_retain=1 (W=2, x=3).
    acc_retain = 1;
    // Load weights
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
    // Assert rst_n=0 during RUNNING (after 2 compute cycles)
    tick; tick;
    rst_n = 0; tick; tick; rst_n = 1; tick;
    // After reset: acc must be 0 regardless of acc_retain
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd0) begin
        $display("FAIL II-A reset: acc[%0d]=%0d expected 0 after rst_n", r, acc[r]);
        fail_count++;
      end
    end
    // Now run a clean standalone tile (acc_retain=0) to confirm normal operation
    acc_retain = 0;
    load_and_run(8'h01, 8'h01);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd4) begin
        $display("FAIL II-A post-reset: acc[%0d]=%0d expected 4", r, acc[r]);
        fail_count++;
      end
    end
    ack_all_rows;

    if (fail_count == 0)
      $display("PASS II-A: rst_n clears acc mid-run, post-reset standalone=4 at CYC=%0d", cyc);

    // ── Scenario II-B: acc_retain=1 held across rst_n — reset clears, tile from 0 ──
    // Reset with acc_retain=1 still asserted.
    acc_retain = 1;
    rst_n = 0; tick; tick; rst_n = 1; tick;
    // acc is 0 from async reset. acc_retain=1 suppresses array_clr in IDLE,
    // but that's fine — acc is already 0 from reset.
    // Run tile 0 (W=2, x=2) — should accumulate from 0 → 4*2*2 = 16 per row.
    load_and_run(8'h02, 8'h02);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd16) begin
        $display("FAIL II-B tile0: acc[%0d]=%0d expected 16", r, acc[r]);
        fail_count++;
      end
    end
    // Ack tile 0 with acc_retain=1, start tile 1 (W=1, x=1) → adds 4 → total 20.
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
        fail_count++;
      end
    end
    ack_all_rows;

    if (fail_count == 0)
      $display("PASS II-B: acc_retain=1 across reset, tile0=16 tile1=20 at CYC=%0d", cyc);

    // ── Scenario II-C: acc_retain=0 after reset — normal clear, standalone correct ──
    acc_retain = 0;
    rst_n = 0; tick; tick; rst_n = 1; tick;
    load_and_run(8'h03, 8'h05);
    for (r = 0; r < ROWS; r++) begin
      if (acc[r] !== 32'd60) begin
        $display("FAIL II-C standalone: acc[%0d]=%0d expected 60", r, acc[r]);
        fail_count++;
      end
    end
    ack_all_rows;

    if (fail_count == 0)
      $display("PASS II-C: acc_retain=0 after reset, standalone=60 at CYC=%0d", cyc);

    // ── Final summary ────────────────────────────────────────────────────────
    if (fail_count == 0)
      $display("PASS: SCEN_II_RESET all scenarios passed, %0d failures", fail_count);
    else
      $display("FAIL: SCEN_II_RESET %0d failure(s)", fail_count);

    $display("SCEN_II_RESET: complete at CYC=%0d", cyc);
    $finish;
  end
endmodule
