cmake_minimum_required(VERSION 3.20)
project(dj_bridge_vdj LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(APPLE AND NOT CMAKE_OSX_DEPLOYMENT_TARGET)
  set(CMAKE_OSX_DEPLOYMENT_TARGET "11.0" CACHE STRING "Minimum macOS version" FORCE)
endif()

set(VDJ_SDK_DIR "" CACHE PATH "Optional external OnlineSource SDK include directory")

add_library(dj_bridge_vdj_core STATIC
  src/json.cpp
  src/http_client.cpp
  src/catalog_client.cpp
  src/online_source.cpp
)
set_target_properties(dj_bridge_vdj_core PROPERTIES POSITION_INDEPENDENT_CODE ON CXX_VISIBILITY_PRESET hidden)
target_include_directories(dj_bridge_vdj_core PUBLIC
  "${CMAKE_CURRENT_SOURCE_DIR}/src"
  "${CMAKE_CURRENT_SOURCE_DIR}/sdk"
)
if(VDJ_SDK_DIR)
  target_compile_definitions(dj_bridge_vdj_core PUBLIC VDJ_EXTERNAL_SDK=1)
  target_include_directories(dj_bridge_vdj_core SYSTEM PUBLIC "${VDJ_SDK_DIR}")
endif()
if(MSVC)
  target_compile_options(dj_bridge_vdj_core PRIVATE /W4 /utf-8)
else()
  target_compile_options(dj_bridge_vdj_core PRIVATE -Wall -Wextra -Wpedantic)
endif()

add_library(DJMusicBridge MODULE src/plugin_entry.cpp)
target_link_libraries(DJMusicBridge PRIVATE dj_bridge_vdj_core)
set_target_properties(DJMusicBridge PROPERTIES
  PREFIX ""
  OUTPUT_NAME "DJMusicBridge"
  CXX_VISIBILITY_PRESET hidden
  LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
  LIBRARY_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}"
  LIBRARY_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}"
)
if(APPLE)
  set_target_properties(DJMusicBridge PROPERTIES
    BUNDLE TRUE
    BUNDLE_EXTENSION bundle
    MACOSX_BUNDLE_INFO_PLIST "${CMAKE_CURRENT_SOURCE_DIR}/Info.plist.in"
    MACOSX_BUNDLE_BUNDLE_NAME "DJMusicBridge"
    MACOSX_BUNDLE_GUI_IDENTIFIER "org.djstreambridge.virtualdj.onlinesource"
  )
  target_link_libraries(DJMusicBridge PRIVATE "-framework CoreFoundation")
  target_link_options(DJMusicBridge PRIVATE "LINKER:-exported_symbol,_DllGetClassObject")
elseif(WIN32)
  target_sources(DJMusicBridge PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/DJMusicBridge.def")
  target_link_libraries(DJMusicBridge PRIVATE ws2_32 winhttp shell32)
endif()

add_executable(vdj_plugin_harness src/harness.cpp src/json.cpp src/http_client.cpp)
target_include_directories(vdj_plugin_harness PRIVATE
  "${CMAKE_CURRENT_SOURCE_DIR}/src"
  "${CMAKE_CURRENT_SOURCE_DIR}/sdk"
)
if(VDJ_SDK_DIR)
  target_compile_definitions(vdj_plugin_harness PRIVATE VDJ_EXTERNAL_SDK=1)
  target_include_directories(vdj_plugin_harness SYSTEM PRIVATE "${VDJ_SDK_DIR}")
endif()
if(APPLE)
  target_link_libraries(vdj_plugin_harness PRIVATE "-framework CoreFoundation")
endif()
if(MSVC)
  target_compile_options(vdj_plugin_harness PRIVATE /W4 /utf-8)
else()
  target_compile_options(vdj_plugin_harness PRIVATE -Wall -Wextra -Wpedantic)
endif()
set_target_properties(vdj_plugin_harness PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}"
)
if(WIN32)
  target_link_libraries(vdj_plugin_harness PRIVATE ws2_32 winhttp)
endif()
