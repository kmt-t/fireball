# IPCルータ コンポーネント設計書 {VERIFY_FORMAL} {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     formal: experiments/model_checking/models/csp_handoff_model.py
     benchmark: experiments/tssim/benchmarks/low_latency_lookup_bench.ts
     implementation: experiments/tssim/src/tier1_interface/ipc.ts
     wit: wit/ipc_router_contract.wit
     test: docs/qa/tier1_interface/ipc_router_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {IPCRouter} {URIAbstraction} {OwnershipTransfer} {IPC_Resource_Isolation} -->
IPCルータは、URIベースのサービスディスカバリ（`{IPCDI}`）とロールベースアクセス制御を備えたメッセージルーティング層である。 <!-- definition: {IPCDI} --> コンポーネント間の依存性をURIで抽象化する。所有権移譲を伴う安全なデータ移動とリソースの完全分離を実現する。ルータ内部のルーティングテーブルやチャネルレジストリは固定容量の静的構成で管理し、ゼロコピー転送される共有メモリ（`shared_block`）は共有メモリアロケータから可変長で切り出す。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {IPCRouter} {URIAbstraction} -->
本コンポーネントは **Tier 1 (主要システムコンポーネント: Primary Component)** に属する。システム全体の通信基盤として機能し、IoC (Inversion of Control) と URIベースのDIを用いて、コンポーネント間の疎結合性とゼロコピー所有権移譲を統括する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {META_FlatMapIndexed} {RoleBasedAccessControl} -->
- **レジストリエントリ**: 構成済みの URI、宛先ロール、物理チャネル番号を保持する（`{IPCRegistry}`）。 <!-- definition: {IPCRegistry} --> 内部的には、ROM 上の `constexpr` ソート済み配列（最大 `FB_CONF_IPC_MAX_SERVICES` 件）に対する `fireball::flat_map_view<std::string_view, registry_entry>` を用い、高速なディスパッチを実現する。
- **ロールマトリックス**: コンパイル時に定義された、ロール間の通信許可を判定するマトリックス。

#### サービス番号と CSP チャネル
<!-- traceability: {IPCRegistry} {IPC_HandleBased} {RoleBasedAccessControl} {META_Static_Resolution} -->

[system_config.md](docs/components/tier1_core/system_config.md) §3.3.2 の宛先一覧からサービス番号とチャネル番号の相互変換表を生成する。送信元のロールは権限検査に使う。許可されたすべての送信元が同じ URI に対して同じチャネルを取得する。受信実体は担当する一つのチャネルだけを待つ。

静的な経路と現在の受信実体の結合を分ける。稼働実体が公開されていない宛先への新規要求は所有権を動かす前に拒否する。稼働中の相手の受信待ちには既存の CSP 規則を適用する。キャッシュした番号を使う場合も送信ロール、稼働状態と現在の受信実体との結合を照合する。

### 3.2 内部ブロック図
<!-- traceability: {META_FlatMapIndexed} {RoleBasedAccessControl} -->
```mermaid
%% not-a-topology: Internal component block diagram and lookup pipeline within IPC router subsystem
flowchart TB
    subgraph "IPC Router Layer"
        subgraph "Lookup Pipeline"
            Reg["Registry<br/>URI → service handle + target role<br/>FlatMap O(log N)"]
            AC["AccessControl<br/>Role matrix check<br/>sender_role ⊗ receiver_role"]
        end

        subgraph "Routing & Ownership"
            R["Router<br/>Request routing<br/>Destination channel dispatch<br/>Channel derived from service_handle"]
            OM["OwnershipManager<br/>Revoke/Rendezvous/Grant<br/>Zero-copy CSP handoff"]
        end

        subgraph "Message Processing"
            MH["MessageHandler<br/>KV-pair processing<br/>FlatMap search"]
        end
    end

    R --> Reg
    Reg --> AC
    AC --> R
    R --> MH
MH --> OM
```

### 3.3 主要なクラス・構造体・配列・定数
<!-- traceability: {META_FlatMapIndexed} {RoleBasedAccessControl} -->

#### Key-Valueペア（kv_pair）

IPC通信の最小単位。要求と追加応答を合わせて 8 組を ABI 上限とする。要求が N 組なら返信に追加できるのは最大 8 − N 組である。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 型スコープ | 上位3ビットで種別、下位5ビットでデータの型（定数、ID等）を定義する | ビットフラグ | 8bit |
| 識別キー | スコープ（Functional/Dictionary）内でデータの意味を一意に識別する | ID値 | 24bit |
| 属性値 | 実際のデータ本体、あるいはリソースを指すハンドルや即値。「型スコープ」のビットフラグに基づき、静的および動的に解釈される | 値 | 32bit |

**型スコープのビット構成:**

| ビット範囲 | 値 | 意味 |
| :--- | :--- | :--- |
| 上位3ビット（種別） | `0b000` | 機能的 (Functional) — メソッド呼び出しやコマンド指示 |
| | `0b001` | 辞書参照 (Dictionary) — 静的オフセットによるログメッセージ参照 |
| | `0b010` | リソース (Resource) — 共有メモリ（`shared_block`）、vDMA や GPIO などの所有権付き・物理・仮想リソース記述子 |
| 下位5ビット（型） | `0b00000` | `void` / 未定義 |
| | `0b00001` | `uint32_t` / 32ビット即値（オフセット等の数値を含む） |
| | `0b00010` | `int32_t` / 32ビット符号付き整数 |
| | `0b00011` | `uint16_t` / 16ビット即値 |

ゲストのリニアメモリとメッセージ本体は同じ little-endian の 8 バイト配置を使う。先頭 4 バイトは値、続く 3 バイトは識別キー、末尾 1 バイトは型スコープである。バッチのキーは型スコープを上位 8 ビット、識別キーを下位 24 ビットに連結する。件数、実体容量、各フィールドの範囲、キーの一意性を最初の書込み前に検査する。受信側が応答を追記した後も符号なしキーの昇順を維持する。

##### スコープ定義

- **機能的IPC**: キーを、受信側が定義する関数やリクエスト種類を特定する識別子として使用する。
- **辞書参照IPC**: キーを、受信側が保持する静的な辞書内の文字列オフセットとして解釈する（`{DictionaryBasedIPC}`）。 <!-- definition: {DictionaryBasedIPC} -->
- **階層URIルーティング**: 各HALサブシステムは `fireball://hal/<type>/<instance>`（例: `fireball://hal/uart/0`, `fireball://hal/gpio/0` 等）の正規化URIで構成する。IPCルータを介して $O(\log N)$ でディスパッチする。

