'use strict';

// 纯 Node.js Windows PE/COFF 资源编译器（.syso）：
// 零外部工具依赖，直接把 app.ico 与 VS_VERSIONINFO 编成 Go 链接器原生兼容的 .rsrc COFF 目标文件，
// 彻底规避 MSVC rc.exe/cvtres.exe 生成的负数节号符号（@comp.id/@feat.00）被新版 Go 链接器拒绝的问题。

const fs = require('node:fs');
const path = require('node:path');

const RT_ICON = 3;
const RT_GROUP_ICON = 14;
const RT_VERSION = 16;
const LANG_EN_US = 0x0409;

const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const IMAGE_REL_AMD64_ADDR32NB = 0x0003;
const IMAGE_REL_ARM64_ADDR32NB = 0x0002;
const IMAGE_SCN_CNT_INITIALIZED_DATA = 0x00000040;
const IMAGE_SCN_MEM_READ = 0x40000000;
const IMAGE_SYM_CLASS_STATIC = 3;

const align4 = (n) => (n + 3) & ~3;

function pad4(buf) {
  const rem = buf.length & 3;
  return rem ? Buffer.concat([buf, Buffer.alloc(4 - rem)]) : buf;
}

function parseVersionTuple(versionStr) {
  const parts = String(versionStr || '1.0.0').split(/[^0-9]+/).filter(Boolean).map((n) => Math.min(65535, Number(n) || 0));
  while (parts.length < 4) parts.push(0);
  return parts.slice(0, 4);
}

function encodeUtf16Z(text) {
  return Buffer.from(String(text) + '\0', 'utf16le');
}

function buildVersionBlock(key, valueBuf, type, children = []) {
  const keyBuf = encodeUtf16Z(key);
  const headSize = 6 + keyBuf.length;
  const parts = [Buffer.alloc(6), keyBuf];
  let cursor = headSize;
  const pushPad4 = () => {
    const rem = cursor & 3;
    if (rem) {
      const p = Buffer.alloc(4 - rem);
      parts.push(p);
      cursor += p.length;
    }
  };
  let valueLen = 0;
  if (valueBuf && valueBuf.length) {
    pushPad4();
    parts.push(valueBuf);
    cursor += valueBuf.length;
    valueLen = type === 1 ? (valueBuf.length >> 1) : valueBuf.length;
  }
  for (const child of children) {
    pushPad4();
    parts.push(child);
    cursor += child.length;
  }
  const out = Buffer.concat(parts);
  out.writeUInt16LE(out.length, 0);
  out.writeUInt16LE(valueLen, 2);
  out.writeUInt16LE(type, 4);
  return out;
}

function buildVersionInfoResource(meta = {}) {
  const versionText = String(meta.version || '1.0.0');
  const [v1, v2, v3, v4] = parseVersionTuple(versionText);
  const fixed = Buffer.alloc(52);
  fixed.writeUInt32LE(0xfeef04bd, 0); // dwSignature
  fixed.writeUInt32LE(0x00010000, 4); // dwStrucVersion
  fixed.writeUInt32LE(((v1 & 0xffff) << 16) | (v2 & 0xffff), 8); // dwFileVersionMS
  fixed.writeUInt32LE(((v3 & 0xffff) << 16) | (v4 & 0xffff), 12); // dwFileVersionLS
  fixed.writeUInt32LE(((v1 & 0xffff) << 16) | (v2 & 0xffff), 16); // dwProductVersionMS
  fixed.writeUInt32LE(((v3 & 0xffff) << 16) | (v4 & 0xffff), 20); // dwProductVersionLS
  fixed.writeUInt32LE(0x0000003f, 24); // dwFileFlagsMask
  fixed.writeUInt32LE(0x00000000, 28); // dwFileFlags
  fixed.writeUInt32LE(0x00040004, 32); // dwFileOS = VOS_NT_WINDOWS32
  fixed.writeUInt32LE(0x00000001, 36); // dwFileType = VFT_APP
  fixed.writeUInt32LE(0x00000000, 40); // dwFileSubtype
  fixed.writeUInt32LE(0x00000000, 44); // dwFileDateMS
  fixed.writeUInt32LE(0x00000000, 48); // dwFileDateLS

  const strings = [
    ['CompanyName', meta.companyName || 'OpenDeck'],
    ['FileDescription', meta.fileDescription || 'DJ Streaming Bridge'],
    ['FileVersion', versionText],
    ['InternalName', meta.internalName || 'DJ Streaming Bridge'],
    ['OriginalFilename', meta.originalFilename || 'DJ Streaming Bridge.exe'],
    ['ProductName', meta.productName || 'DJ Streaming Bridge'],
    ['ProductVersion', versionText],
  ].map(([k, v]) => buildVersionBlock(k, encodeUtf16Z(v), 1));

  const stringTable = buildVersionBlock('040904B0', null, 1, strings);
  const stringFileInfo = buildVersionBlock('StringFileInfo', null, 1, [stringTable]);

  const transVal = Buffer.alloc(4);
  transVal.writeUInt16LE(LANG_EN_US, 0);
  transVal.writeUInt16LE(1200, 2);
  const varEntry = buildVersionBlock('Translation', transVal, 0);
  const varFileInfo = buildVersionBlock('VarFileInfo', null, 1, [varEntry]);

  return buildVersionBlock('VS_VERSION_INFO', fixed, 0, [stringFileInfo, varFileInfo]);
}

