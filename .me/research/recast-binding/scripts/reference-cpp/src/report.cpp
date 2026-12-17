// Results file writer.
#include "report.hpp"

#include <cstdlib>
#include <set>

#include "json.hpp"

namespace refbench
{

namespace
{

/// Returns the value of an environment variable, or `fallback` when it is not set.
std::string envOr(const char* name, const char* fallback)
{
    const char* value = std::getenv(name);
    return value != nullptr ? std::string(value) : std::string(fallback);
}

/// Writes the polygon counts of a tile as an object keyed by area id "1" to "6".
void writePolyCountByArea(JsonWriter& writer, const TileStats& stats)
{
    writer.beginObject();
    for (size_t area = 1; area < stats.polyCountByArea.size(); ++area)
    {
        writer.key(std::to_string(area));
        writer.integer(stats.polyCountByArea[area]);
    }
    writer.endObject();
}

/// Writes one settings object, echoing the values read from scene.json.
void writeSettings(JsonWriter& writer, const Settings& s)
{
    writer.beginObject();
    writer.key("cellsPerTileSide");
    writer.integer(s.cellsPerTileSide);
    writer.key("cellSizeYd");
    writer.number(s.cellSizeYd, 17);
    writer.key("cellHeightYd");
    writer.number(s.cellHeightYd, 17);
    writer.key("agentHeightYd");
    writer.number(s.agentHeightYd, 17);
    writer.key("agentRadiusYd");
    writer.number(s.agentRadiusYd, 17);
    writer.key("agentClimbYd");
    writer.number(s.agentClimbYd, 17);
    writer.key("walkableSlopeDeg");
    writer.number(s.walkableSlopeDeg, 17);
    writer.key("walkableHeight");
    writer.integer(s.walkableHeight);
    writer.key("walkableClimb");
    writer.integer(s.walkableClimb);
    writer.key("walkableRadius");
    writer.integer(s.walkableRadius);
    writer.key("borderSize");
    writer.integer(s.borderSize);
    writer.key("maxEdgeLen");
    writer.integer(s.maxEdgeLen);
    writer.key("maxSimplificationError");
    writer.number(s.maxSimplificationError, 17);
    writer.key("minRegionArea");
    writer.integer(s.minRegionArea);
    writer.key("mergeRegionArea");
    writer.integer(s.mergeRegionArea);
    writer.key("maxVertsPerPoly");
    writer.integer(s.maxVertsPerPoly);
    writer.key("detailSampleDist");
    writer.number(s.detailSampleDist, 17);
    writer.key("detailSampleMaxError");
    writer.number(s.detailSampleMaxError, 17);
    writer.key("haloYd");
    writer.number(s.haloYd, 17);
    writer.endObject();
}

/// Writes a set of tile coordinates as [[tx, ty], ...].
void writeTileSet(JsonWriter& writer, const std::set<std::pair<int, int>>& tiles)
{
    writer.beginArray();
    for (const std::pair<int, int>& tile : tiles)
    {
        writer.beginArray();
        writer.integer(tile.first);
        writer.integer(tile.second);
        writer.endArray();
    }
    writer.endArray();
}

/// Writes one query record.
void writeQuery(JsonWriter& writer, const QueryRecord& record)
{
    const QueryOutcome& o = record.outcome;
    writer.beginObject();
    writer.key("name");
    writer.value(record.name);
    writer.key("world");
    writer.integer(record.world);
    writer.key("filter");
    writer.value(record.filter);
    writer.key("status");
    writer.value(o.status);
    writer.key("polyCount");
    writer.integer(o.polyCount);
    writer.key("cornerCount");
    writer.integer(o.cornerCount);
    writer.key("lengthYd");
    writer.number(o.lengthYd);
    writer.key("areasVisited");
    writer.beginArray();
    for (const int area : o.areasVisited)
    {
        writer.integer(area);
    }
    writer.endArray();
    writer.key("usesLink");
    if (o.usesLink)
    {
        writer.integer(o.linkUserId);
    }
    else
    {
        writer.null();
    }
    writer.key("cornerCountAreaCrossings");
    writer.integer(o.cornerCountAreaCrossings);
    writer.key("costYd");
    if (o.hasCost)
    {
        writer.number(o.costYd);
    }
    else
    {
        writer.null();
    }
    writer.key("nodesUsed");
    writer.integer(o.nodesUsed);
    writer.key("outOfNodes");
    writer.boolean(o.outOfNodes);
    writer.key("statusDerivedByHarness");
    writer.boolean(record.statusFromHarness);
    writer.key("tilesNeeded");
    writeTileSet(writer, o.tilesNeeded);
    writer.key("tilesCrossed");
    writeTileSet(writer, o.tilesCrossed);
    writer.key("snapStartMovedYd");
    writer.number(o.snapStartMovedYd);
    writer.key("snapEndMovedYd");
    writer.number(o.snapEndMovedYd);
    writer.key("detail");
    writer.value(o.detail);
    writer.key("cornersF");
    writer.beginArray();
    for (size_t index = 0; index + 2 < o.corners.size(); index += 3)
    {
        const std::array<double, 3> f = toFrameF(&o.corners[index]);
        writer.beginArray();
        writer.number(f[0]);
        writer.number(f[1]);
        writer.number(f[2]);
        writer.endArray();
    }
    writer.endArray();
    writer.endObject();
}

/// Writes the detail object of one query timing loop.
void writeLoopDetail(JsonWriter& w, const LoopTiming& t)
{
    w.beginObject();
    w.key("pairs");
    w.integer(t.total);
    w.key("complete");
    w.integer(t.complete);
    w.key("completeInsideNodeLimit");
    w.integer(t.completeInsideNodeLimit);
    w.key("snapOrTileFailures");
    w.integer(t.snapFailed);
    w.key("usMax");
    w.number(t.maxUs, 6);
    w.key("snapUsMedian");
    w.number(t.snapMedianUs, 6);
    w.key("findPathUsMedian");
    w.number(t.findPathMedianUs, 6);
    w.key("straightPathUsMedian");
    w.number(t.straightMedianUs, 6);
    w.key("nodesUsedMedian");
    w.number(t.nodesMedian, 6);
    w.key("nodesUsedMax");
    w.number(t.nodesMax, 6);
    w.key("nodesPerYardMedian");
    w.number(t.nodesPerYardMedian, 6);
    w.key("nodesPerYardMax");
    w.number(t.nodesPerYardMax, 6);
    w.key("incomplete");
    w.integer(t.incomplete);
    w.key("plainStraightTotalUsMedian");
    w.number(t.plainTotalMedianUs, 6);
    w.key("plainStraightTotalUsP95");
    w.number(t.plainTotalP95Us, 6);
    w.key("areaCrossingsTotalUsMedian");
    w.number(t.crossingsTotalMedianUs, 6);
    w.key("areaCrossingsTotalUsP95");
    w.number(t.crossingsTotalP95Us, 6);
    w.endObject();
}

/// Writes one stress variant of the follow-up.
void writeVariant(JsonWriter& w, const VariantResult& v)
{
    w.beginObject();
    w.key("label");
    w.value(v.label);
    w.key("ok");
    w.boolean(v.ok);
    w.key("error");
    w.value(v.error);
    w.key("tiles");
    w.integer(v.tiles);
    w.key("cellsPerTileSide");
    w.integer(v.cellsPerTileSide);
    w.key("bakeMs");
    w.number(v.bakeMs, 6);
    w.key("polyCount");
    w.integer(v.polyCount);
    w.key("stairFloorsReached");
    w.integer(v.stairFloorsReached);
    w.key("queries");
    w.beginArray();
    for (size_t index = 0; index < v.queryNames.size(); ++index)
    {
        w.beginObject();
        w.key("name");
        w.value(v.queryNames[index]);
        w.key("status");
        w.value(v.queryStatus[index]);
        w.key("polyCount");
        w.integer(v.queryPolys[index]);
        w.endObject();
    }
    w.endArray();
    w.key("pairTimings");
    writeLoopDetail(w, v.pairs);
    w.endObject();
}

/// Writes the follow-up object: trench exit lengths, height sampling, tile areas and the stress variants.
void writeFollowup(JsonWriter& w, const RunData& data)
{
    w.beginObject();
    w.key("trenchExit");
    w.beginObject();
    for (const QueryRecord& record : data.queries)
    {
        if (record.name != "w1_trench_exit")
        {
            continue;
        }
        w.key("corridorPolys");
        w.integer(record.outcome.polyCount);
        w.key("plainCorners");
        w.integer(record.outcome.cornerCount);
        w.key("plainLengthYd");
        w.number(record.outcome.lengthYd, 6);
        w.key("areaCrossingsCorners");
        w.integer(record.outcome.cornerCountAreaCrossings);
        w.key("areaCrossingsLengthYd");
        w.number(record.outcome.crossingLengthYd, 6);
    }
    w.endObject();
    const HeightStats& h = data.followup.heights;
    w.key("heightSampling");
    w.beginObject();
    w.key("samples");
    w.integer(h.samples);
    w.key("withoutPolygon");
    w.integer(h.withoutPolygon);
    w.key("meanSignedErrorYd");
    w.number(h.meanSignedErrorYd, 6);
    w.key("medianAbsErrorYd");
    w.number(h.medianAbsErrorYd, 6);
    w.key("p95AbsErrorYd");
    w.number(h.p95AbsErrorYd, 6);
    w.key("maxAbsErrorYd");
    w.number(h.maxAbsErrorYd, 6);
    w.key("countAbove0p2");
    w.integer(h.countAbove0p2);
    w.key("method");
    w.value("dtNavMeshQuery::queryPolygons over a thin column, then getPolyHeight per polygon; level closest to the sample z within 3 yd");
    w.endObject();
    w.key("tileAreas");
    w.beginArray();
    for (const TileAreaRow& row : data.followup.tileAreas)
    {
        w.beginObject();
        w.key("world");
        w.integer(row.world);
        w.key("tx");
        w.integer(row.tx);
        w.key("ty");
        w.integer(row.ty);
        w.key("polyCount");
        w.integer(row.polyCount);
        w.key("areaSqYd");
        w.number(row.areaSqYd, 12);
        w.endObject();
    }
    w.endArray();
    w.key("stressVariants");
    w.beginObject();
    w.key("a");
    writeVariant(w, data.followup.variantA);
    w.key("b");
    writeVariant(w, data.followup.variantB);
    w.endObject();
    w.endObject();
}

/// Writes the toolchain object from the RB_* environment variables.
void writeToolchain(JsonWriter& w)
{
    w.beginObject();
    w.key("upstream");
    w.value("recastnavigation v1.6.0 (unmodified source)");
    w.key("upstreamCommit");
    w.value(envOr("RB_UPSTREAM_COMMIT", "unknown"));
    w.key("compiler");
    w.value(envOr("RB_COMPILER", "unknown"));
    w.key("cmake");
    w.value(envOr("RB_CMAKE", "unknown"));
    w.key("image");
    w.value(envOr("RB_IMAGE", "unknown"));
    w.key("imageDigest");
    w.value(envOr("RB_IMAGE_DIGEST", "unknown"));
    w.key("os");
    w.value(envOr("RB_OS", "unknown"));
    w.key("buildType");
    w.value(envOr("RB_BUILD_TYPE", "unknown"));
    w.key("cxxFlags");
    w.value(envOr("RB_CXX_FLAGS", "unknown"));
    w.key("polyRefBits");
    w.integer(static_cast<long long>(sizeof(dtPolyRef) * 8));
    w.key("polyRefOption");
    w.value("RECASTNAVIGATION_DT_POLYREF64=ON (defines DT_POLYREF64)");
    w.key("virtualQueryFilter");
    w.value("off (default)");
    w.key("threads");
    w.integer(1);
    w.endObject();
}

/// Writes the worlds array.
void writeWorlds(JsonWriter& w, const Scene& scene, const RunData& data)
{
    w.beginArray();
    for (size_t worldIndex = 0; worldIndex < scene.worlds.size(); ++worldIndex)
    {
        w.beginObject();
        w.key("name");
        w.value(scene.worlds[worldIndex].name);
        w.key("tiles");
        w.beginArray();
        for (const TileRecord& tile : data.worldTiles[worldIndex])
        {
            w.beginObject();
            w.key("tx");
            w.integer(tile.spec.tx);
            w.key("ty");
            w.integer(tile.spec.ty);
            w.key("ok");
            w.boolean(tile.result.ok);
            w.key("error");
            if (tile.result.ok)
            {
                w.null();
            }
            else
            {
                w.value(tile.result.error);
            }
            w.key("polyCount");
            w.integer(tile.result.stats.polyCount);
            w.key("polyCountByArea");
            writePolyCountByArea(w, tile.result.stats);
            w.key("vertexCount");
            w.integer(tile.result.stats.vertexCount);
            w.key("detailTriCount");
            w.integer(tile.result.stats.detailTriCount);
            w.key("offMeshCount");
            w.integer(tile.result.stats.offMeshCount);
            w.key("bytes");
            w.integer(tile.result.stats.bytes);
            w.key("bakeMs");
            w.number(tile.bakeMsMedian, 6);
            w.key("bakeMsRuns");
            w.beginArray();
            for (const double run : tile.runsMs)
            {
                w.number(run, 6);
            }
            w.endArray();
            w.key("trianglesInTile");
            w.integer(tile.result.stats.triangles);
            w.key("trianglesExpected");
            w.integer(tile.spec.expectedTriangles);
            w.key("gatherMs");
            w.number(tile.result.gatherMs, 6);
            w.endObject();
        }
        w.endArray();
        w.endObject();
    }
    w.endArray();
}

/// Writes the `timings` object.
void writeTimings(JsonWriter& w, const Scene& scene, const RunData& data)
{
    const std::vector<TileRecord>& world1Tiles = data.worldTiles[0];
    std::vector<double> allBakeRuns;
    for (const TileRecord& tile : world1Tiles)
    {
        allBakeRuns.insert(allBakeRuns.end(), tile.runsMs.begin(), tile.runsMs.end());
    }
    const TileRecord& stress = data.worldTiles[2].front();
    w.beginObject();
    w.key("bakeMsMedian");
    w.number(median(allBakeRuns), 6);
    w.key("pairQueryUsMedian");
    w.number(data.pair.medianUs, 6);
    w.key("pairQueryUsP95");
    w.number(data.pair.p95Us, 6);
    w.key("longRouteUsMedian");
    w.number(data.longRoute.medianUs, 6);
    w.key("longRouteUsP95");
    w.number(data.longRoute.p95Us, 6);
    w.key("longRouteCompleteCount");
    w.integer(data.longRoute.completeInsideNodeLimit);
    w.key("bakePeakBytes");
    w.integer(data.peakBase.peakBytes);
    w.key("stressBakeMs");
    w.number(stress.bakeMsMedian, 6);
    w.key("sweep");
    w.beginArray();
    for (int which = 0; which < 2; ++which)
    {
        const bool isSweep = which == 1;
        const Settings& s = isSweep ? scene.sweep : scene.base;
        const PeakResult& peak = isSweep ? data.peakSweep : data.peakBase;
        w.beginObject();
        w.key("cellsPerTileSide");
        w.integer(s.cellsPerTileSide);
        w.key("cellSizeYd");
        w.number(s.cellSizeYd, 9);
        w.key("tile");
        w.value("A (0,0) of world 1");
        w.key("bakeMs");
        w.number(isSweep ? data.sweepBakeMsMedian : world1Tiles.front().bakeMsMedian, 6);
        w.key("bakeMsInPeakProcess");
        w.number(peak.bakeMs, 6);
        w.key("peakBytes");
        w.integer(peak.peakBytes);
        w.key("tileBytes");
        w.integer(isSweep ? data.sweepStats.bytes : world1Tiles.front().result.stats.bytes);
        w.key("polyCount");
        w.integer(isSweep ? data.sweepStats.polyCount : world1Tiles.front().result.stats.polyCount);
        w.key("ok");
        w.boolean(isSweep ? data.sweepOk : world1Tiles.front().result.ok);
        w.endObject();
    }
    w.endArray();
    w.endObject();
}

/// Writes the `extra` object.
void writeExtra(JsonWriter& w, const Scene& scene, const RunData& data)
{
    w.beginObject();
    w.key("sweepSettings");
    writeSettings(w, scene.sweep);
    w.key("bakeMsPerTileMedianWorld1");
    w.beginArray();
    for (const TileRecord& tile : data.worldTiles[0])
    {
        w.number(tile.bakeMsMedian, 6);
    }
    w.endArray();
    w.key("bakeMsMedianNote");
    w.value("timings.bakeMsMedian is the median of all 10 world 1 bake runs (2 tiles x 5 runs); the per-tile medians are here");
    w.key("bakePeakBaselineBytes");
    w.integer(data.peakBase.baselineBytes);
    w.key("queryTimingDefinition");
    w.value("per pair: two findNearestPoly + findPath + findStraightPath (no options), one reused dtNavMeshQuery "
            "with 65,535 nodes, one untimed warm-up pass then one timed pass; the sum of the stage timers");
    w.key("pairQueryDetail");
    writeLoopDetail(w, data.pair);
    w.key("longRouteDetail");
    writeLoopDetail(w, data.longRoute);
    w.key("queryInitUsMedian");
    w.number(data.queryInitMedianUs, 6);
    w.key("queryInitUsP95");
    w.number(data.queryInitP95Us, 6);
    w.key("coldLoadWorld2");
    w.beginObject();
    w.key("totalMs");
    w.number(data.coldLoadTotalMs, 6);
    w.key("tileAddUsMedian");
    w.number(data.coldLoadMedianUs, 6);
    w.key("tileAddUsP95");
    w.number(data.coldLoadP95Us, 6);
    w.key("note");
    w.value("memcpy of the tile bytes plus dtNavMesh::addTile; the bytes are already in memory");
    w.endObject();
    w.key("ledgeFilterSkippedTileA");
    w.beginObject();
    w.key("note");
    w.value("diagnostic only: world 1 tile A baked once with rcFilterLedgeSpans skipped; no recorded result uses it");
    w.key("ok");
    w.boolean(data.ledgeOffOk);
    w.key("polyCount");
    w.integer(data.ledgeOffStats.polyCount);
    w.key("polyCountByArea");
    w.beginObject();
    for (size_t area = 0; area < data.ledgeOffStats.polyCountByArea.size(); ++area)
    {
        w.key(std::to_string(area));
        w.integer(data.ledgeOffStats.polyCountByArea[area]);
    }
    w.endObject();
    w.endObject();
    w.key("classifierDiffers");
    w.beginObject();
    for (size_t index = 0; index < 3; ++index)
    {
        w.key("world" + std::to_string(index + 1));
        w.integer(data.classifierDiffers[index]);
    }
    w.endObject();
    w.key("sweepError");
    w.value(data.sweepError);
    w.key("sceneDir");
    w.value("scene");
    w.key("followup");
    writeFollowup(w, data);
    w.endObject();
}

}  // namespace

std::string writeResults(const Scene& scene, const RunData& data, const std::vector<CheckRecord>& checks)
{
    JsonWriter w;
    w.beginObject();
    w.key("leg");
    w.value("reference-cpp");
    w.key("platform");
    w.value("linux");
    w.key("toolchain");
    writeToolchain(w);
    w.key("settings");
    writeSettings(w, scene.base);
    w.key("worlds");
    writeWorlds(w, scene, data);
    w.key("queries");
    w.beginArray();
    for (const QueryRecord& record : data.queries)
    {
        writeQuery(w, record);
    }
    w.endArray();
    w.key("checks");
    w.beginArray();
    for (const CheckRecord& check : checks)
    {
        w.beginObject();
        w.key("name");
        w.value(check.name);
        w.key("pass");
        if (check.pass < 0)
        {
            w.null();
        }
        else
        {
            w.boolean(check.pass == 1);
        }
        w.key("detail");
        w.value(check.detail);
        w.key("native");
        w.boolean(check.native);
        w.endObject();
    }
    w.endArray();
    w.key("timings");
    writeTimings(w, scene, data);
    w.key("extra");
    writeExtra(w, scene, data);
    w.endObject();
    return w.str() + "\n";
}

}  // namespace refbench
