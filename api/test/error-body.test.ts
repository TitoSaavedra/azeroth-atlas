import { describe, expect, it } from "vitest";
import { errorBody } from "../src/http/error-body.js";

describe("errorBody", () => {
  it("returns an empty details list when none is given", () => {
    expect(errorBody("some_code", "Some text.")).toEqual({ error: "some_code", message: "Some text.", details: [] });
  });

  it("keeps the given details and has exactly error, message and details", () => {
    const body = errorBody("invalid_faction", "Bad.", [{ path: "faction", problem: "enum" }]);

    expect(Object.keys(body).sort()).toEqual(["details", "error", "message"]);
    expect(body.details).toEqual([{ path: "faction", problem: "enum" }]);
  });
});
