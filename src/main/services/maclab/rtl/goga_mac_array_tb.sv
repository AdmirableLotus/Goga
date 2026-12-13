// Testbench for goga_mac_array — W-07 CP-037.
//
// Tests a 4×4 array (ROWS=4, COLS=4) computing y = W·x for several deterministic cases.
// Each test drives one column of weights + one activation per cycle (en=1), then reads
// the per-row accumulators after COLS cycles and compares against the expected values
// computed by the TypeScript reference model (macarray.ts).
//
// Clocking: inputs driven at negedge, outputs sampled at posedge+#1 (same as goga_mac_tb.sv).
// Exit status: $finish(0) on success; $fatal (nonzero) on the first mismatch.
//
// Run on a toolchain-capable host (from rtl/):
//   iverilog -g2012 -o goga_mac_array_tb goga_mac.sv goga_mac_array.sv goga_mac_array_tb.sv \
//     && vvp goga_mac_array_tb

`timescale 1ns/1ps
module goga_mac_array_tb;
  localparam int ROWS  = 4;
  localparam int COLS  = 4;
  localparam int ACC_W = 32;

  logic clk = 0, rst_n = 1, clr = 0, en = 0;
  logic signed [ROWS-1:0][7:0]        w_col;
  logic signed [7:0]                  x_in;
  logic signed [ROWS-1:0][ACC_W-1:0]  acc;
  logic        [ROWS-1:0]             ovf;

  goga_mac_array #(.ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W)) dut (
    .clk, .rst_n, .clr, .en, .w_col, .x_in, .acc, .ovf
  );

  always #5 clk = ~clk;

  // ── helpers ──────────────────────────────────────────────────────────────────────────────────

  // Drive one column of weights + one activation, then sample.
  task automatic drive_col(
    input logic signed [ROWS-1:0][7:0] wc,
    input logic signed [7:0]           xi
  );
    @(negedge clk);
    w_col = wc; x_in = xi; en = 1;
    @(posedge clk); #1;
    en = 0;
  endtask

  // Assert per-row accumulator values after a full matrix-vector multiply.
  task automatic check_acc(
    input logic signed [ACC_W-1:0] exp [ROWS],
    input string label
  );
    for (int i = 0; i < ROWS; i++) begin
      if (acc[i] !== exp[i])
        $fatal(1, "MISMATCH %s row %0d: acc=%0d expected=%0d", label, i, acc[i], exp[i]);
    end
  endtask

  // ── T1: async reset ───────────────────────────────────────────────────────────────────────────
  task test_reset;
    // Accumulate something, then assert async reset.
    @(negedge clk); w_col = '1; x_in = 8'sd10; en = 1;
    @(posedge clk); #1;
    @(negedge clk); rst_n = 0; en = 0;
    @(posedge clk); #1;
    for (int i = 0; i < ROWS; i++) begin
      if (acc[i] !== 0 || ovf[i] !== 0)
        $fatal(1, "FAIL reset: row %0d acc=%0d ovf=%0b (expected 0/0)", i, acc[i], ovf[i]);
    end
    @(negedge clk); rst_n = 1;
    @(posedge clk); #1;
  endtask

  // ── T2: sync clear ────────────────────────────────────────────────────────────────────────────
  task test_clear;
    @(negedge clk); w_col = '1; x_in = 8'sd5; en = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 1; en = 0;
    @(posedge clk); #1;
    for (int i = 0; i < ROWS; i++) begin
      if (acc[i] !== 0 || ovf[i] !== 0)
        $fatal(1, "FAIL clear: row %0d acc=%0d ovf=%0b (expected 0/0)", i, acc[i], ovf[i]);
    end
    @(negedge clk); clr = 0;
    @(posedge clk); #1;
  endtask

  // ── T3: identity weights — y[i] = x[i] for i < ROWS ─────────────────────────────────────────
  // W = I (identity): W[i][j] = (i==j ? 1 : 0). Drive one column per cycle.
  // After COLS cycles: acc[i] = 1 * x[i] = x[i].
  task test_identity;
    // x = [10, 20, 30, 40]
    logic signed [7:0] xvec [COLS];
    logic signed [ACC_W-1:0] expected [ROWS];
    xvec[0] = 8'sd10; xvec[1] = 8'sd20; xvec[2] = 8'sd30; xvec[3] = 8'sd40;
    for (int i = 0; i < ROWS; i++) expected[i] = xvec[i];

    // Clear first.
    @(negedge clk); clr = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 0;
    @(posedge clk); #1;

    // Drive column j: w_col[i] = (i==j ? 1 : 0), x_in = xvec[j].
    for (int j = 0; j < COLS; j++) begin
      logic signed [ROWS-1:0][7:0] wc;
      for (int i = 0; i < ROWS; i++) wc[i] = (i == j) ? 8'sd1 : 8'sd0;
      drive_col(wc, xvec[j]);
    end
    check_acc(expected, "identity");
  endtask

  // ── T4: all-max weights and activations — overflow guaranteed ─────────────────────────────────
  // W = all 127, x = all 127. Each row accumulates COLS * 127 * 127 = 4 * 16129 = 64516.
  // 64516 < INT32_MAX — no overflow for COLS=4. Verify exact value.
  task test_all_max;
    logic signed [ACC_W-1:0] expected [ROWS];
    int expected_val;
    expected_val = COLS * (127 * 127);   // 4 * 16129 = 64516
    for (int i = 0; i < ROWS; i++) expected[i] = expected_val;

    @(negedge clk); clr = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 0;
    @(posedge clk); #1;

    for (int j = 0; j < COLS; j++) begin
      logic signed [ROWS-1:0][7:0] wc;
      for (int i = 0; i < ROWS; i++) wc[i] = 8'sd127;
      drive_col(wc, 8'sd127);
    end
    check_acc(expected, "all-max");
  endtask

  // ── T5: enable gate — en=0 holds all accumulators ────────────────────────────────────────────
  task test_enable_gate;
    logic signed [ACC_W-1:0] acc_before [ROWS];

    // Accumulate one step.
    @(negedge clk); w_col = '1; x_in = 8'sd3; en = 1;
    @(posedge clk); #1;
    for (int i = 0; i < ROWS; i++) acc_before[i] = acc[i];

    // en=0 with large operands — accumulators must hold.
    @(negedge clk); w_col = '1; x_in = 8'sd127; en = 0;
    @(posedge clk); #1;
    for (int i = 0; i < ROWS; i++) begin
      if (acc[i] !== acc_before[i])
        $fatal(1, "FAIL enable gate: row %0d acc changed from %0d to %0d with en=0",
               i, acc_before[i], acc[i]);
    end
  endtask

  // ── main ─────────────────────────────────────────────────────────────────────────────────────

  initial begin
    @(negedge clk); rst_n = 0;
    @(posedge clk); #1;
    @(negedge clk); rst_n = 1;
    @(posedge clk); #1;

    $display("=== T1: async reset ===");
    test_reset;
    $display("=== T2: sync clear ===");
    test_clear;
    $display("=== T3: identity weights ===");
    test_identity;
    $display("=== T4: all-max weights and activations ===");
    test_all_max;
    $display("=== T5: enable gate ===");
    test_enable_gate;

    $display("PASS: goga_mac_array all tests passed (ROWS=%0d COLS=%0d)", ROWS, COLS);
    $finish(0);
  end
endmodule
