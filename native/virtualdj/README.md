# VirtualDJ 在线曲库插件

这个目录是给 VirtualDJ 用的本地 OnlineSource 插件。它只访问本机回环上的曲库宿主，不链接第三方库。

## 编译

在仓库根目录执行：

```bash
npm run build:virtualdj
```

需要 CMake 和当前系统的 C++17 编译器。macOS 产物是 `native/virtualdj/build/DJMusicBridge.bundle`，Windows x64 产物是 `DJMusicBridge.dll`。已经有厂商 SDK 时，可以在 CMake 配置里加上 `-DVDJ_SDK_DIR=/path/to/sdk` 改用那套头文件。

## 安装

- macOS Apple Silicon：`~/Library/Application Support/VirtualDJ/PluginsMacArm/OnlineSources`
- Windows x64：`Documents\VirtualDJ\Plugins64\OnlineSources`

把编译出的 `DJMusicBridge.bundle` 或 `DJMusicBridge.dll` 放到对应的 `OnlineSources` 目录，然后重启 VirtualDJ。插件通过环境变量 `BRIDGE_PORT` 连接本机宿主，缺省端口是 `17650`。

## Free 与 Home Plus

Free 和 Home Plus 不能加载本地 OnlineSource 插件。这两档继续走统一宿主的 443 入口：由宿主按已登记的客户端提供曲库，不需要把插件拷进 VirtualDJ 目录。
