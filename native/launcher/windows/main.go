//go:build windows

package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const createNoWindow = 0x08000000

func resolveDataDir() string {
	if env := strings.TrimSpace(os.Getenv("BRIDGE_STATE_DIR")); env != "" {
		return env
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		portablePlugins := filepath.Join(exeDir, "plugins")
		if info, err := os.Stat(portablePlugins); err == nil && info.IsDir() {
			probe := filepath.Join(exeDir, fmt.Sprintf(".write-probe-%d", os.Getpid()))
			if f, err := os.Create(probe); err == nil {
				_ = f.Close()
				_ = os.Remove(probe)
				return exeDir
			}
		}
	}
	base := os.Getenv("LOCALAPPDATA")
	if base == "" {
		if home, err := os.UserHomeDir(); err == nil {
			base = filepath.Join(home, "AppData", "Local")
		} else {
			base = os.TempDir()
		}
	}
	nextDir := filepath.Join(base, "DJ Streaming Bridge")
	legacyDir := filepath.Join(base, "DJ Music Bridge")
	if _, err := os.Stat(nextDir); os.IsNotExist(err) {
		if _, err2 := os.Stat(legacyDir); err2 == nil {
			return legacyDir
		}
	}
	return nextDir
}

func payloadVersionTag() string {
	tag := strings.TrimSpace(embeddedPayloadHash)
	if len(tag) >= 12 {
		return tag[:12]
	}
	sum := sha256.Sum256(embeddedPayload)
	return hex.EncodeToString(sum[:])[:12]
}

func validateRuntime(dir string) error {
	var missing []string
	for _, name := range []string{"node.exe", "ffmpeg.exe", "ffprobe.exe", "cli.js"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if os.IsNotExist(err) && (name == "ffmpeg.exe" || name == "ffprobe.exe") {
			continue
		}
		if err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("无法检查内置运行文件 %s：%w", name, err)
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("内置运行环境缺少文件或文件损坏：%s。请检查发行包是否完整及系统安全软件的拦截记录。", strings.Join(missing, "、"))
	}
	return nil
}

func ensureRuntimeExtracted() (string, error) {
	if len(embeddedPayload) == 0 {
		return "", fmt.Errorf("此可执行文件未包含内置运行环境（payload.zip 为空）")
	}
	base := os.Getenv("LOCALAPPDATA")
	if base == "" {
		base = os.TempDir()
	}
	runtimeRoot := filepath.Join(base, "DJ Streaming Bridge", "runtime")
	tag := payloadVersionTag()
	targetDir := filepath.Join(runtimeRoot, tag)
	readyFile := filepath.Join(targetDir, ".ready")
	tagMatches := func() bool {
		data, err := os.ReadFile(readyFile)
		return err == nil && strings.TrimSpace(string(data)) == tag
	}
	if tagMatches() {
		return targetDir, validateRuntime(targetDir)
	}

	if err := os.MkdirAll(runtimeRoot, 0o755); err != nil {
		return "", fmt.Errorf("创建运行目录失败：%w", err)
	}

	stageDir := filepath.Join(runtimeRoot, fmt.Sprintf(".stage-%s-%d", tag, os.Getpid()))
	_ = os.RemoveAll(stageDir)
	if err := extractZip(embeddedPayload, stageDir); err != nil {
		_ = os.RemoveAll(stageDir)
		return "", fmt.Errorf("解压内置运行环境失败：%w", err)
	}
	if err := validateRuntime(stageDir); err != nil {
		_ = os.RemoveAll(stageDir)
		return "", err
	}
	if err := os.WriteFile(filepath.Join(stageDir, ".ready"), []byte(tag+"\n"), 0o644); err != nil {
		_ = os.RemoveAll(stageDir)
		return "", err
	}

	if err := os.Rename(stageDir, targetDir); err != nil {
		// Another process or leftover folder may already exist; check if ready now.
		if tagMatches() {
			_ = os.RemoveAll(stageDir)
			return targetDir, validateRuntime(targetDir)
		}
		_ = os.RemoveAll(targetDir)
		if err2 := os.Rename(stageDir, targetDir); err2 != nil {
			_ = os.RemoveAll(stageDir)
			return "", fmt.Errorf("部署内置运行环境失败：%w", err2)
		}
	}

	// Best-effort cleanup of older runtime versions
	if entries, err := os.ReadDir(runtimeRoot); err == nil {
		for _, e := range entries {
			if e.IsDir() && e.Name() != tag && !strings.HasPrefix(e.Name(), ".stage-") {
				_ = os.RemoveAll(filepath.Join(runtimeRoot, e.Name()))
			}
		}
	}
	return targetDir, validateRuntime(targetDir)
}

