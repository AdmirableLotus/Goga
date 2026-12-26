// W-07 CP-091 P4 — formal harness for goga_double_buffer_accelerator (SymbiYosys).
//
// Port-level protocol properties. Every DUT input is unconstrained except that the first step
// is in reset. Shadow state (written only from the DUT's inputs and outputs) tracks per-bank
// buffer freshness and the retention decision, exactly as the written CP-090 contract states.
// Structural properties that need internal signals are `ifdef FORMAL` blocks inside the RTL
// modules (goga_accelerator, goga_double_buffer_accelerator, the two buffers).
//
// Step semantics (multiclock off, async2sync): registered outputs at step t are the state after
// t clock edges; inputs at step t determine the state at step t+1.
`timescale 1ns/1ps
module csdb_formal #(
  parameter int ROWS     = 2,
  parameter int COLS     = 3,
  parameter bit SATURATE = 0
) (
  input  logic                         clk,
  input  logic                         rst_n,
  input  logic                         wt_wr_en,
  input  logic [$clog2(ROWS)-1:0]      wt_wr_row,
  input  logic signed [COLS-1:0][7:0]  wt_wr_data,
  input  logic                         act_wr_en,
  input  logic signed [COLS-1:0][7:0]  act_wr_data,
  input  logic                         start,
  input  logic                         acc_retain,
  input  logic [ROWS-1:0]              ack
);
  localparam logic [ROWS-1:0] ALL = {ROWS{1'b1}};

  logic                             load_ready, active_busy, active_done, active_bank, switch_ok;
  logic signed [ROWS-1:0][31:0]     acc;
  logic [ROWS-1:0]                  ovf, output_valid;
  logic [31:0]                      free_cyc;

  goga_double_buffer_accelerator #(.ROWS(ROWS), .COLS(COLS), .ACC_W(32), .SATURATE(SATURATE)) dut (
    .clk(clk), .rst_n(rst_n), .wt_wr_en(wt_wr_en), .wt_wr_row(wt_wr_row), .wt_wr_data(wt_wr_data),
    .act_wr_en(act_wr_en), .act_wr_data(act_wr_data), .start(start), .load_ready(load_ready),
    .active_busy(active_busy), .active_done(active_done), .acc_retain(acc_retain), .acc(acc), .ovf(ovf),
    .output_valid(output_valid), .ack(ack), .active_bank(active_bank), .switch_ok(switch_ok), .free_cyc(free_cyc)
  );

  // ── environment: the first step is in reset; nothing else is assumed ──
  logic f_pv = 1'b0, f_pv2 = 1'b0;
  always @(posedge clk) begin f_pv <= 1'b1; f_pv2 <= f_pv; end
  always @(*) if (!f_pv) assume(!rst_n);

  // Registered copies of the previous step (no $past: plain registers, gated by f_pv).
  logic p_rst_n, p_dn, p_bz, p_ab, p_start, p_lr, p_sok, p_retain, p_decide;
  logic [ROWS-1:0] p_ov, p_ack, p_ovf;
  logic signed [ROWS-1:0][31:0] p_acc;
  logic [31:0] p_fc;

  // ── shadow freshness, from the ports only ──
  logic do_switch;
  assign do_switch = start && load_ready && switch_ok;
  logic [ROWS-1:0] f_rows0, f_rows1;
  logic            f_act0, f_act1;
  always @(posedge clk) begin
    if (!rst_n) begin
      f_rows0 <= '0; f_rows1 <= '0; f_act0 <= 1'b0; f_act1 <= 1'b0;
    end else if (do_switch) begin            // the load bank's freshness is consumed; writes in this cycle are dropped
      if (active_bank) begin f_rows0 <= '0; f_act0 <= 1'b0; end
      else             begin f_rows1 <= '0; f_act1 <= 1'b0; end
    end else begin                           // writes go to the load bank (= !active_bank)
      if (wt_wr_en && wt_wr_row < ROWS) begin
        if (active_bank) f_rows0[wt_wr_row] <= 1'b1; else f_rows1[wt_wr_row] <= 1'b1;
      end
      if (act_wr_en) begin
        if (active_bank) f_act0 <= 1'b1; else f_act1 <= 1'b1;
      end
    end
  end
  logic f_load_fresh;
  assign f_load_fresh = active_bank ? (&f_rows0 && f_act0) : (&f_rows1 && f_act1);

  // A run's first IDLE step: active_done fell in this step (the retention decision is taken here).
  logic f_decide;
  assign f_decide = f_pv && p_rst_n && p_dn && !active_done;

  logic f_steady;                            // this step and the previous one are out of reset
  assign f_steady = f_pv && rst_n && p_rst_n;

  always @(posedge clk) begin
    p_rst_n <= rst_n; p_dn <= active_done; p_bz <= active_busy; p_ab <= active_bank; p_start <= start;
    p_lr <= load_ready; p_sok <= switch_ok; p_retain <= acc_retain; p_decide <= f_decide;
    p_ov <= output_valid; p_ack <= ack; p_ovf <= ovf; p_acc <= acc; p_fc <= free_cyc;
  end

  always @(*) begin
    // ── reset isolation ──
    if (!rst_n) begin
      P_reset_outputs: assert(!active_bank && !active_busy && !active_done && output_valid == '0 &&
                              acc == '0 && ovf == '0 && !load_ready && free_cyc == 32'd0);
    end
    if (rst_n) begin
      // ── P1: switch_ok means the previous transaction is complete ──
      P1_switch_ok_def: assert(switch_ok == (!active_busy && !active_done && output_valid == '0));
      // ── P2: READY only with a complete fresh load ──
      P2_ready_implies_fresh: assert(!load_ready || f_load_fresh);
      P3_valid_implies_done: assert(output_valid == '0 || active_done);
      P3_busy_done_exclusive: assert(!(active_busy && active_done));
    end
  end

  generate
    genvar i;
    for (i = 0; i < ROWS; i++) begin : row
      always @(*) if (f_steady) begin
        // ── P3: ACK validity and stable unacknowledged outputs ──
        P3_valid_holds_until_acked: assert(!(p_ov[i] && !p_ack[i]) || output_valid[i]);
        P3_valid_clears_when_acked: assert(!(p_ov[i] && p_ack[i]) || !output_valid[i]);
        P3_valid_rises_after_done: assert(!(output_valid[i] && !p_ov[i]) || (p_dn && p_ov == '0));
        // ── sticky overflow while computing ──
        P_ovf_sticky_running: assert(!(p_bz && p_ovf[i] && active_bank == p_ab) || ovf[i]);
      end
    end
  endgenerate

  always @(*) if (f_steady) begin
    // ── P1: a bank switch happens exactly on an accepted start ──
    P1_switch_requires_handshake: assert(active_bank == p_ab || (p_start && p_lr && p_sok));
    P1_no_lost_start: assert(!(p_start && p_lr && p_sok) || active_bank != p_ab);
    P1_switch_after_complete: assert(active_bank == p_ab || (!p_bz && !p_dn && p_ov == '0));
    // ── P3: premature ACKs never suppress output_valid ──
    P3_all_rows_valid_after_done: assert(!(p_dn && p_ov == '0) || (output_valid == ALL && active_done));
    P3_done_holds_while_pending: assert(!(p_dn && (p_ov & ~p_ack) != '0) || active_done);
    P3_done_exits_on_last_ack: assert(!(p_dn && p_ov != '0 && (p_ov & ~p_ack) == '0) || !active_done);
    P3_outputs_stable_while_valid: assert(p_ov == '0 || (acc == p_acc && ovf == p_ovf && active_bank == p_ab));
    P3_start_runs_cols_cycles: assert(!(active_bank != p_ab) || active_busy);
    // ── retention: decided once, at the first IDLE step after DONE ──
    R_clear_at_decision: assert(!(p_decide && !p_retain && active_bank == p_ab) || (acc == '0 && ovf == '0));
    R_retain_at_decision: assert(!(p_decide && p_retain && active_bank == p_ab) || (acc == p_acc && ovf == p_ovf));
    R_idle_stable: assert(!(!p_bz && !p_dn && p_ov == '0 && !p_decide && active_bank == p_ab) ||
                          (acc == p_acc && ovf == p_ovf));
    P_free_cyc_increments: assert(free_cyc == p_fc + 32'd1);
  end

  // ── non-vacuity: every scenario the properties constrain must be reachable ──
  logic f_switched_once = 1'b0;
  always @(posedge clk) if (rst_n && do_switch) f_switched_once <= 1'b1;
  always @(*) begin
    C_bank_switch:            cover(f_steady && active_bank != p_ab && f_switched_once);
    C_premature_ack_ignored:  cover(f_steady && p_dn && p_ov == '0 && p_ack != '0 && output_valid == ALL);
    C_ack_while_busy:         cover(rst_n && active_busy && ack != '0);
    C_partial_ack:            cover(f_steady && p_ov == ALL && output_valid != '0 && output_valid != ALL);
    C_delayed_ack:            cover(f_steady && p_ov != '0 && p_ack == '0 && output_valid == p_ov);
    C_rejected_start_stale:   cover(rst_n && f_switched_once && start && switch_ok && !load_ready && !f_load_fresh);
    C_simultaneous_write:     cover(rst_n && wt_wr_en && act_wr_en && !do_switch);
    C_retained_nonzero:       cover(f_steady && p_decide && p_retain && acc != '0 && active_bank == p_ab);
    C_cleared_nonzero:        cover(f_steady && p_decide && !p_retain && p_acc != '0 && acc == '0 && active_bank == p_ab);
    C_reset_with_pending:     cover(f_pv && !rst_n && p_rst_n && p_ov != '0);
    C_second_bank_result:     cover(rst_n && active_bank && output_valid == ALL);
  end

  // The DONE-before-output_valid window can coincide with a fresh READY load bank only when the
  // reload (ROWS cycles, the activation written with row 0) completes within COLS compute
  // cycles. Where it can, it must be reachable (cover); where it cannot, that is proved (assert).
  generate
    if (COLS >= ROWS + 1) begin : window_reachable
      always @(*) C_start_held_done_window: cover(rst_n && active_done && output_valid == '0 && start && load_ready);
    end else begin : window_unreachable
      always @(*) if (rst_n) P1_done_window_unreachable: assert(!(active_done && output_valid == '0 && load_ready));
    end
  endgenerate
endmodule
