// tile_dispatch_tb.sv — CP-065
// Testbench for goga_tile_dispatch. Each test case uses a DUT instance
// parameterised to the exact matrix dimensions so acc_retain is driven correctly.
//
// TC-A: 4x4 on 4x4 (1 tile)
// TC-B: 8x8 on 4x4 (4 tiles: 2 bands x 2 col-tiles)
// TC-C: 5x7 on 4x4 (4 tiles: 2 bands x 2 col-tiles, edge padding)
// TC-D: 7x9 on 4x4 (6 tiles: 2 bands x 3 col-tiles, edge padding)
// TC-E: 8x4 on 4x4 (2 tiles: 2 bands x 1 col-tile)
// TC-F: 4x8 on 4x4 (2 tiles: 1 band x 2 col-tiles, persistent acc)
//
// Acceptance: each TC emits one PASS token; any mismatch calls $fatal.
// Final: "PASS: TILE_DISPATCH N tests, M tiles"
// Completion: "TILE_DISPATCH: complete at CYC=N"
`timescale 1ns/1ps
module tile_dispatch_tb;
  parameter int TR = 4, TC_P = 4, AW = 32;

  logic clk = 0;
  always #5 clk = ~clk;
  integer cyc_tb = 0;
  integer r, c;

  // ── shared signals (muxed to active DUT) ───────────────────────────────────
  logic rst_n;
  logic wt_wr_en = 0;
  logic [1:0] wt_wr_row = 0;
  logic signed [3:0][7:0] wt_wr_data;
  logic act_wr_en = 0;
  logic signed [3:0][7:0] act_wr_data;
  logic start = 0;
  logic [3:0] ack = 0;

  // ── DUT-A: 4x4 ─────────────────────────────────────────────────────────────
  logic a_ready, a_busy, a_done;
  logic signed [3:0][31:0] a_acc;
  logic [3:0] a_ovf, a_ov;
  logic a_td, a_bd, a_dd;
  logic [31:0] a_awc, a_tsc, a_tdc, a_ig, a_fc;
  logic [7:0] a_crb, a_cct;
  goga_tile_dispatch #(.TILE_ROWS(4),.TILE_COLS(4),.FULL_ROWS(4),.FULL_COLS(4)) dut_a(
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(a_ready),.busy(a_busy),.done(a_done),
    .acc(a_acc),.ovf(a_ovf),.output_valid(a_ov),.ack(ack),
    .tile_done_out(a_td),.band_done_out(a_bd),.dispatch_done_out(a_dd),
    .accepted_write_cycle(a_awc),.tile_start_cycle(a_tsc),
    .tile_done_cycle(a_tdc),.inter_tile_gap(a_ig),
    .free_cyc(a_fc),.cur_row_band(a_crb),.cur_col_tile(a_cct)
  );

  // ── DUT-B: 8x8 ─────────────────────────────────────────────────────────────
  logic b_ready, b_busy, b_done;
  logic signed [3:0][31:0] b_acc;
  logic [3:0] b_ovf, b_ov;
  logic [31:0] b_awc, b_tsc, b_tdc, b_ig, b_fc;
  logic [7:0] b_crb, b_cct;
  logic b_td, b_bd, b_dd;
  goga_tile_dispatch #(.TILE_ROWS(4),.TILE_COLS(4),.FULL_ROWS(8),.FULL_COLS(8)) dut_b(
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(b_ready),.busy(b_busy),.done(b_done),
    .acc(b_acc),.ovf(b_ovf),.output_valid(b_ov),.ack(ack),
    .tile_done_out(b_td),.band_done_out(b_bd),.dispatch_done_out(b_dd),
    .accepted_write_cycle(b_awc),.tile_start_cycle(b_tsc),
    .tile_done_cycle(b_tdc),.inter_tile_gap(b_ig),
    .free_cyc(b_fc),.cur_row_band(b_crb),.cur_col_tile(b_cct)
  );

  // ── DUT-C: 5x7 ─────────────────────────────────────────────────────────────
  logic c_ready, c_busy, c_done;
  logic signed [3:0][31:0] c_acc;
  logic [3:0] c_ovf, c_ov;
  logic [31:0] c_awc, c_tsc, c_tdc, c_ig, c_fc;
  logic [7:0] c_crb, c_cct;
  logic c_td, c_bd, c_dd;
  goga_tile_dispatch #(.TILE_ROWS(4),.TILE_COLS(4),.FULL_ROWS(5),.FULL_COLS(7)) dut_c(
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(c_ready),.busy(c_busy),.done(c_done),
    .acc(c_acc),.ovf(c_ovf),.output_valid(c_ov),.ack(ack),
    .tile_done_out(c_td),.band_done_out(c_bd),.dispatch_done_out(c_dd),
    .accepted_write_cycle(c_awc),.tile_start_cycle(c_tsc),
    .tile_done_cycle(c_tdc),.inter_tile_gap(c_ig),
    .free_cyc(c_fc),.cur_row_band(c_crb),.cur_col_tile(c_cct)
  );

  // ── DUT-D: 7x9 ─────────────────────────────────────────────────────────────
  logic d_ready, d_busy, d_done;
  logic signed [3:0][31:0] d_acc;
  logic [3:0] d_ovf, d_ov;
  logic [31:0] d_awc, d_tsc, d_tdc, d_ig, d_fc;
  logic [7:0] d_crb, d_cct;
  logic d_td, d_bd, d_dd;
  goga_tile_dispatch #(.TILE_ROWS(4),.TILE_COLS(4),.FULL_ROWS(7),.FULL_COLS(9)) dut_d(
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(d_ready),.busy(d_busy),.done(d_done),
    .acc(d_acc),.ovf(d_ovf),.output_valid(d_ov),.ack(ack),
    .tile_done_out(d_td),.band_done_out(d_bd),.dispatch_done_out(d_dd),
    .accepted_write_cycle(d_awc),.tile_start_cycle(d_tsc),
    .tile_done_cycle(d_tdc),.inter_tile_gap(d_ig),
    .free_cyc(d_fc),.cur_row_band(d_crb),.cur_col_tile(d_cct)
  );

  // ── DUT-E: 8x4 ─────────────────────────────────────────────────────────────
  logic e_ready, e_busy, e_done;
  logic signed [3:0][31:0] e_acc;
  logic [3:0] e_ovf, e_ov;
  logic [31:0] e_awc, e_tsc, e_tdc, e_ig, e_fc;
  logic [7:0] e_crb, e_cct;
  logic e_td, e_bd, e_dd;
  goga_tile_dispatch #(.TILE_ROWS(4),.TILE_COLS(4),.FULL_ROWS(8),.FULL_COLS(4)) dut_e(
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(e_ready),.busy(e_busy),.done(e_done),
    .acc(e_acc),.ovf(e_ovf),.output_valid(e_ov),.ack(ack),
    .tile_done_out(e_td),.band_done_out(e_bd),.dispatch_done_out(e_dd),
    .accepted_write_cycle(e_awc),.tile_start_cycle(e_tsc),
    .tile_done_cycle(e_tdc),.inter_tile_gap(e_ig),
    .free_cyc(e_fc),.cur_row_band(e_crb),.cur_col_tile(e_cct)
  );

  // ── DUT-F: 4x8 ─────────────────────────────────────────────────────────────
  logic f_ready, f_busy, f_done;
  logic signed [3:0][31:0] f_acc;
  logic [3:0] f_ovf, f_ov;
  logic [31:0] f_awc, f_tsc, f_tdc, f_ig, f_fc;
  logic [7:0] f_crb, f_cct;
  logic f_td, f_bd, f_dd;
  goga_tile_dispatch #(.TILE_ROWS(4),.TILE_COLS(4),.FULL_ROWS(4),.FULL_COLS(8)) dut_f(
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(f_ready),.busy(f_busy),.done(f_done),
    .acc(f_acc),.ovf(f_ovf),.output_valid(f_ov),.ack(ack),
    .tile_done_out(f_td),.band_done_out(f_bd),.dispatch_done_out(f_dd),
    .accepted_write_cycle(f_awc),.tile_start_cycle(f_tsc),
    .tile_done_cycle(f_tdc),.inter_tile_gap(f_ig),
    .free_cyc(f_fc),.cur_row_band(f_crb),.cur_col_tile(f_cct)
  );

  // ── active DUT mux ──────────────────────────────────────────────────────────
  // sel: 0=A,1=B,2=C,3=D,4=E,5=F
  integer sel = 0;
  logic cur_ready, cur_done;
  logic signed [3:0][31:0] cur_acc;
  logic [3:0] cur_ov;
  always_comb begin
    case (sel)
      0: begin cur_ready=a_ready; cur_done=a_done; cur_acc=a_acc; cur_ov=a_ov; end
      1: begin cur_ready=b_ready; cur_done=b_done; cur_acc=b_acc; cur_ov=b_ov; end
      2: begin cur_ready=c_ready; cur_done=c_done; cur_acc=c_acc; cur_ov=c_ov; end
      3: begin cur_ready=d_ready; cur_done=d_done; cur_acc=d_acc; cur_ov=d_ov; end
      4: begin cur_ready=e_ready; cur_done=e_done; cur_acc=e_acc; cur_ov=e_ov; end
      5: begin cur_ready=f_ready; cur_done=f_done; cur_acc=f_acc; cur_ov=f_ov; end
      default: begin cur_ready=0; cur_done=0; cur_acc='0; cur_ov='0; end
    endcase
  end

  task tick; @(posedge clk); #1; cyc_tb++; endtask

  task do_reset;
    rst_n=0; tick; tick; rst_n=1; tick;
  endtask

  task ack_all;
    ack='1; tick; ack='0;
    while (cur_ov !== '0) tick;
  endtask

  // Load one tile: wval fills all TILE_ROWS x TILE_COLS, xval fills all TILE_COLS
  task load_tile_uniform(input logic signed [7:0] wval, input logic signed [7:0] xval);
    for (r = 0; r < 4; r++) begin
      wt_wr_en=1; wt_wr_row=r[1:0];
      for (c = 0; c < 4; c++) wt_wr_data[c] = wval;
      tick;
    end
    wt_wr_en=0;
    act_wr_en=1; for (c=0;c<4;c++) act_wr_data[c]=xval; tick; act_wr_en=0;
  endtask

  // Load tile with explicit per-row/col data
  task load_tile_explicit(
    input logic signed [7:0] w00,w01,w02,w03,
    input logic signed [7:0] w10,w11,w12,w13,
    input logic signed [7:0] w20,w21,w22,w23,
    input logic signed [7:0] w30,w31,w32,w33,
    input logic signed [7:0] x0,x1,x2,x3
  );
    wt_wr_en=1; wt_wr_row=0; wt_wr_data[0]=w00; wt_wr_data[1]=w01; wt_wr_data[2]=w02; wt_wr_data[3]=w03; tick;
    wt_wr_en=1; wt_wr_row=1; wt_wr_data[0]=w10; wt_wr_data[1]=w11; wt_wr_data[2]=w12; wt_wr_data[3]=w13; tick;
    wt_wr_en=1; wt_wr_row=2; wt_wr_data[0]=w20; wt_wr_data[1]=w21; wt_wr_data[2]=w22; wt_wr_data[3]=w23; tick;
    wt_wr_en=1; wt_wr_row=3; wt_wr_data[0]=w30; wt_wr_data[1]=w31; wt_wr_data[2]=w32; wt_wr_data[3]=w33; tick;
    wt_wr_en=0;
    act_wr_en=1; act_wr_data[0]=x0; act_wr_data[1]=x1; act_wr_data[2]=x2; act_wr_data[3]=x3; tick; act_wr_en=0;
  endtask

  task run_tile;
    while (!cur_ready) tick;
    start=1; tick; start=0;
    while (!cur_done) tick;
    tick;
  endtask

  // Verify rows 0..nrows-1 equal exp, then ack
  task verify_and_ack(
    input logic signed [31:0] exp0, exp1, exp2, exp3,
    input int nrows,
    input string label
  );
    logic signed [31:0] exp [4];
    exp[0]=exp0; exp[1]=exp1; exp[2]=exp2; exp[3]=exp3;
    for (r=0; r<nrows; r++) begin
      if (cur_acc[r] !== exp[r]) begin
        $display("FAIL %s row%0d: acc=%0d expected=%0d", label, r, cur_acc[r], exp[r]);
        $fatal(1, "TILE_DISPATCH assertion failed");
      end
    end
    ack_all;
  endtask

  integer tests_passed = 0;
  integer tiles_run    = 0;

  initial begin
    rst_n=0; wt_wr_en=0; act_wr_en=0; start=0; ack=0;
    tick; tick;

    // ── TC-A: 4x4, W=1, x=1 → acc=4 ─────────────────────────────────────────
    sel=0; do_reset;
    load_tile_uniform(8'h01, 8'h01); run_tile;
    verify_and_ack(32'd4,32'd4,32'd4,32'd4, 4, "TC-A");
    tiles_run++; tests_passed++;
    $display("PASS TC-A: 4x4 W=1 x=1 acc=4 at CYC=%0d", cyc_tb);

    // ── TC-B: 8x8, W=1, x=1 → acc=8 per row ─────────────────────────────────
    // band0: ct0 partial=4, ct1 persistent=8; band1: ct0 reset=4, ct1 persistent=8
    sel=1; do_reset;
    load_tile_uniform(8'h01, 8'h01); run_tile;
    verify_and_ack(32'd4,32'd4,32'd4,32'd4, 4, "TC-B b0ct0"); tiles_run++;
    load_tile_uniform(8'h01, 8'h01); run_tile;
    verify_and_ack(32'd8,32'd8,32'd8,32'd8, 4, "TC-B b0ct1"); tiles_run++;
    load_tile_uniform(8'h01, 8'h01); run_tile;
    verify_and_ack(32'd4,32'd4,32'd4,32'd4, 4, "TC-B b1ct0"); tiles_run++;
    load_tile_uniform(8'h01, 8'h01); run_tile;
    verify_and_ack(32'd8,32'd8,32'd8,32'd8, 4, "TC-B b1ct1"); tiles_run++;
    tests_passed++;
    $display("PASS TC-B: 8x8 W=1 x=1 acc=8 at CYC=%0d", cyc_tb);

    // ── TC-C: 5x7, W=2, x=3 → acc=42 (7*2*3) ────────────────────────────────
    // band0 (rows 0-3): ct0 cols0-3 partial=24, ct1 cols4-6+pad persistent=42
    // band1 (row 4 only, rows1-3 padded=0): ct0 partial=24, ct1 persistent=42
    sel=2; do_reset;
    // b0ct0: W=2, x=3, all 4 cols real
    load_tile_uniform(8'h02, 8'h03); run_tile;
    verify_and_ack(32'd24,32'd24,32'd24,32'd24, 4, "TC-C b0ct0"); tiles_run++;
    // b0ct1: cols4-6 real (W=2,x=3), col7 padded (W=0,x=0)
    load_tile_explicit(8'h02,8'h02,8'h02,8'h00, 8'h02,8'h02,8'h02,8'h00,
                       8'h02,8'h02,8'h02,8'h00, 8'h02,8'h02,8'h02,8'h00,
                       8'h03,8'h03,8'h03,8'h00); run_tile;
    verify_and_ack(32'd42,32'd42,32'd42,32'd42, 4, "TC-C b0ct1"); tiles_run++;
    // b1ct0: row0=W=2, rows1-3 padded=0, x=3
    load_tile_explicit(8'h02,8'h02,8'h02,8'h02, 8'h00,8'h00,8'h00,8'h00,
                       8'h00,8'h00,8'h00,8'h00, 8'h00,8'h00,8'h00,8'h00,
                       8'h03,8'h03,8'h03,8'h03); run_tile;
    verify_and_ack(32'd24,32'd0,32'd0,32'd0, 1, "TC-C b1ct0"); tiles_run++;
    // b1ct1: row0 cols4-6 real, rest padded
    load_tile_explicit(8'h02,8'h02,8'h02,8'h00, 8'h00,8'h00,8'h00,8'h00,
                       8'h00,8'h00,8'h00,8'h00, 8'h00,8'h00,8'h00,8'h00,
                       8'h03,8'h03,8'h03,8'h00); run_tile;
    verify_and_ack(32'd42,32'd0,32'd0,32'd0, 1, "TC-C b1ct1"); tiles_run++;
    tests_passed++;
    $display("PASS TC-C: 5x7 W=2 x=3 acc=42 at CYC=%0d", cyc_tb);

    // ── TC-D: 7x9, W=1, x=2 → acc=18 (9*1*2) ────────────────────────────────
    // band0 (rows0-3): ct0 4cols partial=8, ct1 4cols persistent=16, ct2 1col+3pad persistent=18
    // band1 (rows4-6, row7 padded): same pattern
    sel=3; do_reset;
    load_tile_uniform(8'h01, 8'h02); run_tile;
    verify_and_ack(32'd8,32'd8,32'd8,32'd8, 4, "TC-D b0ct0"); tiles_run++;
    load_tile_uniform(8'h01, 8'h02); run_tile;
    verify_and_ack(32'd16,32'd16,32'd16,32'd16, 4, "TC-D b0ct1"); tiles_run++;
    // ct2: 1 real col, 3 padded
    load_tile_explicit(8'h01,8'h00,8'h00,8'h00, 8'h01,8'h00,8'h00,8'h00,
                       8'h01,8'h00,8'h00,8'h00, 8'h01,8'h00,8'h00,8'h00,
                       8'h02,8'h00,8'h00,8'h00); run_tile;
    verify_and_ack(32'd18,32'd18,32'd18,32'd18, 4, "TC-D b0ct2"); tiles_run++;
    // band1: rows0-2 real, row3 padded
    load_tile_explicit(8'h01,8'h01,8'h01,8'h01, 8'h01,8'h01,8'h01,8'h01,
                       8'h01,8'h01,8'h01,8'h01, 8'h00,8'h00,8'h00,8'h00,
                       8'h02,8'h02,8'h02,8'h02); run_tile;
    verify_and_ack(32'd8,32'd8,32'd8,32'd0, 3, "TC-D b1ct0"); tiles_run++;
    load_tile_explicit(8'h01,8'h01,8'h01,8'h01, 8'h01,8'h01,8'h01,8'h01,
                       8'h01,8'h01,8'h01,8'h01, 8'h00,8'h00,8'h00,8'h00,
                       8'h02,8'h02,8'h02,8'h02); run_tile;
    verify_and_ack(32'd16,32'd16,32'd16,32'd0, 3, "TC-D b1ct1"); tiles_run++;
    load_tile_explicit(8'h01,8'h00,8'h00,8'h00, 8'h01,8'h00,8'h00,8'h00,
                       8'h01,8'h00,8'h00,8'h00, 8'h00,8'h00,8'h00,8'h00,
                       8'h02,8'h00,8'h00,8'h00); run_tile;
    verify_and_ack(32'd18,32'd18,32'd18,32'd0, 3, "TC-D b1ct2"); tiles_run++;
    tests_passed++;
    $display("PASS TC-D: 7x9 W=1 x=2 acc=18 at CYC=%0d", cyc_tb);

    // ── TC-E: 8x4, W=3, x=2 → acc=24 (4*3*2) ────────────────────────────────
    // 2 bands, 1 col-tile each, no persistent acc needed
    sel=4; do_reset;
    load_tile_uniform(8'h03, 8'h02); run_tile;
    verify_and_ack(32'd24,32'd24,32'd24,32'd24, 4, "TC-E b0"); tiles_run++;
    load_tile_uniform(8'h03, 8'h02); run_tile;
    verify_and_ack(32'd24,32'd24,32'd24,32'd24, 4, "TC-E b1"); tiles_run++;
    tests_passed++;
    $display("PASS TC-E: 8x4 W=3 x=2 acc=24 at CYC=%0d", cyc_tb);

    // ── TC-F: 4x8, W=2, x=3 → acc=48 (8*2*3) ────────────────────────────────
    // 1 band, 2 col-tiles, persistent acc: ct0=24, ct1=48
    sel=5; do_reset;
    load_tile_uniform(8'h02, 8'h03); run_tile;
    verify_and_ack(32'd24,32'd24,32'd24,32'd24, 4, "TC-F ct0"); tiles_run++;
    load_tile_uniform(8'h02, 8'h03); run_tile;
    verify_and_ack(32'd48,32'd48,32'd48,32'd48, 4, "TC-F ct1"); tiles_run++;
    tests_passed++;
    $display("PASS TC-F: 4x8 W=2 x=3 acc=48 at CYC=%0d", cyc_tb);

    $display("PASS: TILE_DISPATCH %0d tests, %0d tiles", tests_passed, tiles_run);
    $display("TILE_DISPATCH: complete at CYC=%0d", cyc_tb);
    $finish;
  end
endmodule
