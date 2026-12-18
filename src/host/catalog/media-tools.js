'use strict';

const fs = require('node:fs');
const path = require('node:path');

function bundledMediaTool(name) {
  const filename = process.platform === 'win32' ? name + '.exe' : name;
  const file = path.join(path.dirname(process.execPath), filename);
  return fs.statSync(file, {throwIfNoEntry: false})?.isFile() ? file : null;
}

module.exports = {bundledMediaTool};
