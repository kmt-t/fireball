#pragma once
/** @file
 * @brief JITキャッシュの固定状態と手続きの宣言。実装はjit_runtime.cxxに置く。
 */
#include <array>
#include <limits>
#include <span>
#include <type_traits>

#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "common_code_abi.hxx"
#include "jit_chain_diagnostics.hxx"
#include "jit_internal.hxx"
#include "jit_profiler.hxx"
#include "jit_runtime_abi.hxx"
#include "profiling.hxx"

#ifndef FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY
#error "FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY is required"
#endif
#ifndef FB_CONF_JIT_CACHE_BANK_CAPACITY_BYTES
#error "FB_CONF_JIT_CACHE_BANK_CAPACITY_BYTES is required"
#endif

namespace fireball {
constexpr std::uint32_t jit_trace_header_bytes = FB_CONF_JIT_X64_TRACE_HEADER_BYTES;
constexpr auto jit_invalid_pc = std::numeric_limits<wasm_pc_t>::max();
constexpr block_index_t jit_invalid_block_index = FIREBALL_INVALID_BLOCK_INDEX;
constexpr std::uint32_t jit_cache_bank_count = 3;
constexpr std::uint32_t jit_cache_bank_entry_capacity = FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY;
constexpr std::uint32_t jit_cache_total_entry_capacity =
    jit_cache_bank_count * jit_cache_bank_entry_capacity;
constexpr std::size_t jit_compile_scratch_bytes =
    jit_trace_header_bytes + kMaxBodyBytes + kTraceBoundaryMetadataBytes;
constexpr code_offset_t jit_invalid_code_offset = std::numeric_limits<code_offset_t>::max();
static_assert(jit_cache_bank_entry_capacity > 0);
static_assert(kMaxTraceInstructions <= std::numeric_limits<jit_body_count_t>::max());
// The BasicBlock record stores a cache reference or one of the two no-trace values; the references
// must stay below the no-trace values.
static_assert(jit_cache_total_entry_capacity <= FB_NATIVE_JIT_NO_TRACE_UNOBSERVED);
static_assert(jit_compile_scratch_bytes <= FB_CONF_JIT_CACHE_BANK_CAPACITY_BYTES);

/** @brief 一つの常駐トレースを識別する8バイトのキャッシュ要素。 */
struct jit_cache_entry {
  wasm_pc_t head_pc = jit_invalid_pc;
  code_offset_t code_offset = jit_invalid_code_offset;
  /** @brief コード領域を持つ常駐要素かを返す。 */
  bool resident() const { return code_offset != jit_invalid_code_offset; }
};
static_assert(sizeof(jit_cache_entry) == 8);
/** @brief キャッシュ要素と物理バンクの非所有参照。 */
struct jit_trace_location {
  jit_cache_entry *trace_entry = nullptr;
  std::uint32_t bank_id = jit_cache_bank_count;
};
/** @brief 固定容量バンクのPC索引と単調増加する書き込み位置。 */
struct jit_cache_bank {
  std::array<jit_cache_entry, jit_cache_bank_entry_capacity> entries{};
  std::uint32_t entry_count = 0;
  std::uint32_t resident_bytes = 0;
  std::uint32_t write_offset_bytes = 0;
  std::uint32_t capacity_bytes = 0;
  std::uint32_t entry_capacity = 0;
  std::uint32_t region_offset_bytes = 0;
  /** @brief 指定PC以上の先頭要素を求める。 */
  std::uint32_t lower_bound(wasm_pc_t pc) const;
  /** @brief 完全一致する常駐要素を返し、不在ならnullptrを返す。 */
  jit_cache_entry *find_entry_by_pc(wasm_pc_t pc);
  /** @brief 固定容量内にトレースを割り当てる。容量不足はfalseを返す。 */
  bool allocate(std::span<const std::uint8_t> region, wasm_pc_t pc, code_offset_t size,
                code_offset_t &code_offset, bool sorted = true);

private:
  bool allocate_unsorted(wasm_pc_t pc, code_offset_t size, std::uint32_t allocation_size,
                         code_offset_t &code_offset);
  bool allocate_sorted(std::span<const std::uint8_t> region, wasm_pc_t pc, code_offset_t size,
                       std::uint32_t allocation_size, code_offset_t &code_offset);
};

/** @brief 計測を持たない製品構成の空の方策。 */
struct jit_no_measurements {};
template <class Measurement> struct jit_runtime_traits {
  using profile_type = typename Measurement::profile_type;
  using measurement_type = Measurement;
};
template <> struct jit_runtime_traits<void> {
  using profile_type = jit_profile;
  using measurement_type = jit_no_measurements;
};
template <class Measurement>
concept jit_measurement_policy =
    std::is_void_v<Measurement> || requires { typename Measurement::profile_type; };

/** @brief 可変の常駐コードと3世代の役割を所有する。 */
struct jit_cache_state {
  std::array<jit_cache_bank, jit_cache_bank_count> banks{};
  std::array<std::uint16_t, jit_cache_total_entry_capacity> trace_offsets{};
  std::uint32_t active_bank_id = 0, warm_bank_id = 1, oldest_bank_id = 2;
  executable_memory code_memory{};
};

/** @brief オフライン選択で確定したビルド対象ブロックのビット集合を保持する。 */
struct jit_selection_state {
  std::span<std::uint8_t> selected_blocks{};
  block_index_t block_count = 0;
};

/** @brief モジュール、キャッシュ、選択状態を結び付けるJIT実行状態。 */
template <jit_measurement_policy Measurement> struct jit_runtime final {
  using profile_type = typename jit_runtime_traits<Measurement>::profile_type;
  using measurement_type = typename jit_runtime_traits<Measurement>::measurement_type;
  [[no_unique_address]] measurement_type measurements{};
  jit_cache_state cache{};
  jit_selection_state selection{};
  fb_native_jit_provider provider{};
  const fireball_wasm_module_execution_view_native *module_view = nullptr;
  jit_wasm_block compile_block_storage{};
  /** @brief 保存領域内に固定状態を初期化する。 */
  jit_runtime() = default;
  /** @brief コード領域と自己参照を持つ実行状態の複製を禁止する。 */
  jit_runtime(const jit_runtime &) = delete;
  jit_runtime &operator=(const jit_runtime &) = delete;
  ~jit_runtime();
  std::span<std::uint8_t> code_region_span() const;
  std::span<fireball_wasm_block_execution_view_native> module_blocks_span() const;
  std::span<const fireball_wasm_function_execution_view_native> module_functions_span() const;
  const jit_wasm_block *make_compiler_block_view(block_index_t index, jit_wasm_block &output) const;
  /** @brief 先頭PCに対応するブロック索引を返す。対応するブロックがなければ無効索引を返す。 */
  block_index_t block_index_for_pc(wasm_pc_t pc) const;
  /** @brief QA計測用に製品または参照ランタイムのブロック情報を参照する。 */
  const jit_wasm_block *diagnostic_block_view(block_index_t index, jit_wasm_block &output) const;
  const jit_wasm_block *block_metadata_for_trace(const jit_trace_header &trace,
                                                 jit_wasm_block &output) const;
  /** @brief オフライン選択でビルド対象にマークされたブロックかを返す。 */
  bool is_selected_block(block_index_t block_index) const;
  /** @brief コンパイル不能なブロックを選択対象から外す。 */
  void exclude_selected_block(block_index_t block_index);
  /** @brief ロード時にコールグラフ・ループ深さ・キャッシュ予算からビルド対象を選択・マークする。 */
  void select_offline_blocks(std::span<std::uint8_t> scratch);

private:
  // Groups code-cache writes into one patch transaction. On x64, permission is
  // granted once; other targets can still switch protection at this boundary.
  // Nested writers use the enclosing transaction.
  struct patch_transaction {
    jit_runtime *runtime;
    bool began;
    /** @brief 外側のトランザクションがなければコード書き込みを開始する。 */
    explicit patch_transaction(jit_runtime *owner);
    /** @brief 自分が開始した書き込みだけを確定する。 */
    void close();
    ~patch_transaction();
    /** @brief 二重の確定を生じるトランザクションの複製を禁止する。 */
    patch_transaction(const patch_transaction &) = delete;
    patch_transaction &operator=(const patch_transaction &) = delete;
  };

  bool acquire_active_compile_buffer(const jit_wasm_block *input,
                                     std::span<std::uint8_t> &trace_output);
  block_index_t resolve_structural_successor(block_index_t idx, std::uint8_t max_frame_depth) const;
  void patch_branch_exits(jit_trace_header *header, std::span<std::uint8_t> trace_output,
                          const fireball_wasm_function_execution_view_native &source_fn,
                          block_index_t block_index) const;
  void patch_normal_exit(jit_trace_header *header, std::span<std::uint8_t> trace_output,
                         const fireball_wasm_function_execution_view_native &source_fn,
                         block_index_t block_index) const;
  jit_chain_reason classify_runtime_transition_reason(const jit_wasm_block &source,
                                                      const jit_trace_header *source_header,
                                                      block_index_t target_block_index,
                                                      wasm_pc_t target_pc);
  void record_runtime_transition_metrics(const jit_wasm_block &source, jit_chain_reason reason,
                                         wasm_pc_t target_pc);
  void allocate_in_active_or_rotate(wasm_pc_t pc, std::uint32_t bytes, code_offset_t &offset);
  void link_exit_target_block(std::span<std::uint8_t> output, jit_trace_header *header) const;
  void sync_trace_cache_references(block_index_t block_index, code_offset_t offset);

public:
  /** @brief 一候補を一度だけコンパイルし、実サイズに従ってActiveへ配置する。 */
  int compile_one_candidate(block_index_t block_index, wasm_pc_t pc);
  /** @brief 索引変更前にBasicBlockのキャッシュ参照を無効化する。 */
  void invalidate_block_cache_references();
  /** @brief trace のないBasicBlockの印を、オフライン選択結果から決め直す。 */
  void set_unreferenced_marker(block_index_t block_index);
  /** @brief JITを閉じるとき、全BasicBlockの記録をLoaderの既定値（観測なし）へ戻す。 */
  void release_block_markers();
  jit_cache_entry &cache_entry_at_reference(std::uint8_t reference);
  /** @brief 固定参照から物理バンク番号を求める。 */
  std::uint32_t bank_of_reference(std::uint8_t reference) const;
  /** @brief 常駐位置を72要素の固定参照へ変換する。 */
  std::uint8_t cache_reference(jit_trace_location location) const;
  /** @brief 有効なBasicBlock参照を常駐位置に変換する。 */
  jit_trace_location trace_location_from_reference(std::uint8_t reference_value);
  jit_trace_header *trace_header(jit_cache_entry value) const;
  /** @brief 常駐トレースの実行エントリアドレスを返す。 */
  std::uintptr_t trace_body_address(jit_cache_entry value) const;
  std::uintptr_t common_trace_entry_address() const;
  /** @brief Loaderが解決した後続PCを返す。 */
  wasm_pc_t trace_successor_pc(jit_cache_entry value) const;
  block_index_t trace_successor_block_index(jit_cache_entry value) const;
  /** @brief 静的な前方チェイニングが可能なソースかを判定する。 */
  bool can_chain_from(jit_cache_entry value) const;
  /** @brief 後続PCとフレーム境界が連結可能かを判定する。 */
  bool can_chain_to(jit_cache_entry value, jit_cache_entry target) const;
  /** @brief QA計測で実行済みトレース終端を保留する。 */
  void record_runtime_trace_exit(block_index_t source_block_index);
  /** @brief QA計測で実際に解釈器へ戻った後続辺を分類する。 */
  void record_runtime_transition(block_index_t target_block_index, wasm_pc_t target_pc);
  /** @brief QA計測で、dispatchが判定した常駐traceの入口を分類し、計数する。 */
  void record_judged_trace(block_index_t block_index, wasm_pc_t pc);
  /** @brief QA計測で常駐先へのチェイン構築判定を記録する。 */
  void record_chain_construction(jit_cache_entry source);
  /** @brief 既存の連結先を参照する。未連結ならnullptrを返す。 */
  const jit_trace_header *chain_target_header(const jit_trace_header &source) const;
  /** @brief 一バンクを破棄し、参照索引を更新する。 */
  void retire_cache_bank(std::uint32_t id);
  /** @brief Oldestを破棄し、3世代の役割を一段進める。 */
  void rotate_cache_banks();
  /** @brief コンパイル済みトレースをActiveへ設置し、連結と索引を更新する。
   *  Activeに入らないときは一度ローテーションし、それでも入らなければ契約違反として停止する。 */
  void install_trace(std::span<const std::uint8_t> blob);
  /** @brief 全世代の常駐トレースを移動せずに検索する。 */
  jit_trace_location lookup_cached_trace(block_index_t block_index, wasm_pc_t pc);
  /** @brief 全世代の常駐トレースを移動せずに検索する。 */
  jit_trace_location lookup_cached_trace(wasm_pc_t pc);
};
} // namespace fireball

