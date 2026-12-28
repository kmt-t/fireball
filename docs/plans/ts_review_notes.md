# TS 参照実装の保留事項

バックログ（[backlog_list.md](docs/plans/backlog_list.md)） の Phase 1 で使う作業メモ。初回は `e81f7005` の親から `47cccdc7` とその作業ツリーまでの Lean 変更を手掛かりに、要求（[requirement_list.md](docs/requires/requirement_list.md)） の UnifiedAccessModel、OwnershipTransfer、IPCRouter と各層の実装を照合した。会話だけで保留した項目の網羅性は未確認。定理名はモデルで成立する性質を指す。TS の確認範囲は各項に記す。

## 2026-12-28 インタープリタレビューの引き継ぎ

**再開位置**　今回の指摘 1〜4 はすべて修正・検証済み。次は [backlog_list.md](docs/plans/backlog_list.md) の優先順に従い、下記 M1 の再現手順を現行の Node.js 環境で試す。M2 の旧ビューを同時に保持し、新しい貸与の初期値と返却済みビューからの書込みを別々に確認する。M1〜M3 の初回再現は今回再試験していない。

| 以前からの残件 | 状態 | 再開時の確認点 |
| --- | --- | --- |
| M1〜M3 | TS 部品で再現済み、修正未着手 | 貸与時の初期化、旧ビューの寿命、世代巡回。ゲスト経由の到達性は未確認 |
| M4・M5 | 実装経路の確認待ち | 写像容量の事前検査と割当て側の保証、現在タスクがない場合の権限判定 |
| D1〜D3 | 設計判断待ち | 経路表の確定時期、HAL のタスク配置、停止要求後の手動起動。D3 は自動再起動の抑止やデバッガ切断の試験だけでは判定できない |

### 今回修正した指摘

| 番号 | 最初に確認した差分と修正 | コミット | 回帰試験 |
| --- | --- | --- | --- |
| 1 | トラップ復旧後に古い復帰 PC から実行できた。再開と単一ステップで入口呼出しの識別子を確認する | `5855adf2` | TEST-VSOC-82（[runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md)） |
| 2 | yield 中の PC 変更でブロックと注釈位置が食い違った。異なる PC を指定する RSP パケットを更新前に拒否する | `02dbf5c4` | TEST-DBG-33（[debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md)） |
| 3 | モジュール間のステップで呼出し元の PC とローカル値が見えた。レジスタ操作と停止通知で最深の呼出し先を使う | `eb618a0a` | TEST-DBG-34（[debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md)） |
| 4 | コールバックで拡張した後も中断中の実行コンテキストが旧サイズを返した。束縛先のメモリ実体から現在長を読む | `87f245fe` | TEST-INTP-100（[interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md)） |

**確認範囲**　[interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md) のモジュール間呼出し、スタック、分岐・復帰と JIT への引渡し、および TEST-JITR-138（[jit_runtime_test_spec.md](docs/qa/tier3_plugins/jit_runtime_test_spec.md)） のトレース計数を確認した。今回の 4 件は [Tier2.lean](experiments/lean4/Fireball/Tier2.lean)・[Tier3.lean](experiments/lean4/Fireball/Tier3.lean) の命題と TS の実行試験を照合した。Tier 2 全体の網羅性、製品 C++、実機の検証は未完了。

## 未対応

### M1　新しい貸与に旧内容が見える

MemoryIsolation.fresh_isolated（[MemoryIsolation.lean](experiments/lean4/Fireball/MemoryIsolation.lean)） と ランタイムメモリの時間的隔離（[runtime_memory.md](docs/components/tier2_runtime/runtime_memory.md)） に対応する。

- **TS 単体で再現**　RuntimeMemory（[memory.ts](experiments/tssim/src/tier2_runtime/memory.ts)） を既定構成の `shmPoolBytes = 192` で作り、`resolveCurrentTask` が返すタスク 1 に A 64 B、B 128 B を順に割り当てる。A の `getSharedBytes` の先頭に 0x11 を書き、A を返す。タスク 2 に切り替え、C 64 B を確保すると同じ基点で先頭は 0x11。旧値だけを 0x55 に変えた別実行では 0x55 になった。
- **完了条件**　新しい貸与のビュー取得・写像公開の早い方までに旧内容を観測不能にする。TEST-MEM-35（[system_memory_test_spec.md](docs/qa/tier1_interface/system_memory_test_spec.md)） を分割・合体後と障害回収後にも通す。同じデータを引き渡す IPC 移譲では内容を保存する。

