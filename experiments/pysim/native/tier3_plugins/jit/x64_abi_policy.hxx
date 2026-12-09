#pragma once
/** @file @brief x86-64 JIT 呼出し規約・命令エンコード定数と ABI ポリシー定義。 */
#include <array>
#include <concepts>
#include <cstdint>

#ifndef FB_CONF_JIT_ENABLE_RPN
#define FB_CONF_JIT_ENABLE_RPN 1
#endif

namespace fireball::pysim::jit {

/** @brief x86-64 ハードウェア汎用・XMM レジスタ番号および命令オペコード定数。 */
struct x64_encoding {
  static constexpr std::uint8_t kRegRax = 0;
  static constexpr std::uint8_t kRegRcx = 1;
  static constexpr std::uint8_t kRegRdx = 2;
  static constexpr std::uint8_t kRegRdi = 7;
  static constexpr std::uint8_t kRegR8 = 8;
  static constexpr std::uint8_t kRegR9 = 9;
  static constexpr std::uint8_t kRegR10 = 10;
  static constexpr std::uint8_t kRegR11 = 11;

  static constexpr std::uint8_t kRexBase = 0x40;
  static constexpr std::uint8_t kRexW = 0x08;
  static constexpr std::uint8_t kRexR = 0x04;
  static constexpr std::uint8_t kRexB = 0x01;

  static constexpr std::uint8_t kModMem = 0x00;
  static constexpr std::uint8_t kModDisp8 = 0x40;
  static constexpr std::uint8_t kModDisp32 = 0x80;
  static constexpr std::uint8_t kModReg = 0xC0;

  static constexpr std::uint8_t kOpRet = 0xC3;
  static constexpr std::uint8_t kOpTwoByteEscape = 0x0F;
  static constexpr std::uint8_t kOpJccShortMin = 0x70;
  static constexpr std::uint8_t kOpJccShortMax = 0x7F;
  static constexpr std::uint8_t kOpJccShortToNearBias = 0x10;
  static constexpr std::uint8_t kOpJccNearMin = 0x80;
  static constexpr std::uint8_t kOpJccNearMax = 0x8F;
  static constexpr std::uint8_t kOpJmpShort = 0xEB;
  static constexpr std::uint8_t kOpJmpNear = 0xE9;

  static constexpr std::uint8_t kOpMovStore = 0x89;
  static constexpr std::uint8_t kOpMovLoad = 0x8B;
  static constexpr std::uint8_t kOpMovImm32Rm = 0xC7;
  static constexpr std::uint8_t kOpMovImm32RegBase = 0xB8;
  static constexpr std::uint8_t kOpMovsxd = 0x63;
  static constexpr std::uint8_t kOpMovzxB = 0xB6;
  static constexpr std::uint8_t kOpXor = 0x31;
  static constexpr std::uint8_t kOpTest = 0x85;
  static constexpr std::uint8_t kOpXchg = 0x87;
  static constexpr std::uint8_t kOpAluRmImm8 = 0x83;
  static constexpr std::uint8_t kOpAluRmImm32 = 0x81;
  static constexpr std::uint8_t kOpRm8Imm8 = 0x80;
  static constexpr std::uint8_t kOpShiftImm8 = 0xC1;
  static constexpr std::uint8_t kOpShiftCl = 0xD3;
  static constexpr std::uint8_t kOpImulRr = 0xAF;
  static constexpr std::uint8_t kOpImulImm8 = 0x6B;
  static constexpr std::uint8_t kOpImulImm32 = 0x69;

  static constexpr std::uint8_t kPrefix66 = 0x66;
  static constexpr std::uint8_t kPrefixSd = 0xF2;
  static constexpr std::uint8_t kSseMovsdLoad = 0x10;
  static constexpr std::uint8_t kSseMovsdStore = 0x11;
  static constexpr std::uint8_t kSseCvtsi2sd = 0x2A;
  static constexpr std::uint8_t kSseUcomisd = 0x2E;
  static constexpr std::uint8_t kSseSqrtsd = 0x51;
  static constexpr std::uint8_t kSseXorpd = 0x57;
  static constexpr std::uint8_t kSseAddsd = 0x58;
  static constexpr std::uint8_t kSseMulsd = 0x59;
  static constexpr std::uint8_t kSseSubsd = 0x5C;
  static constexpr std::uint8_t kSseDivsd = 0x5E;
  static constexpr std::uint8_t kSseMovq = 0x6E;