#### IPCメッセージ（message）
<!-- traceability: {META_FlatMapIndexed} {OwnershipTransfer} -->
Key-Valueペアを複数集約した要求・応答の基本単位である（`{TypeSafeMessaging}`）。 <!-- definition: {TypeSafeMessaging} --> メッセージ自身が共有メモリ（`fireball::shared_block`）上に実体化される。内部の固定長 `uint64_t` 配列をストレージとして直接利用する。動的メモリ確保を伴わない物理メモリ上のKey-Valueペア配列と、`fireball::flat_map_view` による二分探索を採用する。上位32ビットをキー、下位32ビットを値とし、メッセージ内のキー検索を $O(\log N)$ で行う。エントリやペイロードへのアクセス時には所有権（`SENDER_OWNS` または `RECEIVER_OWNS`）を検証する。`IN_FLIGHT` 中のアクセスは禁止する。借用したビューはアクセスごとに現在の所有者と取得時の所有期間を照合する。返信や取消しをまたぐ借用は失効し、同じタスク ID が再利用されても復活しない。タスクを跨ぐバルクデータは、別の共有メモリ（`fireball::shared_block`）の `shm_id` をエントリ値に格納して伝送できる。要求・応答ランデブーごとに、自動で vMMIO PTE の権限付け替え（`grant_shared`）が行われる。`sender_id` は COOS Scheduler が送信元 TCB の `task_id` から設定し、ゲストまたはルータの引数は採用しない。`response_code` は受信側が設定する状態または errno 専用の `u32` であり、`0xffffffff` は応答待ちを表す。操作の戻り値やデータは同じメッセージのKVへ追加して返却し、64bit値は下位32bit・上位32bitの2キーへ分割する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| メッセージ本体ブロック | メッセージ自身を格納する共有メモリブロック。内部は `uint64_t` 配列 | `fireball::shared_block` | 1個（固定長） |
| KVマップ (Key-Valueペア配列) | 共有メモリ上に配置されるKey-Valueペアの `uint64_t` 配列。自前で所有しアクセス時に所有権検証 | ソート済み固定長 `uint64_t` 配列 + `fireball::flat_map_view` | 要求が空でも 8 要素固定（64 バイト）。使用件数は別に管理し、未使用枠は公開しない |
| `sender_id` | Scheduler が現在実行中の送信元 TCB から設定する認証済みタスクID | `u32` | 送信時に設定。ゲスト入力による指定・変更は禁止 |
| `response_code` | 受信側が設定する状態または errno。操作データは応答KVへ格納する。`0xffffffff` は応答待ち | `u32` | 応答前は pending、応答時は状態値 |
| リソース共有メモリ | エントリ値（`ScopeKind.RESOURCE`）に埋め込まれるタスク間バルク転送用RAII共有メモリ。チャネルが所有権を自動Grant | `fireball::shared_block` (オプション) | 任意個数（エントリの値） |

#### レジストリエントリ（registry_entry）
<!-- traceability: {META_FlatMapIndexed} -->
[system_config.md](docs/components/tier1_core/system_config.md) §3.3.2 の宛先を URI 昇順に並べ、行位置を論理サービス番号とする。物理チャネル番号からも同じ行を逆引きする。起動後の行の追加・変更・削除は認めない。

管理対象の宛先は構成時に対応するサービス枠に結び付ける。管理側が更新するのは公開状態と受信実体だけである。停止中も番号は確保し、再起動時も同じ行を使う。管理対象外の宛先でも受信には COOS による担当先の割当てが必要である。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| サービスURI | サービスを一意に特定するための正規化された文字列 | 文字列ビュー | - |
| セキュリティロール | 宛先の種別 | ロール列挙値 | - |
| 物理チャネル番号 | 全許可送信元で共有する待ち受け先 | 整数 | 範囲内・未予約・重複なし |

※ 待ち受けチャネルはレジストリエントリのデバイスインスタンスへ対応付ける。`FB_CONF_ROUTER_ROLE_MATRIX`（9x9）の ALLOW セルはデバイス種別間の権限を定義し、URIのインスタンスIDが同じ種別の宛先を区別する。1 本のチャネルは一つの宛先インスタンスに対応する。RoleへインスタンスIDを追加してはならない。

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {META_AccessDictionary} {META_FlatMapIndexed} {OwnershipTransfer} {IPC_ZeroCopy} {ResourceLifecycle} {StateConsistency} {IPCRouter} {IPC_Resource_Isolation} -->
- **サービス検索**: `fireball::flat_map_view` を用いて、URI の完全一致を $O(\log N)$ 回の文字列比較で判定する（`{LowLatencyLookup}`）。 <!-- definition: {LowLatencyLookup} -->
- **メッセージ内検索**: メッセージ本体をソート済み配列とし `fireball::flat_map_view` で引くことで、受信側でのパラメータ検索を高速化する。
- サービス固有の貸与を伴う要求では、構成済みのサービスが送信受理時と応答確定時または取消し時に権限を更新する。後者は送信者を起床する前に一度だけ行う。ルータはサービス固有のコマンドを解釈しない。
- **要求・応答を伴う所有権移譲 (Zero-Copy CSP Handoff)**:
    1. **Request Revoke**: URI 検索・RBAC 判定・サイズ制限チェックを通過して宛先チャネルを確保した後に実行する。送信側タスクの権限を無効化し、リソースを `IN_FLIGHT` 状態にする。Scheduler は現在実行中の送信元 TCB の `task_id` を `sender_id` へ設定する。
    2. **Request Rendezvous / Grant**: 送信側は専用 CSP チャネル 1 本上でバッファなし同期ハンドオフを行う。受信側が担当実体のチャネルを待ち受け、到達した要求を `RECEIVER_OWNS` で取得する。受信側が未到達の場合は送信側を協調スケジューラ上でブロックする。
    3. **Response**: 受信側は要求を処理し、`response_code` を pending 以外へ設定する。要求をそのままエコーするか、追加KVを同じメッセージへ書き込んで `reply` を呼ぶ。共有メモリの所有権を送信元へ戻す。
    4. **Sender Unblock**: Scheduler は要求時に記録した送信元 TCBだけを起床し、同じメッセージを `SENDER_OWNS` で返す。応答完了まで同一宛先のチャネルへの次の送信は許可しない。
- **応答に追加したリソースの検査（`{GOTCHA-IPC-01}`）** <!-- definition: {GOTCHA-IPC-01} -->
    - 返信では受信後に追加した資源も含めて送信者への Grant で得たハンドルに更新する。取消し時には解放する本体とは別に、要求の貸与記録から返還済みの各ハンドルを送信者に渡す。追加要求のある返信では、受信済みの KV と追加分を合わせ、使用件数上限と複合キーの一意性を本体の変更前に検査する。要求のキーを上書きしない。全検査を通った分だけ同じ配列の空き枠を使い、キー順に整列する。受信後に追加された KV を含む応答全体について、件数、共有ハンドルの重複、返信者の所有権を最初の Revoke より前に検査する。後続要素を理由に拒否するとき、先頭の所有者やマッピングを変更せず、応答を pending のまま保つ。修正後に同じ要求へ返信できる。
    - `invalid_suffix_rejects_batch` は件数・重複検査後に所有者の異なる要素があれば移譲計画全体を棄却することを示す。検査中の所有者の安定性を前提とする。実際の Revoke 後の障害回収は別に検証する。
- **要求の同一性と終了時の回収（`{GOTCHA-IPC-02}`）** <!-- definition: {GOTCHA-IPC-02} -->
    - 送受信の到着順にかかわらず、要求の配送だけでは送信者を起床しない。待機解除から受信実行までの間もチャネルを保持し、同じロールの別チャネルからは消費させない。返信は当該要求を受け取った実体だけが行う。要求に含まれた共有領域を欠く返信や、同じ番号の別の割当てに差し替えた返信は移譲前に拒否する。
    - [system_service.md](docs/components/tier1_interface/system_service.md) §4.1 の終了要求があっても、実体の公開中は通常の送受信規則を適用する。受付解除後は取得済みの番号でも送信を拒否する。同期送信待ちのサービスを強制終了する経路は設けない。以下の送信者終了時の回収は終了が許されるタスクに適用する。
    - COOS は終了するタスクの実体に結び付いた未完了要求を待機登録から外し、登録済みの IPC 取消し処理を一度だけ呼ぶ。IPC は取引に記録した割当てだけを対象に System Memory へ返還・回収を指示する。送信者の再開や終了タスクの残存資源の一括回収に先立ってこの処理を終える。
    - 受信者が終了したら、生存する送信者へ要求の共有領域を戻し、旧マッピングを回復して取消しを通知する。旧アドレスが既に別の用途に使われている場合は上書きを禁止し、復元失敗を区別する。送信者の終了時は要求を取り消し、要求に残る領域を回収する。数値 ID を再利用したタスクへの応答・Grant を禁止する。
    - 返信・取消し・解放で貸与が終了したら、保存済みの KV 参照からも当該資源を利用できなくする。移譲先が独立に取得した所有権は維持する。
