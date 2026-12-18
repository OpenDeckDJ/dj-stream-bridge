#include "online_source.h"

#include "catalog_client.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>

#if defined(_WIN32)
#include <shellapi.h>
#else
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>
extern char** environ;
#endif

namespace {

std::string slotLabelOf(const vdj::Session& session) {
  if (!session.label.empty()) return session.label;
  if (session.slot == "one") return "曲库 1";
  if (session.slot == "two") return "曲库 2";
  return "曲库 " + session.slot;
}

std::string lowerAscii(std::string value) {
  for (char& ch : value) {
    if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
  }
  return value;
}

std::string safeMessage(const std::string& text) {
  if (text.empty() || text.size() > 200) return "曲库或音频暂时不可用";
  const std::string lower = lowerAscii(text);
  if (lower.find("http://") != std::string::npos || lower.find("https://") != std::string::npos) return "曲库或音频暂时不可用";
  if (lower.find("cookie") != std::string::npos || lower.find("authorization") != std::string::npos || lower.find("token") != std::string::npos) {
    return "曲库或音频暂时不可用";
  }
  return text;
}

bool browserDisabled() {
  const char* value = std::getenv("DJ_BRIDGE_DISABLE_BROWSER");
  return value && value[0] == '1' && value[1] == '\0';
}

bool validLoopbackUrl(const std::string& url) {
  static constexpr const char kPrefix[] = "http://127.0.0.1:";
  constexpr size_t kPrefixLen = sizeof(kPrefix) - 1;
  if (url.size() <= kPrefixLen + 1) return false;
  if (url.compare(0, kPrefixLen, kPrefix) != 0) return false;
  for (unsigned char c : url) {
    if (c <= 0x20 || c == 0x7F) return false;
  }
  size_t pos = kPrefixLen;
  unsigned long port = 0;
  size_t digits = 0;
  while (pos < url.size() && url[pos] >= '0' && url[pos] <= '9') {
    port = port * 10 + static_cast<unsigned long>(url[pos] - '0');
    digits += 1;
    pos += 1;
    if (digits > 5) return false;
  }
  if (digits == 0 || port < 1 || port > 65535) return false;
  return pos < url.size() && url[pos] == '/';
}

std::optional<std::string> runMacScript(const std::vector<std::string>& args) {
#if defined(__APPLE__)
  int pipefd[2] = {-1, -1};
  if (::pipe(pipefd) != 0) return std::nullopt;
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_adddup2(&actions, pipefd[1], STDOUT_FILENO);
  posix_spawn_file_actions_addclose(&actions, pipefd[0]);
  posix_spawn_file_actions_addclose(&actions, pipefd[1]);
  std::vector<char*> argv;
  argv.reserve(args.size() + 1);
  for (const std::string& arg : args) argv.push_back(const_cast<char*>(arg.c_str()));
  argv.push_back(nullptr);
  pid_t pid = 0;
  const int rc = posix_spawn(&pid, "/usr/bin/osascript", &actions, nullptr, argv.data(), environ);
  posix_spawn_file_actions_destroy(&actions);
  ::close(pipefd[1]);
  if (rc != 0) {
    ::close(pipefd[0]);
    return std::nullopt;
  }
  std::string out;
  char buf[512];
  for (;;) {
    const ssize_t n = ::read(pipefd[0], buf, sizeof(buf));
    if (n <= 0) break;
    out.append(buf, static_cast<size_t>(n));
  }
  ::close(pipefd[0]);
  int status = 0;
  if (waitpid(pid, &status, 0) < 0 || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return std::nullopt;
  while (!out.empty() && (out.back() == '\n' || out.back() == '\r')) out.pop_back();
  return out;
#else
  (void)args;
  return std::nullopt;
#endif
}

std::optional<size_t> selectSlotLocally(const std::vector<vdj::Session>& candidates, bool isLogout) {
  if (candidates.empty()) return std::nullopt;
  if (const char* preset = std::getenv("DJ_BRIDGE_SELECTED_SLOT")) {
    if (preset[0] != '\0') {
      const std::string chosen(preset);
      if (chosen == "__cancel__") return std::nullopt;
      for (size_t i = 0; i < candidates.size(); ++i) {
        if (candidates[i].slot == chosen) return i;
      }
      return std::nullopt;
    }
  }
  if (candidates.size() == 1) {
    if (isLogout) {
      if (const char* confirm = std::getenv("DJ_BRIDGE_CONFIRM_LOGOUT")) {
        if (confirm[0] == '0' && confirm[1] == '\0') return std::nullopt;
      }
      if (!browserDisabled()) {
#if defined(__APPLE__)
        const std::string prompt = "退出 " + slotLabelOf(candidates[0]) +
                                   " 将同步注销该曲库提供者的共享账号，影响所有绑定同一提供者的槽位与应用。是否继续？";
        const auto res = runMacScript({"/usr/bin/osascript", "-e",
                                       "on run argv\n"
                                       "  display dialog (item 1 of argv) buttons {\"取消\", \"退出共享账号\"} default button \"退出共享账号\"\n"
                                       "  return \"ok\"\n"
                                       "end run",
                                       prompt});
        if (!res) return std::nullopt;
#elif defined(_WIN32)
        const int answer = MessageBoxA(
            nullptr,
            "Logging out signs out the shared provider account across all slots and DJ apps using it. Continue?",
            "DJ Music Bridge", MB_OKCANCEL | MB_ICONWARNING);
        if (answer != IDOK) return std::nullopt;
#endif
      }
    }
    return 0;
  }
  if (browserDisabled()) return std::nullopt;
#if defined(__APPLE__)
  std::vector<std::string> args = {
      "/usr/bin/osascript", "-e",
      "on run argv\n"
      "  set msg to item 1 of argv\n"
      "  set opts to items 2 thru -1 of argv\n"
      "  set picked to choose from list opts with prompt msg\n"
      "  if picked is false then error number -128\n"
      "  return item 1 of picked\n"
      "end run",
      isLogout ? "选择要退出的槽位（将同步注销对应提供者的共享账号，影响使用同一提供者的所有槽位与应用）："
               : "选择要登录的曲库槽位：",
  };
  std::vector<std::string> labels;
  labels.reserve(candidates.size());
  for (const auto& session : candidates) {
    const std::string entry = slotLabelOf(session) + " (" + session.slot + ")";
    labels.push_back(entry);
    args.push_back(entry);
  }
  const auto picked = runMacScript(args);
  if (!picked) return std::nullopt;
  for (size_t i = 0; i < labels.size(); ++i) {
    if (labels[i] == *picked) return i;
  }
  return std::nullopt;
#elif defined(_WIN32)
  for (size_t i = 0; i < candidates.size(); ++i) {
    const std::string prompt =
        (isLogout ? "Sign out shared account for " : "Sign in to ") + slotLabelOf(candidates[i]) + " (" +
        candidates[i].slot + ")?";
    const int answer = MessageBoxA(nullptr, prompt.c_str(), "DJ Music Bridge", MB_YESNOCANCEL | MB_ICONQUESTION);
    if (answer == IDYES) return i;
    if (answer == IDCANCEL) return std::nullopt;
  }
  return std::nullopt;
#else
  return std::nullopt;
#endif
}

bool openBrowser(const std::string& url) {
  if (const char* hook = std::getenv("DJ_BRIDGE_BROWSER_HOOK")) {
    if (hook[0] != '\0') {
      FILE* file = std::fopen(hook, "a");
      if (!file) return false;
      std::fputs(url.c_str(), file);
      std::fputc('\n', file);
      std::fclose(file);
      return true;
    }
  }
  if (browserDisabled()) return true;
#if defined(_WIN32)
  const HINSTANCE code = ShellExecuteA(nullptr, "open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
  return reinterpret_cast<intptr_t>(code) > 32;
#else
  pid_t pid = 0;
  char* argv[] = {const_cast<char*>("/usr/bin/open"), const_cast<char*>(url.c_str()), nullptr};
  const int rc = posix_spawn(&pid, "/usr/bin/open", nullptr, nullptr, argv, environ);
  if (rc != 0) return false;
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) return false;
  return status == 0;
#endif
}

class BridgeOnlineSource final : public IVdjPluginOnlineSource {
 public:
  BridgeOnlineSource() {
    hInstance = nullptr;
    cb = nullptr;
    oauth = nullptr;
    const int port = vdj::bridgePort();
    if (port >= 1) {
      try {
        catalog_.emplace(port);
        port_ = port;
      } catch (...) {
        port_ = -1;
      }
    }
  }

  ~BridgeOnlineSource() override { shutdownWorker(); }

  HRESULT VDJ_API OnLoad() override { return S_OK; }

  HRESULT VDJ_API OnGetPluginInfo(TVdjPluginInfo8* info) override {
    if (!info) return E_FAIL;
    info->PluginName = "DJ Music Bridge";
    info->Author = "DJ Stream Bridge";
    info->Description = "Local catalog bridge for VirtualDJ";
    info->Version = "1.0.1";
    info->Bitmap = nullptr;
    info->Flags = 0;
    return S_OK;
  }

  ULONG VDJ_API Release() override {
    bool defer = false;
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (workerStarted_ && std::this_thread::get_id() == workerThreadId_) {
        deferredDelete_ = true;
        shutdown_.store(true);
        searchGeneration_.fetch_add(1);
        if (runningCancel_) runningCancel_->cancel();
        if (pending_ && pending_->cancel) pending_->cancel->cancel();
        pending_.reset();
        defer = true;
      }
    }
    if (defer) {
      cv_.notify_all();
      callbackCv_.notify_all();
      return 0;
    }
    shutdownWorker();
    delete this;
    return 0;
  }

  HRESULT VDJ_API IsLogged() override {
    try {
      const auto sessions = loadSessions();
      if (sessions.empty()) return E_NOTIMPL;
      bool anyLogin = false;
      bool anyLoginAuthenticated = false;
      bool anyAnonymous = false;
      for (const auto& session : sessions) {
        if (session.login) {
          anyLogin = true;
          if (session.authenticated) anyLoginAuthenticated = true;
        }
        if (session.anonymousBrowse) anyAnonymous = true;
      }
      if (!anyLogin) return E_NOTIMPL;
      if (anyLoginAuthenticated) return S_OK;
      if (anyAnonymous) return E_NOTIMPL;
      return S_FALSE;
    } catch (...) {
      return E_FAIL;
    }
  }

  HRESULT VDJ_API OnLogin() override {
    try {
      const auto sessions = loadSessions();
      if (sessions.empty()) return E_NOTIMPL;
      bool anyLoginCapable = false;
      std::vector<vdj::Session> candidates;
      for (const auto& session : sessions) {
        if (!session.login) continue;
        anyLoginCapable = true;
        if (!session.authenticated) candidates.push_back(session);
      }
      if (!anyLoginCapable) return E_NOTIMPL;
      if (candidates.empty()) {
        (void)loadSessions();
        return S_OK;
      }
      const auto chosen = selectSlotLocally(candidates, false);
      if (!chosen) return E_FAIL;
      const vdj::Session target = candidates[*chosen];
      const vdj::LoginResult started = client().startLogin(target.slot);
      if (started.status == 200) {
        (void)loadSessions();
        return S_OK;
      }
      if (started.status == 501) return E_NOTIMPL;
      if (started.status != 202) return E_FAIL;
      if (!localLogin(started.loginUrl)) return E_FAIL;
      if (!openBrowser(started.loginUrl)) return E_FAIL;
      int pollAfter = started.pollAfterMs;
      if (pollAfter < 50) pollAfter = 50;
      if (pollAfter > 10000) pollAfter = 10000;
      const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(180);
      const std::string slot = target.slot;
      const std::string initialBindingId = target.bindingId;
      while (true) {
        if (shutdown_.load()) return E_FAIL;
        const vdj::Session polled = client().getSession(slot);
        if (!initialBindingId.empty() && polled.bindingId != initialBindingId) return E_FAIL;
        if (polled.authenticated) {
          (void)loadSessions();
          return S_OK;
        }
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline) return E_FAIL;
        auto pause = std::chrono::milliseconds(pollAfter);
        if (now + pause > deadline) pause = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now);
        std::this_thread::sleep_for(pause);
      }
    } catch (...) {
      return E_FAIL;
    }
  }

  HRESULT VDJ_API OnLogout() override {
    try {
      const auto sessions = loadSessions();
      std::vector<vdj::Session> candidates;
      for (const auto& session : sessions) {
        if (session.authenticated && session.logout) candidates.push_back(session);
      }
      if (candidates.empty()) return E_NOTIMPL;
      const auto chosen = selectSlotLocally(candidates, true);
      if (!chosen) return E_FAIL;
      const vdj::StatusResult result = client().logout(candidates[*chosen].slot);
      if (result.status == 200) {
        (void)loadSessions();
        return S_OK;
      }
      if (result.status == 501) return E_NOTIMPL;
      return E_FAIL;
    } catch (...) {
      return E_FAIL;
    }
  }

  HRESULT VDJ_API OnOAuth(const char*, size_t, const char*, const char*, const char*) override { return E_NOTIMPL; }
  HRESULT VDJ_API GetContextMenu(const char*, IVdjContextMenu*) override { return E_NOTIMPL; }
  HRESULT VDJ_API OnContextMenu(const char*, size_t) override { return E_NOTIMPL; }
  HRESULT VDJ_API GetFolderContextMenu(const char*, IVdjContextMenu*) override { return E_NOTIMPL; }
  HRESULT VDJ_API OnFolderContextMenu(const char*, size_t) override { return E_NOTIMPL; }

  HRESULT VDJ_API GetFolderList(IVdjSubfoldersList* subfolders) override {
    try {
      if (!subfolders) return E_FAIL;
      const auto slots = client().listSlots();
      const bool multi = slots.size() > 1;
      for (const std::string& slot : slots) {
        const vdj::Session session = client().getSession(slot);
        const std::string label = slotLabelOf(session);
        for (const vdj::Folder& folder : client().listFolders(slot)) {
          const std::string name = multi ? "[" + label + "] " + folder.name : folder.name;
          subfolders->add(folder.path.c_str(), name.c_str());
        }
      }
      return S_OK;
    } catch (...) {
      return E_FAIL;
    }
  }

  HRESULT VDJ_API GetFolder(const char* folderUniqueId, IVdjTracksList* tracks) override {
    try {
      if (!folderUniqueId || !tracks) return E_FAIL;
      const auto slot = vdj::slotFromPrefixedId(folderUniqueId);
      if (!slot) return E_FAIL;
      const std::string label = slotLabelOf(client().getSession(*slot));
      for (const vdj::Track& track : client().getFolderItems(*slot, folderUniqueId)) {
        addTrack(tracks, track, label);
      }
      return S_OK;
    } catch (...) {
      return E_FAIL;
    }
  }

  HRESULT VDJ_API OnSearch(const char* search, IVdjTracksList* tracks) override {
    try {
      if (!tracks || !catalog_) return E_FAIL;
      auto token = std::make_shared<vdj::CancelToken>();
      {
        std::unique_lock<std::mutex> lock(mu_);
        if (shutdown_.load()) return E_FAIL;
        if (runningCancel_) runningCancel_->cancel();
        if (pending_ && pending_->cancel) pending_->cancel->cancel();
        const uint64_t generation = searchGeneration_.fetch_add(1) + 1;
        pending_ = Job{generation, search ? search : "", tracks, token};
        if (!workerStarted_) {
          worker_ = std::thread([this] { workerMain(); });
          workerThreadId_ = worker_.get_id();
          workerStarted_ = true;
        }
        if (workerStarted_ && std::this_thread::get_id() != workerThreadId_) {
          callbackCv_.wait(lock, [&] { return !inCallback_; });
        }
      }
      cv_.notify_one();
      return S_FALSE;
    } catch (...) {
      return E_FAIL;
    }
  }

  HRESULT VDJ_API OnSearchCancel() override {
    try {
      std::unique_lock<std::mutex> lock(mu_);
      searchGeneration_.fetch_add(1);
      if (runningCancel_) runningCancel_->cancel();
      if (pending_ && pending_->cancel) pending_->cancel->cancel();
      pending_.reset();
      if (workerStarted_ && std::this_thread::get_id() != workerThreadId_) {
        callbackCv_.wait(lock, [&] { return !inCallback_; });
      }
      return S_OK;
    } catch (...) {
      return E_FAIL;
    }
  }

  HRESULT VDJ_API GetStreamUrl(const char* uniqueId, IVdjString& url, IVdjString& errorMessage) override {
    try {
      if (!uniqueId) {
        errorMessage = "标识格式无效";
        url = "";
        return E_FAIL;
      }
      const auto slot = vdj::slotFromPrefixedId(uniqueId);
      if (!slot) {
        errorMessage = "标识格式无效";
        url = "";
        return E_FAIL;
      }
      const vdj::StreamResult result = client().getStreamUrl(*slot, uniqueId);
      if (!result.ok || !localAudio(result.url)) {
        errorMessage = safeMessage(result.error).c_str();
        url = "";
        return E_FAIL;
      }
      url = result.url.c_str();
      errorMessage = "";
      return S_OK;
    } catch (...) {
      errorMessage = "曲库或音频暂时不可用";
      url = "";
      return E_FAIL;
    }
  }

 private:
  struct Job {
    uint64_t generation = 0;
    std::string query;
    IVdjTracksList* list = nullptr;
    std::shared_ptr<vdj::CancelToken> cancel;
  };

  vdj::CatalogClient& client() {
    if (!catalog_) throw vdj::TransportError("本机曲库端口无效");
    return *catalog_;
  }

  std::vector<vdj::Session> loadSessions() {
    std::vector<vdj::Session> sessions;
    for (const std::string& slot : client().listSlots()) sessions.push_back(client().getSession(slot));
    return sessions;
  }

  bool localLogin(const std::string& url) const { return validLoopbackUrl(url); }

  bool localAudio(const std::string& url) const {
    const std::string prefix = "http://127.0.0.1:" + std::to_string(port_) + "/v1/audio/";
    return url.compare(0, prefix.size(), prefix) == 0;
  }

  static void addTrack(IVdjTracksList* list, const vdj::Track& track, const std::string& label) {
    const float length = static_cast<float>(track.durationMs) / 1000.0f;
    const float bpm = track.hasBpm ? static_cast<float>(track.bpm) : 0.f;
    const int key = track.hasKey ? track.key : 0;
    const int year = track.hasYear ? track.year : 0;
    list->add(track.uniqueId.c_str(), track.title.c_str(), track.artist.c_str(), "", "", "", label.c_str(),
              track.coverUrl.c_str(), "", length, bpm, key, year, false, false);
  }

  bool current(const Job& job) const {
    return !shutdown_.load() && job.generation == searchGeneration_.load() && job.cancel && !job.cancel->cancelled();
  }

  bool commitAdd(const Job& job, const vdj::Track& track, const std::string& label) {
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (!current(job) || !job.list) return false;
      inCallback_ = true;
    }
    struct Guard {
      BridgeOnlineSource* self;
      ~Guard() {
        {
          std::lock_guard<std::mutex> lock(self->mu_);
          self->inCallback_ = false;
        }
        self->callbackCv_.notify_all();
      }
    } guard{this};
    addTrack(job.list, track, label);
    return current(job);
  }

  void commitFinish(const Job& job) {
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (!current(job) || !job.list) return;
      inCallback_ = true;
    }
    struct Guard {
      BridgeOnlineSource* self;
      ~Guard() {
        {
          std::lock_guard<std::mutex> lock(self->mu_);
          self->inCallback_ = false;
        }
        self->callbackCv_.notify_all();
      }
    } guard{this};
    job.list->finish();
  }

  void runSearch(const Job& job) {
    try {
      if (!current(job)) return;
      std::vector<std::string> slots;
      try {
        slots = client().listSlots(job.cancel.get());
      } catch (const vdj::Cancelled&) {
        return;
      } catch (...) {
        commitFinish(job);
        return;
      }
      for (const std::string& slot : slots) {
        if (!current(job)) return;
        try {
          const vdj::Session session = client().getSession(slot, job.cancel.get());
          if (!current(job)) return;
          const auto tracks = client().searchTracks(slot, job.query, job.cancel.get());
          const std::string label = slotLabelOf(session);
          for (const vdj::Track& track : tracks) {
            if (!commitAdd(job, track, label)) return;
          }
        } catch (const vdj::Cancelled&) {
          return;
        } catch (...) {
          if (!current(job)) return;
        }
      }
      commitFinish(job);
    } catch (const vdj::Cancelled&) {
    } catch (...) {
      commitFinish(job);
    }
  }

  void workerMain() {
    {
      std::lock_guard<std::mutex> lock(mu_);
      workerThreadId_ = std::this_thread::get_id();
    }
    bool shouldDelete = false;
    for (;;) {
      Job job;
      {
        std::unique_lock<std::mutex> lock(mu_);
        cv_.wait(lock, [&] { return shutdown_.load() || pending_.has_value(); });
        if (shutdown_.load()) {
          if (pending_ && pending_->cancel) pending_->cancel->cancel();
          pending_.reset();
          runningCancel_.reset();
          shouldDelete = deferredDelete_;
          if (shouldDelete) {
            joined_ = true;
            if (worker_.joinable()) worker_.detach();
          }
          break;
        }
        job = std::move(*pending_);
        pending_.reset();
        runningCancel_ = job.cancel;
      }
      runSearch(job);
      std::lock_guard<std::mutex> lock(mu_);
      if (runningCancel_ == job.cancel) runningCancel_.reset();
    }
    if (shouldDelete) delete this;
  }

  void shutdownWorker() {
    std::thread joining;
    bool selfThread = false;
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (joined_) return;
      joined_ = true;
      shutdown_.store(true);
      searchGeneration_.fetch_add(1);
      if (runningCancel_) runningCancel_->cancel();
      if (pending_ && pending_->cancel) pending_->cancel->cancel();
      pending_.reset();
      if (workerStarted_) {
        selfThread = (std::this_thread::get_id() == workerThreadId_);
        joining = std::move(worker_);
      }
    }
    cv_.notify_all();
    callbackCv_.notify_all();
    if (joining.joinable()) {
      if (selfThread) joining.detach();
      else joining.join();
    }
  }

  int port_ = -1;
  std::optional<vdj::CatalogClient> catalog_;
  std::mutex mu_;
  std::condition_variable cv_;
  std::condition_variable callbackCv_;
  std::thread worker_;
  std::thread::id workerThreadId_;
  bool workerStarted_ = false;
  bool inCallback_ = false;
  bool joined_ = false;
  bool deferredDelete_ = false;
  std::atomic<bool> shutdown_{false};
  std::atomic<uint64_t> searchGeneration_{0};
  std::optional<Job> pending_;
  std::shared_ptr<vdj::CancelToken> runningCancel_;
};

IVdjPluginOnlineSource* makeBridge() { return new BridgeOnlineSource(); }

}  // namespace

IVdjPluginOnlineSource* createBridgeOnlineSource() { return makeBridge(); }