func extractZip(data []byte, dest string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	cleanDest := filepath.Clean(dest) + string(os.PathSeparator)
	for _, f := range zr.File {
		rel := filepath.FromSlash(f.Name)
		outPath := filepath.Join(dest, rel)
		if !strings.HasPrefix(filepath.Clean(outPath)+string(os.PathSeparator), cleanDest) && filepath.Clean(outPath) != filepath.Clean(dest) {
			return fmt.Errorf("压缩包路径非法：%s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(outPath, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, f.Mode())
		if err != nil {
			_ = rc.Close()
			return err
		}
		_, copyErr := io.Copy(out, rc)
		closeErr := out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func main() {
	runtimeDir, err := ensureRuntimeExtracted()
	if err != nil {
		showErrorBox("DJ 串流桥（DJ Streaming Bridge）启动失败", err.Error())
		os.Exit(1)
	}
	dataDir := resolveDataDir()
	pluginsDir := filepath.Join(dataDir, "plugins")
	stateDir := filepath.Join(dataDir, ".state")
	_ = os.MkdirAll(pluginsDir, 0o755)
	_ = os.MkdirAll(stateDir, 0o755)

	nodeExe := filepath.Join(runtimeDir, "node.exe")
	cliJS := filepath.Join(runtimeDir, "cli.js")

	// CLI passthrough (--restore, --uninstall, --help, route, host)
	if len(os.Args) > 1 {
		args := append([]string{cliJS}, os.Args[1:]...)
		cmd := exec.Command(nodeExe, args...)
		cmd.Dir = runtimeDir
		cmd.Env = append(os.Environ(), "BRIDGE_STATE_DIR="+dataDir)
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		cmd.Stdin = os.Stdin
		if err := cmd.Run(); err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				os.Exit(ee.ExitCode())
			}
			os.Exit(1)
		}
		os.Exit(0)
	}

	var (
		stdinMu      sync.Mutex
		stdinWriter  io.WriteCloser
		shuttingDown atomic.Bool
		panelReady   atomic.Bool
		childDone    = make(chan struct{})
		trayReady    = make(chan syscall.Handle, 1)
		errBufMu     sync.Mutex
		recentErrors strings.Builder
	)

	sendCmd := func(line string) {
		stdinMu.Lock()
		defer stdinMu.Unlock()
		if stdinWriter != nil {
			_, _ = io.WriteString(stdinWriter, line+"\n")
		}
	}

	releaseLock, alreadyRunning := acquireSingleton(func() {
		sendCmd("open")
	})
	if alreadyRunning {
		os.Exit(0)
	}
	defer releaseLock()

	logFile, _ := os.OpenFile(filepath.Join(stateDir, "app.log"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if logFile != nil {
		defer logFile.Close()
	}

	cmd := exec.Command(nodeExe, cliJS, "panel", "--port", "0")
	cmd.Dir = runtimeDir
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
	cmd.Env = append(os.Environ(),
		"BRIDGE_STATE_DIR="+dataDir,
		"BRIDGE_APP_MODE=1",
		"PATH="+runtimeDir+";"+os.Getenv("PATH"),
	)

	inPipe, err := cmd.StdinPipe()
	if err != nil {
		showErrorBox("DJ 串流桥（DJ Streaming Bridge）启动失败", err.Error())
		os.Exit(1)
	}
	outPipe, err := cmd.StdoutPipe()
	if err != nil {
		showErrorBox("DJ 串流桥（DJ Streaming Bridge）启动失败", err.Error())
		os.Exit(1)
	}
	errPipe, err := cmd.StderrPipe()
	if err != nil {
		showErrorBox("DJ 串流桥（DJ Streaming Bridge）启动失败", err.Error())
		os.Exit(1)
	}
	if err := cmd.Start(); err != nil {
		showErrorBox("DJ 串流桥（DJ Streaming Bridge）启动失败", "无法启动内置服务："+err.Error())
		os.Exit(1)
	}
	stdinMu.Lock()
	stdinWriter = inPipe
	stdinMu.Unlock()

	writeLog := func(s string) {
		if logFile != nil {
			_, _ = logFile.WriteString(s)
		}
	}

	go func() {
		sc := bufio.NewScanner(outPipe)
		for sc.Scan() {
			line := sc.Text()
			writeLog(line + "\n")
			if strings.Contains(line, "控制面板 http://127.0.0.1:") {
				panelReady.Store(true)
			}
			if strings.HasPrefix(line, "[bridge-state] gateway=") {
				setTrayGatewayState(strings.TrimSpace(strings.TrimPrefix(line, "[bridge-state] gateway=")))
			}
		}
	}()
	go func() {
		sc := bufio.NewScanner(errPipe)
		for sc.Scan() {
			line := sc.Text()
			writeLog(line + "\n")
			errBufMu.Lock()
			recentErrors.WriteString(line)
			recentErrors.WriteByte('\n')
			if recentErrors.Len() > 1400 {
				s := recentErrors.String()
				recentErrors.Reset()
				recentErrors.WriteString(s[len(s)-1200:])
			}
			errBufMu.Unlock()
		}
	}()

	go func() {
		waitErr := cmd.Wait()
		close(childDone)
		if !shuttingDown.Load() && (!panelReady.Load() || waitErr != nil) {
			errBufMu.Lock()
			detail := strings.TrimSpace(recentErrors.String())
			errBufMu.Unlock()
			if detail == "" && waitErr != nil {
				detail = waitErr.Error()
			}
			if detail == "" {
				detail = "后台服务意外退出，请运行「紧急还原系统网络.bat」并重试。"
			}
			showErrorBox("DJ 串流桥（DJ Streaming Bridge）运行异常", detail)
		}
		shuttingDown.Store(true)
		if hwnd, ok := <-trayReady; ok {
			requestTrayQuit(hwnd)
			time.AfterFunc(3*time.Second, func() {
				forceDeleteTrayIcon()
				os.Exit(0)
			})
		}
	}()

	var stopOnce sync.Once
	shutdownBackend := func() {
		stopOnce.Do(func() {
			shuttingDown.Store(true)
			stdinMu.Lock()
			if stdinWriter != nil {
				_, _ = io.WriteString(stdinWriter, "shutdown\n")
				_ = stdinWriter.Close()
				stdinWriter = nil
			}
			stdinMu.Unlock()
			select {
			case <-childDone:
			case <-time.After(8 * time.Second):
				if err := cmd.Process.Kill(); err != nil && err != os.ErrProcessDone {
					writeLog("无法终止内置服务：" + err.Error() + "\n")
				}
				<-childDone
			}
		})
	}

	err = runTrayLoop(trayCallbacks{
		onOpenPanel:   func() { sendCmd("open") },
		onSyncCatalog: func() { sendCmd("sync-catalog") },
		onOpenPlugins: func() {
			_ = os.MkdirAll(pluginsDir, 0o755)
			explorer := "explorer.exe"
			if sr := os.Getenv("SystemRoot"); sr != "" {
				explorer = filepath.Join(sr, "explorer.exe")
			}
			_ = exec.Command(explorer, filepath.Clean(pluginsDir)).Start()
		},
		onRestore:      func() { sendCmd("restore") },
		onStartGateway: func() { sendCmd("start-gateway") },
		onQuit:         shutdownBackend,
	}, trayReady)
	shutdownBackend()
	if err != nil {
		showErrorBox("DJ 串流桥（DJ Streaming Bridge）托盘不可用", err.Error())
	}
}
