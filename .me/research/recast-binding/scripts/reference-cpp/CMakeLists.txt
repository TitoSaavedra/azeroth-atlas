cmake_minimum_required(VERSION 3.16)
project(refbench LANGUAGES CXX)

# Upstream source tree (unmodified recastnavigation v1.6.0), passed as -DRECAST_SRC=<dir>.
if(NOT RECAST_SRC)
  message(FATAL_ERROR "pass -DRECAST_SRC=<path to the recastnavigation source>")
endif()

# Upstream's own build options. 64-bit polygon references are required; the demo, tests and examples are not built.
set(RECASTNAVIGATION_DEMO OFF CACHE BOOL "" FORCE)
set(RECASTNAVIGATION_TESTS OFF CACHE BOOL "" FORCE)
set(RECASTNAVIGATION_EXAMPLES OFF CACHE BOOL "" FORCE)
set(RECASTNAVIGATION_DT_POLYREF64 ON CACHE BOOL "" FORCE)
set(RECASTNAVIGATION_DT_VIRTUAL_QUERYFILTER OFF CACHE BOOL "" FORCE)

add_subdirectory(${RECAST_SRC} upstream EXCLUDE_FROM_ALL)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

add_executable(refbench
  src/bake.cpp
  src/checks.cpp
  src/json.cpp
  src/main.cpp
  src/nav.cpp
  src/report.cpp
  src/scene.cpp)
target_link_libraries(refbench PRIVATE Recast Detour)
# The warnings apply to this program only; upstream is built with its own flags.
target_compile_options(refbench PRIVATE -Wall -Wextra -Wpedantic -Werror)