- **送信の受理条件**
    - 認可と実行実体の検査を通った送信について、同一宛先のチャネルに受理済みの未完了取引があれば `err-busy` を直ちに返す。要求の未配送・受信済み・返信の移譲中を含み、返信または取消しの確定で解放する。受信側の `select` 登録だけなら受理できる。
    - 空き判定と取引の確保は [os_coos.md](docs/components/tier1_core/os_coos.md) の同じ逐次実行区間で行う。使用中なら送信者 ID の刻印、Revoke、COOS への送信待ち登録を行わず、先行取引と新規要求の内容・所有権を維持する。拒否時は要求枠やプールの空き数を減らさない。再送は呼出し側の判断とし、順番や公平性は保証しない。
    - URI 未登録、RBAC 拒否、KV ペア数超過はいずれも Revoke 前段の静的検査である。
    - これらの失敗時、メッセージ所有権は送信側のまま維持され、回復処理を要しない。拒否前に所有権を剥奪すると、拒否時に所有権を復元する追加処理が必要になる。 {PreflightOwnershipPreserve} <!-- definition: {PreflightOwnershipPreserve} -->
    - 相手の未到達だけでは待機を取り消さない。確定処理の不変条件違反は実装障害として COOS の障害処理に従う。
    - 転送中に相手タスクが異常終了した場合、物理メモリ層の回復機構が送信元タスクへの再マッピングを復元する。

#### 診断出力
<!-- traceability: {META_3TierSeparation} -->

IPCのRBAC拒否、未知URI、メッセージサイズ超過、所有権違反はTier 1の[`printk.md`](docs/components/tier1_core/printk.md)へ直接出力する。IPCルータはTier 2ロギングAPIを参照せず、拒否・アサーションの処理をロガーの稼働状態に依存させない。

#### IPC 要求・応答ルーティング & 所有権移譲プロトコル（責務シーケンス図）
<!-- traceability: {OwnershipTransfer} {IPC_ZeroCopy} {URIAbstraction} {SingleWaiterChannel} {PreflightOwnershipPreserve} -->
共有メモリのRevoke/Grantと送信元TCBの`sender_id`刻印は、CSPチャネルがSchedulerへ委譲する転送スタンパの責務である。IPC Router は URI 探索、RBAC、チャネル選択と取引の受理判定を担当する。
Caller、IPC Router、COOS Channel、vMMIO/MemoryManager、Callee の各責務と 3 段階ルーティング（URI探索 $	o$ RBAC $	o$ CSPランデブー/権限移譲）を示す。

```mermaid
sequenceDiagram
    autonumber
    actor Caller as Caller Task
    participant Router as IPC Router
    participant Sched as COOS Scheduler
    participant Mem as MemoryManager / vMMIO
    participant Ch as COOS Channel (Destination)
    actor Callee as Callee Task

    Note over Caller,Router: [Discovery Phase] Stage 1 & 2 Preflight
    Caller->>Router: lookup(URI)
    Note over Router: Stage 1: FlatMapView O(log N) URI Lookup<br/>Stage 2: RBAC Matrix Check using Caller TCB Role
    alt Preflight Check Failed (URI not found or RBAC denied)
        Router-->>Caller: ERR_PERMISSION_DENIED / ERR_NOT_FOUND
        Note over Caller: Ownership remains SENDER_OWNS (Zero Leak)
    else Preflight Check Passed
        Router-->>Caller: Channel Object (Pre-authorized)

        Note over Caller,Mem: [Transfer Phase] Stage 3 Hot Path via Channel Object
        Caller->>Router: send(Channel, msg_block, [shm_id])
        Ch->>Sched: invoke sender_stamper(msg, current TCB task_id)
        Sched->>Router: stamp sender_id and enter IN_FLIGHT
        opt Bulk Shared Memory Transfer
            Sched->>Mem: Revoke message and resource SHM
            Mem->>Mem: Unmap Caller PTE & Flush TLB (TRAP_UNREGISTERED_PAGE)
        end
        Router->>Ch: channel_send(msg_block)
        Ch->>Callee: Synchronous CSP Rendezvous (Direct Handoff to Callee receive())
        opt Bulk Shared Memory Transfer
        Sched->>Mem: Grant SHM to Callee
        Mem->>Mem: Map Callee PTE
        end
        Ch->>Callee: Grant access (msg.ownership = RECEIVER_OWNS)
        Note over Callee: Callee reads parameters safely via FlatMapView
        Callee->>Callee: Set response_code and optionally append response KV
        Callee->>Ch: reply(same msg)
        Ch->>Caller: Response rendezvous / wake exact sender TCB
        Ch->>Sched: invoke reply_stamper and move under Sender TCB
        Sched->>Mem: Revoke Callee SHM and Grant to Caller
        Note over Caller: Sender resumes with SENDER_OWNS and response_code
    end
```

#### IPC ルータの検証範囲
<!-- traceability: {IPC_ZeroCopy} {URIAbstraction} {RoleBasedAccessControl} {OwnershipTransfer} -->
[ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts) は URI とロールの照合、チャネルの逆引き、送受信時の権限移譲を実行する。受信登録の解除順序は [ipc_router_test_spec.md](docs/qa/tier1_interface/ipc_router_test_spec.md) §3 の手順で検査する。

