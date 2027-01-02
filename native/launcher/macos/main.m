#import <Cocoa/Cocoa.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/file.h>
#include <unistd.h>

#if BRIDGE_ENABLE_NETEXT
@interface BridgeNetExtController : NSObject
+ (instancetype)shared;
- (NSString *)startServerWithStateDir:(NSString *)stateDir;
- (void)stopTunnelOnQuit;
@end
#endif

static NSString *gAppBundleDir(void) {
  return [[NSBundle mainBundle] bundlePath];
}

static NSString *gNodeBinaryPath(void) {
  return [gAppBundleDir() stringByAppendingPathComponent:@"Contents/Runtime/node"];
}

static NSString *gCliScriptPath(void) {
  return [gAppBundleDir() stringByAppendingPathComponent:@"Contents/Resources/app/cli.js"];
}

static NSString *gResolveStateDir(void) {
  NSString *envDir = [[[NSProcessInfo processInfo] environment] objectForKey:@"BRIDGE_STATE_DIR"];
  if (envDir.length > 0) return envDir;

  NSFileManager *fm = [NSFileManager defaultManager];
  NSString *bundlePath = gAppBundleDir();
  NSString *parentDir = [bundlePath stringByDeletingLastPathComponent];
  BOOL translocated = [bundlePath containsString:@"/AppTranslocation/"];
  BOOL inApplications = [parentDir isEqualToString:@"/Applications"] || [parentDir hasSuffix:@"/Applications"];
  NSString *portablePlugins = [parentDir stringByAppendingPathComponent:@"plugins"];
  BOOL isDir = NO;
  if (!translocated && !inApplications &&
      [fm fileExistsAtPath:portablePlugins isDirectory:&isDir] && isDir &&
      [fm isWritableFileAtPath:parentDir]) {
    return parentDir;
  }

  NSArray<NSString *> *paths = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES);
  NSString *base = paths.count > 0 ? paths[0] : [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support"];
  NSString *nextDir = [base stringByAppendingPathComponent:@"DJ Streaming Bridge"];
  NSString *legacyDir = [base stringByAppendingPathComponent:@"DJ Music Bridge"];
  if (![fm fileExistsAtPath:nextDir] && [fm fileExistsAtPath:legacyDir]) {
    return legacyDir;
  }
  return nextDir;
}

static void gEnsureDir(NSString *dir) {
  [[NSFileManager defaultManager] createDirectoryAtPath:dir
                            withIntermediateDirectories:YES
                                             attributes:nil
                                                  error:nil];
}

@interface BridgeAppDelegate : NSObject <NSApplicationDelegate>
@property (nonatomic, strong) NSStatusItem *statusItem;
@property (nonatomic, strong) NSMenuItem *gatewayStatusItem;
@property (nonatomic, strong) NSMenuItem *gatewayToggleItem;
@property (nonatomic, copy) NSString *gatewayState;
@property (nonatomic, strong) NSMutableString *stdoutBuffer;
@property (nonatomic, strong) NSTask *nodeTask;
@property (nonatomic, strong) NSPipe *stdinPipe;
@property (nonatomic, strong) NSPipe *stdoutPipe;
@property (nonatomic, strong) NSPipe *stderrPipe;
@property (nonatomic, strong) NSFileHandle *logHandle;
@property (nonatomic, strong) NSMutableString *recentErrors;
@property (nonatomic, copy) NSString *stateDir;
@property (nonatomic, copy) NSString *pluginsDir;
@property (nonatomic, copy) NSString *netextSocketPath;
@property (nonatomic, assign) int lockFd;
@property (nonatomic, assign) BOOL shuttingDown;
@property (nonatomic, assign) BOOL panelReady;
@property (nonatomic, strong) dispatch_source_t sigUsr1Source;
@end

@implementation BridgeAppDelegate

- (void)writeLog:(NSString *)line {
  if (!self.logHandle || !line.length) return;
  NSData *data = [line dataUsingEncoding:NSUTF8StringEncoding];
  @try { [self.logHandle writeData:data]; } @catch (NSException *ignored) {}
}

