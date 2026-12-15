---
type: roadmap
title: LogicFlow エコシステム開発ロードマップ & リポジトリ構成方針
description: LogicFlow 本体（FPGA エクスポート構想含む）・VSCode 拡張・Power Simulator・LogicFlow Analog の 4 プロダクト構想、技術方針、段階的開発フェーズ、およびリポジトリ分離／モノレポ移行戦略
tags:
  [
    roadmap,
    strategy,
    ecosystem,
    vscode,
    rust,
    tauri,
    fpga,
    xc3s50an,
    ise,
    analog,
    spice,
    cloudflare,
    sync,
    monorepo,
    logicflow,
  ]
generated:
  by: agent/antigravity
  at: 2026-12-01T16:15:00+09:00
---

# LogicFlow エコシステム開発ロードマップ

本ドキュメントは、現行の LogicFlow が培った **「直感的な GUI 回路描画・4 値リアルタイム可視化・ライブ内部ポップアップ」** というコア資産を活かしつつ、デジタルからアナログ・実機教育まで無理なく発展させるための **4 プロダクト構成** と **開発ロードマップ・リポジトリ構成方針** を定義します。

現行 LogicFlow 本体のスコープ境界は [`scope.md`](./scope.md) を参照してください。

---

## 1. 4 プロダクトの役割分担

1 つのアプリに全機能を詰め込んで肥大化させるのではなく、ユーザー体験と技術要件の異なる 4 つのプロダクトとして役割を明確に分離します。

| プロダクト                          | 立ち位置・コア価値                                                                                                                                                 | 主な入力・操作                                                        | 想定プラットフォーム                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------- |
| **LogicFlow**（現行）               | レッドストーンのように気軽に組めて 4 値信号の動きが直感的に分かるモダン GUI ツール＋軽量 HDL 連携（＋将来オプション：教育向け FPGA エクスポート）                  | GUI での作図・実験が主体（学習・試作・構造理解）                      | Web (Cloudflare Workers) / PWA                             |
| **LogicFlow Visualizer for VSCode** | Markdown / Typst Preview のように、記述中の Verilog/SV の回路構造を隣でリアルタイム合成・視覚化・即席シミュレーションできる拡張（モダンで気軽な DigitalJS 目指し） | VSCode 上の `.v` / `.sv` 編集（複数ファイル自動監視・保存時即時反映） | VSCode Extension (Extension Host + Webview)                |
| **LogicFlow Power Simulator**       | `iverilog + vvp + VCD` 相当の検証フローを統合し、LogicFlow の GUI 可視化（波形 × 回路図タイムトラベル）で信号の流れを把握できる本格 HDL シミュレータ               | HDL・テストベンチインポート主体（遅延・シミュレーション構文対応）     | ネイティブデスクトップ (Tauri) + CLI（将来 WASM 展開も可） |
| **LogicFlow Analog**                | 論文・講義資料品質の美しい回路図エディタから出発し、電気・電子・電源・CMOS トランジスタ回路〜デジタル混在まで視覚的に学べる教育用アナログ回路シミュレータ          | GUI での美しい回路図作図・SVG/TeX/Typst 出力・リアルタイム解析        | Web (TS) → 将来 Rust + WASM / デスクトップ                 |

---

## 2. 各プロダクトの設計方針

### 2.1 LogicFlow（現行本体）

