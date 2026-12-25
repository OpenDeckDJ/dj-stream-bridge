#!/usr/bin/env node
'use strict';

// 校验一个单文件明文插件：能否加载、导出了什么、支持哪些能力。
// 用法: node scripts/validate-plugin.js plugins/<name>.js
const path = require('node:path');
const {loadPlugin} = require('../src/host/plugins');
const {capabilitiesOf} = require('../src/host/catalog/read');

function main(file) {
  if (!file) {
    console.error('用法: node scripts/validate-plugin.js <插件文件>');
    process.exit(2);
  }
  let plugin;
  try {
    plugin = loadPlugin(path.resolve(file));
  } catch (error) {
    console.error('[fail] ' + (error.message || error));
    process.exit(1);
  }

  let provider;
  try {
    provider = plugin.createProvider({
      get: async () => { throw new Error('validate: 未提供真实传输'); },
      getPublic: async () => { throw new Error('validate: 未提供真实传输'); },
      credentials: () => '',
    }, {});
  } catch (error) {
    console.error('[fail] createProvider 抛出异常：' + error.message);
    process.exit(1);
  }

  const caps = capabilitiesOf(plugin.name, provider);
  const flat = {
    searchTracks: caps.search.tracks,
    searchPlaylists: caps.search.playlists,
    track: caps.track,
    playlist: caps.playlist,
    userPlaylists: caps.userPlaylists,
    likedTracks: caps.likedTracks,
    playback: caps.playback,
    feeds: caps.feeds,
    ...caps.writes,
  };
  const report = {
    file: plugin.file,
    name: plugin.name,
    displayName: plugin.displayName,
    authKind: plugin.authKind,
    hasAuth: Boolean(plugin.createAuth),
    hasVerify: Boolean(plugin.verifyCookie),
    hasRefresh: Boolean(plugin.refreshCookie),
    capabilities: caps,
  };
  const missing = Object.entries(flat).filter(([, value]) => !value).map(([key]) => key);
  console.log(JSON.stringify(report, null, 2));
  if (!caps.search.tracks && !caps.feeds) {
    console.error('[fail] 插件至少需要 searchTracks 或 listFeeds/readFeed');
    process.exit(1);
  }
  if (missing.length) console.error('[warn] 未实现：' + missing.join(', '));
  console.log('[ok] ' + report.name + ' 可加载');
}

main(process.argv[2]);
