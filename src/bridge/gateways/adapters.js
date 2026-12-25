'use strict';

const first = ['api.tidal.com', 'auth.tidal.com', 'login.tidal.com', 'resources.tidal.com', 'listen.tidal.com', 'offer.tidal.com'];
const second = ['api.soundcloud.com', 'api-partners.soundcloud.com', 'secure.soundcloud.com'];
const managed = (clients) => clients.some((client) => client !== 'virtualdj');
const tidalManaged = (clients) => clients.some((client) => client !== 'virtualdj' && client !== 'crossdj');

module.exports = [
  {
    id: 'tidal',
    slot: 'one',
    supportsClient(client) {
      return client !== 'crossdj';
    },
    slotMeta(client) {
      if (client === 'crossdj') return null;
      return client === 'virtualdj'
        ? {label: '曲库 1', detail: '在 DJMusicBridge 里搜索'}
        : {label: 'TIDAL', detail: '在 DJ 软件里点 TIDAL 的「登录」'};
    },
    sections(client) {
      if (client === 'crossdj') return [];
      if (client === 'virtualdj') {
        return [
          {id: 'folders', label: '自定义根目录文件夹', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '在 VirtualDJ 的 DJMusicBridge 顶层额外挂出虚拟文件夹'},
        ];
      }
      const list = [
        {id: 'liked', label: '喜欢的歌曲', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '默认读取当前曲库的我喜欢，可替换或跨平台合并'},
        {id: 'playlists_extra', label: '附加虚拟歌单', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意 Feed 包装为只读歌单并入播放列表'},
        {id: 'history', label: '最近添加 / 历史', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应最近播放或最近添加曲目列表'},
        {id: 'radio', label: '相似电台（Track Radio）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '根据当前曲目或自定义榜单生成推荐队列'},
      ];
      if (client === 'djay' || client === '*') {
        list.splice(1, 0,
          {id: 'rising', label: 'Rising Tracks（新锐飙升）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: 'djay 探索页 Rising Tracks 入口'},
          {id: 'featured', label: '精选（Featured）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: 'djay 探索页精选歌单与热门入口'},
          {id: 'albums', label: '专辑（Albums）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库专辑入口，支持集合或虚拟歌单'},
          {id: 'artists', label: '艺人（Artists）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库关注艺人入口'},
          {id: 'genres', label: '曲风（Genres）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '探索页按曲风分类歌单'},
          {id: 'moods', label: '心情（Moods）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '探索页按心情分类歌单'},
        );
      } else if (client === 'serato') {
        list.splice(1, 0,
          {id: 'featured', label: '精选歌单', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: 'Serato TIDAL 精选与推荐歌单'},
          {id: 'albums', label: '专辑', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: 'Serato TIDAL 收藏专辑'},
        );
      }
      return list;
    },
    domains({clients}) {
      if (!tidalManaged(clients)) return {intercept: [], passthrough: []};
      return {
        intercept: clients.includes('rekordbox') ? [...first, 'cloud.kuvo.com'] : first,
        passthrough: ['serato.com', 'sera.to'],
      };
    },
    allowedHosts({clients}) {
      if (!tidalManaged(clients)) return [];
      const allowed = [/(^|\.)(tidal\.com|serato\.com|sera\.to)$/i];
      if (clients.includes('rekordbox')) allowed.push('cloud.kuvo.com', /(^|\.)(rekordbox\.com|pioneerdj\.com)$/i);
      return allowed;
    },
  },
  {
    id: 'soundcloud',
    slot: 'two',
    slotMeta(client) {
      return client === 'virtualdj'
        ? {label: '曲库 2', detail: '在 DJMusicBridge 里一起搜索'}
        : {label: 'SoundCloud', detail: '在 DJ 软件里点 SoundCloud 的「登录」'};
    },
    sections(client) {
      if (client === 'virtualdj') {
        return [
          {id: 'folders', label: '自定义根目录文件夹', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '在 VirtualDJ 的 DJMusicBridge 顶层额外挂出虚拟文件夹'},
        ];
      }
      const list = [
        {id: 'stream', label: 'Stream（动态 / 推荐流）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '探索页 Stream 入口，适合放每日推荐或跨平台合并流'},
        {id: 'trending', label: 'Trending（热门榜单）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '探索页 Trending 入口，适合放热歌榜、飙升榜或自定义榜单'},
        {id: 'liked', label: 'Liked Tracks（喜欢）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '默认读取当前曲库的我喜欢，可替换或跨平台合并'},
        {id: 'playlists_extra', label: '附加虚拟歌单', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意 Feed 包装为只读歌单并入播放列表'},
        {id: 'radio', label: '相似电台（Related / Match）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '根据当前播放曲目推荐相似歌曲'},
      ];
      if (client === 'djay' || client === '*') {
        list.push(
          {id: 'uploads', label: 'My Tracks（我的上传 / 云盘）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '曲库 My Tracks 入口，适合接云盘或本地文件夹插件'},
          {id: 'history', label: '历史（History）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '曲库历史记录入口'},
          {id: 'featured', label: '精选（Featured）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '探索页精选入口，支持拆成多个虚拟歌单或榜单合集'},
          {id: 'albums', label: '专辑（Albums）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库专辑入口'},
          {id: 'following', label: 'Following（关注）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库关注音乐人入口'},
        );
      } else if (client === 'serato') {
        list.push(
          {id: 'history', label: '历史记录', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '最近播放列表'},
          {id: 'featured', label: '精选推荐', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '推荐歌单与合集'},
        );
      }
      return list;
    },
    domains({clients}) {
      return {intercept: managed(clients) ? second : [], passthrough: []};
    },
    allowedHosts({clients}) {
      return managed(clients) ? [/(^|\.)soundcloud\.com$/i] : [];
    },
  },
];
