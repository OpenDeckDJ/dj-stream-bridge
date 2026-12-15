#pragma once

// Self-contained OnlineSource ABI for the 8.5 host.
// LP64 (macOS): GUID::Data1 is unsigned long and sizeof(GUID) == 24.
// LLP64 (Windows): use the system GUID and sizeof(GUID) == 16.
// Set VDJ_EXTERNAL_SDK and add the vendor include path to use an external SDK instead.

#if defined(VDJ_EXTERNAL_SDK)
#include "vdjPlugin8.h"
#if __has_include("vdjOnlineSource8.h")
#include "vdjOnlineSource8.h"
#elif __has_include("vdjOnlineSource.h")
#include "vdjOnlineSource.h"
#else
#error "VDJ_EXTERNAL_SDK is set but no online source header was found"
#endif
#if !defined(E_FAIL)
#define E_FAIL ((HRESULT)0x80004005L)
#endif
#if !defined(NO_ERROR)
#define NO_ERROR 0
#endif
#if !defined(CLASS_E_CLASSNOTAVAILABLE)
#define CLASS_E_CLASSNOTAVAILABLE ((HRESULT)-1)
#endif
#else

#include <stddef.h>
#include <stdint.h>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#ifndef VDJ_EXPORT
#define VDJ_EXPORT __declspec(dllexport)
#endif
#ifndef VDJ_API
#define VDJ_API __stdcall
#endif
#ifndef VDJ_BITMAP
#define VDJ_BITMAP HBITMAP
#endif
#ifndef VDJ_HINSTANCE
#define VDJ_HINSTANCE HINSTANCE
#endif
#ifndef VDJ_WINDOW
#define VDJ_WINDOW HWND
#endif
#else
#define VDJ_EXPORT __attribute__((visibility("default")))
#define VDJ_API
#define VDJ_BITMAP char*
#define VDJ_HINSTANCE void*
#define VDJ_WINDOW void*
typedef int32_t HRESULT;
typedef uint32_t ULONG;
typedef uint32_t DWORD;
#ifndef GUID_DEFINED
#define GUID_DEFINED
typedef struct _GUID {
  unsigned long Data1;
  unsigned short Data2;
  unsigned short Data3;
  unsigned char Data4[8];
} GUID;
#endif
#ifndef S_OK
#define S_OK ((HRESULT)0x00000000L)
#endif
#ifndef S_FALSE
#define S_FALSE ((HRESULT)0x00000001L)
#endif
#ifndef E_NOTIMPL
#define E_NOTIMPL ((HRESULT)0x80004001L)
#endif
#ifndef E_FAIL
#define E_FAIL ((HRESULT)0x80004005L)
#endif
#ifndef CLASS_E_CLASSNOTAVAILABLE
#define CLASS_E_CLASSNOTAVAILABLE ((HRESULT)-1)
#endif
#ifndef NO_ERROR
#define NO_ERROR 0
#endif
#endif

#if !defined(E_FAIL)
#define E_FAIL ((HRESULT)0x80004005L)
#endif
#if !defined(NO_ERROR)
#define NO_ERROR 0
#endif
#if !defined(CLASS_E_CLASSNOTAVAILABLE)
#define CLASS_E_CLASSNOTAVAILABLE ((HRESULT)-1)
#endif

#if defined(_WIN32)
static_assert(sizeof(GUID) == 16, "Windows GUID must be 16 bytes");
#else
static_assert(sizeof(unsigned long) == 8, "macOS GUID::Data1 must be an 8-byte unsigned long");
static_assert(sizeof(GUID) == 24, "macOS LP64 GUID must be 24 bytes");
static_assert(offsetof(GUID, Data1) == 0, "GUID::Data1 offset");
static_assert(offsetof(GUID, Data2) == 8, "GUID::Data2 offset");
static_assert(offsetof(GUID, Data3) == 10, "GUID::Data3 offset");
static_assert(offsetof(GUID, Data4) == 12, "GUID::Data4 offset");
#endif

struct IVdjString {
  virtual void VDJ_API operator=(const char* value) = 0;
};

struct IVdjTracksList {
  virtual void VDJ_API add(const char* uniqueId, const char* title, const char* artist, const char* remix = 0,
                           const char* genre = 0, const char* label = 0, const char* comment = 0,
                           const char* coverUrl = 0, const char* streamUrl = 0, float length = 0, float bpm = 0,
                           int key = 0, int year = 0, bool isVideo = 0, bool isKaraoke = 0) = 0;
  virtual void VDJ_API finish() = 0;
};

struct IVdjSubfoldersList {
  virtual void VDJ_API add(const char* folderUniqueId, const char* folderName = 0) = 0;
};

struct IVdjContextMenu {
  virtual void VDJ_API add(const char* menuEntry) = 0;
};

struct IVdjOAuth {
  virtual void VDJ_API open(const char* authorizeUrl) = 0;
  virtual void VDJ_API getToken(const char* code, const char* tokenUrl, const char* tokenPost = 0) = 0;
  virtual void VDJ_API refreshToken(const char* refresh_token, const char* tokenUrl, const char* tokenPost = 0) = 0;
};

