---
name: sheaf-cohomology-review
description: Fireball の層ベース設計で局所契約を同時に満たせるか調べる。Lean 4 の宣言・証明項から境界の根拠を追跡し、被覆の不足、三重交差の矛盾、F₂ の相対差が閉路に残すコホモロジー類を検査するときに使う。Tier 間の依存方向だけのレビューや一般の仕様照合には使わない。
---

# 層ベース設計の内部整合性レビュー

[層ベース設計 §2・§3.1](../../../docs/architecture/sheaf_design.md) を判定の正本とする。以下はリポジトリ直下で実施する。

## Lean 4 の宣言から調べる場合

形式仕様がある場合は、対象の主張を表す定理と、その前提や境界を定める定義を選ぶ。設計書だけのレビューではこの節を省略できる。

[抽出器](scripts/ExtractDeclarations.lean) は型検査後の宣言を読む。変更後のモジュールを先にビルドする。次の例では、モジュール名の後ろに完全修飾した宣言名を列挙する。別の対象を調べるときはビルド対象と読み込むモジュールを揃える。

```sh
(
  cd experiments/lean4 || exit 1
  export PATH="$HOME/.elan/bin:$PATH"
  lake build Fireball.Foundation.Gluing &&
  lake env lean --run ../../.agents/skills/sheaf-cohomology-review/scripts/ExtractDeclarations.lean \
    Fireball.Foundation.Gluing Fireball.Gluing.HarnessExample.shared_generation \
    Fireball.Gluing.HarnessExample.fragments Fireball.Gluing.split_glue
)
```

JSON 配列の各要素で宣言元 `module`、名前 `name`、種別 `kind` を照合する。インポート先の宣言も参照できる。ビルド失敗や名前解決失敗は未確認として報告し、空の結果に置き換えない。

| 出力 | 読み方 |
| --- | --- |
| `typeRefs` | 型に直接現れる定数名。元の宣言で量化変数、仮定、結論、等号の両辺を確認する。 |
| `bodyRefs` | 定義本体・証明項の直接参照。必要な定義は宣言名を指定して再抽出する。`null` は取得できる本体がなく、`[]` は本体に定数参照がない。 |
| `axioms` | 推移的な公理依存。[検証のアンチパターン §K・L](../../rules/verification-antipatterns.md) に従い、非標準公理、未証明箇所、仮定が同時に成立するかを確認する。 |

参照名だけでは引数や分岐条件を復元できない。元の定義を読み、局所領域、共有項目、制限、契約が課す関係をそれぞれ根拠行に結び付ける。補助定理や生成されたパターン照合関数の共有から、被覆の辺や面を作らない。

### 実例 — 共有世代

[Gluing.lean](../../../experiments/lean4/Fireball/Foundation/Gluing.lean) の `HarnessExample.shared_generation` の型は `Compatible` と `fragments` を参照し、証明項は `Iff.intro` を使う。`split_glue` の公理依存には `Quot.sound` が現れる。後二者は証明の根拠として扱う。

`scope` を読むと Ring と Profiler が共有するのは `generation` だけである。`fragments` からこの項目に制限すると自然数の世代が得られる。`shared_generation` の同値により 3 と 4 は不整合、3 と 3 は整合と判定できる。3 と 5 も不整合なので偶奇への変換は情報を失う。ここでは直接照合で完了し、F₂ 判定器は呼ばない。実装が同じ世代を渡すことを主張するには定理 10・§3.4 の対応を別途示す。

## モデルを作る前に

1. [要求](../../../docs/requires/requirement_list.md) と対象のコンポーネント設計・WIT・関連する形式仕様から守る関係を一つ選ぶ。同じ構成・世代・観測者で比較する。各片、共有項目、制約が読む項目、検査責任者を根拠ファイルと行に対応付ける。
2. 定理 1（§3.1）に沿い、項目の漏れと、一片で全入力を読めない制約を報告する。固定値は制限して直接照合する。例えば Ring と Profiler が指定済みの世代 3 と 4 を参照するなら世代不一致と報告する。偶奇に変換しない。
3. 定理 3（§3.1）の仮定を確認する。各片に許された二つの選択と、各重なりで同じ選択または逆の選択を要求する理由を明記する。単なる依存グラフの閉路を矛盾と扱わない。三重交差は三片が実際に共有する項目から決める。交差の有無が未確認なら推測で埋めない。
4. 予算の総和、固定された選択、交差内で異なる相対差などモデル外の条件は列挙し、[component-review](../component-review/SKILL.md) 等で直接検査する。独立に切り出せる部分だけ実行した場合は結論をその範囲に限定する。

## F₂ の相対差を検査する

[検査器](scripts/check_sheaf.ts) は Node.js 24 以上で実行し、標準入力に空白区切りで渡す。先頭に全頂点の一意な名前を列挙し、無向辺を各一回、末尾のビットに契約が要求する差を記す。三重交差ごとに `face a b c` を一回書く。三重交差がないと確認できたときだけ `faces none` を書く。

```sh
node .agents/skills/sheaf-cohomology-review/scripts/check_sheaf.ts <<'MODEL'
vertices a b c
edge a b 1
edge b c 1
edge c a 1
faces none
MODEL
```

| 出力 | 終了コード | 証拠の確認 |
| --- | --- | --- |
| EXACT | 0 | witness の割当を全辺と元の契約に代入し、定理 1（§3.1）の貼り合わせを確認する。 |
| NOT_COCYCLE | 1 | witness の面で三辺の XOR が 1 になることを確認する。類の判定を保留する。 |
| NONZERO_CLASS | 1 | witness の閉路を元の契約に戻し、辺の XOR が 1 になることを確認する。 |
| 標準エラーへの入力診断 | 2 | 入力の誤りを修正する。設計の矛盾とは判定しない。 |

上例は NONZERO_CLASS。別の被覆で末行を `face a b c` にすると NOT_COCYCLE、さらに最後の辺を 0 にした別の契約では EXACT になる。実際のレビューで判定を通すために被覆や契約を変更しない。

## 報告する

Lean を使った場合は宣言名・公理依存と、抽出した事実から制約を導いた根拠を示す。直接照合、F₂ 判定、未確認を区別し、対象要求と根拠行、被覆とモデル化の前提、再現入力、判定と証拠、未確認・対象外の条件を示す。矛盾時は閉路の各辺に対応する契約を挙げ、どの契約を修正すべきかは要求に戻って判断する。解がある場合も起動可能性・活性・実装の正しさは別途確認する。

## 回帰テスト

上の例で Fireball.Foundation.Gluing をビルドした後、リポジトリ直下で両検査のテストを実行する。

```sh
PATH="$HOME/.elan/bin:$PATH" node --test --test-isolation=none .agents/skills/sheaf-cohomology-review/scripts/*.test.ts
```
