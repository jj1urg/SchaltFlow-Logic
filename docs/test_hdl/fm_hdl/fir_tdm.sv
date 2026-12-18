/* fir_tdm.sv
 * FIRフィルタモジュール
 */

module fir_tdm
	import fir_coeff_pkg::*;
#(
	parameter int IN_W = 25, // Q0.24 DSP A入力
	//parameter int COEFF_W = 18, // Q0.17 DSP B入力
	//parameter int COEFF_FRAC = 17, // DSP B入力 小数点以下17桁
	parameter int PROD_W = IN_W + COEFF_W, // =43 Q1.41 ← 使ってはない
	//parameter int NUM_TAPS = 61,
	parameter int ACC_W = 48, // Q6.41 DSP アキュムレータ
	parameter int OUT_W = 16, // Q0.15
	parameter int SHIFT = (IN_W - 1) + COEFF_FRAC - (OUT_W - 1) // アキュムレータから出力へのビットシフト量
) (
	input	logic clk,
	input	logic rst_n,

	input	logic s_valid, // CICのストローブ信号
	output	logic s_ready, // 演算可能フラグ IDLE時のみ1
	input	logic signed [IN_W-1:0]	s_data,	// 入力データ

	output	logic m_valid, // 出力データ有効フラグ 1クロックのパルス信号
	output	logic signed [OUT_W-1:0] m_data	// 出力データ
);
	/* 状態管理フラグ */
	typedef enum logic {IDLE, RUN} state_t;
	state_t state;

	/* リングバッファ */
	localparam int PTR_W = $clog2(NUM_TAPS); // == 6bit: 入力データリングバッファのアドレスビット幅
	localparam int BUF_DEPTH = 1 << PTR_W;  // == 64: リングバッファ数

	logic signed [IN_W-1:0] buf_mem [0:BUF_DEPTH-1] = '{default: '0}; // 入力データのリングバッファ本体
	logic [PTR_W-1:0] wr_ptr; // 時分割中のリングバッファのベースポインタ(値がちゅいさくなっていく)
	logic [PTR_W-1:0] tap_cnt; // 現在の時分割カウント == 読み出す係数番号 == リングバッファの相対アドレス
	logic [PTR_W-1:0] rd_ptr; // 時分割中に読み出すリングバッファの絶対アドレス

	/* Stage 0: リングバッファの読み出しアドレス配線 */
	assign rd_ptr = wr_ptr - tap_cnt;

	/* 0 -> 1: 制御信号 */
	logic s1_en, s1_first, s1_last;
	assign s_ready = (state == IDLE);

	/* Stage 1: データ読み出し (RAM/ROM推論安定化) */
	logic signed [IN_W-1:0] data_reg; // 入力データ読み出しレジスタ
	logic signed [COEFF_W-1:0] coeff_reg; // 係数読み出しレジスタ

	logic signed [ACC_W-1:0] acc_reg;

	/* Stage 2: 時分割積和 */
	always_ff @(posedge clk) begin
		if (!rst_n) begin
			state    <= IDLE;
			wr_ptr   <= '0;
			tap_cnt  <= '0;
			s1_en    <= 1'b0;
			s1_first <= 1'b0;
			s1_last  <= 1'b0;
			acc_reg  <= '0;
			m_valid  <= 1'b0;
		end
		else begin
			// デフォルト値
			s1_en    <= 1'b0;
			s1_first <= 1'b0;
			s1_last  <= 1'b0;
			m_valid  <= 1'b0;

			if (state == IDLE && s_valid) begin // 前回の計算が終わっており、次回のCICストローブ信号が来たら
				buf_mem[wr_ptr]	<= s_data;
				tap_cnt	<= '0;
				state	<= RUN;
			end
			else if (state == RUN) begin // state == RUN
				data_reg	<= buf_mem[rd_ptr];
				coeff_reg	<= COEFF[tap_cnt];
				s1_en		<= 1'b1;
				s1_first	<= (tap_cnt == '0);
				s1_last		<= (tap_cnt == NUM_TAPS - 1);

				if (tap_cnt == NUM_TAPS - 1) begin
					state  <= IDLE;
					wr_ptr <= wr_ptr + 1'b1;
				end else begin
					tap_cnt <= tap_cnt + 1'b1;
				end
			end

			if (s1_en) begin // data_regとcoeff_regへのセットからの一クロック後にデータを読み出す
				if (s1_first) begin
					acc_reg <= data_reg * coeff_reg;
				end else begin
					acc_reg <= acc_reg + (data_reg * coeff_reg);
				end
				m_valid <= s1_last; // 最後のタップを足した次のクロックで valid=1
			end
		end
	end

	assign m_data = acc_reg[SHIFT +: OUT_W]; //! 後で丸め処理を追加すると安全
endmodule