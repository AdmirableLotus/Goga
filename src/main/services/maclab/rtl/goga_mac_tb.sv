// Testbench for goga_mac. Self-checking against a 64-bit exact reference accumulator, then folded to
// the INT32 wrap value — the same check the TypeScript verifier performs. Intended for iverilog/
// verilator/ModelSim; this repository has no RTL toolchain, so it is a design artifact, not a run
// (see docs/engineering/W07-goga-mac.md). Run elsewhere with, e.g.:
//   iverilog -g2012 -o goga_mac_tb goga_mac.sv goga_mac_tb.sv && vvp goga_mac_tb

`timescale 1ns/1ps
module goga_mac_tb;
  localparam int ACC_W = 32;

  logic clk = 0, rst_n = 0, en = 0, clr = 0;
  logic signed [7:0] a, b;
  logic signed [ACC_W-1:0] acc;
  logic ovf;

  goga_mac #(.ACC_W(ACC_W)) dut (.clk, .rst_n, .en, .clr, .a, .b, .acc, .ovf);

  always #5 clk = ~clk;

  // 64-bit exact reference (no overflow), folded to INT32 for comparison.
  longint exact;
  function automatic logic signed [ACC_W-1:0] wrap32(input longint x);
    return x[ACC_W-1:0];
  endfunction

  int errors = 0;
  task automatic step(input logic signed [7:0] av, input logic signed [7:0] bv);
    begin
      a = av; b = bv; en = 1;
      @(posedge clk);
      exact = exact + av * bv;
      en = 0;
      #1;
      if (acc !== wrap32(exact)) begin
        $display("MISMATCH a=%0d b=%0d acc=%0d expected=%0d", av, bv, acc, wrap32(exact));
        errors++;
      end
    end
  endtask

  initial begin
    rst_n = 0; @(posedge clk); rst_n = 1; clr = 1; @(posedge clk); clr = 0; exact = 0;
    // Boundary values.
    step(8'sd127, 8'sd127);
    step(-8'sd128, -8'sd128);
    step(8'sd127, -8'sd128);
    step(8'sd0, 8'sd0);
    // Randomized vectors.
    for (int i = 0; i < 1000; i++) step($signed($random), $signed($random));
    if (errors == 0) $display("PASS: goga_mac matches the exact reference (acc=%0d, ovf=%0b)", acc, ovf);
    else             $display("FAIL: %0d mismatches", errors);
    $finish;
  end
endmodule
