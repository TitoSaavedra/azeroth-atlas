// Tile baking.
#include "bake.hpp"

#include <chrono>
#include <cmath>
#include <cstring>
#include <memory>

#include "DetourNavMesh.h"
#include "DetourNavMeshBuilder.h"
#include "Recast.h"

namespace refbench
{

namespace
{

using Clock = std::chrono::steady_clock;

/// Milliseconds between two time points.
double elapsedMs(Clock::time_point from, Clock::time_point to)
{
    return std::chrono::duration<double, std::milli>(to - from).count();
}

/// A build context that keeps the first messages Recast logs, so a failed bake can say why.
class CapturingContext : public rcContext
{
public:
    CapturingContext() : rcContext(true) {}

    /// Joins the captured messages into one line.
    std::string messages() const
    {
        std::string joined;
        for (const std::string& line : m_lines)
        {
            joined += joined.empty() ? line : "; " + line;
        }
        return joined;
    }

protected:
    /// Stores a log message (at most 8 are kept).
    void doLog(const rcLogCategory category, const char* message, const int length) override
    {
        if (m_lines.size() >= 8)
        {
            return;
        }
        const char* label = category == RC_LOG_ERROR ? "error: " : (category == RC_LOG_WARNING ? "warning: " : "");
        m_lines.push_back(std::string(label) + std::string(message, static_cast<size_t>(length)));
    }

private:
    std::vector<std::string> m_lines;
};

/// Frees the Recast intermediate objects of one bake on every exit path.
struct BakeObjects
{
    rcHeightfield* solid = nullptr;
    rcCompactHeightfield* compact = nullptr;
    rcContourSet* contours = nullptr;
    rcPolyMesh* polyMesh = nullptr;
    rcPolyMeshDetail* detailMesh = nullptr;

    BakeObjects() = default;
    BakeObjects(const BakeObjects&) = delete;
    BakeObjects& operator=(const BakeObjects&) = delete;

