#pragma once

#include <cstdint>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vdj {

class ParseError : public std::runtime_error {
 public:
  explicit ParseError(const std::string& message) : std::runtime_error(message) {}
};

enum class Type { Null, Bool, Int, Float, String, Array, Object };

struct Value {
  Type type = Type::Null;
  bool b = false;
  int64_t i = 0;
  double d = 0;
  std::string s;
  std::vector<Value> a;
  std::vector<std::pair<std::string, Value>> o;

  bool isNull() const { return type == Type::Null; }
  const Value* get(std::string_view key) const;
  std::optional<bool> asBool() const;
  std::optional<int64_t> asInt() const;
  std::optional<double> asNumber() const;
  const std::string* asString() const;
};

Value parseJson(std::string_view text);

}  // namespace vdj