- [`scope.md`](./scope.md) の方針を維持し、「気軽に組んでリアルタイムに見える」軽快さと完成度を最優先とする。
- 今後は大きな方向転換よりもバグ修正・操作性磨き・安定化を進め、`v1.0` 相当の完成度を目指す。
- [`architecture.md`](./architecture.md) で定めた `src/core/`（DOM 非依存の純粋 TS）と `src/canvas/`（Canvas 2D 描画）の疎結合を保ち、他プロダクトへ切り出しやすい状態を維持する。
- **将来オプション検証項目：教育向け Xilinx FPGA エクスポート（XC3S50AN / ISE 14.7 向け Schematic 代替）**
  - **背景とターゲットハードウェア**:
    - 大学の論理回路演習で使用する教育用 FPGA ボードのターゲットチップは **Xilinx Spartan-3AN (`XC3S50AN`)**。
    - Spartan-3AN は Vivado およびオープンソース P&R（Project X-Ray / F4PGA）の対象外であるため、ビットストリーム (`.bit`) 生成には **Xilinx ISE 14.7** の CLI ツールチェーン（`xst` → `ngdbuild` → `map` → `par` → `bitgen`）が必要となる。
    - 一方、旧 ISE の GUI（Schematic エントリ）を VMware + Linux 上で扱う負荷が課題であり、**回路図作図・4 値リアルタイム可視化・事前動作検証をブラウザ上の LogicFlow で完結**させ、ISE 側は CLI バッチ合成・書き込みのみに絞る構成が最も現実的かつ軽量。
  - **シンプルさを崩さない設計方針**:
    - ビットストリーム生成・JTAG 書き込み本体は外部ツールチェーン（ISE 14.7 / `impact`・`xc3sprog` 等）へ委譲し、ブラウザ本体へ重いベンダ依存を持ち込まない。
    - `exportVerilog` は ISE 14.7 (`xst`) でそのまま合成可能な **純粋 Verilog-2001 (IEEE 1364-2001)** を出力する方針とし、組合せマクロ（`DEMUX` / `DECODER` / `COMPARATOR` / `SPLITTER` / `IFACE_BUNDLE`）・順序回路（`D_FF` / `JK_FF` / `T_FF` / `REGISTER` / `COUNTER`）・ラッチ（`D_LATCH` / `SR_LATCH`）・メモリ（LUT `ROM` / 分散 `RAM`）まで対応する（`v0.23-r0.0` でベース実装完了）。
    - 将来オプションとして **「FPGA ボードプロファイル（外付け JSON）」** を読み込み、物理ピン（`SW`, `BTN`, `LED`, `SEG7`, `CLK` 等のパッケージピン番号・`IOSTANDARD`）を割り当てられる UI を設ける。ボード固有設定を JSON に外出しすることで本体コードを汚さず、教員が学科ボード用プロファイルを 1 ファイル配布するだけで対応できる。
    - **一括書き出し ZIP 構成（XC3S50AN / ISE 14.7 向け）**:
      1. 合成用トップ／階層 **Verilog-2001 (`.v`)**（必要に応じクロック分周・7 セグメントダイナミック点灯ラッパを自動生成）
      2. ISE 14.7 用ピン制約ファイル **`.ucf`**（例：`NET "clk" LOC = "P..." | IOSTANDARD = LVCMOS33;`）
      3. ISE CLI 一括合成・書き込みスクリプト（`build.sh` / `Makefile`：`xst` → `ngdbuild` → `map` → `par` → `bitgen` → `impact` / `xc3sprog`）
    - **段階的な運用展開**:
      - **Step A（ローカル CLI 完結）**: LogicFlow から書き出した ZIP を展開し、ISE 14.7 環境で `./build.sh` を 1 回実行するだけで `.bit` 生成〜書き込みまで完了させる（VM 上の ISE GUI 操作をゼロにする）。
      - **Step B（学科内 ISE ビルドサーバ連携・任意）**: XC3S50AN は回路規模が極小（704 スライス）で ISE CLI 合成が数秒で完了するため、学科内 Linux サーバ 1 台に ISE 14.7 を常駐させて `.v` + `.ucf` → `.bit` を返す構成をとれば、学生 PC 側からの VMware 撤廃も視野に入る。
