// double_buffer_vec_tb.sv — W-07 CP-076
//
// Vector-driven SW-vs-RTL equivalence testbench for goga_double_buffer_accelerator.
// Reads a vector file produced by emitDoubleBufferVectorFile (hardware.ts).
//
// CP-076: storage arrays use MAX_ROWS/MAX_COLS (8×8) so any ROWS/COLS <= 8
// works without recompilation.  The DUT is instantiated with the actual ROWS/COLS.
// Dimension mismatch between vector file header and ROWS/COLS is a hard FAIL.
//
// CP-075: ROWS, COLS, SATURATE are compile-time parameters (iverilog -P flags).
// CP-074: pipelined execution with OVERLAP_CYCLES counter.
//
// Pass condition: all rows of all runs match expected values.
// Summary lines: "OVERLAP_CYCLES: N"
//                "TB_PARAMS: rows=N cols=M saturate=K"
//                "PASS: DOUBLE_BUFFER_VEC N runs, M row-comparisons"
// Failure line:  "FAIL: DOUBLE_BUFFER_VEC ..."
//
// CP-088: exact-verification lines (always printed, checked by hwmanifest.verifyVecTbOutput):
//                "ROW_RESULT: run=R row=I acc=A ovf=O"   (one per captured row)
//                "RUN_TIMING: run=R start_edge=S capture_edge=C"
//                "CLOCK_EDGES: N"  rising edges after reset release, counted by this TB
//                "FREE_CYC: N"     DUT free-running counter sampled at the same instant
//
// No hardware latency, throughput, power or silicon area is claimed.

