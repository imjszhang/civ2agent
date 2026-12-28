cmake_minimum_required(VERSION 3.15)
project(civ2agent VERSION 0.3.1 LANGUAGES CXX)

if(NOT CMAKE_SIZEOF_VOID_P EQUAL 4)
  message(FATAL_ERROR "civ2agent must be built as 32-bit (cmake -A Win32)")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded")

foreach(cfg DEBUG RELEASE RELWITHDEBINFO MINSIZEREL)
  string(TOUPPER ${cfg} CFG)
  set(CMAKE_RUNTIME_OUTPUT_DIRECTORY_${CFG} ${CMAKE_BINARY_DIR}/bin)
  set(CMAKE_LIBRARY_OUTPUT_DIRECTORY_${CFG} ${CMAKE_BINARY_DIR}/bin)
  set(CMAKE_ARCHIVE_OUTPUT_DIRECTORY_${CFG} ${CMAKE_BINARY_DIR}/bin)
endforeach()

add_library(civ2agent SHARED
  dll/dllmain.cpp
  dll/game.cpp
  dll/city_reports.cpp
  dll/city_management.cpp
  dll/server.cpp
  dll/sysdlg.cpp
  dll/lease.cpp
  dll/state.cpp
  dll/mem.cpp
  dll/slot_image.cpp
  dll/text.cpp
  dll/windows.cpp
  dll/dialog.cpp
  dll/modal.cpp
  dll/snapshot.cpp
  dll/actions.cpp
  dll/produce.cpp
  dll/rates.cpp
  dll/flow.cpp
)
target_include_directories(civ2agent PRIVATE dll)
target_compile_options(civ2agent PRIVATE /W3 /EHa /utf-8)
target_link_libraries(civ2agent PRIVATE advapi32 user32 kernel32)
set_target_properties(civ2agent PROPERTIES OUTPUT_NAME civ2agent)

# Disposable test builds only. Never enable handler fault
# injection through the pipe, environment, or game files.
option(CIV2_TEST_LABOR_REFUSE_ONCE "Simulate one rejected labor request in an isolated test build" OFF)
option(CIV2_TEST_LABOR_LOST_RETURN_ONCE "Simulate one lost labor handler return in an isolated test build" OFF)
if(CIV2_TEST_LABOR_REFUSE_ONCE AND CIV2_TEST_LABOR_LOST_RETURN_ONCE)
  message(FATAL_ERROR "Select only one labor test fault")
elseif(CIV2_TEST_LABOR_REFUSE_ONCE)
  target_compile_definitions(civ2agent PRIVATE CIV2_TEST_LABOR_REFUSE_ONCE=1)
elseif(CIV2_TEST_LABOR_LOST_RETURN_ONCE)
  target_compile_definitions(civ2agent PRIVATE CIV2_TEST_LABOR_LOST_RETURN_ONCE=1)
endif()

# No checked profile means no new readings, even in a debug build.
set(CIV2_REPORT_PROFILE "" CACHE FILEPATH "Reviewed city report evidence manifest")
if(CIV2_REPORT_PROFILE)
  include(dll/report_profile.cmake)
  city_report_profile("${CIV2_REPORT_PROFILE}" report_definitions)
  target_compile_definitions(civ2agent PRIVATE ${report_definitions})
  if(report_definitions MATCHES "CIV2_REPORT_(SCORE|DEMOGRAPHICS|ECONOMY|CITIZENS|STOCKS|WORKED|WONDERS)=1")
    enable_report_cpu(civ2agent)
  endif()
endif()

add_executable(civ2agent-launch launch/main.cpp dll/slot_image.cpp)
target_compile_definitions(civ2agent-launch PRIVATE UNICODE _UNICODE)
target_compile_options(civ2agent-launch PRIVATE /W3 /utf-8)
target_link_options(civ2agent-launch PRIVATE /ENTRY:wmainCRTStartup)
target_link_libraries(civ2agent-launch PRIVATE kernel32 user32 advapi32)

