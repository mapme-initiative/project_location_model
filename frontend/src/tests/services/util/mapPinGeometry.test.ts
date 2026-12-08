import {
    pointHalfwayAlongLineString,
    pointHalfwayAlongMultiLineString,
} from "../../../services/util/mapPinGeometry.ts";

describe("mapPinGeometry", () => {
    describe("pointHalfwayAlongLineString", () => {
        it("returns the midpoint of a straight two-point line", () => {
            expect(pointHalfwayAlongLineString([[0, 0], [10, 0]])).toEqual([5, 0]);
        });
        it("places the pin halfway along total length, not at the bounding-box center", () => {
            // L-shape: 8 units east, then 2 units north. Midpoint is 5 units along → still on first segment.
            expect(pointHalfwayAlongLineString([[0, 0], [8, 0], [8, 2]])).toEqual([5, 0]);
        });
        it("returns null for an empty line", () => {
            expect(pointHalfwayAlongLineString([])).toBeNull();
        });
    });

    describe("pointHalfwayAlongMultiLineString", () => {
        it("walks combined length across parts", () => {
            // Part A length 4, part B length 4 → halfway lands at the end of part A.
            expect(
                pointHalfwayAlongMultiLineString([
                    [[0, 0], [4, 0]],
                    [[10, 0], [14, 0]],
                ])
            ).toEqual([4, 0]);
        });
    });
});
