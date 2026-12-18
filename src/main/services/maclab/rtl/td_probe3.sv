`timescale 1ns/1ps
module td_probe3;
  logic clk=0; always #5 clk=~clk;
  logic rst_n=0;
  logic wt_wr_en=0; logic [1:0] wt_wr_row=0;
  logic signed [3:0][7:0] wt_wr_data='0;
  logic act_wr_en=0; logic signed [3:0][7:0] act_wr_data='0;
  logic start=0; logic [3:0] ack=0;
  logic ready, done; logic signed [3:0][31:0] acc;
  logic [3:0] ov; logic td, bd, dd;

  goga_tile_dispatch #(.TILE_ROWS(4),.TILE_COLS(4),.FULL_ROWS(4),.FULL_COLS(4)) dut(
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(ready),.busy(),.done(done),
    .acc(acc),.ovf(),.output_valid(ov),.ack(ack),
    .tile_done_out(td),.band_done_out(bd),.dispatch_done_out(dd),
    .accepted_write_cycle(),.tile_start_cycle(),.tile_done_cycle(),.inter_tile_gap(),
    .free_cyc(),.cur_row_band(),.cur_col_tile()
  );

  initial begin
    #1 $display("START");
    @(posedge clk); #1; $display("cyc1 ready=%b", ready);
    @(posedge clk); #1; $display("cyc2 ready=%b", ready);
    rst_n=1;
    @(posedge clk); #1; $display("cyc3 ready=%b", ready);
    @(posedge clk); #1; $display("cyc4 ready=%b", ready);
    @(posedge clk); #1; $display("cyc5 ready=%b", ready);
    $display("DONE");
    $finish;
  end
endmodule
