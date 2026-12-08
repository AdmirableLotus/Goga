// Testbench for goga_mac — CP-024 P3 corrected version.
//
// CP-024 corrections:
//   D2 — Overflow stimulus uses 133,145 steps of 127×127=16,129.
//        ceil(INT32_MAX / 16129) = 133,145; 133,145 × 16,129 = 2,147,495,705 > INT32_MAX.
//        Old count (130k) never triggered overflow: 130k × 16,129 = 2,096,770,000 < INT32_MAX.
//   D3 — $fatal used on every mismatch so the simulator exits immediately on the first failure.
//
// Clock-race fix (CP-023): inputs driven at negedge, outputs sampled at posedge+#1.
// Exit status: $finish(0) on success; $fatal exits with nonzero on any mismatch.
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

  always #5 clk = ~clk;

  longint exact_acc = 0;
  function automatic logic signed [ACC_W-1:0] wrap32(input longint x);
    return x[ACC_W-1:0];
  endfunction

  int errors = 0;

  task automatic mac_step(input logic signed [7:0] av, input logic signed [7:0] bv);
    @(negedge clk);
    a = av; b = bv; en = 1;
    @(posedge clk); #1;
    exact_acc = exact_acc + longint'(av) * longint'(bv);
    en = 0;
    if (acc !== wrap32(exact_acc)) begin
      $fatal(1, "MISMATCH step a=%0d b=%0d acc=%0d expected=%0d", av, bv, acc, wrap32(exact_acc));
    end
  endtask

  // ── T1: async reset ──────────────────────────────────────────────────────────────────────────
  task test_reset;
    @(negedge clk); a = 8'sd10; b = 8'sd10; en = 1;
    @(posedge clk); #1;
    @(negedge clk); rst_n = 0; en = 0;
    @(posedge clk); #1;
    if (acc !== 0 || ovf !== 0) begin
      $fatal(1, "FAIL reset: acc=%0d ovf=%0b (expected 0/0)", acc, ovf);
    end
    @(negedge clk); rst_n = 1;
    @(posedge clk); #1;
    exact_acc = 0;
  endtask

  // ── T2: sync clear ───────────────────────────────────────────────────────────────────────────
  task test_clear;
    @(negedge clk); a = 8'sd5; b = 8'sd5; en = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 1; en = 0;
    @(posedge clk); #1;
    if (acc !== 0 || ovf !== 0) begin
      $fatal(1, "FAIL clear: acc=%0d ovf=%0b (expected 0/0)", acc, ovf);
    end
    @(negedge clk); clr = 0;
    @(posedge clk); #1;
    exact_acc = 0;
  endtask

  // ── T3: enable gate ──────────────────────────────────────────────────────────────────────────
  task test_enable_gate;
    longint acc_before;
    @(negedge clk); a = 8'sd3; b = 8'sd3; en = 1;
    @(posedge clk); #1;
    exact_acc = exact_acc + 9;
    acc_before = acc;
    @(negedge clk); a = 8'sd99; b = 8'sd99; en = 0;
    @(posedge clk); #1;
    if (acc !== acc_before) begin
      $fatal(1, "FAIL enable gate: acc changed from %0d to %0d with en=0", acc_before, acc);
    end
    en = 0;
  endtask

  // ── T6: signed overflow — D2 corrected step count ────────────────────────────────────────────
  // ceil(INT32_MAX / 16129) = 133,145 steps guarantees overflow.
  // 133,145 × 16,129 = 2,147,495,705 > INT32_MAX (2,147,483,647).
  // Old count (130k): 130k × 16,129 = 2,096,770,000 < INT32_MAX — overflow never triggered.
  task test_signed_overflow;
    @(negedge clk); clr = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 0;
    @(posedge clk); #1;
    exact_acc = 0;
    // 133,145 steps of 127×127=16,129 → total = 2,147,495,705 > INT32_MAX → overflow guaranteed.
    for (int i = 0; i < 133145; i++) begin
      @(negedge clk); a = 8'sd127; b = 8'sd127; en = 1;
      @(posedge clk); #1;
      exact_acc = exact_acc + 16129;
      en = 0;
    end
    if (ovf !== 1) begin
      $fatal(1, "FAIL signed overflow: ovf=%0b (expected 1) acc=%0d", ovf, acc);
    end
    if (acc !== wrap32(exact_acc)) begin
      $fatal(1, "FAIL signed overflow wrap: acc=%0d expected=%0d", acc, wrap32(exact_acc));
    end
  endtask

  // ── T7: sticky overflow ──────────────────────────────────────────────────────────────────────
  task test_sticky_overflow;
    if (ovf !== 1) begin
      $fatal(1, "FAIL sticky: ovf cleared unexpectedly before sticky test");
    end
    @(negedge clk); a = 8'sd1; b = 8'sd1; en = 1;
    @(posedge clk); #1;
    exact_acc = exact_acc + 1;
    en = 0;
    if (ovf !== 1) begin
      $fatal(1, "FAIL sticky: ovf cleared by a normal step (expected sticky=1)");
    end
    @(negedge clk); clr = 1;
    @(posedge clk); #1;
    @(negedge clk); clr = 0;
    @(posedge clk); #1;
    exact_acc = 0;
    if (ovf !== 0) begin
      $fatal(1, "FAIL sticky: ovf not cleared by clr (expected 0)");
    end
  endtask

  initial begin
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

    $display("=== T4: boundary MAC steps ===");
    mac_step(8'sd127,  8'sd127);
    mac_step(-8'sd128, -8'sd128);
    mac_step(8'sd127,  -8'sd128);
    mac_step(8'sd0,    8'sd0);

    $display("=== T5: randomized steps ===");
    for (int i = 0; i < 1000; i++)
      mac_step($signed($random), $signed($random));

    $display("=== T6: signed overflow (133,145 steps — D2 corrected) ===");
    test_signed_overflow;
    $display("=== T7: sticky overflow ===");
    test_sticky_overflow;

    $display("PASS: goga_mac all tests passed (acc=%0d, ovf=%0b)", acc, ovf);
    $finish(0);
  end
endmodule
