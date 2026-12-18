#include "catalog_client.h"

#include "json.h"

#include <algorithm>
#include <deque>
#include <future>

namespace vdj {
namespace {

bool validSlot(const std::string& slot) {
  if (slot.empty() || slot.size() > 32) return false;
  const auto alnum = [](unsigned char c) { return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9'); };
  if (!alnum(static_cast<unsigned char>(slot[0]))) return false;
  for (unsigned char c : slot) {
    if (!alnum(c) && c != '-') return false;
  }
  return true;
}

void requireSlot(const std::string& slot) {
  if (!validSlot(slot)) throw CatalogError(400, "invalid_argument", "标识格式无效");
}

std::string urlEncode(const std::string& value) {
  static const char* hex = "0123456789ABCDEF";
  std::string out;
  out.reserve(value.size());
  for (unsigned char c : value) {
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') {
      out.push_back(static_cast<char>(c));
    } else {
      out.push_back('%');
      out.push_back(hex[c >> 4]);
      out.push_back(hex[c & 0x0F]);
    }
  }
  return out;
}

std::optional<std::string> base64UrlDecode(std::string_view text) {
  if (text.empty() || text.size() % 4 == 1) return std::nullopt;
  auto digit = [](unsigned char c) -> int {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
  };
  std::string out;
  out.reserve((text.size() * 3) / 4);
  uint32_t buffer = 0;
  unsigned bits = 0;
  for (unsigned char c : text) {
    const int value = digit(c);
    if (value < 0) return std::nullopt;
    buffer = (buffer << 6) | static_cast<uint32_t>(value);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push_back(static_cast<char>((buffer >> bits) & 0xFFu));
    }
  }
  if (bits > 0 && (buffer & ((1u << bits) - 1u)) != 0u) return std::nullopt;
  if (out.empty()) return std::nullopt;
  return out;
}

std::string textField(const Value& value, const char* key) {
  const Value* child = value.get(key);
  if (!child) return {};
  if (const std::string* text = child->asString()) return *text;
  return {};
}

bool boolField(const Value& value, const char* key) {
  const Value* child = value.get(key);
  if (!child) return false;
  if (auto flag = child->asBool()) return *flag;
  return false;
}

Value parseBody(const HttpResponse& response) {
  try {
    return parseJson(response.body);
  } catch (const ParseError&) {
    throw CatalogError(response.status ? response.status : 502, "upstream_error", "曲库或音频暂时不可用");
  }
}

CatalogError errorOf(const HttpResponse& response) {
  std::string message = "曲库或音频暂时不可用";
  std::string code = "upstream_error";
  try {
    const Value body = parseJson(response.body);
    const std::string text = textField(body, "error");
    const std::string machine = textField(body, "code");
    if (!text.empty()) message = text;
    if (!machine.empty()) code = machine;
  } catch (...) {
  }
  return CatalogError(response.status, code, message);
}

HttpResponse checked(const HttpClient& http, const std::string& method, const std::string& target, CancelToken* cancel) {
  const HttpResponse response = http.request(method, target, cancel);
  if (response.status < 200 || response.status >= 300) throw errorOf(response);
  return response;
}

int slotRank(const std::string& slot) {
  if (slot == "one") return 0;
  if (slot == "two") return 1;
  return 2;
}

struct FolderPage {
  std::vector<Folder> items;
  std::optional<int> nextOffset;
};

struct TrackPage {
  std::vector<Track> items;
  std::optional<int> nextOffset;
  int64_t total = 0;
};

Folder parseFolder(const Value& value) {
  Folder folder;
  folder.path = textField(value, "path");
  folder.name = textField(value, "name");
  folder.kind = textField(value, "kind");
  return folder;
}

Track parseTrack(const Value& value) {
  Track track;
  track.uniqueId = textField(value, "uniqueId");
  track.title = textField(value, "title");
  track.artist = textField(value, "artist");
  track.album = textField(value, "album");
  if (const Value* cover = value.get("coverUrl")) {
    if (const std::string* text = cover->asString()) track.coverUrl = *text;
  }
  if (const Value* duration = value.get("durationMs")) {
    if (auto number = duration->asInt()) track.durationMs = *number < 0 ? 0 : *number;
  }
  if (const Value* bpm = value.get("bpm")) {
    if (!bpm->isNull()) {
      if (auto number = bpm->asNumber()) {
        track.hasBpm = true;
        track.bpm = *number;
      }
    }
  }
  if (const Value* key = value.get("key")) {
    if (!key->isNull()) {
      if (auto number = key->asInt()) {
        track.hasKey = true;
        track.key = static_cast<int>(*number);
      }
    }
  }
  if (const Value* year = value.get("year")) {
    if (!year->isNull()) {
      if (auto number = year->asInt()) {
        track.hasYear = true;
        track.year = static_cast<int>(*number);
      }
    }
  }
  return track;
}

std::optional<int> nextOffsetOf(const Value& value) {
  const Value* next = value.get("nextOffset");
  if (!next || next->isNull()) return std::nullopt;
  if (auto number = next->asInt()) return static_cast<int>(*number);
  return std::nullopt;
}

FolderPage parseFolderPage(const Value& value) {
  FolderPage page;
  if (const Value* items = value.get("items"); items && items->type == Type::Array) {
    for (const Value& item : items->a) page.items.push_back(parseFolder(item));
  }
  page.nextOffset = nextOffsetOf(value);
  return page;
}

TrackPage parseTrackPage(const Value& value) {
  TrackPage page;
  if (const Value* total = value.get("total")) page.total = total->asInt().value_or(0);
  if (const Value* items = value.get("items"); items && items->type == Type::Array) {
    for (const Value& item : items->a) page.items.push_back(parseTrack(item));
  }
  page.nextOffset = nextOffsetOf(value);
  return page;
}

std::vector<Track> readTrackPages(const HttpClient& http, const std::string& path, CancelToken* cancel) {
  constexpr int pageSize = 200;
  constexpr int maxPages = 500;
  const auto target = path + "&limit=" + std::to_string(pageSize) + "&offset=";
  auto readPage = [&](int64_t start) {
    return parseTrackPage(parseBody(checked(http, "GET", target + std::to_string(start), cancel)));
  };
  std::vector<Track> all;
  std::deque<std::future<TrackPage>> pending;
  int offset = 0;
  for (int page = 0; page < maxPages; ++page) {
    TrackPage parsed = pending.empty() ? readPage(offset) : pending.front().get();
    if (!pending.empty()) pending.pop_front();
    all.insert(all.end(), parsed.items.begin(), parsed.items.end());
    if (!parsed.nextOffset) return all;
    const int next = *parsed.nextOffset;
    if (next <= offset) throw CatalogError(502, "upstream_error", "曲库或音频暂时不可用");
    // 短页会改变后续偏移量。搜索的取消令牌只跟踪一个连接，保留串行读取。
    if (next - offset != pageSize) {
      pending.clear();
    } else if (!cancel) {
      for (int i = static_cast<int>(pending.size()); i < 4 && page + i + 1 < maxPages; ++i) {
        const int64_t start = static_cast<int64_t>(next) + i * pageSize;
        if (start >= parsed.total) break;
        pending.push_back(std::async(std::launch::async, readPage, start));
      }
    }
    offset = next;
  }
  throw CatalogError(502, "upstream_error", "曲库或音频暂时不可用");
}

}  // namespace

