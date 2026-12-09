// Vector-driven SW-vs-RTL equivalence testbench for goga_mac — W-07 CP-028 P4.
//
// Unlike goga_mac_tb.sv (which self-generates stimulus with $random), this testbench reads a
// DETERMINISTIC vector file produced by the TypeScript harness (maclab/hardware.ts, emitVectorFile):
// each line is one clock cycle of stimulus PLUS the expected registered outputs computed by the
// INDEPENDENT software reference. The DUT must reproduce those outputs exactly — a genuine
// software-vs-RTL equivalence check, not a self-consistency check.
//
// File format (plain decimal, whitespace-separated):
//   line 1:          <cycle count N>
//   lines 2..N+1:    rstN clr en a b expAcc expOvf
//
// Clocking matches goga_mac_tb.sv: inputs driven at negedge, outputs sampled at posedge + #1.
// Exit status: $finish(0) on success; $fatal (nonzero) on the first mismatch or file error.
//
// Run on a toolchain-capable host (the vector file path is passed via a plusarg):
//   iverilog -g2012 -o goga_mac_vec_tb.vvp goga_mac.sv goga_mac_vec_tb.sv \
//     && vvp goga_mac_vec_tb.vvp +vectors=goga_mac_vectors.txt

`timescale 1ns/1ps
module goga_mac_vec_tb;
  localparam int ACC_W = 32;

  logic clk = 0, rst_n = 1, en = 0, clr = 0;
  logic signed [7:0]        a = 0, b = 0;
  logic signed [ACC_W-1:0]  acc;
  logic                     ovf;

  goga_mac #(.ACC_W(ACC_W)) dut (.clk, .rst_n, .en, .clr, .a, .b, .acc, .ovf);

  always #5 clk = ~clk;

  integer fd, code, n, i;
  int rstn_i, clr_i, en_i, a_i, b_i, exp_acc, exp_ovf;
  string vecfile;

  initial begin
    if (!$value$plusargs("vectors=%s", vecfile)) vecfile = "goga_mac_vectors.txt";
    fd = $fopen(vecfile, "r");
    if (fd == 0) $fatal(1, "cannot open vector file '%s'", vecfile);

    code = $fscanf(fd, "%d\n", n);
    if (code != 1) $fatal(1, "bad vector header (code=%0d)", code);
    $display("=== goga_mac_vec_tb: %0d cycles from %s ===", n, vecfile);

    for (i = 0; i < n; i++) begin
      code = $fscanf(fd, "%d %d %d %d %d %d %d\n", rstn_i, clr_i, en_i, a_i, b_i, exp_acc, exp_ovf);
      if (code != 7) $fatal(1, "bad vector line %0d (code=%0d)", i, code);

      @(negedge clk);
      rst_n = rstn_i[0];
      clr   = clr_i[0];
      en    = en_i[0];
      a     = a_i[7:0];
      b     = b_i[7:0];

      @(posedge clk); #1;

      if (acc !== exp_acc)
        $fatal(1, "MISMATCH cycle %0d: acc=%0d expected=%0d (rst_n=%0d clr=%0d en=%0d a=%0d b=%0d)",
               i, acc, exp_acc, rstn_i, clr_i, en_i, a_i, b_i);
      if (ovf !== exp_ovf[0])
        $fatal(1, "MISMATCH cycle %0d: ovf=%0b expected=%0b (acc=%0d)", i, ovf, exp_ovf[0], acc);
    end

    $fclose(fd);
    $display("PASS: goga_mac_vec_tb matched the software reference on %0d cycles (acc=%0d, ovf=%0b)", n, acc, ovf);
    $finish(0);
  end
endmodule
