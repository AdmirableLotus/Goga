// goga_mac_output.sv — W-07 CP-044
// Output-valid signaling for the Goga-MAC accelerator.
//
// output_valid[i] asserts the cycle after done asserts (registered).
// It deasserts when ack[i] is driven high by the consumer, or on rst_n.
//
// Clock-cycle contract:
//   - output_valid[i] asserts at done+1 (one cycle after the controller DONE pulse).
//   - Consumer drives ack[i]=1 for one cycle to clear output_valid[i].
//   - output_valid[i] stays asserted until ack[i] or rst_n.
//   - No reassertion after ack until the next done pulse.
//
// This is a SOFTWARE MODEL companion. The cycle counts in the SW model
// (macoutput.ts) correspond to this RTL contract.
// No hardware latency, throughput, power or area is claimed.
// Not simulated on this host (no RTL toolchain).
// Toolchain blocker: iverilog/verilator/yosys not installed.

`timescale 1ns/1ps
module goga_mac_output #(
  parameter int ROWS = 4
) (
  input  logic              clk,
  input  logic              rst_n,
  // From controller
  input  logic              done,
  // Consumer interface
  input  logic [ROWS-1:0]   ack,
  // Status
  output logic [ROWS-1:0]   output_valid
);

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      output_valid <= '0;
    end else begin
      for (int i = 0; i < ROWS; i++) begin
        if (done && !ack[i])
          output_valid[i] <= 1'b1;
        else if (ack[i])
          output_valid[i] <= 1'b0;
      end
    end
  end

endmodule
