// Evaluation of the expectations, polygon probes and XY probes of scene.json.
#ifndef REFBENCH_CHECKS_HPP
#define REFBENCH_CHECKS_HPP

#include <map>
#include <string>
#include <vector>

#include "nav.hpp"
#include "scene.hpp"

namespace refbench
{

/// The verdict on one query's `expect` object.
struct Verdict
{
    bool pass = true;
    // True when the scene asks only to report the status ("report" or "Complete or Incomplete").
    bool reportOnly = false;
    std::string note;
};

/// Evaluates the `expect` object of a query against its outcome. Keys the harness cannot evaluate are listed in
/// the note. `afterLoadingSameAs` is evaluated by the caller because it needs a second run.
/// @param spec The query.
/// @param outcome The outcome of the run.
/// @param others Earlier outcomes by query name (for `ifComplete` and `costExceedsQueryOf`).
/// @param runner The query runner of the world, for polygon distance tests.
/// @return The verdict.
Verdict evaluateExpectation(const QuerySpec& spec, const QueryOutcome& outcome,
                            const std::map<std::string, QueryOutcome>& others, PathRunner& runner);

/// The result of one polygon probe.
struct ProbeResult
{
    bool pass = false;
    bool found = false;
    int area = -1;
    // True when the probe XY lies over the polygon found.
    bool overPolygon = false;
    // Navmesh height at the probe XY minus the probe z; NaN when not measured.
    double heightError = 0.0;
    std::string note;
};

/// Runs a nearest-polygon query for a probe and compares the area found with the expectation.
/// @param runner The query runner.
/// @param probe The probe.
/// @param filter A filter that includes every polygon (no excluded flags).
/// @return The result, including the height error when a polygon with the probe XY inside was found.
ProbeResult evaluateProbe(PathRunner& runner, const ProbeSpec& probe, const dtQueryFilter& filter);

/// The result of one XY probe.
struct XyProbeResult
{
    bool pass = false;
    std::string note;
};

/// Finds the walkable levels over an XY with unknown z using queryPolygons with a tall box.
/// @param runner The query runner.
/// @param probe The probe.
/// @param filter A filter that includes every polygon.
/// @return The result.
XyProbeResult evaluateXyProbe(PathRunner& runner, const XyProbeSpec& probe, const dtQueryFilter& filter);

}  // namespace refbench

#endif