- **将来オプション検証項目：Optional Cloud Sync ＆ URL 共有（Cloudflare Workers + D1 + R2）**
  - **背景**: PC・iPad・スマートフォン間で同一アカウントの作業状態（開いているタブ構成 `openTabIds` / `activeCircuitId` を含むプロジェクト JSON）をシームレスに同期したい需要がある。
  - **Local-First 原則（[`scope.md`](./scope.md) との両立）**:
    - ログインは完全オプションとし、未ログインでも従来どおりローカル保存（`localStorage` / `.lcirc.json`）およびオフライン PWA で 100% 動作する軽快さを維持する。
  - **Cloudflare スタックの役割分担（基本は D1 + R2 の 2 サービス構成）**:
    - **認証（GitHub / Google OAuth）**: パスワード自前管理を避け OAuth に絞る。OAuth `state` / PKCE 検証値は Workers 標準の `crypto.subtle` で HMAC 署名した短期 `HttpOnly` Cookie で完結させ、追加ストレージを不要とする。
    - **D1 (SQLite)**: ユーザー情報・ログインセッション（`sessions` テーブル：強整合性でログアウト即時無効化、無料枠の書き込み上限にも余裕あり）・プロジェクト一覧メタデータ（`user_id`, `project_id`, `name`, `updated_at`, `revision`, `r2_key`）・楽観的ロックによる競合検知および共有リンク管理を担う。
    - **R2**: 構造化プロジェクト JSON（`.lcirc.json` の gzip 圧縮本体）を保存し、大規模 HDL プロジェクトでも D1 の行サイズ制限を回避しつつエグレス無料で配信する。
    - **KV（必要時の将来拡張）**: 初期構成には含めず（KV 無料枠の書き込み上限 1,000 回/日を避ける）、将来アクセス増で共有ページ `/s/<id>` のエッジキャッシュ等が欲しくなった段階で追加検討する。
  - **同期方式と先行導入可能な URL 共有**:
    - リアルタイム多人数共同編集（CRDT / Durable Objects）は導入せず、**編集停止 2〜3 秒デバウンス自動保存 ＋ 画面復帰（`visibilitychange`）時の `revision` 照合**による軽量同期とする。競合時は自動マージせず「クラウド読み込み / ローカル上書き / 別名保存」の 3 択ダイアログで安全に解決する。
    - 授業サンプル配布やレポート添付に使える **読み取り専用スナップショット URL 共有（`/s/<id>`）** はログイン機能より先に R2 + D1 単独でも先行実装でき、後からアカウント基盤へ自然に紐付けられる（将来は `LogicFlow Analog` を含むエコシステム共通アカウント基盤へ拡張可能）。

### 2.2 LogicFlow Visualizer for VSCode

- **既存資産の最大活用**: VSCode Webview 上で LogicFlow の `core` + `canvas`（角丸配線・4 値カラー・ライブ内部ポップアップ・ウォッチ／波形）をそのまま動かし、現行 LogicFlow の操作感を VSCode へ持ち込む。
- **HDL 特化コンポーネントカタログの拡張**: 基本ゲート群は共通のまま、RTL 展開時に構造を簡潔・可読に保つための **RTL マクロブロック**（減算器 `SUB`、乗算器 `MUL`、シフタ `SHIFT`、比較器、ビットスライス／連結／符号拡張、`CASE_MUX`、非同期リセット付き FF 等）を段階的に追加する。
- **ポート自動操作 UI**: テストベンチが無い単体 RTL でも即座に動作確認できるよう、トップモジュールの外部ポートを自動検出し、仮想スイッチ・クロック・数値入力コントロールを提供する。

### 2.3 SchaltFlow Digital（旧称：LogicFlow Power Simulator — `/digital/`）

- **差別化体験（波形 × 読み取り専用ライブビジュアライズ・タイムトラベル）**: 従来の波形ビューア単独デバッグの課題を解消し、タイムライン（VCD 相当のイベント履歴）を任意の時刻 $t$ へシークすると、その瞬間の回路構造・状態・信号値がリアルタイムに再現される体験を目指す。
- **ビヘイビアレベルを含む読み取り専用プレビュー可視化（編集機能は持たない）**:
  - 図の編集・逆変換を持たない「読み取り専用プレビュー」に徹することで、ビヘイビア記述を含む任意の HDL コードに対して自動レイアウト＋時刻 $t$ 同期を実現する。
  - **初期 3 ビュー構成**:
    1. **モジュール階層・データフローブロック図**: テストベンチ含む全インスタンスとポート配線を 4 値カラー＋現在値バッジでライブ表示。
    2. **プロセス＆レジスタ・データフロー図**: `always_ff` / `always_comb` / `initial` / `assign` とレジスタ・メモリ配列を結び、時刻 $t$ に発火・更新されたブロックや代入先をハイライト。
    3. **FSM（状態遷移図）自動抽出プレビュー**: 状態レジスタと `case (state)` から状態ノード・遷移矢印を自動描画し、現在ステートと直前遷移を強調。
  - **次段階拡張**: コードエディタ上へのライブ値・通過分岐インラインオーバーレイ、および合成可能サブモジュールの RTL ビュー（`SchaltFlow Logic` 資産流用）へのドリルダウン。
- **ブラウザ完結ファースト（Rust → WASM / Web Worker）＋ 将来 CLI / Tauri 流用**:
  - シミュレーションコア（SV/Verilog パーサ・エラボレータ・離散イベントシミュレータ）を **OS/FS 非依存の Pure Rust クレート** として実装し、最初から **WASM（Web Worker 実行）** で `https://schaltflow.arrow-xt.com/digital/` 上で動作させる。
  - 同一の Rust コアを将来の CLI / Tauri デスクトップアプリへそのまま再利用できる設計とする。
