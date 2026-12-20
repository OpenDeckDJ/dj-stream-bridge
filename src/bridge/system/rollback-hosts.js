'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

// Only consider literal lines emitted by the installer. Preserve aliases,
// edited comments and all bytes unrelated to the current receipt.
function rollbackContents(current, receipt) {
  const rows = current.toString('latin1').match(/[^\n]*\n|[^\n]+$/g) || [];
  const [session, ...rawEntries] = receipt.toString('latin1').split(/\r?\n/);
  const entries = rawEntries.filter(Boolean);
  let lead = '';
  if (entries[0] === '# lead=crlf' || entries[0] === '# lead=lf') {
    lead = entries.shift() === '# lead=crlf' ? '\r\n' : '\n';
  }
  const lines = new Set(entries);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(session) ||
      ![...lines].every(line => /^(127\.0\.0\.1|::1) [a-z0-9.-]+ # dj-music-bridge [0-9a-f-]+$/.test(line) &&
        line.endsWith(' ' + session))) {
    throw new Error('hosts 写入记录格式有误，已保留原文件');
  }
  let removed = 0;
  let lastRemovedIdx = -1;
  let lastKeptIdx = -1;
  const keep = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (lines.delete(row.replace(/\r?\n$/, ''))) {
      removed++;
      lastRemovedIdx = i;
    } else {
      keep.push(row);
      lastKeptIdx = i;
    }
  }
  if (removed > 0 && lead && keep.length > 0 && lastKeptIdx < lastRemovedIdx && keep[keep.length - 1].endsWith(lead)) {
    keep[keep.length - 1] = keep[keep.length - 1].slice(0, -lead.length);
  }
  return {removed, contents: Buffer.from(keep.join(''), 'latin1')};
}

function rollback(hosts, receipt) {
  const target = fs.realpathSync(hosts);
  const original = fs.readFileSync(target);
  const result = rollbackContents(original, fs.readFileSync(receipt));
  if (!result.removed) return 0;
  if (process.platform === 'win32') {
    if (!original.equals(fs.readFileSync(target))) throw new Error('hosts 已被其他程序修改，请重新执行关闭操作');
    try {
      fs.writeFileSync(target, result.contents);
      return result.removed;
    } catch {}
    const os = require('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dj-hosts-rb-'));
    const staged = path.join(dir, 'hosts');
    try {
      fs.writeFileSync(staged, result.contents, {mode: 0o644});
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const sEsc = staged.replace(/'/g, "''"), tEsc = target.replace(/'/g, "''");
      const cmd = `$ErrorActionPreference='Stop'; $it=Get-Item -LiteralPath '${tEsc}' -Force -ErrorAction SilentlyContinue; if($it -and $it.IsReadOnly){$it.IsReadOnly=$false}; [IO.File]::WriteAllBytes('${tEsc}',[IO.File]::ReadAllBytes('${sEsc}'))`;
      const encoded = Buffer.from(cmd, 'utf16le').toString('base64');
      const elevate = `$p = Start-Process -FilePath '${ps.replace(/'/g, "''")}' -Verb RunAs -PassThru -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'; if ($p.ExitCode -ne 0) { exit $p.ExitCode }`;
      execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', elevate], {windowsHide: true});
      return result.removed;
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
  const dir = fs.mkdtempSync(path.join(path.dirname(target), '.dj-hosts-'));
  const staged = path.join(dir, 'hosts');
  try {
    if (process.platform === 'darwin') execFileSync('/bin/cp', ['-p', target, staged]);
    fs.writeFileSync(staged, result.contents, {mode: 0o600});
    if (!original.equals(fs.readFileSync(target))) throw new Error('hosts 已被其他程序修改，请重新执行关闭操作');
    if (process.platform === 'darwin') {
      fs.renameSync(staged, target);
    } else {
      throw new Error('hosts 回滚支持 macOS 和 Windows');
    }
    return result.removed;
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

if (require.main === module) {
  try {
    const [hosts, receipt] = process.argv.slice(2);
    if (!hosts || !receipt || process.argv.length !== 4) throw new Error('需要 hosts 文件及本轮写入记录');
    console.log('已移除本轮写入的 hosts 行：' + rollback(hosts, receipt));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {rollback, rollbackContents};