### M2　残存参照がある領域と番号の再利用

LoanPool.no_reuse、last_recovers（[LoanPool.lean](experiments/lean4/Fireball/LoanPool.lean)） と 共有メモリ試験（[runtime_memory_test_spec.md](docs/qa/tier2_runtime/runtime_memory_test_spec.md)） の TEST-MEM-36〜38 に対応する。

- **TS 単体で再現**　M1 で A のビューを保持しても C を確保できた。freeShared（[memory.ts](experiments/tssim/src/tier2_runtime/memory.ts)） は領域とスロットを同時に空きへ戻す。参照が残る状態を表す処理がない。
- **完了条件**　返却時に新規アクセスを閉じる。まだ使える参照がある間は領域と番号を再貸与せず、最後の参照終了で一度だけ回収する。IPC 移譲を挟んだ場合と重複通知も確認する。M1 の初期化だけでは旧ビューからの書込みが残る。

### M3　世代巡回で旧ハンドルが現貸与を解放できる

Reuse.indistinguishable、old_view_closed（[LoanReuse.lean](experiments/lean4/Fireball/LoanReuse.lean)） と Access.revoked（[Access.lean](experiments/lean4/Fireball/Access.lean)） に対応する。

- **TS 単体で再現**　既定の RuntimeMemory（[memory.ts](experiments/tssim/src/tier2_runtime/memory.ts)） で現在タスクを 1 に固定する。8 B を確保して最初のハンドルを保存し、返却と再確保を 65,535 回繰り返す。新旧ともに 65537 となり、旧値での `releaseShared` が成功し、現貸与の `claimShared` が失敗した。
- **完了条件**　同一主体・同一番号でも古い借用から現貸与を操作できないことを確認する。割当て実体を保持する IPC の TEST-MEM-34（[ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts)） に加え、直接の参照・返却・再移譲を対象にする。番号だけで新旧を判定する前提を置かない。

M1〜M3 は Bun でメモリ部品を直接呼び出した結果。ゲストからの到達性と実機での挙動は未確認。

## 実装経路の確認待ち

| 項目 | Lean と TS の対応 | 次に確認すること |
| --- | --- | --- |
| M4　写像の容量不足 | Commit.Pages.insufficient_ptes（[Commit.lean](experiments/lean4/Fireball/Commit.lean)）。[vmmio.ts](experiments/tssim/src/tier2_runtime/vmmio.ts) の `install` は旧写像を外す前に `canInstall` で容量を検査する。[create_system.ts](experiments/tssim/src/composition/create_system.ts) の `onMapPage` は `allocAndMapShm` の成功を assert する。 | [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) の上限と割当て済み領域の組合せから不足が到達不能か確認する。到達可能なら仮想ページ不足と PTE が 1 件不足する場合を分け、拒否時の旧写像・予約・所有権を確認する。 |
| M5　実行主体と貸与先の確定 | Access.authenticated、non_amplification（[Access.lean](experiments/lean4/Fireball/Access.lean)）。checkOwnerAuthority（[memory.ts](experiments/tssim/src/tier2_runtime/memory.ts)） は現在タスクがない場合も有効な申告 ID を受け付ける。 | メモリ契約（[system_memory.md](docs/components/tier1_interface/system_memory.md)） に沿ってホストの管理操作とタスク経由の操作を区別する。文脈なしの呼出し、他者 ID、未許可の再貸与が外部入口から通らないか調べる。 |

## 判断待ち