namespace fireball {

/** @brief ホスト契約を確定するJITプラグインのABI手続き。 */
template <jit_measurement_policy Measurement> struct jit_provider_adapter {
  using runtime_type = jit_runtime<Measurement>;
  /** @brief すべての常駐コードと連結を破棄する。 */
  static int fb_jit_runtime_flush(runtime_type *runtime);
  /** @brief 互換入口（オフライン選択＋即コンパイル方式では処理不要）。 */
  static int fb_jit_runtime_compile(runtime_type *runtime);
  /** @brief 実行境界の履歴を処理し、必要なら候補をコンパイルする。 */
  static int finish_boundary(runtime_type *runtime, int yielded);
  /** @brief 配置されたランタイムの寿命を終了する。 */
  static void fb_jit_runtime_close(runtime_type *runtime);
  /** @brief 対象ブロックの実行履歴を記録する。 */
  static int observe_runtime_block(std::uintptr_t owner, block_index_t block_index, wasm_pc_t pc);
  /** @brief Interpreterの終了状態をJITの境界処理へ変換する。 */
  static int finish_runtime_boundary(std::uintptr_t owner, std::uint32_t status);
  /** @brief カード状態と2つのビット領域の必要サイズを返す。 */
  static std::size_t workspace_size(const fireball_wasm_module_execution_view_native *view);
  /** @brief 状態と作業領域を実行領域のアラインメントへ切り上げる。 */
  static std::size_t data_region_size(const fireball_wasm_module_execution_view_native *view);
  /** @brief ホストの実行領域アラインメントを返す。 */
  static std::size_t fb_jit_plugin_alignment();
  /** @brief ランタイム状態、作業領域、コード領域の総サイズを返す。 */
  static std::size_t
  fb_jit_plugin_required_bytes(const fireball_wasm_module_execution_view_native *view);
  /** @brief 借用領域にランタイムを構築し、コード領域と候補設定を初期化する。 */
  static runtime_type *
  fb_jit_plugin_init(std::span<std::uint8_t> region,
                     const fireball_wasm_module_execution_view_native *view,
                     std::uint32_t module_id,
                     std::span<const fireball_native_cps_handler, 2> call_handlers);
  static const fb_native_jit_provider *fb_jit_plugin_provider(runtime_type *runtime);
};
} // namespace fireball
