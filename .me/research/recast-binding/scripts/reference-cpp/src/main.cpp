// Reference harness: upstream C++ Recast/Detour 1.6.0 on the shared synthetic scene.
//
// Modes:
//   full      bake every tile of worlds 1 to 3, run the queries and the timings, write the results file.
//   bake-one  bake one tile in this process and print one JSON line with its peak memory (run as a child of full).
#include <sys/resource.h>
#include <unistd.h>

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <memory>
#include <set>
#include <sstream>

#include "Recast.h"
#include "DetourCommon.h"
#include "bake.hpp"
#include "checks.hpp"
#include "json.hpp"
#include "nav.hpp"
#include "report.hpp"
#include "run_data.hpp"
#include "scene.hpp"

namespace refbench
{

namespace
{

using Clock = std::chrono::steady_clock;

static_assert(sizeof(dtPolyRef) == 8, "upstream must be built with DT_POLYREF64 (64-bit polygon references)");

/// Prints a progress line to stderr.
void logLine(const std::string& text)
{
    std::fprintf(stderr, "[refbench] %s\n", text.c_str());
}

/// Milliseconds between two time points.
double elapsedMs(Clock::time_point from, Clock::time_point to)
{
    return std::chrono::duration<double, std::milli>(to - from).count();
}

/// Peak resident set size of this process in bytes (ru_maxrss is in KiB on Linux).
long long peakResidentBytes()
{
    struct rusage usage;
    std::memset(&usage, 0, sizeof(usage));
    getrusage(RUSAGE_SELF, &usage);
    return static_cast<long long>(usage.ru_maxrss) * 1024LL;
}

/// Parsed command line: a mode and --key value options.
struct Args
{
    std::string mode;
    std::map<std::string, std::string> options;

