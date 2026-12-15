#include "http_client.h"
#include "json.h"
#include "vdj_online_source_abi.h"

#include <chrono>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#if defined(_WIN32)
#include <windows.h>
#else
#include <dlfcn.h>
#endif

namespace {

unsigned codeOf(HRESULT value) { return static_cast<unsigned>(static_cast<uint32_t>(value)); }

std::string escapeJson(const std::string& value) {
  std::string out = "\"";
  for (unsigned char c : value) {
    switch (c) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
    }
  }
  out.push_back('"');
  return out;
}

std::string floatJson(float value) {
  char buf[64];
  std::snprintf(buf, sizeof(buf), "%.9g", static_cast<double>(value));
  return buf;
}

void sleepMs(int ms) { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); }

struct HostString : IVdjString {
  std::string value;
  void VDJ_API operator=(const char* text) override { value = text ? text : ""; }
};

struct TrackRow {
  std::string uniqueId;
  std::string title;
  std::string artist;
  std::string remix;
  std::string genre;
  std::string label;
  std::string comment;
  std::string coverUrl;
  std::string streamUrl;
  float length = 0;
  float bpm = 0;
  int key = 0;
  int year = 0;
  bool isVideo = false;
  bool isKaraoke = false;
};

struct HostTracks : IVdjTracksList {
  std::mutex mu;
  std::vector<TrackRow> rows;
  int finishes = 0;

  void VDJ_API add(const char* uniqueId, const char* title, const char* artist, const char* remix, const char* genre,
                   const char* label, const char* comment, const char* coverUrl, const char* streamUrl, float length,
                   float bpm, int key, int year, bool isVideo, bool isKaraoke) override {
    TrackRow row;
    row.uniqueId = uniqueId ? uniqueId : "";
    row.title = title ? title : "";
    row.artist = artist ? artist : "";
    row.remix = remix ? remix : "";
    row.genre = genre ? genre : "";
    row.label = label ? label : "";
    row.comment = comment ? comment : "";
    row.coverUrl = coverUrl ? coverUrl : "";
    row.streamUrl = streamUrl ? streamUrl : "";
    row.length = length;
    row.bpm = bpm;
    row.key = key;
    row.year = year;
    row.isVideo = isVideo;
    row.isKaraoke = isKaraoke;
    std::lock_guard<std::mutex> lock(mu);
    rows.push_back(std::move(row));
  }

  void VDJ_API finish() override {
    std::lock_guard<std::mutex> lock(mu);
    finishes += 1;
  }

  int finishCount() {
    std::lock_guard<std::mutex> lock(mu);
    return finishes;
  }

  std::vector<TrackRow> snapshot() {
    std::lock_guard<std::mutex> lock(mu);
    return rows;
  }
};

struct FolderRow {
  std::string id;
  std::string name;
};

struct HostFolders : IVdjSubfoldersList {
  std::vector<FolderRow> rows;
  void VDJ_API add(const char* folderUniqueId, const char* folderName) override {
    rows.push_back({folderUniqueId ? folderUniqueId : "", folderName ? folderName : ""});
  }
};

std::string tracksJson(HostTracks& tracks) {
  std::string out = "[";
  const auto rows = tracks.snapshot();
  for (size_t i = 0; i < rows.size(); ++i) {
    if (i) out += ',';
    const TrackRow& row = rows[i];
    out += "{\"uniqueId\":" + escapeJson(row.uniqueId);
    out += ",\"title\":" + escapeJson(row.title);
    out += ",\"artist\":" + escapeJson(row.artist);
    out += ",\"remix\":" + escapeJson(row.remix);
    out += ",\"genre\":" + escapeJson(row.genre);
    out += ",\"label\":" + escapeJson(row.label);
    out += ",\"comment\":" + escapeJson(row.comment);
    out += ",\"coverUrl\":" + escapeJson(row.coverUrl);
    out += ",\"streamUrl\":" + escapeJson(row.streamUrl);
    out += ",\"length\":" + floatJson(row.length);
    out += ",\"bpm\":" + floatJson(row.bpm);
    out += ",\"key\":" + std::to_string(row.key);
    out += ",\"year\":" + std::to_string(row.year);
    out += ",\"isVideo\":";
    out += row.isVideo ? "true" : "false";
    out += ",\"isKaraoke\":";
    out += row.isKaraoke ? "true" : "false";
    out += '}';
  }
  out += ']';
  return out;
}

