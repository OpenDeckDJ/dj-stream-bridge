'use strict';

const first = ['api.tidal.com', 'auth.tidal.com', 'login.tidal.com', 'resources.tidal.com', 'listen.tidal.com', 'offer.tidal.com'];
const second = ['api.soundcloud.com', 'api-partners.soundcloud.com', 'secure.soundcloud.com'];
const managed = (clients) => clients.some((client) => client !== 'virtualdj');

module.exports = [
  {
    id: 'tidal',
    slot: 'one',
    slotMeta(client) {
      return client === 'virtualdj'
        ? {label: '原生插件曲库 1（兼 TIDAL 入口）', detail: '显示在 VirtualDJ「DJ Music Bridge」在线源第 1 项'}
        : {label: '替换 TIDAL 入口', detail: '接管软件内 TIDAL 流媒体曲库'};
    },
    domains({clients}) {
      if (!managed(clients)) return {intercept: [], passthrough: []};
      return {
        intercept: clients.includes('rekordbox') ? [...first, 'cloud.kuvo.com'] : first,
        passthrough: ['serato.com', 'sera.to'],
      };
    },
    allowedHosts({clients}) {
      if (!managed(clients)) return [];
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
        ? {label: '原生插件曲库 2（兼 SoundCloud 入口）', detail: '显示在 VirtualDJ「DJ Music Bridge」在线源第 2 项'}
        : {label: '替换 SoundCloud 入口', detail: '接管软件内 SoundCloud 流媒体曲库'};
    },
    domains({clients}) {
      return {intercept: managed(clients) ? second : [], passthrough: []};
    },
    allowedHosts({clients}) {
      return managed(clients) ? [/(^|\.)soundcloud\.com$/i] : [];
    },
  },
];
