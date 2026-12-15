#include "http_client.h"

#include <cerrno>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <mutex>

#if defined(_WIN32)
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <winhttp.h>
using socket_t = SOCKET;
static constexpr socket_t kInvalidSocket = INVALID_SOCKET;
static int lastSocketError() { return WSAGetLastError(); }
static void closeSocket(socket_t fd) {
  if (fd != kInvalidSocket) closesocket(fd);
}
static int pollSockets(WSAPOLLFD* fds, int count, int timeoutMs) { return WSAPoll(fds, static_cast<ULONG>(count), timeoutMs); }
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
using socket_t = int;
static constexpr socket_t kInvalidSocket = -1;
static void closeSocket(socket_t fd) {
  if (fd != kInvalidSocket) ::close(fd);
}
static int pollSockets(pollfd* fds, int count, int timeoutMs) { return ::poll(fds, static_cast<nfds_t>(count), timeoutMs); }
#endif

namespace vdj {
namespace {

constexpr size_t kMaxBody = 16u * 1024u * 1024u;
constexpr size_t kMaxHeaders = 64u * 1024u;
constexpr size_t kMaxChunkLine = 4096u;
constexpr size_t kMaxTrailers = 16u * 1024u;

int readTimeoutMs() {
  const char* env = std::getenv("DJ_BRIDGE_HTTP_TIMEOUT_MS");
  if (!env || env[0] == '\0') return 15000;
  char* end = nullptr;
  errno = 0;
  const long value = std::strtol(env, &end, 10);
  if (errno != 0 || end == env || (end && *end != '\0') || value < 50 || value > 60000) return 15000;
  return static_cast<int>(value);
}

#if defined(_WIN32)
struct WinHttpAnchor {
  WinHttpAnchor() {
    HINTERNET session = WinHttpOpen(L"DJMusicBridge/1.0", WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_NO_PROXY_NAME,
                                    WINHTTP_NO_PROXY_BYPASS, 0);
    if (session) WinHttpCloseHandle(session);
  }
};

struct WinsockAnchor {
  WinsockAnchor() {
    WSADATA data;
    WSAStartup(MAKEWORD(2, 2), &data);
  }
};

void ensureSockets() {
  static WinsockAnchor winsock;
  static WinHttpAnchor winhttp;
  (void)winsock;
  (void)winhttp;
}
#else
void ensureSockets() {}
#endif

std::string lowerCopy(std::string value) {
  for (char& ch : value) {
    if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
  }
  return value;
}

std::string trimCopy(std::string value) {
  size_t begin = 0;
  while (begin < value.size() && (value[begin] == ' ' || value[begin] == '\t')) begin += 1;
  size_t end = value.size();
  while (end > begin && (value[end - 1] == ' ' || value[end - 1] == '\t')) end -= 1;
  return value.substr(begin, end - begin);
}

}  // namespace

struct CancelToken::Impl {
  std::atomic<bool> cancelled{false};
  std::mutex mu;
  socket_t fd = kInvalidSocket;
#if !defined(_WIN32)
  int wake[2] = {-1, -1};
#endif
};

CancelToken::CancelToken() : impl_(std::make_unique<Impl>()) {
#if !defined(_WIN32)
  if (::pipe(impl_->wake) != 0) throw TransportError("无法建立取消通道");
  for (int fd : impl_->wake) {
    const int flags = ::fcntl(fd, F_GETFL, 0);
    ::fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  }
#else
  ensureSockets();
#endif
}

CancelToken::~CancelToken() {
  if (!impl_) return;
  std::lock_guard<std::mutex> lock(impl_->mu);
#if !defined(_WIN32)
  if (impl_->wake[0] >= 0) ::close(impl_->wake[0]);
  if (impl_->wake[1] >= 0) ::close(impl_->wake[1]);
  impl_->wake[0] = -1;
  impl_->wake[1] = -1;
#endif
}

void CancelToken::cancel() {
  std::lock_guard<std::mutex> lock(impl_->mu);
  if (impl_->cancelled.exchange(true)) return;
  if (impl_->fd != kInvalidSocket) {
#if defined(_WIN32)
    ::shutdown(impl_->fd, SD_BOTH);
#else
    ::shutdown(impl_->fd, SHUT_RDWR);
#endif
  }
#if !defined(_WIN32)
  const char mark = 1;
  if (impl_->wake[1] >= 0) ::write(impl_->wake[1], &mark, 1);
#endif
}

bool CancelToken::cancelled() const { return impl_ && impl_->cancelled.load(); }

namespace {

void bindSocket(CancelToken* token, socket_t fd) {
  if (!token) return;
  std::lock_guard<std::mutex> lock(token->state()->mu);
  token->state()->fd = fd;
  if (token->state()->cancelled.load()) {
#if defined(_WIN32)
    ::shutdown(fd, SD_BOTH);
#else
    ::shutdown(fd, SHUT_RDWR);
#endif
  }
}

void unbindSocket(CancelToken* token, socket_t fd) {
  if (!token) return;
  std::lock_guard<std::mutex> lock(token->state()->mu);
  if (token->state()->fd == fd) token->state()->fd = kInvalidSocket;
}

void waitSocket(socket_t fd, short events, CancelToken* token, int timeoutMs) {
  const auto start = std::chrono::steady_clock::now();
  for (;;) {
    if (token && token->cancelled()) throw Cancelled();
    int remaining = timeoutMs;
    if (timeoutMs >= 0) {
      const auto elapsed =
          std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - start).count();
      if (elapsed >= timeoutMs) throw TransportError("本机连接超时");
      remaining = static_cast<int>(timeoutMs - elapsed);
    }
#if defined(_WIN32)
    WSAPOLLFD pf[1];
    pf[0].fd = fd;
    pf[0].events = events;
    pf[0].revents = 0;
    const int step = (remaining < 0 || remaining > 50) ? 50 : remaining;
    const int rc = pollSockets(pf, 1, step);
#else
    pollfd pf[2];
    pf[0].fd = fd;
    pf[0].events = events;
    pf[0].revents = 0;
    int count = 1;
    if (token && token->state()->wake[0] >= 0) {
      pf[1].fd = token->state()->wake[0];
      pf[1].events = POLLIN;
      pf[1].revents = 0;
      count = 2;
    }
    const int rc = pollSockets(pf, count, remaining);
#endif
    if (rc < 0) {
#if defined(_WIN32)
      if (lastSocketError() == WSAEINTR) continue;
#else
      if (errno == EINTR) continue;
#endif
      throw TransportError("等待本机连接失败");
    }
    if (token && token->cancelled()) throw Cancelled();
    if (rc == 0) {
#if defined(_WIN32)
      if (timeoutMs < 0) continue;
      const auto elapsed =
          std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - start).count();
      if (elapsed < timeoutMs) continue;
#endif
      throw TransportError("本机连接超时");
    }
#if !defined(_WIN32)
    if (count == 2 && (pf[1].revents & (POLLIN | POLLHUP | POLLERR))) throw Cancelled();
#endif
    if (pf[0].revents & (POLLERR | POLLNVAL)) {
      if (token && token->cancelled()) throw Cancelled();
      throw TransportError("本机连接失败");
    }
    if (pf[0].revents & (events | POLLIN | POLLOUT | POLLHUP)) return;
  }
}