function parseIconResources(icoBuf) {
  if (!Buffer.isBuffer(icoBuf) || icoBuf.length < 6) throw new Error('无效的 ICO 文件');
  const reserved = icoBuf.readUInt16LE(0);
  const type = icoBuf.readUInt16LE(2);
  const count = icoBuf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count < 1 || icoBuf.length < 6 + count * 16) {
    throw new Error('ICO 头部格式无效');
  }
  const icons = [];
  const grpEntries = [];
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const size = icoBuf.readUInt32LE(base + 8);
    const offset = icoBuf.readUInt32LE(base + 12);
    if (size === 0 || offset + size > icoBuf.length) throw new Error('ICO 条目越界');
    const id = i + 1;
    icons.push({type: RT_ICON, id, lang: LANG_EN_US, data: icoBuf.subarray(offset, offset + size)});
    const grp = Buffer.alloc(14);
    icoBuf.copy(grp, 0, base, base + 12);
    grp.writeUInt16LE(id, 12);
    grpEntries.push(grp);
  }
  const grpHead = Buffer.alloc(6);
  grpHead.writeUInt16LE(0, 0);
  grpHead.writeUInt16LE(1, 2);
  grpHead.writeUInt16LE(count, 4);
  return {
    icons,
    group: {type: RT_GROUP_ICON, id: 1, lang: LANG_EN_US, data: Buffer.concat([grpHead, ...grpEntries])},
  };
}

function buildResourceSection(entries) {
  // Group into 3-level Win32 resource tree: type -> id -> lang, sorted ascending by numeric ID.
  const byType = new Map();
  for (const e of entries) {
    if (!byType.has(e.type)) byType.set(e.type, new Map());
    const byId = byType.get(e.type);
    if (!byId.has(e.id)) byId.set(e.id, []);
    byId.get(e.id).push(e);
  }
  const types = [...byType.keys()].sort((a, b) => a - b).map((type) => {
    const byId = byType.get(type);
    const ids = [...byId.keys()].sort((a, b) => a - b).map((id) => ({
      id,
      langs: [...byId.get(id)].sort((a, b) => a.lang - b.lang),
    }));
    return {type, ids};
  });

  // Pass 1: compute exact offsets inside .rsrc section.
  let offset = 16 + types.length * 8; // Level 1 (root dir)
  for (const t of types) {
    t.dirOffset = offset;
    offset += 16 + t.ids.length * 8; // Level 2 (type dir)
  }
  for (const t of types) {
    for (const item of t.ids) {
      item.dirOffset = offset;
      offset += 16 + item.langs.length * 8; // Level 3 (lang dir)
    }
  }
  const leaves = [];
  for (const t of types) {
    for (const item of t.ids) {
      for (const leaf of item.langs) {
        leaf.entryOffset = offset;
        offset += 16; // IMAGE_RESOURCE_DATA_ENTRY
        leaves.push(leaf);
      }
    }
  }
  for (const leaf of leaves) {
    offset = align4(offset);
    leaf.dataOffset = offset;
    offset += leaf.data.length;
  }
  const totalSize = align4(offset);
  const rsrc = Buffer.alloc(totalSize);

  const writeDir = (dirOff, rows) => {
    // IMAGE_RESOURCE_DIRECTORY: 12 zero bytes + NumberOfNamedEntries(0) + NumberOfIdEntries
    rsrc.writeUInt16LE(0, dirOff + 12);
    rsrc.writeUInt16LE(rows.length, dirOff + 14);
    for (let i = 0; i < rows.length; i += 1) {
      const p = dirOff + 16 + i * 8;
      rsrc.writeUInt32LE(rows[i].name >>> 0, p);
      rsrc.writeUInt32LE(rows[i].target >>> 0, p + 4);
    }
  };

  writeDir(0, types.map((t) => ({name: t.type, target: 0x80000000 | t.dirOffset})));
  for (const t of types) {
    writeDir(t.dirOffset, t.ids.map((item) => ({name: item.id, target: 0x80000000 | item.dirOffset})));
    for (const item of t.ids) {
      writeDir(item.dirOffset, item.langs.map((leaf) => ({name: leaf.lang, target: leaf.entryOffset})));
    }
  }

  const relocs = [];
  for (const leaf of leaves) {
    rsrc.writeUInt32LE(leaf.dataOffset >>> 0, leaf.entryOffset);
    rsrc.writeUInt32LE(leaf.data.length >>> 0, leaf.entryOffset + 4);
    rsrc.writeUInt32LE(0, leaf.entryOffset + 8);
    rsrc.writeUInt32LE(0, leaf.entryOffset + 12);
    leaf.data.copy(rsrc, leaf.dataOffset);
    relocs.push(leaf.entryOffset);
  }
  return {rsrc: pad4(rsrc), relocs};
}

