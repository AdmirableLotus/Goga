// Goga-MAC Array v0 — parameterized N-row × M-column INT8 MAC processing array.
//
// Computes one step of a neural-network matrix-vector multiply:
//   y[i] = Σ_j  W[i][j] · x[j]   for i = 0..ROWS-1
//
// Each row has its own goga_mac instance (INT8×INT8 → INT32 accumulate, two's-complement
// wrap, sticky overflow flag). All rows accumulate in parallel: one clock cycle per column.
// The host drives one column of weights (w_col[ROWS-1:0]) and one activation scalar (x_in)
// per cycle with en=1. After COLS cycles the accumulators hold y[0..ROWS-1].
//
// Parameters:
//   ROWS   — number of output neurons (rows of W). Default 4.
//   COLS   — number of input features (columns of W, length of x). Default 4.
//   ACC_W  — accumulator width in bits. Default 32 (INT32).
//
// Interface:
//   clk                          — clock
//   rst_n                        — active-low async reset (clears all accumulators + ovf flags)
//   clr                          — synchronous clear (same effect, synchronous)
//   en                           — accumulate w_col[i] * x_in into acc[i] this cycle
//   w_col [ROWS-1:0][7:0]        — one column of signed INT8 weights (broadcast to all rows)
//   x_in  [7:0]                  — signed INT8 activation scalar (same for all rows this cycle)
//   acc   [ROWS-1:0][ACC_W-1:0]  — per-row signed INT32 accumulators (registered outputs)
//   ovf   [ROWS-1:0]             — per-row sticky signed-overflow flags
//
// Not synthesised or simulated in this repository (no RTL toolchain present).
// Arithmetic is verified via the TypeScript reference model (macarray.ts) against independent
// BigInt computation. See docs/engineering/W07-goga-mac.md for the toolchain blocker.
//
// Run on a toolchain-capable host:
//   iverilog -g2012 -o goga_mac_array_tb goga_mac.sv goga_mac_array.sv goga_mac_array_tb.sv \
//     && vvp goga_mac_array_tb
//   verilator --binary --timing -o goga_mac_array_tb \
//     goga_mac.sv goga_mac_array.sv goga_mac_array_tb.sv && ./obj_dir/goga_mac_array_tb

`timescale 1ns/1ps
module goga_mac_array #(
  parameter int ROWS     = 4,
  parameter int COLS     = 4,
  parameter int ACC_W    = 32,
  parameter bit SATURATE = 0
) (
  input  logic                                  clk,
  input  logic                                  rst_n,
  input  logic                                  clr,
  input  logic                                  en,
  input  logic signed [ROWS-1:0][7:0]           w_col,
  input  logic signed [7:0]                     x_in,
  output logic signed [ROWS-1:0][ACC_W-1:0]     acc,
  output logic        [ROWS-1:0]                ovf
);

  // Instantiate one goga_mac per row. Each row receives the same x_in and its own w_col[i].
  genvar i;
  generate
    for (i = 0; i < ROWS; i++) begin : row
      goga_mac #(.ACC_W(ACC_W), .SATURATE(SATURATE)) mac_inst (
        .clk   (clk),
        .rst_n (rst_n),
        .en    (en),
        .clr   (clr),
        .a     (w_col[i]),
        .b     (x_in),
        .acc   (acc[i]),
        .ovf   (ovf[i])
      );
    end
  endgenerate

endmodule