- **物理タイミング・遅延・外部 IP の線引き**:
  - **対応対象**: テストベンチ構文（`initial`, `forever`, NBA `<=`, `$display` 等）、論理遅延（`#delay`, `` `timescale ``）を扱う離散イベントキュー（Active / Inactive / NBA リージョン）、簡易伝搬遅延によるグリッチ・ハザード観察。
  - **非対応（スコープ外）**: ベンダ固有 IP の再現、FPGA 配置配線 (P&R) 依存の実測静的タイミング解析 (STA / `.xdc` / `.sdf`)、SPICE 相当のアナログ電気特性解析（アナログ領域は `SchaltFlow Analog` が担当）。

### 2.4 LogicFlow Analog（美しい回路図エディタ ＆ 教育用アナログ／混在シミュレータ）

- **狙いと裏テーマ**:
  - **表テーマ（教育用シミュレーション）**: 電気回路・アナログ電子回路・電源回路・集積回路（NMOS/PMOS トランジスタレベルの CMOS 回路・電流グラフ等）から論理回路まで、電圧・電流の動きを視覚的に理解できる教育ツール。
  - **裏テーマ（美しい回路図エディタ）**: CircuiTikZ や Typst `zap` は美しいが記述が煩雑、draw.io や Excel 方眼は電気回路モデル（端子スナップ・配線追従・規格記号）に欠ける、という研究室・教育現場の課題を解決するモダン GUI 作図ツール。
- **フル SPICE 自作の沼を避ける 3 段階アプローチ**:
  1. **Stage 1 — 美しい回路図エディタ（シミュレーション無しで先行リリース可）**:
     - LogicFlow で培ったグリッド／自由配線・A\* 自動直交配線・端子スナップの思想を継承し、JIS / IEEE 規格の美しいベクタ記号・数式ラベル（$V_{\text{DD}}, R_1, I_D$ 等）を備える。
     - 高精細 **SVG / PNG / PDF** エクスポートに加え、**CircuiTikZ / Typst `zap` コード書き出し** を目指し、論文・講義スライド・レポート制作ツールとして単体で即実用できる価値を提供する。
  2. **Stage 2 — 教育用リアルタイム MNA シミュレータ**:
     - フル SPICE を最初から自作せず、**修正節点解析（MNA: Modified Nodal Analysis）＋ LU 分解 ＋ Newton-Raphson** による軽量・リアルタイム解析エンジンを構築する（線形 R/L/C・電源・理想オペアンプ・簡易ダイオード・Level-1 Shichman-Hodges NMOS/PMOS・簡易 Ebers-Moll BJT・台形法過渡解析）。
     - 電圧カラー・電流アニメーション・$I_D$-$V_{DS}$ / 過渡波形グラフを 60fps で描画し、電源回路や CMOS インバータ・差動増幅回路の直感的な理解を実現する（小〜中規模は TS で開始し、必要に応じて Rust + WASM へ移行）。
  3. **Stage 3 — 本格アナログ＋デジタル混在解析**:
     - 厳密なスイッチング電源解析や SPICE モデル（`.model` / `.subckt`）が必要になった段階で、解析バックエンドを差し替え可能な構造（**Pure Rust コアの拡張** または **ngspice の WASM ビルド連携**）とし、LogicFlow のデジタルブロックとの混在シミュレーション・CMOS トランジスタ回路の論理ゲート抽象化へ発展させる。

---

## 3. リポジトリ構成・モノレポ戦略

Web 版と VSCode 拡張のコード重複（フォーク分岐による保守コスト増）を防ぎつつ、Rust ネイティブビルドやアナログ回路特有の記号・ソルバ資産を現行 Web リポジトリへ無理に混ぜない **ハイブリッド構成** を採用する。

```text
① LogicFlow リポジトリ（TypeScript モノレポ：軽量・高速）
├── packages/
│   ├── core/          # 4値シミュレータ・A*ルータ・HDL合成・FPGA制約生成（純粋TS）
│   └── canvas-ui/     # Canvas 2D描画・ライブポップアップ・波形UI
└── apps/
    ├── web/           # 現行 LogicFlow（Cloudflare Workers 配信対象: apps/web/dist）
    └── vscode/        # LogicFlow Visualizer for VSCode（Extension + Webview）

② logicflow-power-sim リポジトリ（新規独立リポジトリ：Rust + Tauri）
├── crates/            # Pure Rust デジタル離散イベントシミュレータコア（CLI / ネイティブ / WASM）
└── app/               # Tauri デスクトップアプリ（UI描画は ① の packages/canvas-ui を参照）

