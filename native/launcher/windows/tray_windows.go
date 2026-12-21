//go:build windows

package main

import (
	"encoding/binary"
	"fmt"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	shell32  = syscall.NewLazyDLL("shell32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procGetModuleHandleW        = kernel32.NewProc("GetModuleHandleW")
	procCreateMutexW            = kernel32.NewProc("CreateMutexW")
	procCreateEventW            = kernel32.NewProc("CreateEventW")
	procOpenEventW              = kernel32.NewProc("OpenEventW")
	procSetEvent                = kernel32.NewProc("SetEvent")
	procWaitForSingleObject     = kernel32.NewProc("WaitForSingleObject")
	procRegisterClassExW        = user32.NewProc("RegisterClassExW")
	procCreateWindowExW         = user32.NewProc("CreateWindowExW")
	procDestroyWindow           = user32.NewProc("DestroyWindow")
	procDefWindowProcW          = user32.NewProc("DefWindowProcW")
	procGetMessageW             = user32.NewProc("GetMessageW")
	procTranslateMessage        = user32.NewProc("TranslateMessage")
	procDispatchMessageW        = user32.NewProc("DispatchMessageW")
	procPostMessageW            = user32.NewProc("PostMessageW")
	procPostQuitMessage         = user32.NewProc("PostQuitMessage")
	procLoadIconW               = user32.NewProc("LoadIconW")
	procCreateIconFromResEx     = user32.NewProc("CreateIconFromResourceEx")
	procDestroyIcon             = user32.NewProc("DestroyIcon")
	procCreatePopupMenu         = user32.NewProc("CreatePopupMenu")
	procAppendMenuW             = user32.NewProc("AppendMenuW")
	procSetMenuDefaultItem      = user32.NewProc("SetMenuDefaultItem")
	procTrackPopupMenu          = user32.NewProc("TrackPopupMenu")
	procDestroyMenu             = user32.NewProc("DestroyMenu")
	procGetCursorPos            = user32.NewProc("GetCursorPos")
	procSetForegroundWindow     = user32.NewProc("SetForegroundWindow")
	procMessageBoxW             = user32.NewProc("MessageBoxW")
	procShellNotifyIconW        = shell32.NewProc("Shell_NotifyIconW")
)

const (
	wmApp            = 0x8000
	wmTrayCallback   = wmApp + 1
	wmQuitRequested  = wmApp + 2
	wmCommand        = 0x0111
	wmClose          = 0x0010
	wmDestroy        = 0x0002
	wmQueryEndSess   = 0x0011
	wmEndSession     = 0x0016
	wmLButtonUp      = 0x0202
	wmLButtonDblClk  = 0x0203
	wmRButtonUp      = 0x0205
	wmContextMenu    = 0x007B

	nimAdd           = 0x00000000
	nimModify        = 0x00000001
	nimDelete        = 0x00000002
	nifMessage       = 0x00000001
	nifIcon          = 0x00000002
	nifTip           = 0x00000004
	nifInfo          = 0x00000010
	niifInfo         = 0x00000001

	mfString         = 0x00000000
	mfGrayed         = 0x00000001
	mfDisabled       = 0x00000002
	mfSeparator      = 0x00000800
	tpmRightButton   = 0x0002
	tpmBottomAlign   = 0x0020
	tpmLeftAlign     = 0x0000

	mbOK             = 0x00000000
	mbIconError      = 0x00000010
	mbSetForeground  = 0x00010000

	menuOpenPanel    = 1001
	menuOpenPlugins  = 1002
	menuRestoreNet   = 1003
	menuQuitApp      = 1004
	menuSyncCatalog  = 1005
	menuStartGateway = 1006

	errorAlreadyExists = 183
	eventModifyState   = 0x0002
	infiniteWait       = 0xFFFFFFFF
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     syscall.Handle
	hIcon         syscall.Handle
	hCursor       syscall.Handle
	hbrBackground syscall.Handle
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       syscall.Handle
}

type point struct {
	x int32
	y int32
}

type msg struct {
	hwnd    syscall.Handle
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      point
}

type notifyIconDataW struct {
	cbSize           uint32
	hWnd             syscall.Handle
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            syscall.Handle
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         [16]byte
	hBalloonIcon     syscall.Handle
}

type trayCallbacks struct {
	onOpenPanel    func()
	onSyncCatalog  func()
	onOpenPlugins  func()
	onRestore      func()
	onStartGateway func()
	onQuit         func()
}

var (
	activeTrayCB     trayCallbacks
	trayQuitting     bool
	trayStateMu      sync.Mutex
	trayGatewayState = "stopped"
	activeTrayNID    notifyIconDataW
	activeTrayIcon   syscall.Handle
	ownsTrayIcon     bool
)

func utf16Ptr(s string) *uint16 {
	p, _ := syscall.UTF16PtrFromString(s)
	return p
}

func copyUTF16(dst []uint16, s string) {
	u, _ := syscall.UTF16FromString(s)
	if len(u) > len(dst) {
		u = u[:len(dst)]
		u[len(dst)-1] = 0
	}
	copy(dst, u)
}

func showErrorBox(title, message string) {
	procMessageBoxW.Call(0, uintptr(unsafe.Pointer(utf16Ptr(message))), uintptr(unsafe.Pointer(utf16Ptr(title))), mbOK|mbIconError|mbSetForeground)
}

func acquireSingleton(onSignal func()) (release func(), alreadyRunning bool) {
	mutexName := utf16Ptr("Local\\DJMusicBridgeSingletonMutex")
	hMutex, _, lastErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(mutexName)))
	eventName := utf16Ptr("Local\\DJMusicBridgeOpenPanelEvent")

	if lastErr == syscall.Errno(errorAlreadyExists) {
		hEv, _, _ := procOpenEventW.Call(eventModifyState, 0, uintptr(unsafe.Pointer(eventName)))
		if hEv != 0 {
			procSetEvent.Call(hEv)
			syscall.CloseHandle(syscall.Handle(hEv))
		}
		if hMutex != 0 {
			syscall.CloseHandle(syscall.Handle(hMutex))
		}
		return func() {}, true
	}

	hEv, _, _ := procCreateEventW.Call(0, 0, 0, uintptr(unsafe.Pointer(eventName)))
	stopCh := make(chan struct{})
	if hEv != 0 {
		go func() {
			for {
				ret, _, _ := procWaitForSingleObject.Call(hEv, 1000)
				select {
				case <-stopCh:
					return
				default:
				}
				if ret == 0 && onSignal != nil {
					onSignal()
				}
			}
		}()
	}

	return func() {
		close(stopCh)
		if hEv != 0 {
			procSetEvent.Call(hEv)
			syscall.CloseHandle(syscall.Handle(hEv))
		}
		if hMutex != 0 {
			syscall.CloseHandle(syscall.Handle(hMutex))
		}
	}, false
}

