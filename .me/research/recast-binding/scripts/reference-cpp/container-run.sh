#!/bin/sh
# Runs inside the disposable build container. Fetches upstream recastnavigation v1.6.0, builds it with
# 64-bit polygon references and the refbench program, then runs refbench on the scene mounted at /work.
# Inputs (environment): RB_IMAGE, RB_IMAGE_DIGEST, RB_JOBS (default 4), RB_BUILD_ROOT (default /build).
set -eu

WORK=/work
BUILD_ROOT="${RB_BUILD_ROOT:-/build}"
JOBS="${RB_JOBS:-4}"
TAG=v1.6.0
EXPECTED_COMMIT=6dc1667f580357e8a2154c28b7867bea7e8ad3a7
UPSTREAM_URL=https://github.com/recastnavigation/recastnavigation.git

mkdir -p "$BUILD_ROOT"
cd "$BUILD_ROOT"

# cmake is not part of the pinned gcc image.
if ! command -v cmake >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends cmake >/dev/null
fi

# Fetch the unmodified upstream source at the release tag and check the commit.
if [ ! -d upstream-src/.git ]; then
  rm -rf upstream-src
  git clone --quiet --depth 1 --branch "$TAG" "$UPSTREAM_URL" upstream-src
fi
ACTUAL_COMMIT=$(git -C upstream-src rev-parse HEAD)
if [ "$ACTUAL_COMMIT" != "$EXPECTED_COMMIT" ]; then
  echo "upstream commit $ACTUAL_COMMIT does not match $EXPECTED_COMMIT" >&2
  exit 1
fi
if [ -n "$(git -C upstream-src status --porcelain)" ]; then
  echo "upstream source tree is modified" >&2
  exit 1
fi

cmake -S "$WORK/scripts/reference-cpp" -B build -DCMAKE_BUILD_TYPE=Release \
  -DRECAST_SRC="$BUILD_ROOT/upstream-src" > cmake.log 2>&1 || { tail -40 cmake.log >&2; exit 1; }
cmake --build build --target refbench -j "$JOBS" > build.log 2>&1 || { tail -60 build.log >&2; exit 1; }

RB_UPSTREAM_COMMIT="$ACTUAL_COMMIT"
RB_COMPILER=$(g++ --version | head -n 1)
RB_CMAKE=$(cmake --version | head -n 1)
RB_OS=$(. /etc/os-release && echo "$PRETTY_NAME")
RB_BUILD_TYPE=Release
RB_CXX_FLAGS=$(grep -m1 '^CMAKE_CXX_FLAGS_RELEASE:' build/CMakeCache.txt | cut -d= -f2)
export RB_UPSTREAM_COMMIT RB_COMPILER RB_CMAKE RB_OS RB_BUILD_TYPE RB_CXX_FLAGS
export RB_IMAGE="${RB_IMAGE:-unknown}" RB_IMAGE_DIGEST="${RB_IMAGE_DIGEST:-unknown}"

mkdir -p "$WORK/results"
./build/refbench full --scene-dir "$WORK/scene" --out "$WORK/results/reference-cpp-linux.json"
