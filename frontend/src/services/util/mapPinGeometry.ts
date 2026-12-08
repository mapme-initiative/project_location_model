/** [longitude, latitude] as stored in GeoJSON. */
export type LngLat = [number, number];

function segmentLength(a: LngLat, b: LngLat): number {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    return Math.hypot(dx, dy);
}

/**
 * Point halfway along a LineString, measured in planar coordinate units.
 * Good enough for map-pin placement (no geodesic library).
 */
export function pointHalfwayAlongLineString(coords: LngLat[]): LngLat | null {
    if (!Array.isArray(coords) || coords.length === 0) {
        return null;
    }
    if (coords.length === 1) {
        return coords[0];
    }

    const segmentLengths: number[] = [];
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
        const length = segmentLength(coords[i - 1], coords[i]);
        segmentLengths.push(length);
        total += length;
    }
    if (total === 0) {
        return coords[0];
    }

    let remaining = total / 2;
    for (let i = 0; i < segmentLengths.length; i++) {
        const length = segmentLengths[i];
        if (remaining <= length) {
            const t = length === 0 ? 0 : remaining / length;
            const a = coords[i];
            const b = coords[i + 1];
            return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        }
        remaining -= length;
    }
    return coords[coords.length - 1];
}

/** Halfway along the combined length of all MultiLineString parts. */
export function pointHalfwayAlongMultiLineString(lines: LngLat[][]): LngLat | null {
    if (!Array.isArray(lines) || lines.length === 0) {
        return null;
    }

    const parts: { coords: LngLat[]; length: number }[] = [];
    let total = 0;
    for (const coords of lines) {
        if (!Array.isArray(coords) || coords.length === 0) {
            continue;
        }
        let length = 0;
        for (let i = 1; i < coords.length; i++) {
            length += segmentLength(coords[i - 1], coords[i]);
        }
        parts.push({ coords, length });
        total += length;
    }
    if (parts.length === 0) {
        return null;
    }
    if (total === 0) {
        return parts[0].coords[0];
    }

    let remaining = total / 2;
    for (const part of parts) {
        if (remaining <= part.length) {
            // Re-run on this part with a proportional target by temporarily
            // walking with the remaining distance as half of a synthetic total.
            if (part.length === 0) {
                return part.coords[0];
            }
            const coords = part.coords;
            let walk = remaining;
            for (let i = 1; i < coords.length; i++) {
                const length = segmentLength(coords[i - 1], coords[i]);
                if (walk <= length) {
                    const t = length === 0 ? 0 : walk / length;
                    const a = coords[i - 1];
                    const b = coords[i];
                    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
                }
                walk -= length;
            }
            return coords[coords.length - 1];
        }
        remaining -= part.length;
    }
    const last = parts[parts.length - 1].coords;
    return last[last.length - 1];
}