- (void)sendCommand:(NSString *)cmd {
  if (self.shuttingDown || !self.nodeTask.isRunning || !self.stdinPipe) return;
  NSData *data = [[cmd stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
  NSError *error = nil;
  if (![self.stdinPipe.fileHandleForWriting writeData:data error:&error]) {
    [self writeLog:[NSString stringWithFormat:@"发送后台指令失败：%@\n", error.localizedDescription]];
  }
}

- (BOOL)acquireSingleInstanceLock {
  NSString *lockDir = [self.stateDir stringByAppendingPathComponent:@".state"];
  gEnsureDir(lockDir);
  NSString *lockPath = [lockDir stringByAppendingPathComponent:@"app.lock"];
  int fd = open(lockPath.fileSystemRepresentation, O_CREAT | O_RDWR, 0600);
  if (fd < 0) return YES;

  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    char buf[64] = {0};
    ssize_t n = pread(fd, buf, sizeof(buf) - 1, 0);
    if (n > 0) {
      pid_t existing = (pid_t)strtol(buf, NULL, 10);
      if (existing > 1) kill(existing, SIGUSR1);
    }
    close(fd);
    return NO;
  }

  ftruncate(fd, 0);
  NSString *pidStr = [NSString stringWithFormat:@"%d\n", getpid()];
  NSData *pidData = [pidStr dataUsingEncoding:NSUTF8StringEncoding];
  (void)pwrite(fd, pidData.bytes, pidData.length, 0);
  self.lockFd = fd;
  return YES;
}

- (NSMenu *)openMenu {
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@"DJ Streaming Bridge"];
  NSMenuItem *openItem = [[NSMenuItem alloc] initWithTitle:@"打开控制面板" action:@selector(openControlPanel:) keyEquivalent:@""];
  openItem.target = self;
  [menu addItem:openItem];

  NSMenuItem *syncItem = [[NSMenuItem alloc] initWithTitle:@"同步流媒体曲库至DJ软件" action:@selector(syncCatalog:) keyEquivalent:@""];
  syncItem.target = self;
  [menu addItem:syncItem];

  NSMenuItem *pluginsItem = [[NSMenuItem alloc] initWithTitle:@"打开插件目录..." action:@selector(openPluginsFolder:) keyEquivalent:@""];
  pluginsItem.target = self;
  [menu addItem:pluginsItem];
  return menu;
}

- (NSMenu *)applicationDockMenu:(NSApplication *)sender {
  // AppKit already supplies the system Quit command for a regular Dock app.
  return self.shuttingDown ? nil : [self openMenu];
}

- (NSImage *)loadMenuBarIcon {
  NSString *iconPath = [[NSBundle mainBundle] pathForResource:@"MenuBarIcon" ofType:@"png"];
  NSImage *img = iconPath ? [[NSImage alloc] initWithContentsOfFile:iconPath] : nil;
  if (!img) img = [NSApp.applicationIconImage copy];
  if (img) {
    [img setTemplate:NO];
    [img setSize:NSMakeSize(18.0, 18.0)];
  }
  return img;
}

- (void)setStatusBarTitle:(NSString *)title alpha:(CGFloat)alpha {
  NSStatusBarButton *btn = self.statusItem.button;
  if (!btn) return;
  if (btn.image) {
    if (title.length > 0) {
      btn.imagePosition = NSImageLeft;
      btn.title = title;
    } else {
      btn.imagePosition = NSImageOnly;
      btn.title = @"";
    }
  } else {
    btn.imagePosition = NSNoImage;
    btn.title = title.length > 0 ? [@"DJ 串流桥" stringByAppendingString:title] : @"DJ 串流桥";
  }
  btn.alphaValue = alpha;
}

