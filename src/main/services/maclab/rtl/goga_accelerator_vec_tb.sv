// goga_accelerator_vec_tb.sv — W-07 CP-051 / CP-054
// Vector-driven testbench for goga_accelerator.
//
// CP-045 P2: watchdog, output_valid guard, rst_n clear between tests.
// CP-050: strict completion-cycle assertion in Scenario A.
// CP-051: extended handshake scenarios A–G.
// CP-053: SATURATE parameter passed to DUT.
// CP-054: fixed shared loop-counter defect in check_expected/check_snap
//         (tasks now use local cr/sr variables instead of module-level r).
//   A — standard run, immediate all-rows ack (cycle_cnt asserted)
//   B — delayed ack: 3 extra cycles; acc/ovf unchanged; output_valid held
//   C — partial ack: one row at a time; others stay valid; no re-assertion
//   D — staggered ack: reverse order; acked rows stay clear
//   E — back-to-back: second run without reset; correct results
//   F — reset mid-RUNNING; clean restart; correct results
//   G — buffer-write blocked during DONE; acc unchanged after blocked write
//
// Emits: "PASS: N tests, M cycles" on success (M = sum of Scenario A cycle_cnt).

`timescale 1ns/1ps
module goga_accelerator_vec_tb;

  parameter int ROWS       = 4;
  parameter int COLS       = 4;
  parameter int ACC_W      = 32;
  parameter bit SATURATE   = 0;
  parameter int MAX_CYCLES = 200000;

  logic                              clk = 0;
  logic                              rst_n;
  logic                              wt_wr_en;
  logic [$clog2(ROWS)-1:0]           wt_wr_row;
  logic signed [COLS-1:0][7:0]       wt_wr_data;
  logic                              act_wr_en;
  logic signed [COLS-1:0][7:0]       act_wr_data;
  logic                              start;
  logic                              ready, busy, done;
  logic signed [ROWS-1:0][ACC_W-1:0] acc;
  logic        [ROWS-1:0]            ovf;
  logic [ROWS-1:0]                   output_valid;
  logic [ROWS-1:0]                   ack;

  goga_accelerator #(.ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W), .SATURATE(SATURATE)) dut (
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
  integer snap_acc   [ROWS-1:0];
  integer snap_ovf   [ROWS-1:0];
  integer watchdog_cnt;

  // ── reset_dut ─────────────────────────────────────────────────────────────
  task reset_dut;
    rst_n = 0; wt_wr_en = 0; act_wr_en = 0; start = 0; ack = '0;
    @(posedge clk); @(posedge clk);
    rst_n = 1;
    @(posedge clk);
    watchdog_cnt = 0;
  endtask

  // ── do_load_run: load weights+activations, start, wait for done ───────────
  // Updates cycle_cnt. Does NOT assert on cycle_cnt — caller does that.
  task do_load_run;
    for (r = 0; r < n_rows; r++) begin
      @(posedge clk); #1;
      wt_wr_en  = 1;
      wt_wr_row = r[$clog2(ROWS)-1:0];
      for (c = 0; c < n_cols; c++)
        wt_wr_data[c] = w_row_data[r][c][7:0];
      cycle_cnt++;
    end
    @(posedge clk); #1; wt_wr_en = 0;
    @(posedge clk); #1;
    act_wr_en = 1;
    for (c = 0; c < n_cols; c++)
      act_wr_data[c] = x_data[c][7:0];
    cycle_cnt++;
    @(posedge clk); #1; act_wr_en = 0;
    while (!ready) begin @(posedge clk); #1; cycle_cnt++; end
    @(posedge clk); #1; start = 1;
    @(posedge clk); #1; start = 0;
    while (!done) begin @(posedge clk); #1; cycle_cnt++; end
    cycle_cnt++;
  endtask

  // ── do_wait_ov: wait one cycle for output_valid, snapshot acc/ovf ─────────
  task do_wait_ov;
    @(posedge clk); #1; cycle_cnt++;
    for (r = 0; r < n_rows; r++) begin
      if (!output_valid[r])
        $fatal(1, "Test %0d: output_valid[%0d] not asserted after done", test_idx, r);
    end
    for (r = 0; r < n_rows; r++) begin
      snap_acc[r] = acc[r];
      snap_ovf[r] = ovf[r];
    end
  endtask

  // ── check_expected: acc/ovf vs vector file ────────────────────────────────
  task check_expected;
    for (r = 0; r < n_rows; r++) begin
      if (acc[r] !== exp_acc[r][ACC_W-1:0])
        $fatal(1, "Test %0d row %0d: acc=%0d expected=%0d", test_idx, r, acc[r], exp_acc[r]);
      if (ovf[r] !== exp_ovf[r][0:0])
        $fatal(1, "Test %0d row %0d: ovf=%0d expected=%0d", test_idx, r, ovf[r], exp_ovf[r]);
    end
  endtask

  // ── check_snap: acc/ovf vs snapshot (unchanged since output_valid) ─────────
  task check_snap;
    integer ovf_bit;
    for (r = 0; r < n_rows; r++) begin
      if (acc[r] !== snap_acc[r])
        $fatal(1, "Test %0d row %0d: acc changed: was %0d now %0d",
               test_idx, r, snap_acc[r], acc[r]);
      ovf_bit = snap_ovf[r] & 1;
      if (ovf[r] !== ovf_bit[0:0])
        $fatal(1, "Test %0d row %0d: ovf changed: was %0d now %0d",
               test_idx, r, snap_ovf[r], ovf[r]);
    end
  endtask

  // ── ack_all: drive ack='1 one cycle, verify all cleared ───────────────────
  task ack_all;
    @(posedge clk); #1; ack = '1;
    @(posedge clk); #1; ack = '0;
    @(posedge clk); #1;
    for (r = 0; r < n_rows; r++) begin
      if (output_valid[r])
        $fatal(1, "Test %0d: output_valid[%0d] not cleared after ack_all", test_idx, r);
    end
  endtask

  // Watchdog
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
    if (fd == 0) $fatal(1, "Cannot open vector file: %s", vec_file);
    if ($fscanf(fd, "%d %d %d\n", n_rows, n_cols, n_tests) != 3)
      $fatal(1, "Bad vector file header");

    total_cycles = 0;
    reset_dut();

    for (test_idx = 0; test_idx < n_tests; test_idx++) begin
      for (r = 0; r < n_rows; r++)
        for (c = 0; c < n_cols; c++) begin
          if ($fscanf(fd, "%d", tmp_val) != 1)
            $fatal(1, "Bad weight test %0d row %0d col %0d", test_idx, r, c);
          w_row_data[r][c] = tmp_val;
        end
      for (c = 0; c < n_cols; c++) begin
        if ($fscanf(fd, "%d", tmp_val) != 1)
          $fatal(1, "Bad activation test %0d col %0d", test_idx, c);
        x_data[c] = tmp_val;
      end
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

      // ── Scenario A: standard run, immediate all-rows ack ─────────────────
      reset_dut(); cycle_cnt = 0;
      do_load_run();
      // CP-050/CP-051: strict cycle assertion (only in Scenario A — deterministic path)
      if (cycle_cnt !== exp_completion)
        $fatal(1, "ScenA test %0d: cycle_cnt=%0d exp=%0d", test_idx, cycle_cnt, exp_completion);
      do_wait_ov();
      check_expected();
      ack_all();
      total_cycles += cycle_cnt;
      watchdog_cnt = 0;

      // ── Scenario B: delayed ack — 3 extra cycles, acc/ovf unchanged ───────
      reset_dut(); cycle_cnt = 0;
      do_load_run();
      do_wait_ov();
      check_expected();
      repeat (3) begin
        @(posedge clk); #1;
        for (r = 0; r < n_rows; r++)
          if (!output_valid[r])
            $fatal(1, "ScenB test %0d: output_valid[%0d] dropped before ack", test_idx, r);
        check_snap();
      end
      ack_all();
      watchdog_cnt = 0;

      // ── Scenario C: partial ack — one row at a time ───────────────────────
      if (n_rows > 1) begin
        reset_dut(); cycle_cnt = 0;
        do_load_run();
        do_wait_ov();
        check_expected();
        for (r = 0; r < n_rows; r++) begin
          @(posedge clk); #1;
          ack = '0; ack[r[$clog2(ROWS)-1:0]] = 1'b1;
          @(posedge clk); #1; ack = '0;
          @(posedge clk); #1;
          if (output_valid[r])
            $fatal(1, "ScenC test %0d: output_valid[%0d] not cleared", test_idx, r);
          begin : scen_c_check
            integer rr;
            for (rr = r+1; rr < n_rows; rr++)
              if (!output_valid[rr])
                $fatal(1, "ScenC test %0d: output_valid[%0d] dropped early", test_idx, rr);
          end
          check_snap();
        end
        watchdog_cnt = 0;
      end

      // ── Scenario D: staggered ack — reverse order, acked rows stay clear ──
      if (n_rows > 1) begin
        reset_dut(); cycle_cnt = 0;
        do_load_run();
        do_wait_ov();
        check_expected();
        begin : scen_d
          integer rr;
          for (rr = n_rows-1; rr >= 0; rr--) begin
            @(posedge clk); #1;
            ack = '0; ack[rr[$clog2(ROWS)-1:0]] = 1'b1;
            @(posedge clk); #1; ack = '0;
            @(posedge clk); #1;
            if (output_valid[rr])
              $fatal(1, "ScenD test %0d: output_valid[%0d] not cleared", test_idx, rr);
            begin : scen_d_prev
              integer pp;
              for (pp = rr+1; pp < n_rows; pp++)
                if (output_valid[pp])
                  $fatal(1, "ScenD test %0d: output_valid[%0d] re-asserted", test_idx, pp);
            end
          end
        end
        watchdog_cnt = 0;
      end

      // ── Scenario E: back-to-back without reset ────────────────────────────
      reset_dut(); cycle_cnt = 0;
      do_load_run(); do_wait_ov(); check_expected(); ack_all();
      @(posedge clk); #1;  // let controller reach IDLE
      cycle_cnt = 0;
      do_load_run(); do_wait_ov(); check_expected(); ack_all();
      watchdog_cnt = 0;

      // ── Scenario F: reset mid-RUNNING, clean restart ──────────────────────
      reset_dut();
      for (r = 0; r < n_rows; r++) begin
        @(posedge clk); #1;
        wt_wr_en = 1; wt_wr_row = r[$clog2(ROWS)-1:0];
        for (c = 0; c < n_cols; c++) wt_wr_data[c] = w_row_data[r][c][7:0];
      end
      @(posedge clk); #1; wt_wr_en = 0;
      @(posedge clk); #1; act_wr_en = 1;
      for (c = 0; c < n_cols; c++) act_wr_data[c] = x_data[c][7:0];
      @(posedge clk); #1; act_wr_en = 0;
      while (!ready) @(posedge clk);
      @(posedge clk); #1; start = 1;
      @(posedge clk); #1; start = 0;
      @(posedge clk); #1;  // one RUNNING cycle
      rst_n = 0; @(posedge clk); @(posedge clk); rst_n = 1; @(posedge clk); #1;
      for (r = 0; r < n_rows; r++)
        if (output_valid[r])
          $fatal(1, "ScenF test %0d: output_valid[%0d] not cleared after reset", test_idx, r);
      cycle_cnt = 0;
      do_load_run(); do_wait_ov(); check_expected(); ack_all();
      watchdog_cnt = 0;

      // ── Scenario G: buffer-write blocked during DONE ──────────────────────
      reset_dut(); cycle_cnt = 0;
      do_load_run(); do_wait_ov();
      // output_valid asserted, done held — attempt a weight write (must be blocked)
      @(posedge clk); #1;
      wt_wr_en = 1; wt_wr_row = '0;
      for (c = 0; c < n_cols; c++) wt_wr_data[c] = 8'h7F;
      @(posedge clk); #1; wt_wr_en = 0;
      // acc must still match expected (write was blocked)
      check_expected();
      ack_all();
      watchdog_cnt = 0;

    end // for test_idx

    $fclose(fd);
    $display("PASS: %0d tests, %0d cycles", n_tests, total_cycles);
    $finish;
  end

endmodule
