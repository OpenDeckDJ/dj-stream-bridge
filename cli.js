#!/usr/bin/env node
'use strict';

try { require('node:dns').setDefaultResultOrder('ipv4first'); } catch {}

const fs = require('node:fs');
const path = require('node:path');
const {start, runMaintenance} = require('./src/host/panel/controller');
const {installedClients} = require('./src/host/system/installed-clients');

const BRIDGE_ENTRY = path.join(__dirname, 'src', 'bridge', 'index.js');
const loadBridge = () => (fs.existsSync(BRIDGE_ENTRY) ? require(BRIDGE_ENTRY) : null);

const usage = [
  'node cli.js                             按本地插件绑定启动曲库宿主',
  'node cli.js panel [--port 0] [--no-open] 打开可视化控制面板',
  'node cli.js host [--root DIR] [--cert PEM --key KEY] [--entry-port 443]',
  'node cli.js --restore | --uninstall [--purge-data]',
  'node cli.js route --list-apps           列出已安装的 DJ 软件',
].join('\n');

const flagIn = (list, name, dflt) => {
  const i = list.indexOf('--' + name);
  return i < 0 ? dflt : list[i + 1];
};

async function run(argv) {
  const [command, ...rest] = argv;
  if (!command) return start();
  if (command === '--help' || command === '-h') return console.log(usage);
  if (['panel', '--restore', '--uninstall'].includes(command)) return runMaintenance(argv);
  if (command === 'route' && rest[0] === '--list-apps' && rest.length === 1) {
    return console.log(JSON.stringify(installedClients(), null, 2));
  }
  if (command === 'host') {
    const bridge = loadBridge();
    if (!bridge) throw new Error('当前精简宿主模式不含统一网关模块');
    const unified = await bridge.startUnifiedHost({
      root: flagIn(rest, 'root', process.env.BRIDGE_STATE_DIR || __dirname),
      cert: flagIn(rest, 'cert', process.env.ENTRY_CERT),
      key: flagIn(rest, 'key', process.env.ENTRY_KEY),
      entryPort: Number(flagIn(rest, 'entry-port', process.env.ENTRY_PORT ?? 443)),
      port: Number(flagIn(rest, 'port', process.env.BRIDGE_PORT ?? 17650)),
      pidFile: flagIn(rest, 'pid-file', undefined),
      allowEmpty: true,
      log: flagIn(rest, 'log', undefined),
      audioDir: flagIn(rest, 'audio-dir', undefined),
    });
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      unified.close().catch(() => {}).finally(() => process.exit(0));
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return unified;
  }
  throw new Error(usage);
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {start, runMaintenance, run};
