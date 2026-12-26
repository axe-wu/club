#pragma once
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <deque>
#include <string>
#include <string_view>
#include <vector>

namespace snap {
inline std::string_view role(int type) {
  static constexpr std::string_view names[] = {
      "button",     "calendar",    "checkbox",    "combobox",    "edit",
      "hyperlink",  "image",       "listitem",    "list",        "menu",
      "menubar",    "menuitem",    "progressbar", "radiobutton", "scrollbar",
      "slider",     "spinner",     "statusbar",   "tab",         "tabitem",
      "text",       "toolbar",     "tooltip",     "tree",        "treeitem",
      "custom",     "group",       "thumb",       "datagrid",    "dataitem",
      "document",   "splitbutton", "window",      "pane",        "header",
      "headeritem", "table",       "titlebar",    "separator",   "semanticzoom",
      "appbar",     "custom"};
  return type >= 50000 && type <= 50041 ? names[type - 50000] : "custom";
}
struct Hit {
  int64_t x = 0, y = 0, w = 0, h = 0;
  int type = 0, index = 0;
  bool off = false;
  std::string label;
  bool empty() const { return w <= 0 || h <= 0; }
  bool contains(int px, int py) const {
    return px >= x && py >= y && px < x + w && py < y + h;
  }
  bool coarse() const {
    auto r = role(type);
    return r == "window" || r == "pane" || r == "document" || r == "custom";
  }
  bool refines(const Hit &root) const {
    return !empty() && !coarse() && (root.w - w > 4 || root.h - h > 4);
  }
  bool beats(const Hit &other) const {
    if (off != other.off)
      return !off;
    if (std::abs(w - other.w) <= 4 && std::abs(h - other.h) <= 4)
      return index > other.index;
    return uint64_t(w) * h < uint64_t(other.w) * other.h;
  }
};
// The 4px tolerance is not transitive. Select in tree order, never std::sort.
struct Choices {
  std::vector<Hit> direct, wrappers;
  void add(const Hit &child, int x, int y) {
    if (child.contains(x, y))
      direct.push_back(child);
    else if (child.empty() && wrappers.size() < 3 &&
             (child.coarse() || role(child.type) == "group"))
      wrappers.push_back(child);
  }
  const Hit *best(int after = -1) const {
    const Hit *result = nullptr;
    for (auto &child : direct)
      if (child.index > after && (!result || child.beats(*result)))
        result = &child;
    return result;
  }
};
class Activation {
  struct Entry {
    uint64_t hwnd;
    int attempts;
  };
  std::deque<Entry> entries;

public:
  bool retry(uint64_t hwnd, bool fine) {
    auto it = std::find_if(entries.begin(), entries.end(),
                           [hwnd](auto &e) { return e.hwnd == hwnd; });
    if (it == entries.end()) {
      if (entries.size() == 256)
        entries.pop_front();
      entries.push_back({hwnd, 0});
      it = entries.end() - 1;
    }
    if (fine)
      it->attempts = 2;
    if (it->attempts >= 2)
      return false;
    ++it->attempts;
    return true;
  }
};
inline std::string quote(std::string_view utf8) {
  std::string out = "\"";
  int count = 0;
  for (unsigned char c : utf8) {
    if ((c & 0xc0) != 0x80 && ++count > 72)
      break;
    if (c < 32) {
      constexpr char hex[] = "0123456789abcdef";
      out += "\\u00";
      out += hex[c >> 4];
      out += hex[c & 15];
    } else {
      if (c == '"' || c == '\\')
        out += '\\';
      out += static_cast<char>(c);
    }
  }
  return out + '"';
}
inline std::string json(const std::vector<Hit> &path, bool retry) {
  std::string result = R"({"elements":[)";
  for (auto it = path.rbegin(); it != path.rend(); ++it) {
    if (it->empty())
      continue;
    if (result.back() != '[')
      result += ',';
    result += R"({"bounds":{"x":)" + std::to_string(it->x) + R"(,"y":)" +
              std::to_string(it->y) + R"(,"width":)" + std::to_string(it->w) +
              R"(,"height":)" + std::to_string(it->h) + R"(},"role":)" +
              quote(role(it->type)) + R"(,"label":)" + quote(it->label) + "}";
  }
  return result + (retry ? R"(],"retry":true})" : R"(],"retry":false})");
}
} // namespace snap
