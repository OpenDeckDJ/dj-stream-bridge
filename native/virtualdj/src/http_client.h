#pragma once

#include <atomic>
#include <memory>
#include <stdexcept>
#include <string>

namespace vdj {

class Cancelled : public std::exception {
 public:
  const char* what() const noexcept override { return "cancelled"; }
};

class TransportError : public std::runtime_error {
 public:
  explicit TransportError(const std::string& message) : std::runtime_error(message) {}
};

class CancelToken {
 public:
  CancelToken();
  ~CancelToken();
  CancelToken(const CancelToken&) = delete;
  CancelToken& operator=(const CancelToken&) = delete;

  void cancel();
  bool cancelled() const;
  struct Impl;
  Impl* state() const { return impl_.get(); }

 private:
  std::unique_ptr<Impl> impl_;
};

struct HttpResponse {
  int status = 0;
  std::string body;
};

class HttpClient {
 public:
  explicit HttpClient(int port);
  HttpResponse request(const std::string& method, const std::string& target, CancelToken* cancel) const;
  int port() const { return port_; }

 private:
  int port_;
};

int bridgePort();

}  // namespace vdj
