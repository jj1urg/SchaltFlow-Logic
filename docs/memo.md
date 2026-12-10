---
type: memo
title: SchaltFlow 改善メモ
description: SchaltFlowの改善メモ
tags: [shaltflow]
generated:
  by: person/jj1urg
---

# 人間のメモ

## 今後の展望

* プロジェクト名を「SchaltFlow」に変更
  * 各サービスの名前は下記の通り
    * LogicFlow Suite -> SchaltFlow または SchaltFlow Suite
    * LogicFlow -> SchaltFlow Logic (サブドメイン名: schaltflow-logic)
      * LogicFlow Visualizer for VSCode -> SchaltFlow Logic for VSCode
    * LogicFlow Analog -> SchaltFlow Analog (サブドメイン名: schaltflow-analog)
    * LogicFlow Power Simulator -> SchaltFlow Digital (サブドメイン名: schaltflow-digital)

* void frameworkを導入したい

* ダッシュボードページを作りたい
  * 各サービス(現在はLogicとAnalog)を共通アカウントで管理する
  * サブドメインはschaltflow
  * そもそもサブドメインですべてのサービスを分けるか、一つのサブドメインに複数のパスで分けるのか要相談
    * リポジトリが別なのでサブドメイン区別？

* プロジェクト管理画面
  * R2を圧迫しないか要相談

* そろそろログイン機能の追加
  * SchaltFlow Suite全体のアカウントを作成し、D1で管理かな？
  * プロジェクトをR2で管理し、同一アカウントでログインしたら同期される機能
  * アカウントはソーシャルログインのみ(こちらでパスワード認証、保存はしたくない)
  * あくまでログインしたら同期ができるから便利になるよ、だけ

* 意見を述べられるようにしたいので、github issue作成ページに飛べるように機能追加
