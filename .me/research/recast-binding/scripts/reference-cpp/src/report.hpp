// Results file writer.
#ifndef REFBENCH_REPORT_HPP
#define REFBENCH_REPORT_HPP

#include <string>
#include <vector>

#include "run_data.hpp"
#include "scene.hpp"

namespace refbench
{

/// Builds the text of the results file (the metrics schema shared with the Rust leg, plus extras).
/// Toolchain facts come from the RB_* environment variables set by the container script.
/// @param scene The scene (settings, worlds).
/// @param data Everything collected by the run.
/// @param checks The checks in output order.
/// @param sceneDir The scene directory, recorded under `extra`.
/// @return The JSON document.
std::string writeResults(const Scene& scene, const RunData& data, const std::vector<CheckRecord>& checks,
                         const std::string& sceneDir);

}  // namespace refbench

#endif
