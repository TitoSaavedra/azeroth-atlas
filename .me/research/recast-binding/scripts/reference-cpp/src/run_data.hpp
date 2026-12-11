// Data collected by a full run, shared by the orchestrator and the results writer.
#ifndef REFBENCH_RUN_DATA_HPP
#define REFBENCH_RUN_DATA_HPP

#include <array>
#include <map>
#include <string>
#include <vector>

#include "bake.hpp"
#include "nav.hpp"
#include "scene.hpp"

namespace refbench
{

/// The bake of one tile with the time of every run.
struct TileRecord
{
    TileSpec spec;
    BakeResult result;
    std::vector<double> runsMs;
    double bakeMsMedian = 0.0;
};

/// One check line of the results file.
struct CheckRecord
{
    std::string name;
    // 1 pass, 0 fail, -1 not applicable (written as null).
    int pass = -1;
    std::string detail;
    // False when the harness derives the answer because upstream offers no equivalent.
    bool native = true;
};

/// Collects the verdicts that belong to one named check.
struct GroupAccumulator
{
    bool pass = true;
    bool any = false;
    bool native = true;
    std::vector<std::string> lines;

    /// Adds one verdict line.
    /// @param label What was checked.
    /// @param passed Whether it passed.
    /// @param note Optional measured detail.
    void add(const std::string& label, bool passed, const std::string& note)
    {
        any = true;
        pass = pass && passed;
        lines.push_back(label + (passed ? " PASS" : " FAIL") + (note.empty() ? "" : " (" + note + ")"));
    }
};

/// A named query result with its world and filter.
struct QueryRecord
{
    std::string name;
    int world = 0;
    std::string filter;
    QueryOutcome outcome;
    bool statusFromHarness = false;
};

/// Timing summary of a measured loop of point-to-point queries.
struct LoopTiming
{
    double medianUs = 0.0;
    double p95Us = 0.0;
    double maxUs = 0.0;
    int total = 0;
    int complete = 0;
    int completeInsideNodeLimit = 0;
    int snapFailed = 0;
    double snapMedianUs = 0.0;
    double findPathMedianUs = 0.0;
    double straightMedianUs = 0.0;
    double nodesMedian = 0.0;
    double nodesMax = 0.0;
    double nodesPerYardMedian = 0.0;
    double nodesPerYardMax = 0.0;
};

/// The peak memory and time of one bake in its own process.
struct PeakResult
{
    double bakeMs = 0.0;
    long long peakBytes = 0;
    long long baselineBytes = 0;
    long long tileBytes = 0;
    int polyCount = 0;
    bool ok = false;
};

/// Everything the full run collects before it writes the results.
struct RunData
{
    std::vector<std::vector<TileRecord>> worldTiles;
    std::vector<QueryRecord> queries;
    std::map<std::string, GroupAccumulator> groups;
    std::vector<std::string> groupOrder;
    std::array<long long, 3> classifierDiffers{};
    LoopTiming pair;
    LoopTiming longRoute;
    double queryInitMedianUs = 0.0;
    double queryInitP95Us = 0.0;
    double coldLoadTotalMs = 0.0;
    double coldLoadMedianUs = 0.0;
    double coldLoadP95Us = 0.0;
    std::vector<double> coldLoadUs;
    PeakResult peakBase;
    PeakResult peakSweep;
    double sweepBakeMsMedian = 0.0;
    TileStats sweepStats;
    bool sweepOk = false;
    std::string sweepError;
    // Diagnostic bake of world 1 tile A with rcFilterLedgeSpans skipped (never used for a recorded result).
    TileStats ledgeOffStats;
    bool ledgeOffOk = false;
    bool heightPass = true;
    std::string heightDetail;
};

}  // namespace refbench

#endif
