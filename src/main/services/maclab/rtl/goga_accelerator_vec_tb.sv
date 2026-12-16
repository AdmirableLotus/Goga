// goga_accelerator_vec_tb.sv — W-07 CP-050
// Vector-driven testbench for goga_accelerator.
//
// Reads a vector file produced by the TypeScript SW reference (hardware.ts emitAcceleratorVectorFile).
// Verifies arithmetic, loading, execution sequencing, reset, output_valid timing,
// acknowledgment and repeated calculations.
//
// CP-045 P2 fixes:
//   - Bounded watchdog (MAX_CYCLES) prevents infinite loops.
//   - Guard prevents starting a new calculation while output_valid is still asserted.
//   - Accumulator clear via rst_n between tests.
// CP-050: strict completion-cycle assertion — $fatal if cycle_cnt !== exp_completion_cycle at DONE.
//
// Vector file format (produced by emitAcceleratorVectorFile):
//   Header: rows cols n_tests
//   Per-test block:
//     rows lines of COLS INT8 weight values (one row per line)
//     1 line of COLS INT8 activation values
//     1 line of ROWS INT32 expected accumulators
//     1 line of ROWS expected overflow flags
//     1 line: expCompletionCycle (integer)
//
// Emits: "PASS: N tests, M cycles" on success.
// Uses $fatal on any mismatch.
//
// Run (toolchain-capable host):
//   iverilog -g2012 -o goga_accelerator_vec_tb.vvp \
//     goga_mac.sv goga_mac_array.sv goga_weight_buffer.sv \
//     goga_activation_buffer.sv goga_mac_controller.sv \
//     goga_mac_output.sv goga_accelerator.sv \
//     goga_accelerator_vec_tb.sv
//   vvp goga_accelerator_vec_tb.vvp +vectors=goga_accelerator_vectors.txt
//
// Toolchain blocker on this host: iverilog/verilator/yosys not installed.

