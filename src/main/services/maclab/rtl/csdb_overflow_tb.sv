// csdb_overflow_tb.sv — W-07 CP-089 / CP-090
//
// Genuine INT32 accumulator-overflow testbench for goga_double_buffer_accelerator under the
// CP-090 fresh-buffer contract.
//
// A single tile cannot overflow INT32 (|4 × 127 × 128| ≪ 2^31), so this testbench holds
// acc_retain=1 and runs each bank tens of thousands of times. EVERY computation is preceded by
// a complete fresh reload of that bank (every weight row and the activation vector) — the RTL
// rejects a start on consumed data — while the other bank computes. Each computation adds the
// tile onto the retained accumulators, which therefore cross INT32_MAX / INT32_MIN for real.
// Runs alternate bank B (even runs) and bank A (odd runs).
//
// Phases (N = runs from the vector file):
//   main     runs 0 .. N-1, acc_retain=1 (bank B is reloaded for run N during run N-1)
//   held     bank A idle after run N-1, acc_retain=1: sticky flags and value held   (OVF_STATE)
//   retained run N on bank B accumulates onto its retained value (its sticky flags carry)
//   cleared  run N acknowledged with acc_retain=0: bank B clears acc and sticky ovf in its
//            first IDLE cycle (the CP-090 retention decision point)               (OVF_STATE)
//   reset    rst_n=0: everything clears                                            (OVF_STATE)
//   fresh    runs N+1 (B) and N+2 (A) after reset, acc_retain=0: single-tile results, ovf=0
//
// Printed for every run k < 4, k >= N-4, or whose bank's overflow mask changed:
//   OVF_ROW: run=K bank=B row=R acc=A ovf=O
// Summary: OVF_LOADS (testbench load accounting), OVF_SUMMARY, TOTAL_EDGES, CLOCK_EDGES
// (since the last reset release) and FREE_CYC (DUT counter, also reset), TB_PARAMS.
// The testbench prints NO verdict; verifyOverflowOutput (csdbcycle.ts) compares every printed
// value with an independent BigInt step-wise reference and with the register-accurate model.
//
// Vector file: "rows cols runs", then tile B (rows weight rows, then x), then tile A.
// Run: vvp tb.vvp +vectors=<file>
//
// No hardware latency, throughput, power or silicon area is claimed.