所有権移譲プロトコルの二重所有不在は、[`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) により変異検査付き形式モデルとして検証される。相手が到達しない待機は継続できるため、無条件の有限解決性は保証しない。トポロジの非循環チャネル依存規律は設計レビューで確認する。機械的な閉路検査や、非循環だけを根拠とする応答完了の保証は行わない。

### 4.1.1 名前解決パイプラインとアクセス制御フロー
<!-- traceability: {META_AccessDictionary} {META_FlatMapIndexed} {RoleBasedAccessControl} -->

IPC ルータの名前解決は、URI からサービスディスクリプタ（チャネルIDと権限情報）を導出するクリティカルパスである。以下の 3 段階パイプラインで実現される。

```mermaid
flowchart TD
    Client["<<block>> Client Task<br/>─ Discovery: lookup(URI)"]

    Lookup["<b>Stage 1: URI Lookup</b><br/>─ Input: URI string view<br/>─ Query: flat_map_view<br/>─ Output: registry_entry (target_role)"]

    ACCheck["<b>Stage 2: Access Control</b><br/>─ Input: TCB current_task.role, target_role<br/>─ Query: role_matrix[sender][target]<br/>─ Output: permission (allow or deny)"]

    ChGrant["<b>Stage 3: Channel Grant</b><br/>─ Resolve dedicated CSP Channel object<br/>─ Output: Channel Object"]

    Error1["<b>Error: Not Found</b><br/>─ URI unregistered<br/>─ Return: ERR_NOT_FOUND"]

    Error2["<b>Error: Access Denied</b><br/>─ Role matrix DENY<br/>─ Return: ERR_PERMISSION_DENIED"]

    Transfer["<<block>> Transfer Hot Path<br/>─ send(Channel, msg)<br/>─ Ownership: Revoke/Rendezvous/Grant"]

    Client --> Lookup
    Lookup -->|found| ACCheck
    Lookup -->|not found| Error1
    ACCheck -->|allow| ChGrant
    ACCheck -->|deny| Error2
    ChGrant --> Transfer

    style Lookup fill:#e3f2fd,stroke:#1976d2,stroke-width:2px
    style ACCheck fill:#f3e5f5,stroke:#7b1fa2,stroke-width:2px
    style ChGrant fill:#e8f5e9,stroke:#388e3c,stroke-width:2px
    style Transfer fill:#fff3e0,stroke:#f57c00,stroke-width:2px
    style Error1 fill:#ffebee,stroke:#c62828,stroke-width:2px
    style Error2 fill:#ffebee,stroke:#c62828,stroke-width:2px
```

**各ステージの詳細:**

| ステージ | 処理 | 複雑度 | 制約 |
| :--- | :--- | :--- | :--- |
| **Stage 1: URI Lookup** | `fireball::flat_map_view` による二分探索 | O(log N) | N = サービス数（通常 ≤ 16）。動的確保なし。 |
| **Stage 2: Access Control** | TCB から取得した送信元ロールと宛先ロール（`target_role`）のマトリックス参照 `role_matrix[tcb_role][target_role]` | O(1) | 事前計算済みの2次元配列による静的検査。引数による自己申告ロールは完全排除（偽装防止）。 |
| **Stage 3: Channel Grant** | `service_handle` に対応する宛先専用 CSP チャネルオブジェクトを返却 | O(1) | RBACはロールの組、宛先インスタンスはURIのサービスハンドルで確定する。送信側はこれを保持して直接 `send(channel, msg)` を実行。 |

#### ロール間通信許可マトリクス (FB_CONF_ROUTER_ROLE_MATRIX)
<!-- traceability: {RoleBasedAccessControl} {META_ConfigurableSystem} {URIAbstraction} -->

本表をロール間通信許可の正本とする。全DENYの行・列も省略せず、各ロールの権限を明示する。ビルド時構成 `FB_CONF_ROUTER_ROLE_MATRIX` への反映は [`system_config.md`](docs/components/tier1_core/system_config.md) を参照する。HAL Roleはデバイス種別（`HAL_UART`, `HAL_STDOUT`, `HAL_GPIO`, `HAL_TIMER`, `HAL_I2C`, `HAL_SPI`）だけを表し、同種インスタンスはURIのインスタンスIDとサービスハンドルで区別する。

| 送信元ロール (Sender) \ 送信先ロール (Target) | RUNTIME | CORE_SERVICE | HAL_UART | HAL_STDOUT | HAL_GPIO | HAL_TIMER | HAL_I2C | HAL_SPI | DEBUGGER |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **RUNTIME** | DENY | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | DENY |
| **CORE_SERVICE** | DENY | DENY | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | DENY |
| **HAL_UART** | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY |
| **HAL_STDOUT** | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY |
| **HAL_GPIO** | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY |
| **HAL_TIMER** | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY |
| **HAL_I2C** | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY |
| **HAL_SPI** | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY | DENY |
| **DEBUGGER** | DENY | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | ALLOW | DENY |

**全 DENY 行・列の意味**:
- **HAL_* の全6ロール行が全 DENY**: HAL は通信グラフの葉であり、自発的な送信を一切行わない。デバイス側の事象は ISR による割り込み通知（`{GLOBAL_InterruptWakeup}`）として上位へ伝わり、IPC の送信としては表現されない。同種インスタンスの区別はURIとサービスハンドルで行い、Roleをインスタンスごとに増やさない。
- **RUNTIME 列が全 DENY**: RUNTIME（ゲスト実行をホストするランタイムタスク。ゲスト自身のコードが直接 IPC に触れるわけではない）を宛先とする IPC は存在しない。RUNTIME への応答は、RUNTIME 自身が発した要求に対する返信としてのみ返る。
- **DEBUGGER 列が全 DENY**: DEBUGGER 自身を宛先とする IPC 送信経路は存在しない（デバッガタスクへの通知は RSP トランスポート経由であり、本ルータの管轄外）。

※ 送信許可（ALLOW）の関係から構築される通信有向グラフは非循環（DAG）である。対象エッジは RUNTIME, CORE_SERVICE, DEBUGGER から各宛先への通信である。この構造により、循環通信待機（Circular Wait）によるデッドロックがトポロジ層で原理的に排除される。

### 4.2 状態遷移図 (SysML SMD: IPC Router ルーティングフロー)
<!-- traceability: {META_AccessDictionary} {META_FlatMapIndexed} {OwnershipTransfer} {IPC_ZeroCopy} -->

IPC ルータの各ルーティング操作における状態遷移を以下に示す。

```mermaid
stateDiagram-v2
    [*] --> Idle

    %% Main service flow
    Idle --> ServiceLookup: lookup(uri) / flat_map search
    Idle --> MessageRouting: route_message(channel, msg)

    %% Service Lookup branch
    ServiceLookup --> PermissionCheck: [uri found]
    ServiceLookup --> ServiceNotFound: [uri not found]

    %% Permission Check branch
    PermissionCheck --> MessageRouting: [access allowed]
    PermissionCheck --> PermissionDenied: [access denied]

    %% Request ownership transfer
    MessageRouting --> Idle: err-busy / preserve both requests
    MessageRouting --> RequestRevoke: edge acquired
    RequestRevoke --> RequestRendezvous: mark In-flight
    RequestRendezvous --> RequestGrant: receiver arrived
    RequestGrant --> Response: receiver owns request

    %% Response ownership transfer returns the same message to its sender
    Response --> ResponseRevoke: reply same message
    ResponseRevoke --> ResponseRendezvous: mark In-flight
    ResponseRendezvous --> ResponseGrant: recorded sender arrives
    ResponseGrant --> Complete: grant to sender
    Complete --> Idle: done

    %% Error handling → Idle
    ServiceNotFound --> Idle: error reported
    PermissionDenied --> Idle: error reported
```

**ルーティング状態の説明:**

| 状態 | 説明 | 主要アクション |
| :--- | :--- | :--- |
| **Idle** | 初期待機状態 | - |
| **Service Lookup** | URI文字列をレジストリで検索 | `fireball::flat_map_view` による $O(\log N)$ 二分探索 |
| **Permission Check** | 送信側ロールと受信側ロールのマトリックスで許可判定 | ロールマトリックス参照 |
| **Message Routing** | 送信メッセージの転送処理 | 宛先専用 CSP チャネルへのディスパッチ |
| **Ownership Transfer** | ゼロコピー CSP の要求・応答所有権移譲フロー | 要求 Revoke → Rendezvous → Grant、応答 Revoke → Rendezvous → Grant |
| **Request Revoke / Response Revoke** | 要求では送信側、応答では受信側の権限を無効化し、In-flight 状態へ遷移 | リソースロック設定（要求または応答の再送は不可） |
| **Request Rendezvous / Response Rendezvous** | バッファなし同期ハンドオフ。相手が既に待機していれば即座に、いなければ協調スケジューラ上でブロックして待つ | 要求は受信側、応答は記録済み送信元TCBとの1対1ハンドオフ |
| **Request Grant / Response Grant** | 要求では受信側、応答では送信側へリソースの権限を付与 | 所有権ハンドシェイク完了 |
| **Response** | 受信側が応答コードと必要な追加KVを設定して同じメッセージを返す | 送信元TCBの応答待ちを解除 |
| **Complete** | 応答を送信側が取得 | 次の要求を開始可能 |
| **Service Not Found** | 指定 URI が未登録 | エラー応答を呼び出し側に返却 |
| **Permission Denied** | 送信側ロールと受信側ロールの組がロールマトリックスで拒否 | エラー応答（`ERR_PERMISSION_DENIED`）を呼び出し側に返却 |

### 4.2.1 所有権移譲状態機械 (Ownership Transfer State Machine)
<!-- traceability: {OwnershipTransfer} {IPC_ZeroCopy} -->

メッセージの所有権は、送信側 → 受信側 → 送信側という要求・応答の往復で遷移する。以下の状態機械は、所有権の状態を形式的に定義する。

```mermaid
stateDiagram-v2
    [*] --> Uninitialized

    Uninitialized --> SenderOwned: create_message() / sender allocates

    SenderOwned --> SenderOwned: err-busy
    SenderOwned --> RevokePhase: send(msg) / edge acquired

    RevokePhase --> InFlight: revoke_sender_access / mark in-flight

    InFlight --> RendezvousWait: no peer waiting yet / block on CSP channel
    RendezvousWait --> GrantPhase: peer arrives / handoff completes
    InFlight --> GrantPhase: peer already waiting / immediate handoff

    GrantPhase --> ReceiverOwned: grant_receiver_access / ownership transfer complete
    ReceiverOwned --> ResponsePhase: set response_code / optional append
    ResponsePhase --> ResponseWait: sender not waiting yet / keep transaction
    ResponsePhase --> SenderGrantPhase: sender waits / response handoff
    ResponseWait --> SenderGrantPhase: wake exact sender TCB
    SenderGrantPhase --> SenderOwned: grant_sender_access / sender unblocked

    SenderOwned --> [*]: sender_drop / cleanup
```

**所有権状態の説明:**

| 状態 (State) | 所有者 (Owner) | アクセス権 | リソース状態 | 説明（共有メモリ連携含む） |
| :--- | :--- | :--- | :--- | :--- |
| **SenderOwned** (`SENDER_OWNS`) | Sender | Full (R/W) | 安定 | 送信側が完全な制御を持つ。SHM: 送信元 PTE map 済み |
| **RevokePhase** | (移譲中) | Sender ロック中 | 遷移中 | 所有権を剥奪（Revoke）中。この時点で送信は完了確約（committed）となる。SHM: IPC Revoke 実行中 |
| **InFlight** (`IN_FLIGHT`) | (移譲中) | いずれもアクセス禁止 | 仲介中 | 値は送信側の待機フレームに保持し、チャネルは待機者を管理する。SHM: 送信元PTE登録と対応するvMMIOキャッシュを無効化済み |
| **RendezvousWait** | (移譲中) | In-flight 継続 | 協調ブロック中 | 相手側タスクがまだ到達しておらず、協調スケジューラ上でブロック中。タイムアウトや失敗はなく、相手の到達を待つのみ |
| **GrantPhase** | (移譲中) | Receiver 取得中 | 遷移中 | 受信側にアクセス権を付与中。SHM: 所有権変更通知で旧 PTE を unmap、Grant で受信側 PTE を map |
| **ReceiverOwned** (`RECEIVER_OWNS`) | Receiver | Full (R/W) | 安定 | 受信側が完全な制御を持つ。SHM: 受信側で `claim(shared_block)` 完了。応答コード設定と追加KV書込みが可能 |
| **ResponsePhase** | Receiver | 送信側アクセス禁止 | 遷移中 | `response_code` を設定し、同じメッセージを応答チャネルへ返す準備を行う |
| **ResponseWait** | (移譲中) | 双方アクセス禁止 | 応答待ち | 応答側と元の送信側のランデブーを待つ。値は応答側の待機フレームに保持する。チャネルへ応答値を蓄積しない |
| **SenderGrantPhase** | (移譲中) | 遷移中 | 遷移中 | 応答メッセージと共有メモリを送信元へ再付与する |

### 4.3 メッセージライフサイクルと所有権管理 (SysML Parametric Diagram 相当)

メッセージが IPC ルータを通じて送信されてから受信されるまでの各段階と、所有権の状態遷移を以下の表で定義する。

| フェーズ | メッセージ状態 | 所有権 (Ownership) | 送信側タスク | 受信側タスク | リソース保護（SHM連動） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **初期** | 送信側で生成 | 送信側所有 (`SENDER_OWNS`) | RUNNING | BLOCKED/READY | 送信側 PTE map 済み |
| **Revoke** | チャネルへ到達、送信確約 | 移譲中 (`IN_FLIGHT`) へ遷移 | **アクセス権剥奪（送信ロック）** | 待機中または未到達 | IPC Revoke 連動、送信元 PTE unmap ＆ TLB フラッシュ |
| **Rendezvous** | 相手の到達を待機（即座または協調ブロック） | 移譲中 (`IN_FLIGHT`) 継続 | **送信ロック継続** | 到達済みなら即完了、未到達ならブロック中 | 単一スロットのハンドオフ管理（キューなし、両者アクセス禁止・unmap遮断） |
| **Grant（要求）** | ランデブー成立 | 受信側へ移譲 (`RECEIVER_OWNS`) | **応答待ちでブロック** | **所有権付与（受信完了）** | 所有権変更通知で旧 PTE を無効化、Grant で受信側 PTE を map |
| **Response** | 受信側が処理し応答コード・追加KVを設定 | 移譲中 (`IN_FLIGHT`) | **応答受信を待機** | **送信元の受信待機までサスペンド** | 受信側の Revoke 後、応答ランデブー成立で送信元へGrant |
| **Grant（応答）** | 同一メッセージを返却 | 送信側へ移譲 (`SENDER_OWNS`) | **応答取得、再開** | **応答済み** | Grant で送信元 PTE を map |

**注記:**
- **In-flight 状態**: 要求または応答がチャネル上でランデブー成立待ちの状態で、送受信側は操作できない状態。ダングリング参照を防止。
- **所有権移譲とゼロコピー (`IPC_ZeroCopy`)**: 要求の受理から正常返信の完了まで同じメッセージ本体ブロックを使う。受信者がその実体に応答コードと必要な KV を書き、記録された送信者に返す。内容が等しい別の割当てへの差し替えは返信前に拒否する。要求・応答の転送中はどちらも読み書きできない。取消しは GOTCHA-IPC-02 に従う。
- **値と借用**: 所有者は KV の値を手元に複製できる。直接参照は取得時の貸与に限り有効で、返信後に同じ所有者へ戻っても以前の参照は復活しない。ハンドルの数値を複製しても利用権限は増えない。
- **キューが存在しないことの帰結**: 本 API はバッファなし同期ランデブーである。応答も要求と一対一であり、応答キューは存在しない。受信側が応答しない場合、送信側は応答待ちでブロックし続ける。タイムアウトや強制解除は上位レイヤの責務である。

### 4.3.1 二分探索による O(log N) 低遅延ルックアップ
<!-- traceability: {META_AccessDictionary} {META_FlatMapIndexed} -->
* **サービス検索**: TS の [ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts) も構成時に複製・整列した URI を直接二分探索する。[system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) の整数索引の測定に文字列比較の時間は含まれない。
* **メッセージ内検索**: メッセージ引数は、キー値を昇順にソートした固定長配列として実装する。受信側でのパラメータ探索に $O(\log N)$ の二分探索を適用し、ゼロコスト抽象化を保証する。

### 4.3.2 CSP Handoff の協調復帰条件

CSP Handoff の連鎖を協調境界で制限するため、以下のガード条件を適用する。
1. **最大連続ハンドオフ回数の制限**: 連続実行権移譲が `FB_CONF_MAX_CONSECUTIVE_HANDOFFS` 回に達した場合、自タスクを READY キュー末尾へ yield させる。スケジューラによるラウンドロビン巡回をトリガーする。
2. **再スケジュール要求の観測**: COOSの保留中の再スケジュール世代を協調境界で観測する。対象タスクの世代観測とREADYキュー巡回はCOOSの契約に従う。

時間ベースのタイムスライスは設けない。yieldしないタスクを含む公平性や実時間応答上限は保証しない。

### 4.4 内部シーケンス図
<!-- traceability: {META_AccessDictionary} {META_FlatMapIndexed} {OwnershipTransfer} {IPC_ZeroCopy} -->

#### サービス検索と接続フロー
<!-- traceability: {META_AccessDictionary} {RoleBasedAccessControl} {IPCRouter} -->
```mermaid
sequenceDiagram
    participant C as Client Task
    participant R as IPCRouter
    participant Reg as Registry
    participant Ch as CSP Channel

    C->>R: lookup("fireball://hal/uart/0")
    R->>Reg: search(uri)
    Reg-->>R: entry(target_role)
    Note over R: Check Permission using Client TCB Role
    alt Allowed
        R-->>C: Channel Object
        C->>R: send(Channel, msg)
    else Denied
        R-->>C: ERR_PERMISSION_DENIED
    end
```

#### 所有権移譲フロー (Zero-Copy CSP Handoff)
```mermaid
sequenceDiagram
    participant Tx as <<block>> Sender Task
    participant R as <<block>> IPC Router
    participant S as <<block>> COOS Scheduler
    participant Ch as <<block>> CSP Channel (edge)
    participant Rx as <<block>> Receiver Task

    activate Tx
    Tx->>R: send(Channel, msg) with resource ownership
    activate R

    Note over S: [Revoke Phase]
    Ch->>S: sender_stamper(msg, current TCB task_id)
    S->>S: Stamp sender_id and mark message "In-flight"
    S->>S: Revoke message/resource SHM from sender TCB

    Note over R: [Rendezvous Phase]
    R->>Ch: channel_send(msg)
    activate Ch
    alt Receiver already waiting
        Ch-->>R: handoff completes immediately
    else No receiver yet
        Ch-->>Tx: suspend sender task (cooperative block)
        Note over Tx: Sender task yields,<br/>scheduler runs other tasks
    end
    deactivate Ch

    deactivate R
    deactivate Tx

    Note over Rx: [Receiver arrives]
    activate Rx
    Rx->>R: receive() across all authorized channels
    activate R
    R->>Ch: channel_recv()
    activate Ch
    Ch-->>R: return msg (rendezvous completes,<br/>sender task resumed if it was blocked)
    deactivate Ch

    Note over S: [Grant Phase]
    S->>S: Move payload under receiver TCB
    S->>Rx: Grant ownership to receiver (RECEIVER_OWNS)
    deactivate R

    Rx-->>Rx: Use resource (now owned)
    deactivate Rx
```

**フロー説明:**
1. **Request Revoke**: URI検索・RBAC・サイズチェックと宛先チャネルの確保を終えた後の `channel_send` で、COOS Schedulerのsender stamperが現在実行中の送信元TCBの`task_id`を`sender_id`へ設定し、メッセージSHMと埋込みリソースSHMを`IN_FLIGHT`へ移す。IPC Routerは所有権を直接変更しない。要求が確定した後、送信側は応答取得まで完了しない。
2. **Rendezvous**: 宛先インスタンス専用の CSP チャネル上でバッファなしの同期ハンドオフを試みる。受信側タスクが既に待機していれば即座に完了し、まだ到達していなければ送信側タスクは協調スケジューラ上でブロックし、受信側が到達した瞬間にランデブーが成立する。メッセージはバッファに滞留しない——値を保持するのは「相手が既に待っているか」という 1 ビットの状態のみである。
3. **Request Grant**: ランデブーが成立した瞬間に、COOS Schedulerが受信先TCBの実行コンテキストでメッセージSHMを`grant_shared`/`claim`し、埋込みリソースSHMをGrantする。受信側はメッセージを処理し、`response_code`を設定する。
4. **Response Revoke / Grant**: 受信側の`reply`でCOOS Schedulerのreply stamperが受信側SHMを`IN_FLIGHT`へ移し、記録済みの`sender_id`のTCBの実行コンテキストでSHMをGrantする。SchedulerはそのTCBだけを起床し、応答完了後に送信側が`SENDER_OWNS`を取得する。

## 5. インターフェース定義

### 5.1 公開API
外部から利用可能なオブジェクト指向APIを定義する。

#### サービス検索（lookup_service）
<!-- traceability: {IPC_HandleBased} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 指定されたURIに対応する認可済み物理チャネル番号を取得する。呼び出し元の権限チェックはスケジューラの TCB（`current_task.role`）から確定取得して行う（自己申告ロールの偽装を完全排除）。 |
| シグネチャ | `lookup-service: func(uri: string) -> result<u32, ipc-status>` |
| 引数 | `uri`: 検索対象のサービスURI |
| 戻り値 | 成功時は物理チャネル番号、失敗時は `ipc-status` |
| エラー時の挙動 | 未構成または管理対象が未公開の場合は `err-not-found` を、権限がない場合は `err-permission-denied` を通知する。 |
| 補足 | 番号はキャッシュできる。送信ごとに公開状態と現在の TCB のロールを再確認する。 |

#### メッセージルーティング（route_message）
<!-- traceability: {OwnershipTransfer} {IPC_ZeroCopy} {CSP_Handoff} -->

送信者と受信者がホストかゲストかによらず、[ipc_router_contract.wit](docs/components/tier1_interface/wit/ipc_router_contract.wit) の同じ `ipc-message` を使う。宛先表に個別の要求形式を持たせない。キーの意味、必須項目、未知のキーの扱いはサービスが決める。ルータは構造と権限の検査だけを担当し、特定の識別キーを長さやデータのために予約しない。

`RESOURCE` の各値は管理側の貸与記録を引くためのハンドルである。各ハンドルが指す [system_memory.md](docs/components/tier1_interface/system_memory.md) §4.1.2 のブロック全体を移譲する。KV の使用件数や転送するデータ長で移譲範囲を縮めない。送信者は実行中の TCB から確定し、現貸与の有効性と移譲権限、同じ貸与の重複がないことを全件確認してから最初の Revoke を行う。通常値は同じ数値でも貸与を発生させない。Grant でハンドルが変わる場合は対応する RESOURCE 値に反映してから受信側に公開する。

**COOS の CSP チャネルと同一の機構**: 本 API は COOS が定めるバッファなし同期ランデブーそのものである。各宛先に一つの CSP チャネルを持つ。値を保持するバッファが存在しないため、キュー満杯状態は原理的に発生しない。送信ホットパスから URI 探索を排除し、認可済み `Channel` オブジェクトを直接操作する。

割り込み時の再スケジュール要求が保留されている場合、IPCルータはCOOSの要求世代を参照して直接ハンドオフを制限する。ランデブー成立に必要な一回の直接ハンドオフだけを許可し、遷移先タスクが世代を観測した後は追加のハンドオフ連鎖を行わず、協調スケジューラへ制御を戻す。所有権の要求 `Sender → In-flight → Receiver` と応答 `Receiver → In-flight → Sender` の遷移はこの制限によって変更しない。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 事前認可された `Channel` オブジェクト上で要求を送信し、返信または取消しの結果が確定するまで送信側をブロックする。応答は受信側が同じメッセージへ応答コードを設定し、エコーまたは追加KV付きで返す。送信のたびに呼び出し元 TCB ロールと宛先ロールの組を権限表で検証する。 |
| シグネチャ | `route-message(channel: u32, message: ipc-message) -> result<ipc-message, ipc-status>`（C++ 実装は検証済み `channel` をラップした `Channel` を用いてよい） |
| 引数 | `channel`: 認可済み物理チャネル番号<br>`message`: 型付き KV を格納した送信メッセージ（`ipc-message`） |
| 戻り値 | 正常返信時は応答コードと応答データを含む同一 `ipc-message` を返す。GOTCHA-IPC-02 の取消しは `err-cancelled`、所有権返還後の旧写像の復元失敗は `err-recovery-failed` を返す。KV ペア数が §3.3 の固定上限を超えている場合、またはシステム全体の共有ブロック枠 `FB_CONF_MAX_SHM_BLOCKS` が枯渇している場合は `err-message-too-large`、ロール不一致の場合は `err-permission-denied` を返す。 |
| エラー時の挙動 | 使用中は `err-busy` を返す。サイズ超過・共有ブロック枠不足・権限不足・使用中の拒否は Revoke 前に確定し、送信側が所有権を保持する。Revoke 後の相手の未到達は待機を継続する。配送先確定後の受信者終了は GOTCHA-IPC-02 に従う。 |

#### メッセージ応答（reply_message）
<!-- traceability: {OwnershipTransfer} {IPC_ZeroCopy} {CSP_Handoff} -->

受信側はメッセージを処理した後、`response_code` を pending 以外へ設定して `reply_message` を呼ぶ。要求メッセージを変更しなければエコー応答になり、追加KVを書き込めば追加データ付き応答になる。応答は要求を保持している送信元 TCBだけへ渡される。送信元が応答受信を待機していない場合、応答側は値を自身の送信フレームに保持してサスペンドする。チャネルに応答値を蓄積して先に復帰してはならない。所有権移譲は応答ランデブーで成立する。成立後のCPU実行順序はCOOSに従い、クライアントの実行完了を追加の条件にしない。

| 項目 | 内容 |
| :--- | :--- |
| シグネチャ | `reply-message(message: ipc-message) -> ipc-status`（C++/TS のラッパーは応答コード `response_code` と追加 KV 列を受け取る併用形式をとってよい） |
| 前提条件 | 呼び出し元が実行中の受信側 TCB であり、`RECEIVER_OWNS` かつ `response_code != 0xffffffff` であること |
| 戻り値 / エラー | 正常時は成功を返し、送信元の未到達取引へ応答を完了する。実行中タスク不在時は `err-permission-denied`、`response_code == 0xffffffff`・対象取引不一致・KV バッチ不正時は `err-invalid-response`、追加後の KV 件数が上限超なら `err-message-too-large`、貸与世代や返信内 `RESOURCE` 所有権不一致時は `err-invalid-ownership` を返す（`ipc.ts`）。 |
| 事後条件 | 形式モデル上は `IN_FLIGHT`（`replyFlight`）を経由して元の送信元 TCB へ戻る（COOS/TS の同期ランデブー `replyCommit` では同一協調ステップ内で所有権返還と送信側再開準備を確定する）。同一宛先のチャネル上の新規要求は応答完了後にだけ許可される。 |

#### メッセージ受信（receive_message）
<!-- traceability: {OwnershipTransfer} {IPC_ZeroCopy} {CSP_Handoff} {SelectDetach} -->
<!-- obligation: {"source":"SelectDetach","relation":"preserves","target":"receive-message","scope":"one-channel-receiver-first","property":"select_detaches_receiver","tests":["TEST-IPCR-17","TEST-IPCR-18","TEST-COOS-12"]} -->

**受信選択（select）** では担当実体のチャネル一つで待ち、最初に受理した要求の送信元を選ぶ。
IPC ルータは COOS の現在の TCB に結び付いた担当先から静的な宛先表を引き、チャネルを確定する。担当先と構成済みロールの整合を確認する。ロールの一致やチャネル番号の所持だけでは受信権限を得られない。未割当て、失効、担当先の不一致は待機登録や要求の取得に先立って `err-permission-denied` とし、待機中の送信者と要求の所有権を保つ。ゲストが受信する場合も管理側が起動時に担当先を指定し、ゲストから受信先を指定する引数は設けない。

[IpcChannel.lean](experiments/lean4/Fireball/Tier1/Interface/IpcChannel.lean) の `IpcChannel.receive_requires_binding` と `receive_waiting_iff` は、現在の TCB の割当てと宛先ごとの稼働実体を管理側から得る前提で、静的な送信先探索と受信成立を結ぶ。
待機登録、競合、起床前の解除は COOS の受信選択（[`os_coos.md`](docs/components/tier1_core/os_coos.md)） に従う。選択で確定した経路は返信または取消しまで保持する。

受信者が未返信の要求を所有したまま再度受信を呼ぶのはプログラムの契約違反とする。受信待ちを登録する前に検出し、受信者の障害として扱う。元の取引は検出時点では維持し、受信者の終了処理で GOTCHA-IPC-02 に従って取り消す。返信の事前検査が失敗した場合も未返信のままである。許可された下位サービスへの送信は引き続き可能とする。[IpcChannel.lean](experiments/lean4/Fireball/Tier1/Interface/IpcChannel.lean) の `IpcChannel.receive_before_reply_faults` が再受信時の障害と終了時の取消しを示す。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 担当する実体のチャネル（TS 参照実装では任意引数 `channel` で絞込み可）で送信待ちの一件を受け取る。空なら協調スケジューラで待機登録し、許可された送信者とランデブーする。 |
| シグネチャ | `receive-message() -> result<ipc-message, ipc-status>` |
| 引数 | なし（担当実体からチャネルを確定。TS ラッパー `receiveMessage(channel?)` はロール内の対象チャネル指定を許容） |
| 戻り値 | 成功時は受信した `ipc-message`（所有権は呼び出し元に移譲済み）。事前検査失敗時は `err-permission-denied` を返す。送信待ち不在で TS 非ブロッキング境界が待機登録のみ行って制御を返す場合は `err-not-found` を返す（コルーチン待機経路では相手到着時に再開）。 |
| エラー時の挙動 | `err-permission-denied` はチャネル選択・待機登録より前段の静的チェックであり、稼働実体との結合を確認できない場合は待機登録もブロックも行わない。 |

### 5.2 URI/IPCインターフェース

- **URI形式**: 命名規約として `fireball://<subsystem_id>/<stream>/<instance_id>` を推奨する（名前解決自体は任意の文字列の完全一致比較であり、フォーマット検査を必須としない）。
- **メッセージ形式**: `fireball::flat_map_view` を用いた、§3.3 の固定長配列による型安全なKey-Value構造。定数や識別キーの型安全なパッキングをサポートし、動的なアロケーションを行うことなく動作する。

### 5.3 サービスファサード

IPCのプリミティブ性を隠蔽し、依存性の逆転 (IoC) を実現するため、サービスの利用側（内側の層）がファサードクラスを定義する。ファサードの各メソッドは、KVマップへの生のパッキングやアンパッキングを外部に露出しない。引数や戻り値の型をシグネチャとして静的に固定した型安全なメソッドとして提供する。内部変換は型安全な Key-Value 構造を利用する。呼び出し側は `kv_pair` の型スコープやビットフラグを直接扱わない。

## 6. 制約達成の方策

### 6.1 性能制約と方策

- **目標**: サービス検索のレイテンシを最小化する。
- **方策**: ソート済み配列の二分探索を採用する。

### 6.2 メモリ制約と方策
<!-- traceability: {GLOBAL_StaticScalability} -->
- **目標**: レジストリ管理によるメモリ断片化を防止する。
- **方策**: 固定容量の静的ストレージを使用し、最大サービス数をコンパイル時に固定する。

### 6.3 安全性制約と方策
<!-- traceability: {RoleBasedAccessControl} {OwnershipTransfer} -->
- **目標**: 不正なタスク間通信を防止する。
- **方策**: ロールベースの認可と、厳密な所有権管理により、データ競合と不正アクセスを排除する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件

<!-- traceability: {IPC_ZeroCopy} {RoleBasedAccessControl} -->

| 不変条件 | 説明 | 検証方法 |
| :--- | :--- | :--- |
| **所有権単調性** | 要求は Sender → In-flight → Receiver、応答は Receiver → In-flight → Sender の順に移譲され、二重所有が発生しないこと。`{OwnershipTransfer}` | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) CTL 安全性検証 (`AG(Not(sender_owns & receiver_owns))` ➔ True) |
| **デッドロック不在** | クライアント・サーバ規律（非循環チャネル依存）により、Send/Recv の循環待ちデッドロックが発生しないこと。`RoleBasedAccessControl` | 設計レビュー（自動の機械的閉路検査ツールは無し） |
| **要求・応答待機の安全性** | 相手が未到達なら送信側は要求In-flightで待機し、受信後は応答コード設定と応答ハンドオフが完了するまで送信側をブロックする。相手タスクの到達・有限時間内の応答はCSP単独では保証しない。 | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) で要求待機・応答待機の自己ループを含めて検査。無条件の有限応答時間は証明しない |
| **単一待機者制約** | 1 本の CSP チャネルは同時に高々 1 つの送信待機または受信待機しか保持しない（キューではない）こと。 | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) 不変式検証（二重待機の禁止） {SingleWaiterChannel} <!-- definition: {SingleWaiterChannel} --> |

