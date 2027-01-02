'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {profiles} = require('./router');

// Each module declares {id, slot, domains, slotMeta?, allowedHosts?, supportsClient?}.
// domains and allowedHosts receive only clients bound to the module's slot.
function createEntryModuleRegistry(modules = []) {
  const supports = (mod, client) => (typeof mod.supportsClient === 'function' ? mod.supportsClient(client) !== false : true);

  function slotsForClient(client) {
    if (!modules.length) return ['one', 'two'];
    const slots = [];
    for (const mod of modules) {
      if (supports(mod, client) && !slots.includes(mod.slot)) slots.push(mod.slot);
    }
    return slots.length ? slots : ['one', 'two'];
  }

  function slotMetaFor(client) {
    const meta = {};
    for (const slot of slotsForClient(client)) {
      meta[slot] = {label: slot === 'one' ? '槽位 1' : slot === 'two' ? '槽位 2' : slot, detail: ''};
    }
    for (const mod of modules) {
      if (!supports(mod, client)) continue;
      const info = mod.slotMeta?.(client);
      if (info) meta[mod.slot] = info;
    }
    return meta;
  }

  function sectionsForClient(client, slot) {
    const out = [];
    const seen = new Set();
    for (const mod of modules) {
      if (slot && mod.slot !== slot) continue;
      if (client && client !== '*' && !supports(mod, client)) continue;
      const list = typeof mod.sections === 'function' ? mod.sections(client || '*') : [];
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.id || seen.has(mod.slot + ':' + item.id)) continue;
        seen.add(mod.slot + ':' + item.id);
        out.push({slot: mod.slot, ...item});
      }
    }
    return out;
  }

  function hasSlot(slots, slot) {
    return Array.isArray(slots)
      ? slots.some((item) => item.slot === slot && (item.providerId || item.provider))
      : slots[slot];
  }

  function* boundModules(bindings, {clients} = {}) {
    const rows = Array.isArray(bindings) ? bindings : bindings?.clients;
    const selected = clients && new Set(clients);
    for (const mod of modules) {
      const bound = rows
        ? rows.filter(({client, slots}) => (!selected || selected.has(client)) && supports(mod, client) && hasSlot(slots, mod.slot))
          .map((row) => row.client)
        : [...(selected || profiles)].filter((client) => supports(mod, client) && (!bindings || bindings.get(client, mod.slot)));
      if (bound.length) yield [mod, {bindings, clients: bound}];
    }
  }

  function networkPlan(bindings, options) {
    const intercept = new Set();
    const passthrough = new Set();
    const oauthBrowser = new Set();
    const activeModules = [];
    for (const [mod, context] of boundModules(bindings ?? [], options)) {
      const domains = mod.domains(context);
      if (!domains.intercept.length && !domains.passthrough.length) continue;
      activeModules.push(mod.id);
      for (const name of domains.intercept) intercept.add(name.toLowerCase());
      for (const name of domains.passthrough) passthrough.add(name.toLowerCase());
      for (const name of domains.oauthBrowser || []) oauthBrowser.add(name.toLowerCase());
    }
    for (const raw of options?.extraDomains || []) {
      const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      if (name) intercept.add(name);
    }
    return {
      interceptDomains: [...intercept].sort(),
      passthroughDomains: [...passthrough].sort(),
      ...(options?.includeOauthBrowser ? {oauthBrowserDomains: [...oauthBrowser].sort()} : {}),
      needsCert: intercept.size > 0,
      needsHosts: intercept.size > 0,
      activeModules,
    };
  }

  function slotForHost(host, bindings, options) {
    for (const [mod, context] of boundModules(bindings, options)) {
      const allowed = mod.allowedHosts?.(context) || mod.domains(context).intercept;
      if (allowed.some((rule) => typeof rule === 'string' ? rule === host.toLowerCase() : rule.test(host))) {
        return mod.slot;
      }
    }
    return null;
  }

  function permittedDomains({clients, extraDomains} = {}) {
    const allowed = new Set();
    const list = clients || [...profiles];
    for (const mod of modules) {
      const domains = mod.domains({bindings: null, clients: list});
      for (const name of domains?.intercept || []) allowed.add(name.toLowerCase());
    }
    for (const raw of extraDomains || []) {
      const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      if (name) allowed.add(name);
    }
    return [...allowed].sort();
  }

  return {
    networkPlan, permittedDomains, slotMetaFor, slotsForClient, sectionsForClient, slotForHost,
    hasSlot: (slot) => modules.some((mod) => mod.slot === slot),
    hasEntry: (id) => modules.some((mod) => mod.id === id),
  };
}

function discoverEntryModules(root = path.resolve(__dirname, '..', '..')) {
  const file = path.resolve(root, 'src', 'bridge', 'gateways', 'adapters.js');
  return createEntryModuleRegistry(fs.existsSync(file) ? require(file) : []);
}

module.exports = {createEntryModuleRegistry, discoverEntryModules};