socket_t connectLoopback(int port, CancelToken* token) {
  ensureSockets();
  socket_t fd = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (fd == kInvalidSocket) throw TransportError("无法连接本机曲库");
#if defined(__APPLE__)
  int yes = 1;
  ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
  ::setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes));
  const int flags = ::fcntl(fd, F_GETFL, 0);
  ::fcntl(fd, F_SETFL, flags | O_NONBLOCK);
#elif !defined(_WIN32)
  int yes = 1;
  ::setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes));
  const int flags = ::fcntl(fd, F_GETFL, 0);
  ::fcntl(fd, F_SETFL, flags | O_NONBLOCK);
#else
  u_long nonblock = 1;
  ioctlsocket(fd, FIONBIO, &nonblock);
  BOOL yes = TRUE;
  ::setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&yes), sizeof(yes));
#endif
  bindSocket(token, fd);
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_port = htons(static_cast<uint16_t>(port));
  if (::inet_pton(AF_INET, "127.0.0.1", &address.sin_addr) != 1) {
    unbindSocket(token, fd);
    closeSocket(fd);
    throw TransportError("无法连接本机曲库");
  }
  const int rc = ::connect(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address));
  if (rc != 0) {
#if defined(_WIN32)
    const int err = lastSocketError();
    if (err != WSAEWOULDBLOCK && err != WSAEINPROGRESS && err != WSAEINVAL) {
#else
    if (errno != EINPROGRESS) {
#endif
      unbindSocket(token, fd);
      closeSocket(fd);
      if (token && token->cancelled()) throw Cancelled();
      throw TransportError("无法连接本机曲库");
    }
  }
  try {
    waitSocket(fd, POLLOUT, token, 5000);
  } catch (...) {
    unbindSocket(token, fd);
    closeSocket(fd);
    throw;
  }
  int soError = 0;
#if defined(_WIN32)
  int length = sizeof(soError);
  ::getsockopt(fd, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&soError), &length);
