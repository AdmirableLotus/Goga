// goga_mac_output.sv — W-07 CP-051 / CP-090
// Output-valid signaling for the Goga-MAC accelerator.
//
// output_valid[i] asserts the cycle after done asserts (registered).
// It deasserts when ack[i] is driven high by the consumer, or on rst_n.
//
// Clock-cycle contract:
//   - output_valid[i] asserts at done+1 (one cycle after the controller DONE pulse).
//   - Consumer drives ack[i]=1 for one cycle to clear output_valid[i].
//   - output_valid[i] stays asserted until ack[i] or rst_n.
//   - No reassertion after ack until the next done pulse (next computation).
//
// CP-051 fix: a row_acked[i] register tracks whether row i has been acknowledged
// in the current computation cycle. output_valid[i] can only be set by done when
// row_acked[i]=0. Once ack[i] fires, row_acked[i] is set and prevents re-assertion
// even while done remains held. row_acked is cleared on rst_n or when the controller
// returns to IDLE (signalled by ~done after done was asserted, i.e. done falling edge).
//
// CP-090 P3 fix: an acknowledgement is accepted ONLY for a row whose output_valid is
// asserted. Previously ack[i] set row_acked[i] in any state — an ACK while the bank was
// computing (or in the DONE cycle before output_valid registers) marked the row acknowledged,
// so output_valid[i] never asserted for that computation and its result was never presented.
// Early, repeated and stray acknowledgements are now ignored; unacknowledged rows hold.
//
// Priority (highest first):
//   1. rst_n=0                          → clear all (async)
//   2. done falling edge                → clear row_acked (new computation starting)
//   3. ack[i]=1 && output_valid[i]=1    → clear output_valid[i], set row_acked[i]
//   4. done && !row_acked[i]            → set output_valid[i]
//   5. hold (ack[i] on a non-valid row is ignored)
//
// No hardware latency, throughput, power or area is claimed.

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

  // row_acked[i]: set when ack[i] fires; cleared when done deasserts (new computation).
  // Prevents output_valid[i] from re-asserting after a partial ack while done is held.
  logic [ROWS-1:0] row_acked;
  logic            done_prev;  // registered done, to detect falling edge

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      output_valid <= '0;
      row_acked    <= '0;
      done_prev    <= 1'b0;
    end else begin
      done_prev <= done;

      // Clear row_acked when done deasserts (controller left DONE state → new computation)
      if (done_prev && !done) begin
        row_acked <= '0;
      end

      for (int i = 0; i < ROWS; i++) begin
        if (ack[i] && output_valid[i]) begin
          // CP-090: ack accepted only for a valid row — clear output_valid, mark acknowledged
          output_valid[i] <= 1'b0;
          row_acked[i]    <= 1'b1;
        end else if (done && !row_acked[i]) begin
          // done asserted and row not yet acknowledged: set output_valid
          output_valid[i] <= 1'b1;
        end
        // else: hold current value
      end
    end
  end

endmodule
