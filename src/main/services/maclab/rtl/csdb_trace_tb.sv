// csdb_trace_tb.sv — W-07 CP-089
//
// Cycle-exact event-trace testbench for goga_double_buffer_accelerator.
//
// Replays a per-cycle stimulus file produced by the register-accurate software model
// (csdbcycle.ts). Each cycle:
//   - at the falling edge the cycle's inputs are applied;
//   - 1 ns later (inputs settled, before the rising edge) RTL-internal probes are sampled:
//     both banks' controller states, both banks' gated weight/activation write enables
//     and do_switch (omitted for a gate-level netlist, whose internals are flattened);
//   - 1 ns after the rising edge every port output is sampled and printed as one line:
//       TRACE: c=N ab= lr= sok= bz= dn= ov= of= fc= acc=a0,a1,.. [sa= sb= wa= wb= xa= xb= ds=]
//
// The testbench prints NO verdict. Every line is compared, field by field, with the
// software model's own trace by verifyTraceOutput (csdbcycle.ts).
//
// Compile (RTL):  iverilog -g2012 -P csdb_trace_tb.ROWS=R -P csdb_trace_tb.COLS=C
//                 -P csdb_trace_tb.SATURATE=S <8 RTL sources> csdb_trace_tb.sv
// Compile (GL):   iverilog -g2012 -DGL_NETLIST -P csdb_trace_tb.ROWS=R ... goga_double_buffer_gl.v csdb_trace_tb.sv
// Run:            vvp tb.vvp +stim=<stimulus file>
//
// No hardware latency, throughput, power or silicon area is claimed.

`timescale 1ns/1ps

module csdb_trace_tb #(
  parameter int ROWS     = 4,
  parameter int COLS     = 4,
  parameter int SATURATE = 0
);
  localparam int ACC_W      = 32;
  localparam int RB         = $clog2(ROWS);
  localparam int MAX_CYCLES = 4096;
  localparam int MAX_COLS   = 8;
`ifdef GL_NETLIST
  localparam int PROBES = 0;
`else
  localparam int PROBES = 1;
`endif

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

  integer s_rst [MAX_CYCLES];
  integer s_wt  [MAX_CYCLES];
  integer s_row [MAX_CYCLES];
  integer s_act [MAX_CYCLES];
  integer s_st  [MAX_CYCLES];
  integer s_ret [MAX_CYCLES];
  integer s_ack [MAX_CYCLES];
  integer s_w   [MAX_CYCLES][MAX_COLS];
  integer s_a   [MAX_CYCLES][MAX_COLS];

  integer p_sa, p_sb, p_wa, p_wb, p_xa, p_xb, p_ds;
  integer fd, rc, hdr_r, hdr_c, n_cycles, c, j, tmp;
  string  stim_path;

  initial begin
    rst_n = 1'b0; wt_wr_en = 1'b0; wt_wr_row = '0; wt_wr_data = '0;
    act_wr_en = 1'b0; act_wr_data = '0; start = 1'b0; acc_retain = 1'b0; ack = '0;
    p_sa = 0; p_sb = 0; p_wa = 0; p_wb = 0; p_xa = 0; p_xb = 0; p_ds = 0;

    if (!$value$plusargs("stim=%s", stim_path)) begin
      $display("TRACE_ERROR: no +stim= argument"); $finish;
    end
    fd = $fopen(stim_path, "r");
    if (fd == 0) begin $display("TRACE_ERROR: cannot open %s", stim_path); $finish; end
    rc = $fscanf(fd, "%d %d %d", hdr_r, hdr_c, n_cycles);
    if (rc != 3 || hdr_r != ROWS || hdr_c != COLS || n_cycles < 1 || n_cycles > MAX_CYCLES) begin
      $display("TRACE_ERROR: bad header rows=%0d cols=%0d cycles=%0d (expected rows=%0d cols=%0d)",
        hdr_r, hdr_c, n_cycles, ROWS, COLS);
      $finish;
    end
    for (c = 0; c < n_cycles; c++) begin
      rc = $fscanf(fd, "%d %d %d %d %d %d %d", s_rst[c], s_wt[c], s_row[c], s_act[c], s_st[c], s_ret[c], s_ack[c]);
      if (rc != 7) begin $display("TRACE_ERROR: malformed stimulus cycle %0d", c); $finish; end
      for (j = 0; j < COLS; j++) begin
        rc = $fscanf(fd, "%d", tmp);
        if (rc != 1) begin $display("TRACE_ERROR: malformed weight data cycle %0d", c); $finish; end
        s_w[c][j] = tmp;
      end
      for (j = 0; j < COLS; j++) begin
        rc = $fscanf(fd, "%d", tmp);
        if (rc != 1) begin $display("TRACE_ERROR: malformed activation data cycle %0d", c); $finish; end
        s_a[c][j] = tmp;
      end
    end
    $fclose(fd);

    for (c = 0; c < n_cycles; c++) begin
      @(negedge clk);
      rst_n      = s_rst[c][0];
      wt_wr_en   = s_wt[c][0];
      tmp        = s_row[c];  wt_wr_row = tmp[RB-1:0];
      act_wr_en  = s_act[c][0];
      start      = s_st[c][0];
      acc_retain = s_ret[c][0];
      tmp        = s_ack[c];  ack = tmp[ROWS-1:0];
      for (j = 0; j < COLS; j++) begin
        tmp = s_w[c][j]; wt_wr_data[j*8 +: 8]  = tmp[7:0];
        tmp = s_a[c][j]; act_wr_data[j*8 +: 8] = tmp[7:0];
      end
      #1;
`ifndef GL_NETLIST
      p_sa = dut.bank_a.ctrl.state;
      p_sb = dut.bank_b.ctrl.state;
      p_wa = dut.bank_a.wt_wr_en_gated;
      p_wb = dut.bank_b.wt_wr_en_gated;
      p_xa = dut.bank_a.act_wr_en_gated;
      p_xb = dut.bank_b.act_wr_en_gated;
      p_ds = dut.do_switch;
`endif
      @(posedge clk); #1;
      $write("TRACE: c=%0d ab=%0d lr=%0d sok=%0d bz=%0d dn=%0d ov=%0d of=%0d fc=%0d acc=",
        c, active_bank, load_ready, switch_ok, active_busy, active_done, output_valid, ovf, free_cyc);
      for (j = 0; j < ROWS; j++) begin
        $write("%0d", $signed(acc[j*ACC_W +: ACC_W]));
        if (j < ROWS - 1) $write(",");
      end
      if (PROBES != 0)
        $write(" sa=%0d sb=%0d wa=%0d wb=%0d xa=%0d xb=%0d ds=%0d", p_sa, p_sb, p_wa, p_wb, p_xa, p_xb, p_ds);
      $write("\n");
    end

    $display("TRACE_SUMMARY: cycles=%0d", n_cycles);
    $display("TB_PARAMS: rows=%0d cols=%0d saturate=%0d probes=%0d", ROWS, COLS, SATURATE, PROBES);
    $display("CSDB_TRACE: complete");
    $finish;
  end

  initial begin
    #2_000_000;
    $display("TRACE_ERROR: timeout");
    $finish;
  end

endmodule
