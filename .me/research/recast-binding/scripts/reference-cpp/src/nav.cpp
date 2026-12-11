// Detour navigation mesh wrapper and the query runner.
#include "nav.hpp"

#include <chrono>
#include <cmath>
#include <cstring>

namespace refbench
{

namespace
{

using Clock = std::chrono::steady_clock;

/// Microseconds between two time points.
double elapsedUs(Clock::time_point from, Clock::time_point to)
{
    return std::chrono::duration<double, std::micro>(to - from).count();
}

/// Euclidean distance between two 3D points.
double distance3(const float* a, const float* b)
{
    const double dx = static_cast<double>(a[0]) - static_cast<double>(b[0]);
    const double dy = static_cast<double>(a[1]) - static_cast<double>(b[1]);
    const double dz = static_cast<double>(a[2]) - static_cast<double>(b[2]);
    return std::sqrt(dx * dx + dy * dy + dz * dz);
}

/// Records the tile that contains `position` when it is known but not loaded.
void noteMissingTile(const NavWorld& world, const float* position, std::set<std::pair<int, int>>& needed)
{
    int tx = 0;
    int ty = 0;
    world.mesh()->calcTileLoc(position, &tx, &ty);
    const bool missing = !world.isLoaded(tx, ty) && world.isKnown(tx, ty);
    if (missing)
    {
        needed.insert({tx, ty});
    }
}

/// Fills the corridor-derived fields: areas, link use and tiles crossed.
void analyzeCorridor(const dtNavMesh& nav, QueryOutcome& outcome)
{
    for (const dtPolyRef ref : outcome.corridor)
    {
        const dtMeshTile* tile = nullptr;
        const dtPoly* poly = nullptr;
        const dtStatus status = nav.getTileAndPolyByRef(ref, &tile, &poly);
        if (dtStatusFailed(status))
        {
            continue;
        }
        outcome.areasVisited.insert(poly->getArea());
        outcome.tilesCrossed.insert({tile->header->x, tile->header->y});
        const bool isLink = poly->getType() == DT_POLYTYPE_OFFMESH_CONNECTION;
        if (isLink)
        {
            const dtOffMeshConnection* connection = nav.getOffMeshConnectionByRef(ref);
            if (connection != nullptr)
            {
                outcome.usesLink = true;
                outcome.linkUserId = connection->userId;
            }
        }
    }
}

}  // namespace

double median(std::vector<double>& samples)
{
    if (samples.empty())
    {
        return 0.0;
    }
    std::sort(samples.begin(), samples.end());
    const size_t count = samples.size();
    const size_t middle = count / 2;
    const bool isOdd = (count % 2) == 1;
    return isOdd ? samples[middle] : 0.5 * (samples[middle - 1] + samples[middle]);
}

double percentile(std::vector<double>& samples, double fraction)
{
    if (samples.empty())
    {
        return 0.0;
    }
    std::sort(samples.begin(), samples.end());
    const double rank = std::ceil(fraction * static_cast<double>(samples.size()));
    const size_t index = rank < 1.0 ? 0 : static_cast<size_t>(rank) - 1;
    return samples[std::min(index, samples.size() - 1)];
}

dtQueryFilter makeFilter(const FilterSpec& spec)
{
    dtQueryFilter filter;
    filter.setIncludeFlags(static_cast<unsigned short>(spec.includeFlags));
    filter.setExcludeFlags(static_cast<unsigned short>(spec.excludeFlags));
    for (int area = 0; area < DT_MAX_AREAS; ++area)
    {
        filter.setAreaCost(area, static_cast<float>(spec.areaCost[static_cast<size_t>(area)]));
    }
    return filter;
}

NavWorld::NavWorld(const World& world, double tileSizeYd)
{
    nav_ = dtAllocNavMesh();
    if (nav_ == nullptr)
    {
        throw std::runtime_error("dtAllocNavMesh failed");
    }
    dtNavMeshParams params;
    std::memset(&params, 0, sizeof(params));
    // Tile (0, 0) starts at the world's south-east corner: Recast x = F.y, Recast z = F.x.
    params.orig[0] = static_cast<float>(world.originY);
    params.orig[1] = 0.0F;
    params.orig[2] = static_cast<float>(world.originX);
    params.tileWidth = static_cast<float>(tileSizeYd);
    params.tileHeight = static_cast<float>(tileSizeYd);
    params.maxTiles = static_cast<int>(world.tiles.size());
    // With DT_POLYREF64 the polygon index uses a fixed 20 bits, so this is the per-tile limit.
    params.maxPolys = 1 << 20;
    const dtStatus status = nav_->init(&params);
    if (dtStatusFailed(status))
    {
        throw std::runtime_error("dtNavMesh::init failed");
    }
    for (const TileSpec& tile : world.tiles)
    {
        known_.insert({tile.tx, tile.ty});
    }
}

NavWorld::~NavWorld()
{
    dtFreeNavMesh(nav_);
}

bool NavWorld::addTile(const std::vector<unsigned char>& data, std::string& error)
{
    unsigned char* copy = static_cast<unsigned char*>(dtAlloc(data.size(), DT_ALLOC_PERM));
    if (copy == nullptr)
    {
        error = "dtAlloc failed";
        return false;
    }
    std::memcpy(copy, data.data(), data.size());
    const dtStatus status = nav_->addTile(copy, static_cast<int>(data.size()), DT_TILE_FREE_DATA, 0, nullptr);
    if (dtStatusFailed(status))
    {
        dtFree(copy);
        error = "dtNavMesh::addTile failed, status " + std::to_string(status);
        return false;
    }
    return true;
}

bool NavWorld::isLoaded(int tx, int ty) const
{
    return nav_->getTileAt(tx, ty, 0) != nullptr;
}

bool NavWorld::isKnown(int tx, int ty) const
{
    return known_.count({tx, ty}) > 0;
}

PathRunner::PathRunner(const NavWorld& world) : world_(world)
{
    query_ = dtAllocNavMeshQuery();
    if (query_ == nullptr)
    {
        throw std::runtime_error("dtAllocNavMeshQuery failed");
    }
    const dtStatus status = query_->init(world.mesh(), kQueryNodes);
    if (dtStatusFailed(status))
    {
        throw std::runtime_error("dtNavMeshQuery::init failed");
    }
}

PathRunner::~PathRunner()
{
    dtFreeNavMeshQuery(query_);
}

QueryOutcome PathRunner::run(const std::array<double, 3>& start, const std::array<double, 3>& end,
                             double halfHorizontal, double halfVertical, const dtQueryFilter& filter, bool analyze,
                             bool timeCrossings)
{
    QueryOutcome outcome;
    const std::array<float, 3> startR = toRecast(start);
    const std::array<float, 3> endR = toRecast(end);
    const float half[3] = {static_cast<float>(halfHorizontal), static_cast<float>(halfVertical),
                           static_cast<float>(halfHorizontal)};

    const Clock::time_point snapBegin = Clock::now();
    dtPolyRef startRef = 0;
    dtPolyRef endRef = 0;
    float startNearest[3] = {0, 0, 0};
    float endNearest[3] = {0, 0, 0};
    const dtStatus startStatus = query_->findNearestPoly(startR.data(), half, &filter, &startRef, startNearest);
    const dtStatus endStatus = query_->findNearestPoly(endR.data(), half, &filter, &endRef, endNearest);
    const Clock::time_point snapEnd = Clock::now();
    outcome.snapUs = elapsedUs(snapBegin, snapEnd);

    const bool startFound = dtStatusSucceed(startStatus) && startRef != 0;
    const bool endFound = dtStatusSucceed(endStatus) && endRef != 0;
    if (!startFound || !endFound)
    {
        // Detour has no report of unloaded tiles: the harness names a known tile that is not loaded.
        if (!startFound)
        {
            noteMissingTile(world_, startR.data(), outcome.tilesNeeded);
        }
        if (!endFound)
        {
            noteMissingTile(world_, endR.data(), outcome.tilesNeeded);
        }
        outcome.status = outcome.tilesNeeded.empty() ? "SnapFailed" : "NeedTiles";
        outcome.detail = std::string(startFound ? "" : "start snap found no polygon; ") +
                         std::string(endFound ? "" : "end snap found no polygon");
        return outcome;
    }
    outcome.snapStartMovedYd = distance3(startR.data(), startNearest);
    outcome.snapEndMovedYd = distance3(endR.data(), endNearest);

    const Clock::time_point pathBegin = Clock::now();
    dtPolyRef path[kMaxPathPolys];
    int pathCount = 0;
    const dtStatus pathStatus =
        query_->findPath(startRef, endRef, startNearest, endNearest, &filter, path, &pathCount, kMaxPathPolys);
    const Clock::time_point pathEnd = Clock::now();
    outcome.findPathUs = elapsedUs(pathBegin, pathEnd);
    outcome.nodesUsed = query_->getNodePool()->getNodeCount();
    if (dtStatusFailed(pathStatus) || pathCount < 1)
    {
        outcome.status = "Error";
        outcome.detail = "findPath failed, status " + std::to_string(pathStatus);
        return outcome;
    }
    outcome.outOfNodes = (pathStatus & DT_OUT_OF_NODES) != 0;
    outcome.bufferTooSmall = (pathStatus & DT_BUFFER_TOO_SMALL) != 0;
    const bool isPartial = (pathStatus & DT_PARTIAL_RESULT) != 0;
    const bool reachedEnd = !isPartial && path[pathCount - 1] == endRef;
    outcome.status = reachedEnd ? "Complete" : "Incomplete";
    outcome.polyCount = pathCount;

    // The straight path ends at the end position, or at the closest boundary point of the last polygon.
    float straightEnd[3] = {endNearest[0], endNearest[1], endNearest[2]};
    if (!reachedEnd)
    {
        query_->closestPointOnPolyBoundary(path[pathCount - 1], endNearest, straightEnd);
    }
    const Clock::time_point straightBegin = Clock::now();
    float corners[kMaxPathPolys * 3];
    unsigned char cornerFlags[kMaxPathPolys];
    dtPolyRef cornerRefs[kMaxPathPolys];
    int cornerCount = 0;
    const dtStatus straightStatus = query_->findStraightPath(startNearest, straightEnd, path, pathCount, corners,
                                                             cornerFlags, cornerRefs, &cornerCount, kMaxPathPolys, 0);
    const Clock::time_point straightEnded = Clock::now();
    outcome.straightUs = elapsedUs(straightBegin, straightEnded);
    if (dtStatusFailed(straightStatus))
    {
        outcome.detail = "findStraightPath failed, status " + std::to_string(straightStatus);
        outcome.cornerCount = 0;
    }
    else
    {
        outcome.cornerCount = cornerCount;
    }

    if (timeCrossings)
    {
        float timedPoints[kMaxPathPolys * 3];
        unsigned char timedFlags[kMaxPathPolys];
        dtPolyRef timedRefs[kMaxPathPolys];
        int timedCount = 0;
        const Clock::time_point crossingsBegin = Clock::now();
        query_->findStraightPath(startNearest, straightEnd, path, pathCount, timedPoints, timedFlags, timedRefs,
                                 &timedCount, kMaxPathPolys, DT_STRAIGHTPATH_AREA_CROSSINGS);
        outcome.straightCrossingsUs = elapsedUs(crossingsBegin, Clock::now());
    }

    if (!analyze)
    {
        return outcome;
    }

    outcome.corridor.assign(path, path + pathCount);
    outcome.corners.assign(corners, corners + static_cast<size_t>(outcome.cornerCount) * 3);
    for (int index = 1; index < outcome.cornerCount; ++index)
    {
        outcome.lengthYd += distance3(&corners[(index - 1) * 3], &corners[index * 3]);
    }
    analyzeCorridor(*world_.mesh(), outcome);

    if (reachedEnd)
    {
        dtNode* node = nullptr;
        const unsigned found = query_->getNodePool()->findNodes(endRef, &node, 1);
        if (found > 0 && node != nullptr)
        {
            // Detour's own accumulated cost, including the segment to the end position.
            outcome.hasCost = true;
            outcome.costYd = static_cast<double>(node->cost);
        }
        else if (pathCount == 1)
        {
            // Start and end polygon are the same: findPath skips the node pool, so the cost is one segment.
            const dtMeshTile* tile = nullptr;
            const dtPoly* poly = nullptr;
            world_.mesh()->getTileAndPolyByRef(endRef, &tile, &poly);
            outcome.hasCost = true;
            outcome.costYd = distance3(startNearest, endNearest) * static_cast<double>(filter.getAreaCost(poly->getArea()));
        }
    }

    float crossingPoints[kMaxPathPolys * 3];
    unsigned char crossingFlags[kMaxPathPolys];
    dtPolyRef crossingRefs[kMaxPathPolys];
    int crossingCount = 0;
    const dtStatus crossingStatus =
        query_->findStraightPath(startNearest, straightEnd, path, pathCount, crossingPoints, crossingFlags,
                                 crossingRefs, &crossingCount, kMaxPathPolys, DT_STRAIGHTPATH_AREA_CROSSINGS);
    if (dtStatusSucceed(crossingStatus))
    {
        outcome.cornerCountAreaCrossings = crossingCount;
        for (int index = 1; index < crossingCount; ++index)
        {
            outcome.crossingLengthYd += distance3(&crossingPoints[(index - 1) * 3], &crossingPoints[index * 3]);
        }
        for (int index = 0; index < crossingCount; ++index)
        {
            outcome.crossingAreas.push_back(polygonArea(*world_.mesh(), crossingRefs[index]));
        }
    }
    return outcome;
}

double tileGroundArea(const dtMeshTile& tile, int& groundPolys)
{
    double total = 0.0;
    groundPolys = 0;
    for (int index = 0; index < tile.header->polyCount; ++index)
    {
        const dtPoly& poly = tile.polys[index];
        if (poly.getType() == DT_POLYTYPE_OFFMESH_CONNECTION)
        {
            continue;
        }
        groundPolys += 1;
        double twice = 0.0;
        for (int corner = 0; corner < poly.vertCount; ++corner)
        {
            const float* a = &tile.verts[poly.verts[corner] * 3];
            const float* b = &tile.verts[poly.verts[(corner + 1) % poly.vertCount] * 3];
            twice += static_cast<double>(a[0]) * static_cast<double>(b[2]) -
                     static_cast<double>(b[0]) * static_cast<double>(a[2]);
        }
        total += std::fabs(twice) / 2.0;
    }
    return total;
}

int polygonArea(const dtNavMesh& nav, dtPolyRef ref)
{
    if (ref == 0)
    {
        return -1;
    }
    const dtMeshTile* tile = nullptr;
    const dtPoly* poly = nullptr;
    const dtStatus status = nav.getTileAndPolyByRef(ref, &tile, &poly);
    if (dtStatusFailed(status))
    {
        return -1;
    }
    return poly->getArea();
}

}  // namespace refbench
