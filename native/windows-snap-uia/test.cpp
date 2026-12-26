#include "logic.hpp"
#include <cassert>
using namespace snap;
int main() {
  assert(role(50000) == "button" && role(50040) == "appbar" &&
         role(50041) == "custom");
  Hit window{0, 0, 800, 600, 50032, 0, false, {}};
  Hit group{0, 0, 800, 600, 50026, 0, false, {}};
  assert(!group.refines(window));
  group.w -= 4;
  assert(!group.refines(window));
  --group.w;
  assert(group.refines(window));
  Choices choices;
  for (int i = 0; i < 6; ++i)
    choices.add({0, 0, 0, 20, 50026, i, false, {}}, -2, 4);
  assert(!choices.best() && choices.wrappers.size() == 3);
  Hit a{-10, 0, 10, 10, 50000, 6, false, "a"};
  assert(!a.contains(0, 4) && !a.contains(-2, 10));
  choices.add(a, -2, 4);
  choices.add({-10, 0, 12, 12, 50004, 7, false, {}}, -2, 4);
  choices.add({-3, 3, 2, 2, 50004, 8, true, {}}, -2, 4);
  choices.add({-10, 0, 30, 30, 50033, 9, false, {}}, -2, 4);
  assert(choices.best()->index == 7 && choices.best(7)->index == 9 &&
         !choices.best(9));
  Activation state;
  assert(state.retry(1, false) && state.retry(1, false) &&
         !state.retry(1, false));
  assert(!state.retry(2, true) && !state.retry(2, false));
  for (int i = 3; i <= 257; ++i)
    assert(state.retry(i, false));
  assert(state.retry(1, false));
  std::string label = std::string(71, 'a') + "🪟";
  assert(quote(label + "尾") == "\"" + label + "\"");
  assert(quote("\n\"\\") == R"("\u000a\"\\")");
  assert(
      json({a}, false) ==
      R"({"elements":[{"bounds":{"x":-10,"y":0,"width":10,"height":10},"role":"button","label":"a"}],"retry":false})");
}
