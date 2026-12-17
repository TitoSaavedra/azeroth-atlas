// Scene loading: scene.json plus the little-endian geometry files, converted to Recast's Y-up frame.
#ifndef REFBENCH_SCENE_HPP
#define REFBENCH_SCENE_HPP

#include <array>
#include <map>
#include <string>
#include <utility>
#include <vector>

#include "json.hpp"

namespace refbench
{

/// Voxel and agent settings, copied from scene.json and never recomputed.
struct Settings
{
    int cellsPerTileSide = 0;
    double cellSizeYd = 0.0;
    double cellHeightYd = 0.0;
    double agentHeightYd = 0.0;
    double agentRadiusYd = 0.0;
    double agentClimbYd = 0.0;
    double walkableSlopeDeg = 0.0;
    int walkableHeight = 0;
    int walkableClimb = 0;
    int walkableRadius = 0;
    int borderSize = 0;
    int maxEdgeLen = 0;
    double maxSimplificationError = 0.0;
    int minRegionArea = 0;
    int mergeRegionArea = 0;
    int maxVertsPerPoly = 0;
    double detailSampleDist = 0.0;
    double detailSampleMaxError = 0.0;
    double haloYd = 0.0;
    // Diagnostic only: skip rcFilterLedgeSpans. False in every recorded bake.
    bool skipLedgeFilter = false;
};

/// A named query filter: include and exclude flag masks and a cost per area.
struct FilterSpec
{
    unsigned includeFlags = 0;
    unsigned excludeFlags = 0;
    std::array<double, 64> areaCost{};
};

/// One tile of a world: bounds in frame F, vertical range and the expected triangle count.
struct TileSpec
{
    int tx = 0;
    int ty = 0;
    double xMin = 0.0;
    double xMax = 0.0;
    double yMin = 0.0;
    double yMax = 0.0;
    double zMin = 0.0;
    double zMax = 0.0;
    long long expectedTriangles = 0;
};

/// A convex area volume: polygon in frame F, vertical range and area id.
struct VolumeSpec
{
    std::string name;
    int area = 0;
    double zMin = 0.0;
    double zMax = 0.0;
    std::vector<std::array<double, 2>> polygonF;
};

/// An off-mesh link: two ends in frame F.
struct LinkSpec
{
    std::string name;
    unsigned userId = 0;
    std::array<double, 3> a{};
    std::array<double, 3> b{};
    double radius = 0.0;
    bool bidirectional = false;
    int area = 0;
    unsigned flags = 0;
};

/// A named query from scene.json.
struct QuerySpec
{
    std::string name;
    std::string purpose;
    std::string filter;
    std::array<double, 3> start{};
    std::array<double, 3> end{};
    double halfHorizontal = 0.0;
    double halfVertical = 0.0;
    bool hasLinkWait = false;
    double linkWaitSeconds = 0.0;
    std::vector<std::pair<int, int>> tilesUnloaded;
    Json expect;
};

/// A polygon probe: where a nearest-polygon query must find a polygon of a given area (or none).
struct ProbeSpec
{
    std::string name;
    std::array<double, 3> position{};
    double horizontalRadius = 0.0;
    double zTolerance = 0.0;
    bool expectsPolygon = false;
    int expectArea = 0;
};

/// An XY probe: the walkable levels that must be found in a column.
struct XyProbeSpec
{
    std::string name;
    double x = 0.0;
    double y = 0.0;
    double verticalRangeYd = 0.0;
    std::vector<std::pair<double, int>> expectLevels;
};

/// One world: geometry in Recast order, tiles, volumes, links, queries and probes.
struct World
{
    int id = 0;
    std::string name;
    double originX = 0.0;
    double originY = 0.0;
    int tilesX = 0;
    int tilesY = 0;
    // Vertices as (F.y, F.z, F.x) per vertex, the Recast frame.
    std::vector<float> recastVerts;
    std::vector<int> triangles;
    std::vector<unsigned char> areas;
    std::vector<TileSpec> tiles;
    std::vector<VolumeSpec> volumes;
    std::vector<LinkSpec> links;
    std::vector<QuerySpec> queries;
    std::vector<ProbeSpec> probes;
    std::vector<XyProbeSpec> xyProbes;
    std::vector<std::array<double, 6>> pairs;
    std::vector<std::pair<int, int>> coldLoadOrder;

    /// Returns the number of vertices.
    size_t vertexCount() const
    {
        return recastVerts.size() / 3;
    }

    /// Returns the number of triangles.
    size_t triangleCount() const
    {
        return areas.size();
    }
};

/// The whole scene file set.
struct Scene
{
    Json root;
    Settings base;
    Settings sweep;
    double tileSizeYd = 0.0;
    double referenceSpeedYdPerSecond = 0.0;
    std::map<std::string, FilterSpec> filters;
    std::vector<World> worlds;
};

/// Loads scene.json and the geometry of the listed worlds from `sceneDir`.
/// Throws std::runtime_error when a file is missing, has the wrong size or the JSON lacks a key.
/// @param sceneDir Directory with scene.json and the world<N>.*.bin files.
/// @param worldIds World ids (1 to 3) whose geometry is read; the others keep empty geometry.
/// @return The scene.
Scene loadScene(const std::string& sceneDir, const std::vector<int>& worldIds);

/// Converts a point from frame F (x north, y west, z up) to Recast's frame (F.y, F.z, F.x).
/// @param f A point in frame F.
/// @return The point in Recast's frame.
std::array<float, 3> toRecast(const std::array<double, 3>& f);

/// Converts a Recast point back to frame F: (r.z, r.x, r.y).
/// @param r A point in Recast's frame.
/// @return The point in frame F.
std::array<double, 3> toFrameF(const float* r);

}  // namespace refbench

#endif