enable_testing()
foreach(t slot slot_image)
  add_executable(${t}_test tests/cpp/${t}_test.cpp)
  target_include_directories(${t}_test PRIVATE dll)
  target_compile_options(${t}_test PRIVATE /W3 /utf-8 /EHsc)
  add_test(NAME ${t} COMMAND ${t}_test)
endforeach()

target_sources(slot_image_test PRIVATE dll/slot_image.cpp)
target_link_libraries(slot_image_test PRIVATE advapi32)

add_executable(turn_progress_test tests/cpp/turn_progress_test.cpp)
target_include_directories(turn_progress_test PRIVATE dll)
target_compile_options(turn_progress_test PRIVATE /W3 /utf-8 /EHsc)
add_test(NAME turn_progress COMMAND turn_progress_test)

add_executable(turn_controls_test tests/cpp/turn_controls_test.cpp)
target_include_directories(turn_controls_test PRIVATE dll)
target_compile_options(turn_controls_test PRIVATE /W3 /utf-8 /EHsc)
add_test(NAME turn_controls COMMAND turn_controls_test)

add_executable(lease_test tests/cpp/lease_test.cpp dll/lease.cpp)
target_include_directories(lease_test PRIVATE dll)
target_compile_options(lease_test PRIVATE /W3 /utf-8)
add_test(NAME lease COMMAND lease_test)

add_executable(logic_test
  tests/cpp/logic_test.cpp
  dll/game.cpp
  dll/city_reports.cpp
  dll/city_management.cpp
  dll/server.cpp
  dll/sysdlg.cpp
  dll/lease.cpp
  dll/state.cpp
  dll/mem.cpp
  dll/slot_image.cpp
  dll/text.cpp
  dll/windows.cpp
  dll/dialog.cpp
  dll/modal.cpp
  dll/snapshot.cpp
  dll/actions.cpp
  dll/produce.cpp
  dll/rates.cpp
  dll/flow.cpp
)
target_include_directories(logic_test PRIVATE dll)
target_compile_options(logic_test PRIVATE /W3 /EHa /utf-8)
target_link_libraries(logic_test PRIVATE advapi32 user32 kernel32)
add_test(NAME logic COMMAND logic_test)

add_executable(target_guard_test tests/cpp/target_guard_test.cpp)
target_include_directories(target_guard_test PRIVATE dll)
target_compile_options(target_guard_test PRIVATE /W3 /utf-8 /EHsc)
add_test(NAME target_guard COMMAND target_guard_test)

add_executable(player_view_test tests/cpp/player_view_test.cpp)
target_include_directories(player_view_test PRIVATE dll)
target_compile_options(player_view_test PRIVATE /W3 /utf-8 /EHsc)
add_test(NAME player_view COMMAND player_view_test)

add_executable(city_reports_test tests/cpp/city_reports_test.cpp)
target_include_directories(city_reports_test PRIVATE dll)
target_compile_options(city_reports_test PRIVATE /W3 /utf-8 /EHsc)
add_test(NAME city_reports COMMAND city_reports_test)
add_test(NAME city_report_profile COMMAND "${CMAKE_COMMAND}" -P "${CMAKE_CURRENT_SOURCE_DIR}/tests/cpp/report_profile_test.cmake")

# Only this interactive program may change the input desktop. It is never
# linked into the game or invoked from the ordinary launch/play paths.
add_executable(civ2agent-desktop WIN32 desktop/main.cpp)
target_compile_definitions(civ2agent-desktop PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN)
target_compile_options(civ2agent-desktop PRIVATE /W3 /utf-8 /EHsc)
target_link_libraries(civ2agent-desktop PRIVATE user32 advapi32 wtsapi32 gdi32)

add_executable(desktop_test tests/cpp/desktop_test.cpp)
target_include_directories(desktop_test PRIVATE desktop)
target_compile_definitions(desktop_test PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN)
target_compile_options(desktop_test PRIVATE /W3 /utf-8 /EHsc)
target_link_libraries(desktop_test PRIVATE user32 advapi32 wtsapi32 gdi32)
add_test(NAME desktop_controls COMMAND desktop_test)