| 項目 | 判断に必要な差分 |
| --- | --- |
| D1　静的な経路表 | StaticConfig.lookup_exact、same_channel_iff（[StaticConfig.lean](experiments/lean4/Fireball/StaticConfig.lean)） と IPC 設計 §3（[ipc_router.md](docs/components/tier1_interface/ipc_router.md)） に対し、TS は 起動時の登録（[create_system.ts](experiments/tssim/src/composition/create_system.ts)） と registerService（[ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts)） を使う。起動後の追加登録を許す範囲と、生成表との同値性をどこで検査するか決める。 |
| D2　HAL の受信タスク配置 | HalRoute.driver_for_lookup（[Tier3.lean](experiments/lean4/Fireball/Tier3.lean)） は宛先を扱う。TEST-IPCR-28 の未検証範囲（[ipc_router_test_spec.md](docs/qa/tier1_interface/ipc_router_test_spec.md)） にある標準入出力・時計のグループ別タスク共有を TS で維持するか、物理ドライバごとの配置（[platform_driver.md](docs/components/tier3_platform/platform_driver.md)） に合わせて TCB 予算も見直すか決める。 |
| D3　停止中のホストからの再入 | reentrant_stop（[Execution.lean](experiments/lean4/Fireball/Tier1/Execution.lean)） と COOS の逐次実行区間（[os_coos.md](docs/components/tier1_core/os_coos.md)） を参照。destroy と runGuest（[create_system.ts](experiments/tssim/src/composition/create_system.ts)） について、サービス処理中に破棄を要求し、停止完了前にホストが手動起動を試す経路を確認する。自動再起動の抑止とは別に呼出し契約を判断する。 |

## 対応済みの範囲

以下は初回の棚卸しで確認した既存の TS 試験の範囲。追加の保留事項には上の区分で番号を付け、解消したら該当する試験をここに記す。

| Lean の参照先 | TS の対応箇所と確認範囲 |
| --- | --- |
| Tier1.Metadata（[Tier1.lean](experiments/lean4/Fireball/Tier1.lean)）、Tier2.VmHeap、RuntimeStack、AddressSpace、SharedTable（[Tier2.lean](experiments/lean4/Fireball/Tier2.lean)） | VM 枠別ヒープ（[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts)）、メタデータのバンプ確保・失敗時復元と共有 vMMIO（[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts)）、中断中のスタック保持（[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)）、テーブル公開（[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)）。可変 Global の共有は既存の任意拡張。 |
| M6　IPC のエラー変換（[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の GuestIpc） | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の TEST-SYS-40・TEST-SYS-41・TEST-SYS-43・TEST-SYS-47 で登録済み宛先の権限拒否、未登録、出力の保持と再解決を確認した。 |
| Tier1.IpcChannel、IpcMessage（[Tier1.lean](experiments/lean4/Fireball/Tier1.lean)）、Tier2.GuestIpc（[Tier2.lean](experiments/lean4/Fireball/Tier2.lean)） | 宛先単位の競合・返信前再受信・時計の振分け・受信割当ての失効（TEST-IPCR-30）（[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts)）、同一要求への返信と取消し（[ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts)）、ゲストへの結果公開と未割当て時の受信拒否（TEST-SYS-48）（[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)）。 |
| StaticConfig.Service（[StaticConfig.lean](experiments/lean4/Fireball/StaticConfig.lean)）、Tier1.FaultNotice と依存順序（[Tier1.lean](experiments/lean4/Fireball/Tier1.lean)） | サービス試験（[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts)） で古い障害通知、局所復旧、停止中の依存先維持、HAL 重複拒否、予約枠を扱う。 |
| Tier1.InterruptFIFO（[Tier1.lean](experiments/lean4/Fireball/Tier1.lean)）、Tier2.Vsoc、GuestRestart（[Tier2.lean](experiments/lean4/Fireball/Tier2.lean)）、Tier3.InterruptShutdown（[Tier3.lean](experiments/lean4/Fireball/Tier3.lean)） | IRQ 保持とトラップ（[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts)）、ゲスト単位の HALT・RESET（[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)）、サービス終了・割込み遮断・ISR 完了順序（[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts)）。 |

RAM（[RamBudget.lean](experiments/lean4/Fireball/RamBudget.lean)）・ROM（[RomBudget.lean](experiments/lean4/Fireball/RomBudget.lean)）・性能（[PerformanceBudget.lean](experiments/lean4/Fireball/PerformanceBudget.lean)） の条件式だけから TS の不具合や実測達成は判定しない。ベンチマークはバックログの既存項目で扱う。