#else
  socklen_t length = sizeof(soError);
  ::getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &length);
#endif
  if (soError != 0) {
    unbindSocket(token, fd);
    closeSocket(fd);
    if (token && token->cancelled()) throw Cancelled();
    throw TransportError("无法连接本机曲库");
  }
  return fd;
}

void sendAll(socket_t fd, const std::string& bytes, CancelToken* token) {
  size_t sent = 0;
  while (sent < bytes.size()) {
    waitSocket(fd, POLLOUT, token, 5000);
#if defined(_WIN32)
    const int n = ::send(fd, bytes.data() + sent, static_cast<int>(bytes.size() - sent), 0);
#else
    const ssize_t n = ::send(fd, bytes.data() + sent, bytes.size() - sent, 0);
#endif
    if (n < 0) {
#if defined(_WIN32)
      const int err = lastSocketError();
      if (err == WSAEINTR || err == WSAEWOULDBLOCK) continue;
#else
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
#endif
      if (token && token->cancelled()) throw Cancelled();
      throw TransportError("发送本机请求失败");
    }
    if (n == 0) throw TransportError("发送本机请求失败");
    sent += static_cast<size_t>(n);
  }
}

size_t readSome(socket_t fd, char* buffer, size_t capacity, CancelToken* token) {
  const int timeout = readTimeoutMs();
  for (;;) {
    waitSocket(fd, POLLIN, token, timeout);
#if defined(_WIN32)
    const int n = ::recv(fd, buffer, static_cast<int>(capacity), 0);
#else
    const ssize_t n = ::recv(fd, buffer, capacity, 0);
#endif
    if (n < 0) {
#if defined(_WIN32)
      const int err = lastSocketError();
      if (err == WSAEINTR || err == WSAEWOULDBLOCK) continue;
#else
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) continue;
#endif
      if (token && token->cancelled()) throw Cancelled();
      throw TransportError("读取本机响应失败");
    }
    if (n == 0 && token && token->cancelled()) throw Cancelled();
    return static_cast<size_t>(n);
  }
}

struct ResponseHeader {
  int status = 0;
  bool chunked = false;
  bool hasLength = false;
  size_t length = 0;
};

