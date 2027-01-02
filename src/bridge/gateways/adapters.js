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
      if (client === 'serato') {
        return [
          {id: 'featured', label: 'Tidal for DJs（官方精选槽位）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 Serato TIDAL 顶层 Tidal for DJs 文件夹（最多展示前 10 张歌单）'},
          {id: 'albums', label: 'Albums（收藏专辑）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 Serato TIDAL 顶层 Albums 文件夹'},
          {id: 'playlists_extra', label: 'Playlists（附加虚拟歌单）', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意内容源包装为只读歌单并入 Playlists 列表'},
          {id: 'liked', label: 'Tracks（喜欢的歌曲）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应 Serato TIDAL 顶层 Tracks 列表'},
        ];
      }
      if (client === 'rekordbox') {
        return [
          {id: 'mymix', label: 'My Mix（个性化混音集）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 rekordbox 7.3 My Collection 下方的 My Mix 个性化推荐合集'},
          {id: 'genres', label: 'Genres（曲风与榜单）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 rekordbox 7.3 TIDAL 顶层 Genres 分类目录'},
          {id: 'moods', label: 'Moods（场景与推荐歌单）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 rekordbox 7.3 TIDAL 顶层 Moods 分类目录'},
          {id: 'featured', label: 'Featured（精选榜单）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 rekordbox 7.3 TIDAL 顶层 Featured 目录'},
          {id: 'albums', label: 'Albums（收藏专辑）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 rekordbox 7.3 My Collection 下方的 Albums 目录'},
          {id: 'artists', label: 'Artists（关注歌手与推荐）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 My Collection -> Artists 与 Recommend -> Follow Recommend'},
          {id: 'playlists_extra', label: 'Playlists（附加虚拟歌单）', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意内容源包装为只读歌单并入 My Collection -> Playlists'},
          {id: 'liked', label: 'Tracks（喜欢的歌曲）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应 rekordbox 7.3 My Collection -> Tracks 列表'},
          {id: 'radio', label: 'Recommend（相似曲目推荐）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应 rekordbox 7.3 Recommend -> Streaming Recommend 相似推荐'},
        ];
      }
      const list = [
        {id: 'liked', label: '喜欢的歌曲', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '默认读取当前曲库的我喜欢，可替换或跨平台合并'},
        {id: 'rising', label: 'Rising Tracks（新锐飙升）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: 'djay 探索页 Rising Tracks 入口'},
        {id: 'featured', label: '精选（Featured）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: 'djay 探索页精选歌单与热门入口'},
        {id: 'albums', label: '专辑（Albums）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库专辑入口，支持集合或虚拟歌单'},
        {id: 'artists', label: '艺人（Artists）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库关注艺人入口'},
        {id: 'genres', label: '曲风（Genres）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '探索页按曲风分类歌单'},
        {id: 'moods', label: '心情（Moods）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '探索页按心情分类歌单'},
      ];
      if (client === '*') {
        list.push({id: 'mymix', label: 'My Mix（个性化混音集）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '个性化推荐合集入口'});
      }
      list.push(
        {id: 'playlists_extra', label: '附加虚拟歌单', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意 Feed 包装为只读歌单并入播放列表'},
        {id: 'history', label: '最近添加 / 历史', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应最近播放或最近添加曲目列表'},
        {id: 'radio', label: '相似电台（Track Radio）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '根据当前曲目或自定义榜单生成推荐队列'},
      );
      return list;
    },
    domains({clients}) {
      if (!tidalManaged(clients)) return {intercept: [], passthrough: [], oauthBrowser: []};
      return {
        intercept: clients.includes('rekordbox') ? [...first, 'cloud.kuvo.com'] : first,
        passthrough: ['serato.com', 'sera.to'],
        oauthBrowser: ['login.tidal.com'],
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
      if (client === 'serato') {
        return [
          {id: 'featured', label: 'Playlists（只读推荐歌单）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '作为只读歌单挂载在 Serato SoundCloud 的 Playlists 顶部（默认每日推荐与飙升榜）'},
          {id: 'albums', label: 'Albums（收藏专辑）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 Serato SoundCloud 顶层 Albums 文件夹'},
          {id: 'playlists_extra', label: 'Playlists（附加自建区虚拟歌单）', kind: 'collections', modes: ['subfolders', 'single'], description: '额外并入个人歌单列表的虚拟歌单'},
          {id: 'liked', label: 'Liked Tracks（喜欢的歌曲）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应 Serato SoundCloud 顶层 Liked Tracks 列表'},
        ];
      }
      if (client === 'rekordbox') {
        return [
          {id: 'trending', label: 'Genre（榜单与曲风分类）', kind: 'collections', modes: ['subfolders', 'single', 'fallback', 'merge'], description: '对应 rekordbox 7.3 SoundCloud 顶层 Genre -> Trending 分类树与推荐歌单'},
          {id: 'featured', label: 'Free Playlists（免登录精选歌单）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 rekordbox 7.3 SoundCloud 未登录时的 Free Playlists 列表'},
          {id: 'albums', label: 'Albums（收藏专辑）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 rekordbox 7.3 Library -> Albums 目录'},
          {id: 'following', label: 'Following（关注歌手与推荐）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '对应 Library -> Following 与 Recommend -> Follow Recommend'},
          {id: 'history', label: 'History（最近播放）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应 rekordbox 7.3 Library -> History 最近播放列表'},
          {id: 'playlists_extra', label: 'Playlists（附加虚拟歌单）', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意内容源包装为只读歌单并入 Library -> Playlists'},
          {id: 'liked', label: 'Likes（喜欢的歌曲）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应 rekordbox 7.3 Library -> Likes 列表'},
          {id: 'radio', label: 'Recommend（相似曲目推荐）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '对应 rekordbox 7.3 Recommend -> Streaming Recommend 相似推荐'},
        ];
      }
      if (client === 'crossdj') {
        return [
          {id: 'stream', label: 'Stream（动态 / 推荐流）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '探索页 Stream 入口，适合放每日推荐或跨平台合并流'},
          {id: 'trending', label: 'Trending（热门榜单）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '探索页 Trending 入口，适合放热歌榜、飙升榜或自定义榜单'},
          {id: 'liked', label: 'Liked Tracks（喜欢）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '默认读取当前曲库的我喜欢，可替换或跨平台合并'},
          {id: 'playlists_extra', label: '附加虚拟歌单', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意 Feed 包装为只读歌单并入播放列表'},
          {id: 'radio', label: '相似电台（Related / Match）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '根据当前播放曲目推荐相似歌曲'},
        ];
      }
      return [
        {id: 'stream', label: 'Stream（动态 / 推荐流）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '探索页 Stream 入口，适合放每日推荐或跨平台合并流'},
        {id: 'trending', label: 'Trending（热门榜单）', kind: 'collections', modes: ['subfolders', 'single', 'fallback', 'merge'], description: '探索页 Trending 入口，适合放热歌榜、飙升榜或自定义榜单'},
        {id: 'liked', label: 'Liked Tracks（喜欢）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '默认读取当前曲库的我喜欢，可替换或跨平台合并'},
        {id: 'playlists_extra', label: '附加虚拟歌单', kind: 'collections', modes: ['subfolders', 'single'], description: '把任意 Feed 包装为只读歌单并入播放列表'},
        {id: 'radio', label: '相似电台（Related / Match）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '根据当前播放曲目推荐相似歌曲'},
        {id: 'uploads', label: 'My Tracks（我的上传 / 云盘）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '曲库 My Tracks 入口，适合接云盘或本地文件夹插件'},
        {id: 'history', label: '历史（History）', kind: 'tracks', modes: ['single', 'fallback', 'merge'], description: '曲库历史记录入口'},
        {id: 'featured', label: '精选（Featured）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '探索页精选入口，支持拆成多个虚拟歌单或榜单合集'},
        {id: 'albums', label: '专辑（Albums）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库专辑入口'},
        {id: 'following', label: 'Following（关注）', kind: 'collections', modes: ['subfolders', 'single', 'fallback'], description: '曲库关注音乐人入口'},
      ];
    },
    domains({clients}) {
      const on = managed(clients);
      return {intercept: on ? second : [], passthrough: [], oauthBrowser: on ? ['secure.soundcloud.com'] : []};
    },
    allowedHosts({clients}) {
      return managed(clients) ? [/(^|\.)soundcloud\.com$/i] : [];
    },
  },
];
