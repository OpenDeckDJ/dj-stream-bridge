#include "online_source.h"

#include <cstring>

#if defined(__APPLE__)
#include <CoreFoundation/CoreFoundation.h>
#endif

namespace {

bool guidEquals(const GUID& left, const GUID& right) {
  return left.Data1 == right.Data1 && left.Data2 == right.Data2 && left.Data3 == right.Data3 &&
         std::memcmp(left.Data4, right.Data4, sizeof(left.Data4)) == 0;
}

}  // namespace

extern "C" VDJ_EXPORT HRESULT VDJ_API DllGetClassObject(const GUID& rclsid, const GUID& riid, void** ppObject) {
#if defined(__APPLE__)
  (void)CFBundleGetMainBundle();
#endif
  if (!ppObject) return E_FAIL;
  *ppObject = nullptr;
  if (guidEquals(rclsid, CLSID_VdjPlugin8) && guidEquals(riid, IID_IVdjPluginOnlineSource)) {
    try {
      *ppObject = createBridgeOnlineSource();
      return NO_ERROR;
    } catch (...) {
      return E_FAIL;
    }
  }
  return CLASS_E_CLASSNOTAVAILABLE;
}
