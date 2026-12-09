import { openSync, readSync, closeSync } from "node:fs";

export interface GgufMetadata {
  version: number;
  tensorCount: number;
  kvCount: number;
  architecture?: string;
  name?: string;
  basename?: string;
  sizeLabel?: string;
  quantization?: string;
  contextLength?: number;
  blockCount?: number;
  embeddingLength?: number;
  expertCount?: number;
  expertUsedCount?: number;
  isMoe: boolean;
  tags: string[];
  chatTemplate?: string;
  supportsTools?: boolean;
  supportsThinking?: boolean;
  hasVisionTag: boolean;
  splitNo?: number;
  splitCount?: number;
  sampling?: {
    temperature?: number;
    topP?: number;
    topK?: number;
    minP?: number;
  };
}

const GGUF_MAGIC = "GGUF";
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
const INITIAL_HEADER_BYTES = 512 * 1024;

const GGUF_TYPE = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12,
} as const;

const SCALAR_BYTE_SIZE: Record<number, number> = {
  [GGUF_TYPE.UINT8]: 1,
  [GGUF_TYPE.INT8]: 1,
  [GGUF_TYPE.UINT16]: 2,
  [GGUF_TYPE.INT16]: 2,
  [GGUF_TYPE.UINT32]: 4,
  [GGUF_TYPE.INT32]: 4,
  [GGUF_TYPE.FLOAT32]: 4,
  [GGUF_TYPE.BOOL]: 1,
  [GGUF_TYPE.UINT64]: 8,
  [GGUF_TYPE.INT64]: 8,
  [GGUF_TYPE.FLOAT64]: 8,
};

const FILE_TYPE_QUANT_NAMES: Record<number, string> = {
  0: "F32",
  1: "F16",
  2: "Q4_0",
  3: "Q4_1",
  7: "Q8_0",
  8: "Q5_0",
  9: "Q5_1",
  10: "Q2_K",
  11: "Q3_K_S",
  12: "Q3_K_M",
  13: "Q3_K_L",
  14: "Q4_K_S",
  15: "Q4_K_M",
  16: "Q5_K_S",
  17: "Q5_K_M",
  18: "Q6_K",
  19: "IQ2_XXS",
  20: "IQ2_XS",
  21: "Q2_K_S",
  22: "IQ3_XS",
  23: "IQ3_XXS",
  24: "IQ1_S",
  25: "IQ4_NL",
  26: "IQ3_S",
  27: "IQ3_M",
  28: "IQ2_S",
  29: "IQ2_M",
  30: "IQ4_XS",
  31: "IQ1_M",
  32: "BF16",
  36: "TQ1_0",
  37: "TQ2_0",
};

const WANTED_KEY_RE =
  /^(?:general\.(?:architecture|type|name|basename|size_label|file_type|tags|sampling\.(?:temp|top_p|top_k|min_p))|tokenizer\.chat_template|split\.(?:no|count)|[^.]+\.(?:context_length|block_count|embedding_length|expert_count|expert_used_count))$/;

class BufferTooShortError extends Error {}

