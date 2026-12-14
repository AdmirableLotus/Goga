// goga_activation_buffer.sv — W-07 CP-044
// Activation input buffer: COLS signed INT8 cells.
//
// Loading protocol (one cycle with wr_en=1):
//   - Drive wr_data with COLS bytes of INT8 activations.
//   - Assert wr_en for one cycle. All cells are registered on the rising clock edge.
//   - loaded asserts the cycle after wr_en.
//
// Read protocol (combinational):
//   - Drive col_idx with the column index.
//   - x_out presents the signed INT8 activation combinationally.
//
// Reset: active-low async rst_n clears all cells and the loaded flag.
//
// Clock-cycle contract:
//   - Loading: 1 cycle.
//   - Read: combinational (zero additional cycles).
//
// Not simulated on this host (no RTL toolchain). Arithmetic verified via macbuffer.ts.
// Toolchain blocker: iverilog/verilator/yosys not installed.

`timescale 1ns/1ps
module goga_activation_buffer #(
  parameter int COLS = 4
) (
  input  logic                              clk,
  input  logic                              rst_n,
  // Write port
  input  logic                              wr_en,
  input  logic signed [COLS-1:0][7:0]      wr_data,
  // Read port (combinational)
  input  logic [$clog2(COLS)-1:0]          col_idx,
  output logic signed [7:0]                x_out,
  // Status
  output logic                              loaded
);

  logic signed [COLS-1:0][7:0] mem;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      mem    <= '0;
      loaded <= 1'b0;
    end else if (wr_en) begin
      mem    <= wr_data;
      loaded <= 1'b1;
    end
  end

  assign x_out = mem[col_idx];

endmodule
