// Goga-MAC v0 — educational signed INT8 multiply-accumulate unit.
//
// Signed INT8 x INT8 -> INT16 product, accumulated into a signed INT32 register.
// CP-053: SATURATE parameter selects overflow behaviour:
//   SATURATE=0 (default): two's-complement WRAP with sticky overflow flag.
//   SATURATE=1: clamp to INT32 range with sticky overflow flag.
// This is the RTL the TypeScript reference model in ../mac.ts mirrors exactly.

module goga_mac #(
  parameter int ACC_W    = 32,
  parameter bit SATURATE = 0
) (
  input  logic                     clk,
  input  logic                     rst_n,   // active-low async reset
  input  logic                     en,      // accumulate a*b this cycle
  input  logic                     clr,     // clear the accumulator (and overflow flag)
  input  logic signed [7:0]        a,
  input  logic signed [7:0]        b,
  output logic signed [ACC_W-1:0]  acc,
  output logic                     ovf      // sticky signed-overflow flag
);

  // Signed 8x8 -> 16 product.
  logic signed [15:0] prod;
  assign prod = a * b;

  // Sign-extend the product to the accumulator width and add (natural two's-complement wrap).
  logic signed [ACC_W-1:0] prod_ext;
  logic signed [ACC_W-1:0] sum;
  assign prod_ext = {{(ACC_W-16){prod[15]}}, prod};
  assign sum      = acc + prod_ext;

  // Signed overflow: operands same sign, result sign differs.
  logic overflow_now;
  assign overflow_now = (acc[ACC_W-1] == prod_ext[ACC_W-1]) && (sum[ACC_W-1] != acc[ACC_W-1]);

  // CP-053: saturated result — clamp to INT32 range.
  logic signed [ACC_W-1:0] sat_val;
  assign sat_val = overflow_now
    ? (acc[ACC_W-1] ? {1'b1, {(ACC_W-1){1'b0}}}   // INT32_MIN
                    : {1'b0, {(ACC_W-1){1'b1}}})   // INT32_MAX
    : sum;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
      acc <= '0;
      ovf <= 1'b0;
    end else if (clr) begin
      acc <= '0;
      ovf <= 1'b0;
    end else if (en) begin
      acc <= SATURATE ? sat_val : sum;
      ovf <= ovf | overflow_now;   // sticky
    end
  end

endmodule
