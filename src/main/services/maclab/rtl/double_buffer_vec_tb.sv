// double_buffer_vec_tb.sv — W-07 CP-072
//
// Vector-driven SW-vs-RTL equivalence testbench for goga_double_buffer_accelerator.
// Reads a vector file produced by emitDoubleBufferVectorFile (hardware.ts).
//
// Vector file format:
//   Header:  rows cols n_runs
//   Per-run block (n_runs blocks):
//     rows lines of COLS INT8 weight values (one row per line)
//     1 line of COLS INT8 activation values
//     1 line of ROWS INT32 expected accumulators
//     1 line of ROWS expected overflow flags (0 or 1)
//
// The testbench loads each run into the load bank, starts the active bank,
// waits for output_valid, captures acc/ovf, compares against expected values,
// then acks and proceeds to the next run.
//
// Pass condition: all rows of all runs match expected values.
// Summary line: "PASS: DOUBLE_BUFFER_VEC N runs, M row-comparisons"
// Failure line:  "FAIL: DOUBLE_BUFFER_VEC ..."
//
// No hardware latency, throughput, power or silicon area is claimed.

`timescale 1ns/1ps

module double_buffer_vec_tb;

  localparam int ROWS     = 4;
  localparam int COLS     = 4;
  localparam int ACC_W    = 32;
  localparam bit SATURATE = 0;

  logic                              clk;
  logic                              rst_n;
  logic                              wt_wr_en;
  logic [1:0]                        wt_wr_row;
  logic signed [COLS-1:0][7:0]       wt_wr_data;
  logic                              act_wr_en;
  logic signed [COLS-1:0][7:0]       act_wr_data;
  logic                              start;
  logic                              load_ready;
  logic                              active_busy;
  logic                              active_done;
  logic                              acc_retain;
  logic signed [ROWS-1:0][ACC_W-1:0] acc;
  logic [ROWS-1:0]                   ovf;
  logic [ROWS-1:0]                   output_valid;
  logic [ROWS-1:0]                   ack;
  logic                              active_bank;
  logic                              switch_ok;
  logic [31:0]                       free_cyc;

  goga_double_buffer_accelerator #(
    .ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W), .SATURATE(SATURATE)
  ) dut (
    .clk(clk), .rst_n(rst_n),
    .wt_wr_en(wt_wr_en), .wt_wr_row(wt_wr_row), .wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en), .act_wr_data(act_wr_data),
    .start(start), .load_ready(load_ready), .active_busy(active_busy),
    .active_done(active_done), .acc_retain(acc_retain),
    .acc(acc), .ovf(ovf), .output_valid(output_valid), .ack(ack),
    .active_bank(active_bank), .switch_ok(switch_ok), .free_cyc(free_cyc)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  // Vector file storage
  integer n_runs;
  byte    W_store [256][4][4];   // [run][row][col]
  byte    x_store [256][4];      // [run][col]
  integer exp_acc [256][4];      // [run][row]
  integer exp_ovf [256][4];      // [run][row]

  integer fail_count;
  integer row_comparisons;
  integer runs_passed;

  // Captured acc/ovf
  integer captured_acc [ROWS];
  integer captured_ovf [ROWS];

  // Load weights for current run into load bank
  task automatic load_weights_task(input integer run_idx);
    for (int r = 0; r < ROWS; r++) begin
      @(posedge clk); #1;
      wt_wr_en  = 1'b1;
      wt_wr_row = 2'(r);
      for (int c = 0; c < COLS; c++) wt_wr_data[c] = W_store[run_idx][r][c];
    end
    @(posedge clk); #1;
    wt_wr_en = 1'b0;
  endtask

  // Load activations for current run into load bank
  task automatic load_act_task(input integer run_idx);
    @(posedge clk); #1;
    act_wr_en = 1'b1;
    for (int c = 0; c < COLS; c++) act_wr_data[c] = x_store[run_idx][c];
    @(posedge clk); #1;
    act_wr_en = 1'b0;
  endtask

  // Wait for load_ready, then assert start for one cycle
  task automatic do_start();
    while (!load_ready) @(posedge clk);
    @(posedge clk); #1;
    start = 1'b1;
    @(posedge clk); #1;
    start = 1'b0;
  endtask

  // Wait for output_valid, capture acc/ovf, ack all rows
  task automatic capture_and_ack();
    while (!output_valid[0]) @(posedge clk);
    for (int r = 0; r < ROWS; r++) begin
      captured_acc[r] = acc[r];
      captured_ovf[r] = ovf[r];
    end
    @(posedge clk); #1;
    ack = {ROWS{1'b1}};
    @(posedge clk); #1;
    ack = '0;
    while (!switch_ok) @(posedge clk);
  endtask

  // ── vector file reader ──────────────────────────────────────────────────────
  string vec_path;
  integer fd, scan_ret;
  integer hdr_rows, hdr_cols;
  integer tmp_w, tmp_x, tmp_acc, tmp_ovf;

  // ── main ────────────────────────────────────────────────────────────────────
  initial begin
    fail_count      = 0;
    row_comparisons = 0;
    runs_passed     = 0;

    rst_n = 0; wt_wr_en = 0; act_wr_en = 0;
    start = 0; acc_retain = 0; ack = 0;
    wt_wr_row = 0; wt_wr_data = 0; act_wr_data = 0;

    // Read vector file path from plusarg
    if (!$value$plusargs("vectors=%s", vec_path)) begin
      $display("FAIL: DOUBLE_BUFFER_VEC no +vectors= argument");
      $finish;
    end

    fd = $fopen(vec_path, "r");
    if (fd == 0) begin
      $display("FAIL: DOUBLE_BUFFER_VEC cannot open vector file %s", vec_path);
      $finish;
    end

    // Header: rows cols n_runs
    scan_ret = $fscanf(fd, "%d %d %d\n", hdr_rows, hdr_cols, n_runs);
    if (scan_ret != 3 || hdr_rows != ROWS || hdr_cols != COLS) begin
      $display("FAIL: DOUBLE_BUFFER_VEC bad header (rows=%0d cols=%0d n_runs=%0d)", hdr_rows, hdr_cols, n_runs);
      $fclose(fd);
      $finish;
    end

    // Read per-run blocks
    for (int ri = 0; ri < n_runs; ri++) begin
      // Weight rows
      for (int r = 0; r < ROWS; r++) begin
        for (int c = 0; c < COLS; c++) begin
          scan_ret = $fscanf(fd, "%d", tmp_w);
          W_store[ri][r][c] = byte'(tmp_w);
        end
      end
      // Activations
      for (int c = 0; c < COLS; c++) begin
        scan_ret = $fscanf(fd, "%d", tmp_x);
        x_store[ri][c] = byte'(tmp_x);
      end
      // Expected accumulators
      for (int r = 0; r < ROWS; r++) begin
        scan_ret = $fscanf(fd, "%d", tmp_acc);
        exp_acc[ri][r] = tmp_acc;
      end
      // Expected overflow flags
      for (int r = 0; r < ROWS; r++) begin
        scan_ret = $fscanf(fd, "%d", tmp_ovf);
        exp_ovf[ri][r] = tmp_ovf;
      end
    end
    $fclose(fd);

    // Reset
    repeat(4) @(posedge clk); #1; rst_n = 1;
    repeat(2) @(posedge clk);

    // Execute all runs
    for (int ri = 0; ri < n_runs; ri++) begin
      integer run_ok;
      run_ok = 1;

      load_weights_task(ri);
      load_act_task(ri);
      do_start();
      capture_and_ack();

      for (int r = 0; r < ROWS; r++) begin
        row_comparisons++;
        if (captured_acc[r] !== exp_acc[ri][r]) begin
          $display("FAIL: DOUBLE_BUFFER_VEC run %0d row %0d acc=%0d exp=%0d",
            ri, r, captured_acc[r], exp_acc[ri][r]);
          run_ok = 0; fail_count++;
        end
        if (captured_ovf[r] !== exp_ovf[ri][r]) begin
          $display("FAIL: DOUBLE_BUFFER_VEC run %0d row %0d ovf=%0d exp=%0d",
            ri, r, captured_ovf[r], exp_ovf[ri][r]);
          run_ok = 0; fail_count++;
        end
      end
      if (run_ok) runs_passed++;
    end

    #10;
    if (fail_count == 0 && runs_passed == n_runs) begin
      $display("PASS: DOUBLE_BUFFER_VEC %0d runs, %0d row-comparisons",
        runs_passed, row_comparisons);
    end else begin
      $display("FAIL: DOUBLE_BUFFER_VEC %0d/%0d runs passed, %0d failures",
        runs_passed, n_runs, fail_count);
    end
    $display("DOUBLE_BUFFER_VEC: complete");
    $finish;
  end

  initial begin
    #5_000_000;
    $display("FAIL: DOUBLE_BUFFER_VEC timeout");
    $finish;
  end

endmodule
