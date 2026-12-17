// scen_c_probe_tb.sv — CP-052 Scenario C investigation
// Records clock-by-clock: cycle, done, output_valid[3:0], ack[3:0], acc[0..3]
// around partial ack (one row at a time) and the final ack/accumulator clear.
// Fixed 4x4, W=all-1, x=all-2 → expected acc=8 per row.
`timescale 1ns/1ps
module scen_c_probe_tb;
  parameter int ROWS  = 4;
  parameter int COLS  = 4;
  parameter int ACC_W = 32;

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
  logic                              acc_retain = 0;  // CP-059: tie low

  goga_accelerator #(.ROWS(ROWS),.COLS(COLS),.ACC_W(ACC_W)) dut (
    .clk(clk),.rst_n(rst_n),
    .wt_wr_en(wt_wr_en),.wt_wr_row(wt_wr_row),.wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en),.act_wr_data(act_wr_data),
    .start(start),.ready(ready),.busy(busy),.done(done),
    .acc_retain(acc_retain),
    .acc(acc),.ovf(ovf),.output_valid(output_valid),.ack(ack)
  );

  always #5 clk = ~clk;

  integer cyc;
  integer r, c;

  task tick; @(posedge clk); #1; cyc++; endtask

  task print_state(input string label);
    $display("CYC=%0d [%s] done=%b ov=%b%b%b%b ack=%b%b%b%b acc=%0d,%0d,%0d,%0d",
      cyc, label, done,
      output_valid[3],output_valid[2],output_valid[1],output_valid[0],
      ack[3],ack[2],ack[1],ack[0],
      acc[0],acc[1],acc[2],acc[3]);
  endtask

  initial begin
    cyc = 0;
    rst_n=0; wt_wr_en=0; act_wr_en=0; start=0; ack='0;
    tick; tick; rst_n=1; tick;

    // Load weights: all rows = 1
    for (r=0; r<ROWS; r++) begin
      wt_wr_en=1; wt_wr_row=r[$clog2(ROWS)-1:0];
      for (c=0; c<COLS; c++) wt_wr_data[c]=8'h01;
      tick;
    end
    wt_wr_en=0; tick;

    // Load activations: all = 2
    act_wr_en=1;
    for (c=0; c<COLS; c++) act_wr_data[c]=8'h02;
    tick; act_wr_en=0;

    // Wait for ready
    while (!ready) tick;
    start=1; tick; start=0;
    // Run COLS cycles
    while (!done) tick;
    tick; // done asserted this cycle

    print_state("DONE");

    // Wait one cycle for output_valid to register
    tick;
    print_state("OV_ASSERTED");

    // Partial ack: one row at a time
    for (r=0; r<ROWS; r++) begin
      ack='0; ack[r[$clog2(ROWS)-1:0]]=1'b1;
      tick; ack='0;
      tick;
      print_state($sformatf("AFTER_ACK_ROW%0d",r));
    end

    // One more cycle — done should have deasserted, controller back to IDLE
    tick;
    print_state("POST_ALL_ACK");

    // Verify: after all acks, output_valid should be all-zero
    if (output_valid !== '0)
      $display("FAIL: output_valid not cleared after all acks: %b", output_valid);
    else
      $display("PASS: output_valid cleared after all partial acks");

    // Now reload and run again (back-to-back)
    // Load weights: all rows = 3
    for (r=0; r<ROWS; r++) begin
      wt_wr_en=1; wt_wr_row=r[$clog2(ROWS)-1:0];
      for (c=0; c<COLS; c++) wt_wr_data[c]=8'h03;
      tick;
    end
    wt_wr_en=0; tick;
    act_wr_en=1;
    for (c=0; c<COLS; c++) act_wr_data[c]=8'h05;
    tick; act_wr_en=0;
    while (!ready) tick;
    start=1; tick; start=0;
    while (!done) tick;
    tick;
    print_state("RUN2_DONE");
    tick;
    print_state("RUN2_OV_ASSERTED");

    // Expected acc = 4*3*5 = 60
    for (r=0; r<ROWS; r++) begin
      if (acc[r] !== 32'd60)
        $display("FAIL run2: acc[%0d]=%0d expected 60", r, acc[r]);
    end
    $display("SCEN_C_PROBE: complete at CYC=%0d", cyc);
    $finish;
  end
endmodule