bool waitFinish(HostTracks& tracks, int timeoutMs) {
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (tracks.finishCount() > 0) return true;
    sleepMs(10);
  }
  return tracks.finishCount() > 0;
}

struct Library {
  void* handle = nullptr;
  using GetFn = HRESULT (VDJ_API*)(const GUID&, const GUID&, void**);
  GetFn get = nullptr;
  Library() = default;
  Library(const Library&) = delete;
  Library& operator=(const Library&) = delete;
  Library(Library&& other) noexcept : handle(other.handle), get(other.get) {
    other.handle = nullptr;
    other.get = nullptr;
  }
  Library& operator=(Library&&) = delete;
  ~Library() {
#if defined(_WIN32)
    if (handle) FreeLibrary(static_cast<HMODULE>(handle));
#else
    if (handle) dlclose(handle);
#endif
  }
};

std::string bundleBinary(const std::string& path) {
#if defined(__APPLE__)
  const std::string suffix = ".bundle";
  if (path.size() >= suffix.size() && path.compare(path.size() - suffix.size(), suffix.size(), suffix) == 0) {
    return path + "/Contents/MacOS/DJMusicBridge";
  }
#else
  (void)path;
#endif
  return path;
}

Library openLibrary(const std::string& path) {
  Library library;
  const std::string binary = bundleBinary(path);
#if defined(_WIN32)
  library.handle = LoadLibraryA(binary.c_str());
  if (!library.handle && binary != path) library.handle = LoadLibraryA(path.c_str());
  if (!library.handle) throw std::runtime_error("无法加载插件");
  library.get = reinterpret_cast<Library::GetFn>(GetProcAddress(static_cast<HMODULE>(library.handle), "DllGetClassObject"));
#else
  library.handle = dlopen(binary.c_str(), RTLD_NOW | RTLD_LOCAL);
  if (!library.handle && binary != path) library.handle = dlopen(path.c_str(), RTLD_NOW | RTLD_LOCAL);
  if (!library.handle) {
    const char* err = dlerror();
    throw std::runtime_error(err ? err : "无法加载插件");
  }
  library.get = reinterpret_cast<Library::GetFn>(dlsym(library.handle, "DllGetClassObject"));
#endif
  if (!library.get) throw std::runtime_error("插件未导出入口");
  return library;
}

struct Loaded {
  IVdjPluginOnlineSource* plugin = nullptr;
  Loaded() = default;
  Loaded(const Loaded&) = delete;
  Loaded& operator=(const Loaded&) = delete;
  Loaded(Loaded&& other) noexcept : plugin(other.plugin) { other.plugin = nullptr; }
  Loaded& operator=(Loaded&&) = delete;
  ~Loaded() {
    if (plugin) plugin->Release();
  }
  void detach() { plugin = nullptr; }
};

Loaded createPlugin(Library& library) {
  void* object = nullptr;
  const HRESULT hr = library.get(CLSID_VdjPlugin8, IID_IVdjPluginOnlineSource, &object);
  if (hr != S_OK || !object) throw std::runtime_error("无法创建插件");
  Loaded loaded;
  loaded.plugin = static_cast<IVdjPluginOnlineSource*>(object);
  loaded.plugin->OnLoad();
  return loaded;
}

std::string runJsonSelfCheck() {
  const vdj::Value value = vdj::parseJson("{\"t\":\"\\uD83C\\uDFB5\",\"c\":\"\\u4e2d\\u6587\",\"n\":9007199254740993,\"f\":128.5,\"ok\":true,\"z\":null}");
  const std::string* note = value.get("t") ? value.get("t")->asString() : nullptr;
  const std::string* cjk = value.get("c") ? value.get("c")->asString() : nullptr;
  const auto big = value.get("n") ? value.get("n")->asInt() : std::optional<int64_t>{};
  const auto bpm = value.get("f") ? value.get("f")->asNumber() : std::optional<double>{};
  const auto flag = value.get("ok") ? value.get("ok")->asBool() : std::optional<bool>{};
  const bool nullOk = value.get("z") && value.get("z")->isNull();
  bool depth32 = false;
  bool depth33 = false;
  try {
    vdj::parseJson(std::string(32, '[') + "1" + std::string(32, ']'));
    depth32 = true;
  } catch (...) {
  }
  try {
    vdj::parseJson(std::string(33, '[') + "1" + std::string(33, ']'));
  } catch (...) {
    depth33 = true;
  }
  const bool noteOk = note && *note == "\xF0\x9F\x8E\xB5";
  const bool cjkOk = cjk && *cjk == "\xE4\xB8\xAD\xE6\x96\x87";
  const bool bigOk = big && *big == 9007199254740993LL;
  const bool numberOk = bpm && *bpm == 128.5 && flag && *flag && nullOk;
  std::ostringstream out;
  out << "{\"ok\":" << (noteOk && cjkOk && bigOk && numberOk && depth32 && depth33 ? "true" : "false")
      << ",\"surrogate\":" << (noteOk ? "true" : "false")
      << ",\"cjk\":" << (cjkOk ? "true" : "false")
      << ",\"big\":" << (bigOk ? "true" : "false")
      << ",\"depth32\":" << (depth32 ? "true" : "false")
      << ",\"depth33Rejected\":" << (depth33 ? "true" : "false") << "}";
  return out.str();
}

