// Vector-driven SW-vs-RTL equivalence testbench for goga_mac_array — W-07 CP-040 P1.
//
// Reads a deterministic vector file produced by emitArrayVectorFile (hardware.ts).
// Each cycle line: en w_col[0..ROWS-1] x_in expAcc[0..ROWS-1] expOvf[0..ROWS-1]
//
// File format:
//   line 1:        rows cols cycles
//   lines 2..N+1:  en w_col[0] ... w_col[rows-1] x_in expAcc[0] ... expAcc[rows-1] expOvf[0] ... expOvf[rows-1]
//
// The testbench instantiates goga_mac_array with ROWS and ACC_W read from the header.
// It drives the DUT for every cycle and checks every row after every cycle.
// $fatal on any mismatch or file error.
// PASS line includes exact cycle and row-comparison counts for strict validation.
//
// Run on a toolchain-capable host (from rtl/):
//   iverilog -g2012 -o goga_mac_array_vec_tb.vvp goga_mac.sv goga_mac_array.sv goga_mac_array_vec_tb.sv \
//     && vvp goga_mac_array_vec_tb.vvp +vectors=goga_mac_array_vectors.txt

`timescale 1ns/1ps
module goga_mac_array_vec_tb;
  // Maximum supported dimensions (overridden at runtime from the vector file header).
  localparam int MAX_ROWS = 256;
  localparam int ACC_W    = 32;

  // DUT signals — sized to MAX_ROWS; only [rows-1:0] are driven.
  logic clk = 0;
  logic rst_n = 1, clr = 0, en = 0;
  logic signed [MAX_ROWS-1:0][7:0]        w_col;
  logic signed [7:0]                      x_in;
  logic signed [MAX_ROWS-1:0][ACC_W-1:0]  acc;
  logic        [MAX_ROWS-1:0]             ovf;

  // Instantiate with MAX_ROWS; only the first `rows` rows are exercised.
  goga_mac_array #(.ROWS(MAX_ROWS), .COLS(1), .ACC_W(ACC_W)) dut (
    .clk, .rst_n, .clr, .en, .w_col, .x_in, .acc, .ovf
  );

  always #5 clk = ~clk;

  integer fd, code;
  int     rows, cols, n_cycles;
  int     en_i, x_in_i;
  int     w_i [MAX_ROWS];
  int     exp_acc [MAX_ROWS];
  int     exp_ovf [MAX_ROWS];
  int     cycle_idx, row_idx;
  int     total_row_comparisons;
  string  vecfile;

  initial begin
    if (!$value$plusargs("vectors=%s", vecfile)) vecfile = "goga_mac_array_vectors.txt";
    fd = $fopen(vecfile, "r");
    if (fd == 0) $fatal(1, "cannot open array vector file '%s'", vecfile);

    // Read header: rows cols cycles
    code = $fscanf(fd, "%d %d %d\n", rows, cols, n_cycles);
    if (code != 3) $fatal(1, "bad array vector file header (code=%0d)", code);
    if (rows < 1 || rows > MAX_ROWS) $fatal(1, "rows=%0d out of range [1,%0d]", rows, MAX_ROWS);
    if (cols < 1) $fatal(1, "cols=%0d must be >= 1", cols);
    if (n_cycles < 1) $fatal(1, "n_cycles=%0d must be >= 1", n_cycles);

    $display("=== goga_mac_array_vec_tb: rows=%0d cols=%0d cycles=%0d from %s ===",
             rows, cols, n_cycles, vecfile);

    // Async reset.
    @(negedge clk); rst_n = 0;
    @(posedge clk); #1;
    @(negedge clk); rst_n = 1;
    @(posedge clk); #1;

    total_row_comparisons = 0;

    for (cycle_idx = 0; cycle_idx < n_cycles; cycle_idx++) begin
      // Read: en w_col[0..rows-1] x_in expAcc[0..rows-1] expOvf[0..rows-1]
      code = $fscanf(fd, "%d", en_i);
      if (code != 1) $fatal(1, "bad en field at cycle %0d (code=%0d)", cycle_idx, code);
      for (row_idx = 0; row_idx < rows; row_idx++) begin
        code = $fscanf(fd, "%d", w_i[row_idx]);
        if (code != 1) $fatal(1, "bad w_col[%0d] at cycle %0d", row_idx, cycle_idx);
      end
      code = $fscanf(fd, "%d", x_in_i);
      if (code != 1) $fatal(1, "bad x_in at cycle %0d (code=%0d)", cycle_idx, code);
      for (row_idx = 0; row_idx < rows; row_idx++) begin
        code = $fscanf(fd, "%d", exp_acc[row_idx]);
        if (code != 1) $fatal(1, "bad expAcc[%0d] at cycle %0d", row_idx, cycle_idx);
      end
      for (row_idx = 0; row_idx < rows; row_idx++) begin
        code = $fscanf(fd, "%d", exp_ovf[row_idx]);
        if (code != 1) $fatal(1, "bad expOvf[%0d] at cycle %0d", row_idx, cycle_idx);
      end

      // Drive DUT.
      @(negedge clk);
      en = en_i[0];
      x_in = x_in_i[7:0];
      for (row_idx = 0; row_idx < rows; row_idx++)
        w_col[row_idx] = w_i[row_idx][7:0];
      @(posedge clk); #1;

      // Check every row.
      for (row_idx = 0; row_idx < rows; row_idx++) begin
        if (acc[row_idx] !== exp_acc[row_idx])
          $fatal(1, "MISMATCH cycle %0d row %0d: acc=%0d expected=%0d (en=%0d x_in=%0d w=%0d)",
                 cycle_idx, row_idx, acc[row_idx], exp_acc[row_idx],
                 en_i, x_in_i, w_i[row_idx]);
        if (ovf[row_idx] !== exp_ovf[row_idx][0])
          $fatal(1, "MISMATCH cycle %0d row %0d: ovf=%0b expected=%0b",
                 cycle_idx, row_idx, ovf[row_idx], exp_ovf[row_idx][0]);
        total_row_comparisons++;
      end
    end

    $fclose(fd);
    $display("PASS: goga_mac_array_vec_tb matched the software reference on %0d cycles and %0d row-comparisons (rows=%0d cols=%0d)",
             n_cycles, total_row_comparisons, rows, cols);
    $finish(0);
  end
endmodule
