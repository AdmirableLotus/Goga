// csdb_overflow_tb.sv — W-07 CP-089
//
// Genuine INT32 accumulator-overflow testbench for goga_double_buffer_accelerator.
//
// A single tile cannot overflow INT32 (|4 × 127 × 128| ≪ 2^31), so this testbench holds
// acc_retain=1 and re-starts each bank tens of thousands of times without reloading:
// every computation adds the tile onto the retained accumulators, which therefore cross
// INT32_MAX / INT32_MIN for real. Runs alternate bank B (even runs) and bank A (odd runs).
//
// Printed for every run k < 4, k >= N-4, or whose bank's overflow mask changed:
//   OVF_ROW: run=K bank=B row=R acc=A ovf=O
// Summary: OVF_SUMMARY, CLOCK_EDGES (TB-counted), FREE_CYC (DUT counter), TB_PARAMS.
// The testbench prints NO verdict; verifyOverflowOutput (csdbcycle.ts) compares every
// printed value with an independent BigInt step-wise reference and with the
// register-accurate software model.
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

  integer clk_edges;
  initial clk_edges = 0;
  always @(posedge clk) if (rst_n) clk_edges <= clk_edges + 1;

  integer tw [2][8][8];   // [0]=tile B, [1]=tile A
  integer tx [2][8];
  integer tv;
  integer fd, rc, hdr_r, hdr_c, n_runs, t, r, cc, k, b, mask, captures, g, ab0;
  integer last_mask [2];
  string  vec_path;

  task automatic load_tile(input integer which);
    for (int rr = 0; rr < ROWS; rr++) begin
      @(negedge clk);
      wt_wr_en = 1'b1; tv = rr; wt_wr_row = tv[RB-1:0];
      for (int c2 = 0; c2 < COLS; c2++) begin tv = tw[which][rr][c2]; wt_wr_data[c2*8 +: 8] = tv[7:0]; end
    end
    @(negedge clk);
    wt_wr_en = 1'b0; act_wr_en = 1'b1;
    for (int c2 = 0; c2 < COLS; c2++) begin tv = tx[which][c2]; act_wr_data[c2*8 +: 8] = tv[7:0]; end
    @(negedge clk);
    act_wr_en = 1'b0;
  endtask

  // At a falling edge with idle inputs: pulse start once the load bank is READY and
  // the active bank is idle; return once active_bank has toggled.
  task automatic start_when_ready();
    integer guard;
    guard = 0;
    forever begin
      if (load_ready && switch_ok) begin
        ab0 = active_bank;
        start = 1'b1;
        @(negedge clk);
        start = 1'b0;
        if (active_bank != ab0) return;
      end else begin
        @(negedge clk);
      end
      guard++;
      if (guard > 100) begin $display("OVF_ERROR: start never accepted"); $finish; end
    end
  endtask

  initial begin
    rst_n = 1'b0; wt_wr_en = 1'b0; wt_wr_row = '0; wt_wr_data = '0;
    act_wr_en = 1'b0; act_wr_data = '0; start = 1'b0; acc_retain = 1'b1; ack = '0;
    last_mask[0] = 0; last_mask[1] = 0; captures = 0;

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

    load_tile(0);          // tile B into the initial load bank (B)
    start_when_ready();    // B becomes active
    load_tile(1);          // tile A into bank A while B computes

    for (k = 0; k < n_runs; k++) begin
      g = 0;
      while (output_valid == '0) begin
        @(negedge clk);
        g++;
        if (g > 100) begin $display("OVF_ERROR: output_valid never asserted run %0d", k); $finish; end
      end
      b = active_bank;
      mask = ovf;
      if (k < 4 || k >= n_runs - 4 || mask != last_mask[b]) begin
        for (r = 0; r < ROWS; r++)
          $display("OVF_ROW: run=%0d bank=%0d row=%0d acc=%0d ovf=%0d",
            k, b, r, $signed(acc[r*ACC_W +: ACC_W]), ovf[r]);
      end
      last_mask[b] = mask;
      captures++;
      ack = {ROWS{1'b1}};
      @(negedge clk);
      ack = '0;
      if (k + 1 < n_runs) start_when_ready();
    end

    @(negedge clk);
    $display("OVF_SUMMARY: runs=%0d captures=%0d", n_runs, captures);
    $display("CLOCK_EDGES: %0d", clk_edges);
    $display("FREE_CYC: %0d", free_cyc);
    $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d mode=overflow", ROWS, COLS, SATURATE);
    $display("CSDB_OVERFLOW: complete");
    $finish;
  end

  initial begin
    #500_000_000;
    $display("OVF_ERROR: timeout");
    $finish;
  end

endmodule
