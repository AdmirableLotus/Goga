// sat_probe_tb.sv — W-07 CP-054
// Standalone saturation probe for goga_mac with SATURATE=1.
//
// Drives the MAC unit directly (not through the accelerator) to prove genuine
// INT32 overflow saturation in both directions.
//
// Positive overflow: 133146 × (127×127=16129) = 2,147,467,434 < INT32_MAX
//                    133147th step: 2,147,467,434 + 16129 = 2,147,483,563 > INT32_MAX
//                    → SATURATE=1 must clamp to INT32_MAX (2147483647), ovf=1
//                    → SATURATE=0 must wrap to a negative value, ovf=1
//
// Negative overflow: 133146 × ((-128)×127 = -16256) = -2,163,597,376 < INT32_MIN
//                    → SATURATE=1 must clamp to INT32_MIN (-2147483648), ovf=1
//                    → SATURATE=0 must wrap to a positive value, ovf=1
//
// Recovery: after saturation, add opposite-signed product; acc must stay at
//           INT32_MAX (saturate) or wrapped value (wrap) — ovf stays sticky.
//
// Emits labelled lines for each phase so the TypeScript test can grep them.

`timescale 1ns/1ps
module sat_probe_tb;

  parameter bit SATURATE = 1;
  localparam int ACC_W   = 32;
  localparam int INT32_MAX =  2147483647;
  localparam int INT32_MIN = -2147483648;

  logic clk = 0;
  logic rst_n, en, clr;
  logic signed [7:0] a, b;
  logic signed [ACC_W-1:0] acc;
  logic ovf;

  goga_mac #(.ACC_W(ACC_W), .SATURATE(SATURATE)) dut (
    .clk(clk), .rst_n(rst_n), .en(en), .clr(clr), .a(a), .b(b), .acc(acc), .ovf(ovf)
  );

  always #5 clk = ~clk;

  integer i;
  integer step_count;

  // Reset helper
  task do_reset;
    rst_n = 0; en = 0; clr = 0; a = 0; b = 0;
    @(posedge clk); @(posedge clk);
    rst_n = 1;
    @(posedge clk); #1;
  endtask

  // Accumulate n cycles of a*b
  task accumulate(input integer n, input integer av, input integer bv);
    integer k;
    a = av[7:0]; b = bv[7:0]; en = 1;
    for (k = 0; k < n; k++) begin
      @(posedge clk); #1;
    end
    en = 0;
    @(posedge clk); #1;
  endtask

  initial begin
    // ── Phase 1: positive overflow ────────────────────────────────────────────
    // 133146 steps of 127*127=16129: sum = 2,147,467,434 (just below INT32_MAX)
    // 133147th step pushes over INT32_MAX
    do_reset();
    accumulate(133147, 127, 127);
    $display("POS_OVF: acc=%0d ovf=%0b SATURATE=%0b", acc, ovf, SATURATE);
    if (SATURATE) begin
      if (acc !== INT32_MAX)
        $fatal(1, "POS_OVF FAIL: expected INT32_MAX=%0d got %0d", INT32_MAX, acc);
      if (!ovf)
        $fatal(1, "POS_OVF FAIL: ovf not set");
      $display("POS_OVF PASS: acc=INT32_MAX ovf=1");
    end else begin
      // wrap: must NOT equal INT32_MAX (it wrapped)
      if (acc === INT32_MAX)
        $fatal(1, "WRAP POS_OVF FAIL: acc should have wrapped, not saturated");
      if (!ovf)
        $fatal(1, "WRAP POS_OVF FAIL: ovf not set");
      $display("WRAP_POS_OVF PASS: acc=%0d (wrapped) ovf=1", acc);
    end

    // ── Phase 2: positive overflow recovery (sticky ovf) ─────────────────────
    // Add one negative product — acc changes but ovf stays sticky
    a = -127; b = 127; en = 1;
    @(posedge clk); #1; en = 0;
    @(posedge clk); #1;
    $display("POS_RECOVERY: acc=%0d ovf=%0b", acc, ovf);
    if (!ovf)
      $fatal(1, "POS_RECOVERY FAIL: ovf cleared (must be sticky)");
    $display("POS_RECOVERY PASS: ovf still sticky");

    // ── Phase 3: negative overflow ────────────────────────────────────────────
    // (-128)*127 = -16256 per step.
    // Exact crossing: 132105 steps gives -2,147,498,880 < INT32_MIN=-2,147,483,648.
    do_reset();
    accumulate(132105, -128, 127);
    $display("NEG_OVF: acc=%0d ovf=%0b SATURATE=%0b", acc, ovf, SATURATE);
    if (SATURATE) begin
      if (acc !== INT32_MIN)
        $fatal(1, "NEG_OVF FAIL: expected INT32_MIN=%0d got %0d", INT32_MIN, acc);
      if (!ovf)
        $fatal(1, "NEG_OVF FAIL: ovf not set");
      $display("NEG_OVF PASS: acc=INT32_MIN ovf=1");
    end else begin
      if (acc === INT32_MIN)
        $fatal(1, "WRAP NEG_OVF FAIL: acc should have wrapped, not saturated");
      if (!ovf)
        $fatal(1, "WRAP NEG_OVF FAIL: ovf not set");
      $display("WRAP_NEG_OVF PASS: acc=%0d (wrapped) ovf=1", acc);
    end

    // ── Phase 4: reset clears acc and ovf ────────────────────────────────────
    do_reset();
    $display("AFTER_RESET: acc=%0d ovf=%0b", acc, ovf);
    if (acc !== 0)
      $fatal(1, "RESET FAIL: acc=%0d expected 0", acc);
    if (ovf !== 0)
      $fatal(1, "RESET FAIL: ovf=%0b expected 0", ovf);
    $display("RESET PASS: acc=0 ovf=0");

    // ── Phase 5: wrap vs saturate diverge ────────────────────────────────────
    // After reset, accumulate 133147 steps again and record acc
    accumulate(133147, 127, 127);
    $display("DIVERGE_CHECK: acc=%0d ovf=%0b SATURATE=%0b", acc, ovf, SATURATE);
    if (SATURATE && acc !== INT32_MAX)
      $fatal(1, "DIVERGE FAIL: SATURATE=1 expected INT32_MAX got %0d", acc);
    if (!SATURATE && acc === INT32_MAX)
      $fatal(1, "DIVERGE FAIL: SATURATE=0 should not equal INT32_MAX");

    $display("PASS: sat_probe_tb SATURATE=%0b all phases passed", SATURATE);
    $finish;
  end

endmodule
