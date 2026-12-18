// goga_tile_dispatch.sv — CP-068 (corrected from CP-065)
//
// CP-068 fix: latch col_tile_at_last and row_band_at_last at done_rose time
// so band_done_out and dispatch_done_out fire correctly for single-tile
// dispatches (where tile_cnt==0 at tile_complete time).
//
// Synthesizable 2D tile-dispatch controller wrapping goga_accelerator.
//
// Implements the combined 2D tiled MVM protocol:
//   - One fixed-size goga_accelerator (TILE_ROWS × TILE_COLS) is reused for all tiles.
//   - Column tiles within each row-band accumulate persistently (acc_retain=1).
//   - Row-bands reset between them (acc_retain=0 on first col-tile of each band).
//   - Zero-pad incomplete edge tiles (host drives padded weights/activations).
//   - Free-running cycle counter records accepted_write_cycle, tile_start_cycle,
//     tile_done_cycle for the most recently completed tile.
//
// acc_retain is driven internally:
//   acc_retain = 1 for all col-tiles except the first of each row-band.
//   acc_retain = 0 on the first col-tile of each row-band (clears accumulators).
//
// Counter advancement:
//   col_tile_cnt and row_band_cnt advance on done_rose.
//   band_done_out and dispatch_done_out fire on tile_complete, using
//   col_was_last_r and row_was_last_r latched at done_rose time.
//   This correctly handles single-tile dispatches (tile_cnt==0 at tile_complete).
//
// Cycle measurements (latched per tile):
//   accepted_write_cycle: free_cyc when first wt_wr_en accepted for this tile.
//   tile_start_cycle:     free_cyc+1 when start is accepted (READY→RUNNING).
//   tile_done_cycle:      free_cyc when done first asserts.
//   inter_tile_gap:       accepted_write_cycle - prev_tile_done_cycle - 1 (0 for tile 0).
//
// No hardware latency, throughput, power or silicon area is claimed.