`timescale 1ns/1ps

module csdb_overflow_tb #(
  parameter int ROWS     = 4,
  parameter int COLS     = 4,
  parameter int SATURATE = 0
);
  localparam int ACC_W = 32;
  localparam int RB    = $clog2(ROWS);

  logic                    clk;
  logic                    rst_n;
  logic                    wt_wr_en;
  logic [RB-1:0]           wt_wr_row;
  logic [COLS*8-1:0]       wt_wr_data;
  logic                    act_wr_en;
  logic [COLS*8-1:0]       act_wr_data;
  logic                    start, load_ready, active_busy, active_done, acc_retain;
  logic [ROWS*ACC_W-1:0]   acc;
  logic [ROWS-1:0]         ovf, output_valid, ack;
  logic                    active_bank, switch_ok;
  logic [31:0]             free_cyc;

`ifdef GL_NETLIST
  goga_double_buffer_accelerator dut (
`else
  goga_double_buffer_accelerator #(
    .ROWS(ROWS), .COLS(COLS), .ACC_W(ACC_W), .SATURATE(SATURATE)
  ) dut (
`endif
    .clk(clk), .rst_n(rst_n),
    .wt_wr_en(wt_wr_en), .wt_wr_row(wt_wr_row), .wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en), .act_wr_data(act_wr_data),
    .start(start), .load_ready(load_ready), .active_busy(active_busy),
    .active_done(active_done), .acc_retain(acc_retain),
    .acc(acc), .ovf(ovf), .output_valid(output_valid), .ack(ack),
    .active_bank(active_bank), .switch_ok(switch_ok), .free_cyc(free_cyc)
  );

  initial clk = 1'b0;
  always #5 clk = ~clk;

  // Edges since the last reset release (comparable with the DUT's free_cyc) and in total.
  integer clk_edges, total_edges;
  initial begin clk_edges = 0; total_edges = 0; end
  always @(posedge clk or negedge rst_n) if (!rst_n) clk_edges <= 0; else clk_edges <= clk_edges + 1;
  always @(posedge clk) if (rst_n) total_edges <= total_edges + 1;

  integer tw [2][8][8];   // [0]=tile B, [1]=tile A
  integer tx [2][8];
  integer tv;
  integer fd, rc, hdr_r, hdr_c, n_runs, t, r, cc, k, b, mask, captures, g, ab0, nb;
  integer last_mask [2];
  // Load accounting: writes routed to each bank (0=A, 1=B) since that bank's last start.
  integer wrows [2];
  integer wact  [2];
  integer starts, incomplete_starts, wrows_total, wact_total;
  string  vec_path;

  task automatic print_state(input string phase);
    $write("OVF_STATE: phase=%s ab=%0d ov=%0d of=%0d lr=%0d acc=", phase, active_bank, output_valid, ovf, load_ready);
    for (int rr = 0; rr < ROWS; rr++) begin
      $write("%0d", $signed(acc[rr*ACC_W +: ACC_W]));
      if (rr < ROWS - 1) $write(",");
    end
    $write("\n");
  endtask

  task automatic print_run(input integer run);
    b = active_bank;
    mask = ovf;
    if (run < 4 || run >= n_runs - 4 || mask != last_mask[b]) begin
      for (int rr = 0; rr < ROWS; rr++)
        $display("OVF_ROW: run=%0d bank=%0d row=%0d acc=%0d ovf=%0d",
          run, b, rr, $signed(acc[rr*ACC_W +: ACC_W]), ovf[rr]);
    end
    last_mask[b] = mask;
    captures++;
  endtask

  // Load tile `which` (0 = tile B, 1 = tile A) into the current load bank: every row, then x.
  task automatic load_tile(input integer which);
    integer lb;
    for (int rr = 0; rr < ROWS; rr++) begin
      @(negedge clk);
      lb = active_bank ? 0 : 1;
      wt_wr_en = 1'b1; tv = rr; wt_wr_row = tv[RB-1:0];
      for (int c2 = 0; c2 < COLS; c2++) begin tv = tw[which][rr][c2]; wt_wr_data[c2*8 +: 8] = tv[7:0]; end
      wrows[lb] = wrows[lb] + 1; wrows_total = wrows_total + 1;
    end
    @(negedge clk);
    lb = active_bank ? 0 : 1;
    wt_wr_en = 1'b0; act_wr_en = 1'b1;
    for (int c2 = 0; c2 < COLS; c2++) begin tv = tx[which][c2]; act_wr_data[c2*8 +: 8] = tv[7:0]; end
    wact[lb] = wact[lb] + 1; wact_total = wact_total + 1;
    @(negedge clk);
    act_wr_en = 1'b0;
  endtask

  // At a falling edge with idle inputs: pulse start once the load bank is READY and the
  // active transaction is complete; return once active_bank has toggled.
  task automatic start_when_ready();
    integer guard;
    guard = 0;
    forever begin
      if (load_ready && switch_ok) begin
        ab0 = active_bank;
        start = 1'b1;
        @(negedge clk);
        start = 1'b0;
        if (active_bank != ab0) begin
          nb = active_bank;
          starts = starts + 1;
          if (wrows[nb] < ROWS || wact[nb] < 1) incomplete_starts = incomplete_starts + 1;
          wrows[nb] = 0; wact[nb] = 0;
          return;
        end
      end else begin
        @(negedge clk);
      end
      guard++;
      if (guard > 100) begin $display("OVF_ERROR: start never accepted"); $finish; end
    end
  endtask

  task automatic wait_valid(input integer run);
    g = 0;
    while (output_valid == '0) begin
      @(negedge clk);
      g++;
      if (g > 100) begin $display("OVF_ERROR: output_valid never asserted run %0d", run); $finish; end
    end
  endtask

  task automatic ack_all();
    ack = {ROWS{1'b1}};
    @(negedge clk);
    ack = '0;
  endtask

  initial begin
    rst_n = 1'b0; wt_wr_en = 1'b0; wt_wr_row = '0; wt_wr_data = '0;
    act_wr_en = 1'b0; act_wr_data = '0; start = 1'b0; acc_retain = 1'b1; ack = '0;
    last_mask[0] = 0; last_mask[1] = 0; captures = 0;
    wrows[0] = 0; wrows[1] = 0; wact[0] = 0; wact[1] = 0;
    starts = 0; incomplete_starts = 0; wrows_total = 0; wact_total = 0;

    if (!$value$plusargs("vectors=%s", vec_path)) begin
      $display("OVF_ERROR: no +vectors= argument"); $finish;
    end
    fd = $fopen(vec_path, "r");
    if (fd == 0) begin $display("OVF_ERROR: cannot open %s", vec_path); $finish; end
    rc = $fscanf(fd, "%d %d %d", hdr_r, hdr_c, n_runs);
    if (rc != 3 || hdr_r != ROWS || hdr_c != COLS || n_runs < 8 || (n_runs % 2) != 0) begin
      $display("OVF_ERROR: bad header rows=%0d cols=%0d runs=%0d", hdr_r, hdr_c, n_runs); $finish;
    end
    for (t = 0; t < 2; t++) begin
      for (r = 0; r < ROWS; r++)
        for (cc = 0; cc < COLS; cc++) begin
          rc = $fscanf(fd, "%d", tv);
          if (rc != 1) begin $display("OVF_ERROR: malformed weights"); $finish; end
          tw[t][r][cc] = tv;
        end
      for (cc = 0; cc < COLS; cc++) begin
        rc = $fscanf(fd, "%d", tv);
        if (rc != 1) begin $display("OVF_ERROR: malformed activations"); $finish; end
        tx[t][cc] = tv;
      end
    end
    $fclose(fd);

    repeat (3) @(negedge clk);
    rst_n = 1'b1;

    // ── main: N retained runs, a fresh reload before every computation ──
    load_tile(0);          // tile B into the initial load bank (B)
    start_when_ready();    // run 0: B becomes active
    load_tile(1);          // tile A into bank A while B computes

    for (k = 0; k < n_runs; k++) begin
      wait_valid(k);
      print_run(k);
      ack_all();
      if (k + 1 < n_runs) begin
        start_when_ready();                    // run k+1 on the other (freshly loaded) bank
        load_tile((k % 2 == 0) ? 0 : 1);       // reload the bank that just finished for run k+2
      end
    end

    // ── held: bank A idle for two more edges after run N-1 with acc_retain=1 ──
    repeat (2) @(negedge clk);
    print_state("held");
    // ── retained: run N on bank B (reloaded during run N-1) accumulates onto its state ──
    start_when_ready();
    wait_valid(n_runs);
    print_run(n_runs);
    // ── cleared: acknowledge run N with acc_retain=0 — bank B clears in its first IDLE cycle ──
    acc_retain = 1'b0;
    ack_all();
    repeat (2) @(negedge clk);
    print_state("cleared");

    // ── reset ──
    rst_n = 1'b0;
    wrows[0] = 0; wrows[1] = 0; wact[0] = 0; wact[1] = 0;
    repeat (2) @(negedge clk);
    print_state("reset");
    rst_n = 1'b1;

    // ── fresh: two single-tile runs after reset (acc_retain=0) ──
    load_tile(0);
    start_when_ready();    // run N+1 on bank B
    load_tile(1);
    wait_valid(n_runs + 1);
    print_run(n_runs + 1);
    ack_all();
    start_when_ready();    // run N+2 on bank A
    wait_valid(n_runs + 2);
    print_run(n_runs + 2);
    ack_all();

    @(negedge clk);
    $display("OVF_LOADS: starts=%0d weight_rows=%0d act=%0d incomplete_starts=%0d", starts, wrows_total, wact_total, incomplete_starts);
    $display("OVF_SUMMARY: runs=%0d total=%0d captures=%0d", n_runs, n_runs + 3, captures);
    $display("TOTAL_EDGES: %0d", total_edges);
    $display("CLOCK_EDGES: %0d", clk_edges);
    $display("FREE_CYC: %0d", free_cyc);
    $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d mode=overflow", ROWS, COLS, SATURATE);
    $display("CSDB_OVERFLOW: complete");
    $finish;
  end

  initial begin
    #900_000_000;
    $display("OVF_ERROR: timeout");
    $finish;
  end

endmodule