ResponseHeader parseHeaderBlock(const std::string& block) {
  const auto firstEnd = block.find("\r\n");
  if (firstEnd == std::string::npos) throw TransportError("本机响应无效");
  const std::string statusLine = block.substr(0, firstEnd);
  const auto firstSpace = statusLine.find(' ');
  if (firstSpace == std::string::npos) throw TransportError("本机响应无效");
  const auto secondSpace = statusLine.find(' ', firstSpace + 1);
  const std::string code = secondSpace == std::string::npos ? statusLine.substr(firstSpace + 1)
                                                            : statusLine.substr(firstSpace + 1, secondSpace - firstSpace - 1);
  ResponseHeader header;
  if (code.size() != 3 || code[0] < '1' || code[0] > '5' || code[1] < '0' || code[1] > '9' || code[2] < '0' || code[2] > '9') {
    throw TransportError("本机响应无效");
  }
  header.status = (code[0] - '0') * 100 + (code[1] - '0') * 10 + (code[2] - '0');
  size_t cursor = firstEnd + 2;
  while (cursor < block.size()) {
    auto next = block.find("\r\n", cursor);
    const bool last = next == std::string::npos;
    if (last) next = block.size();
    const std::string row = block.substr(cursor, next - cursor);
    cursor = last ? block.size() : next + 2;
    if (row.empty()) break;
    const auto colon = row.find(':');
    if (colon == std::string::npos) continue;
    const std::string name = lowerCopy(trimCopy(row.substr(0, colon)));
    const std::string value = trimCopy(row.substr(colon + 1));
    if (name == "content-length") {
      if (value.empty()) throw TransportError("本机响应无效");
      for (unsigned char c : value) {
        if (c < '0' || c > '9') throw TransportError("本机响应无效");
      }
      try {
        size_t used = 0;
        const unsigned long long parsed = std::stoull(value, &used, 10);
        if (used != value.size() || parsed > kMaxBody) throw TransportError(parsed > kMaxBody ? "本机响应过大" : "本机响应无效");
        const size_t nextLength = static_cast<size_t>(parsed);
        if (header.hasLength && header.length != nextLength) throw TransportError("本机响应无效");
        header.hasLength = true;
        header.length = nextLength;
      } catch (const TransportError&) {
        throw;
      } catch (...) {
        throw TransportError("本机响应无效");
      }
    } else if (name == "transfer-encoding") {
      if (lowerCopy(value).find("chunked") != std::string::npos) header.chunked = true;
    }
  }
  if (header.chunked && header.hasLength) throw TransportError("本机响应无效");
  if (header.hasLength && header.length > kMaxBody) throw TransportError("本机响应过大");
  return header;
}

std::string readContent(socket_t fd, std::string pending, size_t length, CancelToken* token) {
  if (length > kMaxBody) throw TransportError("本机响应过大");
  if (pending.size() > kMaxBody) throw TransportError("本机响应过大");
  while (pending.size() < length) {
    char buffer[8192];
    const size_t n = readSome(fd, buffer, sizeof(buffer), token);
    if (n == 0) throw TransportError("本机响应不完整");
    if (n > kMaxBody - pending.size()) throw TransportError("本机响应过大");
    pending.append(buffer, n);
  }
  pending.resize(length);
  return pending;
}

std::string readChunked(socket_t fd, std::string pending, CancelToken* token) {
  std::string body;
  auto pull = [&] {
    char buffer[8192];
    const size_t n = readSome(fd, buffer, sizeof(buffer), token);
    if (n == 0) throw TransportError("本机响应不完整");
    if (pending.size() > kMaxBody + kMaxChunkLine || n > (kMaxBody + kMaxChunkLine) - pending.size()) {
      throw TransportError("本机响应过大");
    }
    pending.append(buffer, n);
  };
  auto takeLine = [&](size_t maxLine) {
    for (;;) {
      const auto pos = pending.find("\r\n");
      if (pos != std::string::npos) {
        if (pos > maxLine) throw TransportError("本机响应无效");
        std::string line = pending.substr(0, pos);
        pending.erase(0, pos + 2);
        return line;
      }
      if (pending.size() > maxLine) throw TransportError("本机响应无效");
      pull();
    }
  };
  for (;;) {
    std::string line = takeLine(kMaxChunkLine);
    const auto semi = line.find(';');
    if (semi != std::string::npos) line.resize(semi);
    line = trimCopy(line);
    if (line.empty() || line.size() > 16) throw TransportError("本机响应无效");
    size_t chunkSize = 0;
    for (unsigned char c : line) {
      size_t digit = 0;
      if (c >= '0' && c <= '9') digit = static_cast<size_t>(c - '0');
      else if (c >= 'a' && c <= 'f') digit = static_cast<size_t>(c - 'a' + 10);
      else if (c >= 'A' && c <= 'F') digit = static_cast<size_t>(c - 'A' + 10);
      else throw TransportError("本机响应无效");
      if (chunkSize > (kMaxBody >> 4)) throw TransportError("本机响应过大");
      chunkSize = (chunkSize << 4) | digit;
    }
    if (chunkSize == 0) {
      size_t trailerBytes = 0;
      for (;;) {
        const std::string trailer = takeLine(kMaxChunkLine);
        if (trailer.empty()) break;
        if (trailer.size() + 2 > kMaxTrailers - trailerBytes) throw TransportError("本机响应过大");
        trailerBytes += trailer.size() + 2;
      }
      return body;
    }
    if (chunkSize > kMaxBody - body.size()) throw TransportError("本机响应过大");
    while (pending.size() < chunkSize + 2) pull();
    body.append(pending, 0, chunkSize);
    if (pending.compare(chunkSize, 2, "\r\n") != 0) throw TransportError("本机响应无效");
    pending.erase(0, chunkSize + 2);
  }
}