### 7.2 検証対象のプロパティ

| 検証対象 | モデル・Lean 4 範囲（前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **往復時の実体・所有者維持** | [IpcMessage.lean](experiments/lean4/Fireball/Tier1/Interface/IpcMessage.lean) の `preserve_identity`、`reject_substitute`、`round_trip`、`snapshot_after_reply`、`exclusive`、`in_flight_inaccessible`。キー一意性と受付認証を前提に、正常往復（`caller → requestFlight → handling → replyFlight → returned`）で同一割当てと排他的所有権を保つことを証明（別実体返却の変異検出 `reply_returns_same_message` は [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) CTL で検証） | [ipc_router_test_spec.md](docs/qa/tier1_interface/ipc_router_test_spec.md) および [ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts) で実コピー回数と同期返却を確認 |
| **チャネル 1 件台帳・競合保護** | [IpcChannel.lean](experiments/lean4/Fireball/Tier1/Interface/IpcChannel.lean) の `IpcChannel.safe`、`accepted_only_when_idle`、`shared_busy`、`select_first`、`busy_preserves`、`receive_requires_binding`、`receive_waiting_iff`、`receive_before_reply_faults`、`deliverShm`、`finishShm`。初期台帳 `xs.length ≤ 1` のもとで未完了取引高々 1 件、先着受理・後続競合拒否、未返信再受信障害を証明 | `FORMAL-IPCR-14`、`TEST-IPCR-17`、`TEST-IPCR-18`、`TEST-IPCR-31`（別チャネル配送・タスク ID 再利用・刻印/写像更新）で確認 |
| **単一待機・CTL 安全性** | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) の CTL 安全性・変異検査（`double_ownership_freedom_proof`、`single_waiter_no_orphaning`、`reply_returns_same_message`、`select_detaches_receiver`、`busy_preserves_transaction` 等）。CSP チャネル単独では相手タスク到達の公平性・有界応答時間は保証しない（無条件 Liveness 対象外） | [ipc_router_test_spec.md](docs/qa/tier1_interface/ipc_router_test_spec.md) の全実行ケースで確認 |