`timescale 1ns/1ps

module double_buffer_vec_tb
  #(parameter int ROWS     = 4,
    parameter int COLS     = 4,
    parameter int ACC_W    = 32,
    parameter bit SATURATE = 0);

  // Storage uses MAX dimensions so any ROWS/COLS compile-time param works.
  localparam int MAX_ROWS = 8;
  localparam int MAX_COLS = 8;

  logic                                        clk;
  logic                                        rst_n;
  logic                                        wt_wr_en;
  logic [$clog2(ROWS)-1:0]                     wt_wr_row;
  logic signed [COLS-1:0][7:0]                 wt_wr_data;
  logic                                        act_wr_en;
  logic signed [COLS-1:0][7:0]                 act_wr_data;
  logic                                        start;
  logic                                        load_ready;
  logic                                        active_busy;
  logic                                        active_done;
  logic                                        acc_retain;
  logic signed [ROWS-1:0][ACC_W-1:0]           acc;
  logic [ROWS-1:0]                             ovf;
  logic [ROWS-1:0]                             output_valid;
  logic [ROWS-1:0]                             ack;
  logic                                        active_bank;
  logic                                        switch_ok;
  logic [31:0]                                 free_cyc;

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

  integer n_runs;
  // Storage sized to MAX_ROWS/MAX_COLS — works for any ROWS/COLS <= 8
  byte    W_store [256][MAX_ROWS][MAX_COLS];
  byte    x_store [256][MAX_COLS];
  integer exp_acc [256][MAX_ROWS];
  integer exp_ovf [256][MAX_ROWS];

  integer fail_count;
  integer row_comparisons;
  integer runs_passed;

  integer captured_acc [256][MAX_ROWS];
  integer captured_ovf [256][MAX_ROWS];

  integer load_started [256];
  integer capture_done [256];

  // Overlap counter: posedge cycles where (wt_wr_en||act_wr_en) && active_busy
  integer overlap_count;
  initial overlap_count = 0;

  always @(posedge clk) begin
    if (rst_n && (wt_wr_en || act_wr_en) && active_busy)
      overlap_count = overlap_count + 1;
  end

  // CP-088: measured clock events (not assigned constants).
  integer clk_edges;
  initial clk_edges = 0;
  always @(posedge clk) if (rst_n) clk_edges <= clk_edges + 1;
  integer start_edge   [256];
  integer capture_edge [256];

  task automatic load_weights_task(input integer run_idx);
    for (int r = 0; r < ROWS; r++) begin
      @(posedge clk); #1;
      wt_wr_en  = 1'b1;
      wt_wr_row = $clog2(ROWS)'(r);
      for (int c = 0; c < COLS; c++) wt_wr_data[c] = W_store[run_idx][r][c];
    end
    @(posedge clk); #1;
    wt_wr_en = 1'b0;
  endtask

  task automatic load_act_task(input integer run_idx);
    @(posedge clk); #1;
    act_wr_en = 1'b1;
    for (int c = 0; c < COLS; c++) act_wr_data[c] = x_store[run_idx][c];
    @(posedge clk); #1;
    act_wr_en = 1'b0;
  endtask

  task automatic capture_and_ack(input integer run_idx);
    while (!output_valid[0]) @(posedge clk);
    capture_edge[run_idx] = clk_edges;
    for (int r = 0; r < ROWS; r++) begin
      captured_acc[run_idx][r] = acc[r];
      captured_ovf[run_idx][r] = ovf[r];
    end
    @(posedge clk); #1;
    ack = {ROWS{1'b1}};
    @(posedge clk); #1;
    ack = '0;
    while (!switch_ok) @(posedge clk);
  endtask

  string vec_path;
  integer fd, scan_ret;
  integer hdr_rows, hdr_cols;
  integer tmp_w, tmp_x, tmp_acc, tmp_ovf;

  initial begin
    fail_count      = 0;
    row_comparisons = 0;
    runs_passed     = 0;

    for (int i = 0; i < 256; i++) begin
      load_started[i] = 0;
      capture_done[i] = 0;
    end

    rst_n = 0; wt_wr_en = 0; act_wr_en = 0;
    start = 0; acc_retain = 0; ack = 0;
    wt_wr_row = '0; wt_wr_data = 0; act_wr_data = 0;

    if (!$value$plusargs("vectors=%s", vec_path)) begin
      $display("FAIL: DOUBLE_BUFFER_VEC no +vectors= argument");
      $finish;
    end

    fd = $fopen(vec_path, "r");
    if (fd == 0) begin
      $display("FAIL: DOUBLE_BUFFER_VEC cannot open vector file %s", vec_path);
      $finish;
    end

    scan_ret = $fscanf(fd, "%d %d %d\n", hdr_rows, hdr_cols, n_runs);
    if (scan_ret != 3 || hdr_rows != ROWS || hdr_cols != COLS) begin
      $display("FAIL: DOUBLE_BUFFER_VEC bad header (rows=%0d cols=%0d n_runs=%0d expected rows=%0d cols=%0d)",
        hdr_rows, hdr_cols, n_runs, ROWS, COLS);
      $fclose(fd);
      $finish;
    end

    for (int ri2 = 0; ri2 < n_runs; ri2++) begin
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++) begin
          scan_ret = $fscanf(fd, "%d", tmp_w);
          W_store[ri2][r][c] = byte'(tmp_w);
        end
      for (int c = 0; c < COLS; c++) begin
        scan_ret = $fscanf(fd, "%d", tmp_x);
        x_store[ri2][c] = byte'(tmp_x);
      end
      for (int r = 0; r < ROWS; r++) begin
        scan_ret = $fscanf(fd, "%d", tmp_acc);
        exp_acc[ri2][r] = tmp_acc;
      end
      for (int r = 0; r < ROWS; r++) begin
        scan_ret = $fscanf(fd, "%d", tmp_ovf);
        exp_ovf[ri2][r] = tmp_ovf;
      end
    end
    $fclose(fd);

    repeat(4) @(posedge clk); #1; rst_n = 1;
    repeat(2) @(posedge clk);

    fork
      begin
        for (int la = 0; la < n_runs; la++) begin
          if (la > 0) begin
            while (load_started[la-1] == 0) @(posedge clk);
          end
          load_weights_task(la);
          load_act_task(la);
          if (la > 0) begin
            while (capture_done[la-1] == 0) @(posedge clk);
          end
          while (!load_ready) @(posedge clk);
          @(posedge clk); #1;
          start = 1'b1;
          start_edge[la] = clk_edges;
          load_started[la] = 1;
          @(posedge clk); #1;
          start = 1'b0;
        end
      end

      begin
        for (int ca = 0; ca < n_runs; ca++) begin
          while (load_started[ca] == 0) @(posedge clk);
          capture_and_ack(ca);
          capture_done[ca] = 1;
        end
      end
    join

    for (int ri3 = 0; ri3 < n_runs; ri3++) begin
      integer run_ok;
      run_ok = 1;
      $display("RUN_TIMING: run=%0d start_edge=%0d capture_edge=%0d",
        ri3, start_edge[ri3], capture_edge[ri3]);
      for (int r = 0; r < ROWS; r++) begin
        row_comparisons++;
        $display("ROW_RESULT: run=%0d row=%0d acc=%0d ovf=%0d",
          ri3, r, captured_acc[ri3][r], captured_ovf[ri3][r]);
        if (captured_acc[ri3][r] !== exp_acc[ri3][r]) begin
          $display("FAIL: DOUBLE_BUFFER_VEC run %0d row %0d acc=%0d exp=%0d",
            ri3, r, captured_acc[ri3][r], exp_acc[ri3][r]);
          run_ok = 0; fail_count++;
        end
        if (captured_ovf[ri3][r] !== exp_ovf[ri3][r]) begin
          $display("FAIL: DOUBLE_BUFFER_VEC run %0d row %0d ovf=%0d exp=%0d",
            ri3, r, captured_ovf[ri3][r], exp_ovf[ri3][r]);
          run_ok = 0; fail_count++;
        end
      end
      if (run_ok) runs_passed++;
    end

    @(posedge clk); #1;
    $display("CLOCK_EDGES: %0d", clk_edges);
    $display("FREE_CYC: %0d", free_cyc);
    $display("OVERLAP_CYCLES: %0d", overlap_count);
    $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d", ROWS, COLS, SATURATE);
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
