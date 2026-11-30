/**
 * @file geometry.js
 * Geometric calculations for Zemurian Atlas: pixel-to-selge scale,
 * multi-polygon SVG path parsing, Shoelace area calculation, bounding boxes,
 * and mainland centroid estimation for camera framing.
 */

// --- Scale Calibration ---
// Point A (Isthmia Great Forest): (417, 891)
// Point B (Lake Elm): (1071, 819)
// Known Lore Distance: 4,800 selge
const POINT_A = { x: 417, y: 891 };
const POINT_B = { x: 1071, y: 819 };
const LORE_DISTANCE_SELGE = 4800;

const pixelDistance = Math.hypot(POINT_B.x - POINT_A.x, POINT_B.y - POINT_A.y);

/** Scale factor in in-game selge per map pixel (2800×1744 coordinate space). */
export const SELGE_PER_PIXEL = LORE_DISTANCE_SELGE / pixelDistance;

// --- Path Parsing & Polygon Math ---

/**
 * Parses an SVG path data string containing one or more absolute `M` subpaths
 * into an array of polygon rings (`[x, y][]`).
 *
 * @param {string} pathData
 * @returns {Array<Array<[number, number]>>}
 */
export function parseSvgPolygons(pathData) {
    if (!pathData || typeof pathData !== 'string') {
        return [];
    }

    const subpaths = pathData
        .split(/(?=M)/i)
        .map(segment => segment.trim())
        .filter(Boolean);

    const polygons = [];

    for (const segment of subpaths) {
        const tokens = segment.replace(/[MLZmlz]/g, ' ').trim().split(/\s+/);
        const points = [];
        for (let i = 0; i + 1 < tokens.length; i += 2) {
            const x = parseFloat(tokens[i]);
            const y = parseFloat(tokens[i + 1]);
            if (!Number.isNaN(x) && !Number.isNaN(y)) {
                points.push([x, y]);
            }
        }
        if (points.length >= 3) {
            polygons.push(points);
        }
    }

    return polygons;
}

/**
 * Signed polygon area (doubled) and area-weighted centroid via Shoelace formula.
 *
 * @param {Array<[number, number]>} vertices
 * @returns {{ area: number, cx: number, cy: number }}
 */
function computeRingMetrics(vertices) {
    const n = vertices.length;
    if (n < 3) {
        return { area: 0, cx: 0, cy: 0 };
    }

    let signedDoubleArea = 0;
    let cxAcc = 0;
    let cyAcc = 0;

    for (let i = 0; i < n; i++) {
        const [x1, y1] = vertices[i];
        const [x2, y2] = vertices[(i + 1) % n];
        const cross = x1 * y2 - x2 * y1;
        signedDoubleArea += cross;
        cxAcc += (x1 + x2) * cross;
        cyAcc += (y1 + y2) * cross;
    }

    const area = Math.abs(signedDoubleArea) / 2;
    if (Math.abs(signedDoubleArea) < 1e-6) {
        const sum = vertices.reduce((acc, [x, y]) => [acc[0] + x, acc[1] + y], [0, 0]);
        return { area: 0, cx: sum[0] / n, cy: sum[1] / n };
    }

    return {
        area,
        cx: cxAcc / (3 * signedDoubleArea),
        cy: cyAcc / (3 * signedDoubleArea)
    };
}

/**
 * Computes total polygon area (summed across subpaths), full bounding box,
 * and primary ring centroid for a region.
 *
 * @param {{ svgPathData?: string }} region
 * @returns {{
 *   areaPixels: number,
 *   areaSelge: number,
 *   formattedArea: string | null,
 *   bounds: { minX: number, minY: number, maxX: number, maxY: number, width: number, height: number } | null,
 *   center: { x: number, y: number } | null
 * }}
 */
export function analyzeRegionGeometry(region) {
    const polygons = parseSvgPolygons(region?.svgPathData);
    if (polygons.length === 0) {
        return {
            areaPixels: 0,
            areaSelge: 0,
            formattedArea: null,
            bounds: null,
            center: null
        };
    }

    let totalAreaPixels = 0;
    let largestRingArea = -1;
    let primaryCenter = { x: 0, y: 0 };

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const ring of polygons) {
        const metrics = computeRingMetrics(ring);
        totalAreaPixels += metrics.area;

        if (metrics.area > largestRingArea) {
            largestRingArea = metrics.area;
            primaryCenter = { x: metrics.cx, y: metrics.cy };
        }

        for (const [x, y] of ring) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
        }
    }

    const areaSelge = totalAreaPixels * (SELGE_PER_PIXEL ** 2);
    const formattedArea = totalAreaPixels > 0
        ? `~${Math.round(areaSelge).toLocaleString('en-US')} selge²`
        : null;

    return {
        areaPixels: totalAreaPixels,
        areaSelge,
        formattedArea,
        bounds: {
            minX,
            minY,
            maxX,
            maxY,
            width: maxX - minX,
            height: maxY - minY
        },
        center: primaryCenter
    };
}

/**
 * Convenience wrapper returning formatted area in square selge.
 *
 * @param {object} region
 * @returns {string | null}
 */
export function calculateRegionAreaInSelge(region) {
    return analyzeRegionGeometry(region).formattedArea;
}