std::string readUntilClose(socket_t fd, std::string pending, CancelToken* token) {
  for (;;) {
    char buffer[8192];
    const size_t n = readSome(fd, buffer, sizeof(buffer), token);
    if (n == 0) break;
    pending.append(buffer, n);
    if (pending.size() > kMaxBody) throw TransportError("本机响应过大");
  }
  return pending;
}

std::string buildRequest(const std::string& method, const std::string& target, int port) {
  if (method != "GET" && method != "POST") throw TransportError("不支持的请求方法");
  if (target.empty() || target[0] != '/' || (target.size() > 1 && target[1] == '/')) throw TransportError("无效的本机路径");
  std::string request = method + " " + target + " HTTP/1.1\r\n";
  request += "Host: 127.0.0.1:" + std::to_string(port) + "\r\n";
  request += "Connection: close\r\n";
  if (method == "POST") request += "Content-Length: 0\r\n";
  request += "\r\n";
  return request;
}

}  // namespace

int bridgePort() {
  const char* env = std::getenv("BRIDGE_PORT");
  if (!env || env[0] == '\0') return 17650;
  char* end = nullptr;
  errno = 0;
  const long value = std::strtol(env, &end, 10);
  if (errno != 0 || end == env || (end && *end != '\0') || value < 1 || value > 65535) return -1;
  return static_cast<int>(value);
}

HttpClient::HttpClient(int port) : port_(port) {
  if (port_ < 1 || port_ > 65535) throw TransportError("本机曲库端口无效");
}

HttpResponse HttpClient::request(const std::string& method, const std::string& target, CancelToken* cancel) const {
  if (cancel && cancel->cancelled()) throw Cancelled();
  const std::string bytes = buildRequest(method, target, port_);
  socket_t fd = connectLoopback(port_, cancel);
  struct SocketGuard {
    socket_t fd;
    CancelToken* token;
    ~SocketGuard() {
      unbindSocket(token, fd);
      closeSocket(fd);
    }
  } guard{fd, cancel};
  try {
    sendAll(fd, bytes, cancel);
    std::string pending;
    size_t headerEnd = std::string::npos;
    while (headerEnd == std::string::npos) {
      char buffer[4096];
      const size_t n = readSome(fd, buffer, sizeof(buffer), cancel);
      if (n == 0) throw TransportError("本机响应不完整");
      pending.append(buffer, n);
      if (pending.size() > kMaxHeaders + kMaxBody) throw TransportError("本机响应过大");
      headerEnd = pending.find("\r\n\r\n");
      if (headerEnd == std::string::npos && pending.size() > kMaxHeaders) throw TransportError("本机响应无效");
    }
    if (headerEnd > kMaxHeaders) throw TransportError("本机响应无效");
    const ResponseHeader header = parseHeaderBlock(pending.substr(0, headerEnd));
    std::string rest = pending.substr(headerEnd + 4);
    HttpResponse response;
    response.status = header.status;
    if (header.chunked) response.body = readChunked(fd, std::move(rest), cancel);
    else if (header.hasLength) response.body = readContent(fd, std::move(rest), header.length, cancel);
    else response.body = readUntilClose(fd, std::move(rest), cancel);
    return response;
  } catch (...) {
    unbindSocket(cancel, fd);
    throw;
  }
}

}  // namespace vdj
