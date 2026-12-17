// Evaluation of the expectations, polygon probes and XY probes of scene.json.
#include "checks.hpp"

#include <cmath>
#include <limits>
#include <set>
#include <sstream>

namespace refbench
{

namespace
{

/// One cell of the base grid in yards (533.3333 / 1280); the tolerance of the avoided-rectangle test.
constexpr double kCellInsetYd = 533.3333 / 1280.0;

/// Horizontal distance in frame F between a Recast point and an F position.
double horizontalDistance(const float* recastPoint, double fx, double fy)
{
    const double dx = static_cast<double>(recastPoint[2]) - fx;
    const double dy = static_cast<double>(recastPoint[0]) - fy;
    return std::sqrt(dx * dx + dy * dy);
}

/// True when some corner or corridor polygon comes within the box described by `node`.
bool passesThrough(const Json& node, const QueryOutcome& outcome, PathRunner& runner)
{
    const double x = node.at("x").asNumber();
    const double y = node.at("y").asNumber();
    const double z = node.at("z").asNumber();
    const double radius = node.at("radius").asNumber();
    const double zTolerance = node.at("zTolerance").asNumber();
    for (size_t index = 0; index + 2 < outcome.corners.size(); index += 3)
    {
        const float* corner = &outcome.corners[index];
        const bool nearHorizontally = horizontalDistance(corner, x, y) <= radius;
        const bool nearVertically = std::fabs(static_cast<double>(corner[1]) - z) <= zTolerance;
        if (nearHorizontally && nearVertically)
        {
            return true;
        }
    }
    const std::array<float, 3> target = toRecast({x, y, z});
    for (const dtPolyRef ref : outcome.corridor)
    {
        float closest[3] = {0, 0, 0};
        bool over = false;
        const dtStatus status = runner.query()->closestPointOnPoly(ref, target.data(), closest, &over);
        if (dtStatusFailed(status))
        {
            continue;
        }
        const bool nearHorizontally = horizontalDistance(closest, x, y) <= radius;
        const bool nearVertically = std::fabs(static_cast<double>(closest[1]) - z) <= zTolerance;
        if (nearHorizontally && nearVertically)
        {
            return true;
        }
    }
    return false;
}

/// True when a corner lies more than `insetYd` inside the rectangle [xMin, xMax] x [yMin, yMax] (frame F), or when
/// the corridor holds a polygon of the given area. A corner on the rectangle's edge (a path that walks around the
/// obstacle) does not count; the inset is one cell.
bool touchesRect(const Json& rect, const QueryOutcome& outcome, const dtNavMesh& nav, int blockedArea, double insetYd)
{
    const double xMin = rect.at(0).asNumber() + insetYd;
    const double xMax = rect.at(1).asNumber() - insetYd;
    const double yMin = rect.at(2).asNumber() + insetYd;
    const double yMax = rect.at(3).asNumber() - insetYd;
    for (size_t index = 0; index + 2 < outcome.corners.size(); index += 3)
    {
        const double fx = static_cast<double>(outcome.corners[index + 2]);
        const double fy = static_cast<double>(outcome.corners[index]);
        const bool inside = fx > xMin && fx < xMax && fy > yMin && fy < yMax;
        if (inside)
        {
            return true;
        }
    }
    for (const dtPolyRef ref : outcome.corridor)
    {
        if (polygonArea(nav, ref) == blockedArea)
        {
            return true;
        }
    }
    return false;
}

/// Lowest height in frame F over the corners of the straight path and the vertices of the corridor polygons.
/// Detour's straight path has a corner only where the path turns in plan, so a straight run down a ramp and
/// along a tunnel floor has no corner at the floor; the corridor polygons show the depth the path reached.
double minCornerZ(const QueryOutcome& outcome, const dtNavMesh& nav)
{
    double lowest = std::numeric_limits<double>::infinity();
    for (size_t index = 0; index + 2 < outcome.corners.size(); index += 3)
    {
        lowest = std::fmin(lowest, static_cast<double>(outcome.corners[index + 1]));
    }
    for (const dtPolyRef ref : outcome.corridor)
    {
        const dtMeshTile* tile = nullptr;
        const dtPoly* poly = nullptr;
        if (dtStatusFailed(nav.getTileAndPolyByRef(ref, &tile, &poly)))
        {
            continue;
        }
        for (int vertex = 0; vertex < poly->vertCount; ++vertex)
        {
            lowest = std::fmin(lowest, static_cast<double>(tile->verts[poly->verts[vertex] * 3 + 1]));
        }
    }
    return lowest;
}

void appendNote(std::string& note, const std::string& text)
{
    if (!note.empty())
    {
        note += "; ";
    }
    note += text;
}

}  // namespace

Verdict evaluateExpectation(const QuerySpec& spec, const QueryOutcome& outcome,
                            const std::map<std::string, QueryOutcome>& others, PathRunner& runner)
{
    Verdict verdict;
    const Json& expect = spec.expect;
    const std::set<std::string> knownKeys = {"status",
                                             "statusIn",
                                             "usesLink",
                                             "areasVisitedInclude",
                                             "areasVisitedExclude",
                                             "passThrough",
                                             "minCornerZAtMost",
                                             "minCornerZAtLeast",
                                             "tilesNeeded",
                                             "avoidRectF",
                                             "ifComplete",
                                             "crossesBorderTile",
                                             "afterLoadingSameAs",
                                             "costExceedsQueryOf",
                                             "extraCostAtLeastYd",
                                             "note",
                                             "doorWidthYd"};
    for (const std::string& key : expect.keys)
    {
        if (knownKeys.count(key) == 0)
        {
            appendNote(verdict.note, "unevaluated key " + key);
        }
    }

    const Json* status = expect.find("status");
    if (status != nullptr)
    {
        const std::string& wanted = status->asString();
        const bool isFirm = wanted == "Complete" || wanted == "Incomplete" || wanted == "NeedTiles";
        if (isFirm)
        {
            if (outcome.status != wanted)
            {
                verdict.pass = false;
                appendNote(verdict.note, "status " + outcome.status + " expected " + wanted);
            }
        }
        else
        {
            verdict.reportOnly = true;
            appendNote(verdict.note, "status " + outcome.status + " (report only)");
        }
    }
    const Json* statusIn = expect.find("statusIn");
    if (statusIn != nullptr)
    {
        bool matches = false;
        for (const Json& allowed : statusIn->items)
        {
            matches = matches || allowed.asString() == outcome.status;
        }
        if (!matches)
        {
            verdict.pass = false;
            appendNote(verdict.note, "status " + outcome.status + " not in the allowed list");
        }
    }

    const Json* usesLink = expect.find("usesLink");
    if (usesLink != nullptr)
    {
        const bool wantsLink = !usesLink->isNull();
        const bool ok = wantsLink ? (outcome.usesLink && outcome.linkUserId == static_cast<unsigned>(usesLink->asNumber()))
                                  : !outcome.usesLink;
        if (!ok)
        {
            verdict.pass = false;
            appendNote(verdict.note, outcome.usesLink ? "uses link " + std::to_string(outcome.linkUserId) : "uses no link");
        }
    }
    const Json* include = expect.find("areasVisitedInclude");
    if (include != nullptr)
    {
        for (const Json& area : include->items)
        {
            if (outcome.areasVisited.count(area.asInt()) == 0)
            {
                verdict.pass = false;
                appendNote(verdict.note, "area " + std::to_string(area.asInt()) + " not visited");
            }
        }
    }
    const Json* exclude = expect.find("areasVisitedExclude");
    if (exclude != nullptr)
    {
        for (const Json& area : exclude->items)
        {
            if (outcome.areasVisited.count(area.asInt()) > 0)
            {
                verdict.pass = false;
                appendNote(verdict.note, "area " + std::to_string(area.asInt()) + " visited");
            }
        }
    }
    const Json* through = expect.find("passThrough");
    if (through != nullptr)
    {
        for (const Json& box : through->items)
        {
            if (!passesThrough(box, outcome, runner))
            {
                verdict.pass = false;
                appendNote(verdict.note, "does not pass through the required box");
            }
        }
    }
    const Json* atMost = expect.find("minCornerZAtMost");
    if (atMost != nullptr)
    {
        const double lowest = minCornerZ(outcome, *runner.world().mesh());
        if (!(lowest <= atMost->asNumber()))
        {
            verdict.pass = false;
            appendNote(verdict.note, "lowest corner or corridor vertex z " + std::to_string(lowest) + " above the limit");
        }
    }
    const Json* atLeast = expect.find("minCornerZAtLeast");
    if (atLeast != nullptr)
    {
        const double lowest = minCornerZ(outcome, *runner.world().mesh());
        if (!(lowest >= atLeast->asNumber()))
        {
            verdict.pass = false;
            appendNote(verdict.note, "lowest corner or corridor vertex z " + std::to_string(lowest) + " below the limit");
        }
    }
    const Json* needed = expect.find("tilesNeeded");
    if (needed != nullptr)
    {
        std::set<std::pair<int, int>> wanted;
        for (const Json& tile : needed->items)
        {
            wanted.insert({tile.at(0).asInt(), tile.at(1).asInt()});
        }
        if (wanted != outcome.tilesNeeded)
        {
            verdict.pass = false;
            appendNote(verdict.note, "tiles needed differ");
        }
    }
    const Json* rect = expect.find("avoidRectF");
    if (rect != nullptr)
    {
        if (touchesRect(*rect, outcome, *runner.world().mesh(), 5, kCellInsetYd))
        {
            verdict.pass = false;
            appendNote(verdict.note, "path has a corner more than one cell inside the avoided rectangle or a Blocked polygon");
        }
    }
    const Json* crosses = expect.find("crossesBorderTile");
    if (crosses != nullptr)
    {
        const bool crossed = outcome.tilesCrossed.size() >= 2;
        if (crosses->asBool() != crossed)
        {
            verdict.pass = false;
            appendNote(verdict.note, "tiles crossed " + std::to_string(outcome.tilesCrossed.size()));
        }
    }
    const Json* ifComplete = expect.find("ifComplete");
    if (ifComplete != nullptr && outcome.status == "Complete")
    {
        const std::string& baseName = ifComplete->at("lengthRatioMinAgainst").asString();
        const auto base = others.find(baseName);
        if (base == others.end())
        {
            verdict.pass = false;
            appendNote(verdict.note, "reference query " + baseName + " missing");
        }
        else
        {
            const double ratio = ifComplete->at("ratio").asNumber();
            const double measured = base->second.lengthYd > 0.0 ? outcome.lengthYd / base->second.lengthYd : 0.0;
            std::ostringstream text;
            text << "length ratio " << measured << " against " << baseName;
            appendNote(verdict.note, text.str());
            if (measured < ratio)
            {
                verdict.pass = false;
            }
        }
    }
    const Json* costOf = expect.find("costExceedsQueryOf");
    if (costOf != nullptr)
    {
        const auto base = others.find(costOf->asString());
        const double extra = expect.at("extraCostAtLeastYd").asNumber();
        if (base == others.end() || !base->second.hasCost || !outcome.hasCost)
        {
            verdict.pass = false;
            appendNote(verdict.note, "cost not available");
        }
        else
        {
            const double difference = outcome.costYd - base->second.costYd;
            std::ostringstream text;
            text << "cost " << outcome.costYd << " against " << base->second.costYd << " (difference " << difference
                 << ", required " << extra << ")";
            appendNote(verdict.note, text.str());
            // Costs are float32: the exact wait can fall a few thousandths short.
            if (difference < extra - 0.01)
            {
                verdict.pass = false;
            }
        }
    }
    return verdict;
}

ProbeResult evaluateProbe(PathRunner& runner, const ProbeSpec& probe, const dtQueryFilter& filter)
{
    ProbeResult result;
    result.heightError = std::numeric_limits<double>::quiet_NaN();
    const std::array<float, 3> center = toRecast(probe.position);
    const float half[3] = {static_cast<float>(probe.horizontalRadius), static_cast<float>(probe.zTolerance),
                           static_cast<float>(probe.horizontalRadius)};
    dtPolyRef ref = 0;
    float nearest[3] = {0, 0, 0};
    bool over = false;
    const dtStatus status = runner.query()->findNearestPoly(center.data(), half, &filter, &ref, nearest, &over);
    // Detour returns the nearest polygon whose bounding box overlaps the query box, even when its nearest point
    // lies outside the box. A polygon counts as found only when that point is inside the half extents.
    const bool returned = dtStatusSucceed(status) && ref != 0;
    const bool insideHorizontally = std::fabs(static_cast<double>(nearest[0]) - static_cast<double>(center[0])) <= half[0] &&
                                    std::fabs(static_cast<double>(nearest[2]) - static_cast<double>(center[2])) <= half[2];
    const bool insideVertically = std::fabs(static_cast<double>(nearest[1]) - static_cast<double>(center[1])) <= half[1];
    result.found = returned && insideHorizontally && insideVertically;
    if (result.found)
    {
        result.area = polygonArea(*runner.world().mesh(), ref);
        result.overPolygon = over;
        if (over)
        {
            float height = 0.0F;
            const dtStatus heightStatus = runner.query()->getPolyHeight(ref, nearest, &height);
            if (dtStatusSucceed(heightStatus))
            {
                result.heightError = static_cast<double>(height) - probe.position[2];
            }
        }
    }
    if (probe.expectsPolygon)
    {
        result.pass = result.found && result.area == probe.expectArea;
        result.note = result.found ? "area " + std::to_string(result.area) + " expected " + std::to_string(probe.expectArea)
                                   : "no polygon found, area " + std::to_string(probe.expectArea) + " expected";
    }
    else
    {
        result.pass = !result.found;
        result.note = result.found ? "polygon of area " + std::to_string(result.area) + " found, none expected"
                                   : (returned ? "no polygon inside the box (Detour returned one outside it), as expected"
                                               : "no polygon, as expected");
    }
    return result;
}

XyProbeResult evaluateXyProbe(PathRunner& runner, const XyProbeSpec& probe, const dtQueryFilter& filter)
{
    XyProbeResult result;
    // Unknown z: centre the box at z = 0 and let the vertical half extent cover the range.
    const std::array<float, 3> center = toRecast({probe.x, probe.y, 0.0});
    const float half[3] = {0.5F, static_cast<float>(probe.verticalRangeYd), 0.5F};
    dtPolyRef refs[256];
    int count = 0;
    const dtStatus status = runner.query()->queryPolygons(center.data(), half, &filter, refs, &count, 256);
    if (dtStatusFailed(status))
    {
        result.note = "queryPolygons failed";
        return result;
    }
    std::vector<std::pair<double, int>> levels;
    for (int index = 0; index < count; ++index)
    {
        float closest[3] = {0, 0, 0};
        bool over = false;
        const dtStatus closestStatus = runner.query()->closestPointOnPoly(refs[index], center.data(), closest, &over);
        if (dtStatusSucceed(closestStatus) && over)
        {
            levels.emplace_back(static_cast<double>(closest[1]), polygonArea(*runner.world().mesh(), refs[index]));
        }
    }
    result.pass = true;
    std::ostringstream text;
    text << levels.size() << " levels over the XY:";
    for (const std::pair<double, int>& level : levels)
    {
        text << " (z " << level.first << ", area " << level.second << ")";
    }
    for (const std::pair<double, int>& wanted : probe.expectLevels)
    {
        bool matched = false;
        for (const std::pair<double, int>& level : levels)
        {
            matched = matched || (std::fabs(level.first - wanted.first) <= 0.5 && level.second == wanted.second);
        }
        if (!matched)
        {
            result.pass = false;
            text << "; missing level z " << wanted.first << " area " << wanted.second;
        }
    }
    result.note = text.str();
    return result;
}

}  // namespace refbench
