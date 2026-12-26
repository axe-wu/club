#ifdef _WIN32
#define NOMINMAX
#include "logic.hpp"
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <memory>
#include <mutex>
#include <thread>
#include <windows.h>

#include <uiautomation.h>
#include <wrl/client.h>

namespace {
using namespace snap;
using namespace std::chrono_literals;
using Clock = std::chrono::steady_clock;
using Microsoft::WRL::ComPtr;
constexpr size_t maxDepth = 16;
constexpr int maxRpcs = 20;
using Element = ComPtr<IUIAutomationElement>;
struct Request {
  HWND hwnd;
  int x, y;
  bool chromium;
  Clock::time_point deadline;
};
struct Node {
  Hit hit;
  Element element;
};
using Path = std::vector<Node>;
bool refined(const Path &path) {
  return std::any_of(path.begin(), path.end(), [&](const auto &n) {
    return n.hit.refines(path.front().hit);
  });
}
void check(HRESULT hr) {
  if (FAILED(hr))
    throw hr;
}
Hit readHit(IUIAutomationElement *element, int index) {
  RECT rect{};
  CONTROLTYPEID type = 0;
  BOOL off = FALSE;
  // A layout-only wrapper may not expose a rectangle.
  HRESULT hr = element->get_CachedBoundingRectangle(&rect);
  if (hr != static_cast<HRESULT>(UIA_E_NOTSUPPORTED))
    check(hr);
  element->get_CachedControlType(&type);
  element->get_CachedIsOffscreen(&off);
  return {rect.left,
          rect.top,
          int64_t(rect.right) - rect.left,
          int64_t(rect.bottom) - rect.top,
          type,
          index,
          off != FALSE,
          {}};
}
std::string readName(IUIAutomationElement *element) {
  BSTR name = nullptr;
  element->get_CachedName(&name);
  if (!name)
    return {};
  // At most two UTF-16 code units per scalar. quote() enforces the scalar
  // limit.
  auto len = std::min(144u, SysStringLen(name));
  if (len && (name[len - 1] & 0xFC00) == 0xD800)
    --len;
  char bytes[576];
  int n = WideCharToMultiByte(CP_UTF8, 0, name, static_cast<int>(len), bytes,
                              sizeof(bytes), nullptr, nullptr);
  SysFreeString(name);
  if (n <= 0)
    return {};
  return std::string(bytes, static_cast<size_t>(n));
}
class Probe {
  ComPtr<IUIAutomation> uia;
  ComPtr<IUIAutomationCacheRequest> cache;
  Activation activation;
  Path saved;
  HWND target = nullptr;
  Clock::time_point refreshed{};
  Request point{};
  int calls = 0;
  bool retraced = false;
  bool available() const {
    return calls < maxRpcs && Clock::now() < point.deadline;
  }
  void descend(Path &path) {
    if (path.size() >= maxDepth || !available())
      return;
    ComPtr<IUIAutomationElementArray> children;
    check(path.back().element->GetCachedChildren(&children));
    if (!children)
      return;
    int length = 0;
    check(children->get_Length(&length));
    Choices choices;
    for (int i = 0; i < length && available(); ++i) {
      Element child;
      check(children->GetElement(i, &child));
      choices.add(readHit(child.Get(), i), point.x, point.y);
    }
    auto visit = [&](const Hit &hit) {
      Element child, updated;
      check(children->GetElement(hit.index, &child));
      ++calls;
      check(child->BuildUpdatedCache(cache.Get(), &updated));
      auto current = readHit(updated.Get(), hit.index);
      if (!current.empty() && !current.contains(point.x, point.y))
        return;
      current.label = readName(updated.Get());
      path.push_back({current, updated});
      descend(path);
      // A refreshed wrapper may itself be the hit. Drop only empty leaves.
      if (path.back().hit.empty())
        path.pop_back();
    };
    auto depth = path.size();
    if (const auto *hit = choices.best()) {
      if (!available())
        return;
      visit(*hit);
      if (path.size() <= depth + 1 && !retraced && available()) {
        if (const auto *later = choices.best(hit->index)) {
          retraced = true;
          auto first = path;
          path.resize(depth);
          visit(*later);
          if (path.size() <= first.size())
            path = std::move(first);
        }
      }
    } else {
      for (const auto &wrapper : choices.wrappers) {
        if (!available())
          break;
        visit(wrapper);
        if (path.size() > depth)
          break;
      }
    }
  }
  Path fromHandle(HWND hwnd) {
    Element root;
    ++calls;
    check(uia->ElementFromHandleBuildCache(hwnd, cache.Get(), &root));
    auto hit = readHit(root.Get(), 0);
    if (!hit.contains(point.x, point.y))
      return {};
    hit.label = readName(root.Get());
    Path path{{hit, root}};
    descend(path);
    return path;
  }
  Path search() {
    const auto age = Clock::now() - refreshed;
    if (target != point.hwnd || age >= 200ms)
      saved.clear();
    target = point.hwnd;
    if (!saved.empty()) {
      if (age < 120ms && saved.back().hit.contains(point.x, point.y))
        return saved;
      saved.pop_back();
      while (!saved.empty() && !saved.back().hit.contains(point.x, point.y))
        saved.pop_back();
      if (!saved.empty()) {
        try {
          auto path = saved;
          descend(path);
          if (refined(path) || !available())
            return path;
        } catch (HRESULT hr) {
          if (hr != static_cast<HRESULT>(UIA_E_ELEMENTNOTAVAILABLE))
            throw;
          // A provider rebuilt its subtree. Retry from the HWND with the
          // remaining budget instead of reusing stale ancestors.
          saved.clear();
        }
      }
    }
    if (!available())
      return {};
    refreshed = Clock::now();
    return fromHandle(target);
  }

public:
  Probe() {
    SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (FAILED(CoCreateInstance(__uuidof(CUIAutomation8), nullptr,
                                CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&uia))))
      check(CoCreateInstance(__uuidof(CUIAutomation), nullptr,
                             CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&uia)));
    ComPtr<IUIAutomation6> modern;
    if (SUCCEEDED(uia.As(&modern))) {
      modern->put_ConnectionTimeout(40);
      modern->put_TransactionTimeout(40);
    }
    check(uia->CreateCacheRequest(&cache));
    ComPtr<IUIAutomationCondition> view;
    check(uia->get_ControlViewCondition(&view));
    check(cache->put_TreeFilter(view.Get()));
    check(cache->put_TreeScope(
        static_cast<TreeScope>(TreeScope_Element | TreeScope_Children)));
    check(cache->put_AutomationElementMode(AutomationElementMode_Full));
    for (auto id : {UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId,
                    UIA_NamePropertyId, UIA_IsOffscreenPropertyId})
      check(cache->AddProperty(id));
  }
  std::string run(Request input) {
    point = input;
    calls = 0;
    retraced = false;
    Path path;
    try {
      path = search();
      if (!refined(path) && available()) {
        POINT pt{point.x, point.y};
        if (ScreenToClient(target, &pt)) {
          HWND child = ChildWindowFromPointEx(
              target, pt, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
          if (child && child != target) {
            auto inner = fromHandle(child);
            // Measure child controls against the top-level HWND, even when
            // the child HWND itself is the control.
            path.insert(path.end(), inner.begin(), inner.end());
            if (path.size() > maxDepth)
              path.erase(path.begin() + 1, path.end() - (maxDepth - 1));
          }
        }
      }
    } catch (HRESULT hr) {
      saved.clear();
      if (hr == E_ACCESSDENIED ||
          hr == static_cast<HRESULT>(UIA_E_ELEMENTNOTAVAILABLE))
        return json({}, false);
      throw;
    }
    // A soft deadline stops descent, but the caller can still use ancestors.
    const bool found = refined(path);
    saved.clear();
    if (found && available())
      saved = path;
    std::vector<Hit> hits;
    for (const auto &n : path)
      if (!n.hit.empty())
        hits.push_back(n.hit);
    const bool retry =
        point.chromium &&
        activation.retry(reinterpret_cast<uint64_t>(target), found);
    return json(hits, retry);
  }
};