function buildCoffSysoBuffer({icoBuffer, arch = 'amd64', versionInfo = {}} = {}) {
  const isArm64 = arch === 'arm64';
  const machine = isArm64 ? IMAGE_FILE_MACHINE_ARM64 : IMAGE_FILE_MACHINE_AMD64;
  const relocType = isArm64 ? IMAGE_REL_ARM64_ADDR32NB : IMAGE_REL_AMD64_ADDR32NB;

  const entries = [];
  if (icoBuffer) {
    const parsed = parseIconResources(icoBuffer);
    entries.push(...parsed.icons, parsed.group);
  }
  entries.push({type: RT_VERSION, id: 1, lang: LANG_EN_US, data: buildVersionInfoResource(versionInfo)});

  const {rsrc, relocs} = buildResourceSection(entries);
  const rawOffset = 20 + 40;
  const relocOffset = rawOffset + rsrc.length;
  const symOffset = relocOffset + relocs.length * 10;

  // 1. COFF File Header (20 bytes)
  const fileHeader = Buffer.alloc(20);
  fileHeader.writeUInt16LE(machine, 0);
  fileHeader.writeUInt16LE(1, 2); // NumberOfSections
  fileHeader.writeUInt32LE(0, 4); // TimeDateStamp
  fileHeader.writeUInt32LE(symOffset, 8); // PointerToSymbolTable
  fileHeader.writeUInt32LE(1, 12); // NumberOfSymbols
  fileHeader.writeUInt16LE(0, 16); // SizeOfOptionalHeader
  fileHeader.writeUInt16LE(0, 18); // Characteristics

  // 2. Section Header ".rsrc" (40 bytes)
  const secHeader = Buffer.alloc(40);
  secHeader.write('.rsrc', 0, 'ascii');
  secHeader.writeUInt32LE(0, 8); // VirtualSize
  secHeader.writeUInt32LE(0, 12); // VirtualAddress
  secHeader.writeUInt32LE(rsrc.length, 16); // SizeOfRawData
  secHeader.writeUInt32LE(rawOffset, 20); // PointerToRawData
  secHeader.writeUInt32LE(relocOffset, 24); // PointerToRelocations
  secHeader.writeUInt32LE(0, 28); // PointerToLinenumbers
  secHeader.writeUInt16LE(relocs.length, 32); // NumberOfRelocations
  secHeader.writeUInt16LE(0, 34); // NumberOfLinenumbers
  secHeader.writeUInt32LE((IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ) >>> 0, 36);

  // 3. Relocations (10 bytes each, referencing symbol 0 = ".rsrc")
  const relocBuf = Buffer.alloc(relocs.length * 10);
  for (let i = 0; i < relocs.length; i += 1) {
    const p = i * 10;
    relocBuf.writeUInt32LE(relocs[i] >>> 0, p);
    relocBuf.writeUInt32LE(0, p + 4);
    relocBuf.writeUInt16LE(relocType, p + 8);
  }

  // 4. Symbol Table (18 bytes: positive SectionNumber=1 for ".rsrc", zero negative/debug symbols)
  const symBuf = Buffer.alloc(18);
  symBuf.write('.rsrc', 0, 'ascii');
  symBuf.writeUInt32LE(0, 8); // Value
  symBuf.writeInt16LE(1, 12); // SectionNumber = 1 (positive!)
  symBuf.writeUInt16LE(0, 14); // Type
  symBuf.writeUInt8(IMAGE_SYM_CLASS_STATIC, 16); // StorageClass
  symBuf.writeUInt8(0, 17); // NumberOfAuxSymbols

  // 5. Empty COFF String Table (4 bytes length = 4)
  const strTable = Buffer.alloc(4);
  strTable.writeUInt32LE(4, 0);

  return Buffer.concat([fileHeader, secHeader, rsrc, relocBuf, symBuf, strTable]);
}

function writeWinResourceSyso({icoPath, outPath, arch = 'amd64', versionInfo = {}} = {}) {
  const icoBuffer = icoPath ? fs.readFileSync(icoPath) : null;
  const syso = buildCoffSysoBuffer({icoBuffer, arch, versionInfo});
  fs.mkdirSync(path.dirname(outPath), {recursive: true});
  fs.writeFileSync(outPath, syso);
  return {outPath, size: syso.length};
}

module.exports = {
  buildVersionInfoResource,
  parseIconResources,
  buildCoffSysoBuffer,
  writeWinResourceSyso,
};