std::string runChunked() {
  const int port = vdj::bridgePort();
  vdj::HttpClient http(port);
  const vdj::HttpResponse response = http.request("GET", "/probe", nullptr);
  return "{\"status\":" + std::to_string(response.status) + ",\"body\":" + escapeJson(response.body) + "}";
}

std::string runInfo(const std::string& bundle) {
  Library library = openLibrary(bundle);
  GUID bad{};
  bad.Data1 = 1;
  void* object = reinterpret_cast<void*>(1);
  const HRESULT badClsid = library.get(bad, IID_IVdjPluginOnlineSource, &object);
  const bool badClsidNull = object == nullptr;
  object = reinterpret_cast<void*>(1);
  const HRESULT badIid = library.get(CLSID_VdjPlugin8, bad, &object);
  const bool badIidNull = object == nullptr;
  object = nullptr;
  const HRESULT created = library.get(CLSID_VdjPlugin8, IID_IVdjPluginOnlineSource, &object);
  if (created != S_OK || !object) throw std::runtime_error("正确标识未能创建插件");
  auto* plugin = static_cast<IVdjPluginOnlineSource*>(object);
  plugin->OnLoad();
  TVdjPluginInfo8 info{};
  const HRESULT infoHr = plugin->OnGetPluginInfo(&info);
  std::ostringstream out;
  out << "{\"guidBytes\":" << sizeof(GUID)
      << ",\"badClsid\":" << codeOf(badClsid)
      << ",\"badClsidNull\":" << (badClsidNull ? "true" : "false")
      << ",\"badIid\":" << codeOf(badIid)
      << ",\"badIidNull\":" << (badIidNull ? "true" : "false")
      << ",\"created\":" << codeOf(created)
      << ",\"info\":" << codeOf(infoHr)
      << ",\"pluginName\":" << escapeJson(info.PluginName ? info.PluginName : "")
      << ",\"author\":" << escapeJson(info.Author ? info.Author : "")
      << ",\"description\":" << escapeJson(info.Description ? info.Description : "")
      << ",\"version\":" << escapeJson(info.Version ? info.Version : "")
      << ",\"flags\":" << info.Flags
      << ",\"bitmapNull\":" << (info.Bitmap == nullptr ? "true" : "false") << "}";
  plugin->Release();
  return out.str();
}

std::string runLogged(const std::string& bundle) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  const HRESULT hr = loaded.plugin->IsLogged();
  return "{\"isLogged\":" + std::to_string(codeOf(hr)) + "}";
}

std::string runFolders(const std::string& bundle) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  HostFolders folders;
  const HRESULT hr = loaded.plugin->GetFolderList(&folders);
  std::ostringstream out;
  out << "{\"hr\":" << codeOf(hr) << ",\"folders\":[";
  for (size_t i = 0; i < folders.rows.size(); ++i) {
    if (i) out << ',';
    out << "{\"id\":" << escapeJson(folders.rows[i].id) << ",\"name\":" << escapeJson(folders.rows[i].name) << "}";
  }
  out << "]}";
  return out.str();
}

std::string runFolder(const std::string& bundle, const std::string& id) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  HostTracks tracks;
  const HRESULT hr = loaded.plugin->GetFolder(id.c_str(), &tracks);
  return "{\"hr\":" + std::to_string(codeOf(hr)) + ",\"finishes\":" + std::to_string(tracks.finishCount()) +
         ",\"tracks\":" + tracksJson(tracks) + "}";
}

std::string runSearch(const std::string& bundle, const std::string& query) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  HostTracks tracks;
  const HRESULT hr = loaded.plugin->OnSearch(query.c_str(), &tracks);
  const bool finished = waitFinish(tracks, 8000);
  return "{\"onSearch\":" + std::to_string(codeOf(hr)) + ",\"finished\":" + (finished ? "true" : "false") +
         ",\"finishes\":" + std::to_string(tracks.finishCount()) + ",\"tracks\":" + tracksJson(tracks) + "}";
}

