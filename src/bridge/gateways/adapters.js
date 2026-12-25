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
    domains({clients}) {
      return {intercept: managed(clients) ? second : [], passthrough: []};
    },
    allowedHosts({clients}) {
      return managed(clients) ? [/(^|\.)soundcloud\.com$/i] : [];
    },
  },
];