    ~BakeObjects()
    {
        rcFreeHeightField(solid);
        rcFreeCompactHeightfield(compact);
        rcFreeContourSet(contours);
        rcFreePolyMesh(polyMesh);
        rcFreePolyMeshDetail(detailMesh);
    }
};

/// The off-mesh connection arrays of a world in the layout Detour expects (Recast frame).
struct LinkArrays
{
    std::vector<float> verts;
    std::vector<float> radius;
    std::vector<unsigned char> directions;
    std::vector<unsigned char> areas;
    std::vector<unsigned short> flags;
    std::vector<unsigned int> userIds;
};

LinkArrays buildLinkArrays(const World& world)
{
    LinkArrays arrays;
    for (const LinkSpec& link : world.links)
    {
        const std::array<float, 3> a = toRecast(link.a);
        const std::array<float, 3> b = toRecast(link.b);
        arrays.verts.insert(arrays.verts.end(), a.begin(), a.end());
        arrays.verts.insert(arrays.verts.end(), b.begin(), b.end());
        arrays.radius.push_back(static_cast<float>(link.radius));
        arrays.directions.push_back(link.bidirectional ? 1 : 0);
        arrays.areas.push_back(static_cast<unsigned char>(link.area));
        arrays.flags.push_back(static_cast<unsigned short>(link.flags));
        arrays.userIds.push_back(link.userId);
    }
    return arrays;
}

/// Marks one convex volume in the compact heightfield (Recast frame: x = F.y, z = F.x, y = F.z).
void markVolume(rcContext& context, const VolumeSpec& volume, rcCompactHeightfield& compact)
{
    std::vector<float> polygon;
    for (const std::array<double, 2>& point : volume.polygonF)
    {
        polygon.push_back(static_cast<float>(point[1]));
        polygon.push_back(0.0F);
        polygon.push_back(static_cast<float>(point[0]));
    }
    rcMarkConvexPolyArea(&context, polygon.data(), static_cast<int>(volume.polygonF.size()),
                         static_cast<float>(volume.zMin), static_cast<float>(volume.zMax),
                         static_cast<unsigned char>(volume.area), compact);
}

/// Sets the polygon flags of the mesh to 1 | (1 << area) for areas 1 to 15 and to 1 otherwise.
void assignPolygonFlags(rcPolyMesh& mesh)
{
    for (int index = 0; index < mesh.npolys; ++index)
    {
        const unsigned area = mesh.areas[index];
        const bool hasOwnBit = area >= 1 && area <= 15;
        mesh.flags[index] = static_cast<unsigned short>(hasOwnBit ? (1U | (1U << area)) : 1U);
    }
}

/// Fills the statistics from the polygon mesh and the detail mesh.
void collectStats(const rcPolyMesh& mesh, const rcPolyMeshDetail& detail, TileStats& stats)
{
    stats.polyCount = mesh.npolys;
    stats.vertexCount = mesh.nverts;
    stats.detailTriCount = detail.ntris;
    for (int index = 0; index < mesh.npolys; ++index)
    {
        const unsigned area = mesh.areas[index];
        const bool inRange = area < stats.polyCountByArea.size();
        if (inRange)
        {
            stats.polyCountByArea[area] += 1;
        }
    }
}

}  // namespace

std::vector<int> selectTriangles(const World& world, const TileSpec& tile, double haloYd)
{
    std::vector<int> selected;
    const double xLow = tile.xMin - haloYd;
    const double xHigh = tile.xMax + haloYd;
    const double yLow = tile.yMin - haloYd;
    const double yHigh = tile.yMax + haloYd;
    const size_t count = world.triangleCount();
    for (size_t index = 0; index < count; ++index)
    {
        double minX = 1e300;
        double maxX = -1e300;
        double minY = 1e300;
        double maxY = -1e300;
        for (size_t corner = 0; corner < 3; ++corner)
        {
            const size_t vertex = static_cast<size_t>(world.triangles[index * 3 + corner]);
            // Recast layout is (F.y, F.z, F.x).
            const double fx = static_cast<double>(world.recastVerts[vertex * 3 + 2]);
            const double fy = static_cast<double>(world.recastVerts[vertex * 3 + 0]);
            minX = std::fmin(minX, fx);
            maxX = std::fmax(maxX, fx);
            minY = std::fmin(minY, fy);
            maxY = std::fmax(maxY, fy);
        }
        const bool overlapsX = maxX >= xLow && minX <= xHigh;
        const bool overlapsY = maxY >= yLow && minY <= yHigh;
        if (overlapsX && overlapsY)
        {
            selected.push_back(static_cast<int>(index));
        }
    }
    return selected;
}

BakeResult bakeTile(const World& world, const TileSpec& tile, const Settings& settings)
{
    BakeResult result;
    const Clock::time_point gatherStart = Clock::now();
    const std::vector<int> selected = selectTriangles(world, tile, settings.haloYd);
    std::vector<int> triangles;
    std::vector<unsigned char> triangleAreas;
    triangles.reserve(selected.size() * 3);
    triangleAreas.reserve(selected.size());
    for (const int index : selected)
    {
        const size_t base = static_cast<size_t>(index) * 3;
        triangles.push_back(world.triangles[base]);
        triangles.push_back(world.triangles[base + 1]);
        triangles.push_back(world.triangles[base + 2]);
        triangleAreas.push_back(world.areas[static_cast<size_t>(index)]);
    }
    result.stats.triangles = static_cast<long long>(selected.size());
    const Clock::time_point gatherEnd = Clock::now();
    result.gatherMs = elapsedMs(gatherStart, gatherEnd);

    const LinkArrays links = buildLinkArrays(world);
    CapturingContext context;
    BakeObjects objects;
    const Clock::time_point start = Clock::now();

    rcConfig config;
    std::memset(&config, 0, sizeof(config));
    config.cs = static_cast<float>(settings.cellSizeYd);
    config.ch = static_cast<float>(settings.cellHeightYd);
    config.walkableSlopeAngle = static_cast<float>(settings.walkableSlopeDeg);
    config.walkableHeight = settings.walkableHeight;
    config.walkableClimb = settings.walkableClimb;
    config.walkableRadius = settings.walkableRadius;
    config.maxEdgeLen = settings.maxEdgeLen;
    config.maxSimplificationError = static_cast<float>(settings.maxSimplificationError);
    config.minRegionArea = settings.minRegionArea;
    config.mergeRegionArea = settings.mergeRegionArea;
    config.maxVertsPerPoly = settings.maxVertsPerPoly;
    config.tileSize = settings.cellsPerTileSide;
    config.borderSize = settings.borderSize;
    config.width = config.tileSize + config.borderSize * 2;
    config.height = config.tileSize + config.borderSize * 2;
    config.detailSampleDist = static_cast<float>(settings.detailSampleDist);
    config.detailSampleMaxError = static_cast<float>(settings.detailSampleMaxError);

    // Tile bounds in the Recast frame, then expanded by the border exactly as upstream does.
    config.bmin[0] = static_cast<float>(tile.yMin);
    config.bmin[1] = static_cast<float>(tile.zMin);
    config.bmin[2] = static_cast<float>(tile.xMin);
    config.bmax[0] = static_cast<float>(tile.yMax);
    config.bmax[1] = static_cast<float>(tile.zMax);
    config.bmax[2] = static_cast<float>(tile.xMax);
    config.bmin[0] -= static_cast<float>(config.borderSize) * config.cs;
    config.bmin[2] -= static_cast<float>(config.borderSize) * config.cs;
    config.bmax[0] += static_cast<float>(config.borderSize) * config.cs;
    config.bmax[2] += static_cast<float>(config.borderSize) * config.cs;

    objects.solid = rcAllocHeightfield();
    if (objects.solid == nullptr)
    {
        result.error = "out of memory: solid heightfield";
        return result;
    }
    const bool createdHeightfield = rcCreateHeightfield(&context, *objects.solid, config.width, config.height,
                                                        config.bmin, config.bmax, config.cs, config.ch);
    if (!createdHeightfield)
    {
        result.error = "rcCreateHeightfield failed";
        return result;
    }

    const int vertexCount = static_cast<int>(world.vertexCount());
    const bool rasterized = rcRasterizeTriangles(&context, world.recastVerts.data(), vertexCount, triangles.data(),
                                                 triangleAreas.data(), static_cast<int>(selected.size()),
                                                 *objects.solid, config.walkableClimb);
    if (!rasterized)
    {
        result.error = "rcRasterizeTriangles failed";
        return result;
    }

    // The three standard span filters, in upstream order.
    rcFilterLowHangingWalkableObstacles(&context, config.walkableClimb, *objects.solid);
    if (!settings.skipLedgeFilter)
    {
        rcFilterLedgeSpans(&context, config.walkableHeight, config.walkableClimb, *objects.solid);
    }
    rcFilterWalkableLowHeightSpans(&context, config.walkableHeight, *objects.solid);

    objects.compact = rcAllocCompactHeightfield();
    if (objects.compact == nullptr)
    {
        result.error = "out of memory: compact heightfield";
        return result;
    }
    const bool compacted =
        rcBuildCompactHeightfield(&context, config.walkableHeight, config.walkableClimb, *objects.solid, *objects.compact);
    if (!compacted)
    {
        result.error = "rcBuildCompactHeightfield failed";
        return result;
    }
    rcFreeHeightField(objects.solid);
    objects.solid = nullptr;

    if (!rcErodeWalkableArea(&context, config.walkableRadius, *objects.compact))
    {
        result.error = "rcErodeWalkableArea failed";
        return result;
    }
    for (const VolumeSpec& volume : world.volumes)
    {
        markVolume(context, volume, *objects.compact);
    }

    if (!rcBuildDistanceField(&context, *objects.compact))
    {
        result.error = "rcBuildDistanceField failed";
        return result;
    }
    const bool builtRegions =
        rcBuildRegions(&context, *objects.compact, config.borderSize, config.minRegionArea, config.mergeRegionArea);
    if (!builtRegions)
    {
        result.error = "rcBuildRegions failed";
        return result;
    }

    objects.contours = rcAllocContourSet();
    if (objects.contours == nullptr)
    {
        result.error = "out of memory: contour set";
        return result;
    }
    const bool builtContours =
        rcBuildContours(&context, *objects.compact, config.maxSimplificationError, config.maxEdgeLen, *objects.contours);
    if (!builtContours)
    {
        result.error = "rcBuildContours failed";
        return result;
    }
    if (objects.contours->nconts == 0)
    {
        result.ok = true;
        result.empty = true;
        result.bakeMs = elapsedMs(start, Clock::now());
        return result;
    }

    objects.polyMesh = rcAllocPolyMesh();
    if (objects.polyMesh == nullptr)
    {
        result.error = "out of memory: poly mesh";
        return result;
    }
    if (!rcBuildPolyMesh(&context, *objects.contours, config.maxVertsPerPoly, *objects.polyMesh))
    {
        result.error = "rcBuildPolyMesh failed: " + context.messages();
        return result;
    }
    objects.detailMesh = rcAllocPolyMeshDetail();
    if (objects.detailMesh == nullptr)
    {
        result.error = "out of memory: detail mesh";
        return result;
    }
    const bool builtDetail = rcBuildPolyMeshDetail(&context, *objects.polyMesh, *objects.compact,
                                                    config.detailSampleDist, config.detailSampleMaxError,
                                                    *objects.detailMesh);
    if (!builtDetail)
    {
        result.error = "rcBuildPolyMeshDetail failed";
        return result;
    }

    rcPolyMesh& mesh = *objects.polyMesh;
    if (config.maxVertsPerPoly > DT_VERTS_PER_POLYGON)
    {
        result.error = "maxVertsPerPoly above DT_VERTS_PER_POLYGON";
        return result;
    }
    // Upstream refuses a tile whose vertex indices no longer fit an unsigned short.
    if (mesh.nverts >= 0xffff)
    {
        result.error = "too many vertices per tile: " + std::to_string(mesh.nverts) + " (max 65534)";
        return result;
    }
    assignPolygonFlags(mesh);
    collectStats(mesh, *objects.detailMesh, result.stats);

    dtNavMeshCreateParams params;
    std::memset(&params, 0, sizeof(params));
    params.verts = mesh.verts;
    params.vertCount = mesh.nverts;
    params.polys = mesh.polys;
    params.polyAreas = mesh.areas;
    params.polyFlags = mesh.flags;
    params.polyCount = mesh.npolys;
    params.nvp = mesh.nvp;
    params.detailMeshes = objects.detailMesh->meshes;
    params.detailVerts = objects.detailMesh->verts;
    params.detailVertsCount = objects.detailMesh->nverts;
    params.detailTris = objects.detailMesh->tris;
    params.detailTriCount = objects.detailMesh->ntris;
    params.offMeshConVerts = links.verts.empty() ? nullptr : links.verts.data();
    params.offMeshConRad = links.radius.empty() ? nullptr : links.radius.data();
    params.offMeshConDir = links.directions.empty() ? nullptr : links.directions.data();
    params.offMeshConAreas = links.areas.empty() ? nullptr : links.areas.data();
    params.offMeshConFlags = links.flags.empty() ? nullptr : links.flags.data();
    params.offMeshConUserID = links.userIds.empty() ? nullptr : links.userIds.data();
    params.offMeshConCount = static_cast<int>(world.links.size());
    params.walkableHeight = static_cast<float>(settings.agentHeightYd);
    params.walkableRadius = static_cast<float>(settings.agentRadiusYd);
    params.walkableClimb = static_cast<float>(settings.agentClimbYd);
    params.tileX = tile.tx;
    params.tileY = tile.ty;
    params.tileLayer = 0;
    rcVcopy(params.bmin, mesh.bmin);
    rcVcopy(params.bmax, mesh.bmax);
    params.cs = config.cs;
    params.ch = config.ch;
    params.buildBvTree = true;

    unsigned char* navData = nullptr;
    int navDataSize = 0;
    if (!dtCreateNavMeshData(&params, &navData, &navDataSize))
    {
        result.error = "dtCreateNavMeshData failed";
        return result;
    }
    result.bakeMs = elapsedMs(start, Clock::now());
    result.data.assign(navData, navData + navDataSize);
    dtFree(navData);
    result.stats.bytes = navDataSize;
    dtMeshHeader header;
    std::memcpy(&header, result.data.data(), sizeof(header));
    result.stats.offMeshCount = header.offMeshConCount;
    result.ok = true;
    return result;
}

}  // namespace refbench