`timescale 1ns/1ps
module goga_accelerator_vec_tb;

  parameter int ROWS      = 4;
  parameter int COLS      = 4;
  parameter int ACC_W     = 32;
  parameter int MAX_CYCLES = 100000;  // watchdog: $fatal if exceeded

  logic                                clk = 0;
  logic                                rst_n;
  logic                                wt_wr_en;
  logic [$clog2(ROWS)-1:0]             wt_wr_row;
  logic signed [COLS-1:0][7:0]         wt_wr_data;
  logic                                act_wr_en;
  logic signed [COLS-1:0][7:0]         act_wr_data;
  logic                                start;
  logic                                ready, busy, done;
  logic signed [ROWS-1:0][ACC_W-1:0]   acc;
  logic        [ROWS-1:0]              ovf;
  logic [ROWS-1:0]                     output_valid;
  logic [ROWS-1:0]                     ack;

  goga_accelerator #(.ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W)) dut (
    .clk(clk), .rst_n(rst_n),
    .wt_wr_en(wt_wr_en), .wt_wr_row(wt_wr_row), .wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en), .act_wr_data(act_wr_data),
    .start(start), .ready(ready), .busy(busy), .done(done),
    .acc(acc), .ovf(ovf), .output_valid(output_valid), .ack(ack)
  );

  always #5 clk = ~clk;

  integer fd, n_tests, n_rows, n_cols, test_idx;
  integer total_cycles, cycle_cnt;
  integer r, c;
  integer tmp_val;
  string  vec_file;
  integer w_row_data [ROWS-1:0][COLS-1:0];
  integer x_data     [COLS-1:0];
  integer exp_acc    [ROWS-1:0];
  integer exp_ovf    [ROWS-1:0];
  integer exp_completion;

  // Watchdog counter — incremented every clock, reset per test
  integer watchdog_cnt;

  task reset_dut;
    rst_n      = 0; wt_wr_en = 0; act_wr_en = 0;
    start      = 0; ack      = '0;
    @(posedge clk); @(posedge clk);
    rst_n = 1;
    @(posedge clk);
    watchdog_cnt = 0;
  endtask

  // Watchdog: abort if any test takes too long
  always @(posedge clk) begin
    if (rst_n) begin
      watchdog_cnt <= watchdog_cnt + 1;
      if (watchdog_cnt >= MAX_CYCLES)
        $fatal(1, "TIMEOUT: watchdog exceeded %0d cycles", MAX_CYCLES);
    end
  end

  initial begin
    if (!$value$plusargs("vectors=%s", vec_file))
      vec_file = "goga_accelerator_vectors.txt";

    fd = $fopen(vec_file, "r");
    if (fd == 0)
      $fatal(1, "Cannot open vector file: %s", vec_file);

    if ($fscanf(fd, "%d %d %d\n", n_rows, n_cols, n_tests) != 3)
      $fatal(1, "Bad vector file header");

    total_cycles = 0;
    reset_dut();

    for (test_idx = 0; test_idx < n_tests; test_idx++) begin
      // Read weight rows
      for (r = 0; r < n_rows; r++)
        for (c = 0; c < n_cols; c++) begin
          if ($fscanf(fd, "%d", tmp_val) != 1)
            $fatal(1, "Bad weight data test %0d row %0d col %0d", test_idx, r, c);
          w_row_data[r][c] = tmp_val;
        end
      // Read activations
      for (c = 0; c < n_cols; c++) begin
        if ($fscanf(fd, "%d", tmp_val) != 1)
          $fatal(1, "Bad activation data test %0d col %0d", test_idx, c);
        x_data[c] = tmp_val;
      end
      // Read expected outputs
      for (r = 0; r < n_rows; r++) begin
        if ($fscanf(fd, "%d", tmp_val) != 1)
          $fatal(1, "Bad expAcc test %0d row %0d", test_idx, r);
        exp_acc[r] = tmp_val;
      end
      for (r = 0; r < n_rows; r++) begin
        if ($fscanf(fd, "%d", tmp_val) != 1)
          $fatal(1, "Bad expOvf test %0d row %0d", test_idx, r);
        exp_ovf[r] = tmp_val;
      end
      if ($fscanf(fd, "%d\n", exp_completion) != 1)
        $fatal(1, "Bad expCompletionCycle test %0d", test_idx);

      reset_dut();
      cycle_cnt = 0;

      // Load weights (one row per cycle)
      for (r = 0; r < n_rows; r++) begin
        @(posedge clk); #1;
        wt_wr_en  = 1;
        wt_wr_row = r[$clog2(ROWS)-1:0];
        for (c = 0; c < n_cols; c++)
          wt_wr_data[c] = w_row_data[r][c][7:0];
        cycle_cnt++;
      end
      @(posedge clk); #1; wt_wr_en = 0;

      // Load activations
      @(posedge clk); #1;
      act_wr_en = 1;
      for (c = 0; c < n_cols; c++)
        act_wr_data[c] = x_data[c][7:0];
      cycle_cnt++;
      @(posedge clk); #1; act_wr_en = 0;

      // Wait for ready
      while (!ready) begin @(posedge clk); #1; cycle_cnt++; end

      // Start execution
      @(posedge clk); #1; start = 1;
      @(posedge clk); #1; start = 0;

      // Wait for done
      while (!done) begin @(posedge clk); #1; cycle_cnt++; end
      cycle_cnt++;

      // CP-050: strict completion-cycle assertion
      if (cycle_cnt !== exp_completion)
        $fatal(1, "Test %0d: cycle_cnt=%0d expected exp_completion_cycle=%0d",
               test_idx, cycle_cnt, exp_completion);

      // Wait one cycle for output_valid to assert
      @(posedge clk); #1; cycle_cnt++;

      // Check output_valid
      for (r = 0; r < n_rows; r++) begin
        if (!output_valid[r])
          $fatal(1, "Test %0d: output_valid[%0d] not asserted after done", test_idx, r);
      end

      // Check accumulator values
      for (r = 0; r < n_rows; r++) begin
        if (acc[r] !== exp_acc[r][ACC_W-1:0])
          $fatal(1, "Test %0d row %0d: acc=%0d expected=%0d", test_idx, r, acc[r], exp_acc[r]);
        if (ovf[r] !== exp_ovf[r][0:0])
          $fatal(1, "Test %0d row %0d: ovf=%0d expected=%0d", test_idx, r, ovf[r], exp_ovf[r]);
      end

      // Acknowledge all rows
      @(posedge clk); #1;
      ack = '1;
      @(posedge clk); #1;
      ack = '0;

      // Check output_valid cleared after ack
      @(posedge clk); #1;
      for (r = 0; r < n_rows; r++) begin
        if (output_valid[r])
          $fatal(1, "Test %0d: output_valid[%0d] not cleared after ack", test_idx, r);
      end

      // Guard: ensure output_valid is fully cleared before next test
      for (r = 0; r < n_rows; r++) begin
        if (output_valid[r])
          $fatal(1, "Test %0d: output_valid[%0d] still asserted before next test start", test_idx, r);
      end

      total_cycles += cycle_cnt;
      watchdog_cnt = 0;  // reset watchdog between tests
    end

    $fclose(fd);
    $display("PASS: %0d tests, %0d cycles", n_tests, total_cycles);
    $finish;
  end

endmodule
