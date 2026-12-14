/**
 * GeoPothole AI — Real-Time 6x8 Perspective Road Surface Grid Scanner
 * Analyzes the active driving lane in <5ms using pure Canvas pixel math,
 * classifies uneven road cells (pothole, road_crack, uneven_surface),
 * and filters out dividers, speed bumps, zebra crossings, closed manholes, and shadows.
 */
(function (global) {
    const GRID_ROWS = 6;
    const GRID_COLS = 8;

    // Trapezoidal active driving lane (excludes left/right dividers & curbs)
    const TOP_Y_RATIO = 0.46;
    const BOT_Y_RATIO = 0.90;
    const TOP_LEFT_X = 0.34;
    const TOP_RIGHT_X = 0.66;
    const BOT_LEFT_X = 0.16;
    const BOT_RIGHT_X = 0.84;

    function getRowBounds(row, w, h) {
        const t0 = row / GRID_ROWS;
        const t1 = (row + 1) / GRID_ROWS;
        const y0 = Math.round((TOP_Y_RATIO + (BOT_Y_RATIO - TOP_Y_RATIO) * t0) * h);
        const y1 = Math.round((TOP_Y_RATIO + (BOT_Y_RATIO - TOP_Y_RATIO) * t1) * h);
        const tMid = (t0 + t1) * 0.5;
        const xLeft = Math.round((TOP_LEFT_X + (BOT_LEFT_X - TOP_LEFT_X) * tMid) * w);
        const xRight = Math.round((TOP_RIGHT_X + (BOT_RIGHT_X - TOP_RIGHT_X) * tMid) * w);
        return { y0, y1, xLeft, xRight };
    }

    function scanRoadGrid(canvas, options = {}) {
        if (!canvas || canvas.width < 64 || canvas.height < 64) {
            return { cells: [], detections: [] };
        }

        const w = canvas.width;
        const h = canvas.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const imgData = ctx.getImageData(0, 0, w, h).data;

        const cells = [];

        for (let r = 0; r < GRID_ROWS; r++) {
            const { y0, y1, xLeft, xRight } = getRowBounds(r, w, h);
            const cellW = Math.max(4, Math.floor((xRight - xLeft) / GRID_COLS));
            const rowCells = [];

            // First pass: collect per-cell luminance, edge energy, and paint ratio
            for (let c = 0; c < GRID_COLS; c++) {
                const x0 = xLeft + c * cellW;
                const x1 = Math.min(w - 2, x0 + cellW);

                let sumLum = 0;
                let edgeSum = 0;
                let paintCount = 0;
                let count = 0;
                const lums = [];

                // Sample every 2nd pixel for <5ms performance on mobile
                for (let y = Math.max(1, y0); y < Math.min(h - 1, y1); y += 2) {
                    for (let x = Math.max(1, x0); x < x1; x += 2) {
                        const idx = (y * w + x) * 4;
                        const R = imgData[idx];
                        const G = imgData[idx + 1];
                        const B = imgData[idx + 2];
                        const lum = 0.299 * R + 0.587 * G + 0.114 * B;
                        sumLum += lum;
                        lums.push(lum);
                        count++;

                        // White lane paint or yellow divider/speed-bump paint
                        const isWhitePaint = lum > 205 && Math.abs(R - B) < 25;
                        const isYellowPaint = R > 155 && G > 130 && B < 105 && (R - B) > 45;
                        if (isWhitePaint || isYellowPaint) paintCount++;

                        // Fast horizontal + vertical gradient magnitude
                        const idxR = (y * w + (x + 1)) * 4;
                        const idxD = ((y + 1) * w + x) * 4;
                        const lumR = 0.299 * imgData[idxR] + 0.587 * imgData[idxR + 1] + 0.114 * imgData[idxR + 2];
                        const lumD = 0.299 * imgData[idxD] + 0.587 * imgData[idxD + 1] + 0.114 * imgData[idxD + 2];
                        edgeSum += Math.abs(lum - lumR) + Math.abs(lum - lumD);
                    }
                }

                const meanLum = count > 0 ? sumLum / count : 128;
                const edgeDensity = count > 0 ? edgeSum / count : 0;
                const paintRatio = count > 0 ? paintCount / count : 0;

                rowCells.push({
                    row: r,
                    col: c,
                    x: x0,
                    y: y0,
                    width: x1 - x0,
                    height: y1 - y0,
                    meanLum,
                    edgeDensity,
                    paintRatio,
                    lums,
                    status: 'smooth', // 'smooth' | 'ignored_marking' | 'ignored_shadow' | 'ignored_bump' | 'pothole' | 'road_crack' | 'uneven_surface'
                    confidence: 0
                });
            }

            // Compute row median asphalt brightness (to detect dark cavities relative to local road)
            const sortedMeans = rowCells.map(cell => cell.meanLum).sort((a, b) => a - b);
            const rowMedianLum = sortedMeans[Math.floor(sortedMeans.length / 2)] || 110;

            let flaggedInRow = 0;
            for (const cell of rowCells) {
                // Compute fraction of pixels significantly darker than local asphalt
                const darkThresh = Math.max(20, rowMedianLum - 26);
                let darkPixels = 0;
                let brightPixels = 0;
                for (let i = 0; i < cell.lums.length; i++) {
                    if (cell.lums[i] < darkThresh) darkPixels++;
                    if (cell.lums[i] > 195) brightPixels++;
                }
                const darkRatio = cell.lums.length > 0 ? darkPixels / cell.lums.length : 0;
                const brightRatio = cell.lums.length > 0 ? brightPixels / cell.lums.length : 0;
                cell.darkRatio = darkRatio;
                cell.brightRatio = brightRatio;

                // Filter 1: Ignore painted lane markings & dividers (bright paint WITHOUT a dark muddy pothole rim)
                if (cell.paintRatio > 0.22 && darkRatio < 0.12) {
                    cell.status = 'ignored_marking';
                    continue;
                }

                // Filter 2: Ignore smooth shadows (dark but low interior edge roughness)
                if (darkRatio > 0.30 && cell.edgeDensity < 22 && brightRatio < 0.10) {
                    cell.status = 'ignored_shadow';
                    continue;
                }

                // Water-filled pothole (bright sky reflection + dark muddy rim + rough edge)
                if (brightRatio >= 0.16 && darkRatio >= 0.10 && cell.edgeDensity >= 22) {
                    cell.status = 'pothole';
                    cell.confidence = Math.min(0.66, 0.32 + brightRatio * 0.35 + darkRatio * 0.3);
                    flaggedInRow++;
                } else if (darkRatio >= 0.22 && cell.edgeDensity >= 26) {
                    cell.status = 'pothole';
                    cell.confidence = Math.min(0.62, 0.28 + darkRatio * 0.4 + (cell.edgeDensity - 24) * 0.006);
                    flaggedInRow++;
                } else if (cell.edgeDensity >= 30 && darkRatio < 0.22) {
                    cell.status = 'road_crack';
                    cell.confidence = Math.min(0.55, 0.26 + (cell.edgeDensity - 28) * 0.007);
                    flaggedInRow++;
                } else if (cell.edgeDensity >= 25 && darkRatio >= 0.14) {
                    cell.status = 'uneven_surface';
                    cell.confidence = Math.min(0.52, 0.25 + (cell.edgeDensity - 24) * 0.005);
                    flaggedInRow++;
                }
            }

            // Filter 4: Ignore Speed Bumps & Zebra Crossings (horizontal band spanning >= 5 columns in same row)
            if (flaggedInRow >= 5) {
                for (const cell of rowCells) {
                    if (cell.status === 'pothole' || cell.status === 'road_crack' || cell.status === 'uneven_surface') {
                        cell.status = 'ignored_bump';
                        cell.confidence = 0;
                    }
                }
            }

            cells.push(...rowCells);
        }

        // Convert surviving anomalous cells into merged detections (preferring pothole > uneven_surface > road_crack)
        const anomalous = cells.filter(c => c.status === 'pothole' || c.status === 'road_crack' || c.status === 'uneven_surface');
        const detections = [];

        if (anomalous.length > 0) {
            const bumpBoost = options.recentBump ? 0.12 : 0;
            const sorted = [...anomalous].sort((a, b) => b.confidence - a.confidence).slice(0, 6);
            for (const cell of sorted) {
                detections.push({
                    class: cell.status,
                    confidence: Math.min(0.85, cell.confidence + bumpBoost),
                    x: cell.x + cell.width / 2,
                    y: cell.y + cell.height / 2,
                    width: cell.width,
                    height: cell.height,
                    source: 'grid'
                });
            }
        }

        return { cells, detections };
    }

    function drawGridOverlay(overlayCanvas, gridResult, sourceW, sourceH) {
        if (!overlayCanvas || !gridResult || !gridResult.cells) return;
        const ctx = overlayCanvas.getContext('2d');
        if (!ctx || overlayCanvas.width === 0 || overlayCanvas.height === 0) return;

        const scaleX = overlayCanvas.width / (sourceW || 640);
        const scaleY = overlayCanvas.height / (sourceH || 480);

        const colorMap = {
            pothole: 'rgba(239, 68, 68, 0.38)',
            road_crack: 'rgba(234, 179, 8, 0.34)',
            uneven_surface: 'rgba(249, 115, 22, 0.34)'
        };
        const strokeMap = {
            pothole: '#EF4444',
            road_crack: '#EAB308',
            uneven_surface: '#F97316'
        };

        for (const cell of gridResult.cells) {
            const sx = cell.x * scaleX;
            const sy = cell.y * scaleY;
            const sw = cell.width * scaleX;
            const sh = cell.height * scaleY;

            // Subtle road-lane grid lines
            ctx.strokeStyle = strokeMap[cell.status] || 'rgba(34, 211, 238, 0.14)';
            ctx.lineWidth = strokeMap[cell.status] ? 2 : 1;
            ctx.strokeRect(sx, sy, sw, sh);

            if (colorMap[cell.status]) {
                ctx.fillStyle = colorMap[cell.status];
                ctx.fillRect(sx, sy, sw, sh);
            }
        }
    }

    global.RoadGridScanner = {
        scanRoadGrid,
        drawGridOverlay
    };
})(window);