    /// Returns the option value, or `fallback` when it was not given.
    std::string get(const std::string& key, const std::string& fallback) const
    {
        const auto found = options.find(key);
        return found != options.end() ? found->second : fallback;
    }
};

/// Parses `mode --key value ...`.
Args parseArgs(int argc, char** argv)
{
    Args args;
    if (argc >= 2)
    {
        args.mode = argv[1];
    }
    for (int index = 2; index + 1 < argc; index += 2)
    {
        args.options[argv[index]] = argv[index + 1];
    }
    return args;
}

/// Euclidean 3D distance between two frame F points.
double distanceF(const std::array<double, 3>& a, const std::array<double, 3>& b)
{
    const double dx = a[0] - b[0];
    const double dy = a[1] - b[1];
    const double dz = a[2] - b[2];
    return std::sqrt(dx * dx + dy * dy + dz * dz);
}

/// Runs every pair once untimed (warm-up) and once timed. Time per pair is the sum of the stage timers.
LoopTiming timePairs(PathRunner& runner, const std::vector<std::array<double, 6>>& pairs,
                     const dtQueryFilter& filter, double halfHorizontal, double halfVertical)
{
    LoopTiming timing;
    for (int pass = 0; pass < 2; ++pass)
    {
        std::vector<double> totals;
        std::vector<double> snaps;
        std::vector<double> paths;
        std::vector<double> straights;
        std::vector<double> nodes;
        std::vector<double> nodesPerYard;
        std::vector<double> plainTotals;
        std::vector<double> crossingsTotals;
        int incomplete = 0;
        int complete = 0;
        int insideLimit = 0;
        int snapFailed = 0;
        for (const std::array<double, 6>& pair : pairs)
        {
            const std::array<double, 3> start = {pair[0], pair[1], pair[2]};
            const std::array<double, 3> end = {pair[3], pair[4], pair[5]};
            const QueryOutcome outcome = runner.run(start, end, halfHorizontal, halfVertical, filter, false, true);
            totals.push_back(outcome.snapUs + outcome.findPathUs + outcome.straightUs);
            const bool hasPath = outcome.status == "Complete" || outcome.status == "Incomplete";
            incomplete += outcome.status == "Incomplete" ? 1 : 0;
            if (hasPath)
            {
                plainTotals.push_back(outcome.snapUs + outcome.findPathUs + outcome.straightUs);
                crossingsTotals.push_back(outcome.snapUs + outcome.findPathUs + outcome.straightCrossingsUs);
            }
            snaps.push_back(outcome.snapUs);
            paths.push_back(outcome.findPathUs);
            straights.push_back(outcome.straightUs);
            const bool isComplete = outcome.status == "Complete";
            complete += isComplete ? 1 : 0;
            insideLimit += (isComplete && !outcome.outOfNodes) ? 1 : 0;
            const bool snapProblem = outcome.status == "SnapFailed" || outcome.status == "NeedTiles";
            snapFailed += snapProblem ? 1 : 0;
            nodes.push_back(static_cast<double>(outcome.nodesUsed));
            nodesPerYard.push_back(static_cast<double>(outcome.nodesUsed) / distanceF(start, end));
        }
        const bool isMeasuredPass = pass == 1;
        if (!isMeasuredPass)
        {
            continue;
        }
        timing.total = static_cast<int>(pairs.size());
        timing.incomplete = incomplete;
        timing.plainTotalMedianUs = median(plainTotals);
        timing.plainTotalP95Us = percentile(plainTotals, 0.95);
        timing.crossingsTotalMedianUs = median(crossingsTotals);
        timing.crossingsTotalP95Us = percentile(crossingsTotals, 0.95);
        timing.complete = complete;
        timing.completeInsideNodeLimit = insideLimit;
        timing.snapFailed = snapFailed;
        timing.snapMedianUs = median(snaps);
        timing.findPathMedianUs = median(paths);
        timing.straightMedianUs = median(straights);
        timing.nodesMedian = median(nodes);
        timing.nodesMax = nodes.empty() ? 0.0 : nodes.back();
        timing.nodesPerYardMedian = median(nodesPerYard);
        timing.nodesPerYardMax = nodesPerYard.empty() ? 0.0 : nodesPerYard.back();
        timing.medianUs = median(totals);
        timing.p95Us = percentile(totals, 0.95);
        timing.maxUs = totals.empty() ? 0.0 : totals.back();
    }
    return timing;
}

/// Bakes every tile of a world `repeats` times; the last run's data is kept.
std::vector<TileRecord> bakeWorld(const World& world, const Settings& settings, int repeats)
{
    std::vector<TileRecord> records;
    for (const TileSpec& tile : world.tiles)
    {
        TileRecord record;
        record.spec = tile;
        for (int run = 0; run < repeats; ++run)
        {
            record.result = bakeTile(world, tile, settings);
            record.runsMs.push_back(record.result.bakeMs);
            if (!record.result.ok)
            {
                break;
            }
        }
        std::vector<double> copy = record.runsMs;
        record.bakeMsMedian = median(copy);
        std::ostringstream text;
        text << "world " << world.id << " tile (" << tile.tx << "," << tile.ty << "): "
             << (record.result.ok ? std::string("ok") : "FAILED " + record.result.error) << ", "
             << record.result.stats.polyCount << " polygons, " << record.result.stats.bytes << " bytes, median "
             << record.bakeMsMedian << " ms";
        logLine(text.str());
        records.push_back(std::move(record));
    }
    return records;
}

/// Runs a child process and returns everything it printed to stdout. Throws std::runtime_error on failure.
std::string runChild(const std::string& command)
{
    FILE* pipe = popen(command.c_str(), "r");
    if (pipe == nullptr)
    {
        throw std::runtime_error("popen failed: " + command);
    }
    std::string output;
    char buffer[4096];
    size_t got = 0;
    while ((got = std::fread(buffer, 1, sizeof(buffer), pipe)) > 0)
    {
        output.append(buffer, got);
    }
    const int status = pclose(pipe);
    if (status != 0)
    {
        throw std::runtime_error("child failed with status " + std::to_string(status) + ": " + command);
    }
    return output;
}

/// Path of this executable.
std::string selfPath()
{
    char buffer[4096];
    const ssize_t length = readlink("/proc/self/exe", buffer, sizeof(buffer) - 1);
    if (length <= 0)
    {
        throw std::runtime_error("readlink /proc/self/exe failed");
    }
    buffer[length] = '\0';
    return std::string(buffer);
}

/// Runs `bake-one` as a child process and parses its JSON line.
PeakResult runPeakChild(const std::string& sceneDir, int worldId, int tx, int ty, const std::string& which)
{
    std::ostringstream command;
    command << selfPath() << " bake-one --scene-dir " << sceneDir << " --world " << worldId << " --tx " << tx
            << " --ty " << ty << " --settings " << which;
    const Json parsed = parseJson(runChild(command.str()));
    PeakResult result;
    result.ok = parsed.at("ok").asBool();
    result.bakeMs = parsed.at("bakeMs").asNumber();
    result.peakBytes = static_cast<long long>(parsed.at("peakBytes").asNumber());
    result.baselineBytes = static_cast<long long>(parsed.at("baselineBytes").asNumber());
    result.tileBytes = static_cast<long long>(parsed.at("tileBytes").asNumber());
    result.polyCount = parsed.at("polyCount").asInt();
    return result;
}

/// Returns true when two outcomes describe the same route: same status and polygon count, length within 0.5%.
bool sameRoute(const QueryOutcome& a, const QueryOutcome& b)
{
    const bool sameStatus = a.status == b.status;
    const bool sameLength = std::fabs(a.lengthYd - b.lengthYd) <= 0.005 * std::fmax(a.lengthYd, b.lengthYd);
    return sameStatus && a.polyCount == b.polyCount && sameLength;
}

/// Returns the accumulator of a named check, creating it in first-use order.
GroupAccumulator& group(RunData& data, const std::string& name)
{
    if (data.groups.find(name) == data.groups.end())
    {
        data.groupOrder.push_back(name);
    }
    return data.groups[name];
}

/// Routes a probe name to the check it belongs to.
std::string probeGroup(const std::string& name)
{
    const auto startsWith = [&name](const char* prefix) { return name.rfind(prefix, 0) == 0; };
    if (startsWith("ramp_seg"))
    {
        return "Slope band";
    }
    if (startsWith("plinth_"))
    {
        return "Step height";
    }
    if (name == "deck_mid" || name == "trench_floor_mid")
    {
        return "Bridge";
    }
    if (startsWith("blocked_"))
    {
        return "Blocked";
    }
    return "Tunnel";
}

/// Builds a navigation mesh of a world without the tiles listed in `skipped`.
std::unique_ptr<NavWorld> buildPartialNav(const Scene& scene, const World& world, const std::vector<TileRecord>& tiles,
                                          const std::vector<std::pair<int, int>>& skipped)
{
    std::unique_ptr<NavWorld> partial = std::make_unique<NavWorld>(world, scene.tileSizeYd);
    for (const TileRecord& tile : tiles)
    {
        const std::pair<int, int> key = {tile.spec.tx, tile.spec.ty};
        bool isUnloaded = false;
        for (const std::pair<int, int>& entry : skipped)
        {
            isUnloaded = isUnloaded || entry == key;
        }
        std::string error;
        if (!isUnloaded && tile.result.ok && !partial->addTile(tile.result.data, error))
        {
            throw std::runtime_error(error);
        }
    }
    return partial;
}

/// Raises the area cost of the link a base query used so that a wait of `linkWaitSeconds` shows in the cost.
/// Detour prices a polygon as distance times its area cost, so a wait W on a link of length L adds W * speed / L.
void addLinkWait(const Scene& scene, const dtNavMesh& nav, const QuerySpec& spec, const QueryOutcome& base,
                 dtQueryFilter& filter)
{
    // Detour snaps the end points of an off-mesh connection to the surface when it builds the links, so the
    // length it prices is the distance between the stored vertices of the connection polygon, not the scene's ends.
    for (const dtPolyRef ref : base.corridor)
    {
        const dtMeshTile* tile = nullptr;
        const dtPoly* poly = nullptr;
        if (dtStatusFailed(nav.getTileAndPolyByRef(ref, &tile, &poly)) ||
            poly->getType() != DT_POLYTYPE_OFFMESH_CONNECTION)
        {
            continue;
        }
        const float* from = &tile->verts[poly->verts[0] * 3];
        const float* to = &tile->verts[poly->verts[1] * 3];
        const double length = std::sqrt(static_cast<double>(dtVdistSqr(from, to)));
        const double wait = spec.linkWaitSeconds * scene.referenceSpeedYdPerSecond;
        filter.setAreaCost(poly->getArea(), filter.getAreaCost(poly->getArea()) + static_cast<float>(wait / length));
    }
}

/// Runs the named queries of one world and evaluates their expectations.
void runNamedQueries(const Scene& scene, const World& world, const std::vector<TileRecord>& tiles,
                     PathRunner& fullRunner, RunData& data)
{
    std::map<std::string, QueryOutcome> outcomes;
    for (const QuerySpec& spec : world.queries)
    {
        dtQueryFilter filter = makeFilter(scene.filters.at(spec.filter));
        if (spec.hasLinkWait)
        {
            const std::string& baseName = spec.expect.at("costExceedsQueryOf").asString();
            addLinkWait(scene, *fullRunner.world().mesh(), spec, outcomes.at(baseName), filter);
        }

        std::unique_ptr<NavWorld> partial;
        std::unique_ptr<PathRunner> partialRunner;
        PathRunner* runner = &fullRunner;
        if (!spec.tilesUnloaded.empty())
        {
            partial = buildPartialNav(scene, world, tiles, spec.tilesUnloaded);
            partialRunner = std::make_unique<PathRunner>(*partial);
            runner = partialRunner.get();
        }

        QueryRecord record;
        record.name = spec.name;
        record.world = world.id;
        record.filter = spec.filter;
        record.outcome = runner->run(spec.start, spec.end, spec.halfHorizontal, spec.halfVertical, filter, true);
        record.statusFromHarness = record.outcome.status == "NeedTiles";
        outcomes[spec.name] = record.outcome;
        const Verdict verdict = evaluateExpectation(spec, record.outcome, outcomes, *runner);
        GroupAccumulator& target = group(data, spec.purpose);
        target.add(spec.name + ": " + record.outcome.status, verdict.pass, verdict.note);
        if (record.statusFromHarness)
        {
            // Detour has no report of unloaded tiles; the harness derives this status.
            target.native = false;
        }
        data.queries.push_back(record);

        const Json* sameAs = spec.expect.find("afterLoadingSameAs");
        if (sameAs == nullptr || !partial)
        {
            continue;
        }
        // Lazy load: add the missing tiles to the same mesh, then run the query again.
        for (const TileRecord& tile : tiles)
        {
            const std::pair<int, int> key = {tile.spec.tx, tile.spec.ty};
            bool wasSkipped = false;
            for (const std::pair<int, int>& entry : spec.tilesUnloaded)
            {
                wasSkipped = wasSkipped || entry == key;
            }
            std::string error;
            if (wasSkipped && tile.result.ok && !partial->addTile(tile.result.data, error))
            {
                throw std::runtime_error(error);
            }
        }
        QueryRecord after;
        after.name = spec.name + "+loaded";
        after.world = world.id;
        after.filter = spec.filter;
        after.outcome = runner->run(spec.start, spec.end, spec.halfHorizontal, spec.halfVertical, filter, true);
        outcomes[after.name] = after.outcome;
        const QueryOutcome& reference = outcomes.at(sameAs->asString());
        const bool same = after.outcome.status == "Complete" && sameRoute(after.outcome, reference);
        target.add(after.name + ": " + after.outcome.status, same, "same route as " + sameAs->asString());
        data.queries.push_back(after);
    }

    // Area crossings: the straight path with DT_STRAIGHTPATH_AREA_CROSSINGS reports DeepWater to Ground.
    const auto exitQuery = outcomes.find("w1_trench_exit");
    if (exitQuery != outcomes.end())
    {
        const QueryOutcome& o = exitQuery->second;
        bool changeFound = false;
        for (size_t index = 1; index < o.crossingAreas.size(); ++index)
        {
            changeFound = changeFound || (o.crossingAreas[index - 1] == 4 && o.crossingAreas[index] == 1);
        }
        std::ostringstream note;
        note << "plain straight path " << o.cornerCount << " corners, with DT_STRAIGHTPATH_AREA_CROSSINGS "
             << o.cornerCountAreaCrossings << " corners";
        group(data, "Area crossings").add("w1_trench_exit area change 4 to 1", changeFound, note.str());
    }
}

/// Evaluates the polygon probes, the XY probes and the height sampling check of a world.
void runProbes(const World& world, PathRunner& runner, RunData& data)
{
    FilterSpec everything;
    everything.includeFlags = 0xffff;
    everything.excludeFlags = 0;
    everything.areaCost.fill(1.0);
    const dtQueryFilter filter = makeFilter(everything);
    std::ostringstream heights;
    for (const ProbeSpec& probe : world.probes)
    {
        const ProbeResult result = evaluateProbe(runner, probe, filter);
        group(data, probeGroup(probe.name)).add("probe " + probe.name, result.pass, result.note);
        if (!probe.expectsPolygon)
        {
            continue;
        }
        const bool measured = std::isfinite(result.heightError);
        const bool within = measured && std::fabs(result.heightError) <= 0.2;
        data.heightPass = data.heightPass && within;
        heights << " " << probe.name << (measured ? " " + std::to_string(result.heightError) : " not over a polygon")
                << ";";
    }
    data.heightDetail += heights.str();
    for (const XyProbeSpec& probe : world.xyProbes)
    {
        const XyProbeResult result = evaluateXyProbe(runner, probe, filter);
        group(data, "XY-only snap").add(probe.name, result.pass, result.note);
        if (probe.name == "tunnel_column")
        {
            group(data, "Tunnel").add("xy " + probe.name, result.pass, result.note);
        }
        if (probe.name == "bridge_column")
        {
            group(data, "Bridge").add("xy " + probe.name, result.pass, result.note);
        }
    }
}

/// Measures the pair queries, the long routes, the query object cost and the cold load.
void runTimings(const Scene& scene, PathRunner& world1Runner, PathRunner& world2Runner, RunData& data)
{
    const dtQueryFilter filter = makeFilter(scene.filters.at("default"));
    logLine("timing the pair queries of world 1");
    data.pair = timePairs(world1Runner, scene.worlds[0].pairs, filter, 3.0, 1.0);
    logLine("timing the long routes of world 2");
    data.longRoute = timePairs(world2Runner, scene.worlds[1].pairs, filter, 3.0, 1.0);

    std::vector<double> initTimes;
    for (int index = 0; index < 200; ++index)
    {
        const Clock::time_point begin = Clock::now();
        dtNavMeshQuery* query = dtAllocNavMeshQuery();
        query->init(world1Runner.world().mesh(), kQueryNodes);
        const Clock::time_point end = Clock::now();
        dtFreeNavMeshQuery(query);
        initTimes.push_back(std::chrono::duration<double, std::micro>(end - begin).count());
    }
    data.queryInitMedianUs = median(initTimes);
    data.queryInitP95Us = percentile(initTimes, 0.95);

    // Cold load: a fresh navigation mesh, the 12 tiles of world 2 added in the file's order.
    const World& world2 = scene.worlds[1];
    NavWorld cold(world2, scene.tileSizeYd);
    const Clock::time_point coldBegin = Clock::now();
    for (const std::pair<int, int>& order : world2.coldLoadOrder)
    {
        for (const TileRecord& tile : data.worldTiles[1])
        {
            const bool isThis = tile.spec.tx == order.first && tile.spec.ty == order.second;
            if (!isThis)
            {
                continue;
            }
            std::string error;
            const Clock::time_point begin = Clock::now();
            cold.addTile(tile.result.data, error);
            const Clock::time_point end = Clock::now();
            data.coldLoadUs.push_back(std::chrono::duration<double, std::micro>(end - begin).count());
        }
    }
    data.coldLoadTotalMs = elapsedMs(coldBegin, Clock::now());
    std::vector<double> copy = data.coldLoadUs;
    data.coldLoadMedianUs = median(copy);
    data.coldLoadP95Us = percentile(copy, 0.95);
}

/// Marks every triangle with Recast's own slope test and counts the ones that disagree with the scene's areas.
void runClassifier(const Scene& scene, RunData& data)
{
    rcContext context(false);
    for (size_t index = 0; index < scene.worlds.size(); ++index)
    {
        const World& world = scene.worlds[index];
        std::vector<unsigned char> marked(world.triangleCount(), 0);
        rcMarkWalkableTriangles(&context, static_cast<float>(scene.base.walkableSlopeDeg), world.recastVerts.data(),
                                static_cast<int>(world.vertexCount()), world.triangles.data(),
                                static_cast<int>(world.triangleCount()), marked.data());
        long long differs = 0;
        for (size_t tri = 0; tri < marked.size(); ++tri)
        {
            const bool recastWalkable = marked[tri] != 0;
            const bool sceneWalkable = world.areas[tri] != 0;
            differs += recastWalkable != sceneWalkable ? 1 : 0;
        }
        data.classifierDiffers[index] = differs;
        logLine("world " + std::to_string(world.id) + ": rcMarkWalkableTriangles disagrees on " +
                std::to_string(differs) + " triangles");
    }
}

/// Bakes tile A at the sweep resolution three times in this process.
void runSweep(const Scene& scene, RunData& data)
{
    const World& world1 = scene.worlds[0];
    std::vector<double> runs;
    BakeResult last;
    for (int run = 0; run < 3; ++run)
    {
        last = bakeTile(world1, world1.tiles.front(), scene.sweep);
        runs.push_back(last.bakeMs);
        if (!last.ok)
        {
            break;
        }
    }
    data.sweepBakeMsMedian = median(runs);
    data.sweepStats = last.stats;
    data.sweepOk = last.ok;
    data.sweepError = last.error;
}

/// Diagnostic: bakes tile A of world 1 once with the ledge filter skipped, to show what the filter removes.
void runLedgeDiagnostic(const Scene& scene, RunData& data)
{
    Settings diagnostic = scene.base;
    diagnostic.skipLedgeFilter = true;
    const World& world1 = scene.worlds[0];
    const BakeResult result = bakeTile(world1, world1.tiles.front(), diagnostic);
    data.ledgeOffOk = result.ok;
    data.ledgeOffStats = result.stats;
    logLine("diagnostic, ledge filter skipped: tile A has " + std::to_string(result.stats.polyCount) +
            " polygons, Steep " + std::to_string(result.stats.polyCountByArea[2]));
}

/// Reads the seeded stress pairs written by gen_stress_pairs.py.
std::vector<std::array<double, 6>> readStressPairs(const std::string& sceneDir)
{
    std::ifstream file(sceneDir + "/world3.stress-pairs.json", std::ios::binary);
    if (!file)
    {
        throw std::runtime_error("world3.stress-pairs.json is missing in the scene directory");
    }
    std::ostringstream content;
    content << file.rdbuf();
    const Json document = parseJson(content.str());
    std::vector<std::array<double, 6>> pairs;
    for (const Json& row : document.at("pairs").items)
    {
        std::array<double, 6> pair{};
        for (size_t index = 0; index < 6; ++index)
        {
            pair[index] = row.at(index).asNumber();
        }
        pairs.push_back(pair);
    }
    return pairs;
}

/// Bakes a world variant tile by tile (one run each), runs its named queries and times the stress pairs on it.
VariantResult runVariant(const Scene& scene, const World& variant, const Settings& settings, double tileSizeYd,
                         const std::vector<std::array<double, 6>>& stressPairs, const std::string& label)
{
    VariantResult result;
    result.label = label;
    result.tiles = static_cast<int>(variant.tiles.size());
    result.cellsPerTileSide = settings.cellsPerTileSide;
    NavWorld nav(variant, tileSizeYd);
    const Clock::time_point begin = Clock::now();
    for (const TileSpec& tile : variant.tiles)
    {
        const BakeResult baked = bakeTile(variant, tile, settings);
        if (!baked.ok)
        {
            result.error = "tile (" + std::to_string(tile.tx) + "," + std::to_string(tile.ty) + "): " + baked.error;
            result.bakeMs = elapsedMs(begin, Clock::now());
            return result;
        }
        result.polyCount += baked.stats.polyCount;
        std::string error;
        if (!baked.empty && !nav.addTile(baked.data, error))
        {
            result.error = error;
            return result;
        }
    }
    result.bakeMs = elapsedMs(begin, Clock::now());
    PathRunner runner(nav);
    for (const QuerySpec& spec : variant.queries)
    {
        const dtQueryFilter filter = makeFilter(scene.filters.at(spec.filter));
        const QueryOutcome outcome =
            runner.run(spec.start, spec.end, spec.halfHorizontal, spec.halfVertical, filter, false);
        result.queryNames.push_back(spec.name);
        result.queryStatus.push_back(outcome.status);
        result.queryPolys.push_back(outcome.polyCount);
        const bool isStair = spec.name.rfind("w3_stairs_floor", 0) == 0;
        result.stairFloorsReached += (isStair && outcome.status == "Complete") ? 1 : 0;
    }
    const dtQueryFilter filter = makeFilter(scene.filters.at("default"));
    result.pairs = timePairs(runner, stressPairs, filter, 3.0, 1.0);
    result.ok = true;
    return result;
}

/// Height of the navigation mesh at (x, y) on the level closest to `zHint`, using Detour's polygon height query
/// over every polygon whose bounds meet a thin column. Returns false when no polygon lies over the point.
bool navHeightAt(dtNavMeshQuery& query, const dtQueryFilter& filter, double x, double y, double zHint, double range,
                 double& height)
{
    const float center[3] = {static_cast<float>(y), static_cast<float>(zHint), static_cast<float>(x)};
    const float half[3] = {0.01F, static_cast<float>(range), 0.01F};
    dtPolyRef polys[128];
    int count = 0;
    query.queryPolygons(center, half, &filter, polys, &count, 128);
    bool found = false;
    for (int index = 0; index < count; ++index)
    {
        float polyHeight = 0.0F;
        if (dtStatusFailed(query.getPolyHeight(polys[index], center, &polyHeight)))
        {
            continue;
        }
        const bool isCloser = !found || std::fabs(polyHeight - zHint) < std::fabs(height - zHint);
        if (isCloser)
        {
            height = polyHeight;
            found = true;
        }
    }
    return found;
}

/// Navigation mesh height minus terrain height at the 2,000 pair ends of world 1.
HeightStats sampleHeights(const World& world, PathRunner& runner)
{
    FilterSpec everything;
    everything.includeFlags = 0xffff;
    everything.excludeFlags = 0;
    everything.areaCost.fill(1.0);
    const dtQueryFilter filter = makeFilter(everything);
    std::vector<double> signedErrors;
    HeightStats stats;
    for (const std::array<double, 6>& pair : world.pairs)
    {
        for (size_t end = 0; end < 2; ++end)
        {
            const double x = pair[end * 3];
            const double y = pair[end * 3 + 1];
            const double z = pair[end * 3 + 2];
            double height = 0.0;
            if (navHeightAt(*runner.query(), filter, x, y, z, 3.0, height))
            {
                signedErrors.push_back(static_cast<float>(height) - static_cast<float>(z));
            }
            else
            {
                stats.withoutPolygon += 1;
            }
        }
    }
    std::vector<double> absolute;
    double sum = 0.0;
    for (const double error : signedErrors)
    {
        absolute.push_back(std::fabs(error));
        sum += error;
        stats.countAbove0p2 += std::fabs(error) > 0.2 ? 1 : 0;
    }
    stats.samples = static_cast<int>(signedErrors.size());
    stats.meanSignedErrorYd = signedErrors.empty() ? 0.0 : sum / static_cast<double>(signedErrors.size());
    stats.medianAbsErrorYd = median(absolute);
    stats.p95AbsErrorYd = percentile(absolute, 0.95);
    stats.maxAbsErrorYd = absolute.empty() ? 0.0 : absolute.back();
    return stats;
}

/// Summed polygon area of every baked tile of worlds 1 and 2.
std::vector<TileAreaRow> collectTileAreas(const Scene& scene, const std::vector<std::unique_ptr<NavWorld>>& navs)
{
    std::vector<TileAreaRow> rows;
    for (size_t index = 0; index < 2; ++index)
    {
        for (const TileSpec& tile : scene.worlds[index].tiles)
        {
            const dtMeshTile* meshTile = navs[index]->mesh()->getTileAt(tile.tx, tile.ty, 0);
            if (meshTile == nullptr)
            {
                continue;
            }
            TileAreaRow row;
            row.world = scene.worlds[index].id;
            row.tx = tile.tx;
            row.ty = tile.ty;
            row.areaSqYd = tileGroundArea(*meshTile, row.polyCount);
            rows.push_back(row);
        }
    }
    return rows;
}

/// Builds the two stress variants (a: one tile without the slivers group, b: the full triangle set cut 4 x 4),
/// runs the stress queries and the stress pair timings on each, then samples heights and sums tile areas.
void runFollowup(const Scene& scene, const std::string& sceneDir, const std::vector<std::unique_ptr<NavWorld>>& navs,
                 PathRunner& world1Runner, RunData& data)
{
    const std::vector<std::array<double, 6>> stressPairs = readStressPairs(sceneDir);
    const World& world3 = scene.worlds[2];
    long long firstSliver = -1;
    for (const Json& group : scene.root.at("worlds").at(2).at("groups").items)
    {
        if (group.at("name").asString() == "slivers")
        {
            firstSliver = static_cast<long long>(group.at("firstTriangle").asNumber());
        }
    }
    if (firstSliver < 0)
    {
        throw std::runtime_error("world 3 has no slivers group");
    }

    World variantA = world3;
    variantA.triangles.resize(static_cast<size_t>(firstSliver) * 3);
    variantA.areas.resize(static_cast<size_t>(firstSliver));
    logLine("stress variant a: one tile without the slivers group");
    data.followup.variantA = runVariant(scene, variantA, scene.base, scene.tileSizeYd, stressPairs,
                                        "a: one tile without slivers");

    constexpr int kSplit = 4;
    World variantB = world3;
    Settings settingsB = scene.base;
    settingsB.cellsPerTileSide = scene.base.cellsPerTileSide / kSplit;
    variantB.tilesX = world3.tilesX * kSplit;
    variantB.tilesY = world3.tilesY * kSplit;
    const TileSpec template0 = world3.tiles.front();
    const double tileSizeB = static_cast<double>(static_cast<float>(settingsB.cellsPerTileSide) *
                                                 static_cast<float>(scene.base.cellSizeYd));
    variantB.tiles.clear();
    for (int tx = 0; tx < variantB.tilesX; ++tx)
    {
        for (int ty = 0; ty < variantB.tilesY; ++ty)
        {
            TileSpec tile = template0;
            tile.tx = tx;
            tile.ty = ty;
            tile.expectedTriangles = 0;
            tile.yMin = template0.yMin + tx * tileSizeB;
            tile.yMax = tile.yMin + tileSizeB;
            tile.xMin = template0.xMin + ty * tileSizeB;
            tile.xMax = tile.xMin + tileSizeB;
            variantB.tiles.push_back(tile);
        }
    }
    logLine("stress variant b: the full triangle set cut 4 x 4");
    data.followup.variantB = runVariant(scene, variantB, settingsB, tileSizeB, stressPairs, "b: full triangle set cut 4 x 4");

    data.followup.heights = sampleHeights(scene.worlds[0], world1Runner);
    data.followup.tileAreas = collectTileAreas(scene, navs);
}

/// Turns the collected verdict groups into the checks in their fixed output order.
std::vector<CheckRecord> assembleChecks(const RunData& data)
{
    std::vector<CheckRecord> checks;
    CheckRecord classifier;
    classifier.name = "Classifier";
    classifier.pass = (data.classifierDiffers[0] == 0 && data.classifierDiffers[1] == 0) ? 1 : 0;
    classifier.detail = "triangles where rcMarkWalkableTriangles(50 deg) disagrees with the scene area: world1 " +
                        std::to_string(data.classifierDiffers[0]) + ", world2 " +
                        std::to_string(data.classifierDiffers[1]) + ", world3 " +
                        std::to_string(data.classifierDiffers[2]) +
                        "; this leg bakes with the scene's own areas, so the check covers the generator";
    checks.push_back(classifier);

    const std::vector<std::string> order = {"Slope band",         "Steep toggle",        "Step height",
                                            "Bridge",             "Blocked",             "Tunnel",
                                            "Off-mesh, one tile", "Off-mesh, two tiles", "Cross-tile stitch",
                                            "Lazy load",          "Area crossings",      "XY-only snap",
                                            "Stress"};
    const TileRecord& stress = data.worldTiles[2].front();
    for (const std::string& name : order)
    {
        CheckRecord check;
        check.name = name;
        GroupAccumulator accumulator;
        const auto found = data.groups.find(name);
        if (found != data.groups.end())
        {
            accumulator = found->second;
        }
        bool pass = accumulator.any && accumulator.pass;
        std::ostringstream detail;
        if (name == "Stress")
        {
            const bool bakedInTime = stress.result.ok && stress.bakeMsMedian <= 300000.0;
            pass = pass && bakedInTime;
            detail << "stress tile bake " << (stress.result.ok ? std::string("ok") : "FAILED: " + stress.result.error)
                   << " in " << stress.bakeMsMedian << " ms, " << stress.result.stats.polyCount << " polygons, "
                   << stress.result.stats.vertexCount << " vertices, " << stress.result.stats.bytes << " bytes; ";
        }
        for (const std::string& line : accumulator.lines)
        {
            detail << line << "; ";
        }
        if (name == "Off-mesh, one tile")
        {
            detail << "wait cost emulated through the Elevator area cost (no DT_VIRTUAL_QUERYFILTER); ";
        }
        check.pass = pass ? 1 : 0;
        check.detail = detail.str();
        check.native = accumulator.native;
        checks.push_back(check);
    }

    CheckRecord height;
    height.name = "Height sampling";
    height.pass = data.heightPass ? 1 : 0;
    height.detail = "dtNavMeshQuery::getPolyHeight minus the input surface z (yd):" + data.heightDetail;
    checks.push_back(height);
    CheckRecord thread;
    thread.name = "Thread safety";
    thread.pass = -1;
    thread.detail = "not applicable: the Rust Send + Sync check has no C++ equivalent; this leg is single-threaded";
    checks.push_back(thread);
    CheckRecord platforms;
    platforms.name = "Platforms";
    platforms.pass = -1;
    platforms.detail = "not applicable: this leg runs on Linux only";
    checks.push_back(platforms);
    return checks;
}

/// Mode `full`.
int runFull(const Args& args)
{
    const std::string sceneDir = args.get("--scene-dir", "");
    const std::string outPath = args.get("--out", "");
    if (sceneDir.empty() || outPath.empty())
    {
        std::fprintf(stderr, "usage: refbench full --scene-dir DIR --out FILE\n");
        return 64;
    }
    logLine("loading the scene");
    const Scene scene = loadScene(sceneDir, {1, 2, 3});
    RunData data;
    runClassifier(scene, data);

    // Bake: world 1 five times per tile (median), worlds 2 and 3 once.
    for (const World& world : scene.worlds)
    {
        const int repeats = world.id == 1 ? 5 : 1;
        data.worldTiles.push_back(bakeWorld(world, scene.base, repeats));
    }
    for (size_t index = 0; index < scene.worlds.size(); ++index)
    {
        for (const TileRecord& tile : data.worldTiles[index])
        {
            const bool countMatches = tile.result.stats.triangles == tile.spec.expectedTriangles;
            if (!countMatches)
            {
                logLine("WARNING: world " + std::to_string(index + 1) + " tile triangle count " +
                        std::to_string(tile.result.stats.triangles) + " differs from scene.json " +
                        std::to_string(tile.spec.expectedTriangles));
            }
        }
    }

    // One navigation mesh per world with every tile resident.
    std::vector<std::unique_ptr<NavWorld>> navs;
    std::vector<std::unique_ptr<PathRunner>> runners;
    for (size_t index = 0; index < scene.worlds.size(); ++index)
    {
        navs.push_back(std::make_unique<NavWorld>(scene.worlds[index], scene.tileSizeYd));
        for (const TileRecord& tile : data.worldTiles[index])
        {
            std::string error;
            const bool usable = tile.result.ok && !tile.result.empty;
            if (usable && !navs.back()->addTile(tile.result.data, error))
            {
                logLine("addTile failed: " + error);
            }
        }
        runners.push_back(std::make_unique<PathRunner>(*navs.back()));
    }

    for (size_t index = 0; index < scene.worlds.size(); ++index)
    {
        logLine("running the named queries of world " + std::to_string(index + 1));
        runNamedQueries(scene, scene.worlds[index], data.worldTiles[index], *runners[index], data);
        runProbes(scene.worlds[index], *runners[index], data);
    }
    runTimings(scene, *runners[0], *runners[1], data);
    runFollowup(scene, sceneDir, navs, *runners[0], data);

    logLine("resolution sweep");
    runSweep(scene, data);
    runLedgeDiagnostic(scene, data);
    logLine("peak memory of one bake process (base and sweep)");
    data.peakBase = runPeakChild(sceneDir, 1, 0, 0, "base");
    data.peakSweep = runPeakChild(sceneDir, 1, 0, 0, "sweep");

    const std::vector<CheckRecord> checks = assembleChecks(data);
    const std::string text = writeResults(scene, data, checks);
    std::ofstream file(outPath, std::ios::binary);
    file << text;
    file.close();
    logLine("wrote " + outPath);
    return 0;
}

/// Mode `bake-one`: bakes one tile in this process and prints one JSON line.
int runBakeOne(const Args& args)
{
    const std::string sceneDir = args.get("--scene-dir", "");
    const int worldId = std::atoi(args.get("--world", "1").c_str());
    const int tx = std::atoi(args.get("--tx", "0").c_str());
    const int ty = std::atoi(args.get("--ty", "0").c_str());
    const bool useSweep = args.get("--settings", "base") == "sweep";
    const Scene scene = loadScene(sceneDir, {worldId});
    const long long baseline = peakResidentBytes();
    for (const World& world : scene.worlds)
    {
        if (world.id != worldId)
        {
            continue;
        }
        for (const TileSpec& tile : world.tiles)
        {
            if (tile.tx != tx || tile.ty != ty)
            {
                continue;
            }
            const BakeResult result = bakeTile(world, tile, useSweep ? scene.sweep : scene.base);
            JsonWriter w;
            w.beginObject();
            w.key("ok");
            w.boolean(result.ok);
            w.key("bakeMs");
            w.number(result.bakeMs, 6);
            w.key("peakBytes");
            w.integer(peakResidentBytes());
            w.key("baselineBytes");
            w.integer(baseline);
            w.key("tileBytes");
            w.integer(result.stats.bytes);
            w.key("polyCount");
            w.integer(result.stats.polyCount);
            w.endObject();
            std::printf("%s\n", w.str().c_str());
            return result.ok ? 0 : 3;
        }
    }
    std::fprintf(stderr, "tile not found\n");
    return 64;
}

}  // namespace

}  // namespace refbench

/// Entry point: dispatches on the mode argument.
int main(int argc, char** argv)
{
    try
    {
        const refbench::Args args = refbench::parseArgs(argc, argv);
        if (args.mode == "full")
        {
            return refbench::runFull(args);
        }
        if (args.mode == "bake-one")
        {
            return refbench::runBakeOne(args);
        }
        std::fprintf(stderr, "usage: refbench full|bake-one ...\n");
        return 64;
    }
    catch (const std::exception& error)
    {
        std::fprintf(stderr, "error: %s\n", error.what());
        return 2;
    }
}
