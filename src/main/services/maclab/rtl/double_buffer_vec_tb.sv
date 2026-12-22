// double_buffer_vec_tb.sv — W-07 CP-075
//
// Vector-driven SW-vs-RTL equivalence testbench for goga_double_buffer_accelerator.
// Reads a vector file produced by emitDoubleBufferVectorFile (hardware.ts).
//
// CP-075: ROWS, COLS, SATURATE are now compile-time parameters (iverilog -P flags)
// so the testbench can be driven at any dimension without recompilation.
//
// CP-074: pipelined execution — load run N+1 into the load bank while run N
// is computing.  load_started[N] is set at the exact posedge where start is
// asserted for run N, so Thread A for run N+1 begins loading on the very next
// cycle.  OVERLAP_CYCLES counts posedge cycles where (wt_wr_en||act_wr_en)
// and active_busy are both high.
//
// Pass condition: all rows of all runs match expected values.
// Summary line: "OVERLAP_CYCLES: N"
//               "PASS: DOUBLE_BUFFER_VEC N runs, M row-comparisons"
// Failure line:  "FAIL: DOUBLE_BUFFER_VEC ..."
//
// No hardware latency, throughput, power or silicon area is claimed.

`timescale 1ns/1ps

module double_buffer_vec_tb
  #(parameter int ROWS     = 4,
    parameter int COLS     = 4,
    parameter int ACC_W    = 32,
    parameter bit SATURATE = 0);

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

  integer n_runs;
  byte    W_store [256][4][4];
  byte    x_store [256][4];
  integer exp_acc [256][4];
  integer exp_ovf [256][4];

  integer fail_count;
  integer row_comparisons;
  integer runs_passed;

  integer captured_acc [256][4];
  integer captured_ovf [256][4];

  // load_started[i]: set to 1 at the posedge where start is asserted for run i
  // capture_done[i]: set to 1 after run i has been captured and acked
  integer load_started [256];
  integer capture_done [256];

  // Overlap counter: posedge cycles where (wt_wr_en||act_wr_en) && active_busy
  integer overlap_count;
  initial overlap_count = 0;

  always @(posedge clk) begin
    if (rst_n && (wt_wr_en || act_wr_en) && active_busy)
      overlap_count = overlap_count + 1;
  end

  // Load weights into load bank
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

  // Load activations into load bank
  task automatic load_act_task(input integer run_idx);
    @(posedge clk); #1;
    act_wr_en = 1'b1;
    for (int c = 0; c < COLS; c++) act_wr_data[c] = x_store[run_idx][c];
    @(posedge clk); #1;
    act_wr_en = 1'b0;
  endtask

  // Wait for output_valid, capture, ack, wait for switch_ok
  task automatic capture_and_ack(input integer run_idx);
    while (!output_valid[0]) @(posedge clk);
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
    wt_wr_row = 0; wt_wr_data = 0; act_wr_data = 0;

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
      $display("FAIL: DOUBLE_BUFFER_VEC bad header (rows=%0d cols=%0d n_runs=%0d)", hdr_rows, hdr_cols, n_runs);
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
      // Thread A: for each run, load into load bank then assert start.
      // For run N>0: begin loading immediately after run N-1's start pulse
      // (load_started[N-1] is set at the posedge where start fires for run N-1).
      // This means loading of run N overlaps with run N-1's compute phase.
      // After loading, wait for run N-1 to be acked (capture_done[N-1]) before
      // asserting start for run N.
      begin
        for (int la = 0; la < n_runs; la++) begin
          if (la > 0) begin
            // Wait until run la-1's start pulse has fired
            while (load_started[la-1] == 0) @(posedge clk);
          end
          // Load run la into load bank (overlaps with run la-1 computing)
          load_weights_task(la);
          load_act_task(la);
          // Wait for run la-1 to be captured+acked before asserting start
          if (la > 0) begin
            while (capture_done[la-1] == 0) @(posedge clk);
          end
          // Assert start: wait for load_ready, then pulse start.
          // Set load_started[la] at the exact posedge where start fires.
          while (!load_ready) @(posedge clk);
          @(posedge clk); #1;
          start = 1'b1;
          load_started[la] = 1;  // set NOW — run la+1 can begin loading next cycle
          @(posedge clk); #1;
          start = 1'b0;
        end
      end

      // Thread B: for each run, wait for start, then capture+ack.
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
      for (int r = 0; r < ROWS; r++) begin
        row_comparisons++;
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

    #10;
    if (fail_count == 0 && runs_passed == n_runs) begin
      $display("OVERLAP_CYCLES: %0d", overlap_count);
      $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d", ROWS, COLS, SATURATE);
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