func loadTrayIcon(hInst syscall.Handle) (syscall.Handle, bool) {
	// 1. Prefer icon resource ID 1 compiled into exe (.syso)
	h, _, _ := procLoadIconW.Call(uintptr(hInst), 1)
	if h != 0 {
		return syscall.Handle(h), false
	}
	// 2. Fallback: decode 32x32 PNG entry directly from embedded app.ico
	if len(embeddedIcon) >= 22 {
		count := int(binary.LittleEndian.Uint16(embeddedIcon[4:6]))
		var bestOff, bestSize uint32
		for i := 0; i < count; i++ {
			base := 6 + i*16
			if base+16 > len(embeddedIcon) {
				break
			}
			w := int(embeddedIcon[base])
			size := binary.LittleEndian.Uint32(embeddedIcon[base+8 : base+12])
			off := binary.LittleEndian.Uint32(embeddedIcon[base+12 : base+16])
			if int(off+size) <= len(embeddedIcon) && (bestSize == 0 || w == 32 || w == 48) {
				bestOff, bestSize = off, size
				if w == 32 {
					break
				}
			}
		}
		if bestSize > 0 {
			slice := embeddedIcon[bestOff : bestOff+bestSize]
			ic, _, _ := procCreateIconFromResEx.Call(
				uintptr(unsafe.Pointer(&slice[0])),
				uintptr(bestSize),
				1,
				0x00030000,
				32,
				32,
				0,
			)
			if ic != 0 {
				return syscall.Handle(ic), true
			}
		}
	}
	// 3. Fallback: standard Win32 application icon (IDI_APPLICATION = 32512)
	h, _, _ = procLoadIconW.Call(0, 32512)
	return syscall.Handle(h), false
}

