'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {profiles} = require('./router');

// Each module declares {id, slot, domains, slotMeta?, allowedHosts?}.
// domains and allowedHosts receive only clients bound to the module's slot.
function createEntryModuleRegistry(modules = []) {
  function slotMetaFor(client) {
    const meta = {
      one: {label: '槽位 1', detail: ''},
      two: {label: '槽位 2', detail: ''},
    };
    for (const mod of modules) {
      const info = mod.slotMeta?.(client);
      if (info) meta[mod.slot] = info;
    }
    return meta;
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
        ? rows.filter(({client, slots}) => (!selected || selected.has(client)) && hasSlot(slots, mod.slot))
          .map((row) => row.client)
        : [...(selected || profiles)].filter((client) => !bindings || bindings.get(client, mod.slot));
      if (bound.length) yield [mod, {bindings, clients: bound}];
    }
  }

  function networkPlan(bindings, options) {
    const intercept = new Set();
    const passthrough = new Set();
    const activeModules = [];
    for (const [mod, context] of boundModules(bindings ?? [], options)) {
      const domains = mod.domains(context);
      if (!domains.intercept.length && !domains.passthrough.length) continue;
      activeModules.push(mod.id);
      for (const name of domains.intercept) intercept.add(name.toLowerCase());
      for (const name of domains.passthrough) passthrough.add(name.toLowerCase());
    }
    for (const raw of options?.extraDomains || []) {
      const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      if (name) intercept.add(name);
    }
    return {
      interceptDomains: [...intercept].sort(),
      passthroughDomains: [...passthrough].sort(),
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
    networkPlan, permittedDomains, slotMetaFor, slotForHost,
    hasSlot: (slot) => modules.some((mod) => mod.slot === slot),
    hasEntry: (id) => modules.some((mod) => mod.id === id),
  };
}

function discoverEntryModules(root = path.resolve(__dirname, '..', '..')) {
  const file = path.resolve(root, 'src', 'bridge', 'gateways', 'adapters.js');
  return createEntryModuleRegistry(fs.existsSync(file) ? require(file) : []);
}

module.exports = {createEntryModuleRegistry, discoverEntryModules};