- (void)applyGatewayState:(NSString *)nextState {
  if (!nextState.length || self.shuttingDown) return;
  self.gatewayState = nextState;
  NSStatusBarButton *btn = self.statusItem.button;
  if ([nextState isEqualToString:@"running-netext"]) {
    [self setStatusBarTitle:@"" alpha:1.0];
    btn.toolTip = @"DJ 串流桥（DJ Streaming Bridge）运行中 - 进程透明接管已连接（免改 hosts / 兼容代理）";
    self.gatewayStatusItem.title = @"● 曲库网关：运行中（进程透明接管）";
    self.gatewayToggleItem.title = @"停止透明接管网关";
    self.gatewayToggleItem.enabled = YES;
  } else if ([nextState isEqualToString:@"running"]) {
    [self setStatusBarTitle:@"" alpha:1.0];
    btn.toolTip = @"DJ 串流桥（DJ Streaming Bridge）运行中 · 443 曲库网关已连接";
    self.gatewayStatusItem.title = @"● 曲库网关：运行中（443）";
    self.gatewayToggleItem.title = @"停止网关并还原网络";
    self.gatewayToggleItem.enabled = YES;
  } else if ([nextState isEqualToString:@"stopping"]) {
    [self setStatusBarTitle:@" 停止中…" alpha:0.85];
    btn.toolTip = @"正在停止 443 网关并还原 hosts…";
    self.gatewayStatusItem.title = @"◐ 正在停止网关并还原网络…";
    self.gatewayToggleItem.title = @"正在停止网关并还原网络…";
    self.gatewayToggleItem.enabled = NO;
  } else if ([nextState isEqualToString:@"starting"]) {
    [self setStatusBarTitle:@" 连接中…" alpha:0.85];
    btn.toolTip = @"正在连接 443 曲库网关…";
    self.gatewayStatusItem.title = @"◐ 正在连接曲库网关…";
    self.gatewayToggleItem.title = @"正在连接曲库网关…";
    self.gatewayToggleItem.enabled = NO;
  } else {
    [self setStatusBarTitle:@"" alpha:0.45];
    btn.toolTip = @"DJ 串流桥（DJ Streaming Bridge）后台运行中 · 曲库网关已停止（网络已还原）";
    self.gatewayStatusItem.title = @"○ 曲库网关：已停止（网络已还原）";
    self.gatewayToggleItem.title = @"重新启动曲库网关";
    self.gatewayToggleItem.enabled = YES;
  }
}