func getTrayGatewayState() string {
	trayStateMu.Lock()
	defer trayStateMu.Unlock()
	return trayGatewayState
}

func setTrayGatewayState(next string) {
	trayStateMu.Lock()
	if trayQuitting || next == "" || next == trayGatewayState {
		trayStateMu.Unlock()
		return
	}
	prev := trayGatewayState
	trayGatewayState = next
	nid := activeTrayNID
	trayStateMu.Unlock()
	if nid.hWnd == 0 {
		return
	}
	tip := "DJ Music Bridge 运行中 · 右键可退出"
	switch next {
	case "running":
		tip = "DJ Music Bridge 运行中 · 443 曲库网关已连接"
	case "stopped":
		tip = "DJ Music Bridge · 曲库网关已停止（网络已还原）"
	case "stopping":
		tip = "DJ Music Bridge · 正在停止网关并还原网络…"
	case "starting":
		tip = "DJ Music Bridge · 正在连接曲库网关…"
	}
	nid.uFlags = nifTip
	copyUTF16(nid.szTip[:], tip)
	if prev == "stopping" && next == "stopped" {
		nid.uFlags |= nifInfo
		nid.dwInfoFlags = niifInfo
		copyUTF16(nid.szInfoTitle[:], "已停止网关并还原网络")
		copyUTF16(nid.szInfo[:], "443 曲库网关已停止，系统 hosts 已恢复原状；右键托盘可随时重新启动网关。")
	} else if prev == "starting" && next == "running" {
		nid.uFlags |= nifInfo
		nid.dwInfoFlags = niifInfo
		copyUTF16(nid.szInfoTitle[:], "曲库网关已重新连接")
		copyUTF16(nid.szInfo[:], "443 曲库网关运行中，可以回到 DJ 软件使用曲库。")
	}
	procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
}

