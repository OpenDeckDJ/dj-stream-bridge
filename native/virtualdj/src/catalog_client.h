#pragma once

#include "http_client.h"

#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vdj {

class CatalogError : public std::runtime_error {
 public:
  CatalogError(int status, std::string code, std::string message)
      : std::runtime_error(std::move(message)), status(status), code(std::move(code)) {}
  int status;
  std::string code;
};

struct Session {
  std::string slot;
  std::string bindingId;
  std::string label;
  bool authenticated = false;
  bool login = false;
  bool logout = false;
  bool search = false;
  bool anonymousBrowse = false;
};

struct Folder {
  std::string path;
  std::string name;
  std::string kind;
};

struct Track {
  std::string uniqueId;
  std::string title;
  std::string artist;
  std::string album;
  std::string coverUrl;
  int64_t durationMs = 0;
  bool hasBpm = false;
  double bpm = 0;
  bool hasKey = false;
  int key = 0;
  bool hasYear = false;
  int year = 0;
};

struct LoginResult {
  int status = 0;
  std::string loginUrl;
  int pollAfterMs = 1000;
  std::string error;
};

struct StatusResult {
  int status = 0;
  std::string error;
};

struct StreamResult {
  bool ok = false;
  int status = 0;
  std::string url;
  std::string error;
};

class CatalogClient {
 public:
  explicit CatalogClient(int port);
  int port() const { return http_.port(); }

  std::vector<std::string> listSlots(CancelToken* cancel = nullptr) const;
  Session getSession(const std::string& slot, CancelToken* cancel = nullptr) const;
  LoginResult startLogin(const std::string& slot) const;
  StatusResult logout(const std::string& slot) const;
  std::vector<Folder> listFolders(const std::string& slot, CancelToken* cancel = nullptr) const;
  std::vector<Track> getFolderItems(const std::string& slot, const std::string& folderPath, CancelToken* cancel = nullptr) const;
  std::vector<Track> searchTracks(const std::string& slot, const std::string& query, CancelToken* cancel = nullptr) const;
  StreamResult getStreamUrl(const std::string& slot, const std::string& uniqueId, CancelToken* cancel = nullptr) const;

 private:
  HttpClient http_;
};

std::optional<std::string> slotFromPrefixedId(std::string_view value);

}  // namespace vdj
