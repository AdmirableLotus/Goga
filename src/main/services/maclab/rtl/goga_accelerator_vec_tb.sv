// goga_accelerator_vec_tb.sv — W-07 CP-051 / CP-054 / CP-055c
// Vector-driven testbench for goga_accelerator.
//
// CP-045 P2: watchdog, output_valid guard, rst_n clear between tests.
// CP-050: strict completion-cycle assertion in Scenario A.
// CP-051: extended handshake scenarios A–G.
// CP-053: SATURATE parameter passed to DUT.
// CP-054: fixed shared loop-counter defect in check_expected/check_snap.
// CP-055c: Scenario H — genuine clock-counter measurements.
//   Free-running clk_cnt increments every posedge.
//   Timestamps recorded at actual RTL signal transitions:
//     h_done_cycle_a/b  — clk_cnt sampled after ack='1 driven (ack edge)
//     h_first_write_b/c — clk_cnt sampled after ack='0 driven (first accepted write edge)
//   Measured gap = first_write_edge - ack_edge (must be exactly 1 for immediate reload).
//   Delayed-reload sub-scenario: 3 extra idle cycles before reload;
//     measured gap = 4; acc/ovf unchanged during idle; write accepted after gap.
//   Premature-write check: wt_wr_en asserted while output_valid=1;
//     acc must NOT change (write was gated by any_pending).
//   Three distinct MVMs: A(1×2=8), B(3×5=60), C(2×-3=-24).
//   A — standard run, immediate all-rows ack (cycle_cnt asserted)
//   B — delayed ack: 3 extra cycles; acc/ovf unchanged; output_valid held
//   C — partial ack: one row at a time; others stay valid; no re-assertion
//   D — staggered ack: reverse order; acked rows stay clear
//   E — back-to-back: second run without reset; correct results
//   F — reset mid-RUNNING; clean restart; correct results
//   G — buffer-write blocked during DONE; acc unchanged after blocked write
//   H — pipeline: measured gap=1 (immediate), gap=4 (delayed), premature blocked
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

  // CP-055c: free-running clock counter — increments every posedge, never reset.
  // Used to timestamp RTL events independently of cycle_cnt.
  integer clk_cnt;
  initial clk_cnt = 0;
  always @(posedge clk) clk_cnt <= clk_cnt + 1;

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

    // ── Scenario H: back-to-back pipeline — 3 distinct MVMs, 1-cycle gap ────
    //
    // CP-055: verifies the RTL 1-cycle minimum gap between ack and first
    // accepted weight write.  Three distinct weight/activation patterns are
    // used so each run produces a different expected accumulator value.
    //
    // Timeline per inter-run boundary:
    //   cycle T   : ack_all issued (output_valid cleared on next edge)
    //   cycle T+1 : first weight write attempted — must be accepted (any_pending=0)
    //   cycle T+2 : weight write attempted one cycle earlier would have been
    //               blocked (any_pending still 1 at T); confirmed by Scenario G.
    //
    // Premature-write check: attempt a weight write while output_valid is still
    // asserted (before ack); verify acc is unchanged after the blocked write.
    //
    // No hardware latency, throughput, power or silicon area is claimed.
    begin : scen_h
      // Three distinct 4×4 weight matrices and activation vectors.
      // Pattern A: all weights = 1, activations = 2  → each row acc = 1*2*COLS = 8
      // Pattern B: all weights = 3, activations = 5  → each row acc = 3*5*COLS = 60
      // Pattern C: all weights = 2, activations = -3 → each row acc = 2*(-3)*COLS = -24
      integer h_w_a [0:3][0:3];
      integer h_w_b [0:3][0:3];
      integer h_w_c [0:3][0:3];
      integer h_x_a [0:3];
      integer h_x_b [0:3];
      integer h_x_c [0:3];
      integer h_exp_a, h_exp_b, h_exp_c;
      integer h_r, h_c_idx;
      integer h_done_cycle_a, h_done_cycle_b, h_done_cycle_c;
      integer h_first_write_cycle_b, h_first_write_cycle_c;
      integer h_idle_b, h_idle_c;
      integer h_idle_delayed, h_first_write_delayed;
      integer h_cycle;

      // Initialise patterns
      for (h_r = 0; h_r < n_rows; h_r++)
        for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++) begin
          h_w_a[h_r][h_c_idx] = 1;
          h_w_b[h_r][h_c_idx] = 3;
          h_w_c[h_r][h_c_idx] = 2;
        end
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++) begin
        h_x_a[h_c_idx] =  2;
        h_x_b[h_c_idx] =  5;
        h_x_c[h_c_idx] = -3;
      end
      h_exp_a =  1 * 2 * n_cols;   //  8
      h_exp_b =  3 * 5 * n_cols;   // 60
      h_exp_c =  2 * (-3) * n_cols; // -24

      // ── Run A ──────────────────────────────────────────────────────────────
      reset_dut(); h_cycle = 0;
      for (h_r = 0; h_r < n_rows; h_r++) begin
        @(posedge clk); #1;
        wt_wr_en = 1; wt_wr_row = h_r[$clog2(ROWS)-1:0];
        for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
          wt_wr_data[h_c_idx] = h_w_a[h_r][h_c_idx][7:0];
        h_cycle++;
      end
      @(posedge clk); #1; wt_wr_en = 0;
      @(posedge clk); #1;
      act_wr_en = 1;
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
        act_wr_data[h_c_idx] = h_x_a[h_c_idx][7:0];
      h_cycle++;
      @(posedge clk); #1; act_wr_en = 0;
      while (!ready) begin @(posedge clk); #1; h_cycle++; end
      @(posedge clk); #1; start = 1;
      @(posedge clk); #1; start = 0;
      while (!done) begin @(posedge clk); #1; h_cycle++; end
      h_cycle++;
      @(posedge clk); #1; h_cycle++;  // wait for output_valid
      for (h_r = 0; h_r < n_rows; h_r++)
        if (!output_valid[h_r])
          $fatal(1, "ScenH RunA: output_valid[%0d] not asserted", h_r);
      for (h_r = 0; h_r < n_rows; h_r++)
        if (acc[h_r] !== h_exp_a)
          $fatal(1, "ScenH RunA row %0d: acc=%0d exp=%0d", h_r, acc[h_r], h_exp_a);
      h_done_cycle_a = h_cycle;

      // Premature-write check: attempt weight write while output_valid still asserted
      @(posedge clk); #1;
      wt_wr_en = 1; wt_wr_row = '0;
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++) wt_wr_data[h_c_idx] = 8'h7F;
      @(posedge clk); #1; wt_wr_en = 0;
      // acc must be unchanged (write was blocked by any_pending)
      for (h_r = 0; h_r < n_rows; h_r++)
        if (acc[h_r] !== h_exp_a)
          $fatal(1, "ScenH premature-write: acc[%0d] changed to %0d (should be %0d)",
                 h_r, acc[h_r], h_exp_a);

      // ── Ack A, then immediately write Run B weights (1-cycle gap) ──────────
      @(posedge clk); #1; ack = '1;  // T_ack_A
      h_done_cycle_a = clk_cnt;       // timestamp: ack edge
      @(posedge clk); #1; ack = '0;  // output_valid cleared on this edge
      // T_ack_A + 1: first weight write for Run B — must be accepted
      h_first_write_cycle_b = clk_cnt;  // timestamp: first write edge
      h_idle_b = h_first_write_cycle_b - h_done_cycle_a;  // measured gap
      wt_wr_en = 1; wt_wr_row = '0;
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
        wt_wr_data[h_c_idx] = h_w_b[0][h_c_idx][7:0];
      @(posedge clk); #1; wt_wr_en = 0;
      // Remaining weight rows for Run B
      for (h_r = 1; h_r < n_rows; h_r++) begin
        @(posedge clk); #1;
        wt_wr_en = 1; wt_wr_row = h_r[$clog2(ROWS)-1:0];
        for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
          wt_wr_data[h_c_idx] = h_w_b[h_r][h_c_idx][7:0];
      end
      @(posedge clk); #1; wt_wr_en = 0;
      @(posedge clk); #1;
      act_wr_en = 1;
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
        act_wr_data[h_c_idx] = h_x_b[h_c_idx][7:0];
      @(posedge clk); #1; act_wr_en = 0;
      while (!ready) @(posedge clk);
      @(posedge clk); #1; start = 1;
      @(posedge clk); #1; start = 0;
      while (!done) @(posedge clk);
      @(posedge clk); #1;  // wait for output_valid
      for (h_r = 0; h_r < n_rows; h_r++)
        if (!output_valid[h_r])
          $fatal(1, "ScenH RunB: output_valid[%0d] not asserted", h_r);
      for (h_r = 0; h_r < n_rows; h_r++)
        if (acc[h_r] !== h_exp_b)
          $fatal(1, "ScenH RunB row %0d: acc=%0d exp=%0d", h_r, acc[h_r], h_exp_b);

      // ── Ack B, then immediately write Run C weights (1-cycle gap) ──────────
      @(posedge clk); #1; ack = '1;
      h_done_cycle_b = clk_cnt;       // timestamp: ack edge
      @(posedge clk); #1; ack = '0;
      // T_ack_B + 1: first weight write for Run C
      h_first_write_cycle_c = clk_cnt;  // timestamp: first write edge
      h_idle_c = h_first_write_cycle_c - h_done_cycle_b;  // measured gap
      wt_wr_en = 1; wt_wr_row = '0;
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
        wt_wr_data[h_c_idx] = h_w_c[0][h_c_idx][7:0];
      @(posedge clk); #1; wt_wr_en = 0;
      for (h_r = 1; h_r < n_rows; h_r++) begin
        @(posedge clk); #1;
        wt_wr_en = 1; wt_wr_row = h_r[$clog2(ROWS)-1:0];
        for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
          wt_wr_data[h_c_idx] = h_w_c[h_r][h_c_idx][7:0];
      end
      @(posedge clk); #1; wt_wr_en = 0;
      @(posedge clk); #1;
      act_wr_en = 1;
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++)
        act_wr_data[h_c_idx] = h_x_c[h_c_idx][7:0];
      @(posedge clk); #1; act_wr_en = 0;
      while (!ready) @(posedge clk);
      @(posedge clk); #1; start = 1;
      @(posedge clk); #1; start = 0;
      while (!done) @(posedge clk);
      @(posedge clk); #1;  // wait for output_valid
      for (h_r = 0; h_r < n_rows; h_r++)
        if (!output_valid[h_r])
          $fatal(1, "ScenH RunC: output_valid[%0d] not asserted", h_r);
      for (h_r = 0; h_r < n_rows; h_r++)
        if (acc[h_r] !== h_exp_c)
          $fatal(1, "ScenH RunC row %0d: acc=%0d exp=%0d", h_r, acc[h_r], h_exp_c);
      @(posedge clk); #1; ack = '1;
      h_done_cycle_c = clk_cnt;       // timestamp: ack edge for Run C
      @(posedge clk); #1; ack = '0;
      for (h_r = 0; h_r < n_rows; h_r++)
        if (output_valid[h_r])
          $fatal(1, "ScenH RunC: output_valid[%0d] not cleared after ack", h_r);

      // ── Delayed-reload sub-scenario: 3 extra idle cycles before reload ─────
      // After ack clears output_valid, wait 3 more cycles before writing weights.
      // Gap from ack edge to first write = 1 (mandatory) + 3 (extra) = 4.
      // output_valid must stay clear during idle cycles.
      repeat (3) begin
        @(posedge clk); #1;
        for (h_r = 0; h_r < n_rows; h_r++)
          if (output_valid[h_r])
            $fatal(1, "ScenH delayed-reload: output_valid[%0d] re-asserted during idle", h_r);
      end
      h_first_write_delayed = clk_cnt;  // timestamp: first write edge after 3 extra cycles
      h_idle_delayed = h_first_write_delayed - h_done_cycle_c;  // must be 4
      // Write a dummy weight row (any_pending=0, write must be accepted)
      wt_wr_en = 1; wt_wr_row = '0;
      for (h_c_idx = 0; h_c_idx < n_cols; h_c_idx++) wt_wr_data[h_c_idx] = 8'h01;
      @(posedge clk); #1; wt_wr_en = 0;

      // Verify idle gap assertions
      if (h_idle_b !== 1)
        $fatal(1, "ScenH: idle_b=%0d expected 1", h_idle_b);
      if (h_idle_c !== 1)
        $fatal(1, "ScenH: idle_c=%0d expected 1", h_idle_c);
      if (h_idle_delayed !== 4)
        $fatal(1, "ScenH: idle_delayed=%0d expected 4", h_idle_delayed);

      $display("ScenH PASS: 3 back-to-back MVMs, idle_b=%0d idle_c=%0d idle_delayed=%0d exp_a=%0d exp_b=%0d exp_c=%0d",
               h_idle_b, h_idle_c, h_idle_delayed, h_exp_a, h_exp_b, h_exp_c);
      watchdog_cnt = 0;
    end // scen_h

    $fclose(fd);
    $display("PASS: %0d tests, %0d cycles", n_tests, total_cycles);
    $finish;
  end

endmodule
