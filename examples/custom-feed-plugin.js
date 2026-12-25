'use strict';

// 示例插件 2：纯自定义元数据内容源（无需自己提供音频流）
// 用法：把本文件复制到 plugins/custom-feed-demo.js。
// 插件只负责生成曲目清单（例如榜单抓取、自定义选歌、AI 场景清单或电台推荐）；
// 宿主会自动通过持久化元数据预匹配引擎把曲目锁定到用户选定的主力曲库，装歌零搜索延迟且 Hot Cue 稳定不漂移。

const DEMO_CRATES = {
  warmup: [
    {id: 'demo-1', title: 'One More Time', artists: [{id: '1', name: 'Daft Punk'}], album: {id: '1', title: 'Discovery'}, durationMs: 320000, bpm: 123},
    {id: 'demo-2', title: 'Around the World', artists: [{id: '1', name: 'Daft Punk'}], album: {id: '2', title: 'Homework'}, durationMs: 429000, bpm: 121},
  ],
  peak: [
    {id: 'demo-3', title: 'Strobe', artists: [{id: '2', name: 'deadmau5'}], album: {id: '3', title: 'For Lack of a Better Name'}, durationMs: 634000, bpm: 128},
  ],
};

module.exports = {
  name: 'custom-feed-demo',
  displayName: '自定义选单示例（纯元数据）',
  version: '1.0.0',
  authKind: 'none',

  async listFeeds() {
    return [
      {
        id: 'warmup',
        title: '暖场精选（元数据预匹配）',
        kind: 'tracks',
        group: '自定义',
        auth: 'none',
        metadataOnly: true,
        description: '仅提供歌名与艺人，自动预匹配到主力曲库无损播放',
      },
      {
        id: 'sets',
        title: '自定义场景分箱',
        kind: 'collections',
        group: '自定义',
        auth: 'none',
        metadataOnly: true,
        description: '演示将多组元数据选单拆成子歌单挂到精选或 VirtualDJ 文件夹',
      },
      {
        id: 'seed-radio',
        title: '按种子曲目推荐',
        kind: 'tracks',
        group: '自定义',
        auth: 'none',
        metadataOnly: true,
        requiresSeed: true,
        description: '演示在 Track Radio 板块里读取 seedTrack 上下文',
      },
    ];
  },

  async readFeed(feedId, {limit = 50, offset = 0, childId = null, itemId = null, seedTrack = null} = {}) {
    const targetChild = childId ?? itemId;
    if (feedId === 'warmup') {
      const list = DEMO_CRATES.warmup;
      return {items: list.slice(offset, offset + limit), total: list.length, limit, offset};
    }
    if (feedId === 'sets') {
      if (targetChild) {
        const list = DEMO_CRATES[targetChild] || [];
        return {items: list.slice(offset, offset + limit), total: list.length, limit, offset};
      }
      const cols = [
        {id: 'warmup', title: '暖场热身', trackCount: DEMO_CRATES.warmup.length},
        {id: 'peak', title: '高峰时段', trackCount: DEMO_CRATES.peak.length},
      ];
      return {items: cols.slice(offset, offset + limit), total: cols.length, limit, offset};
    }
    if (feedId === 'seed-radio') {
      const base = seedTrack?.bpm && seedTrack.bpm >= 125 ? DEMO_CRATES.peak : DEMO_CRATES.warmup;
      return {items: base.slice(offset, offset + limit), total: base.length, limit, offset};
    }
    return {items: [], total: 0, limit, offset};
  },
};
