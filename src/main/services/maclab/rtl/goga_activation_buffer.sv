// goga_activation_buffer.sv — W-07 CP-044 / CP-090
// Activation input buffer: COLS signed INT8 cells.
//
// Loading protocol (one cycle with wr_en=1):
//   - Drive wr_data with COLS bytes of INT8 activations.
//   - Assert wr_en for one cycle. All cells are registered on the rising clock edge.
//   - loaded asserts the cycle after wr_en.
//   - CP-090 P2: `consume` (an accepted start) clears loaded; the stored activations are kept.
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
// Simulated with Icarus Verilog and synthesized with Yosys as part of the double-buffer
// evidence (CP-070 onward); see docs/engineering/W07-goga-mac-hardware.md.

`timescale 1ns/1ps
module goga_activation_buffer #(
  parameter int COLS = 4
) (
  input  logic                              clk,
  input  logic                              rst_n,
  // Write port
  input  logic                              wr_en,
  input  logic signed [COLS-1:0][7:0]      wr_data,
  // CP-090: clear loaded (accepted start consumed this data)
  input  logic                              consume,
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
    end else if (consume) begin
      loaded <= 1'b0;                    // data kept; freshness consumed
    end else if (wr_en) begin
      mem    <= wr_data;
      loaded <= 1'b1;
    end
  end

  assign x_out = mem[col_idx];


`ifdef FORMAL
  // CP-091 P4: storage changes only on an accepted write; consuming clears freshness.
  logic f_pv = 1'b0;
  logic p_rst_n, p_wr, p_consume;
  logic signed [COLS-1:0][7:0] p_mem;
  always @(posedge clk) begin f_pv <= 1'b1; p_rst_n <= rst_n; p_wr <= wr_en; p_consume <= consume; p_mem <= mem; end
  always @(*) if (f_pv && rst_n && p_rst_n) begin
    S_abuf_mem_changes_only_on_write:   assert((p_wr && !p_consume) || mem == p_mem);
    S_abuf_consume_clears_freshness:    assert(!p_consume || !loaded);
  end
`endif
endmodule