function parseGgufHeaderFromBuffer(buf: Buffer, bytesRead: number): GgufMetadata | null {
  if (bytesRead < 24) return null;
  if (buf.toString("ascii", 0, 4) !== GGUF_MAGIC) return null;

  let off = 4;
  const ensure = (n: number): void => {
    if (n < 0 || off + n > bytesRead) throw new BufferTooShortError();
  };

  const version = buf.readUInt32LE(off);
  off += 4;
  if (version < 2 || version > 3) return null;

  const tensorCount = Number(buf.readBigUInt64LE(off));
  off += 8;
  const kvCount = Number(buf.readBigUInt64LE(off));
  off += 8;
  if (!Number.isFinite(kvCount) || kvCount < 0 || kvCount > 100_000) return null;

  const readString = (decode: boolean): string | null => {
    ensure(8);
    const lenBig = buf.readBigUInt64LE(off);
    off += 8;
    if (lenBig > BigInt(MAX_HEADER_BYTES)) {
      throw new BufferTooShortError();
    }
    const len = Number(lenBig);
    ensure(len);
    const out = decode ? buf.toString("utf8", off, off + len) : null;
    off += len;
    return out;
  };

  const skipValue = (valueType: number): void => {
    const scalar = SCALAR_BYTE_SIZE[valueType];
    if (scalar !== undefined) {
      ensure(scalar);
      off += scalar;
      return;
    }
    if (valueType === GGUF_TYPE.STRING) {
      readString(false);
      return;
    }
    if (valueType === GGUF_TYPE.ARRAY) {
      ensure(12);
      const elemType = buf.readUInt32LE(off);
      off += 4;
      const arrLenBig = buf.readBigUInt64LE(off);
      off += 8;
      if (arrLenBig > BigInt(10_000_000)) {
        throw new BufferTooShortError();
      }
      const arrLen = Number(arrLenBig);
      const elemScalar = SCALAR_BYTE_SIZE[elemType];
      if (elemScalar !== undefined) {
        ensure(arrLen * elemScalar);
        off += arrLen * elemScalar;
        return;
      }
      for (let i = 0; i < arrLen; i += 1) {
        skipValue(elemType);
      }
      return;
    }
    throw new Error(`Unsupported GGUF value type ${valueType}`);
  };

  const readValue = (valueType: number): unknown => {
    switch (valueType) {
      case GGUF_TYPE.UINT8: {
        ensure(1);
        const v = buf.readUInt8(off);
        off += 1;
        return v;
      }
      case GGUF_TYPE.INT8: {
        ensure(1);
        const v = buf.readInt8(off);
        off += 1;
        return v;
      }
      case GGUF_TYPE.UINT16: {
        ensure(2);
        const v = buf.readUInt16LE(off);
        off += 2;
        return v;
      }
      case GGUF_TYPE.INT16: {
        ensure(2);
        const v = buf.readInt16LE(off);
        off += 2;
        return v;
      }
      case GGUF_TYPE.UINT32: {
        ensure(4);
        const v = buf.readUInt32LE(off);
        off += 4;
        return v;
      }
      case GGUF_TYPE.INT32: {
        ensure(4);
        const v = buf.readInt32LE(off);
        off += 4;
        return v;
      }
      case GGUF_TYPE.FLOAT32: {
        ensure(4);
        const v = buf.readFloatLE(off);
        off += 4;
        return v;
      }
      case GGUF_TYPE.BOOL: {
        ensure(1);
        const v = buf.readUInt8(off) !== 0;
        off += 1;
        return v;
      }
      case GGUF_TYPE.STRING:
        return readString(true);
      case GGUF_TYPE.UINT64: {
        ensure(8);
        const v = Number(buf.readBigUInt64LE(off));
        off += 8;
        return v;
      }
      case GGUF_TYPE.INT64: {
        ensure(8);
        const v = Number(buf.readBigInt64LE(off));
        off += 8;
        return v;
      }
      case GGUF_TYPE.FLOAT64: {
        ensure(8);
        const v = buf.readDoubleLE(off);
        off += 8;
        return v;
      }
      case GGUF_TYPE.ARRAY: {
        ensure(12);
        const elemType = buf.readUInt32LE(off);
        off += 4;
        const arrLenBig = buf.readBigUInt64LE(off);
        off += 8;
        if (arrLenBig > BigInt(10_000_000)) {
          throw new BufferTooShortError();
        }
        if (arrLenBig > BigInt(512)) {
          const arrLen = Number(arrLenBig);
          const elemScalar = SCALAR_BYTE_SIZE[elemType];
          if (elemScalar !== undefined) {
            ensure(arrLen * elemScalar);
            off += arrLen * elemScalar;
          } else {
            for (let i = 0; i < arrLen; i += 1) skipValue(elemType);
          }
          return [];
        }
        const arrLen = Number(arrLenBig);
        const out: unknown[] = [];
        for (let i = 0; i < arrLen; i += 1) {
          out.push(readValue(elemType));
        }
        return out;
      }
      default:
        throw new Error(`Unsupported GGUF value type ${valueType}`);
    }
  };

  const kv = new Map<string, unknown>();
  for (let i = 0; i < kvCount; i += 1) {
    const key = readString(true);
    if (key === null) break;
    ensure(4);
    const valType = buf.readUInt32LE(off);
    off += 4;
    if (WANTED_KEY_RE.test(key)) {
      kv.set(key, readValue(valType));
    } else {
      skipValue(valType);
    }
  }

  const str = (k: string): string | undefined => {
    const v = kv.get(k);
    return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
  };
  const num = (k: string): number | undefined => {
    const v = kv.get(k);
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const arch = str("general.architecture");
  const archNum = (suffix: string): number | undefined => {
    if (arch) {
      const hit = num(`${arch}.${suffix}`);
      if (hit !== undefined) return hit;
    }
    for (const [k, v] of kv.entries()) {
      if (k.endsWith(`.${suffix}`) && typeof v === "number" && Number.isFinite(v)) {
        return v;
      }
    }
    return undefined;
  };

  const rawTags = kv.get("general.tags");
  const tags = Array.isArray(rawTags)
    ? rawTags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
    : [];
  const fileType = num("general.file_type");
  const quantization = fileType !== undefined ? FILE_TYPE_QUANT_NAMES[fileType] : undefined;
  const expertCount = archNum("expert_count");
  const expertUsedCount = archNum("expert_used_count");
  const chatTemplate = str("tokenizer.chat_template");

  let supportsTools: boolean | undefined;
  let supportsThinking: boolean | undefined;
  if (chatTemplate) {
    supportsTools = /\btools\b|tool_call|function_call|tool_response/i.test(chatTemplate);
    supportsThinking = /<think>|enable_thinking|reasoning_content|reasoning_effort|<\|thought\|>/i.test(chatTemplate);
  }

  const temp = num("general.sampling.temp");
  const topP = num("general.sampling.top_p");
  const topK = num("general.sampling.top_k");
  const minP = num("general.sampling.min_p");
  const sampling =
    temp !== undefined || topP !== undefined || topK !== undefined || minP !== undefined
      ? {
          ...(temp !== undefined ? { temperature: Math.round(temp * 1000) / 1000 } : {}),
          ...(topP !== undefined ? { topP: Math.round(topP * 1000) / 1000 } : {}),
          ...(topK !== undefined ? { topK: Math.trunc(topK) } : {}),
          ...(minP !== undefined ? { minP: Math.round(minP * 1000) / 1000 } : {}),
        }
      : undefined;

  const splitNo = num("split.no");
  const splitCount = num("split.count");

  return {
    version,
    tensorCount,
    kvCount,
    ...(arch ? { architecture: arch } : {}),
    ...(str("general.name") ? { name: str("general.name") } : {}),
    ...(str("general.basename") ? { basename: str("general.basename") } : {}),
    ...(str("general.size_label") ? { sizeLabel: str("general.size_label") } : {}),
    ...(quantization ? { quantization } : {}),
    ...(archNum("context_length") !== undefined ? { contextLength: Math.trunc(archNum("context_length")!) } : {}),
    ...(archNum("block_count") !== undefined ? { blockCount: Math.trunc(archNum("block_count")!) } : {}),
    ...(archNum("embedding_length") !== undefined ? { embeddingLength: Math.trunc(archNum("embedding_length")!) } : {}),
    ...(expertCount !== undefined ? { expertCount: Math.trunc(expertCount) } : {}),
    ...(expertUsedCount !== undefined ? { expertUsedCount: Math.trunc(expertUsedCount) } : {}),
    isMoe: (expertCount ?? 0) > 1,
    tags,
    ...(chatTemplate ? { chatTemplate } : {}),
    ...(supportsTools !== undefined ? { supportsTools } : {}),
    ...(supportsThinking !== undefined ? { supportsThinking } : {}),
    hasVisionTag: tags.some((t) => /image-text-to-text|vision|multimodal|vlm/i.test(t)),
    ...(splitNo !== undefined ? { splitNo: Math.trunc(splitNo) } : {}),
    ...(splitCount !== undefined ? { splitCount: Math.trunc(splitCount) } : {}),
    ...(sampling ? { sampling } : {}),
  };
}

/**
 * Reads only the binary header of a GGUF v2/v3 file (expanding up to 16 MiB when large vocabularies
 * precede the chat template) without loading weight tensors into memory.
 */
export function readGgufMetadata(filePath: string): GgufMetadata | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    let windowSize = INITIAL_HEADER_BYTES;
    while (windowSize <= MAX_HEADER_BYTES) {
      const buf = Buffer.allocUnsafe(windowSize);
      const bytesRead = readSync(fd, buf, 0, windowSize, 0);
      try {
        return parseGgufHeaderFromBuffer(buf, bytesRead);
      } catch (err) {
        if (err instanceof BufferTooShortError && bytesRead === windowSize && windowSize < MAX_HEADER_BYTES) {
          windowSize = Math.min(MAX_HEADER_BYTES, windowSize * 4);
          continue;
        }
        return null;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close errors */
      }
    }
  }
}

/** Extracts standard quantization tags (e.g. `UD-Q8_K_XL`, `Q4_K_M`, `IQ4_XS`, `BF16`) from a GGUF filename. */
export function extractQuantFromFilename(filename: string): string | undefined {
  const base = filename.replace(/\.gguf$/i, "").replace(/-\d{5}-of-\d{5}$/i, "");
  const match =
    /(?:^|[-_.])((?:UD-|AD-|IQ)?(?:Q[1-8]_(?:[01]|K(?:_[SML]|_XL|_XXL)?)|IQ[1-4]_(?:XXS|XS|NL|S|M)|TQ[12]_0|BF16|F16|F32|FP8|MXFP4))$/i.exec(
      base,
    );
  return match?.[1]?.toUpperCase();
}
