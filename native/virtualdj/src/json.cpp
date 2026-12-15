#include "json.h"

#include <cctype>
#include <cmath>
#include <cstdlib>
#include <limits>

namespace vdj {
namespace {

class Parser {
 public:
  explicit Parser(std::string_view text) : text_(text) {}

  Value parse() {
    skipBom();
    skip();
    if (pos_ >= text_.size()) throw ParseError("empty json");
    Value value = parseValue(0);
    skip();
    if (pos_ != text_.size()) throw ParseError("trailing json");
    return value;
  }

 private:
  std::string_view text_;
  size_t pos_ = 0;

  void skipBom() {
    if (text_.size() >= 3 && static_cast<unsigned char>(text_[0]) == 0xEF &&
        static_cast<unsigned char>(text_[1]) == 0xBB && static_cast<unsigned char>(text_[2]) == 0xBF) {
      pos_ = 3;
    }
  }

  void skip() {
    while (pos_ < text_.size()) {
      const char c = text_[pos_];
      if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos_ += 1;
      else break;
    }
  }

  char peek() const {
    if (pos_ >= text_.size()) throw ParseError("unexpected end");
    return text_[pos_];
  }

  char get() {
    const char c = peek();
    pos_ += 1;
    return c;
  }

  Value parseValue(int depth) {
    skip();
    const char c = peek();
    if (c == '{') return parseObject(depth);
    if (c == '[') return parseArray(depth);
    if (c == '"') return parseString();
    if (c == 't' || c == 'f') return parseBool();
    if (c == 'n') return parseNull();
    if (c == '-' || (c >= '0' && c <= '9')) return parseNumber();
    throw ParseError("invalid json value");
  }

  Value parseNull() {
    expectLiteral("null");
    return Value{};
  }

  Value parseBool() {
    Value value;
    value.type = Type::Bool;
    if (peek() == 't') {
      expectLiteral("true");
      value.b = true;
    } else {
      expectLiteral("false");
      value.b = false;
    }
    return value;
  }

  void expectLiteral(const char* literal) {
    for (const char* p = literal; *p; ++p) {
      if (get() != *p) throw ParseError("invalid literal");
    }
  }

  Value parseNumber() {
    const size_t start = pos_;
    bool neg = false;
    if (peek() == '-') {
      neg = true;
      pos_ += 1;
    }
    if (pos_ >= text_.size() || text_[pos_] < '0' || text_[pos_] > '9') throw ParseError("invalid number");
    if (text_[pos_] == '0') {
      pos_ += 1;
    } else {
      while (pos_ < text_.size() && text_[pos_] >= '0' && text_[pos_] <= '9') pos_ += 1;
    }
    bool fraction = false;
    bool exponent = false;
    if (pos_ < text_.size() && text_[pos_] == '.') {
      fraction = true;
      pos_ += 1;
      if (pos_ >= text_.size() || text_[pos_] < '0' || text_[pos_] > '9') throw ParseError("invalid fraction");
      while (pos_ < text_.size() && text_[pos_] >= '0' && text_[pos_] <= '9') pos_ += 1;
    }
    if (pos_ < text_.size() && (text_[pos_] == 'e' || text_[pos_] == 'E')) {
      exponent = true;
      pos_ += 1;
      if (pos_ < text_.size() && (text_[pos_] == '+' || text_[pos_] == '-')) pos_ += 1;
      if (pos_ >= text_.size() || text_[pos_] < '0' || text_[pos_] > '9') throw ParseError("invalid exponent");
      while (pos_ < text_.size() && text_[pos_] >= '0' && text_[pos_] <= '9') pos_ += 1;
    }
    const std::string token(text_.substr(start, pos_ - start));
    Value value;
    if (!fraction && !exponent) {
      value.type = Type::Int;
      value.i = parseInt(token, neg);
      value.d = static_cast<double>(value.i);
      return value;
    }
    char* end = nullptr;
    const double number = std::strtod(token.c_str(), &end);
    if (!end || *end || !std::isfinite(number)) throw ParseError("invalid number");
    value.type = Type::Float;
    value.d = number;
    return value;
  }

