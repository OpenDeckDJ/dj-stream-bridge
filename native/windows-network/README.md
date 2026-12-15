# Windows 网络集成边界

控制面板和 VirtualDJ 原生插件属于 W0，不需要驱动。没有签名驱动时保持这个模式。

## W0

原生插件放进 `Documents\VirtualDJ\Plugins64\OnlineSources`。控制面板只监听 `127.0.0.1`。这一阶段不安装过滤驱动，也不改系统代理。

## W1

WinDivert 只作为授权实验环境里的原型。用 `FLOW` 层观察连接，再用 `SOCKET` 层把流关联到 PID，然后交给 `include/redirect_policy.h` 判断。实验进程必须能被策略点名，并且退出时关闭自己打开的 WinDivert 句柄。不要在这一阶段安装开机启动的系统服务。

## W2

正式集成使用 WFP ALE Connect Redirect。只添加带本产品 owner tag 的 callout 和 filter。`dj_policy_restore_owned` 只删除这个 tag 下面的过滤器。系统、服务和未点名的进程保持 `DJ_REDIRECT_IGNORE`。驱动卸载、服务停止和重启之后要能再次调用恢复接口，不能留下接管全部连接的残留规则。

驱动没有签名或策略无法确认进程时，返回 unsupported，并继续提供 W0。