③ logicflow-analog リポジトリ（新規独立リポジトリ：TS Web → 将来 Rust/WASM ソルバ接続）
├── packages/
│   ├── schematic/     # JIS/IEEE アナログ記号・回路図エディタ・SVG/CircuiTikZ/Typst出力
│   └── solver/        # 軽量 MNA リアルタイム解析（将来 Pure Rust / ngspice-WASM 差し替え可）
└── apps/
    └── web/           # LogicFlow Analog Web アプリ（操作感・テーマを LogicFlow と統一）
```

### 運用・移行ルール

- **モノレポ化は着手時に実施**: 今すぐディレクトリ構造を変更せず、現行構成のまま LogicFlow 本体を磨き上げる。VSCode 拡張の開発に着手するタイミングで `packages/` + `apps/` 構成へ移行する。
- **リリース・タグ分離**:
  - ① の Web 本体は現行どおり `vx.y.0` / `vx.y.z`（[`versioning.md`](./versioning.md) 準拠）を維持し、Cloudflare Workers は `apps/web/dist` を配信する。
  - VSCode 拡張は `vscode-v0.1.0` のようにプレフィックス付きタグで独立リリースする。
  - ② の Power Simulator および ③ の LogicFlow Analog はそれぞれ独立リポジトリでバージョン・README・CI を管理する。

---

## 4. 段階的開発フェーズ

常に実用可能な成果物を手元に残しながら技術資産を次フェーズへ継承するため、以下の順序・並行方針で進める。

1. **Phase 1 — LogicFlow 本体 安定化（現在）**
   - バグ修正・操作性改善・テスト拡充を継続し、`v1.0` 相当の完成度を目指す。
   - `src/core/` と `src/canvas/` の責務分離を維持する。
   - （オプション検証）**XC3S50AN (Spartan-3AN) + Xilinx ISE 14.7** 向けに、ボードプロファイル JSON ＋ Verilog-2001 `.v` / `.ucf` / CLI 合成スクリプト（`xst` → `ngdbuild` → `map` → `par` → `bitgen`）一式エクスポートのプロトタイプを検証する（必要に応じて学科内 ISE ビルドサーバ連携も検討）。
   - （オプション検証・`v1.0` 以降）Cloudflare Workers + D1 + R2（基本 2 サービス構成）を用いた完全任意の Local-First クラウド同期（作業タブ含む構造化 JSON 同期）および先行導入も可能な URL スナップショット共有機能を検証する。
2. **Phase 2 — LogicFlow Visualizer for VSCode 開発**
   - 現行リポジトリを TS モノレポ（`packages/` + `apps/`）へ再編し、`apps/vscode` を追加する。
   - 現行 TS エンジン＋Canvas でリアルタイム RTL プレビュー＆対話シミュレーションを実現する。
   - このフェーズで **RTL 特化コンポーネントカタログ** と **大規模 RTL 自動レイアウト** を実戦投入して洗練する。
3. **Phase 2.5（独立トラック可） — LogicFlow Analog Stage 1（美しい回路図エディタ）**
   - シミュレーション機能を含めない軽量・高品質な回路図エディタ（JIS/IEEE 記号・自動直交配線・SVG/PNG・CircuiTikZ/Typst `zap` 出力）として独立リポジトリで先行構築し、研究室・講義資料作成の実務投入を行う。
4. **Phase 3 — SchaltFlow Analog Stage 2A〜2C ＆ SchaltFlow Digital (`/digital/`) 開発**
   - 先行して `SchaltFlow Analog` にリアルタイム MNA 解析（Stage 2A：線形 DC/過渡/AC → Stage 2B：半導体非線形・DC スイープ → Stage 2C：アナログ＋デジタル混在・制御ブロック応答）を段階実装する（詳細仕様：`SchaltFlow-Analog/docs/simulation.md`）。
   - 続いて独立リポジトリ `SchaltFlow-Digital` にて Pure Rust → WASM（Web Worker 実行）の SV/Verilog 離散イベントシミュレータを構築し、`https://schaltflow.arrow-xt.com/digital/` 上で **波形シーク × 読み取り専用 3 ビュー可視化（階層ブロック図・プロセス＆レジスタ図・FSM 状態遷移図）** を実現する（将来的にライブ値オーバーレイや Tauri/CLI 展開へ拡張）。