  static int64_t parseInt(const std::string& token, bool neg) {
    size_t index = neg ? 1 : 0;
    uint64_t mag = 0;
    for (; index < token.size(); ++index) {
      const uint64_t digit = static_cast<uint64_t>(token[index] - '0');
      if (mag > (std::numeric_limits<uint64_t>::max() - digit) / 10) throw ParseError("integer overflow");
      mag = mag * 10 + digit;
    }
    if (!neg) {
      if (mag > static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) throw ParseError("integer overflow");
      return static_cast<int64_t>(mag);
    }
    const uint64_t limit = static_cast<uint64_t>(std::numeric_limits<int64_t>::max()) + 1;
    if (mag > limit) throw ParseError("integer overflow");
    if (mag == limit) return std::numeric_limits<int64_t>::min();
    return -static_cast<int64_t>(mag);
  }

  Value parseString() {
    if (get() != '"') throw ParseError("string");
    std::string out;
    while (pos_ < text_.size()) {
      const unsigned char c = static_cast<unsigned char>(text_[pos_]);
      if (c == '"') {
        pos_ += 1;
        Value value;
        value.type = Type::String;
        value.s = std::move(out);
        return value;
      }
      if (c == '\\') {
        pos_ += 1;
        if (pos_ >= text_.size()) throw ParseError("bad escape");
        const char esc = get();
        switch (esc) {
          case '"':
          case '\\':
          case '/':
            out.push_back(esc);
            break;
          case 'b':
            out.push_back('\b');
            break;
          case 'f':
            out.push_back('\f');
            break;
          case 'n':
            out.push_back('\n');
            break;
          case 'r':
            out.push_back('\r');
            break;
          case 't':
            out.push_back('\t');
            break;
          case 'u':
            appendCodePoint(out, readHex4());
            break;
          default:
            throw ParseError("bad escape");
        }
        continue;
      }
      if (c < 0x20) throw ParseError("raw control");
      const size_t length = utf8Length(c);
      if (length == 0 || pos_ + length > text_.size()) throw ParseError("bad utf-8");
      for (size_t i = 0; i < length; ++i) out.push_back(text_[pos_ + i]);
      if (!validUtf8(text_.substr(pos_, length))) throw ParseError("bad utf-8");
      pos_ += length;
    }
    throw ParseError("unterminated string");
  }

  void appendCodePoint(std::string& out, uint32_t cp) {
    if (cp >= 0xD800 && cp <= 0xDBFF) {
      if (pos_ + 6 <= text_.size() && text_[pos_] == '\\' && text_[pos_ + 1] == 'u') {
        pos_ += 2;
        const uint32_t low = readHex4();
        if (low < 0xDC00 || low > 0xDFFF) throw ParseError("bad surrogate");
        cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00);
      } else {
        throw ParseError("lone surrogate");
      }
    } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
      throw ParseError("lone surrogate");
    }
    appendUtf8(out, cp);
  }

  uint32_t readHex4() {
    if (pos_ + 4 > text_.size()) throw ParseError("bad unicode escape");
    uint32_t value = 0;
    for (int i = 0; i < 4; ++i) {
      const unsigned char c = static_cast<unsigned char>(text_[pos_ + static_cast<size_t>(i)]);
      value <<= 4;
      if (c >= '0' && c <= '9') value += c - '0';
      else if (c >= 'a' && c <= 'f') value += c - 'a' + 10;
      else if (c >= 'A' && c <= 'F') value += c - 'A' + 10;
      else throw ParseError("bad unicode escape");
    }
    pos_ += 4;
    return value;
  }