struct IVdjCallbacks8 {
  virtual HRESULT VDJ_API SendCommand(const char* command) = 0;
  virtual HRESULT VDJ_API GetInfo(const char* command, double* result) = 0;
  virtual HRESULT VDJ_API GetStringInfo(const char* command, void* result, int size) = 0;
  virtual HRESULT VDJ_API DeclareParameter(void* parameter, int type, int id, const char* name, const char* shortName, float defaultValue) = 0;
  virtual HRESULT VDJ_API GetSongBuffer(int pos, int nb, short** buffer) = 0;
};

struct TVdjPluginInfo8 {
  const char* PluginName;
  const char* Author;
  const char* Description;
  const char* Version;
  VDJ_BITMAP Bitmap;
  DWORD Flags;
};

struct TVdjPluginInterface8 {
  DWORD Type;
  const char* Xml;
  void* ImageBuffer;
  int ImageSize;
  VDJ_WINDOW hWnd;
};

class IVdjPlugin8 {
 public:
  virtual HRESULT VDJ_API OnLoad() { return S_OK; }
  virtual HRESULT VDJ_API OnGetPluginInfo(TVdjPluginInfo8* info) { (void)info; return E_NOTIMPL; }
  virtual ULONG VDJ_API Release() { delete this; return 0; }
  virtual ~IVdjPlugin8() {}
  virtual HRESULT VDJ_API OnParameter(int id) { (void)id; return S_OK; }
  virtual HRESULT VDJ_API OnGetParameterString(int id, char* outParam, int outParamSize) {
    (void)id;
    (void)outParam;
    (void)outParamSize;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API OnGetUserInterface(TVdjPluginInterface8* pluginInterface) {
    (void)pluginInterface;
    return E_NOTIMPL;
  }

  VDJ_HINSTANCE hInstance;
  IVdjCallbacks8* cb;
};

class IVdjPluginOnlineSource : public IVdjPlugin8 {
 public:
  virtual HRESULT VDJ_API IsLogged() { return E_NOTIMPL; }
  virtual HRESULT VDJ_API OnLogin() { return E_NOTIMPL; }
  virtual HRESULT VDJ_API OnLogout() { return E_NOTIMPL; }
  IVdjOAuth* oauth;
  virtual HRESULT VDJ_API OnOAuth(const char* access_token, size_t access_token_expire, const char* refresh_token,
                                  const char* code, const char* errorMessage) {
    (void)access_token;
    (void)access_token_expire;
    (void)refresh_token;
    (void)code;
    (void)errorMessage;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API OnSearch(const char* search, IVdjTracksList* tracksList) = 0;
  virtual HRESULT VDJ_API OnSearchCancel() { return E_NOTIMPL; }
  virtual HRESULT VDJ_API GetStreamUrl(const char* uniqueId, IVdjString& url, IVdjString& errorMessage) {
    (void)uniqueId;
    (void)url;
    (void)errorMessage;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API GetFolderList(IVdjSubfoldersList* subfoldersList) {
    (void)subfoldersList;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API GetFolder(const char* folderUniqueId, IVdjTracksList* tracksList) {
    (void)folderUniqueId;
    (void)tracksList;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API GetContextMenu(const char* uniqueId, IVdjContextMenu* contextMenu) {
    (void)uniqueId;
    (void)contextMenu;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API OnContextMenu(const char* uniqueId, size_t menuIndex) {
    (void)uniqueId;
    (void)menuIndex;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API GetFolderContextMenu(const char* folderUniqueId, IVdjContextMenu* contextMenu) {
    (void)folderUniqueId;
    (void)contextMenu;
    return E_NOTIMPL;
  }
  virtual HRESULT VDJ_API OnFolderContextMenu(const char* folderUniqueId, size_t menuIndex) {
    (void)folderUniqueId;
    (void)menuIndex;
    return E_NOTIMPL;
  }
};

#if defined(__LP64__) || defined(_WIN64)
static_assert(sizeof(void*) == 8, "OnlineSource host is 64-bit");
static_assert(sizeof(IVdjPlugin8) == 24, "IVdjPlugin8 data layout");
static_assert(sizeof(IVdjPluginOnlineSource) == 32, "IVdjPluginOnlineSource data layout");
#endif

#ifndef VDJCLASS8GUID_DEFINED
#define VDJCLASS8GUID_DEFINED
static const GUID CLSID_VdjPlugin8 = {0xED8A8D87, 0xF4F9, 0x4DCD, {0xBD, 0x24, 0x29, 0x14, 0x12, 0xE9, 0x3B, 0x60}};
static const GUID IID_IVdjPluginOnlineSource = {0x85d20f05, 0x0ccf, 0x4cab, {0xaa, 0x50, 0x1c, 0x04, 0xea, 0xb6, 0xb8, 0x5d}};
#endif

#ifndef NODLLEXPORT
#ifdef __cplusplus
extern "C" {
#endif
VDJ_EXPORT HRESULT VDJ_API DllGetClassObject(const GUID& rclsid, const GUID& riid, void** ppObject);
#ifdef __cplusplus
}
#endif
#endif

#endif
