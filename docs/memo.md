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

all:
* CloudSyncUi.tsx CloudImportPromptModal について
  * LogicとAnalogで「ローカルのまま続行」ボタンの位置が違う
  * ログインしてからアプリを開くといきなりローカル・クラウド選択画面が出てくるが、そもそも最初から出てこない方が嬉しい
    * でもそうすると他で出す場面無いよな...
    * ちょっとCloudSyncの動線を再考した方がいいか?
* CloudSyncUi.tsx CloudSyncToolbarControlsのタッチ操作が実装されていない

on Hub:
* それぞれのアプリケーションのタグ表示 .pill-list について
  * Analogの90° Routingはわざわざ書かなくて良い
  * AnalogもPWAに対応させたので、AnalogにもPWAを追記するか、Logic含め削除するかのどちらかに統一

on Analog:
* from issue: 回路図エクスポート画面にて、アスペクト比を「自動（回路にフィット）」以外にし、収め方を「切り抜き（Crop）」にした際、切り抜き領域が回路図に合わせて調整されない
  * 手で調整ができて、範囲に収まっていないことを把握しているなら最初から入るように調整していただきたい

question:
* sessionテーブルは漏れるとまずいとのことだが、もし漏れても有効期限がある？