  static constexpr std::uint8_t kCcEqual = 0x94;
  static constexpr std::uint8_t kCcNotEqual = 0x95;
  static constexpr std::uint8_t kCcBelow = 0x92;
  static constexpr std::uint8_t kCcAboveOrEqual = 0x93;
  static constexpr std::uint8_t kCcBelowOrEqual = 0x96;
  static constexpr std::uint8_t kCcAbove = 0x97;
  static constexpr std::uint8_t kCcParityEven = 0x9A;
  static constexpr std::uint8_t kCcParityOdd = 0x9B;
  static constexpr std::uint8_t kCcLess = 0x9C;
  static constexpr std::uint8_t kCcGreaterOrEqual = 0x9D;
  static constexpr std::uint8_t kCcLessOrEqual = 0x9E;
  static constexpr std::uint8_t kCcGreater = 0x9F;

  static constexpr std::uint8_t kWasmI32 = 0x7F;
  static constexpr std::uint8_t kWasmI64 = 0x7E;
  static constexpr std::uint8_t kWasmF32 = 0x7D;
  static constexpr std::uint8_t kWasmF64 = 0x7C;
};

/** @brief x86-64 ABI ポリシー（引数レジスタと作業 GP レジスタ群）を規定するコンセプト。 */
template <class Policy>
concept x64_abi_policy_concept = requires {
  { Policy::kContextReg } -> std::convertible_to<std::uint8_t>;
  { Policy::kSpReg } -> std::convertible_to<std::uint8_t>;
  { Policy::kLocalBaseReg } -> std::convertible_to<std::uint8_t>;
  { Policy::kScratchGpReg } -> std::convertible_to<std::uint8_t>;
  { Policy::kGpCount } -> std::convertible_to<std::uint8_t>;
  { Policy::kGpHwReg[0] } -> std::convertible_to<std::uint8_t>;
};

/** @brief System V AMD64 ABI 向けレジスタポリシー（rdi=context, rdx=sp, rax/r8/r9=GP）。 */
struct sysv_x64_abi_policy {
  static constexpr std::uint8_t kContextReg = x64_encoding::kRegRdi;
  static constexpr std::uint8_t kSpReg = x64_encoding::kRegRdx;
  static constexpr std::uint8_t kLocalBaseReg = x64_encoding::kRegR11;
  static constexpr std::uint8_t kScratchGpReg = x64_encoding::kRegR10;
  static constexpr std::uint8_t kGpCount = 3;
  static constexpr std::array<std::uint8_t, kGpCount> kGpHwReg = {
      x64_encoding::kRegRax, x64_encoding::kRegR8, x64_encoding::kRegR9};
};

/** @brief Microsoft x64 (Win64) ABI 向けレジスタポリシー（rcx=context, r8=sp, rax=GP）。 */
struct win64_x64_abi_policy {
  static constexpr std::uint8_t kContextReg = x64_encoding::kRegRcx;
  static constexpr std::uint8_t kSpReg = x64_encoding::kRegR8;
  static constexpr std::uint8_t kLocalBaseReg = x64_encoding::kRegR11;
  static constexpr std::uint8_t kScratchGpReg = x64_encoding::kRegR10;
  static constexpr std::uint8_t kGpCount = 1;
  static constexpr std::array<std::uint8_t, kGpCount> kGpHwReg = {x64_encoding::kRegRax};
};

// ターゲット ABI の選択はここ 1 箇所のみに限定し、下位エミッタから #ifdef _WIN32 を排除する。
#if defined(_WIN32)
using active_x64_abi_policy = win64_x64_abi_policy;
#else
using active_x64_abi_policy = sysv_x64_abi_policy;
#endif

static_assert(x64_abi_policy_concept<sysv_x64_abi_policy>);
static_assert(x64_abi_policy_concept<win64_x64_abi_policy>);
static_assert((active_x64_abi_policy::kSpReg & 7u) != 4u &&
              (active_x64_abi_policy::kSpReg & 7u) != 5u);
static_assert((active_x64_abi_policy::kLocalBaseReg & 7u) != 4u &&
              (active_x64_abi_policy::kLocalBaseReg & 7u) != 5u);
static_assert((active_x64_abi_policy::kContextReg & 7u) != 4u &&
              (active_x64_abi_policy::kContextReg & 7u) != 5u);

} // namespace fireball::pysim::jit
