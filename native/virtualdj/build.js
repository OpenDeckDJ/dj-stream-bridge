'use strict';

const {spawnSync} = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');

function run(command, args) {
  const result = spawnSync(command, args, {cwd: root, stdio: 'inherit'});
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status || 1);
}

const configureArgs = ['-S', 'native/virtualdj', '-B', 'native/virtualdj/build', '-DCMAKE_BUILD_TYPE=Release'];
if (process.env.VDJ_SDK_DIR) {
  configureArgs.push('-DVDJ_SDK_DIR=' + process.env.VDJ_SDK_DIR);
}
run('cmake', configureArgs);
run('cmake', ['--build', 'native/virtualdj/build', '--config', 'Release']);
if (process.platform === 'darwin') {
  run('/usr/bin/codesign', ['--force', '--sign', '-', 'native/virtualdj/build/DJMusicBridge.bundle']);
}