- (void)setupStatusBar {
  self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
  NSStatusBarButton *btn = self.statusItem.button;
  NSImage *logo = [self loadMenuBarIcon];
  if (logo) {
    btn.image = logo;
    btn.imageScaling = NSImageScaleProportionallyUpOrDown;
  }
  [self setStatusBarTitle:@"" alpha:1.0];
  btn.toolTip = @"DJ 串流桥（DJ Streaming Bridge）运行中。右键点按 Dock 图标，选择「退出」可停止后台服务。";

  NSMenu *menu = [[NSMenu alloc] initWithTitle:@"DJ Streaming Bridge"];
  menu.autoenablesItems = NO;

  self.gatewayStatusItem = [[NSMenuItem alloc] initWithTitle:@"○ 曲库网关：初始化中…" action:nil keyEquivalent:@""];
  self.gatewayStatusItem.enabled = NO;
  [menu addItem:self.gatewayStatusItem];
  [menu addItem:[NSMenuItem separatorItem]];

  NSMenuItem *openItem = [[NSMenuItem alloc] initWithTitle:@"打开控制面板" action:@selector(openControlPanel:) keyEquivalent:@""];
  openItem.target = self;
  [menu addItem:openItem];

  NSMenuItem *syncItem = [[NSMenuItem alloc] initWithTitle:@"同步流媒体曲库至DJ软件" action:@selector(syncCatalog:) keyEquivalent:@""];
  syncItem.target = self;
  [menu addItem:syncItem];

  NSMenuItem *pluginsItem = [[NSMenuItem alloc] initWithTitle:@"打开插件目录..." action:@selector(openPluginsFolder:) keyEquivalent:@""];
  pluginsItem.target = self;
  [menu addItem:pluginsItem];

  [menu addItem:[NSMenuItem separatorItem]];
  self.gatewayToggleItem = [[NSMenuItem alloc] initWithTitle:@"停止网关并还原网络" action:@selector(toggleGateway:) keyEquivalent:@""];
  self.gatewayToggleItem.target = self;
  [menu addItem:self.gatewayToggleItem];

  [menu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *quitItem = [[NSMenuItem alloc] initWithTitle:@"退出 DJ 串流桥" action:@selector(terminate:) keyEquivalent:@"q"];
  quitItem.target = NSApp;
  [menu addItem:quitItem];

  self.statusItem.menu = menu;
  self.gatewayState = @"stopped";
}

- (void)setupMainMenu {
  NSMenu *mainMenu = [[NSMenu alloc] init];
  NSMenuItem *appItem = [[NSMenuItem alloc] init];
  [mainMenu addItem:appItem];
  NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"DJ Streaming Bridge"];
  NSMenuItem *openItem = [[NSMenuItem alloc] initWithTitle:@"打开控制面板" action:@selector(openControlPanel:) keyEquivalent:@"o"];
  openItem.target = self;
  [appMenu addItem:openItem];
  [appMenu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *quitItem = [[NSMenuItem alloc] initWithTitle:@"退出 DJ 串流桥" action:@selector(terminate:) keyEquivalent:@"q"];
  quitItem.target = NSApp;
  [appMenu addItem:quitItem];
  appItem.submenu = appMenu;
  [NSApp setMainMenu:mainMenu];
}

- (void)showFatalAlert:(NSString *)title detail:(NSString *)detail {
  dispatch_async(dispatch_get_main_queue(), ^{
    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleCritical;
    alert.messageText = title;
    alert.informativeText = detail ?: @"请查看日志或运行「紧急还原系统网络.command」。";
    [alert addButtonWithTitle:@"好"];
    [alert runModal];
    [NSApp terminate:nil];
  });
}

- (void)startBackend {
  NSString *nodePath = gNodeBinaryPath();
  NSString *cliPath = gCliScriptPath();
  NSFileManager *fm = [NSFileManager defaultManager];
  if (![fm isExecutableFileAtPath:nodePath]) {
    [self showFatalAlert:@"找不到内置运行环境" detail:[@"缺少内置 Node 运行时：" stringByAppendingString:nodePath]];
    return;
  }
  if (![fm fileExistsAtPath:cliPath]) {
    [self showFatalAlert:@"找不到主程序文件" detail:[@"缺少主入口：" stringByAppendingString:cliPath]];
    return;
  }

  NSString *logDir = [self.stateDir stringByAppendingPathComponent:@".state"];
  gEnsureDir(logDir);
  NSString *logPath = [logDir stringByAppendingPathComponent:@"app.log"];
  if (![fm fileExistsAtPath:logPath]) [fm createFileAtPath:logPath contents:nil attributes:nil];
  self.logHandle = [NSFileHandle fileHandleForWritingAtPath:logPath];
  [self.logHandle truncateFileAtOffset:0];
  self.recentErrors = [NSMutableString string];

  NSTask *task = [[NSTask alloc] init];
  task.executableURL = [NSURL fileURLWithPath:nodePath];
  task.arguments = @[cliPath, @"panel", @"--port", @"0"];
  task.currentDirectoryURL = [NSURL fileURLWithPath:[cliPath stringByDeletingLastPathComponent]];

  NSMutableDictionary *env = [NSMutableDictionary dictionaryWithDictionary:[[NSProcessInfo processInfo] environment]];
  env[@"BRIDGE_STATE_DIR"] = self.stateDir;
  env[@"BRIDGE_APP_MODE"] = @"1";
  if (self.netextSocketPath.length > 0) {
    env[@"BRIDGE_NETEXT_SOCK"] = self.netextSocketPath;
  }
  NSString *nodeDir = [nodePath stringByDeletingLastPathComponent];
  NSString *curPath = env[@"PATH"] ?: @"/usr/bin:/bin:/usr/sbin:/sbin";
  env[@"PATH"] = [NSString stringWithFormat:@"%@:/opt/homebrew/bin:/usr/local/bin:%@", nodeDir, curPath];
  task.environment = env;

  self.stdinPipe = [NSPipe pipe];
  fcntl(self.stdinPipe.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1);
  self.stdoutPipe = [NSPipe pipe];
  self.stderrPipe = [NSPipe pipe];
  task.standardInput = self.stdinPipe;
  task.standardOutput = self.stdoutPipe;
  task.standardError = self.stderrPipe;

  __weak typeof(self) weakSelf = self;
  self.stdoutBuffer = [NSMutableString string];
  self.stdoutPipe.fileHandleForReading.readabilityHandler = ^(NSFileHandle *h) {
    NSData *d = [h availableData];
    if (d.length == 0) { h.readabilityHandler = nil; return; }
    NSString *s = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
    if (!s) return;
    [weakSelf writeLog:s];
    if ([s containsString:@"控制面板 http://127.0.0.1:"]) {
      weakSelf.panelReady = YES;
    }
    @synchronized (weakSelf.stdoutBuffer) {
      [weakSelf.stdoutBuffer appendString:s];
      NSRange nl;
      while ((nl = [weakSelf.stdoutBuffer rangeOfString:@"\n"]).location != NSNotFound) {
        NSString *line = [[weakSelf.stdoutBuffer substringToIndex:nl.location]
          stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        [weakSelf.stdoutBuffer deleteCharactersInRange:NSMakeRange(0, nl.location + 1)];
        NSString *prefix = @"[bridge-state] gateway=";
        if ([line hasPrefix:prefix]) {
          NSString *st = [line substringFromIndex:prefix.length];
          dispatch_async(dispatch_get_main_queue(), ^{
            [weakSelf applyGatewayState:st];
          });
        }
      }
    }
  };
  self.stderrPipe.fileHandleForReading.readabilityHandler = ^(NSFileHandle *h) {
    NSData *d = [h availableData];
    if (d.length == 0) { h.readabilityHandler = nil; return; }
    NSString *s = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
    if (!s) return;
    [weakSelf writeLog:s];
    @synchronized (weakSelf.recentErrors) {
      [weakSelf.recentErrors appendString:s];
      if (weakSelf.recentErrors.length > 1200) {
        [weakSelf.recentErrors deleteCharactersInRange:NSMakeRange(0, weakSelf.recentErrors.length - 1200)];
      }
    }
  };

  task.terminationHandler = ^(NSTask *ended) {
    [weakSelf performSelectorOnMainThread:@selector(backendDidExit:) withObject:ended
                           waitUntilDone:NO modes:@[NSRunLoopCommonModes, NSModalPanelRunLoopMode]];
  };

  NSError *launchErr = nil;
  if (![task launchAndReturnError:&launchErr]) {
    [self showFatalAlert:@"无法启动 DJ 串流桥" detail:launchErr.localizedDescription];
    return;
  }
  self.nodeTask = task;
}

- (void)backendDidExit:(NSTask *)ended {
  self.stdoutPipe.fileHandleForReading.readabilityHandler = nil;
  self.stderrPipe.fileHandleForReading.readabilityHandler = nil;
  if (self.shuttingDown) {
    [NSApp replyToApplicationShouldTerminate:YES];
    return;
  }
  int code = ended.terminationStatus;
  if (self.panelReady && code == 0) {
    [NSApp terminate:nil];
    return;
  }
  NSString *errText = nil;
  @synchronized (self.recentErrors) {
    errText = [self.recentErrors stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
  }
  if (!errText.length) errText = [NSString stringWithFormat:@"后台服务意外退出（退出码 %d）。", code];
  [self showFatalAlert:@"DJ 串流桥启动失败" detail:errText];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  self.stateDir = gResolveStateDir();
  self.pluginsDir = [self.stateDir stringByAppendingPathComponent:@"plugins"];
  gEnsureDir(self.pluginsDir);

  if (![self acquireSingleInstanceLock]) {
    [NSApp terminate:nil];
    return;
  }

#if BRIDGE_ENABLE_NETEXT
  self.netextSocketPath = [[BridgeNetExtController shared] startServerWithStateDir:self.stateDir];
#endif

  signal(SIGUSR1, SIG_IGN);
  self.sigUsr1Source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGUSR1, 0, dispatch_get_main_queue());
  __weak typeof(self) weakSelf = self;
  dispatch_source_set_event_handler(self.sigUsr1Source, ^{
    [weakSelf sendCommand:@"open"];
  });
  dispatch_resume(self.sigUsr1Source);

  [self setupMainMenu];
  [self setupStatusBar];
  [self startBackend];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
  [self sendCommand:@"open"];
  return NO;
}

- (IBAction)openControlPanel:(id)sender {
  [self sendCommand:@"open"];
}

- (IBAction)syncCatalog:(id)sender {
  [self sendCommand:@"sync-catalog"];
}

- (IBAction)openPluginsFolder:(id)sender {
  gEnsureDir(self.pluginsDir);
  [[NSWorkspace sharedWorkspace] openURL:[NSURL fileURLWithPath:self.pluginsDir]];
}

- (IBAction)toggleGateway:(id)sender {
  if ([self.gatewayState isEqualToString:@"running"] || [self.gatewayState isEqualToString:@"running-netext"]) {
    [self applyGatewayState:@"stopping"];
    [self sendCommand:@"restore"];
  } else if ([self.gatewayState isEqualToString:@"stopped"]) {
    [self applyGatewayState:@"starting"];
    [self sendCommand:@"start-gateway"];
  }
}

- (void)signalBackend:(NSNumber *)signalNumber {
  NSTask *task = self.nodeTask;
  if (!task.isRunning || task.processIdentifier <= 1) return;
  // Signal just the child, never its process group or an application it opened.
  int sig = signalNumber.intValue;
  if (kill(task.processIdentifier, sig) != 0 && errno != ESRCH) {
    [self writeLog:[NSString stringWithFormat:@"停止后台服务失败：%s\n", strerror(errno)]];
    if (sig == SIGKILL) {
      self.shuttingDown = NO;
      self.statusItem.button.enabled = YES;
      [self setStatusBarTitle:@" 退出失败" alpha:1.0];
      NSApp.dockTile.badgeLabel = nil;
      [NSApp replyToApplicationShouldTerminate:NO];
    }
  }
  if (sig == SIGTERM) {
    [self performSelector:@selector(signalBackend:) withObject:@(SIGKILL) afterDelay:2.0
                  inModes:@[NSRunLoopCommonModes, NSModalPanelRunLoopMode]];
  }
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
  if (self.shuttingDown) return NSTerminateLater;
  if (!self.nodeTask.isRunning) return NSTerminateNow;
  [self setStatusBarTitle:@" 退出中…" alpha:0.7];
  self.statusItem.button.enabled = NO;
  sender.dockTile.badgeLabel = @"退出中";
  [self sendCommand:@"shutdown"];
  self.shuttingDown = YES;
  NSError *error = nil;
  if (![self.stdinPipe.fileHandleForWriting closeAndReturnError:&error]) {
    [self writeLog:[NSString stringWithFormat:@"关闭后台指令管道失败：%@\n", error.localizedDescription]];
  }
  [self performSelector:@selector(signalBackend:) withObject:@(SIGTERM) afterDelay:8.0
                inModes:@[NSRunLoopCommonModes, NSModalPanelRunLoopMode]];
  return NSTerminateLater;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
#if BRIDGE_ENABLE_NETEXT
  [[BridgeNetExtController shared] stopTunnelOnQuit];
#endif
  if (self.lockFd >= 0) {
    flock(self.lockFd, LOCK_UN);
    close(self.lockFd);
    self.lockFd = -1;
  }
}

@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc > 1 && ((argv[1][0] == '-' && strncmp(argv[1], "-psn_", 5) != 0) || strcmp(argv[1], "route") == 0 || strcmp(argv[1], "host") == 0)) {
      NSString *nodePath = gNodeBinaryPath();
      NSString *cliPath = gCliScriptPath();
      NSString *stateDir = gResolveStateDir();
      setenv("BRIDGE_STATE_DIR", stateDir.fileSystemRepresentation, 0);
      char **childArgv = calloc((size_t)argc + 2, sizeof(char *));
      childArgv[0] = (char *)nodePath.fileSystemRepresentation;
      childArgv[1] = (char *)cliPath.fileSystemRepresentation;
      for (int i = 1; i < argc; i += 1) childArgv[i + 1] = (char *)argv[i];
      childArgv[argc + 1] = NULL;
      execv(childArgv[0], childArgv);
      return 1;
    }

    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyRegular];
    BridgeAppDelegate *delegate = [[BridgeAppDelegate alloc] init];
    delegate.lockFd = -1;
    [app setDelegate:delegate];
    [app run];
  }
  return 0;
}
