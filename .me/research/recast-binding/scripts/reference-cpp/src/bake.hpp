// Tile baking in the shared build order (modelled on upstream Sample_TileMesh::buildTileMesh).
#ifndef REFBENCH_BAKE_HPP
#define REFBENCH_BAKE_HPP

#include <array>
#include <string>
#include <vector>

#include "scene.hpp"

namespace refbench
{

/// Counts of one baked tile, taken from the polygon mesh before the Detour data is created.
struct TileStats
{
    int polyCount = 0;
    // Ground polygons per area id 0..6 (off-mesh connection polygons are not counted).
    std::array<int, 7> polyCountByArea{};
    int vertexCount = 0;
    int detailTriCount = 0;
    int offMeshCount = 0;
    long long bytes = 0;
    long long triangles = 0;
};

/// The result of baking one tile.
struct BakeResult
{
    bool ok = false;
    // True when the tile has no walkable surface (upstream returns no data in that case).
    bool empty = false;
    std::string error;
    std::vector<unsigned char> data;
    TileStats stats;
    // Wall time from heightfield creation to the end of dtCreateNavMeshData.
    double bakeMs = 0.0;
    // Wall time of the triangle selection, reported separately.
    double gatherMs = 0.0;
};

/// Bakes one tile of a world: selects the triangles that overlap the tile bounds expanded by the border,
/// rasterizes them with their scene areas, filters, builds the compact heightfield, erodes, marks the convex
/// volumes in file order, builds watershed regions, contours, the polygon mesh, the detail mesh and the Detour
/// tile data with 64-bit polygon references (when upstream is built with DT_POLYREF64).
/// @param world The world with its geometry loaded.
/// @param tile The tile to bake.
/// @param settings The voxel settings (base or sweep).
/// @return The tile data and statistics; `ok` is false when a Recast or Detour stage failed.
BakeResult bakeTile(const World& world, const TileSpec& tile, const Settings& settings);

/// Selects the triangles whose footprint overlaps the tile bounds expanded by `haloYd`. The test runs in
/// float64 on the float32 vertices, inclusive, in frame F, as specified in scene/FORMAT.md.
/// @param world The world with its geometry loaded.
/// @param tile The tile.
/// @param haloYd The border in yards.
/// @return Indices of the selected triangles in file order.
std::vector<int> selectTriangles(const World& world, const TileSpec& tile, double haloYd);

}  // namespace refbench

#endif