std::string runSearchCancel(const std::string& bundle, const std::string& query, const std::string& folderId) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  HostTracks search;
  const HRESULT onSearch = loaded.plugin->OnSearch(query.c_str(), &search);
  sleepMs(400);
  HostTracks folder;
  const HRESULT folderHr = loaded.plugin->GetFolder(folderId.c_str(), &folder);
  const HRESULT cancel = loaded.plugin->OnSearchCancel();
  sleepMs(400);
  return "{\"onSearch\":" + std::to_string(codeOf(onSearch)) + ",\"cancel\":" + std::to_string(codeOf(cancel)) +
         ",\"searchFinishes\":" + std::to_string(search.finishCount()) + ",\"searchTracks\":" + tracksJson(search) +
         ",\"folderHr\":" + std::to_string(codeOf(folderHr)) + ",\"folderFinishes\":" + std::to_string(folder.finishCount()) +
         ",\"folderTracks\":" + tracksJson(folder) + "}";
}

std::string runSearchTwice(const std::string& bundle, const std::string& first, const std::string& second) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  HostTracks older;
  const HRESULT firstHr = loaded.plugin->OnSearch(first.c_str(), &older);
  sleepMs(300);
  HostTracks newer;
  const HRESULT secondHr = loaded.plugin->OnSearch(second.c_str(), &newer);
  const bool finished = waitFinish(newer, 8000);
  sleepMs(250);
  return "{\"firstHr\":" + std::to_string(codeOf(firstHr)) + ",\"secondHr\":" + std::to_string(codeOf(secondHr)) +
         ",\"finished\":" + (finished ? "true" : "false") + ",\"firstFinishes\":" + std::to_string(older.finishCount()) +
         ",\"secondFinishes\":" + std::to_string(newer.finishCount()) + ",\"firstTracks\":" + tracksJson(older) +
         ",\"secondTracks\":" + tracksJson(newer) + "}";
}

std::string runStream(const std::string& bundle, const std::string& uniqueId) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  HostString url;
  HostString error;
  const HRESULT hr = loaded.plugin->GetStreamUrl(uniqueId.c_str(), url, error);
  return "{\"hr\":" + std::to_string(codeOf(hr)) + ",\"url\":" + escapeJson(url.value) + ",\"errorMessage\":" + escapeJson(error.value) + "}";
}

std::string runLogin(const std::string& bundle) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  const HRESULT hr = loaded.plugin->OnLogin();
  const HRESULT logged = loaded.plugin->IsLogged();
  return "{\"onLogin\":" + std::to_string(codeOf(hr)) + ",\"isLogged\":" + std::to_string(codeOf(logged)) + "}";
}

std::string runLogout(const std::string& bundle) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  const HRESULT before = loaded.plugin->IsLogged();
  const HRESULT hr = loaded.plugin->OnLogout();
  const HRESULT after = loaded.plugin->IsLogged();
  return "{\"before\":" + std::to_string(codeOf(before)) + ",\"onLogout\":" + std::to_string(codeOf(hr)) + ",\"after\":" + std::to_string(codeOf(after)) + "}";
}

std::string runSearchReenter(const std::string& bundle, const std::string& query) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  struct ReentrantTracks : HostTracks {
    IVdjPluginOnlineSource* plugin = nullptr;
    bool cancelledInAdd = false;
    void VDJ_API add(const char* uniqueId, const char* title, const char* artist, const char* remix, const char* genre,
                     const char* label, const char* comment, const char* coverUrl, const char* streamUrl, float length,
                     float bpm, int key, int year, bool isVideo, bool isKaraoke) override {
      HostTracks::add(uniqueId, title, artist, remix, genre, label, comment, coverUrl, streamUrl, length, bpm, key,
                      year, isVideo, isKaraoke);
      if (!cancelledInAdd && plugin) {
        cancelledInAdd = true;
        plugin->OnSearchCancel();
      }
    }
  };
  ReentrantTracks tracks;
  tracks.plugin = loaded.plugin;
  const HRESULT hr = loaded.plugin->OnSearch(query.c_str(), &tracks);
  sleepMs(250);
  return "{\"onSearch\":" + std::to_string(codeOf(hr)) + ",\"cancelledInAdd\":" + (tracks.cancelledInAdd ? "true" : "false") +
         ",\"finishes\":" + std::to_string(tracks.finishCount()) + ",\"tracks\":" + tracksJson(tracks) + "}";
}

