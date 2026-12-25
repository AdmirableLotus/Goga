// goga_weight_buffer.sv — W-07 CP-044 / CP-090
// Parameterized weight buffer: ROWS × COLS signed INT8 cells.
//
// Loading protocol (one row per cycle with wr_en=1):
//   - Drive wr_row with the row index, wr_data with COLS bytes of INT8 weights.
//   - Assert wr_en for one cycle. The row is registered on the rising clock edge.
//   - all_loaded asserts when every row has been written since the last consume (or reset).
//
// CP-090 P2 (fresh-buffer contract): `consume` (driven by an ACCEPTED start) clears the
// per-row loaded flags without touching the stored weights. A bank therefore becomes READY
// again only after a complete fresh reload; a start after no reload or a partial reload is
// rejected. Previously the flags never cleared, so a bank stayed READY on stale data.
//
// Read protocol (combinational):
//   - Drive col_idx with the column index.
//   - w_col[ROWS-1:0] presents the signed INT8 weight column combinationally.
//
// Reset: active-low async rst_n clears all cells and the loaded-row tracking register.
//
// Clock-cycle contract (single-MVM, no multi-tile):
//   - Loading: ROWS cycles (one per row, any order).
//   - Read: combinational (zero additional cycles).
//   - Total loading latency: ROWS clock cycles.
//
// Simulated with Icarus Verilog and synthesized with Yosys as part of the double-buffer
// evidence (CP-070 onward); see docs/engineering/W07-goga-mac-hardware.md.

`timescale 1ns/1ps
module goga_weight_buffer #(
  parameter int ROWS = 4,
  parameter int COLS = 4
) (
  input  logic                              clk,
  input  logic                              rst_n,
  // Write port
  input  logic                              wr_en,
  input  logic [$clog2(ROWS)-1:0]          wr_row,
  input  logic signed [COLS-1:0][7:0]      wr_data,
  // CP-090: clear loaded flags (accepted start consumed this data)
  input  logic                              consume,
  // Read port (combinational)
  input  logic [$clog2(COLS)-1:0]          col_idx,
  output logic signed [ROWS-1:0][7:0]      w_col,
  // Status
  output logic                              all_loaded
);

  logic signed [ROWS-1:0][COLS-1:0][7:0] mem;
  logic [ROWS-1:0] row_loaded;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      row_loaded <= '0;
      mem        <= '0;
    end else if (consume) begin
      row_loaded <= '0;                  // data kept; freshness consumed
    end else if (wr_en) begin
      mem[wr_row] <= wr_data;
      row_loaded[wr_row] <= 1'b1;
    end
  end

  // Combinational column read
  genvar i;
  generate
    for (i = 0; i < ROWS; i++) begin : col_read
      assign w_col[i] = mem[i][col_idx];
    end
  endgenerate

  assign all_loaded = &row_loaded;

endmodule
