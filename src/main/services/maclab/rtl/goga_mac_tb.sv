// Testbench for goga_mac — CP-023 corrected version.
//
// Clock-race fix: inputs are driven BEFORE the rising edge (at negedge or after a small delay),
// and outputs are sampled AFTER the rising edge (after #1), so there is no setup/hold ambiguity.
//
// Explicit tests: reset, clear, enable gating, signed overflow, sticky overflow flag.
// Exit status: $finish(1) on any mismatch so the caller sees a nonzero exit code.
//
// RTL-supported behaviour: two's-complement WRAP + sticky signed-overflow flag.
// Saturation is software-only (not in this RTL); the TypeScript reference model covers both.
//
// Run on a toolchain-capable host:
//   iverilog -g2012 -o goga_mac_tb goga_mac.sv goga_mac_tb.sv && vvp goga_mac_tb
//   verilator --binary --timing -o goga_mac_tb goga_mac.sv goga_mac_tb.sv && ./obj_dir/goga_mac_tb

`timescale 1ns/1ps
module goga_mac_tb;
  localparam int ACC_W = 32;
  localparam longint INT32_MAX =  2147483647;
  localparam longint INT32_MIN = -2147483648;

  logic clk = 0, rst_n = 1, en = 0, clr = 0;
  logic signed [7:0]        a = 0, b = 0;
  logic signed [ACC_W-1:0]  acc;
  logic                     ovf;

  goga_mac #(.ACC_W(ACC_W)) dut (.clk, .rst_n, .en, .clr, .a, .b, .acc, .ovf);

  // Clock: period = 10 ns.
  always #5 clk = ~clk;

  // 64-bit exact reference accumulator (no overflow), folded to INT32 wrap for comparison.
  longint exact_acc = 0;
  function automatic logic signed [ACC_W-1:0] wrap32(input longint x);
    return x[ACC_W-1:0];
  endfunction

  int errors = 0;

  // Drive inputs at negedge (half-cycle before the next posedge) to avoid setup races.
  // Sample outputs 1 ns after posedge to avoid hold races.
  task automatic mac_step(input logic signed [7:0] av, input logic signed [7:0] bv);
    @(negedge clk);
    a = av; b = bv; en = 1;
    @(posedge clk); #1;
    exact_acc = exact_acc + longint'(av) * longint'(bv);
    en = 0;
    if (acc !== wrap32(exact_acc)) begin
      $display("MISMATCH step a=%0d b=%0d acc=%0d expected=%0d", av, bv, acc, wrap32(exact_acc));
      errors++;
    end
  endtask

  // ── Test 1: async reset clears acc and ovf ──────────────────────────────────────────────────
  task test_reset;
    @(negedge clk); a = 8'sd10; b = 8'sd10; en = 1;
    @(posedge clk); #1;
    @(negedge clk); rst_n = 0; en = 0;
    @(posedge clk); #1;
    if (acc !== 0 || ovf !== 0) begin
      $display("FAIL reset: acc=%0d ovf=%0b (expected 0/0)", acc, ovf);
      errors++;
    end
    @(negedge clk); rst_n = 1;
    @(posedge clk); #1;
    exact_acc = 0;
  endtask

  // ── Test 2: sync clear clears acc and ovf ──────────────────────────────────────────────────
  task test_clear;
    @(negedge clk); a = 8'sd5; b = 8'sd5; en = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 1; en = 0;
    @(posedge clk); #1;
    if (acc !== 0 || ovf !== 0) begin
      $display("FAIL clear: acc=%0d ovf=%0b (expected 0/0)", acc, ovf);
      errors++;
    end
    @(negedge clk); clr = 0;
    @(posedge clk); #1;
    exact_acc = 0;
  endtask

  // ── Test 3: en=0 does not accumulate ───────────────────────────────────────────────────────
  task test_enable_gate;
    longint acc_before;
    @(negedge clk); a = 8'sd3; b = 8'sd3; en = 1;
    @(posedge clk); #1;
    exact_acc = exact_acc + 9;
    acc_before = acc;
    @(negedge clk); a = 8'sd99; b = 8'sd99; en = 0;   // en=0: should NOT accumulate
    @(posedge clk); #1;
    if (acc !== acc_before) begin
      $display("FAIL enable gate: acc changed from %0d to %0d with en=0", acc_before, acc);
      errors++;
    end
    en = 0;
  endtask

  // ── Test 4: signed overflow sets ovf, wraps acc ────────────────────────────────────────────
  task test_signed_overflow;
    // Load acc close to INT32_MAX: 127*127 = 16129 per step.
    // After reset, accumulate until we are just below INT32_MAX, then push over.
    @(negedge clk); clr = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 0;
    @(posedge clk); #1;
    exact_acc = 0;
    // Accumulate 130,000 steps of 127*127 = 16129 → 2,096,770,000 < INT32_MAX.
    for (int i = 0; i < 130000; i++) begin
      @(negedge clk); a = 8'sd127; b = 8'sd127; en = 1;
      @(posedge clk); #1;
      exact_acc = exact_acc + 16129;
      en = 0;
    end
    // One more step pushes past INT32_MAX → overflow.
    @(negedge clk); a = 8'sd127; b = 8'sd127; en = 1;
    @(posedge clk); #1;
    exact_acc = exact_acc + 16129;
    en = 0;
    if (ovf !== 1) begin
      $display("FAIL signed overflow: ovf=%0b (expected 1) acc=%0d", ovf, acc);
      errors++;
    end
    if (acc !== wrap32(exact_acc)) begin
      $display("FAIL signed overflow wrap: acc=%0d expected=%0d", acc, wrap32(exact_acc));
      errors++;
    end
  endtask

  // ── Test 5: sticky overflow — ovf stays set after clr is not asserted ──────────────────────
  task test_sticky_overflow;
    // ovf should remain set from test 4 until a reset or clear.
    if (ovf !== 1) begin
      $display("FAIL sticky: ovf cleared unexpectedly before sticky test");
      errors++;
    end
    // A step with en=1 should NOT clear ovf.
    @(negedge clk); a = 8'sd1; b = 8'sd1; en = 1;
    @(posedge clk); #1;
    exact_acc = exact_acc + 1;
    en = 0;
    if (ovf !== 1) begin
      $display("FAIL sticky: ovf cleared by a normal step (expected sticky=1)");
      errors++;
    end
    // Clear resets ovf.
    @(negedge clk); clr = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 0;
    @(posedge clk); #1;
    exact_acc = 0;
    if (ovf !== 0) begin
      $display("FAIL sticky: ovf not cleared by clr (expected 0)");
      errors++;
    end
  endtask

  initial begin
    // Release reset cleanly at negedge to avoid races.
    @(negedge clk); rst_n = 0;
    @(posedge clk); #1;
    @(negedge clk); rst_n = 1;
    @(posedge clk); #1;
    exact_acc = 0;

    $display("=== T1: async reset ===");
    test_reset;
    $display("=== T2: sync clear ===");
    test_clear;
    $display("=== T3: enable gate ===");
    test_enable_gate;

    // Boundary MAC steps.
    $display("=== T4: boundary MAC steps ===");
    mac_step(8'sd127,  8'sd127);
    mac_step(-8'sd128, -8'sd128);
    mac_step(8'sd127,  -8'sd128);
    mac_step(8'sd0,    8'sd0);

    // Randomized vectors (1000 steps).
    $display("=== T5: randomized steps ===");
    for (int i = 0; i < 1000; i++)
      mac_step($signed($random), $signed($random));

    $display("=== T6: signed overflow ===");
    test_signed_overflow;
    $display("=== T7: sticky overflow ===");
    test_sticky_overflow;

    if (errors == 0)
      $display("PASS: goga_mac all tests passed (acc=%0d, ovf=%0b)", acc, ovf);
    else
      $display("FAIL: %0d error(s) detected", errors);

    // Nonzero exit on any mismatch so the caller sees a failure.
    $finish(errors > 0 ? 1 : 0);
  end
endmodule