### 7.3 検証モデル概要

**状態変数:**
```
sender_ownership: {OWNED, REVOKED, IN_FLIGHT}
receiver_ownership: {NOTOWNED, IN_FLIGHT, OWNED}
channel_slot: message | None       # 高々1件、キューではない
waiter_dir: {NONE, SEND, RECV}     # そのチャネルで待機中の方向
```

**初期状態:** sender_ownership=OWNED, receiver_ownership=NOTOWNED, channel_slot=None, waiter_dir=NONE

**遷移:** Send → Revoke → Rendezvous（相手待機中なら即時 Grant、未到達ならブロックして相手の Recv/Send 到達を待つ）→ Grant

**不変式:**
- `sender_ownership != OWNED ∨ receiver_ownership != OWNED` (二重所有不在)
- `waiter_dir != SEND ∨ waiter_dir != RECV`（同時に両方向の待機者を持たない。値は排他的な列挙のため常に真——ある瞬間のチャネルは NONE/SEND/RECV のいずれか一状態のみ）

CSP所有権移譲プロトコルの二重所有不在は [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) で変異検査する。相手未到達時の待機継続を許容し、無条件の有限解決性は検証対象にしない。

### 7.4 既知の制限

- **マルチプロセッサ同期**: 現在、シングルプロセッサを仮定。マルチコア環境ではメモリバリア追加が必要。
- **相手タスクの生存**: 受信側（または送信側）タスクが永久に到達しない場合、相手はブロックし続ける。本コンポーネントはタスクの生存監視やタイムアウトによる強制解除を提供しない——必要であれば呼び出し側の上位レイヤ（ウォッチドッグ等）が担う。
- **応答ランデブーの観測境界**: 応答側が先に到達した場合、応答側は値を自身の実行フレームに保持して受信待機を待つ。応答受信側の到達で所有権を移譲し、成立前に完了を返さない。応答受信側が先に待つ場合も、成立前後の所有権、応答コード、およびCOOS状態を直接検査する。相手の到達時刻やタスク公平性は保証しない。

## 8. 設計判断と参考実装

要求と応答の双方に、バッファなしの同期ランデブーを適用する。これはCOOSのチャネル契約を適用する決定である。応答側が相手の受信待機前に復帰する方式は採用しない。ランデブー成立後のCPU実行順序はCOOSの契約に従う。応答値の早期保存を行う現行実装は、この決定の例外として扱わない。