std::optional<std::string> slotFromPrefixedId(std::string_view value) {
  if (value.size() < 4 || (value.substr(0, 3) != "t1." && value.substr(0, 3) != "f1.")) return std::nullopt;
  const std::string_view rest = value.substr(3);
  const auto dot = rest.find('.');
  if (dot == std::string_view::npos || dot == 0) return std::nullopt;
  const auto slot = base64UrlDecode(rest.substr(0, dot));
  if (!slot || !validSlot(*slot)) return std::nullopt;
  return *slot;
}

CatalogClient::CatalogClient(int port) : http_(port) {}

std::vector<std::string> CatalogClient::listSlots(CancelToken* cancel) const {
  const HttpResponse response = checked(http_, "GET", "/v1/slots", cancel);
  const Value body = parseBody(response);
  if (body.type != Type::Object) throw CatalogError(502, "upstream_error", "曲库或音频暂时不可用");
  std::vector<std::string> slots;
  for (const auto& entry : body.o) {
    if (entry.second.asString() && validSlot(entry.first)) slots.push_back(entry.first);
  }
  std::sort(slots.begin(), slots.end(), [](const std::string& left, const std::string& right) {
    const int rankLeft = slotRank(left);
    const int rankRight = slotRank(right);
    if (rankLeft != rankRight) return rankLeft < rankRight;
    return left < right;
  });
  return slots;
}