func showTrayContextMenu(hwnd syscall.Handle) {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)

	if trayQuitting {
		procAppendMenuW.Call(menu, mfString|mfGrayed|mfDisabled, 0, uintptr(unsafe.Pointer(utf16Ptr("正在退出并还原网络…"))))
	} else {
		curState := getTrayGatewayState()
		statusText := "曲库网关：已停止（网络已还原）"
		switch curState {
		case "running":
			statusText = "曲库网关：运行中（443）"
		case "stopping":
			statusText = "正在停止网关并还原网络…"
		case "starting":
			statusText = "正在连接曲库网关…"
		}
		procAppendMenuW.Call(menu, mfString|mfGrayed|mfDisabled, 0, uintptr(unsafe.Pointer(utf16Ptr(statusText))))
		procAppendMenuW.Call(menu, mfSeparator, 0, 0)
		procAppendMenuW.Call(menu, mfString, menuOpenPanel, uintptr(unsafe.Pointer(utf16Ptr("打开控制面板"))))
		procAppendMenuW.Call(menu, mfString, menuSyncCatalog, uintptr(unsafe.Pointer(utf16Ptr("同步曲库（刷新最新歌单）"))))
		procAppendMenuW.Call(menu, mfString, menuOpenPlugins, uintptr(unsafe.Pointer(utf16Ptr("打开插件目录"))))
		procAppendMenuW.Call(menu, mfSeparator, 0, 0)
		switch curState {
		case "running":
			procAppendMenuW.Call(menu, mfString, menuRestoreNet, uintptr(unsafe.Pointer(utf16Ptr("停止网关并还原网络"))))
		case "stopping":
			procAppendMenuW.Call(menu, mfString|mfGrayed|mfDisabled, 0, uintptr(unsafe.Pointer(utf16Ptr("正在停止网关并还原网络…"))))
		case "starting":
			procAppendMenuW.Call(menu, mfString|mfGrayed|mfDisabled, 0, uintptr(unsafe.Pointer(utf16Ptr("正在连接曲库网关…"))))
		default:
			procAppendMenuW.Call(menu, mfString, menuStartGateway, uintptr(unsafe.Pointer(utf16Ptr("重新启动曲库网关"))))
		}
		procAppendMenuW.Call(menu, mfSeparator, 0, 0)
		procAppendMenuW.Call(menu, mfString, menuQuitApp, uintptr(unsafe.Pointer(utf16Ptr("退出 DJ Music Bridge"))))
		procSetMenuDefaultItem.Call(menu, menuOpenPanel, 0)
	}

	var pt point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	procSetForegroundWindow.Call(uintptr(hwnd))
	procTrackPopupMenu.Call(menu, tpmLeftAlign|tpmBottomAlign|tpmRightButton, uintptr(pt.x), uintptr(pt.y), 0, uintptr(hwnd), 0)
	procPostMessageW.Call(uintptr(hwnd), 0, 0, 0)
}

func showTrayBalloon(title, message string) {
	if activeTrayNID.hWnd == 0 {
		return
	}
	nid := activeTrayNID
	nid.uFlags = nifInfo
	nid.dwInfoFlags = niifInfo
	copyUTF16(nid.szInfoTitle[:], title)
	copyUTF16(nid.szInfo[:], message)
	procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
}

func beginTrayQuit() {
	if trayQuitting {
		return
	}
	trayQuitting = true
	activeTrayNID.uFlags = nifTip | nifInfo
	activeTrayNID.dwInfoFlags = niifInfo
	copyUTF16(activeTrayNID.szTip[:], "DJ Music Bridge 正在退出并还原网络…")
	copyUTF16(activeTrayNID.szInfoTitle[:], "正在退出 DJ Music Bridge")
	copyUTF16(activeTrayNID.szInfo[:], "正在停止后台服务并还原网络设置，完成后图标会自动消失。")
	procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&activeTrayNID)))
	// cmd.Wait posts wmQuitRequested once the backend has actually exited.
	go activeTrayCB.onQuit()
}

func forceDeleteTrayIcon() {
	if activeTrayNID.hWnd != 0 {
		procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&activeTrayNID)))
	}
}

