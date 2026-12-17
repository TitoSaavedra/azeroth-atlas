// Scene loading.
#include "scene.hpp"

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <sstream>

namespace refbench
{

namespace
{

/// Reads a whole file. Throws std::runtime_error when it cannot be opened.
std::string readTextFile(const std::string& path)
{
    std::ifstream stream(path, std::ios::binary);
    if (!stream)
    {
        throw std::runtime_error("cannot open " + path);
    }
    std::ostringstream buffer;
    buffer << stream.rdbuf();
    return buffer.str();
}

/// Reads a whole binary file whose size must equal `expectedBytes`.
std::vector<unsigned char> readBinaryFile(const std::string& path, size_t expectedBytes)
{
    std::ifstream stream(path, std::ios::binary);
    if (!stream)
    {
        throw std::runtime_error("cannot open " + path);
    }
    std::vector<unsigned char> bytes((std::istreambuf_iterator<char>(stream)), std::istreambuf_iterator<char>());
    if (bytes.size() != expectedBytes)
    {
        throw std::runtime_error(path + ": expected " + std::to_string(expectedBytes) + " bytes, found " +
                                 std::to_string(bytes.size()));
    }
    return bytes;
}

/// Reads a little-endian 32-bit float from `bytes` (the host is little-endian; checked in loadScene).
float readFloat(const unsigned char* bytes)
{
    float result = 0.0F;
    std::memcpy(&result, bytes, sizeof(result));
    return result;
}

/// Reads a little-endian 32-bit unsigned integer.
std::uint32_t readUint(const unsigned char* bytes)
{
    std::uint32_t result = 0;
    std::memcpy(&result, bytes, sizeof(result));
    return result;
}

Settings parseSettings(const Json& node)
{
    Settings s;
    s.cellsPerTileSide = node.at("cellsPerTileSide").asInt();
    s.cellSizeYd = node.at("cellSizeYd").asNumber();
    s.cellHeightYd = node.at("cellHeightYd").asNumber();
    s.agentHeightYd = node.at("agentHeightYd").asNumber();
    s.agentRadiusYd = node.at("agentRadiusYd").asNumber();
    s.agentClimbYd = node.at("agentClimbYd").asNumber();
    s.walkableSlopeDeg = node.at("walkableSlopeDeg").asNumber();
    s.walkableHeight = node.at("walkableHeight").asInt();
    s.walkableClimb = node.at("walkableClimb").asInt();
    s.walkableRadius = node.at("walkableRadius").asInt();
    s.borderSize = node.at("borderSize").asInt();
    s.maxEdgeLen = node.at("maxEdgeLen").asInt();
    s.maxSimplificationError = node.at("maxSimplificationError").asNumber();
    s.minRegionArea = node.at("minRegionArea").asInt();
    s.mergeRegionArea = node.at("mergeRegionArea").asInt();
    s.maxVertsPerPoly = node.at("maxVertsPerPoly").asInt();
    s.detailSampleDist = node.at("detailSampleDist").asNumber();
    s.detailSampleMaxError = node.at("detailSampleMaxError").asNumber();
    s.haloYd = node.at("haloYd").asNumber();
    return s;
}

std::array<double, 3> parseVec3(const Json& node)
{
    return {node.at(0).asNumber(), node.at(1).asNumber(), node.at(2).asNumber()};
}

FilterSpec parseFilter(const Json& node)
{
    FilterSpec filter;
    filter.includeFlags = static_cast<unsigned>(node.at("includeFlags").asNumber());
    filter.excludeFlags = static_cast<unsigned>(node.at("excludeFlags").asNumber());
    const double unlisted = node.at("unlistedAreaCost").asNumber();
    filter.areaCost.fill(unlisted);
    const Json& costs = node.at("areaCost");
    for (size_t index = 0; index < costs.keys.size(); ++index)
    {
        const int area = std::atoi(costs.keys[index].c_str());
        if (area >= 0 && area < 64)
        {
            filter.areaCost[static_cast<size_t>(area)] = costs.values[index].asNumber();
        }
    }
    return filter;
}

QuerySpec parseQuery(const Json& node)
{
    QuerySpec q;
    q.name = node.at("name").asString();
    q.purpose = node.at("purpose").asString();
    q.filter = node.at("filter").asString();
    q.start = parseVec3(node.at("start"));
    q.end = parseVec3(node.at("end"));
    q.halfHorizontal = node.at("halfExtents").at("horizontal").asNumber();
    q.halfVertical = node.at("halfExtents").at("vertical").asNumber();
    const Json* wait = node.find("linkWaitSeconds");
    if (wait != nullptr)
    {
        q.hasLinkWait = true;
        q.linkWaitSeconds = wait->asNumber();
    }
    const Json* unloaded = node.find("tilesUnloaded");
    if (unloaded != nullptr)
    {
        for (const Json& tile : unloaded->items)
        {
            q.tilesUnloaded.emplace_back(tile.at(0).asInt(), tile.at(1).asInt());
        }
    }
    q.expect = node.at("expect");
    return q;
}

ProbeSpec parseProbe(const Json& node)
{
    ProbeSpec p;
    p.name = node.at("name").asString();
    p.position = {node.at("x").asNumber(), node.at("y").asNumber(), node.at("z").asNumber()};
    p.horizontalRadius = node.at("horizontalRadius").asNumber();
    p.zTolerance = node.at("zTolerance").asNumber();
    const Json& area = node.at("expectArea");
    p.expectsPolygon = !area.isNull();
    p.expectArea = p.expectsPolygon ? area.asInt() : 0;
    return p;
}

XyProbeSpec parseXyProbe(const Json& node)
{
    XyProbeSpec p;
    p.name = node.at("name").asString();
    p.x = node.at("x").asNumber();
    p.y = node.at("y").asNumber();
    p.verticalRangeYd = node.at("verticalRangeYd").asNumber();
    for (const Json& level : node.at("expectLevels").items)
    {
        p.expectLevels.emplace_back(level.at("z").asNumber(), level.at("area").asInt());
    }
    return p;
}

void loadGeometry(const std::string& sceneDir, const Json& worldNode, World& world)
{
    const Json& files = worldNode.at("files");
    const size_t vertexCount = static_cast<size_t>(worldNode.at("vertexCount").asNumber());
    const size_t triangleCount = static_cast<size_t>(worldNode.at("triangleCount").asNumber());
    const std::vector<unsigned char> vertexBytes =
        readBinaryFile(sceneDir + "/" + files.at("vertices").at("file").asString(), vertexCount * 12);
    const std::vector<unsigned char> triangleBytes =
        readBinaryFile(sceneDir + "/" + files.at("triangles").at("file").asString(), triangleCount * 12);
    world.areas = readBinaryFile(sceneDir + "/" + files.at("areas").at("file").asString(), triangleCount);

    world.recastVerts.resize(vertexCount * 3);
    for (size_t index = 0; index < vertexCount; ++index)
    {
        const unsigned char* base = vertexBytes.data() + index * 12;
        const float fx = readFloat(base);
        const float fy = readFloat(base + 4);
        const float fz = readFloat(base + 8);
        world.recastVerts[index * 3 + 0] = fy;
        world.recastVerts[index * 3 + 1] = fz;
        world.recastVerts[index * 3 + 2] = fx;
    }
    world.triangles.resize(triangleCount * 3);
    for (size_t index = 0; index < triangleCount * 3; ++index)
    {
        const std::uint32_t vertexIndex = readUint(triangleBytes.data() + index * 4);
        if (vertexIndex >= vertexCount)
        {
            throw std::runtime_error("triangle index out of range in world " + std::to_string(world.id));
        }
        world.triangles[index] = static_cast<int>(vertexIndex);
    }
}

}  // namespace

std::array<float, 3> toRecast(const std::array<double, 3>& f)
{
    return {static_cast<float>(f[1]), static_cast<float>(f[2]), static_cast<float>(f[0])};
}

std::array<double, 3> toFrameF(const float* r)
{
    return {static_cast<double>(r[2]), static_cast<double>(r[0]), static_cast<double>(r[1])};
}

Scene loadScene(const std::string& sceneDir, const std::vector<int>& worldIds)
{
    const std::uint32_t probe = 1;
    unsigned char firstByte = 0;
    std::memcpy(&firstByte, &probe, 1);
    if (firstByte != 1)
    {
        throw std::runtime_error("the scene readers assume a little-endian host");
    }

    Scene scene;
    scene.root = parseJson(readTextFile(sceneDir + "/scene.json"));
    scene.base = parseSettings(scene.root.at("settings"));
    scene.sweep = parseSettings(scene.root.at("sweepSettings"));
    scene.referenceSpeedYdPerSecond = scene.root.at("filters").at("referenceSpeedYdPerSecond").asNumber();
    const Json& filters = scene.root.at("filters");
    for (size_t index = 0; index < filters.keys.size(); ++index)
    {
        const bool isFilterObject = filters.values[index].kind == Json::Kind::Object;
        if (isFilterObject)
        {
            scene.filters[filters.keys[index]] = parseFilter(filters.values[index]);
        }
    }

    for (const Json& worldNode : scene.root.at("worlds").items)
    {
        World world;
        world.id = worldNode.at("id").asInt();
        world.name = worldNode.at("name").asString();
        world.originX = worldNode.at("origin").at("x").asNumber();
        world.originY = worldNode.at("origin").at("y").asNumber();
        world.tilesX = worldNode.at("tilesX").asInt();
        world.tilesY = worldNode.at("tilesY").asInt();
        for (const Json& tile : worldNode.at("tiles").items)
        {
            TileSpec t;
            t.tx = tile.at("tx").asInt();
            t.ty = tile.at("ty").asInt();
            t.xMin = tile.at("boundsF").at("xMin").asNumber();
            t.xMax = tile.at("boundsF").at("xMax").asNumber();
            t.yMin = tile.at("boundsF").at("yMin").asNumber();
            t.yMax = tile.at("boundsF").at("yMax").asNumber();
            t.zMin = tile.at("zMin").asNumber();
            t.zMax = tile.at("zMax").asNumber();
            t.expectedTriangles = static_cast<long long>(tile.at("trianglesOverlappingExpandedBounds").asNumber());
            world.tiles.push_back(t);
        }
        for (const Json& volume : worldNode.at("convexVolumes").items)
        {
            VolumeSpec v;
            v.name = volume.at("name").asString();
            v.area = volume.at("area").asInt();
            v.zMin = volume.at("zMin").asNumber();
            v.zMax = volume.at("zMax").asNumber();
            for (const Json& point : volume.at("polygonF").items)
            {
                v.polygonF.push_back({point.at(0).asNumber(), point.at(1).asNumber()});
            }
            world.volumes.push_back(std::move(v));
        }
        for (const Json& link : worldNode.at("offMeshLinks").items)
        {
            LinkSpec l;
            l.name = link.at("name").asString();
            l.userId = static_cast<unsigned>(link.at("userId").asNumber());
            l.a = parseVec3(link.at("aF"));
            l.b = parseVec3(link.at("bF"));
            l.radius = link.at("radius").asNumber();
            l.bidirectional = link.at("bidirectional").asBool();
            l.area = link.at("area").asInt();
            l.flags = static_cast<unsigned>(link.at("flags").asNumber());
            world.links.push_back(std::move(l));
        }
        for (const Json& query : worldNode.at("queries").items)
        {
            world.queries.push_back(parseQuery(query));
        }
        for (const Json& probeNode : worldNode.at("polygonProbes").items)
        {
            world.probes.push_back(parseProbe(probeNode));
        }
        for (const Json& probeNode : worldNode.at("xyProbes").items)
        {
            world.xyProbes.push_back(parseXyProbe(probeNode));
        }
        for (const Json& pair : worldNode.at("pairs").at("list").items)
        {
            std::array<double, 6> p{};
            for (size_t index = 0; index < 6; ++index)
            {
                p[index] = pair.at(index).asNumber();
            }
            world.pairs.push_back(p);
        }
        const Json* order = worldNode.at("features").find("coldLoadOrder");
        if (order != nullptr)
        {
            for (const Json& tile : order->items)
            {
                world.coldLoadOrder.emplace_back(tile.at(0).asInt(), tile.at(1).asInt());
            }
        }
        bool wanted = false;
        for (const int id : worldIds)
        {
            wanted = wanted || id == world.id;
        }
        if (wanted)
        {
            loadGeometry(sceneDir, worldNode, world);
        }
        scene.worlds.push_back(std::move(world));
    }
    scene.tileSizeYd = scene.root.at("units").at("tileSizeYd").asNumber();
    return scene;
}

}  // namespace refbench