  static void appendUtf8(std::string& out, uint32_t cp) {
    if (cp <= 0x7F) {
      out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FF) {
      out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0xFFFF) {
      out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0x10FFFF) {
      out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else {
      throw ParseError("bad code point");
    }
  }

  static size_t utf8Length(unsigned char lead) {
    if (lead < 0x80) return 1;
    if ((lead & 0xE0) == 0xC0) return 2;
    if ((lead & 0xF0) == 0xE0) return 3;
    if ((lead & 0xF8) == 0xF0) return 4;
    return 0;
  }

  static bool validUtf8(std::string_view bytes) {
    const auto lead = static_cast<unsigned char>(bytes[0]);
    if (bytes.size() == 1) return lead < 0x80;
    for (size_t i = 1; i < bytes.size(); ++i) {
      if ((static_cast<unsigned char>(bytes[i]) & 0xC0) != 0x80) return false;
    }
    uint32_t cp = 0;
    if (bytes.size() == 2) {
      if (lead < 0xC2) return false;
      cp = (static_cast<uint32_t>(lead & 0x1F) << 6) | (static_cast<unsigned char>(bytes[1]) & 0x3F);
    } else if (bytes.size() == 3) {
      cp = (static_cast<uint32_t>(lead & 0x0F) << 12) | ((static_cast<unsigned char>(bytes[1]) & 0x3F) << 6) |
           (static_cast<unsigned char>(bytes[2]) & 0x3F);
      if (cp < 0x800 || (cp >= 0xD800 && cp <= 0xDFFF)) return false;
    } else if (bytes.size() == 4) {
      cp = (static_cast<uint32_t>(lead & 0x07) << 18) | ((static_cast<unsigned char>(bytes[1]) & 0x3F) << 12) |
           ((static_cast<unsigned char>(bytes[2]) & 0x3F) << 6) | (static_cast<unsigned char>(bytes[3]) & 0x3F);
      if (cp < 0x10000 || cp > 0x10FFFF) return false;
    } else {
      return false;
    }
    (void)cp;
    return true;
  }

  Value parseArray(int depth) {
    if (depth >= 32) throw ParseError("json depth");
    if (get() != '[') throw ParseError("array");
    Value value;
    value.type = Type::Array;
    skip();
    if (peek() == ']') {
      pos_ += 1;
      return value;
    }
    while (true) {
      value.a.push_back(parseValue(depth + 1));
      skip();
      const char c = get();
      if (c == ']') break;
      if (c != ',') throw ParseError("array comma");
      skip();
    }
    return value;
  }

  Value parseObject(int depth) {
    if (depth >= 32) throw ParseError("json depth");
    if (get() != '{') throw ParseError("object");
    Value value;
    value.type = Type::Object;
    skip();
    if (peek() == '}') {
      pos_ += 1;
      return value;
    }
    while (true) {
      skip();
      Value key = parseString();
      skip();
      if (get() != ':') throw ParseError("object colon");
      Value child = parseValue(depth + 1);
      value.o.emplace_back(std::move(key.s), std::move(child));
      skip();
      const char c = get();
      if (c == '}') break;
      if (c != ',') throw ParseError("object comma");
    }
    return value;
  }
};

}  // namespace

const Value* Value::get(std::string_view key) const {
  const Value* found = nullptr;
  if (type != Type::Object) return nullptr;
  for (const auto& entry : o) {
    if (entry.first == key) found = &entry.second;
  }
  return found;
}

std::optional<bool> Value::asBool() const {
  if (type != Type::Bool) return std::nullopt;
  return b;
}

std::optional<int64_t> Value::asInt() const {
  if (type == Type::Int) return i;
  if (type == Type::Float && std::isfinite(d) && d >= static_cast<double>(std::numeric_limits<int64_t>::min()) &&
      d <= static_cast<double>(std::numeric_limits<int64_t>::max())) {
    const auto whole = static_cast<int64_t>(d);
    if (static_cast<double>(whole) == d) return whole;
  }
  return std::nullopt;
}

std::optional<double> Value::asNumber() const {
  if (type == Type::Int) return static_cast<double>(i);
  if (type == Type::Float) return d;
  return std::nullopt;
}

const std::string* Value::asString() const {
  if (type != Type::String) return nullptr;
  return &s;
}

Value parseJson(std::string_view text) { return Parser(text).parse(); }

}  // namespace vdj