func trayWndProc(hwnd syscall.Handle, message uint32, wParam, lParam uintptr) uintptr {
	if trayQuitting && message == wmCommand {
		return 0
	}
	if trayQuitting && message == wmTrayCallback {
		if uint32(lParam) == wmRButtonUp || uint32(lParam) == wmContextMenu {
			showTrayContextMenu(hwnd)
		}
		return 0
	}
	switch message {
	case wmTrayCallback:
		switch uint32(lParam) {
		case wmLButtonUp, wmLButtonDblClk:
			if activeTrayCB.onOpenPanel != nil {
				go activeTrayCB.onOpenPanel()
			}
		case wmRButtonUp, wmContextMenu:
			showTrayContextMenu(hwnd)
		}
		return 0
	case wmCommand:
		switch uint16(wParam & 0xffff) {
		case menuOpenPanel:
			if activeTrayCB.onOpenPanel != nil {
				go activeTrayCB.onOpenPanel()
			}
		case menuSyncCatalog:
			showTrayBalloon("已触发曲库同步", "正在刷新歌单缓存，请在 DJ 软件中重新点开歌单查看最新内容。")
			if activeTrayCB.onSyncCatalog != nil {
				go activeTrayCB.onSyncCatalog()
			}
		case menuOpenPlugins:
			if activeTrayCB.onOpenPlugins != nil {
				go activeTrayCB.onOpenPlugins()
			}
		case menuRestoreNet:
			setTrayGatewayState("stopping")
			if activeTrayCB.onRestore != nil {
				go activeTrayCB.onRestore()
			}
		case menuStartGateway:
			setTrayGatewayState("starting")
			if activeTrayCB.onStartGateway != nil {
				go activeTrayCB.onStartGateway()
			}
		case menuQuitApp:
			beginTrayQuit()
		}
		return 0
	case wmQueryEndSess:
		return 1
	case wmEndSession:
		if wParam != 0 && activeTrayCB.onQuit != nil {
			activeTrayCB.onQuit()
		}
		return 0
	case wmClose:
		beginTrayQuit()
		return 0
	case wmQuitRequested:
		procDestroyWindow.Call(uintptr(hwnd))
		return 0
	case wmDestroy:
		procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&activeTrayNID)))
		if ownsTrayIcon && activeTrayIcon != 0 {
			procDestroyIcon.Call(uintptr(activeTrayIcon))
			activeTrayIcon = 0
		}
		procPostQuitMessage.Call(0)
		return 0
	}
	ret, _, _ := procDefWindowProcW.Call(uintptr(hwnd), uintptr(message), wParam, lParam)
	return ret
}

func requestTrayQuit(hwnd syscall.Handle) {
	procPostMessageW.Call(uintptr(hwnd), wmQuitRequested, 0, 0)
}

func runTrayLoop(cb trayCallbacks, ready chan<- syscall.Handle) error {
	// A window and its message queue belong to the thread that created it.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(ready)
	activeTrayCB = cb
	hInstRaw, _, _ := procGetModuleHandleW.Call(0)
	hInst := syscall.Handle(hInstRaw)

	className := utf16Ptr("DJMusicBridgeTrayWindowClass")
	icon, owned := loadTrayIcon(hInst)
	activeTrayIcon = icon
	ownsTrayIcon = owned

	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   syscall.NewCallback(trayWndProc),
		hInstance:     hInst,
		hIcon:         icon,
		hIconSm:       icon,
		lpszClassName: className,
	}
	if atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc))); atom == 0 {
		return fmt.Errorf("注册托盘窗口失败：%w", err)
	}

	hwndRaw, _, err := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(utf16Ptr("DJ Music Bridge"))),
		0, 0, 0, 0, 0,
		0, 0, uintptr(hInst), 0,
	)
	if hwndRaw == 0 {
		return fmt.Errorf("创建托盘窗口失败：%w", err)
	}
	hwnd := syscall.Handle(hwndRaw)

	activeTrayNID = notifyIconDataW{
		cbSize:           uint32(unsafe.Sizeof(notifyIconDataW{})),
		hWnd:             hwnd,
		uID:              1,
		uFlags:           nifIcon | nifMessage | nifTip | nifInfo,
		uCallbackMessage: wmTrayCallback,
		hIcon:            icon,
		dwInfoFlags:      niifInfo,
	}
	copyUTF16(activeTrayNID.szTip[:], "DJ Music Bridge 运行中 · 右键可退出")
	copyUTF16(activeTrayNID.szInfoTitle[:], "DJ Music Bridge 已启动")
	copyUTF16(activeTrayNID.szInfo[:], "右键托盘图标可打开控制面板、插件目录或退出并还原网络。")
	if ok, _, _ := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&activeTrayNID))); ok == 0 {
		procDestroyWindow.Call(hwndRaw)
		return fmt.Errorf("无法显示 DJ Music Bridge 托盘图标，请检查 Windows 通知区域后重试。")
	}
	ready <- hwnd

	var m msg
	for {
		ret, _, err := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) == -1 {
			procDestroyWindow.Call(hwndRaw)
			return fmt.Errorf("读取托盘消息失败：%w", err)
		}
		if ret == 0 {
			return nil
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
	}
}