Session CatalogClient::getSession(const std::string& slot, CancelToken* cancel) const {
  requireSlot(slot);
  const HttpResponse response = checked(http_, "GET", "/v1/slots/" + slot + "/session", cancel);
  const Value body = parseBody(response);
  Session session;
  session.slot = textField(body, "slot");
  if (session.slot.empty()) session.slot = slot;
  session.bindingId = textField(body, "bindingId");
  session.label = textField(body, "label");
  session.authenticated = boolField(body, "authenticated");
  if (const Value* caps = body.get("capabilities")) {
    session.login = boolField(*caps, "login");
    session.logout = boolField(*caps, "logout");
    session.search = boolField(*caps, "search");
    session.anonymousBrowse = boolField(*caps, "anonymousBrowse");
  }
  return session;
}

LoginResult CatalogClient::startLogin(const std::string& slot) const {
  requireSlot(slot);
  const HttpResponse response = http_.request("POST", "/v1/slots/" + slot + "/login", nullptr);
  LoginResult result;
  result.status = response.status;
  if (!response.body.empty()) {
    try {
      const Value body = parseJson(response.body);
      result.loginUrl = textField(body, "loginUrl");
      result.error = textField(body, "error");
      if (const Value* poll = body.get("pollAfterMs")) {
        if (auto number = poll->asInt()) result.pollAfterMs = static_cast<int>(*number);
      }
    } catch (...) {
    }
  }
  if (result.pollAfterMs < 1) result.pollAfterMs = 1000;
  return result;
}

StatusResult CatalogClient::logout(const std::string& slot) const {
  requireSlot(slot);
  const HttpResponse response = http_.request("POST", "/v1/slots/" + slot + "/logout", nullptr);
  StatusResult result;
  result.status = response.status;
  if (!response.body.empty()) {
    try {
      result.error = textField(parseJson(response.body), "error");
    } catch (...) {
    }
  }
  return result;
}

std::vector<Folder> CatalogClient::listFolders(const std::string& slot, CancelToken* cancel) const {
  requireSlot(slot);
  std::vector<Folder> all;
  int offset = 0;
  for (int page = 0; page < 500; ++page) {
    const std::string target = "/v1/slots/" + slot + "/folders?limit=200&offset=" + std::to_string(offset);
    const Value body = parseBody(checked(http_, "GET", target, cancel));
    FolderPage parsed = parseFolderPage(body);
    all.insert(all.end(), parsed.items.begin(), parsed.items.end());
    if (!parsed.nextOffset) return all;
    if (*parsed.nextOffset <= offset) throw CatalogError(502, "upstream_error", "曲库或音频暂时不可用");
    offset = *parsed.nextOffset;
  }
  throw CatalogError(502, "upstream_error", "曲库或音频暂时不可用");
}

std::vector<Track> CatalogClient::getFolderItems(const std::string& slot, const std::string& folderPath, CancelToken* cancel) const {
  requireSlot(slot);
  return readTrackPages(http_, "/v1/slots/" + slot + "/folders/items?path=" + urlEncode(folderPath), cancel);
}

std::vector<Track> CatalogClient::searchTracks(const std::string& slot, const std::string& query, CancelToken* cancel) const {
  requireSlot(slot);
  return readTrackPages(http_, "/v1/slots/" + slot + "/search/tracks?view=source&q=" + urlEncode(query), cancel);
}

StreamResult CatalogClient::getStreamUrl(const std::string& slot, const std::string& uniqueId, CancelToken* cancel) const {
  requireSlot(slot);
  const HttpResponse response = http_.request("GET", "/v1/slots/" + slot + "/stream-url?uniqueId=" + urlEncode(uniqueId), cancel);
  StreamResult result;
  result.status = response.status;
  Value body;
  try {
    body = response.body.empty() ? Value{} : parseJson(response.body);
  } catch (...) {
    result.error = "曲库或音频暂时不可用";
    return result;
  }
  if (response.status == 200) {
    result.url = textField(body, "url");
    result.ok = !result.url.empty();
    if (!result.ok) result.error = "曲库或音频暂时不可用";
    return result;
  }
  result.error = textField(body, "error");
  if (result.error.empty()) result.error = "曲库或音频暂时不可用";
  return result;
}

}  // namespace vdj