// Only the MTA touches COM. The worker owns the output buffer and never lends
// it to the thread, even when a provider outlives the caller's deadline.
struct Job {
  Request input{};
  bool done = false;
  std::string response;
};
struct State {
  std::mutex mutex;
  std::condition_variable cv;
  std::shared_ptr<Job> pending;
  bool stop = false;
};
std::shared_ptr<State> state;
void serve(std::shared_ptr<State> s) {
  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  try {
    check(hr);
    Probe probe;
    std::unique_lock lock(s->mutex);
    while (true) {
      s->cv.wait(lock, [&] { return s->stop || s->pending; });
      if (s->stop)
        break;
      auto job = s->pending;
      lock.unlock();
      std::string response;
      try {
        response = probe.run(job->input);
      } catch (...) {
      }
      lock.lock();
      job->response = std::move(response);
      job->done = true;
      s->pending.reset();
      s->cv.notify_all();
    }
  } catch (...) {
    std::lock_guard lock(s->mutex);
    s->stop = true;
    s->cv.notify_all();
  }
  if (SUCCEEDED(hr))
    CoUninitialize();
}
} // namespace
extern "C" __declspec(dllexport) int32_t t3_win_uia_init() noexcept {
  try {
    if (state)
      return 0;
    // Keep code mapped until worker exit if COM stalls during shutdown.
    HMODULE module = nullptr;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                                GET_MODULE_HANDLE_EX_FLAG_PIN,
                            reinterpret_cast<LPCWSTR>(&state), &module))
      return -1;
    auto s = std::make_shared<State>();
    std::thread(serve, s).detach();
    state = s;
    return 0;
  } catch (...) {
    return -1;
  }
}
extern "C" __declspec(dllexport) int32_t
t3_win_uia_probe(uint64_t hwnd, int32_t x, int32_t y, uint32_t budget,
                 uint32_t flags, uint8_t *out, uint32_t cap) noexcept {
  try {
    auto s = state;
    if (!s || !out)
      return -1;
    std::unique_lock lock(s->mutex);
    if (s->stop)
      return -1;
    // Calls are synchronous on the worker. A previous job still pending
    // here has already exceeded its hard deadline.
    if (s->pending)
      return -3;
    auto job = std::make_shared<Job>();
    auto timeout = std::chrono::milliseconds(budget);
    job->input = {reinterpret_cast<HWND>(hwnd), x, y, (flags & 1) != 0,
                  Clock::now() + timeout};
    s->pending = job;
    s->cv.notify_all();
    if (!s->cv.wait_for(lock, timeout + 25ms,
                        [&] { return job->done || s->stop; }))
      return -3;
    if (job->response.empty())
      return -1;
    if (job->response.size() > cap)
      return -2;
    std::memcpy(out, job->response.data(), job->response.size());
    return static_cast<int32_t>(job->response.size());
  } catch (...) {
    return -1;
  }
}
extern "C" __declspec(dllexport) void t3_win_uia_dispose() noexcept {
  if (auto s = std::move(state)) {
    std::lock_guard lock(s->mutex);
    s->stop = true;
    s->cv.notify_all();
  }
}
#endif