std::string runSearchReenterRelease(const std::string& bundle, const std::string& query, bool inFinish) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  struct ReentrantReleaseTracks : HostTracks {
    IVdjPluginOnlineSource* plugin = nullptr;
    bool releaseInFinish = false;
    bool released = false;
    void VDJ_API add(const char* uniqueId, const char* title, const char* artist, const char* remix, const char* genre,
                     const char* label, const char* comment, const char* coverUrl, const char* streamUrl, float length,
                     float bpm, int key, int year, bool isVideo, bool isKaraoke) override {
      HostTracks::add(uniqueId, title, artist, remix, genre, label, comment, coverUrl, streamUrl, length, bpm, key,
                      year, isVideo, isKaraoke);
      if (!releaseInFinish && !released && plugin) {
        released = true;
        plugin->Release();
      }
    }
    void VDJ_API finish() override {
      HostTracks::finish();
      if (releaseInFinish && !released && plugin) {
        released = true;
        plugin->Release();
      }
    }
  };
  ReentrantReleaseTracks tracks;
  tracks.plugin = loaded.plugin;
  tracks.releaseInFinish = inFinish;
  const HRESULT hr = loaded.plugin->OnSearch(query.c_str(), &tracks);
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(5000);
  while (!tracks.released && std::chrono::steady_clock::now() < deadline) sleepMs(10);
  if (tracks.released) {
    loaded.detach();
    sleepMs(80);
  }
  return "{\"onSearch\":" + std::to_string(codeOf(hr)) + ",\"released\":" + (tracks.released ? "true" : "false") +
         ",\"finishes\":" + std::to_string(tracks.finishCount()) + ",\"tracks\":" + tracksJson(tracks) + "}";
}

std::string runRelease(const std::string& bundle, const std::string& query) {
  Library library = openLibrary(bundle);
  Loaded loaded = createPlugin(library);
  HostTracks tracks;
  const HRESULT onSearch = loaded.plugin->OnSearch(query.c_str(), &tracks);
  sleepMs(250);
  const ULONG released = loaded.plugin->Release();
  loaded.detach();
  return "{\"onSearch\":" + std::to_string(codeOf(onSearch)) + ",\"release\":" + std::to_string(released) + ",\"ok\":true}";
}

}  // namespace

int main(int argc, char** argv) {
  try {
    if (argc >= 2 && std::strcmp(argv[1], "json") == 0) {
      std::cout << runJsonSelfCheck() << std::endl;
      return 0;
    }
    if (argc >= 2 && std::strcmp(argv[1], "chunked") == 0) {
      std::cout << runChunked() << std::endl;
      return 0;
    }
    if (argc < 3) {
      std::cerr << "usage: vdj_plugin_harness <bundle> <op> [args]\n";
      return 2;
    }
    const std::string bundle = argv[1];
    const std::string op = argv[2];
    std::string out;
    if (op == "info") out = runInfo(bundle);
    else if (op == "is-logged") out = runLogged(bundle);
    else if (op == "folders") out = runFolders(bundle);
    else if (op == "folder" && argc >= 4) out = runFolder(bundle, argv[3]);
    else if (op == "search" && argc >= 4) out = runSearch(bundle, argv[3]);
    else if (op == "search-reenter" && argc >= 4) out = runSearchReenter(bundle, argv[3]);
    else if (op == "search-reenter-release-add" && argc >= 4) out = runSearchReenterRelease(bundle, argv[3], false);
    else if (op == "search-reenter-release-finish" && argc >= 4) out = runSearchReenterRelease(bundle, argv[3], true);
    else if (op == "search-cancel" && argc >= 5) out = runSearchCancel(bundle, argv[3], argv[4]);
    else if (op == "search-twice" && argc >= 5) out = runSearchTwice(bundle, argv[3], argv[4]);
    else if (op == "stream" && argc >= 4) out = runStream(bundle, argv[3]);
    else if (op == "login") out = runLogin(bundle);
    else if (op == "logout") out = runLogout(bundle);
    else if (op == "release-search" && argc >= 4) out = runRelease(bundle, argv[3]);
    else {
      std::cerr << "未知操作\n";
      return 2;
    }
    std::cout << out << std::endl;
    return 0;
  } catch (const std::exception& error) {
    std::cerr << error.what() << std::endl;
    std::cout << "{\"ok\":false}" << std::endl;
    return 1;
  }
}