`timescale 1ns/1ps
module goga_tile_dispatch #(
  parameter int TILE_ROWS  = 4,
  parameter int TILE_COLS  = 4,
  parameter int FULL_ROWS  = 8,
  parameter int FULL_COLS  = 8,
  parameter int ACC_W      = 32,
  parameter bit SATURATE   = 0
) (
  input  logic                                    clk,
  input  logic                                    rst_n,

  // Weight/activation write ports (pass-through to accelerator)
  input  logic                                    wt_wr_en,
  input  logic [$clog2(TILE_ROWS)-1:0]            wt_wr_row,
  input  logic signed [TILE_COLS-1:0][7:0]        wt_wr_data,
  input  logic                                    act_wr_en,
  input  logic signed [TILE_COLS-1:0][7:0]        act_wr_data,

  // Execution control
  input  logic                                    start,
  output logic                                    ready,
  output logic                                    busy,
  output logic                                    done,

  // Results
  output logic signed [TILE_ROWS-1:0][ACC_W-1:0]  acc,
  output logic        [TILE_ROWS-1:0]              ovf,
  output logic [TILE_ROWS-1:0]                     output_valid,
  input  logic [TILE_ROWS-1:0]                     ack,

  // Tile-dispatch status pulses (one cycle each)
  output logic                                    tile_done_out,
  output logic                                    band_done_out,
  output logic                                    dispatch_done_out,

  // Per-tile cycle measurements (valid when tile_done_out=1)
  output logic [31:0]                             accepted_write_cycle,
  output logic [31:0]                             tile_start_cycle,
  output logic [31:0]                             tile_done_cycle,
  output logic [31:0]                             inter_tile_gap,

  // Free-running cycle counter
  output logic [31:0]                             free_cyc,

  // Current tile coordinates (updated after each tile completes)
  output logic [7:0]                              cur_row_band,
  output logic [7:0]                              cur_col_tile
);

  localparam int NUM_ROW_BANDS = (FULL_ROWS + TILE_ROWS - 1) / TILE_ROWS;
  localparam int NUM_COL_TILES = (FULL_COLS + TILE_COLS - 1) / TILE_COLS;

  // ── free-running cycle counter ──────────────────────────────────────────────
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) free_cyc <= 32'd0;
    else        free_cyc <= free_cyc + 32'd1;
  end

  // ── tile coordinate counters ────────────────────────────────────────────────
  logic [7:0] col_tile_cnt, row_band_cnt;
  logic [31:0] tile_cnt;
  assign cur_row_band = row_band_cnt;
  assign cur_col_tile = col_tile_cnt;

  // acc_retain: 1 for all col-tiles except the first of each row-band
  logic acc_retain_r;
  assign acc_retain_r = (col_tile_cnt != 8'd0);

  // ── accelerator instance ────────────────────────────────────────────────────
  logic acc_ready, acc_busy, acc_done;

  goga_accelerator #(
    .ROWS    (TILE_ROWS),
    .COLS    (TILE_COLS),
    .ACC_W   (ACC_W),
    .SATURATE(SATURATE)
  ) acc_inst (
    .clk         (clk),
    .rst_n       (rst_n),
    .wt_wr_en    (wt_wr_en),
    .wt_wr_row   (wt_wr_row),
    .wt_wr_data  (wt_wr_data),
    .act_wr_en   (act_wr_en),
    .act_wr_data (act_wr_data),
    .start       (start),
    .ready       (acc_ready),
    .busy        (acc_busy),
    .done        (acc_done),
    .acc_retain  (acc_retain_r),
    .acc         (acc),
    .ovf         (ovf),
    .output_valid(output_valid),
    .ack         (ack)
  );

  assign ready = acc_ready;
  assign busy  = acc_busy;
  assign done  = acc_done;

  // ── detect tile completion ──────────────────────────────────────────────────
  // done_rose: rising edge of done — tile computation finished.
  // tile_complete: falling edge of done — accelerator returned to IDLE (ack_all fired).
  // col_tile_cnt advances on done_rose so acc_retain_r is correct during DONE→IDLE.
  logic done_d1;
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) done_d1 <= 1'b0;
    else        done_d1 <= acc_done;
  end
  logic tile_complete; // one-cycle pulse: accelerator returned to IDLE
  assign tile_complete = done_d1 && !acc_done;

  // ── cycle measurement latches ───────────────────────────────────────────────
  logic [31:0] accepted_write_cycle_r;
  logic [31:0] tile_start_cycle_r;
  logic [31:0] tile_done_cycle_r;
  logic [31:0] prev_tile_done_cycle_r;
  logic [31:0] inter_tile_gap_r;
  logic        write_accepted_r; // set when first wt_wr_en accepted for this tile

  // Detect first accepted weight write (wt_wr_en passes through when !busy && !any_pending)
  // We approximate: latch free_cyc on first wt_wr_en after tile_complete (or reset)
  logic any_pending;
  assign any_pending = |output_valid;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      write_accepted_r       <= 1'b0;
      accepted_write_cycle_r <= 32'd0;
    end else if (tile_complete) begin
      // Tile done — reset for next tile
      write_accepted_r <= 1'b0;
    end else if (wt_wr_en && !acc_busy && !any_pending && !write_accepted_r) begin
      write_accepted_r       <= 1'b1;
      accepted_write_cycle_r <= free_cyc;
    end
  end

  // Latch tile_start_cycle when start accepted (READY→RUNNING)
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) tile_start_cycle_r <= 32'd0;
    else if (acc_ready && start) tile_start_cycle_r <= free_cyc + 32'd1;
  end

  // done_rose: rising edge of done
  logic done_rose;
  assign done_rose = acc_done && !done_d1;
  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) tile_done_cycle_r <= 32'd0;
    else if (done_rose) tile_done_cycle_r <= free_cyc;
  end

  // ── counter advancement and output pulses ───────────────────────────────────
  // col_tile_cnt advances on done_rose so acc_retain_r is correct during DONE→IDLE.
  // Output pulses fire on tile_complete (accelerator back in IDLE).
  //
  // CP-068: latch col_tile_at_last and row_band_at_last at done_rose time.
  // Using the combinatorial signals at tile_complete time is wrong because
  // col_tile_cnt has already been advanced by done_rose, so col_tile_at_last
  // reflects the NEXT tile's position, not the completed tile's position.
  // Additionally, the old tile_cnt != 32'd0 guard suppressed band_done_out
  // and dispatch_done_out for single-tile dispatches.
  logic col_tile_at_last; // col_tile_cnt is at last col-tile of band (current)
  logic row_band_at_last; // row_band_cnt is at last row-band (current)
  assign col_tile_at_last = (col_tile_cnt == (NUM_COL_TILES[7:0] - 8'd1));
  assign row_band_at_last = (row_band_cnt == (NUM_ROW_BANDS[7:0] - 8'd1));

  // Latched at done_rose: captures whether the completing tile was the last
  // col-tile of its band and/or the last band of the dispatch.
  logic col_was_last_r;
  logic row_was_last_r;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      col_tile_cnt           <= 8'd0;
      row_band_cnt           <= 8'd0;
      tile_cnt               <= 32'd0;
      prev_tile_done_cycle_r <= 32'd0;
      inter_tile_gap_r       <= 32'd0;
      tile_done_out          <= 1'b0;
      band_done_out          <= 1'b0;
      dispatch_done_out      <= 1'b0;
      col_was_last_r         <= 1'b0;
      row_was_last_r         <= 1'b0;
    end else begin
      tile_done_out     <= 1'b0;
      band_done_out     <= 1'b0;
      dispatch_done_out <= 1'b0;

      // Advance col_tile_cnt on done_rose so acc_retain is correct for DONE→IDLE.
      // Latch col_tile_at_last and row_band_at_last BEFORE advancing the counters.
      if (done_rose) begin
        col_was_last_r <= col_tile_at_last;
        row_was_last_r <= row_band_at_last;
        if (col_tile_at_last) begin
          col_tile_cnt <= 8'd0;
          if (row_band_at_last)
            row_band_cnt <= 8'd0;
          else
            row_band_cnt <= row_band_cnt + 8'd1;
        end else begin
          col_tile_cnt <= col_tile_cnt + 8'd1;
        end
      end

      // Output pulses and measurements on tile_complete.
      // Use col_was_last_r / row_was_last_r (latched at done_rose) so the
      // decision reflects the tile that just completed, not the next tile.
      if (tile_complete) begin
        tile_done_out <= 1'b1;
        inter_tile_gap_r <= (tile_cnt == 32'd0) ? 32'd0
                          : (accepted_write_cycle_r - prev_tile_done_cycle_r - 32'd1);
        prev_tile_done_cycle_r <= tile_done_cycle_r;
        tile_cnt <= tile_cnt + 32'd1;
        // band_done when the completed tile was the last col-tile of its band
        if (col_was_last_r) begin
          band_done_out <= 1'b1;
          // dispatch_done when it was also the last row-band
          if (row_was_last_r) begin
            dispatch_done_out <= 1'b1;
            tile_cnt <= 32'd0;
          end
        end
      end
    end
  end

  // ── output assignments ──────────────────────────────────────────────────────
  assign accepted_write_cycle = accepted_write_cycle_r;
  assign tile_start_cycle     = tile_start_cycle_r;
  assign tile_done_cycle      = tile_done_cycle_r;
  assign inter_tile_gap       = inter_tile_gap_r;

endmodule
