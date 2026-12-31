// Specification model for a single request. No simulator objects, packed PTEs
// or observed data are used to compute a result.
export const D = 0xd0000000, S = 0xe0000000, P = 0xf0000000;
export interface Region {
  base: number;
  bytes: Uint8Array;
  owner: number | null; // null means unmapped, zero means shared
  padded: boolean;
}

function endpoint(regions: Region[], addr: number, len: number, task: number) {
  const end = addr + len; // exact for two u32 operands, no wrapping
  if (end > 2 ** 32) return "range";
  const region = regions.find(r => {
    if (r.owner === null || addr < r.base) return false;
    const extent = r.base === 0 ? r.bytes.length : Math.ceil(r.bytes.length / 4096) * 4096;
    return addr < r.base + extent || (r.base === 0 && addr === extent && len === 0);
  });
  if (!region) return addr < 2 ** 31 ? "range" : "absent";
  if (region.base && addr % 4096 + len > 4096) return "range";
  if (region.owner && region.owner !== task) return "owner";
  if (!region.padded && (region.base ? Math.max(addr + 1, end) : end) > region.base + region.bytes.length) return "range";
  return { bytes: region.bytes, offset: addr - region.base };
}

export function predict(regions: Region[], src: number, dst: number, len: number, task: number) {
  const from = endpoint(regions, src, len, task);
  const to = endpoint(regions, dst, len, task);
  if (typeof from === "string") return from;
  if (typeof to === "string") return to;
  const snapshot = from.bytes.slice(from.offset, from.offset + len);
  for (let i = 0; i < len && to.offset + i < to.bytes.length; i++) {
    to.bytes[to.offset + i] = snapshot[i] ?? 0;
  }
  return "ok";
}
