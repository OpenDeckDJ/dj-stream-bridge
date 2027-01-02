'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const here = __dirname;
const repoRoot = path.resolve(here, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const outRoot = path.join(here, 'build');
const distRoot = path.join(here, 'dist');

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    ...opts,
  });
}

function detectSigningIdentityAndTeam(preferredTeam = process.env.APPLE_TEAM_ID || '') {
  if (process.platform !== 'darwin') return null;
  let identitiesOut = '';
  try {
    identitiesOut = run('security', ['find-identity', '-v', '-p', 'codesigning'], {capture: true});
  } catch {
    return null;
  }
  const lines = identitiesOut.split(/\r?\n/);
  const candidates = [];
  for (const line of lines) {
    const m = /^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/.exec(line);
    if (!m) continue;
    const [, sha1, commonName] = m;
    let subject = '';
    try {
      const pem = execFileSync('security', ['find-certificate', '-c', commonName, '-p'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']});
      subject = execFileSync('openssl', ['x509', '-noout', '-subject'], {input: pem, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore']});
    } catch {}
    const ouMatch = /\bOU=([A-Z0-9]{10})\b/.exec(subject);
    const teamId = ouMatch ? ouMatch[1] : null;
    if (!teamId) continue;
    const isDevId = /^Developer ID Application:/i.test(commonName);
    const isAppleDev = /^Apple Development:/i.test(commonName);
    if (!isDevId && !isAppleDev) continue;
    candidates.push({sha1, commonName, teamId, isDevId, isAppleDev});
  }
  if (!candidates.length) return null;
  if (preferredTeam) {
    const exact = candidates.find((c) => c.teamId === preferredTeam);
    if (exact) return exact;
  }

  // Prefer a team that already has a System Extension provisioning profile cached in Xcode.
  const profilesDir = path.join(os.homedir(), 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles');
  const sysextTeams = new Set();
  if (fs.existsSync(profilesDir)) {
    for (const file of fs.readdirSync(profilesDir)) {
      const full = path.join(profilesDir, file);
      try {
        const xml = execFileSync('openssl', ['smime', '-inform', 'DER', '-verify', '-noverify', '-in', full], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (!xml.includes('com.apple.developer.system-extension.install')) continue;
        const tm = /<key>com\.apple\.developer\.team-identifier<\/key>\s*<string>([A-Z0-9]{10})<\/string>/.exec(xml);
        if (tm) sysextTeams.add(tm[1]);
      } catch {}
    }
  }
  const withSysExt = candidates.find((c) => sysextTeams.has(c.teamId));
  return withSysExt || candidates.find((c) => c.isDevId) || candidates[0];
}

function generateXcodeProject(projectDir, teamId, version, {isDevId = false} = {}) {
  const projPath = path.join(projectDir, 'DJBridgeNetExt.xcodeproj');
  fs.mkdirSync(projPath, {recursive: true});

  const hostPlistPath = path.join(projectDir, 'HostInfo.plist');
  const plistTemplate = fs.readFileSync(path.join(repoRoot, 'native', 'launcher', 'macos', 'Info.plist.in'), 'utf8')
    .replaceAll('@VERSION@', version);
  fs.writeFileSync(hostPlistPath, plistTemplate);

  const neCapValue = isDevId ? 'app-proxy-provider-systemextension' : 'app-proxy-provider';
  const hostEntPath = path.join(projectDir, 'HostSigning.entitlements');
  fs.writeFileSync(hostEntPath, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>com.apple.developer.networking.networkextension</key>',
    '  <array><string>' + neCapValue + '</string></array>',
    '  <key>com.apple.developer.system-extension.install</key><true/>',
    '</dict></plist>\n',
  ].join('\n'));

  const extEntPath = path.join(projectDir, 'ExtSigning.entitlements');
  fs.writeFileSync(extEntPath, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>com.apple.developer.networking.networkextension</key>',
    '  <array><string>' + neCapValue + '</string></array>',
    '  <key>com.apple.security.app-sandbox</key><true/>',
    '  <key>com.apple.security.network.client</key><true/>',
    '</dict></plist>\n',
  ].join('\n'));

  const uid = (n) => 'BB000000000000000000' + n.toString(16).toUpperCase().padStart(4, '0');
  const mainM = path.join(repoRoot, 'native', 'launcher', 'macos', 'main.m');
  const hostBridgeSwift = path.join(here, 'Host', 'NetExtHostBridge.swift');
  const policySwift = path.join(here, 'Shared', 'BridgePolicy.swift');
  const extMainSwift = path.join(here, 'Extension', 'main.swift');
  const extProviderSwift = path.join(here, 'Extension', 'TransparentProxyProvider.swift');
  const extProxyMonSwift = path.join(here, 'Extension', 'SystemProxyMonitor.swift');
  const extPlist = path.join(here, 'Extension', 'Info.plist');
  const signIdentity = isDevId ? 'Developer ID Application' : 'Apple Development';

  const pbx = `// !$*UTF8*$!
{
  archiveVersion = 1;
  classes = {};
  objectVersion = 56;
  objects = {
    ${uid(1)} = {isa = PBXBuildFile; fileRef = ${uid(10)}; };
    ${uid(2)} = {isa = PBXBuildFile; fileRef = ${uid(11)}; };
    ${uid(3)} = {isa = PBXBuildFile; fileRef = ${uid(12)}; };
    ${uid(4)} = {isa = PBXBuildFile; fileRef = ${uid(12)}; };
    ${uid(5)} = {isa = PBXBuildFile; fileRef = ${uid(13)}; };
    ${uid(6)} = {isa = PBXBuildFile; fileRef = ${uid(14)}; };
    ${uid(7)} = {isa = PBXBuildFile; fileRef = ${uid(15)}; };
    ${uid(8)} = {isa = PBXBuildFile; fileRef = ${uid(21)}; settings = {ATTRIBUTES = (RemoveHeadersOnCopy, ); }; };

    ${uid(10)} = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; name = main.m; path = "${mainM}"; sourceTree = "<absolute>"; };
    ${uid(11)} = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = NetExtHostBridge.swift; path = "${hostBridgeSwift}"; sourceTree = "<absolute>"; };
    ${uid(12)} = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = BridgePolicy.swift; path = "${policySwift}"; sourceTree = "<absolute>"; };
    ${uid(13)} = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = main.swift; path = "${extMainSwift}"; sourceTree = "<absolute>"; };
    ${uid(14)} = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = TransparentProxyProvider.swift; path = "${extProviderSwift}"; sourceTree = "<absolute>"; };
    ${uid(15)} = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = SystemProxyMonitor.swift; path = "${extProxyMonSwift}"; sourceTree = "<absolute>"; };

    ${uid(20)} = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = "DJ Streaming Bridge.app"; sourceTree = BUILT_PRODUCTS_DIR; };
    ${uid(21)} = {isa = PBXFileReference; explicitFileType = "wrapper.system-extension"; includeInIndex = 0; path = "com.opendeck.djmusicbridge.netext.systemextension"; sourceTree = BUILT_PRODUCTS_DIR; };

    ${uid(30)} = {
      isa = PBXCopyFilesBuildPhase;
      buildActionMask = 2147483647;
      dstPath = "$(CONTENTS_FOLDER_PATH)/Library/SystemExtensions";
      dstSubfolderSpec = 16;
      files = (${uid(8)}, );
      name = "Embed System Extensions";
      runOnlyForDeploymentPostprocessing = 0;
    };

    ${uid(31)} = {isa = PBXGroup; children = (${uid(10)}, ${uid(11)}, ${uid(12)}, ${uid(13)}, ${uid(14)}, ${uid(15)}, ${uid(32)}); sourceTree = "<group>"; };
    ${uid(32)} = {isa = PBXGroup; children = (${uid(20)}, ${uid(21)}); name = Products; sourceTree = "<group>"; };

    ${uid(40)} = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (${uid(1)}, ${uid(2)}, ${uid(3)}); runOnlyForDeploymentPostprocessing = 0; };
    ${uid(41)} = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (${uid(4)}, ${uid(5)}, ${uid(6)}, ${uid(7)}); runOnlyForDeploymentPostprocessing = 0; };

    ${uid(50)} = {isa = PBXContainerItemProxy; containerPortal = ${uid(60)}; proxyType = 1; remoteGlobalIDString = ${uid(52)}; remoteInfo = NetExt; };
    ${uid(51)} = {isa = PBXTargetDependency; target = ${uid(52)}; targetProxy = ${uid(50)}; };

    ${uid(53)} = {
      isa = PBXNativeTarget;
      buildConfigurationList = ${uid(70)};
      buildPhases = (${uid(40)}, ${uid(30)});
      buildRules = ();
      dependencies = (${uid(51)}, );
      name = HostApp;
      productName = "DJ Streaming Bridge";
      productReference = ${uid(20)};
      productType = "com.apple.product-type.application";
    };

    ${uid(52)} = {
      isa = PBXNativeTarget;
      buildConfigurationList = ${uid(71)};
      buildPhases = (${uid(41)}, );
      buildRules = ();
      dependencies = ();
      name = NetExt;
      productName = "com.opendeck.djmusicbridge.netext";
      productReference = ${uid(21)};
      productType = "com.apple.product-type.system-extension";
    };

    ${uid(60)} = {
      isa = PBXProject;
      attributes = {
        BuildIndependentTargetsInParallel = 1;
        LastUpgradeCheck = 1600;
        TargetAttributes = {
          ${uid(53)} = {ProvisioningStyle = Automatic; DevelopmentTeam = ${teamId}; };
          ${uid(52)} = {ProvisioningStyle = Automatic; DevelopmentTeam = ${teamId}; };
        };
      };
      buildConfigurationList = ${uid(72)};
      compatibilityVersion = "Xcode 14.0";
      developmentRegion = "zh-Hans";
      hasScannedForEncodings = 0;
      knownRegions = (en, "zh-Hans");
      mainGroup = ${uid(31)};
      productRefGroup = ${uid(32)};
      projectDirPath = "";
      projectRoot = "";
      targets = (${uid(53)}, ${uid(52)});
    };

    ${uid(70)} = {isa = XCConfigurationList; buildConfigurations = (${uid(80)}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; };
    ${uid(71)} = {isa = XCConfigurationList; buildConfigurations = (${uid(81)}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; };
    ${uid(72)} = {isa = XCConfigurationList; buildConfigurations = (${uid(82)}, ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; };

    ${uid(80)} = {
      isa = XCBuildConfiguration;
      buildSettings = {
        ALWAYS_SEARCH_USER_PATHS = NO;
        CLANG_ENABLE_MODULES = YES;
        CLANG_ENABLE_OBJC_ARC = YES;
        CODE_SIGN_ENTITLEMENTS = "${hostEntPath}";
        CODE_SIGN_IDENTITY = "${signIdentity}";
        CODE_SIGN_STYLE = Automatic;
        CURRENT_PROJECT_VERSION = "${version}";
        DEVELOPMENT_TEAM = ${teamId};
        ENABLE_HARDENED_RUNTIME = YES;
        GCC_PREPROCESSOR_DEFINITIONS = ("BRIDGE_ENABLE_NETEXT=1", "$(inherited)");
        INFOPLIST_FILE = "${hostPlistPath}";
        MACOSX_DEPLOYMENT_TARGET = 12.0;
        MARKETING_VERSION = "${version}";
        PRODUCT_BUNDLE_IDENTIFIER = com.opendeck.djmusicbridge;
        PRODUCT_MODULE_NAME = DJStreamingBridgeHost;
        PRODUCT_NAME = "DJ Streaming Bridge";
        SWIFT_VERSION = 5.0;
      };
      name = Release;
    };

    ${uid(81)} = {
      isa = XCBuildConfiguration;
      buildSettings = {
        ALWAYS_SEARCH_USER_PATHS = NO;
        CLANG_ENABLE_MODULES = YES;
        CODE_SIGN_ENTITLEMENTS = "${extEntPath}";
        CODE_SIGN_IDENTITY = "${signIdentity}";
        CODE_SIGN_STYLE = Automatic;
        CURRENT_PROJECT_VERSION = "${version}";
        DEVELOPMENT_TEAM = ${teamId};
        ENABLE_HARDENED_RUNTIME = YES;
        INFOPLIST_FILE = "${extPlist}";
        MACOSX_DEPLOYMENT_TARGET = 12.0;
        MARKETING_VERSION = "${version}";
        PRODUCT_BUNDLE_IDENTIFIER = com.opendeck.djmusicbridge.netext;
        PRODUCT_MODULE_NAME = DJBridgeNetExt;
        PRODUCT_NAME = "com.opendeck.djmusicbridge.netext";
        SKIP_INSTALL = YES;
        SWIFT_VERSION = 5.0;
      };
      name = Release;
    };

    ${uid(82)} = {
      isa = XCBuildConfiguration;
      buildSettings = {
        ALWAYS_SEARCH_USER_PATHS = NO;
        ARCHS = arm64;
        MACOSX_DEPLOYMENT_TARGET = 12.0;
        ONLY_ACTIVE_ARCH = YES;
        SDKROOT = macosx;
      };
      name = Release;
    };
  };
  rootObject = ${uid(60)};
}
`;
  fs.writeFileSync(path.join(projPath, 'project.pbxproj'), pbx);
  return {projPath, hostEntPath, extEntPath};
}

function buildSignedNetExt(options = {}) {
  if (process.platform !== 'darwin') {
    return {built: false, reason: 'not_darwin'};
  }
  const signing = detectSigningIdentityAndTeam(options.teamId);
  if (!signing) {
    return {built: false, reason: 'no_apple_developer_identity'};
  }

  fs.rmSync(outRoot, {recursive: true, force: true});
  fs.rmSync(distRoot, {recursive: true, force: true});
  fs.mkdirSync(outRoot, {recursive: true});
  fs.mkdirSync(distRoot, {recursive: true});

  const {projPath, hostEntPath} = generateXcodeProject(outRoot, signing.teamId, pkg.version, {isDevId: signing.isDevId});
  const symRoot = path.join(outRoot, 'Products');

  console.log(`正在使用 Xcode 签名构建 macOS 透明代理系统扩展（团队 ${signing.teamId} - ${signing.commonName}）...`);
  run('xcodebuild', [
    '-project', projPath,
    '-target', 'HostApp',
    '-configuration', 'Release',
    `SYMROOT=${symRoot}`,
    '-allowProvisioningUpdates',
    'build',
  ]);

  const builtApp = path.join(symRoot, 'Release', 'DJ Streaming Bridge.app');
  const builtLauncher = path.join(builtApp, 'Contents', 'MacOS', 'DJ Streaming Bridge');
  const builtProfile = path.join(builtApp, 'Contents', 'embedded.provisionprofile');
  const builtExt = path.join(builtApp, 'Contents', 'Library', 'SystemExtensions', 'com.opendeck.djmusicbridge.netext.systemextension');

  if (!fs.existsSync(builtLauncher) || !fs.existsSync(builtExt) || !fs.existsSync(builtProfile)) {
    throw new Error('Xcode 构建产物不完整，缺少透明代理扩展或描述文件');
  }

  fs.cpSync(builtApp, path.join(distRoot, 'DJ Streaming Bridge.app'), {recursive: true});
  fs.copyFileSync(hostEntPath, path.join(distRoot, 'HostSigning.entitlements'));
  const meta = {
    teamId: signing.teamId,
    sha1: signing.sha1,
    commonName: signing.commonName,
    isDevId: signing.isDevId,
    version: pkg.version,
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(distRoot, 'signing-meta.json'), JSON.stringify(meta, null, 2) + '\n');
  console.log('已生成已签名的 macOS 宿主骨架与透明代理扩展：' + path.join(distRoot, 'DJ Streaming Bridge.app'));
  return {built: true, distRoot, signing: meta};
}

function signAssembledMacAppBundle(appBundle, signingMeta, hostEntPath) {
  const contents = path.join(appBundle, 'Contents');
  const nodeEnt = path.join(here, 'NodeRuntime.entitlements');
  const signOne = (target, ent = null) => {
    if (!fs.existsSync(target)) return;
    const args = ['--force', '--sign', signingMeta.sha1, '-o', 'runtime', '--timestamp=none'];
    if (ent) args.push('--entitlements', ent);
    args.push(target);
    run('codesign', args);
  };

  // Sign nested Mach-O binaries inside-out (never touch Contents/Library/SystemExtensions which Xcode already signed with its own profile).
  const appRoot = path.join(contents, 'Resources', 'app');
  const walkMachO = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.bundle')) {
          const innerBin = path.join(full, 'Contents', 'MacOS', path.basename(entry.name, '.bundle'));
          if (fs.existsSync(innerBin)) signOne(innerBin);
          signOne(full);
          continue;
        }
        walkMachO(full);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          if ((st.mode & 0o111) !== 0 && !full.endsWith('.sh') && !full.endsWith('.js')) {
            const fd = fs.openSync(full, 'r');
            const magic = Buffer.alloc(4);
            fs.readSync(fd, magic, 0, 4, 0);
            fs.closeSync(fd);
            const hex = magic.toString('hex');
            if (['cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe'].includes(hex)) {
              signOne(full);
            }
          }
        } catch {}
      }
    }
  };
  walkMachO(appRoot);

  signOne(path.join(contents, 'Runtime', 'ffmpeg'));
  signOne(path.join(contents, 'Runtime', 'ffprobe'));
  signOne(path.join(contents, 'Runtime', 'node'), nodeEnt);

  // Finally sign the outer Host .app bundle WITHOUT --deep so the SystemExtension keeps its own profile & entitlements.
  signOne(appBundle, hostEntPath);
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=1', appBundle]);
}

if (require.main === module) {
  const requireSigned = process.argv.includes('--require-signed');
  const res = buildSignedNetExt();
  if (!res.built) {
    if (requireSigned) {
      console.error('未检测到可用的 Apple 开发者签名证书：' + res.reason);
      process.exit(1);
    }
    console.log('跳过 macOS Network Extension 签名构建（' + res.reason + '），将使用标准网关模式。');
  }
}

module.exports = {
  detectSigningIdentityAndTeam,
  buildSignedNetExt,
  signAssembledMacAppBundle,
};
