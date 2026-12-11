// Detour navigation mesh wrapper and the query runner.
#ifndef REFBENCH_NAV_HPP
#define REFBENCH_NAV_HPP

#include <algorithm>
#include <array>
#include <set>
#include <string>
#include <utility>
#include <vector>

#include "DetourNavMesh.h"
#include "DetourNavMeshQuery.h"
#include "DetourNode.h"
#include "scene.hpp"

namespace refbench
{

/// Maximum polygons in a corridor and corners in a straight path (brief: room for 4,096).
constexpr int kMaxPathPolys = 4096;
/// Node pool size of every query object (brief: 65,535, the Detour limit).
constexpr int kQueryNodes = 65535;

/// Median of a sample set (mean of the two middle values for an even count). Returns 0 for no samples.
/// @param samples The values; the vector is sorted in place.
/// @return The median.
double median(std::vector<double>& samples);

/// Nearest-rank percentile of a sample set. Returns 0 for no samples.
/// @param samples The values; the vector is sorted in place.
/// @param fraction The percentile as a fraction in (0, 1], for example 0.95.
/// @return The value at rank ceil(fraction * n).
double percentile(std::vector<double>& samples, double fraction);

/// Builds a Detour query filter from a scene filter specification.
/// @param spec Include and exclude masks and area costs.
/// @return The filter.
dtQueryFilter makeFilter(const FilterSpec& spec);

/// One dtNavMesh of a world with the set of tiles that exist on disk ("known").
class NavWorld
{
public:
    /// Creates an empty navigation mesh for the world's tile grid. Throws std::runtime_error on failure.
    /// @param world The world (origin, tile list).
    /// @param tileSizeYd Tile size in yards.
    NavWorld(const World& world, double tileSizeYd);
    ~NavWorld();
    NavWorld(const NavWorld&) = delete;
    NavWorld& operator=(const NavWorld&) = delete;

    /// Adds a tile by copying `data` into Detour-owned memory (Detour frees it on removal).
    /// @param data The tile data from the baker.
    /// @param error Receives a message when this returns false.
    /// @return True when the tile was added.
    bool addTile(const std::vector<unsigned char>& data, std::string& error);

    /// Returns the navigation mesh.
    dtNavMesh* mesh()
    {
        return nav_;
    }

    /// Returns the navigation mesh.
    const dtNavMesh* mesh() const
    {
        return nav_;
    }

    /// Returns true when the tile at (tx, ty) is loaded.
    bool isLoaded(int tx, int ty) const;

    /// Returns true when the tile exists on disk (declared known), loaded or not.
    bool isKnown(int tx, int ty) const;

private:
    dtNavMesh* nav_ = nullptr;
    std::set<std::pair<int, int>> known_;
};

/// The outcome of one point-to-point query.
struct QueryOutcome
{
    // Complete, Incomplete, NeedTiles, SnapFailed or Error.
    std::string status = "Error";
    std::string detail;
    bool outOfNodes = false;
    bool bufferTooSmall = false;
    int polyCount = 0;
    int cornerCount = 0;
    int cornerCountAreaCrossings = 0;
    double lengthYd = 0.0;
    bool hasCost = false;
    double costYd = 0.0;
    int nodesUsed = 0;
    double snapStartMovedYd = 0.0;
    double snapEndMovedYd = 0.0;
    std::set<int> areasVisited;
    bool usesLink = false;
    unsigned linkUserId = 0;
    std::set<std::pair<int, int>> tilesNeeded;
    std::set<std::pair<int, int>> tilesCrossed;
    // Corners of the plain straight path in the Recast frame (x, y, z) triples.
    std::vector<float> corners;
    // Areas of the polygons entered at each corner of the area-crossings straight path (-1 for none).
    std::vector<int> crossingAreas;
    std::vector<dtPolyRef> corridor;
    // Per stage wall time in microseconds.
    double snapUs = 0.0;
    double findPathUs = 0.0;
    double straightUs = 0.0;
    // Wall time of a second findStraightPath call with DT_STRAIGHTPATH_AREA_CROSSINGS (only when requested).
    double straightCrossingsUs = 0.0;
    // Length of the area-crossings straight path (filled with `analyze`).
    double crossingLengthYd = 0.0;
};

/// Runs queries against one NavWorld with one dtNavMeshQuery object.
class PathRunner
{
public:
    /// Creates the query object (node pool of `kQueryNodes`). Throws std::runtime_error on failure.
    /// @param world The navigation mesh to query; it must outlive the runner.
    explicit PathRunner(const NavWorld& world);
    ~PathRunner();
    PathRunner(const PathRunner&) = delete;
    PathRunner& operator=(const PathRunner&) = delete;

    /// Snaps both points, finds the corridor and the plain straight path.
    /// @param start Start in frame F.
    /// @param end End in frame F.
    /// @param halfHorizontal Horizontal half extent of the snap box in yards.
    /// @param halfVertical Vertical half extent of the snap box in yards.
    /// @param filter The query filter.
    /// @param analyze When true, also fills areas, tiles, length, link use, cost and the area-crossings path.
    /// @param timeCrossings When true, also times a second straight path with DT_STRAIGHTPATH_AREA_CROSSINGS.
    /// @return The outcome.
    QueryOutcome run(const std::array<double, 3>& start, const std::array<double, 3>& end, double halfHorizontal,
                     double halfVertical, const dtQueryFilter& filter, bool analyze, bool timeCrossings = false);

    /// Returns the Detour query object, for probes.
    dtNavMeshQuery* query()
    {
        return query_;
    }

    /// Returns the navigation mesh queried.
    const NavWorld& world() const
    {
        return world_;
    }

private:
    const NavWorld& world_;
    dtNavMeshQuery* query_ = nullptr;
};

/// Sums the horizontal (Recast xz plane) area of the ground polygons of a tile; off-mesh polygons are skipped.
/// @param tile The tile.
/// @param groundPolys Receives the number of ground polygons.
/// @return The summed area in square yards.
double tileGroundArea(const dtMeshTile& tile, int& groundPolys);

/// Returns the area id of a polygon, or -1 when the reference is invalid.
/// @param nav The navigation mesh.
/// @param ref The polygon reference.
/// @return The area id.
int polygonArea(const dtNavMesh& nav, dtPolyRef ref);

}  // namespace refbench

#endif
