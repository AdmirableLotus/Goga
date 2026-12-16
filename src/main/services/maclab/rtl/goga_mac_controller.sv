// goga_mac_controller.sv — W-07 CP-050
// Execution controller for the Goga-MAC accelerator.
//
// State machine: IDLE → LOADING → READY → RUNNING → DONE
//
// Clock-cycle contract (single-MVM, no multi-tile):
//   - IDLE: waiting for start.
//   - LOADING: host loads weights (ROWS cycles) and activations (1 cycle).
//   - READY: both buffers loaded; asserts ready output.
//   - RUNNING: dispatches one column per cycle for COLS cycles.
//     col_idx increments each cycle; en=1 drives the MAC array.
//   - DONE: all COLS columns dispatched; done asserts.
//     Controller holds DONE until ack_all=1 (all output_valid rows acknowledged).
//     busy deasserts. Controller returns to IDLE after ack_all.
//
// CP-050: hold-until-ack — DONE→IDLE transition gated on ack_all.
//   ack_all is driven by goga_accelerator: &(~output_valid | ack).
//   This prevents array_clr (asserted in IDLE) from clearing results before consumption.
//
// Signals:
//   start      — pulse to begin execution (requires READY state)
//   ack_all    — asserts when all output_valid rows have been acknowledged
//   busy       — asserts from RUNNING until DONE deasserts
//   done       — asserts in DONE state (held until ack_all)
//   col_idx    — current column index driven to buffers and MAC array
//   en         — enable to MAC array (asserts during RUNNING)
//   ready      — asserts when both buffers are loaded
//   wt_loaded  — weight buffer all_loaded input
//   act_loaded — activation buffer loaded input
//
// Reset: active-low async rst_n returns to IDLE.

`timescale 1ns/1ps
module goga_mac_controller #(
  parameter int ROWS = 4,
  parameter int COLS = 4
) (
  input  logic                        clk,
  input  logic                        rst_n,
  // Control inputs
  input  logic                        start,
  input  logic                        ack_all,
  input  logic                        wt_loaded,
  input  logic                        act_loaded,
  // Status outputs
  output logic                        ready,
  output logic                        busy,
  output logic                        done,
  output logic                        idle,
  // Datapath outputs
  output logic [$clog2(COLS)-1:0]     col_idx,
  output logic                        en
);

  typedef enum logic [2:0] {
    IDLE    = 3'd0,
    LOADING = 3'd1,
    READY   = 3'd2,
    RUNNING = 3'd3,
    DONE    = 3'd4
  } state_t;

  state_t state, next_state;
  logic [$clog2(COLS)-1:0] col_cnt;
  localparam logic [$clog2(COLS)-1:0] COLS_MINUS_1 = COLS[$clog2(COLS)-1:0] - 1'b1;

  // State register
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      state   <= IDLE;
      col_cnt <= '0;
    end else begin
      state <= next_state;
      if (state == RUNNING)
        col_cnt <= col_cnt + 1'b1;
      else
        col_cnt <= '0;
    end
  end

  // Next-state logic
  always_comb begin
    next_state = state;
    case (state)
      IDLE:    if (wt_loaded || act_loaded) next_state = LOADING;
      LOADING: if (wt_loaded && act_loaded) next_state = READY;
      READY:   if (start) next_state = RUNNING;
      RUNNING: if (col_cnt == COLS_MINUS_1) next_state = DONE;
      DONE:    if (ack_all) next_state = IDLE;
      default: next_state = IDLE;
    endcase
  end

  // Output logic
  assign ready   = (state == READY);
  assign busy    = (state == RUNNING);
  assign done    = (state == DONE);
  assign idle    = (state == IDLE);
  assign col_idx = col_cnt;
  assign en      = (state == RUNNING);

endmodule
