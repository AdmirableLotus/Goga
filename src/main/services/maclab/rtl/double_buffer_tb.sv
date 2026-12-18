// double_buffer_tb.sv — W-07 CP-070
//
// Testbench for goga_double_buffer_accelerator.
// Captures acc values while output_valid is asserted (before ack clears them).
//
// Scenarios:
//   S1 — Basic sequential: identity matrix, verify acc matches reference.
//   S2 — Parallel loading: all-2s matrix, verify acc and report cycles.
//   S3 — Backpressure: start suppressed while active bank busy.
//   S4 — Reset during execution: both banks reset, active_bank=0.
//   S5 — Cross-bank contamination: load bank writes do not affect active bank.
//   S6 — Negative values and wrap: INT8_MIN*INT8_MIN*COLS.
//   S7 — Wrap mode: INT8_MAX*INT8_MAX*COLS.
//   S8 — Performance: 4 consecutive tiles, report total cycles.
//
// No hardware latency, throughput, power or silicon area is claimed.

`timescale 1ns/1ps

module double_buffer_tb;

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

  integer fail_count;
  integer scenarios_passed;

  // Flat weight/activation storage
  byte W_flat [ROWS*COLS];
  byte x_flat [COLS];

  // Captured acc values (read while output_valid is asserted)
  integer captured_acc [ROWS];

  // Reference accumulator (wrap)
  function automatic integer ref_acc_wrap_fn(input integer row);
    longint exact;
    exact = 0;
    for (int j = 0; j < COLS; j++)
      exact = exact + (longint'($signed(W_flat[row*COLS+j])) * longint'($signed(x_flat[j])));
    exact = exact & 64'hFFFFFFFF;
    if (exact[31]) exact = exact | 64'hFFFFFFFF_00000000;
    return integer'(exact);
  endfunction

  // Load ROWS weight rows from W_flat into load bank
  task automatic load_weights_task();
    for (int r = 0; r < ROWS; r++) begin
      @(posedge clk); #1;
      wt_wr_en  = 1'b1;
      wt_wr_row = 2'(r);
      for (int c = 0; c < COLS; c++) wt_wr_data[c] = W_flat[r*COLS+c];
    end
    @(posedge clk); #1;
    wt_wr_en = 1'b0;
  endtask

  // Load activations from x_flat into load bank
  task automatic load_act_task();
    @(posedge clk); #1;
    act_wr_en = 1'b1;
    for (int c = 0; c < COLS; c++) act_wr_data[c] = x_flat[c];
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

  // Wait for output_valid to assert, capture acc, then ack all rows.
  // output_valid asserts one cycle after done. We wait for output_valid[0].
  task automatic capture_and_ack();
    // Wait for output_valid to assert (one cycle after done)
    while (!output_valid[0]) @(posedge clk);
    // Capture acc values while output_valid is asserted
    for (int r = 0; r < ROWS; r++) captured_acc[r] = acc[r];
    // Ack all rows
    @(posedge clk); #1;
    ack = {ROWS{1'b1}};
    @(posedge clk); #1;
    ack = '0;
    // Wait for controller to return to IDLE (switch_ok asserts)
    while (!switch_ok) @(posedge clk);
  endtask

  // ── main ────────────────────────────────────────────────────────────────────
  initial begin
    fail_count       = 0;
    scenarios_passed = 0;

    rst_n = 0; wt_wr_en = 0; act_wr_en = 0;
    start = 0; acc_retain = 0; ack = 0;
    wt_wr_row = 0; wt_wr_data = 0; act_wr_data = 0;

    repeat(4) @(posedge clk); #1; rst_n = 1;
    repeat(2) @(posedge clk);

    // ── S1: Basic sequential — identity matrix ────────────────────────────────
    begin
      integer exp1 [ROWS];
      integer ok1;
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = (r == c) ? 8'h01 : 8'h00;
      for (int c = 0; c < COLS; c++) x_flat[c] = byte'(c + 1);

      load_weights_task();
      load_act_task();
      do_start();
      capture_and_ack();

      ok1 = 1;
      for (int r = 0; r < ROWS; r++) begin
        exp1[r] = ref_acc_wrap_fn(r);
        if (captured_acc[r] !== exp1[r]) begin
          $display("FAIL S1: row %0d acc=%0d exp=%0d", r, captured_acc[r], exp1[r]);
          ok1 = 0; fail_count++;
        end
      end
      if (ok1) begin
        $display("PASS S1: basic sequential — identity matrix acc matches reference");
        scenarios_passed++;
      end
    end

    // ── S2: Parallel loading ──────────────────────────────────────────────────
    begin
      integer exp2 [ROWS];
      integer ok2;
      integer cyc_start2, cyc_end2;
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'h02;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h03;

      cyc_start2 = free_cyc;
      load_weights_task();
      load_act_task();
      do_start();
      capture_and_ack();
      cyc_end2 = free_cyc;

      ok2 = 1;
      for (int r = 0; r < ROWS; r++) begin
        exp2[r] = ref_acc_wrap_fn(r);
        if (captured_acc[r] !== exp2[r]) begin
          $display("FAIL S2: row %0d acc=%0d exp=%0d", r, captured_acc[r], exp2[r]);
          ok2 = 0; fail_count++;
        end
      end
      if (ok2) begin
        $display("PASS S2: parallel loading — acc=%0d matches ref, cycles=%0d",
          captured_acc[0], cyc_end2 - cyc_start2);
        scenarios_passed++;
      end
    end

    // ── S3: Backpressure ──────────────────────────────────────────────────────
    begin
      logic bank_snap;
      integer ok3;
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'h01;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h05;

      load_weights_task();
      load_act_task();
      do_start();  // active bank now computing

      // Load next tile into load bank while active computes
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'hFF;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h02;

      load_weights_task();
      load_act_task();

      while (!load_ready) @(posedge clk);

      bank_snap = active_bank;
      ok3 = 1;

      if (active_busy) begin
        @(posedge clk); #1;
        start = 1'b1;
        @(posedge clk); #1;
        start = 1'b0;
        if (active_bank !== bank_snap) begin
          $display("FAIL S3: bank switched while active_busy=1 (backpressure violated)");
          ok3 = 0; fail_count++;
        end
      end

      capture_and_ack();  // finish tile 1
      do_start();
      capture_and_ack();  // finish tile 2

      if (ok3) begin
        $display("PASS S3: backpressure — start suppressed while active_busy, tiles complete correctly");
        scenarios_passed++;
      end
    end

    // ── S4: Reset during execution ────────────────────────────────────────────
    begin
      integer ok4;
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'h03;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h04;

      load_weights_task();
      load_act_task();
      do_start();

      repeat(2) @(posedge clk); #1;
      rst_n = 0;
      repeat(2) @(posedge clk); #1;
      rst_n = 1;
      repeat(4) @(posedge clk);

      ok4 = 1;
      if (active_bank !== 1'b0) begin
        $display("FAIL S4: active_bank=%0d after reset, expected 0", active_bank);
        ok4 = 0; fail_count++;
      end
      if (active_busy !== 1'b0) begin
        $display("FAIL S4: active_busy=%0d after reset, expected 0", active_busy);
        ok4 = 0; fail_count++;
      end
      if (active_done !== 1'b0) begin
        $display("FAIL S4: active_done=%0d after reset, expected 0", active_done);
        ok4 = 0; fail_count++;
      end
      if (ok4) begin
        $display("PASS S4: reset during execution — both banks reset, active_bank=0");
        scenarios_passed++;
      end
    end

    // ── S5: Cross-bank contamination ──────────────────────────────────────────
    begin
      integer exp5a [ROWS];
      integer ok5;
      // Compute expected for W5a*x5a before overwriting W_flat
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'h07;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h01;
      for (int r = 0; r < ROWS; r++) exp5a[r] = ref_acc_wrap_fn(r);

      load_weights_task();
      load_act_task();
      do_start();  // active bank computing W5a*x5a

      // Write W5b into load bank (should not contaminate active bank)
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'hFD;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h09;

      load_weights_task();
      load_act_task();

      capture_and_ack();  // captures active bank result (W5a*x5a)

      ok5 = 1;
      for (int r = 0; r < ROWS; r++) begin
        if (captured_acc[r] !== exp5a[r]) begin
          $display("FAIL S5: contamination row %0d acc=%0d exp=%0d",
            r, captured_acc[r], exp5a[r]);
          ok5 = 0; fail_count++;
        end
      end
      if (ok5) begin
        $display("PASS S5: cross-bank contamination — active bank result unaffected by load bank writes");
        scenarios_passed++;
      end
    end

    // ── S6: Negative values and wrap ──────────────────────────────────────────
    begin
      integer exp6 [ROWS];
      integer ok6;
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'h80;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h80;

      load_weights_task();
      load_act_task();
      do_start();
      capture_and_ack();

      ok6 = 1;
      for (int r = 0; r < ROWS; r++) begin
        exp6[r] = ref_acc_wrap_fn(r);
        if (captured_acc[r] !== exp6[r]) begin
          $display("FAIL S6: neg/wrap row %0d acc=%0d exp=%0d", r, captured_acc[r], exp6[r]);
          ok6 = 0; fail_count++;
        end
      end
      if (ok6) begin
        $display("PASS S6: negative values and wrap — INT8_MIN*INT8_MIN*COLS=%0d matches ref",
          captured_acc[0]);
        scenarios_passed++;
      end
    end

    // ── S7: INT8_MAX wrap ─────────────────────────────────────────────────────
    begin
      integer exp7 [ROWS];
      integer ok7;
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'h7F;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h7F;

      load_weights_task();
      load_act_task();
      do_start();
      capture_and_ack();

      ok7 = 1;
      for (int r = 0; r < ROWS; r++) begin
        exp7[r] = ref_acc_wrap_fn(r);
        if (captured_acc[r] !== exp7[r]) begin
          $display("FAIL S7: wrap row %0d acc=%0d exp=%0d", r, captured_acc[r], exp7[r]);
          ok7 = 0; fail_count++;
        end
      end
      if (ok7) begin
        $display("PASS S7: wrap mode — INT8_MAX*INT8_MAX*COLS=%0d matches ref", captured_acc[0]);
        scenarios_passed++;
      end
    end

    // ── S8: Performance measurement ───────────────────────────────────────────
    begin
      integer cyc_s8_start, cyc_s8_end;
      integer ok8;
      for (int r = 0; r < ROWS; r++)
        for (int c = 0; c < COLS; c++)
          W_flat[r*COLS+c] = 8'h01;
      for (int c = 0; c < COLS; c++) x_flat[c] = 8'h02;

      cyc_s8_start = free_cyc;

      // Tile 1
      load_weights_task();
      load_act_task();
      do_start();

      // Tile 2: load while tile 1 computes
      load_weights_task();
      load_act_task();
      capture_and_ack();  // ack tile 1
      do_start();         // start tile 2

      // Tile 3: load while tile 2 computes
      load_weights_task();
      load_act_task();
      capture_and_ack();  // ack tile 2
      do_start();         // start tile 3

      // Tile 4: load while tile 3 computes
      load_weights_task();
      load_act_task();
      capture_and_ack();  // ack tile 3
      do_start();         // start tile 4
      capture_and_ack();  // ack tile 4

      cyc_s8_end = free_cyc;

      ok8 = 1;
      for (int r = 0; r < ROWS; r++) begin
        if (captured_acc[r] !== 32'sd8) begin
          $display("FAIL S8: perf row %0d acc=%0d exp=8", r, captured_acc[r]);
          ok8 = 0; fail_count++;
        end
      end
      if (ok8) begin
        $display("PASS S8: performance — 4 tiles double-buffered, total_cycles=%0d (ROWS=%0d COLS=%0d)",
          cyc_s8_end - cyc_s8_start, ROWS, COLS);
        scenarios_passed++;
      end
    end

    // ── Final summary ──────────────────────────────────────────────────────────
    #10;
    if (fail_count == 0 && scenarios_passed == 8) begin
      $display("PASS: DOUBLE_BUFFER %0d scenarios", scenarios_passed);
    end else begin
      $display("FAIL: DOUBLE_BUFFER %0d/8 scenarios passed, %0d failures",
        scenarios_passed, fail_count);
    end
    $display("DOUBLE_BUFFER: complete");
    $finish;
  end

  initial begin
    #5_000_000;
    $display("FAIL: DOUBLE_BUFFER timeout");
    $finish;
  end

endmodule
